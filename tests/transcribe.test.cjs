const test = require('node:test');
const assert = require('node:assert/strict');
const { transcribe } = require('../transcribe.cjs');

test('rejects missing media with a clear error', async () => {
  await assert.rejects(transcribe('missing-video.mp4'), /找不到视频或音频文件/);
});
