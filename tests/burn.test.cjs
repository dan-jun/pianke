'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { burnSubtitles, burnStyle } = require('../burn.cjs');
const { ffmpeg, ffprobe } = require('../media-tools.cjs');

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.status}`);
  return result.stdout;
}

async function fixture(dir) {
  const media = path.join(dir, '源视频.mp4');
  run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=2:r=10',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', media]);
  const subtitle = path.join(dir, '字幕.srt');
  await fs.writeFile(subtitle, '1\n00:00:00,200 --> 00:00:01,200\n测试字幕\n', 'utf8');
  return { media, subtitle };
}

test('burns subtitles into a new MP4 without touching the source', async t => {  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'burn-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { media, subtitle } = await fixture(dir);
  const before = await fs.stat(media);
  const output = path.join(dir, '烧录结果.mp4');
  assert.equal(await burnSubtitles(media, subtitle, output), output);
  const info = JSON.parse(run(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', output]));
  assert.ok(Number(info.format.duration) > 1.5 && Number(info.format.duration) < 2.5, 'Duration ' + info.format.duration);
  assert.ok(info.streams.some(stream => stream.codec_type === 'video'));
  assert.ok((await fs.stat(output)).size > 512);
  assert.equal((await fs.stat(media)).size, before.size);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['字幕.srt', '源视频.mp4', '烧录结果.mp4'].sort());
});

test('burnStyle turns font size / position / outline into a force_style string', () => {
  assert.equal(burnStyle(), 'FontName=Microsoft YaHei,FontSize=16,Outline=1,Shadow=0,MarginV=16,Alignment=2');
  assert.equal(burnStyle({ fontSize: 28, position: 'middle', outline: 0 }),
    'FontName=Microsoft YaHei,FontSize=28,Outline=0,Shadow=0,MarginV=0,Alignment=5');
  assert.equal(burnStyle({ fontSize: 22, position: 'top' }),
    'FontName=Microsoft YaHei,FontSize=22,Outline=1,Shadow=0,MarginV=16,Alignment=8');
  // 越界夹到边界，未知位置退回底部
  assert.match(burnStyle({ fontSize: 999, position: 'nowhere', outline: 9 }), /FontSize=60,Outline=4,Shadow=0,MarginV=16,Alignment=2$/);
  assert.match(burnStyle({ fontSize: 1 }), /FontSize=10/);
});

test('burnStyle rejects non-numeric settings instead of guessing', () => {
  assert.throws(() => burnStyle({ fontSize: 'big' }), /字号无效/);
  assert.throws(() => burnStyle({ outline: '粗' }), /描边无效/);
});

test('burns with a custom caption style', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'burn-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { media, subtitle } = await fixture(dir);
  const output = path.join(dir, '大字号.mp4');
  await burnSubtitles(media, subtitle, output, { style: burnStyle({ fontSize: 30, position: 'top', outline: 2 }) });
  assert.ok((await fs.stat(output)).size > 512, '自定义样式也要能烧出视频');
});

test('rejects invalid destinations and keeps existing output on failure', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'burn-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { media, subtitle } = await fixture(dir);
  await assert.rejects(burnSubtitles(media, subtitle, media), /不能与源视频相同/);
  await assert.rejects(burnSubtitles(media, subtitle, path.join(dir, 'out.srt')), /MP4/);
  await assert.rejects(burnSubtitles(path.join(dir, 'missing.mp4'), subtitle, path.join(dir, 'out.mp4')), /找不到视频/);
  await assert.rejects(burnSubtitles(media, path.join(dir, 'missing.srt'), path.join(dir, 'out.mp4')), /找不到字幕/);
  const empty = path.join(dir, 'empty.srt');
  await fs.writeFile(empty, '');
  await assert.rejects(burnSubtitles(media, empty, path.join(dir, 'out.mp4')), /找不到字幕/);
  const output = path.join(dir, '既有.mp4');
  await fs.writeFile(output, 'keep');
  const broken = path.join(dir, 'broken.mp4');
  await fs.writeFile(broken, 'not a video');
  await assert.rejects(burnSubtitles(broken, subtitle, output), /烧录失败/);
  assert.equal(await fs.readFile(output, 'utf8'), 'keep');
});
