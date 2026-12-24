const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { askFrame } = require('../vision.cjs');

const segments = [{ id: 'a', start: 5, end: 10, text: '附近字幕' }, { id: 'b', start: 200, end: 205, text: '远处字幕' }, { id: 'c', start: 11, end: 15, text: '另一句' }];
const input = { question: '这是什么？', time: 10, segments };
const reply = content => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });
async function withImage(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-vision-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const imagePath = path.join(dir, 'frame.png');
  await fs.writeFile(imagePath, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  return imagePath;
}

test('sends one image and only nearby subtitles, mapping valid citation numbers', async t => {
  const imagePath = await withImage(t);
  const result = await askFrame({ ...input, imagePath }, { key: 'test', request: async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'deepseek-flash');
    const parts = body.messages[1].content;
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
    const data = JSON.parse(parts[0].text);
    assert.deepEqual(data.subtitles.map(s => s.text), ['附近字幕', '另一句']);
    assert.equal(data.time, 10);
    return reply({ text: ' 回答 ', citations: [2, 1, 2, 0, 3, '1'] });
  } });
  assert.deepEqual(result, { text: '回答', citations: ['c', 'a'] });
});

test('allows image-only answers and discards invented citations', async t => {
  const imagePath = await withImage(t);
  assert.deepEqual(await askFrame({ ...input, imagePath, segments: [] }, { key: 'test', request: async () => reply({ text: '画面', citations: [1] }) }), { text: '画面', citations: [] });
});

test('rejects invalid paths, image formats, size, input and unsupported provider before request', async t => {
  const imagePath = await withImage(t);
  const never = async () => { throw new Error('unexpected request'); };
  const opts = { key: 'test', request: never };
  await assert.rejects(askFrame({ ...input, imagePath }, { ...opts, provider: 'openai' }), /OpenAI/);
  await assert.rejects(askFrame({ ...input, imagePath: imagePath + '.missing' }, opts), /无法读取/);
  await assert.rejects(askFrame({ ...input, imagePath: path.dirname(imagePath) }, opts), /画面图片/);
  await fs.writeFile(imagePath, 'bad');
  await assert.rejects(askFrame({ ...input, imagePath }, opts), /JPEG 或 PNG/);
  await fs.writeFile(imagePath, Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(askFrame({ ...input, imagePath }, opts), /5 MB/);
  await assert.rejects(askFrame({ ...input, imagePath, question: 'x'.repeat(2001) }, opts), /2000/);
});

test('handles service failures and malformed output', async t => {
  const imagePath = await withImage(t);
  const ask = request => askFrame({ ...input, imagePath }, { key: 'test', request });
  await assert.rejects(ask(async () => new Response('', { status: 401 })), /密钥/);
  await assert.rejects(ask(async () => new Response('', { status: 500 })), /500/);
  await assert.rejects(ask(async () => { throw new Error('network'); }), /连接失败/);
  await assert.rejects(ask(async () => Response.json({ choices: [{ finish_reason: 'length' }] })), /未返回完整/);
  await assert.rejects(ask(async () => reply({ text: '答', citations: null })), /可用结果/);
});

test('兼容接口用自定义地址和视觉模型', async t => {
  const imagePath = await withImage(t);
  const result = await askFrame({ ...input, imagePath }, {
    provider: 'compat', key: 'k',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V4-Flash',
    visionModel: 'Qwen/Qwen3-VL-8B-Instruct',
    request: async (url, options) => {
      assert.equal(url, 'https://api.siliconflow.cn/v1/chat/completions');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'Qwen/Qwen3-VL-8B-Instruct');
      assert.equal(body.chat_template_kwargs, undefined);
      assert.equal(options.redirect, undefined);
      return reply({ text: '画面', citations: [] });
    }
  });
  assert.equal(result.text, '画面');
});

test('兼容接口没填地址时提示去设置里补', async t => {
  const imagePath = await withImage(t);
  await assert.rejects(askFrame({ ...input, imagePath }, { provider: 'compat', key: 'k', model: 'm' }), /填地址/);
});

test('frame QA skips fenced reasoning JSON and preserves citation and finish checks', async t => {
  const imagePath = await withImage(t);
  const content = '<think>\n```json\n{"text":"草稿","citations":[1]}\n```\n</think>\n'
    + '例 {"example":true}\n```json\n{"text":"画面回答","citations":[2,3]}\n```\n完成';
  const run = finish_reason => askFrame({ ...input, imagePath }, {
    key: 'test', request: async () => Response.json({ choices: [{ finish_reason, message: { content } }] })
  });
  assert.deepEqual(await run('stop'), { text: '画面回答', citations: ['c'] });
  await assert.rejects(run('length'), /未返回完整/);
});

test('loopback frame QA disables thinking with a longer timeout and keeps the exact single image', async t => {
  const imagePath = await withImage(t);
  const image = await fs.readFile(imagePath);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const result = await askFrame({ ...input, imagePath, time: 15 }, {
    provider: 'compat', baseUrl: 'http://localhost:18080/v1', visionModel: 'test-vision',
    request: async (url, options) => {
      assert.equal(url, 'http://localhost:18080/v1/chat/completions');
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.redirect, 'error');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'test-vision');
      assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      const [data, imagePart] = body.messages[1].content;
      assert.equal(JSON.parse(data.text).time, 15);
      assert.equal(imagePart.image_url.url, `data:image/png;base64,${image.toString('base64')}`);
      return reply({ text: '画面内容，含 1.25 L', citations: [1] });
    }
  });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [360_000]);
  assert.deepEqual(result, { text: '画面内容，含 1.25 L', citations: ['a'] });
});
