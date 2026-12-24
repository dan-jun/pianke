const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { summarizeFrames } = require('../video-vision.cjs');

const segments = [{ id: 'a', start: 1, end: 2, text: '第一句' }, { id: 'b', start: 8, end: 9, text: '第二句' }];
const reply = value => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-vision-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const png = path.join(dir, 'frame.png');
  const jpg = path.join(dir, 'frame.jpg');
  await fs.writeFile(png, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  await fs.writeFile(jpg, Buffer.from('ffd8ff0000', 'hex'));
  return { frames: [{ path: png, time: 2.5 }, { path: jpg, time: 8 }], segments, prompt: '总结画面' };
}

test('sends multiple images, times and numbered subtitles and maps citations', async t => {
  const input = await setup(t);
  const result = await summarizeFrames(input, { key: 'secret', request: async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer secret');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'deepseek-flash');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.chat_template_kwargs, undefined);
    assert.equal(options.redirect, undefined);
    const parts = body.messages[1].content;
    assert.deepEqual(JSON.parse(parts[0].text).subtitles, [{ number: 1, start: 1, end: 2, text: '第一句' }, { number: 2, start: 8, end: 9, text: '第二句' }]);
    assert.match(parts[1].text, /2.5 秒/);
    assert.match(parts[2].image_url.url, /^data:image\/png;base64,/);
    assert.match(parts[3].text, /8 秒/);
    assert.match(parts[4].image_url.url, /^data:image\/jpeg;base64,/);
    return reply({ text: ' 摘要 ', citations: [2, 1, 2] });
  } });
  assert.deepEqual(result, { text: '摘要', citations: ['b', 'a'] });
});

test('validates inputs and image size before sending any request', async t => {
  const input = await setup(t);
  const options = { key: 'secret', request: async () => assert.fail('unexpected request') };
  await assert.rejects(summarizeFrames(input), /密钥/);
  await assert.rejects(summarizeFrames(input, { ...options, provider: 'openai' }), /OpenAI/);
  await assert.rejects(summarizeFrames({ ...input, frames: [] }, options), /1 至 6/);
  await assert.rejects(summarizeFrames({ ...input, frames: Array(7).fill(input.frames[0]) }, options), /1 至 6/);
  await assert.rejects(summarizeFrames({ ...input, frames: [{ ...input.frames[0], time: -1 }] }, options), /时间/);
  await assert.rejects(summarizeFrames({ ...input, segments: [segments[0], segments[0]] }, options), /重复/);
  await fs.writeFile(input.frames[1].path, Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(summarizeFrames(input, options), /5 MB/);
  await fs.writeFile(input.frames[1].path, 'bad');
  await assert.rejects(summarizeFrames(input, options), /JPEG 或 PNG/);
  await assert.rejects(summarizeFrames({ ...input, frames: [{ path: 'missing', time: 0 }] }, options), /无法读取/);
});

test('rejects malformed, incomplete and invented citations; accepts image-only result', async t => {
  const input = await setup(t);
  const run = request => summarizeFrames(input, { key: 'secret', request });
  await assert.rejects(run(async () => reply({ text: '', citations: [] })), /无效/);
  await assert.rejects(run(async () => reply({ text: '摘要', citations: [3] })), /无效/);
  await assert.rejects(run(async () => reply({ text: '摘要', citations: ['1'] })), /无效/);
  await assert.rejects(run(async () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })), /完整/);
  await assert.rejects(run(async () => new Response('', { status: 401 })), /密钥/);
  await assert.rejects(run(async () => { throw new Error('network'); }), /连接失败/);
  assert.deepEqual(await summarizeFrames({ ...input, segments: [] }, { key: 'secret', request: async () => reply({ text: '画面', citations: [] }) }), { text: '画面', citations: [] });
});

test('frame summary skips reasoning JSON and still rejects out-of-range citations', async t => {
  const input = await setup(t);
  const run = (number, finish_reason = 'stop') => summarizeFrames(input, {
    key: 'test',
    request: async () => Response.json({ choices: [{ finish_reason, message: {
      content: '<THINK>\n{"text":"草稿","citations":[1]}\n</THINK>\n'
        + '例 {"text":"示例"} 实际结果 {"text":"摘要","citations":[' + number + ']} 结束'
    } }] })
  });
  assert.deepEqual(await run(2), { text: '摘要', citations: ['b'] });
  await assert.rejects(run(3), /引用无效/);
  await assert.rejects(run(2, 'length'), /未返回完整/);
});

test('loopback summary disables thinking and keeps images paired with their times', async t => {
  const input = await setup(t);
  const png = await fs.readFile(input.frames[0].path);
  const jpg = await fs.readFile(input.frames[1].path);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const result = await summarizeFrames(input, {
    provider: 'compat', baseUrl: 'http://[::1]:18080/v1', model: 'test-vision',
    request: async (url, options) => {
      assert.equal(url, 'http://[::1]:18080/v1/chat/completions');
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.redirect, 'error');
      const body = JSON.parse(options.body);
      assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.deepEqual(body.messages[1].content.slice(1), [
        { type: 'text', text: '画面 1，时间 2.5 秒。' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
        { type: 'text', text: '画面 2，时间 8 秒。' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpg.toString('base64')}` } }
      ]);
      return reply({ text: '第一帧\n第二帧', citations: [2] });
    }
  });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [360_000]);
  assert.deepEqual(result, { text: '第一帧\n第二帧', citations: ['b'] });
});
