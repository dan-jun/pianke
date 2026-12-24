const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

const DEFAULT_FRAME_TIMEOUT_MS = 30000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_GRAY_TIMEOUT_MS = 8000;

function runChild(command, args, { timeoutMs = 0, signal, maxStdout = 0, textStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('操作已取消。');
      error.code = 'ABORT_ERR';
      reject(error);
      return;
    }
    let child;
    const captureStdout = textStdout || maxStdout > 0;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe']
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks = [];
    let stdoutBytes = 0;
    let stderr = '';
    let settled = false;
    let reason = '';
    let timer = null;
    let killTimer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const finishOk = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        stdout: textStdout ? chunks.join('') : (maxStdout > 0 ? Buffer.concat(chunks) : Buffer.alloc(0)),
        stderr
      });
    };

    const terminate = (why) => {
      if (settled || reason) return;
      reason = why;
      try { child.kill(); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        const error = new Error(why === 'timeout' ? '操作超时。' : '操作已取消。');
        error.code = why === 'timeout' ? 'ETIMEDOUT' : 'ABORT_ERR';
        finishError(error);
      }, 1000);
      killTimer.unref?.();
    };

    const onAbort = () => terminate('abort');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => terminate('timeout'), timeoutMs);
      timer.unref?.();
    }

    if (textStdout) {
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (stdoutBytes < 16384) {
          chunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });
    } else if (maxStdout > 0) {
      child.stdout.on('data', chunk => {
        if (stdoutBytes < maxStdout) {
          chunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });
    }
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => finishError(error));
    child.on('close', code => {
      if (reason) {
        const error = new Error(reason === 'timeout' ? '操作超时。' : '操作已取消。');
        error.code = reason === 'timeout' ? 'ETIMEDOUT' : 'ABORT_ERR';
        finishError(error);
        return;
      }
      finishOk(code);
    });
  });
}

async function exportFrame(mediaPath, seconds, destination, options = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim()) throw new Error('请选择视频文件。');
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('画面时间必须是非负数字。');
  if (typeof destination !== 'string' || !destination.trim() || !path.extname(destination)) {
    throw new Error('请选择带有图片扩展名的保存路径。');
  }
  const input = path.resolve(mediaPath);
  const output = path.resolve(destination);
  if (input.toLowerCase() === output.toLowerCase()) throw new Error('图片保存路径不能与视频相同。');
  try {
    if (!(await fs.stat(input)).isFile()) throw new Error();
  } catch {
    throw new Error('找不到视频文件。');
  }
  const rawTimeout = options?.timeoutMs;
  const timeoutMs = rawTimeout === 0 ? 0 : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_FRAME_TIMEOUT_MS);
  const extension = path.extname(output);
  const temporary = path.join(path.dirname(output), `.pianke-${randomUUID()}${extension}`);
  try {
    let result;
    try {
      result = await runChild(ffmpeg(), [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-ss', String(seconds), '-i', input,
        '-frames:v', '1', '-an', '-sn', '-dn', '-update', '1', '-y', temporary
      ], { timeoutMs, signal: options?.signal });
    } catch (error) {
      if (error.code === 'ETIMEDOUT') throw new Error('提取画面失败：提取超时。');
      if (error.code === 'ABORT_ERR') throw new Error('提取画面失败：已取消。');
      throw new Error(`无法启动 ffmpeg：${error.message}`);
    }
    if (result.code !== 0) {
      throw new Error(`提取画面失败：${result.stderr.trim() || `ffmpeg 退出代码 ${result.code}`}`);
    }
    const stat = await fs.stat(temporary).catch(() => null);
    if (!stat || !stat.isFile() || stat.size === 0) throw new Error('提取画面失败：该时间没有可用的视频画面。');
    await fs.rename(temporary, output);
    return output;
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function probeDurationSeconds(mediaPath, options = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim()) return 0;
  const rawTimeout = options?.timeoutMs;
  const timeoutMs = rawTimeout === 0 ? 0 : (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_PROBE_TIMEOUT_MS);
  try {
    const result = await runChild(ffprobe(), [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path.resolve(mediaPath)
    ], { timeoutMs, signal: options?.signal, textStdout: true });
    if (result.code !== 0) return 0;
    const value = Number(String(result.stdout).trim());
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function readGrayFrame(mediaPath, seconds, { width = 320, height = 180, timeoutMs = DEFAULT_GRAY_TIMEOUT_MS, signal } = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim() || !Number.isFinite(seconds) || seconds < 0) return null;
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w < 3 || h < 3) return null;
  const need = w * h;
  const limitMs = timeoutMs === 0 ? 0 : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_GRAY_TIMEOUT_MS);
  try {
    const result = await runChild(ffmpeg(), [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', String(seconds), '-i', path.resolve(mediaPath),
      '-frames:v', '1', '-an', '-sn', '-dn',
      '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-'
    ], { timeoutMs: limitMs, signal, maxStdout: need });
    return result.code === 0 && result.stdout.length >= need ? result.stdout.subarray(0, need) : null;
  } catch {
    return null;
  }
}

module.exports = { exportFrame, probeDurationSeconds, readGrayFrame };
