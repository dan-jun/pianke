'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

const STYLE = "subtitles=subs.srt:force_style='FontName=Microsoft YaHei,FontSize=16,Outline=1,Shadow=0,MarginV=16,Alignment=2'";

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, cwd });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ${command}：${error.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`小动画合成失败：${stderr.trim() || `ffmpeg 退出代码 ${code}`}`)));
  });
}

async function probeDuration(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.on('error', () => resolve(0));
    child.on('close', () => resolve(Number(out.trim()) || 0));
  });
}

// One still per block, concatenated in order, with the block text burned on the
// compressed timeline (the animation is a digest, not a re-edit of the video).
async function renderMiniAnimation({ slides, subtitles = '', audio = '', output, width = 1280, fps = 25 } = {}) {
  if (!Array.isArray(slides) || !slides.length) throw new Error('没有可用的页面。');
  if (slides.length > 60) throw new Error('页面太多，小动画最多 60 页。');
  if (typeof output !== 'string' || !output.trim() || path.extname(output).toLowerCase() !== '.mp4') {
    throw new Error('请选择 MP4 保存路径。');
  }
  const target = path.resolve(output);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-anim-'));
  const temporary = path.join(path.dirname(target), `.pianke-anim-${randomUUID()}.mp4`);
  try {
    const parts = [];
    for (const [index, slide] of slides.entries()) {
      if (typeof slide.image !== 'string' || !slide.image) throw new Error('第 ' + (index + 1) + ' 页缺少图片。');
      const duration = Math.max(0.5, Math.min(120, Number(slide.duration) || 3));
      const file = path.join(work, `part-${String(index).padStart(3, '0')}.mp4`);
      await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-loop', '1', '-t', String(duration), '-i', slide.image,
        '-vf', `scale=${width}:-2,format=yuv420p`, '-r', String(fps), '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '23', '-y', file]);
      parts.push(file);
    }
    const list = path.join(work, 'parts.txt');
    await fs.writeFile(list, parts.map(file => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    const joined = path.join(work, 'joined.mp4');
    await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-y', joined]);
    const voiced = path.join(work, 'voiced.mp4');
    let picture = joined;
    if (subtitles && subtitles.trim()) {
      await fs.writeFile(path.join(work, 'subs.srt'), subtitles, 'utf8');
      await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', joined,
        '-vf', STYLE, '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '22', '-pix_fmt', 'yuv420p', '-an', '-y', voiced], work);
      picture = voiced;
    }
    const audioUsable = typeof audio === 'string' && audio && (await fs.stat(audio).catch(() => null))?.size;
    if (audioUsable) {
      await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', picture, '-i', audio,
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-y', temporary]);
    } else {
      await fs.copyFile(picture, temporary);
    }
    const stat = await fs.stat(temporary).catch(() => null);
    if (!stat || !stat.size) throw new Error('小动画合成失败：没有生成视频。');
    await fs.rename(temporary, target);
    return { file: target, seconds: Math.round(await probeDuration(target)), audio: Boolean(audioUsable) };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
    await fs.unlink(temporary).catch(() => {});
  }
}

function srtFrom(entries) {
  const stamp = seconds => {
    const millis = Math.round(seconds * 1000);
    const pair = value => String(value).padStart(2, '0');
    return pair(Math.floor(millis / 3600000)) + ':' + pair(Math.floor(millis / 60000) % 60) + ':' +
      pair(Math.floor(millis / 1000) % 60) + ',' + String(millis % 1000).padStart(3, '0');
  };
  return entries.map((entry, index) =>
    `${index + 1}\n${stamp(entry.start)} --> ${stamp(entry.end)}\n${String(entry.text || '').replace(/\r?\n/g, ' ').trim()}\n`
  ).join('\n');
}

module.exports = { renderMiniAnimation, srtFrom };
