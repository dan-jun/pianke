'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { concatVideos, shiftSegments } = require('../merge.cjs');
const { ffmpeg, ffprobe } = require('../media-tools.cjs');

function clip(dir, name, color, seconds) {
  const file = path.join(dir, name);
  const made = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', file],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);
  return file;
}

test('shiftSegments keeps order and moves times by the offset', () => {
  const shifted = shiftSegments([{ id: 'x', start: 0, end: 1, text: 'a', marked: true }, { start: 1, end: 2, text: 'b' }], 30);
  assert.deepEqual(shifted, [
    { id: 'x', start: 30, end: 31, text: 'a', marked: true },
    { start: 31, end: 32, text: 'b' }
  ]);
  assert.deepEqual(shiftSegments([], 5), []);
  assert.deepEqual(shiftSegments(undefined, 5), []);
});

test('rejects invalid input before running ffmpeg', async () => {
  await assert.rejects(concatVideos({ files: ['a.mp4'], output: 'x.mp4' }), /至少选择两个/);
  await assert.rejects(concatVideos({ files: ['a.mp4', 'b.mp4'], output: 'x.webm' }), /MP4/);
  await assert.rejects(concatVideos({ files: [path.join(os.tmpdir(), 'nope-1.mp4'), path.join(os.tmpdir(), 'nope-2.mp4')], output: 'x.mp4' }), /找不到/);
});

test('merges two clips into one file of the summed length', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = clip(dir, 'a.mp4', '#224433', 1);
  const second = clip(dir, 'b.mp4', '#442244', 2);
  const output = path.join(dir, '合并.mp4');
  const result = await concatVideos({ files: [first, second], output });
  assert.equal(result.file, output);
  const probed = spawnSync(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', output], { encoding: 'utf8' });
  const seconds = Number(probed.stdout.trim());
  assert.ok(seconds > 2.4 && seconds < 3.4, 'duration ' + seconds);
  const streams = spawnSync(ffprobe(), ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output], { encoding: 'utf8' });
  assert.match(streams.stdout, /video/);
  assert.match(streams.stdout, /audio/);
});
