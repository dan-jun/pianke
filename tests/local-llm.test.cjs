'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { isLocalBaseUrl, modelsUrl, authHeaders } = require('../chat-api.cjs');
const { generate } = require('../content.cjs');
const { askFrame } = require('../vision.cjs');
const { summarizeFrames } = require('../video-vision.cjs');
const { recognizeFrame } = require('../ocr.cjs');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('isLocalBaseUrl, modelsUrl, and authHeaders handle local loopback endpoints without API keys', () => {
  assert.equal(isLocalBaseUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalBaseUrl('http://localhost:8000/v1'), true);
  assert.equal(isLocalBaseUrl('http://[::1]:1234/v1'), true);
  assert.equal(isLocalBaseUrl('https://api.siliconflow.cn/v1'), false);
  assert.equal(isLocalBaseUrl('not-a-url'), false);

  assert.equal(modelsUrl('compat', 'http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/models');
  assert.equal(modelsUrl('compat', 'http://127.0.0.1:8000/v1/chat/completions'), 'http://127.0.0.1:8000/v1/models');

  assert.deepEqual(authHeaders(''), { 'Content-Type': 'application/json' });
  assert.deepEqual(authHeaders('sk-abc'), { Authorization: 'Bearer sk-abc', 'Content-Type': 'application/json' });
});

test('local compat text and vision calls succeed with empty API key while remote compat still requires key', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-local-llm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const framePath = path.join(dir, 'frame.png');
  await fs.writeFile(framePath, PNG_1X1);

  const seenHeaders = [];
  const fakeFetch = async (_url, init) => {
    seenHeaders.push(init.headers);
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: 'stop',
        message: { content: JSON.stringify({ text: '本地 Qwen4 总结结论 [00:01]', citations: [1] }) }
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    }), { status: 200 });
  };

  const segments = [{ id: 's1', start: 0, end: 2, text: '欢迎来到本地大模型测试' }];
  const localCfg = { provider: 'compat', model: 'qwen4:14b', baseUrl: 'http://127.0.0.1:11434/v1', key: '', request: fakeFetch };

  const textRes = await generate({ segments, prompt: '总结一下' }, localCfg);
  assert.match(textRes.text, /Qwen4/);

  const visionRes = await askFrame({ imagePath: framePath, question: '画面里有什么', segments, time: 1 }, localCfg);
  assert.match(visionRes.text, /Qwen4/);

  const summaryRes = await summarizeFrames({ frames: [{ path: framePath, time: 1 }], segments, prompt: '总结画面' }, localCfg);
  assert.match(summaryRes.text, /Qwen4/);

  const ocrRes = await recognizeFrame(PNG_1X1, localCfg);
  assert.match(ocrRes, /Qwen4/);

  for (const h of seenHeaders) {
    assert.equal(h.Authorization, undefined);
  }

  // 公网兼容接口未填密钥时必须继续拦截
  await assert.rejects(
    generate({ segments, prompt: '总结一下' }, { provider: 'compat', model: 'qwen', baseUrl: 'https://api.example.com/v1', key: '' }),
    /API 密钥/
  );
});
