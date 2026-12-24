const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { generatePodcast, synthesizePodcast } = require('../podcast.cjs');
const segments = [{ id: '1', start: 0, end: 1, text: '测试字幕' }];
const turns = [{ speaker: 'A', text: '你好' }, { speaker: 'B', text: '再见' }];
function model(response) { return { key: 'test', request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify(response), citations: [] }) } }] }) }; }
function factory(onCreate) {
  return (url, protocols) => {
    const listeners = {};
    const socket = { binaryType: '', addEventListener: (name, fn) => listeners[name] = fn, send: text => { if (JSON.parse(text).event === 'finish_text') onCreate({ url, protocols, listeners }); }, close() {} };
    queueMicrotask(() => listeners.open());
    return socket;
  };
}
function good({ listeners }) {
  const pcm = new Int16Array(2400); pcm.fill(1200);
  queueMicrotask(() => { listeners.message({ data: pcm.buffer }); listeners.message({ data: JSON.stringify({ event: 'finish', code: 'success' }) }); });
}
test('draft uses subtitle-grounded model output and validates both speakers', async () => {
  assert.deepEqual(await generatePodcast({ segments }, model({ podcast: { turns } })), { podcast: { turns } });
  await assert.rejects(generatePodcast({ segments }, model({ podcast: { turns: [turns[0]] } })), /两位/);
  await assert.rejects(generatePodcast({ segments }, model({ podcast: { turns: [{ speaker: 'C', text: 'x' }] } })), /格式/);
});
test('synthesizes distinct voices and merges complete PCM to WAV', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'podcast-test-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const voices = [];
  const result = await synthesizePodcast({ turns, destination: path.join(dir, '带 空格.wav') }, { key: 'secret', socketFactory: factory(x => { voices.push(x.url); assert.deepEqual(x.protocols, ['tts', 'bearer.secret']); good(x); }) });
  const wav = await fs.readFile(result.path);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.match(voices[0], /voice_id=stella/); assert.match(voices[1], /voice_id=tide/);
  assert.ok(wav.length >= 9600);
});
test('failure and cancellation preserve existing destination', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'podcast-test-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'out.wav'); await fs.writeFile(destination, 'original');
  for (const respond of [x => queueMicrotask(() => x.listeners.close()), x => queueMicrotask(() => x.listeners.message({ data: JSON.stringify({ event: 'finish', code: 'service_error' }) }))]) {
    await assert.rejects(synthesizePodcast({ turns, destination }, { key: 'secret', socketFactory: factory(respond) }));
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
  }
  const controller = new AbortController();
  await assert.rejects(synthesizePodcast({ turns, destination }, { key: 'secret', signal: controller.signal, socketFactory: factory(() => controller.abort()) }), /取消/);
  assert.equal(await fs.readFile(destination, 'utf8'), 'original');
});

test('draft retries once when attempt 0 returns non-JSON or malformed output, and unwraps nested text object', async () => {
  let calls = 0;
  const result = await generatePodcast({ segments }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      calls += 1;
      const payload = JSON.parse(body);
      assert.equal(payload.response_format.type, 'json_schema');
      assert.deepEqual(payload.chat_template_kwargs, { enable_thinking: false });
      if (calls === 1) {
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'not json at all' } }] });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: { podcast: { turns } } }) } }] });
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { podcast: { turns } });
});
