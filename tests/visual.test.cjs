const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ffmpeg } = require('../media-tools.cjs');
const { exportFrame, probeDurationSeconds, readGrayFrame } = require('../visual.cjs');

test('exports a real frame from a video with spaces and Unicode in its paths', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '片刻 frame '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, '源 video.mp4');
  const image = path.join(dir, '画面 output.png');
  const result = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:r=5:d=2', '-pix_fmt', 'yuv420p', '-y', video]);
  assert.equal(result.status, 0, String(result.stderr || result.error));
  assert.equal(await exportFrame(video, 0.5, image), image);
  const data = await fs.readFile(image);
  assert.deepEqual([...data.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  await assert.rejects(exportFrame(video, 20, image), /没有可用的视频画面/);
  assert.deepEqual(await fs.readFile(image), data);
});

test('rejects invalid input and failed extraction', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-frame-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'invalid.mp4');
  const image = path.join(dir, 'image.png');
  await fs.writeFile(video, 'not a video');
  await assert.rejects(exportFrame(path.join(dir, 'missing.mp4'), 0, image), /找不到视频/);
  await assert.rejects(exportFrame(video, -1, image), /非负数字/);
  await assert.rejects(exportFrame(video, NaN, image), /非负数字/);
  await assert.rejects(exportFrame(video, 0, video), /不能与视频相同/);
  await assert.rejects(exportFrame(video, 0, image), /提取画面失败/);
  assert.deepEqual(await fs.readdir(dir), ['invalid.mp4']);
});

test('probeDurationSeconds, readGrayFrame, and exportFrame cancellation/timeout', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '片刻 visual-extra '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'sample.mp4');
  const result = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=5:d=2', '-pix_fmt', 'yuv420p', '-y', video]);
  assert.equal(result.status, 0, String(result.stderr || result.error));

  const duration = await probeDurationSeconds(video);
  assert.ok(duration >= 1.8 && duration <= 2.2, 'duration should be ~2s, got ' + duration);
  assert.equal(await probeDurationSeconds(path.join(dir, 'missing.mp4')), 0);

  const grayBuf = await readGrayFrame(video, 0.5, { width: 32, height: 18 });
  assert.ok(Buffer.isBuffer(grayBuf) && grayBuf.length === 32 * 18);
  assert.equal(await readGrayFrame(video, 20, { width: 32, height: 18 }), null);

  const ac = new AbortController();
  ac.abort();
  const out = path.join(dir, 'aborted.jpg');
  await assert.rejects(exportFrame(video, 0.5, out, { signal: ac.signal }), /已取消/);
  assert.equal(await readGrayFrame(video, 0.5, { width: 32, height: 18, signal: ac.signal }), null);

  await assert.rejects(exportFrame(video, 0.5, path.join(dir, 'timedout.jpg'), { timeoutMs: 1 }), /超时/);
  assert.deepEqual(await fs.readdir(dir), ['sample.mp4']);
});
