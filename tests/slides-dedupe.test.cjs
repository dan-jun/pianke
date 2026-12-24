'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  frameDiff,
  dedupeSampledFrames,
  detectSlidesBySampling,
  detectSlidesSmart
} = require('../slides.cjs');
const { ffmpeg } = require('../media-tools.cjs');

test('frameDiff and dedupeSampledFrames collapse static frames and keep changed slides', () => {
  const black = Buffer.alloc(64 * 36, 0);
  const almostBlack = Buffer.alloc(64 * 36, 4);
  const white = Buffer.alloc(64 * 36, 240);

  assert.equal(frameDiff(black, black), 0);
  assert.ok(frameDiff(black, almostBlack) < 0.03);
  assert.ok(frameDiff(black, white) > 0.9);

  const result = dedupeSampledFrames([
    { time: 0, buffer: black },
    { time: 5, buffer: almostBlack },
    { time: 10, buffer: black },
    { time: 15, buffer: white },
    { time: 20, buffer: white }
  ], { diffThreshold: 0.08 });

  assert.deepEqual(result.times, [0, 15]);
  assert.equal(result.stats.sampled, 5);
  assert.equal(result.stats.unique, 2);
  assert.equal(result.stats.duplicatesRemoved, 3);
  assert.equal(result.truncated, false);
});

test('detectSlidesBySampling extracts and dedupes multi-slide video via ffmpeg', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-slides-sample-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'lecture.mp4');

  // 16s video: 0-6s navy, 6-11s white, 11-16s dark red
  const made = spawnSync(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=#112244:s=160x120:d=6:r=5',
    '-f', 'lavfi', '-i', 'color=c=#eeeeee:s=160x120:d=5:r=5',
    '-f', 'lavfi', '-i', 'color=c=#881122:s=160x120:d=5:r=5',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', video
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);

  const sampled = await detectSlidesBySampling(video, { fps: 0.5, diffThreshold: 0.08 });
  assert.equal(sampled.times.length, 3);
  assert.equal(sampled.times[0], 0);
  assert.ok(sampled.stats.duplicatesRemoved >= 4);

  const smart = await detectSlidesSmart(video, { mode: 'auto', fps: 0.2 });
  assert.ok(smart.times.length >= 2);
});
