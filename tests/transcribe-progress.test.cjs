'use strict';

// transcribe：进度行的解析、环境变量透传、用假 python 打通「进度回调 → 字幕结果」。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { transcribe, parseProgressLine } = require('../transcribe.cjs');

test('parseProgressLine 只认 PROGRESS 行，坏行返回 null', () => {
  assert.deepEqual(parseProgressLine('PROGRESS {"done":12.5,"total":156.7,"cues":8}'), { done: 12.5, total: 156.7, cues: 8 });
  assert.deepEqual(parseProgressLine('PROGRESS {"done":3}'), { done: 3, total: 0, cues: 0 });
  assert.equal(parseProgressLine('别的输出'), null);
  assert.equal(parseProgressLine('PROGRESS 不是 json'), null);
  assert.equal(parseProgressLine('PROGRESS {"total":10}'), null);
  assert.equal(parseProgressLine(null), null);
});

test('把转写模式与模型目录通过环境变量传给 worker', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-transcribe-env-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, '音频.mp4');
  await fs.writeFile(media, 'fake');
  const dump = path.join(dir, 'env.json');
  // 假 worker（用 node 跑）：把收到的环境变量写进文件，再输出一份合法字幕。
  const fakeWorker = path.join(dir, 'fake-worker.cjs');
  await fs.writeFile(fakeWorker, [
    "const fs = require('node:fs');",
    'fs.writeFileSync(' + JSON.stringify(dump) + ', JSON.stringify({ size: process.env.PIANKE_WHISPER_SIZE || \'\', root: process.env.PIANKE_WHISPER_ROOT || \'\' }));',
    'process.stdout.write(JSON.stringify([{ start: 0, end: 2, text: \'ok\' }]));'
  ].join('\n'), 'utf8');

  const segments = await transcribe(media, {
    python: process.execPath,
    pythonArgs: [],
    worker: fakeWorker,
    env: { PIANKE_WHISPER_SIZE: 'base', PIANKE_WHISPER_ROOT: 'D:/models/hub' }
  });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].text, 'ok');
  const seen = JSON.parse(await fs.readFile(dump, 'utf8'));
  assert.deepEqual(seen, { size: 'base', root: 'D:/models/hub' });
});

test('假 python：进度行被切包也能回调到，最终返回字幕', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-transcribe-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, '音频.mp4');
  await fs.writeFile(media, 'fake');
  // 假 python 收到 ['-X','utf8',worker,media]；node 认不得 -X，所以直接用 node 跑一个脚本。
  const fakePython = path.join(dir, 'fake-python.cjs');
  await fs.writeFile(fakePython, [
    'const lines = [',
    "  'PROGRESS ' + JSON.stringify({ done: 10, total: 100, cues: 2 }),",
    "  'PROGRESS ' + JSON.stringify({ done: 55, total: 100, cues: 7 }),",
    "  '这里是一句普通日志'",
    '];',
    'for (const line of lines) process.stderr.write(line + String.fromCharCode(10));',
    "process.stdout.write(JSON.stringify([{ start: 0, end: 2, text: '第一句' }, { start: 2, end: 4, text: '第二句' }]));"
  ].join('\n'), 'utf8');

  const seen = [];
  const segments = await transcribe(media, { python: process.execPath, pythonArgs: [], worker: fakePython, onProgress: info => seen.push(info) });
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, '第一句');
  assert.deepEqual(seen.map(item => item.done), [10, 55], '两行进度都要回调到');
  assert.equal(seen[0].total, 100);
});
