'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { detectSlideChanges, planSlides, renderCourseware, extractCourseware, coursewareFolder, clock } = require('../slides.cjs');
const { ffmpeg } = require('../media-tools.cjs');

const demo = path.join(__dirname, '..', 'demo', 'demo.mp4');

function coloredSlides(file) {
  const result = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=160x120:d=1:r=10',
    '-f', 'lavfi', '-i', 'color=c=white:s=160x120:d=1:r=10',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', file],
  { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || 'fixture failed');
}

test('clock prints minutes and pads seconds', () => {
  assert.equal(clock(0), '00:00');
  assert.equal(clock(9.6), '00:09');
  assert.equal(clock(75), '01:15');
  assert.equal(clock(3725), '01:02:05');
});

test('detects the frame where the picture changes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slides-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '两面.mp4');
  coloredSlides(file);
  const { times, truncated } = await detectSlideChanges(file);
  assert.equal(times[0], 0, 'The first slide always starts at zero');
  assert.ok(times.length >= 2, 'Expected a change at one second, got ' + times.join(','));
  assert.ok(times.some(time => Math.abs(time - 1) <= 0.25), 'Change time ' + times.join(','));
  assert.equal(truncated, false);
  await assert.rejects(detectSlideChanges(path.join(dir, 'missing.mp4')), /换页检测失败/);
  await assert.rejects(detectSlideChanges(file, { threshold: 1.5 }), /0 到 1/);
});

test('the bundled demo video yields at least one slide starting at zero', async () => {
  const { times } = await detectSlideChanges(demo);
  assert.equal(times[0], 0);
  assert.deepEqual([...times].sort((a, b) => a - b), times);
});

test('speaker notes come from the subtitles inside each slide span', () => {
  const segments = [
    { start: 0.5, text: '第一页的话' },
    { start: 3.2, text: '第一页第二句' },
    { start: 6.4, text: '第二页的话' },
    { start: 7, text: '   ' },
    { start: 'bad', text: '忽略' }
  ];
  assert.deepEqual(planSlides([0, 6], segments), [
    { time: 0, end: 6, notes: '第一页的话\n第一页第二句' },
    { time: 6, end: null, notes: '第二页的话' }
  ]);
  assert.deepEqual(planSlides([0], []), [{ time: 0, end: null, notes: '' }]);
  assert.throws(() => planSlides([], []), /没有可用的分页时间/);
});

test('the html escapes its inputs and lists one section per slide', () => {
  const html = renderCourseware('标题 <script>', [
    { time: 0, image: 'slides/001.png', notes: '带 <b> 标签的备注' },
    { time: 75, image: 'slides/002.png', notes: '' }
  ]);
  assert.match(html, /<title>标题 &lt;script&gt;<\/title>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /带 &lt;b&gt; 标签的备注/);
  assert.match(html, /第 1 页 · 00:00/);
  assert.match(html, /第 2 页 · 01:15/);
  assert.match(html, /slides\/002\.png/);
  assert.match(html, /这一页没有对应字幕。/);
  assert.equal((html.match(/<section>/g) || []).length, 2);
});

test('writes one folder with the images and the courseware page', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slides-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const movie = path.join(dir, '课程 录像.mp4');
  coloredSlides(movie);
  const result = await extractCourseware({
    mediaPath: movie, title: '第一课: 光照/浇水', directory: dir,
    segments: [{ start: 0, text: '先讲光照' }, { start: 1.2, text: '再讲浇水' }]
  });
  assert.ok(result.slides >= 2);
  assert.equal(path.basename(path.dirname(result.file)), '第一课_ 光照_浇水-课件');
  assert.equal(path.basename(result.file), '课件.html');
  assert.equal(result.truncated, false);
  const html = await fs.readFile(result.file, 'utf8');
  assert.match(html, /先讲光照/);
  assert.match(html, /再讲浇水/);
  const images = await fs.readdir(path.join(path.dirname(result.file), 'slides'));
  assert.equal(images.length, result.slides);
  for (const image of images) assert.ok((await fs.stat(path.join(path.dirname(result.file), 'slides', image))).size > 100);
  // A second export overwrites its own folder instead of piling up folders.
  await extractCourseware({ mediaPath: movie, title: '第一课: 光照/浇水', directory: dir, segments: [] });
  assert.deepEqual((await fs.readdir(dir)).sort(), ['第一课_ 光照_浇水-课件', '课程 录像.mp4'].sort());
  await assert.rejects(extractCourseware({ mediaPath: movie, title: 'x', directory: '', segments: [] }), /保存位置/);
});

test('the folder name stays usable on windows', () => {
  assert.equal(coursewareFolder('a<b>c:d/e\\f|g?h*'), 'a_b_c_d_e_f_g_h_-课件');
  assert.equal(coursewareFolder(''), '课件-课件');
});
