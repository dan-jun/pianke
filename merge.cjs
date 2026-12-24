'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, cwd });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ffmpeg：${error.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`合并视频失败：${stderr.trim() || `退出代码 ${code}`}`)));
  });
}

// Sources may differ in codec, size and audio layout, so every part is
// normalised to the same profile before the concat demuxer joins them.
async function concatVideos({ files, output, width = 1280, height = 720, fps = 25 } = {}) {
  if (!Array.isArray(files) || files.length < 2) throw new Error('至少选择两个视频。');
  if (files.length > 30) throw new Error('一次最多合并 30 个视频。');
  if (typeof output !== 'string' || !output.trim() || path.extname(output).toLowerCase() !== '.mp4') {
    throw new Error('请选择 MP4 保存路径。');
  }
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) throw new Error('找不到要合并的媒体：' + file);
  }
  const target = path.resolve(output);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-merge-'));
  const temporary = path.join(path.dirname(target), `.pianke-merge-${randomUUID()}.mp4`);
  try {
    const parts = [];
    for (const [index, file] of files.entries()) {
      const part = path.join(work, `part-${String(index).padStart(3, '0')}.mp4`);
      await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', path.resolve(file),
        '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '23', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', '-y', part]);
      parts.push(part);
    }
    const list = path.join(work, 'parts.txt');
    await fs.writeFile(list, parts.map(part => `file '${part.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'concat', '-safe', '0', '-i', list,
      '-c', 'copy', '-movflags', '+faststart', '-y', temporary]);
    const stat = await fs.stat(temporary).catch(() => null);
    if (!stat || !stat.size) throw new Error('合并视频失败：没有生成文件。');
    await fs.rename(temporary, target);
    return { file: target };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
    await fs.unlink(temporary).catch(() => {});
  }
}

function probeSeconds(file) {
  return new Promise(resolve => {
    const child = spawn(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.on('error', () => resolve(0));
    child.on('close', () => resolve(Number(out.trim()) || 0));
  });
}

// Cues keep their relative order; each file's cues shift by the summed duration
// of the files before it.
function shiftSegments(segments, offset) {
  return (segments || []).map(segment => ({
    ...(segment.id ? { id: segment.id } : {}),
    start: Number((segment.start + offset).toFixed(3)),
    end: Number((segment.end + offset).toFixed(3)),
    text: segment.text,
    ...(segment.marked ? { marked: true } : {})
  }));
}

module.exports = { concatVideos, shiftSegments, probeSeconds };
