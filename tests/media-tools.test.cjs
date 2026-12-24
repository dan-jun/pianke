'use strict';

// media-tools：抽音频的参数与校验（真跑 ffmpeg 的部分在 E2E 里）。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { audioArgs, extractAudio, ffmpeg, ffprobe, ytdlp, resolveFfmpeg, resolveNode } = require('../media-tools.cjs');

test('audioArgs 只留音频，输出 m4a', () => {
  const args = audioArgs('D:/视频/源.mp4', 'D:/产出/声音.m4a');
  assert.equal(args[args.indexOf('-i') + 1], path.resolve('D:/视频/源.mp4'));
  assert.ok(args.includes('-vn'), '不要画面');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.equal(args.at(-1), path.resolve('D:/产出/声音.m4a'));
});

test('extractAudio 校验保存路径和源文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-audio-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, '源.mp4');
  await fs.writeFile(media, 'not really a video');
  await assert.rejects(extractAudio(media, path.join(dir, '声音.mp3')), /M4A/);
  await assert.rejects(extractAudio(media, media.slice(0, -4) + '.m4a'.replace('.m4a', '') + media.slice(-4)), /./);
  await assert.rejects(extractAudio(path.join(dir, '不存在.mp4'), path.join(dir, '声音.m4a')), /找不到/);
  await assert.rejects(extractAudio('', path.join(dir, '声音.m4a')), /请选择/);
});

test('extractAudio 会在 ffmpeg 报错时把原因带出来', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-audio-bad-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, '假视频.mp4');
  await fs.writeFile(media, 'not really a video');
  await assert.rejects(extractAudio(media, path.join(dir, '声音.m4a')), /导出音频失败/);
});

test('ffmpeg / ffprobe 可以被环境变量覆盖', () => {
  const previous = { ffmpeg: process.env.PIANKE_FFMPEG, ffprobe: process.env.PIANKE_FFPROBE };
  process.env.PIANKE_FFMPEG = 'D:/tools/ffmpeg.exe';
  process.env.PIANKE_FFPROBE = 'D:/tools/ffprobe.exe';
  try {
    assert.equal(ffmpeg(), 'D:/tools/ffmpeg.exe');
    assert.equal(ffprobe(), 'D:/tools/ffprobe.exe');
  } finally {
    if (previous.ffmpeg === undefined) delete process.env.PIANKE_FFMPEG; else process.env.PIANKE_FFMPEG = previous.ffmpeg;
    if (previous.ffprobe === undefined) delete process.env.PIANKE_FFPROBE; else process.env.PIANKE_FFPROBE = previous.ffprobe;
  }
});

test('ytdlp 检查 PIANKE_YTDLP 并兜底回退到 yt-dlp', () => {
  const previous = process.env.PIANKE_YTDLP;
  try {
    delete process.env.PIANKE_YTDLP;
    assert.equal(ytdlp(), 'yt-dlp');
    process.env.PIANKE_YTDLP = '  D:/tools/yt-dlp.exe  ';
    assert.equal(ytdlp(), 'D:/tools/yt-dlp.exe');
    process.env.PIANKE_YTDLP = '   ';
    assert.equal(ytdlp(), 'yt-dlp');
  } finally {
    if (previous === undefined) delete process.env.PIANKE_YTDLP; else process.env.PIANKE_YTDLP = previous;
  }
});

test('resolveFfmpeg / resolveNode 支持环境变量与 PATH，缺失时不返回无效或空路径', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-resolve-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const fakeFfmpeg = path.join(dir, 'ffmpeg' + suffix);
  const fakeNode = path.join(dir, 'node' + suffix);
  await fs.writeFile(fakeFfmpeg, 'stub');
  await fs.writeFile(fakeNode, 'stub');

  const prev = { ffmpeg: process.env.PIANKE_FFMPEG, node: process.env.PIANKE_NODE, path: process.env.PATH };
  try {
    process.env.PIANKE_FFMPEG = fakeFfmpeg;
    process.env.PIANKE_NODE = fakeNode;
    process.env.PATH = '';
    assert.equal(resolveFfmpeg(), path.resolve(fakeFfmpeg));
    assert.equal(resolveNode(), path.resolve(fakeNode));

    delete process.env.PIANKE_FFMPEG;
    delete process.env.PIANKE_NODE;
    process.env.PATH = dir;
    assert.equal(resolveFfmpeg(), path.resolve(fakeFfmpeg));
    assert.equal(resolveNode(), path.resolve(fakeNode));

    process.env.PATH = '';
    assert.equal(resolveFfmpeg(), '');
    assert.equal(resolveNode(), '');

    process.env.PIANKE_FFMPEG = path.join(dir, 'missing-ffmpeg' + suffix);
    process.env.PIANKE_NODE = path.join(dir, 'missing-node' + suffix);
    assert.equal(resolveFfmpeg(), '');
    assert.equal(resolveNode(), '');
  } finally {
    if (prev.ffmpeg === undefined) delete process.env.PIANKE_FFMPEG; else process.env.PIANKE_FFMPEG = prev.ffmpeg;
    if (prev.node === undefined) delete process.env.PIANKE_NODE; else process.env.PIANKE_NODE = prev.node;
    if (prev.path === undefined) delete process.env.PATH; else process.env.PATH = prev.path;
  }
});
