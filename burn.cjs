'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ffmpeg } = require('./media-tools.cjs');

// Burned captions are read at a glance, so they stay small and low on the frame.
const DEFAULT_STYLE = 'FontName=Microsoft YaHei,FontSize=16,Outline=1,Shadow=0,MarginV=16,Alignment=2';
// ASS 的 Alignment：2 底部居中、5 画面正中、8 顶部居中。
const BURN_POSITIONS = { bottom: 2, middle: 5, top: 8 };

/**
 * 把「字号 / 位置 / 描边」翻译成 ffmpeg 的 force_style 字符串。
 * 字号 10–60、描边 0–4，越界会被夹到边界；位置只认 bottom / middle / top。
 */
function burnStyle(input = {}) {
  const settings = input && typeof input === 'object' ? input : {};
  const fontSize = Number(settings.fontSize ?? 16);
  if (!Number.isFinite(fontSize)) throw new Error('字幕字号无效。');
  const outline = Number(settings.outline ?? 1);
  if (!Number.isFinite(outline)) throw new Error('字幕描边无效。');
  const position = Object.prototype.hasOwnProperty.call(BURN_POSITIONS, settings.position) ? settings.position : 'bottom';
  const size = Math.min(Math.max(Math.round(fontSize), 10), 60);
  const edge = Math.min(Math.max(Math.round(outline), 0), 4);
  const marginV = position === 'middle' ? 0 : 16;
  return 'FontName=Microsoft YaHei,FontSize=' + size + ',Outline=' + edge +
    ',Shadow=0,MarginV=' + marginV + ',Alignment=' + BURN_POSITIONS[position];
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, cwd });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ${command}：${error.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`字幕烧录失败：${stderr.trim() || `ffmpeg 退出代码 ${code}`}`)));
  });
}

async function burnSubtitles(input, subtitlePath, destination, options = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择视频文件。');
  if (typeof subtitlePath !== 'string' || !subtitlePath.trim()) throw new Error('请先准备要烧录的字幕。');
  if (typeof destination !== 'string' || !destination.trim() || path.extname(destination).toLowerCase() !== '.mp4') {
    throw new Error('请选择 MP4 保存路径。');
  }
  const media = path.resolve(input);
  const source = path.resolve(subtitlePath);
  const output = path.resolve(destination);
  if ((process.platform === 'win32' ? media.toLowerCase() === output.toLowerCase() : media === output)) {
    throw new Error('保存路径不能与源视频相同。');
  }
  for (const [file, label] of [[media, '视频'], [source, '字幕']]) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || !stat.isFile() || !stat.size) throw new Error(`找不到${label}文件。`);
  }
  const style = typeof options.style === 'string' && options.style.trim() ? options.style.trim() : DEFAULT_STYLE;
  // The subtitle file is copied next to the working directory so the filter
  // argument never has to escape a drive letter or a non-ASCII path.
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-burn-'));
  const temporary = path.join(path.dirname(output), `.pianke-burn-${randomUUID()}.mp4`);
  try {
    await fs.copyFile(source, path.join(workDir, 'subs.srt'));
    const filter = "scale=trunc(iw/2)*2:trunc(ih/2)*2,subtitles=subs.srt:force_style='" + style + "'";
    await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', media,
      '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-y', temporary], workDir);
    const stat = await fs.stat(temporary).catch(() => null);
    if (!stat || !stat.isFile() || !stat.size) throw new Error('字幕烧录失败：没有生成视频文件。');
    await fs.rename(temporary, output);
    return output;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.unlink(temporary).catch(() => {});
  }
}

module.exports = { burnSubtitles, burnStyle, DEFAULT_STYLE, BURN_POSITIONS };
