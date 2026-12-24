const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ${command}：${error.message}`)));
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`${command} 处理失败：${stderr.trim() || `退出代码 ${code}`}`)));
  });
}

async function exportClip(mediaPath, start, end, destination) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim()) throw new Error('请选择视频文件。');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new Error('片段起止时间无效。');
  if (typeof destination !== 'string' || !destination.trim() || path.extname(destination).toLowerCase() !== '.mp4') throw new Error('请选择 MP4 保存路径。');
  const input = path.resolve(mediaPath), output = path.resolve(destination);
  let sourceStat;
  try { sourceStat = await fs.stat(input); } catch { throw new Error('找不到视频文件。'); }
  if (!sourceStat.isFile()) throw new Error('找不到视频文件。');
  const destStat = await fs.stat(output).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if ((process.platform === 'win32' ? input.toLowerCase() === output.toLowerCase() : input === output) ||
      (destStat && sourceStat.dev === destStat.dev && sourceStat.ino === destStat.ino)) throw new Error('保存路径不能与源视频相同。');
  let info;
  try {
    info = JSON.parse(await run(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', input]));
  } catch (error) { throw new Error(`无法读取视频：${error.message}`); }
  const duration = Number(info.format?.duration);
  if (!info.streams?.some(stream => stream.codec_type === 'video') || !Number.isFinite(duration) || duration <= 0) throw new Error('媒体不是有效的视频。');
  if (start >= duration || end > duration + 0.001) throw new Error('片段时间超出视频时长。');
  const temporary = path.join(path.dirname(output), `.pianke-clip-${randomUUID()}.mp4`);
  try {
    await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', String(start), '-i', input,
      '-t', String(end - start), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-n', temporary]);
    const result = await fs.stat(temporary);
    if (!result.isFile() || !result.size) throw new Error('导出的视频为空。');
    await fs.rename(temporary, output);
    return output;
  } finally { await fs.unlink(temporary).catch(() => {}); }
}
module.exports = { exportClip };
