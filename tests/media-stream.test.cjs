'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DEFAULT_CHUNK_BYTES, parseByteRange, serveFileRange, createLocalMediaServer } = require('../media-stream.cjs');

test('parseByteRange handles closed, open-ended 1MB chunked, suffix, and invalid ranges', () => {
  const size = 5 * 1024 * 1024;
  assert.equal(parseByteRange(null, size), null);
  assert.deepEqual(parseByteRange('bytes=0-99', size), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=100-', size), { start: 100, end: 100 + DEFAULT_CHUNK_BYTES - 1 });
  assert.deepEqual(parseByteRange('bytes=-512', size), { start: size - 512, end: size - 1 });
  assert.equal(parseByteRange('bytes=99999999-', size).invalid, true);
  assert.equal(parseByteRange('bytes=-0', size).invalid, true);
  assert.equal(parseByteRange('items=0-10', size).invalid, true);
});

async function sampleMedia(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-stream-'));
  const file = path.join(dir, 'sample.mp4');
  t.after(async () => {
    try {
      await fs.unlink(file);
    } finally {
      await fs.rmdir(dir);
    }
  });
  const payload = Buffer.alloc(2 * DEFAULT_CHUNK_BYTES + 500, 0x41);
  payload.write('PIANKE_START', 0);
  payload.write('PIANKE_MID', DEFAULT_CHUNK_BYTES);
  payload.write('PIANKE_TAIL', payload.length - 11);
  await fs.writeFile(file, payload);
  return { file, payload };
}

const protocolUrl = 'pianke-media://library/sample';
const contentType = 'video/mp4';

test('Electron protocol streams open ranges through EOF and serves exact closed and suffix ranges', { timeout: 10000 }, async t => {
  const { file, payload } = await sampleMedia(t);
  const size = payload.length;
  const respond = (method, range) => serveFileRange({
    filePath: file,
    contentType,
    request: new Request(protocolUrl, { method, headers: range ? { Range: range } : {} })
  });

  for (const { range, start, end } of [
    { range: 'bytes=0-', start: 0, end: size - 1 },
    { range: 'bytes=512-', start: 512, end: size - 1 },
    { range: 'bytes=1048576-1048585', start: 1048576, end: 1048585 },
    { range: 'bytes=-11', start: size - 11, end: size - 1 }
  ]) {
    const response = await respond('GET', range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), contentType);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + size);
    assert.equal(response.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload.subarray(start, end + 1));
  }

  const head = await respond('HEAD', 'bytes=512-');
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-range'), 'bytes 512-' + (size - 1) + '/' + size);
  assert.equal(head.headers.get('content-length'), String(size - 512));
  assert.equal(head.body, null);

  const full = await respond('GET');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-range'), null);
  assert.equal(full.headers.get('content-length'), String(size));
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);

  const invalid = await respond('GET', 'bytes=' + size + '-');
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + size);
  assert.equal(invalid.body, null);
});

test('protocol closes file handles and limits buffering before a GET is canceled', { timeout: 10000 }, async t => {
  const { file, payload } = await sampleMedia(t);
  const open = fs.open;
  let handle;
  let stream;
  t.mock.method(fs, 'open', async (...args) => {
    handle = await open(...args);
    const createReadStream = handle.createReadStream.bind(handle);
    t.mock.method(handle, 'createReadStream', options => {
      stream = createReadStream(options);
      return stream;
    });
    return handle;
  });
  const respond = method => serveFileRange({
    filePath: file,
    contentType,
    request: new Request(protocolUrl, { method, headers: { Range: 'bytes=0-' } })
  });

  const head = await respond('HEAD');
  assert.equal(head.status, 206);
  assert.equal(handle.fd, -1);

  const completed = await respond('GET');
  const completedClose = once(handle, 'close');
  assert.equal((await completed.arrayBuffer()).byteLength, payload.length);
  await completedClose;
  assert.equal(handle.fd, -1);

  const canceled = await respond('GET');
  const canceledClose = once(handle, 'close');
  try {
    const paused = await Promise.race([
      once(stream, 'pause').then(() => true),
      once(stream, 'end').then(() => false)
    ]);
    assert.ok(paused, 'the response applies backpressure before reaching EOF');
    assert.ok(stream.bytesRead > 0 && stream.bytesRead <= 2 * stream.readableHighWaterMark);
  } finally {
    await canceled.body.cancel();
    await canceledClose;
  }
  assert.equal(handle.fd, -1);
});

test('the LAN HTTP request wrapper keeps the open range capped at 1 MiB', { timeout: 10000 }, async t => {
  const { file, payload } = await sampleMedia(t);
  const direct = await serveFileRange({
    filePath: file,
    contentType,
    // The LAN server supplies the same URL as Electron, inside its HTTP request wrapper.
    request: { url: protocolUrl, method: 'GET', headers: { get: name => (name === 'range' ? 'bytes=0-' : null) } }
  });
  assert.equal(direct.status, 206);
  assert.equal(direct.headers.get('content-length'), String(DEFAULT_CHUNK_BYTES));
  assert.equal(direct.headers.get('content-range'), 'bytes 0-' + (DEFAULT_CHUNK_BYTES - 1) + '/' + payload.length);
  assert.deepEqual(Buffer.from(await direct.arrayBuffer()), payload.subarray(0, DEFAULT_CHUNK_BYTES));
});

test('the loopback HTTP server keeps the open range capped at 1 MiB', { timeout: 10000 }, async t => {
  const { file, payload } = await sampleMedia(t);
  const server = createLocalMediaServer({
    resolveTarget: pathname => (pathname === '/video/demo' ? { filePath: file, contentType } : null)
  });
  t.after(() => server.close());
  const { port } = await server.start();
  assert.ok(port > 0);

  const url = server.urlFor('/video/demo');
  const get = (url, range) => fetch(url, {
    headers: range ? { Range: range } : {},
    signal: AbortSignal.timeout(5000)
  });
  const partial = await get(url, 'bytes=512-');
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-length'), String(DEFAULT_CHUNK_BYTES));
  assert.equal(partial.headers.get('content-range'), 'bytes 512-' + (512 + DEFAULT_CHUNK_BYTES - 1) + '/' + payload.length);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), payload.subarray(512, 512 + DEFAULT_CHUNK_BYTES));

  const explicit = await get(url, 'bytes=1048576-1048585');
  assert.equal(explicit.status, 206);
  assert.equal(Buffer.from(await explicit.arrayBuffer()).toString(), 'PIANKE_MID');

  const invalid = await get(url, 'bytes=99999999-');
  assert.equal(invalid.status, 416);

  const missing = await get(server.urlFor('/video/unknown'));
  assert.equal(missing.status, 404);
});
