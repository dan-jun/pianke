'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createSystemHandlers } = require('../ipc/system-ipc.cjs');
const webPolicy = require('../web-policy.cjs');

const root = path.join(__dirname, '..');

function makeHandlers(initialWorkspace = {}) {
  let workspace = { ...initialWorkspace };
  const handlers = createSystemHandlers({
    app: { getPath: () => path.join(root, 'runs') },
    safeStorage: { isEncryptionAvailable: () => false },
    getWorkspace: () => workspace,
    saveWorkspace: next => { workspace = next; },
    getWebServer: () => null,
    findProject: () => { throw new Error('not used'); },
    currentModelSettings: () => ({ provider: 'deepseek', key: '', model: 'deepseek-chat', baseUrl: '' }),
    downloadDirectory: () => '',
    cookiesPath: () => ''
  });
  return { handlers, getWorkspace: () => workspace };
}

test('envStatus detects all 8 external tools with envVar hints and install guidance', async () => {
  const { handlers } = makeHandlers();
  const result = await handlers.envStatus();
  assert.ok(Array.isArray(result.items));
  const keys = result.items.map(item => item.key);
  assert.deepEqual(keys, ['ffmpeg', 'ffprobe', 'ytdlp', 'python', 'asr', 'pymupdf', 'pptx', 'production']);
  for (const item of result.items) {
    assert.equal(typeof item.label, 'string');
    assert.equal(typeof item.ok, 'boolean');
    assert.equal(typeof item.hint, 'string');
    assert.equal(typeof item.envVar, 'string');
    assert.equal(typeof item.installUrl, 'string');
  }
  assert.equal(result.items.find(i => i.key === 'ffmpeg').envVar, 'PIANKE_FFMPEG');
  assert.equal(result.items.find(i => i.key === 'ffprobe').envVar, 'PIANKE_FFPROBE');
  assert.equal(result.items.find(i => i.key === 'python').envVar, 'PIANKE_PYTHON');
  assert.equal(result.summary.total, 8);
  assert.equal(typeof result.summary.ready, 'number');
});

test('onboardingStatus and saveOnboardingState persist step, skip, and completion flags', () => {
  const { handlers, getWorkspace } = makeHandlers();
  assert.deepEqual(handlers.onboardingStatus(), {
    completed: false,
    skippedModel: false,
    dismissedAt: 0,
    lastStep: 1
  });
  const skipped = handlers.saveOnboardingState({ skippedModel: true, lastStep: 3 });
  assert.equal(skipped.skippedModel, true);
  assert.equal(skipped.lastStep, 3);
  assert.equal(skipped.completed, false);
  const done = handlers.saveOnboardingState({ completed: true, lastStep: 4 });
  assert.equal(done.completed, true);
  assert.ok(done.dismissedAt > 0);
  assert.equal(getWorkspace().onboarding.completed, true);
});

test('testModelConnection separates text and vision probes, supports local loopback without key, and never leaks keys', async () => {
  const { handlers } = makeHandlers();
  const requests = [];
  const fakeSecret = 'fixture-token-do-not-leak-987654';

  const mockFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (String(url).includes('/responses')) {
      return new Response(JSON.stringify({ id: 'resp_1', output_text: 'OK' }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: 'OK' } }]
    }), { status: 200 });
  };

  // 1) Text test on DeepSeek
  const dsRes = await handlers.testModelConnection({
    target: 'text',
    provider: 'deepseek',
    model: 'deepseek-chat',
    key: fakeSecret,
    fetchImpl: mockFetch
  });
  assert.equal(dsRes.ok, true);
  assert.equal(dsRes.target, 'text');
  assert.equal(dsRes.model, 'deepseek-chat');
  assert.ok(dsRes.latencyMs >= 1);
  assert.equal(JSON.stringify(dsRes).includes(fakeSecret), false);
  assert.equal(requests[0].headers.Authorization, `Bearer ${fakeSecret}`);

  // 2) Text test on OpenAI Responses API
  const oaRes = await handlers.testModelConnection({
    target: 'text',
    provider: 'openai',
    model: 'gpt-4.1-mini',
    key: fakeSecret,
    fetchImpl: mockFetch
  });
  assert.equal(oaRes.ok, true);
  assert.match(requests[1].url, /\/responses$/);

  // 3) Local loopback compat works with empty key
  const localRes = await handlers.testModelConnection({
    target: 'text',
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen4:14b',
    key: '',
    fetchImpl: mockFetch
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.isLocal, true);
  assert.equal(requests[2].headers.Authorization, undefined);

  // 4) Vision test sends multimodal 1x1 PNG payload
  const visionRes = await handlers.testModelConnection({
    target: 'vision',
    provider: 'compat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    key: fakeSecret,
    fetchImpl: mockFetch
  });
  assert.equal(visionRes.ok, true);
  assert.equal(visionRes.target, 'vision');
  const visionContent = requests[3].body.messages[0].content;
  assert.ok(Array.isArray(visionContent));
  assert.ok(visionContent.some(part => part.type === 'image_url' && String(part.image_url?.url || '').startsWith('data:image/png;base64,')));
  assert.equal(JSON.stringify(visionRes).includes(fakeSecret), false);

  // 5) Vision test rejects OpenAI official endpoint clearly
  await assert.rejects(
    handlers.testModelConnection({ target: 'vision', provider: 'openai', model: 'gpt-4o', key: fakeSecret, fetchImpl: mockFetch }),
    /暂不支持 OpenAI 官方接口/
  );

  // 6) Vision HTTP 400 clearly reports non-vision model
  await assert.rejects(
    handlers.testModelConnection({
      target: 'vision',
      provider: 'compat',
      baseUrl: 'https://api.example.test/v1',
      model: 'text-only',
      key: fakeSecret,
      fetchImpl: async () => new Response('bad request', { status: 400 })
    }),
    /不支持图像输入/
  );

  // 7) Key is redacted even if underlying transport error echoes it
  await assert.rejects(
    handlers.testModelConnection({
      target: 'text',
      provider: 'deepseek',
      model: 'deepseek-chat',
      key: fakeSecret,
      fetchImpl: async () => { throw new Error('upstream leaked ' + fakeSecret); }
    }),
    err => {
      assert.equal(err.message.includes(fakeSecret), false, 'error message must never contain API key');
      assert.match(err.message, /\[已隐藏密钥\]/);
      return true;
    }
  );
});

test('web-policy exposes onboardingStatus as read-only and blocks testModelConnection & saveOnboardingState on LAN web', () => {
  assert.equal(webPolicy.isAllowed('onboardingStatus'), true);
  assert.equal(webPolicy.isAllowed('testModelConnection'), false);
  assert.equal(webPolicy.isAllowed('saveOnboardingState'), false);
  assert.ok(webPolicy.denyReason('testModelConnection').length >= 8);
  assert.ok(webPolicy.denyReason('saveOnboardingState').length >= 8);
});

test('onboarding wizard and separated text/vision connection test buttons render and invoke IPC cleanly in JSDOM', async t => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const rendererSource = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      const stub = {
        list: async () => ({ projects: [], collections: [], model: {} }),
        collections: async () => [],
        modelStatus: async () => ({
          provider: 'deepseek', configured: true, model: 'deepseek-chat', baseUrl: '',
          visionMode: 'custom', visionBaseUrl: 'https://api.siliconflow.cn/v1',
          visionServiceModel: 'Qwen/Qwen2.5-VL-72B-Instruct', hasSavedKey: true,
          hasSavedVisionKey: true, encryptionAvailable: true
        }),
        onboardingStatus: async () => ({ completed: false, skippedModel: false, lastStep: 1 }),
        saveOnboardingState: async input => { calls.push({ ch: 'saveOnboardingState', input }); return { completed: Boolean(input.completed), skippedModel: Boolean(input.skippedModel), lastStep: input.lastStep || 1 }; },
        envStatus: async () => ({
          items: [
            { key: 'ffmpeg', label: 'ffmpeg', ok: true, required: true, detail: 'ffmpeg 9.0', resolvedPath: 'C:\\ffmpeg.exe', envVar: 'PIANKE_FFMPEG', installCmd: 'winget install Gyan.FFmpeg', installUrl: 'https://www.gyan.dev/ffmpeg/builds/', hint: '截图' },
            { key: 'pptx', label: 'PPT 导出（python-pptx）', ok: false, required: false, detail: '未安装', resolvedPath: '', envVar: 'PIANKE_PPTX_PYTHON', installCmd: 'pip install python-pptx', installUrl: 'https://python-pptx.readthedocs.io/', hint: '导出 PPTX' }
          ],
          summary: { total: 2, ready: 1, missingRequired: [], missingOptional: ['pptx'] }
        }),
        testModelConnection: async input => {
          calls.push({ ch: 'testModelConnection', input });
          return { ok: true, target: input.target, detail: `${input.target} 连接正常（42 ms）` };
        },
        lanStatus: async () => ({ enabled: true, port: 7621, token: 'test-token-12345678901234567890' }),
        jobList: async () => [],
        exportList: async () => [],
        usageSummary: async () => ({ thisMonth: { input: 0, output: 0, calls: 0 }, all: { input: 0, output: 0, calls: 0 }, models: [], recent: [], prices: { input: 0, output: 0 }, monthEstimate: null, allEstimate: null }),
        baiduStatus: async () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true })
      };
      window.desk = new Proxy(stub, { get: (target, key) => (key in target ? target[key] : async () => ({})) });
    }
  });
  t.after(() => dom.window.close());
  const script = dom.window.document.createElement('script');
  script.textContent = rendererSource;
  dom.window.document.body.append(script);
  await new Promise(resolve => setTimeout(resolve, 40));

  const { document } = dom.window;
  assert.equal(document.getElementById('onboarding-banner').hidden, false, '未完成首次引导时应展示非阻塞引导条');

  await dom.window.renderIntegrationPage();
  assert.match(document.getElementById('env-summary').textContent, /已就绪 1 \/ 2 项/);
  assert.match(document.getElementById('env-list').textContent, /PIANKE_FFMPEG/);
  assert.match(document.getElementById('env-list').textContent, /复制安装命令/);
  assert.match(document.getElementById('wizard-model-summary').textContent, /DeepSeek/);

  document.getElementById('test-text-model').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(document.getElementById('text-test-status').textContent, /text 连接正常/);

  document.getElementById('test-vision-model').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(document.getElementById('vision-test-status').textContent, /vision 连接正常/);

  assert.deepEqual(
    calls.filter(c => c.ch === 'testModelConnection').map(c => c.input.target),
    ['text', 'vision']
  );

  document.getElementById('wizard-complete').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(document.getElementById('onboarding-banner').hidden, true);
  assert.ok(calls.some(c => c.ch === 'saveOnboardingState' && c.input.completed === true));
});
