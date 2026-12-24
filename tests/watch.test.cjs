'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFolderWatcher, isMediaFile } = require('../watch.cjs');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('only media extensions are treated as importable', () => {
  for (const name of ['a.mp4', 'B.MKV', 'c.wav', 'd.m4a', 'e.ogg']) assert.equal(isMediaFile(name), true);
  for (const name of ['a.srt', 'a.txt', 'a.mp4.tmp', 'a']) assert.equal(isMediaFile(name), false);
});

test('imports a settled file once and ignores temporary files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watch-'));
  const seen = [];
  const watcher = createFolderWatcher(dir, { onFile: file => seen.push(path.basename(file)), settleMs: 120, pollMs: 40 });
  t.after(() => { watcher.close(); return fs.rm(dir, { recursive: true, force: true }); });
  await fs.writeFile(path.join(dir, 'notes.srt'), 'ignored');
  await fs.writeFile(path.join(dir, 'clip.mp4'), Buffer.alloc(1024));
  await wait(500);
  assert.deepEqual(seen, ['clip.mp4']);
  // Editing an existing file makes the watcher report it again.
  await fs.appendFile(path.join(dir, 'clip.mp4'), Buffer.alloc(16));
  await wait(500);
  assert.deepEqual(seen, ['clip.mp4', 'clip.mp4']);
});

test('drops a file that disappears before it settles', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watch-'));
  const seen = [];
  const watcher = createFolderWatcher(dir, { onFile: file => seen.push(file), settleMs: 200, pollMs: 40 });
  t.after(() => { watcher.close(); return fs.rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'gone.wav');
  await fs.writeFile(file, Buffer.alloc(64));
  await fs.unlink(file);
  await wait(500);
  assert.deepEqual(seen, []);
  assert.equal(watcher.pending(), 0);
});

test('rejects a relative directory and a missing callback', () => {
  assert.throws(() => createFolderWatcher('relative', { onFile: () => {} }), TypeError);
  assert.throws(() => createFolderWatcher(path.resolve('.'), {}), TypeError);
});
