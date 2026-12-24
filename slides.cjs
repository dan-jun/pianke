'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ffmpeg, ffprobe } = require('./media-tools.cjs');

const DEFAULT_THRESHOLD = 0.4;
const DEFAULT_SAMPLE_FPS = 0.2;
const DEFAULT_DIFF_THRESHOLD = 0.08;
const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 36;
const SAMPLE_FRAME_BYTES = SAMPLE_WIDTH * SAMPLE_HEIGHT;
const MAX_SLIDES = 120;

function clock(seconds) {
  const millis = Math.max(0, Math.round(seconds * 1000));
  const pair = value => String(value).padStart(2, '0');
  return (Math.floor(millis / 3600000) ? pair(Math.floor(millis / 3600000)) + ':' : '') +
    pair(Math.floor(millis / 60000) % 60) + ':' + pair(Math.floor(millis / 1000) % 60);
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g,
  character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

// ffmpeg's scene score flags a frame whose picture changed a lot; the times it
// prints are where a slide typically turns over.
async function detectSlideChanges(mediaPath, { threshold = DEFAULT_THRESHOLD } = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim()) throw new Error('请选择视频文件。');
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) throw new Error('换页阈值必须在 0 到 1 之间。');
  const found = [];
  let stderr = '';
  let code = null;
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg(), ['-hide_banner', '-nostdin', '-i', path.resolve(mediaPath),
      '-vf', `select='gt(scene,${threshold})',showinfo`, '-an', '-f', 'null', '-'], { windowsHide: true });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-200000); });
    child.on('error', error => reject(new Error(`无法启动 ${'ffmpeg'}：${error.message}`)));
    child.on('close', status => { code = status; resolve(); });
  });
  for (const match of stderr.matchAll(/pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g)) {
    const time = Number(match[1]);
    if (Number.isFinite(time) && time >= 0) found.push(Math.round(time * 1000) / 1000);
  }
  if (!found.length && code !== 0) throw new Error('换页检测失败：' + (stderr.trim().split(/\r?\n/).pop() || `ffmpeg 退出代码 ${code}`));
  const times = [...new Set([0, ...found])].sort((left, right) => left - right);
  const truncated = times.length > MAX_SLIDES;
  return { times: truncated ? times.slice(0, MAX_SLIDES) : times, truncated };
}

function frameDiff(bufA, bufB) {
  if (!bufA || !bufB || bufA.length !== bufB.length || !bufA.length) return 1;
  let sum = 0;
  for (let i = 0; i < bufA.length; i += 1) {
    sum += Math.abs(bufA[i] - bufB[i]);
  }
  return sum / (bufA.length * 255);
}

function dedupeSampledFrames(frames, { diffThreshold = DEFAULT_DIFF_THRESHOLD, maxSlides = MAX_SLIDES } = {}) {
  if (!Array.isArray(frames) || !frames.length) {
    return { times: [0], stats: { sampled: 0, unique: 1, duplicatesRemoved: 0 }, truncated: false };
  }
  const kept = [];
  let lastKept = null;
  for (const frame of frames) {
    if (!frame || !frame.buffer) continue;
    if (!lastKept || frameDiff(lastKept.buffer, frame.buffer) >= diffThreshold) {
      kept.push(frame.time);
      lastKept = frame;
    }
  }
  if (!kept.length) kept.push(0);
  const uniqueTimes = [...new Set(kept)].sort((a, b) => a - b);
  const truncated = uniqueTimes.length > maxSlides;
  const times = truncated ? uniqueTimes.slice(0, maxSlides) : uniqueTimes;
  return {
    times,
    stats: {
      sampled: frames.length,
      unique: uniqueTimes.length,
      duplicatesRemoved: Math.max(0, frames.length - uniqueTimes.length)
    },
    truncated
  };
}

// 对标 BibiGPT app::slide_detection：低帧率抽样 + 帧间均值绝对误差去重。
async function detectSlidesBySampling(mediaPath, {
  fps = DEFAULT_SAMPLE_FPS,
  diffThreshold = DEFAULT_DIFF_THRESHOLD,
  maxSlides = MAX_SLIDES
} = {}) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim()) throw new Error('请选择视频文件。');
  if (!Number.isFinite(fps) || fps <= 0 || fps > 5) throw new Error('抽帧帧率必须在 0 到 5 之间。');
  const chunks = [];
  let stderr = '';
  let code = null;
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg(), [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', path.resolve(mediaPath),
      '-vf', `fps=${fps},scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT},format=gray`,
      '-an', '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true });
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ffmpeg：${error.message}`)));
    child.on('close', status => { code = status; resolve(); });
  });
  const raw = Buffer.concat(chunks);
  if (code !== 0 && !raw.length) {
    throw new Error('幻灯片抽帧失败：' + (stderr.trim().split(/\r?\n/).pop() || `ffmpeg 退出代码 ${code}`));
  }
  const frameCount = Math.floor(raw.length / SAMPLE_FRAME_BYTES);
  const frames = [];
  for (let i = 0; i < frameCount; i += 1) {
    const offset = i * SAMPLE_FRAME_BYTES;
    const buffer = raw.subarray(offset, offset + SAMPLE_FRAME_BYTES);
    const time = Math.round((i / fps) * 1000) / 1000;
    frames.push({ time, buffer });
  }
  return dedupeSampledFrames(frames, { diffThreshold, maxSlides });
}

async function probeVideoDuration(mediaPath) {
  return new Promise(resolve => {
    let output = '';
    const child = spawn(ffprobe(), [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', path.resolve(mediaPath)
    ], { windowsHide: true });
    child.stdout?.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', () => resolve(0));
    child.on('close', () => {
      const value = Number(output.trim());
      resolve(Number.isFinite(value) && value > 0 ? value : 0);
    });
  });
}

async function detectSlidesSmart(mediaPath, {
  threshold = DEFAULT_THRESHOLD,
  mode = 'auto',
  fps = DEFAULT_SAMPLE_FPS,
  diffThreshold = DEFAULT_DIFF_THRESHOLD
} = {}) {
  if (mode === 'scene') return detectSlideChanges(mediaPath, { threshold });
  if (mode === 'sample') return detectSlidesBySampling(mediaPath, { fps, diffThreshold });
  const duration = await probeVideoDuration(mediaPath);
  if (duration >= 15) {
    const sampled = await detectSlidesBySampling(mediaPath, { fps, diffThreshold });
    if (sampled.times.length > 1) return sampled;
  }
  return detectSlideChanges(mediaPath, { threshold });
}

async function grabFrame(input, seconds, destination) {
  await new Promise((resolve, reject) => {
    // Seeking before the input keeps one frame cheap even on a long recording.
    const child = spawn(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', String(seconds),
      '-i', input, '-frames:v', '1', '-update', '1', '-y', destination], { windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', error => reject(new Error(`无法启动 ffmpeg：${error.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error('提取画面失败：' + (stderr.trim() || `ffmpeg 退出代码 ${code}`))));
  });
  const stat = await fs.stat(destination).catch(() => null);
  if (!stat || !stat.size) throw new Error('提取画面失败：该时间没有可用的视频画面。');
}

// Every subtitle that starts inside a slide's span becomes that slide's speaker notes.
function planSlides(times, segments = []) {
  if (!Array.isArray(times) || !times.length) throw new Error('没有可用的分页时间。');
  const usable = (Array.isArray(segments) ? segments : []).filter(segment =>
    segment && typeof segment.text === 'string' && segment.text.trim() && Number.isFinite(segment.start));
  return times.map((time, index) => {
    const end = index + 1 < times.length ? times[index + 1] : null;
    const notes = usable.filter(segment => segment.start >= time && (end === null || segment.start < end))
      .map(segment => segment.text.trim()).join('\n');
    return { time, end, notes };
  });
}

function renderCourseware(title, slides) {
  const heading = escapeHtml(title || '课件');
  const sections = slides.map((slide, index) => [
    '    <section>',
    `      <h2>第 ${index + 1} 页 · ${clock(slide.time)}</h2>`,
    `      <img src="${escapeHtml(slide.image)}" alt="第 ${index + 1} 页（${clock(slide.time)}）">`,
    slide.notes ? `      <pre class="notes">${escapeHtml(slide.notes)}</pre>` : '      <p class="notes empty">这一页没有对应字幕。</p>',
    '    </section>'
  ].join('\n')).join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading}</title>
  <style>
    body { margin: 0; padding: 24px; background: #f4f2eb; color: #22302b; font-family: "Microsoft YaHei", system-ui, sans-serif; }
    header { max-width: 960px; margin: 0 auto 24px; }
    h1 { font-size: 24px; margin: 0 0 6px; }
    header p { margin: 0; color: #6d7b74; font-size: 13px; }
    main { max-width: 960px; margin: 0 auto; display: grid; gap: 24px; }
    section { background: #fff; border: 1px solid #e2ddd0; border-radius: 10px; padding: 16px; }
    h2 { font-size: 14px; color: #6d7b74; margin: 0 0 10px; font-weight: 600; }
    img { width: 100%; height: auto; border-radius: 6px; background: #000; display: block; }
    .notes { margin: 12px 0 0; padding: 10px 12px; border-left: 3px solid #8aa79a; background: #f7f5ee;
      font-size: 13px; line-height: 1.6; white-space: pre-wrap; font-family: inherit; }
    .notes.empty { color: #98a49d; }
  </style>
</head>
<body>
  <header>
    <h1>${heading}</h1>
    <p>共 ${slides.length} 页 · 由片刻按画面换页自动切分，讲者备注取自该页时间段的字幕</p>
  </header>
  <main>
${sections}
  </main>
</body>
</html>
`;
}

// A folder per export keeps a previous courseware set from being mixed in.
function coursewareFolder(title) {
  const safe = String(title || '课件').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/[. ]+$/, '').slice(0, 60) || '课件';
  return safe + '-课件';
}

async function extractCourseware({ mediaPath, segments, title, directory, threshold = DEFAULT_THRESHOLD, mode = 'auto', fps = DEFAULT_SAMPLE_FPS, diffThreshold = DEFAULT_DIFF_THRESHOLD } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('请选择保存位置。');
  const detected = await detectSlidesSmart(mediaPath, { threshold, mode, fps, diffThreshold });
  const { times, truncated } = detected;
  const target = path.join(path.resolve(directory), coursewareFolder(title));
  await fs.mkdir(path.join(target, 'slides'), { recursive: true });
  const planned = planSlides(times, segments);
  const slides = [];
  for (const [index, slide] of planned.entries()) {
    const image = `slides/${String(index + 1).padStart(3, '0')}.png`;
    await grabFrame(path.resolve(mediaPath), slide.time, path.join(target, image));
    slides.push({ ...slide, image });
  }
  const html = renderCourseware(title, slides);
  const file = path.join(target, '课件.html');
  await fs.writeFile(file, html, 'utf8');
  return { slides: slides.length, file, truncated, duplicatesRemoved: detected.stats?.duplicatesRemoved || 0 };
}

// Same slide detection as the courseware export, but returning the frames so a
// deck builder can use them.
async function collectSlides({ mediaPath, segments, directory, threshold = DEFAULT_THRESHOLD, mode = 'auto', fps = DEFAULT_SAMPLE_FPS, diffThreshold = DEFAULT_DIFF_THRESHOLD } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('缺少存放截图的目录。');
  const detected = await detectSlidesSmart(mediaPath, { threshold, mode, fps, diffThreshold });
  const { times, truncated } = detected;
  const target = path.resolve(directory);
  await fs.mkdir(target, { recursive: true });
  const planned = planSlides(times, segments);
  const slides = [];
  for (const [index, slide] of planned.entries()) {
    const image = path.join(target, `slide-${String(index + 1).padStart(3, '0')}.png`);
    await grabFrame(path.resolve(mediaPath), slide.time, image);
    slides.push({ time: slide.time, image, notes: slide.notes });
  }
  return { slides, truncated, duplicatesRemoved: detected.stats?.duplicatesRemoved || 0 };
}

module.exports = {
  detectSlideChanges,
  detectSlidesBySampling,
  detectSlidesSmart,
  dedupeSampledFrames,
  frameDiff,
  planSlides,
  renderCourseware,
  extractCourseware,
  collectSlides,
  coursewareFolder,
  clock
};
