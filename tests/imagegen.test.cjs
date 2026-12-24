'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { generateImages, generationsUrl } = require('../imagegen.cjs');

const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 7)]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 3)]);
const settings = { endpoint: 'https://images.example.com/v1', key: 'secret', model: 'flux-schnell' };

function responder(handler) {
  const calls = [];
  const request = async (url, options = {}) => { calls.push({ url, options }); return handler(url, options, calls.length); };
  return { request, calls };
}

const json = body => Response.json(body);

test('builds the generations endpoint from a base url or a full one', () => {
  assert.equal(generationsUrl('https://api.example.com/v1'), 'https://api.example.com/v1/images/generations');
  assert.equal(generationsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/images/generations');
  assert.equal(generationsUrl('https://api.example.com/v1/images/generations'), 'https://api.example.com/v1/images/generations');
  assert.throws(() => generationsUrl('ftp://example.com'), /http 或 https/);
  assert.throws(() => generationsUrl('https://user:pass@example.com'), /用户名或密码/);
  assert.throws(() => generationsUrl('nope'), /有效的接口地址/);
});

test('validates every input before calling the endpoint', async () => {
  let called = false;
  const request = async () => { called = true; return json({ data: [] }); };
  const base = { prompt: '一只猫', count: 1, size: '1024x1024', directory: os.tmpdir() };
  const options = { ...settings, request };
  await assert.rejects(generateImages({ ...base, prompt: ' ' }, options), /画面要求/);
  await assert.rejects(generateImages({ ...base, prompt: 'x'.repeat(2001) }, options), /2000/);
  await assert.rejects(generateImages({ ...base, count: 0 }, options), /1 到 4/);
  await assert.rejects(generateImages({ ...base, count: 5 }, options), /1 到 4/);
  await assert.rejects(generateImages({ ...base, count: 1.5 }, options), /1 到 4/);
  await assert.rejects(generateImages({ ...base, size: 'big' }, options), /1024x1024/);
  await assert.rejects(generateImages({ ...base, directory: '' }, options), /保存位置/);
  await assert.rejects(generateImages(base, { ...options, key: '' }), /API 密钥/);
  await assert.rejects(generateImages(base, { ...options, model: '' }), /模型名/);
  assert.equal(called, false, 'No request may be sent for invalid input');
});

test('writes base64 images and sends the expected request', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'imagegen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { request, calls } = responder(() => json({ data: [{ b64_json: png.toString('base64') }, { b64_json: jpeg.toString('base64') }] }));
  const result = await generateImages({ prompt: ' 雨天的街道 ', count: 2, size: '512x512', directory: dir },
    { ...settings, request, now: () => new Date(2024, 0, 2, 3, 4, 5) });
  assert.equal(result.files.length, 2);
  assert.equal(path.basename(result.files[0]), '配图-20240102-030405-1.png');
  assert.equal(path.basename(result.files[1]), '配图-20240102-030405-2.jpg');
  assert.deepEqual([...await fs.readFile(result.files[0])], [...png]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://images.example.com/v1/images/generations');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, { model: 'flux-schnell', prompt: '雨天的街道', n: 2, size: '512x512' });
});

test('downloads image urls when the provider returns links', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'imagegen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { request, calls } = responder((url) => url.endsWith('/images/generations')
    ? json({ data: [{ url: 'https://cdn.example.com/a.png' }] })
    : new Response(png, { status: 200 }));
  const result = await generateImages({ prompt: 'x', count: 1, directory: dir }, { ...settings, request });
  assert.equal(result.files.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://cdn.example.com/a.png');
  assert.ok((await fs.stat(result.files[0])).size >= png.length);
});

test('rejects empty, malformed and non-image responses without leaving files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'imagegen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = { prompt: 'x', count: 2, directory: dir };
  await assert.rejects(generateImages(base, { ...settings, request: async () => json({ data: [] }) }), /没有返回图片/);
  await assert.rejects(generateImages(base, { ...settings, request: async () => json({ nope: 1 }) }), /没有返回图片/);
  await assert.rejects(generateImages(base, { ...settings, request: async () => new Response('', { status: 401 }) }), /未通过验证/);
  await assert.rejects(generateImages(base, { ...settings, request: async () => new Response('not json') }), /格式有误/);
  // First image is fine, second is not an image: the partial batch must go.
  await assert.rejects(generateImages(base, {
    ...settings,
    request: async () => json({ data: [{ b64_json: png.toString('base64') }, { b64_json: Buffer.from('nope').toString('base64') }] })
  }), /不是 PNG/);
  assert.deepEqual(await fs.readdir(dir), []);
  await assert.rejects(generateImages(base, { ...settings, request: async () => json({ data: [{ note: 'no image' }] }) }), /既没有图片数据也没有地址/);
});
