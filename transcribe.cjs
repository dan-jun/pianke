const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

// worker 在 stderr 上混着打进度行：「PROGRESS {"done":12.5,"total":156.7,"cues":8}」
function parseProgressLine(line) {
  if (typeof line !== 'string' || !line.startsWith('PROGRESS ')) return null;
  try {
    const info = JSON.parse(line.slice('PROGRESS '.length));
    if (!Number.isFinite(info?.done)) return null;
    return { done: info.done, total: Number(info.total) || 0, cues: Number(info.cues) || 0 };
  } catch {
    return null;
  }
}

function resolveTranscribePython(explicitPython = '') {
  if (explicitPython) return explicitPython;
  if (process.env.PIANKE_PYTHON) return process.env.PIANKE_PYTHON;
  const installed = path.join(os.homedir(), '.dsh', 'bili-duty', '.venv-asr', 'Scripts', 'python.exe');
  return fs.existsSync(installed) ? installed : 'python';
}

function runTool(command, args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = '';
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-8000); });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ${label}：${error.message}`)));
    child.on('close', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${label}失败：${stderr.trim().split(/\r?\n/).pop() || `退出代码 ${code}`}`));
    });
  });
}

// 对标 BibiGPT app_core::ffmpeg_ops：转写前统一抽出 16kHz 单声道 64k MP3，大幅减轻大文件内存与解码压力。
async function preprocessAudio(mediaPath, outputPath, { ffmpegBin = ffmpeg() } = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath || !fs.existsSync(mediaPath)) {
    throw new Error('找不到视频或音频文件。');
  }
  const target = path.resolve(outputPath);
  await runTool(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-i', path.resolve(mediaPath),
    '-ac', '1', '-ar', '16000', '-ab', '64k', '-vn', target
  ], '音频预处理');
  const stat = await fs.promises.stat(target).catch(() => null);
  if (!stat || !stat.isFile() || !stat.size) {
    throw new Error('音频预处理失败：没有生成有效音频。');
  }
  return target;
}

async function probeDurationSeconds(filePath, ffprobeBin = ffprobe()) {
  try {
    const { stdout } = await runTool(ffprobeBin, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1',
      path.resolve(filePath)
    ], '探测音频时长');
    const seconds = Number(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

async function splitAudioChunks(mediaPath, workDir, { segmentSeconds = 110, ffmpegBin = ffmpeg(), ffprobeBin = ffprobe() } = {}) {
  if (!Number.isFinite(segmentSeconds) || segmentSeconds < 10 || segmentSeconds > 120) {
    throw new Error('切片时长必须在 10 到 120 秒之间。');
  }
  const pattern = path.join(path.resolve(workDir), 'chunk_%04d.mp3');
  await runTool(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-i', path.resolve(mediaPath),
    '-f', 'segment', '-segment_time', String(segmentSeconds),
    '-ac', '1', '-ar', '16000', '-ab', '64k', '-vn', pattern
  ], '音频切片');
  const names = (await fs.promises.readdir(workDir))
    .filter(name => /^chunk_\d+\.mp3$/i.test(name))
    .sort();
  if (!names.length) throw new Error('音频切片失败：没有生成音频分片。');

  const chunks = [];
  let offsetSeconds = 0;
  for (let index = 0; index < names.length; index += 1) {
    const file = path.join(workDir, names[index]);
    const duration = (await probeDurationSeconds(file, ffprobeBin)) || segmentSeconds;
    chunks.push({ file, index, offsetSeconds, duration });
    offsetSeconds += duration;
  }
  return chunks;
}

function readChunkSegment(item) {
  const numericTime = value => typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  const start = numericTime(item?.start);
  const end = numericTime(item?.end);
  const text = typeof item?.text === 'string' ? item.text.trim() : '';
  if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
  return { start, end, text };
}

function mergeChunkSegments(chunkResults) {
  if (!Array.isArray(chunkResults) || !chunkResults.length) return [];
  const merged = [];
  for (const chunk of chunkResults) {
    const offset = Number(chunk?.offsetSeconds) || 0;
    for (const item of chunk?.segments || []) {
      const segment = readChunkSegment(item);
      if (!segment) continue;
      const { start, end, text } = segment;
      merged.push({
        id: randomUUID(),
        start: Math.round((start + offset) * 1000) / 1000,
        end: Math.round((end + offset) * 1000) / 1000,
        text,
        marked: false
      });
    }
  }
  return merged.sort((a, b) => a.start - b.start);
}

function resolveAsrEndpoint({ endpoint, baseUrl } = {}) {
  if (typeof endpoint === 'string' && endpoint.trim()) return endpoint.trim();
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!cleanBase) return 'https://api.deepseek.com/v1/tools/asr';
  if (/deepseek\.com/i.test(cleanBase)) {
    return cleanBase.endsWith('/v1') ? `${cleanBase}/tools/asr` : `${cleanBase}/v1/tools/asr`;
  }
  return cleanBase.endsWith('/v1') ? `${cleanBase}/audio/transcriptions` : `${cleanBase}/audio/transcriptions`;
}

async function transcribeCloud(mediaPath, options = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath || !fs.existsSync(mediaPath) || !fs.statSync(mediaPath).isFile()) {
    throw new Error('找不到视频或音频文件。');
  }
  const key = typeof options.key === 'string' ? options.key.trim() : '';
  if (!key) throw new Error('使用云端语音识别前，请先配置 API 密钥。');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络请求。');

  const segmentSeconds = Number.isFinite(options.segmentSeconds) ? options.segmentSeconds : 110;
  const concurrency = Math.max(1, Math.min(6, Math.round(Number(options.concurrency) || 3)));
  const url = resolveAsrEndpoint(options);
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : '';
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pianke-asr-'));
  try {
    const splitFn = typeof options.splitFn === 'function' ? options.splitFn : splitAudioChunks;
    const chunks = await splitFn(mediaPath, workDir, { segmentSeconds });
    if (!Array.isArray(chunks) || !chunks.length) throw new Error('云端转写失败：没有可用的音频分片。');

    const totalDuration = chunks.reduce((sum, item) => sum + (Number(item.duration) || segmentSeconds), 0);
    const results = new Array(chunks.length);
    let cursor = 0;
    let completed = 0;
    let totalCues = 0;
    let failed = false;

    async function postChunk(chunk) {
      const bytes = await fs.promises.readFile(chunk.file);
      const send = async () => {
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: 'audio/mpeg' }), path.basename(chunk.file));
        if (model) form.append('model', model);
        form.append('response_format', 'verbose_json');
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}` },
          body: form
        });
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          const error = new Error(`云端识别请求失败（HTTP ${response.status}）${bodyText ? '：' + bodyText.slice(0, 120) : ''}`);
          error.retryable = response.status >= 500 || response.status === 429;
          throw error;
        }
        return response.json();
      };
      let payload;
      try {
        payload = await send();
      } catch (error) {
        if (error && error.retryable === false) throw error;
        payload = await send();
      }
      const hasSegments = Array.isArray(payload?.segments);
      const hasText = typeof payload?.text === 'string';
      if ((!hasSegments && !hasText) || (payload?.segments != null && !hasSegments)) {
        throw new Error('返回的转写数据格式无效。');
      }
      const segments = hasSegments ? payload.segments.map(readChunkSegment) : [];
      if (segments.includes(null)) throw new Error('返回的字幕文字或时间无效。');
      if (!segments.length && hasText && payload.text.trim()) {
        throw new Error('返回的转写数据不完整：识别到文字，但缺少带时间戳的字幕。');
      }
      return { offsetSeconds: Number(chunk.offsetSeconds) || 0, segments };
    }

    async function worker() {
      while (!failed && cursor < chunks.length) {
        const index = cursor++;
        const chunk = chunks[index];
        let parsed;
        try {
          parsed = await postChunk(chunk);
        } catch (cause) {
          failed = true;
          const start = Number(chunk.offsetSeconds) || 0;
          const end = Math.round((start + (Number(chunk.duration) || segmentSeconds)) * 1000) / 1000;
          throw new Error(`云端转写分片 ${index + 1}（${start}–${end} 秒）失败：${cause?.message || cause}`, { cause });
        }
        results[index] = parsed;
        completed += 1;
        totalCues += parsed.segments.length;
        if (typeof options.onProgress === 'function') {
          const doneTime = Math.min(totalDuration, (completed / chunks.length) * totalDuration);
          options.onProgress({ done: doneTime, total: totalDuration, cues: totalCues });
        }
      }
    }

    const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker()));
    const failure = workers.find(worker => worker.status === 'rejected');
    if (failure) throw failure.reason;
    const cues = mergeChunkSegments(results);
    if (!cues.length) throw new Error('云端语音识别没有识别到清晰的语音。');
    return cues;
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function transcribe(mediaPath, options = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath || !fs.existsSync(mediaPath) || !fs.statSync(mediaPath).isFile()) {
    throw new Error('找不到视频或音频文件。');
  }
  const python = resolveTranscribePython(options.python);
  const worker = options.worker || path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), 'transcribe_worker.py');
  const pythonArgs = Array.isArray(options.pythonArgs) ? options.pythonArgs : ['-X', 'utf8'];
  let inputMedia = mediaPath;
  let tempDir = '';
  try {
    if (options.preprocess === true) {
      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pianke-pre-'));
      inputMedia = await preprocessAudio(mediaPath, path.join(tempDir, 'audio.mp3'));
    }
    return await new Promise((resolve, reject) => {
      const child = spawn(python, [...pythonArgs, worker, inputMedia], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', ...(options.env || {}) } });
      let output = '';
      let errors = '';
      let pending = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => {
        errors = (errors + chunk).slice(-4000);
        // 进度行可能被切在两个 chunk 之间，用 pending 兜住半行。
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const info = parseProgressLine(line);
          if (info && typeof options.onProgress === 'function') options.onProgress(info);
        }
      });
      child.on('error', () => reject(new Error('无法启动 Python 转写程序，请设置 PIANKE_PYTHON 指向可用的 Python。')));
      child.on('close', code => {
        if (code !== 0) return reject(new Error(`视频转写失败：${errors.trim().split(/\r?\n/).pop() || '请检查本地语音模型和视频文件。'}`));
        try {
          const items = JSON.parse(output);
          if (!Array.isArray(items) || !items.length || items.some(item => !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < 0 || item.end <= item.start || typeof item.text !== 'string' || !item.text.trim())) throw new Error();
          resolve(items.map(({ start, end, text }) => ({ id: randomUUID(), start, end, text: text.trim(), marked: false })).sort((a, b) => a.start - b.start));
        } catch { reject(new Error('视频转写程序返回的数据无效。')); }
      });
    });
  } finally {
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  transcribe,
  transcribeCloud,
  preprocessAudio,
  splitAudioChunks,
  mergeChunkSegments,
  resolveAsrEndpoint,
  parseProgressLine,
  resolveTranscribePython
};
