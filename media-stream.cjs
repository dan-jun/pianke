'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// 对标 BibiGPT app_core::local_server：默认按 1024KB 分块流式返回开放式 Range。
const DEFAULT_CHUNK_BYTES = 1024 * 1024;

function parseByteRange(rangeHeader, size, { maxChunkBytes = DEFAULT_CHUNK_BYTES } = {}) {
  if (!rangeHeader) return null;
  if (!Number.isFinite(size) || size <= 0) return { invalid: true };
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!match) return { invalid: true };
  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) return { invalid: true };

  let start;
  let end;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else if (endStr) {
    start = Number(startStr);
    end = Math.min(size - 1, Number(endStr));
  } else {
    start = Number(startStr);
    end = maxChunkBytes > 0 ? Math.min(size - 1, start + maxChunkBytes - 1) : size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
    return { invalid: true };
  }
  return { start, end };
}

async function serveFileRange({
  filePath,
  contentType,
  request,
  memoryBuffer = null,
  maxChunkBytes = DEFAULT_CHUNK_BYTES
}) {
  if (!contentType || !['GET', 'HEAD'].includes(request?.method)) {
    return new Response(null, { status: 404 });
  }
  let file = null;
  let stream;
  try {
    const data = Buffer.isBuffer(memoryBuffer) ? memoryBuffer : null;
    if (!data) file = await fs.promises.open(filePath, 'r');
    const stat = data ? { isFile: () => true, size: data.length } : await file.stat();
    if (!stat.isFile() || !stat.size) return new Response(null, { status: 404 });

    const rangeHeader = request.headers?.get ? request.headers.get('range') : request.headers?.range;
    const size = stat.size;
    // The LAN server also supplies a pianke-media URL, but wraps its HTTP request in a plain object.
    // Return the full requested interval to Chromium's custom protocol loader.
    const customProtocol = request instanceof Request && request.url.startsWith('pianke-media://');
    const parsed = parseByteRange(rangeHeader, size, { maxChunkBytes: customProtocol ? 0 : maxChunkBytes });
    if (parsed && parsed.invalid) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }

    const start = parsed ? parsed.start : 0;
    const end = parsed ? parsed.end : size - 1;
    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1)
    };
    if (parsed) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const status = parsed ? 206 : 200;

    if (request.method === 'HEAD') return new Response(null, { status, headers });
    if (data) return new Response(data.subarray(start, end + 1), { status, headers });
    stream = file.createReadStream({ start, end, autoClose: true, signal: request.signal });
    file = null;
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark: stream.readableHighWaterMark, size: chunk => chunk.byteLength }
    });
    return new Response(body, { status, headers });
  } catch {
    stream?.destroy();
    return new Response(null, { status: 404 });
  } finally {
    await file?.close().catch(() => {});
  }
}

function createLocalMediaServer({ resolveTarget, maxChunkBytes = DEFAULT_CHUNK_BYTES } = {}) {
  if (typeof resolveTarget !== 'function') {
    throw new Error('createLocalMediaServer 需要提供 resolveTarget。');
  }
  let server = null;
  let listeningPort = 0;

  async function handleRequest(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const target = await resolveTarget(url.pathname, url);
      if (!target || !target.filePath || !target.contentType) {
        res.writeHead(404);
        res.end();
        return;
      }
      const response = await serveFileRange({
        filePath: target.filePath,
        contentType: target.contentType,
        memoryBuffer: target.memoryBuffer || null,
        maxChunkBytes,
        request: {
          method: req.method,
          headers: {
            get: name => {
              const value = req.headers[String(name).toLowerCase()];
              return Array.isArray(value) ? value.join(', ') : value ?? null;
            }
          }
        }
      });
      const headers = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      res.writeHead(response.status, headers);
      if (!response.body || req.method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }

  return {
    start() {
      if (server) return Promise.resolve({ port: listeningPort });
      return new Promise((resolve, reject) => {
        const instance = http.createServer((req, res) => { handleRequest(req, res); });
        instance.on('error', reject);
        instance.listen(0, '127.0.0.1', () => {
          server = instance;
          const addr = instance.address();
          listeningPort = typeof addr === 'object' && addr ? addr.port : 0;
          resolve({ port: listeningPort });
        });
      });
    },
    close() {
      return new Promise(resolve => {
        if (!server) { resolve(); return; }
        const closing = server;
        server = null;
        listeningPort = 0;
        closing.close(() => resolve());
      });
    },
    port() {
      return listeningPort;
    },
    urlFor(pathname) {
      const clean = String(pathname || '').startsWith('/') ? pathname : '/' + String(pathname || '');
      return listeningPort ? `http://127.0.0.1:${listeningPort}${clean}` : '';
    }
  };
}

module.exports = {
  DEFAULT_CHUNK_BYTES,
  parseByteRange,
  serveFileRange,
  createLocalMediaServer
};
