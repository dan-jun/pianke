const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRecorder } = require('../recorder.cjs');

test('writes ordered chunks and finishes idempotently', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const recorder = createRecorder(path.join(dir, 'recordings'));
  const file = await recorder.start();
  const first = new Uint8Array([1, 2]);
  const writes = [recorder.append(first), recorder.append(new Uint8Array([3, 4]))];
  first[0] = 9;
  const finish = recorder.finish();
  assert.equal(await finish, file);
  assert.equal(await recorder.finish(), file);
  await Promise.all(writes);
  assert.deepEqual([...await fs.readFile(file)], [1, 2, 3, 4]);
  await assert.rejects(recorder.append(new Uint8Array([5])));
});

test('cancellation removes only its own file and is repeatable', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const keep = path.join(dir, 'keep.webm');
  await fs.writeFile(keep, 'keep');
  const recorder = createRecorder(dir);
  const file = await recorder.start();
  const write = recorder.append(new Uint8Array([1]));
  await Promise.all([write, recorder.cancel(), recorder.cancel()]);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(await fs.readFile(keep, 'utf8'), 'keep');
});

test('validates directory and chunks without corrupting the recording', async t => {
  assert.throws(() => createRecorder('relative'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const recorder = createRecorder(dir, { maxChunkBytes: 2 });
  await recorder.start();
  await assert.rejects(recorder.append('bad'), TypeError);
  await assert.rejects(recorder.append(new Uint8Array(3)), RangeError);
  await recorder.append(new Uint8Array([7]));
  assert.deepEqual([...await fs.readFile(await recorder.finish())], [7]);
});

test('reports the recorder state before starting and after cancelling', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const recorder = createRecorder(dir);
  await assert.rejects(recorder.append(new Uint8Array([1])), /not recording/);
  await assert.rejects(recorder.finish(), /not recording/);
  // Cancelling an idle recorder is harmless and repeatable.
  await recorder.cancel();
  await recorder.cancel();
  await assert.rejects(recorder.start(), /already been started/);
  assert.deepEqual(await fs.readdir(dir), []);
});
