'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const { isProvider, isLocalBaseUrl } = require('../chat-api.cjs');
const { createStudioHandlers } = require('../ipc/studio-ipc.cjs');
const { runAgent } = require('../agent.cjs');

const root = path.join(__dirname, '..');
const mainSource = fs.readFileSync(path.join(root, 'main.cjs'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const uiScripts = ['note-render.js', 'router.js', 'renderer.js'].map(f => fs.readFileSync(path.join(root, f), 'utf8'));

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, '找不到源码起点: ' + startMarker);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, '找不到源码终点: ' + endMarker);
  return src.slice(start, end);
}

function makeMainModelCtx(t, initialSettings = {}, envKeys = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianke-w3-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'model-settings.json');
  const code = sliceBetween(mainSource, 'function providerSettings(', 'let projectsById = new Map();');
  const ctx = vm.createContext({
    fs,
    path,
    Buffer,
    URL,
    isProvider,
    isLocalBaseUrl,
    model: 'gpt-6.2-sol',
    deepseekModel: 'deepseek-flash',
    environmentKeys: { openai: '', deepseek: '', ...envKeys },
    modelSettings: structuredClone(initialSettings),
    settingsPath,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: str => Buffer.from('enc:' + str, 'utf8'),
      decryptString: buf => {
        const text = buf.toString('utf8');
        if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
        return text.slice(4);
      }
    }
  });
  vm.runInContext(code, ctx);
  return { ctx, settingsPath };
}

test('readLoopbackModels 解析 OpenAI/Ollama 格式并在 HTTP 错误时拒绝', async t => {
  const code = sliceBetween(mainSource, 'function readLoopbackModels(', 'async function probeStartupLocalModel(');
  const ctx = vm.createContext({ http, URL, Error, JSON, setTimeout, clearTimeout });
  vm.runInContext(code, ctx);

  let mode = 'openai';
  const server = http.createServer((req, res) => {
    if (req.url !== '/v1/models') { res.writeHead(404).end(); return; }
    if (mode === 'error') { res.writeHead(500).end('err'); return; }
    if (mode === 'badjson') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{bad'); return; }
    if (mode === 'ollama') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        models: [{ name: 'qwen4:14b' }, { model: 'ignored' }, 'llama3.2']
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      data: [{ id: 'Qwen/Qwen2.5-7B' }, { id: 'Qwen/Qwen2.5-VL-72B' }]
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  assert.deepEqual(await ctx.readLoopbackModels(baseUrl), ['Qwen/Qwen2.5-7B', 'Qwen/Qwen2.5-VL-72B']);
  mode = 'ollama';
  assert.deepEqual(await ctx.readLoopbackModels(baseUrl), ['qwen4:14b', 'llama3.2']);
  mode = 'error';
  await assert.rejects(ctx.readLoopbackModels(baseUrl), /HTTP 500/);
  mode = 'badjson';
  await assert.rejects(ctx.readLoopbackModels(baseUrl), SyntaxError);
});

test('独立视觉配置支持 DeepSeek 文本 + SiliconFlow/本地视觉，且保持旧文件向后兼容并保护密钥', t => {
  // 1) 向后兼容旧版 compat.visionModel 文件
  const legacy = makeMainModelCtx(t, {
    provider: 'deepseek',
    providers: {
      deepseek: { model: 'deepseek-chat', encryptedKey: Buffer.from('enc:sk-ds').toString('base64') },
      compat: { model: 'qwen-text', baseUrl: 'http://127.0.0.1:8080/v1', visionModel: 'qwen-vl' }
    }
  });
  assert.equal(legacy.ctx.currentModelSettings().provider, 'deepseek');
  const legacyVision = legacy.ctx.visionModelSettings();
  assert.equal(legacyVision.provider, 'compat');
  assert.equal(legacyVision.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal(legacyVision.visionModel, 'qwen-vl');

  // 2) 保存独立视觉配置（visionMode: 'custom'）时 DeepSeek 文本与 SiliconFlow 视觉互不干扰
  const { ctx, settingsPath } = makeMainModelCtx(t);
  const status = ctx.saveModelSettings({
    provider: 'deepseek',
    model: 'deepseek-chat',
    key: 'sk-deepseek-secret',
    baseUrl: '',
    visionModel: '',
    visionMode: 'custom',
    visionBaseUrl: 'https://api.siliconflow.cn/v1/',
    visionServiceModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    visionKey: 'sk-vision-secret'
  });

  // modelStatus 不泄露明文密钥
  const statusText = JSON.stringify(status);
  assert.doesNotMatch(statusText, /sk-deepseek-secret/);
  assert.doesNotMatch(statusText, /sk-vision-secret/);
  assert.equal(status.provider, 'deepseek');
  assert.equal(status.configured, true);
  assert.equal(status.visionMode, 'custom');
  assert.equal(status.visionBaseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(status.visionServiceModel, 'Qwen/Qwen2.5-VL-72B-Instruct');
  assert.equal(status.hasSavedVisionKey, true);
  assert.equal(status.visionConfigured, true);

  const textCfg = ctx.currentModelSettings();
  assert.equal(textCfg.provider, 'deepseek');
  assert.equal(textCfg.model, 'deepseek-chat');
  assert.equal(textCfg.key, 'sk-deepseek-secret');

  const visCfg = ctx.visionModelSettings();
  assert.deepEqual({ ...visCfg }, {
    provider: 'compat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    key: 'sk-vision-secret',
    model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    visionModel: 'Qwen/Qwen2.5-VL-72B-Instruct'
  });

  // 落盘后不修改 visionMode 的旧式 saveModelSettings 调用不丢失独立视觉设置
  const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(persisted.visionMode, 'custom');
  assert.ok(persisted.encryptedVisionKey);
  ctx.saveModelSettings({ provider: 'deepseek', model: 'deepseek-reasoner', key: '', baseUrl: '' });
  assert.equal(ctx.visionModelSettings().model, 'Qwen/Qwen2.5-VL-72B-Instruct');

  // 3) 切换回 follow 时保留独立视觉字段（仅在 clearVisionKey 时清除），本地回环视觉免密钥
  ctx.saveModelSettings({
    provider: 'openai',
    model: 'gpt-6.2-sol',
    key: 'sk-oa',
    visionMode: 'custom',
    visionBaseUrl: 'http://127.0.0.1:11434/v1',
    visionServiceModel: 'qwen2.5vl:7b',
    visionKey: '',
    clearVisionKey: true
  });
  const localVis = ctx.visionModelSettings();
  assert.deepEqual({ ...localVis }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    key: '',
    model: 'qwen2.5vl:7b',
    visionModel: 'qwen2.5vl:7b'
  });

  // 4) 远端独立视觉缺少密钥时回退到主模型而不是发无鉴权请求
  ctx.saveModelSettings({
    provider: 'deepseek',
    model: 'deepseek-chat',
    key: '',
    visionMode: 'custom',
    visionBaseUrl: 'https://api.siliconflow.cn/v1',
    visionServiceModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    visionKey: '',
    clearVisionKey: true
  });
  assert.equal(ctx.visionModelSettings().provider, 'deepseek');

  // 5) resolveProbeModelInput 仅在地址匹配且允许复用时注入已保存的视觉密钥，绝不跨域名泄漏
  ctx.saveModelSettings({
    provider: 'deepseek',
    model: 'deepseek-chat',
    key: '',
    visionMode: 'custom',
    visionBaseUrl: 'https://api.siliconflow.cn/v1',
    visionServiceModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    visionKey: 'sk-vision-probe-only'
  });
  assert.equal(
    ctx.resolveProbeModelInput({ baseUrl: 'https://api.siliconflow.cn/v1/', key: '', useSavedVisionKey: true }).key,
    'sk-vision-probe-only'
  );
  assert.equal(
    ctx.resolveProbeModelInput({ baseUrl: 'https://other.example.com/v1', key: '', useSavedVisionKey: true }).key,
    ''
  );
  assert.equal(
    ctx.resolveProbeModelInput({ baseUrl: 'https://api.siliconflow.cn/v1', key: '', useSavedVisionKey: false }).key,
    ''
  );
});

test('Q&A 任务保留 question 并以问答形式重试；Agent 接入队列、持久化 usage 并支持重试', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianke-w3-jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobsPath = path.join(dir, 'jobs.json');
  const jobCode = sliceBetween(mainSource, 'let jobsCache = null;', 'let exportsCache = null;');
  const agentAndNoteCode = sliceBetween(mainSource, '// Agent 模式：模型自己决定查什么', '// 偶发的空返回/超时重试一次');

  let project = {
    id: 'p1',
    title: '测试视频',
    prompt: '总结要点',
    segments: [{ id: 's1', start: 3, end: 8, text: '先检查表土湿度再浇水' }],
    notes: { text: '原有总结不能被问答覆盖', citations: [] },
    answers: []
  };
  let shouldFailAgent = true;
  let shouldFailNote = true;
  const noteCalls = [];

  const ctx = vm.createContext({
    fs,
    randomUUID,
    Date,
    jobsPath,
    jobs: new Set(),
    projects: [project],
    workspace: { promptRules: '' },
    win: null,
    webServer: null,
    findProject: id => {
      if (id !== project.id) throw new Error('找不到');
      return project;
    },
    put: next => {
      project = next;
      ctx.projects = [project];
      return project;
    },
    currentModelSettings: () => ({ provider: 'deepseek', key: 'sk-test', model: 'deepseek-chat', baseUrl: '' }),
    isLocalBaseUrl,
    webSearch: async () => [],
    runAgent: async ({ question }) => {
      if (shouldFailAgent) throw new Error('Agent 临时超时');
      return {
        answer: 'Agent 已核查：' + question + ' [00:03]',
        steps: [{ thought: '查字幕', action: 'search_subtitles', args: { query: '表土' }, observation: '[00:03] 先检查表土' }],
        usage: { input: 120, output: 35, total: 155 }
      };
    },
    require: id => {
      if (id === './content.cjs') return { generate: async () => ({ text: '', citations: [] }) };
      throw new Error('unexpected require: ' + id);
    },
    generateNoteInner: async (_id, options) => {
      noteCalls.push(options);
      if (shouldFailNote) throw new Error('网络闪断');
      if (options.question) {
        return ctx.put({
          ...project,
          answers: [...project.answers, { question: options.question, text: '问答回答', citations: ['s1'], usage: { input: 50, output: 10, total: 60 } }]
        });
      }
      return ctx.put({ ...project, notes: { text: '被覆盖的总结', citations: [] } });
    },
    generateLearning: async () => project
  });
  vm.runInContext(jobCode + '\n' + agentAndNoteCode, ctx);

  // 1) 普通问答失败后重跑仍是问答，不覆盖原有总结
  await assert.rejects(ctx.generateNote('p1', { prompt: '总结', question: '什么时候浇水？', model: 'deepseek-chat' }), /网络闪断/);
  const failedQaJob = ctx.jobList()[0];
  assert.equal(failedQaJob.kind, 'notes');
  assert.equal(failedQaJob.payload.question, '什么时候浇水？');
  shouldFailNote = false;
  await ctx.jobRetry(failedQaJob.id);
  assert.equal(noteCalls.at(-1).question, '什么时候浇水？');
  assert.equal(project.answers.length, 1);
  assert.equal(project.answers[0].question, '什么时候浇水？');
  assert.equal(project.notes.text, '原有总结不能被问答覆盖');

  // 2) Agent 失败记入 kind='answer'，重试成功后写入 answers 且带 usage
  await assert.rejects(ctx.runAgentAnswer('p1', { question: '需要检查什么？' }), /Agent 临时超时/);
  const failedAgentJob = ctx.jobList()[0];
  assert.equal(failedAgentJob.kind, 'answer');
  assert.equal(failedAgentJob.status, 'fail');
  assert.equal(failedAgentJob.payload.question, '需要检查什么？');

  shouldFailAgent = false;
  await ctx.jobRetry(failedAgentJob.id);
  const retriedAgentJob = ctx.jobList()[0];
  assert.equal(retriedAgentJob.kind, 'answer');
  assert.equal(retriedAgentJob.status, 'ok');
  const savedAnswer = project.answers.at(-1);
  assert.equal(savedAnswer.agent, true);
  assert.match(savedAnswer.text, /Agent 已核查/);
  assert.deepEqual({ ...savedAnswer.usage }, { input: 120, output: 35, total: 155 });
});

test('saveComposed 导出时拷贝 project.notes.frames 与 annotations，不留悬空 frames/ 链接', async t => {
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'pianke-w3-compose-user-'));
  const outRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pianke-w3-compose-out-'));
  t.after(() => Promise.all([
    fsp.rm(userData, { recursive: true, force: true }),
    fsp.rm(outRoot, { recursive: true, force: true })
  ]));

  const framesDir = path.join(userData, 'frames');
  await fsp.mkdir(framesDir, { recursive: true });
  const noteFrameId = randomUUID();
  const annFrameId = randomUUID();
  await fsp.writeFile(path.join(framesDir, noteFrameId + '.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fsp.writeFile(path.join(framesDir, annFrameId + '.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const project = {
    id: 'p-compose',
    title: '关键画面导出测试',
    segments: [{ id: 's1', start: 10, end: 15, text: '测试字幕', marked: false }],
    notes: {
      text: `## 总结\n\n重点如下：\n\n![关键画面 00:12](frames/${noteFrameId}.jpg)`,
      citations: ['s1'],
      frames: [{ id: noteFrameId, time: 12, caption: '关键画面 00:12' }]
    },
    annotations: [{ id: 'a1', time: 25, text: '手动截图', frameId: annFrameId }],
    answers: [],
    learning: {}
  };

  const studio = createStudioHandlers({
    app: { getPath: name => (name === 'userData' ? userData : outRoot) },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [outRoot] }),
      showSaveDialog: async () => { throw new Error('有截图时应选目录而非单文件保存'); }
    },
    getWin: () => null,
    jobs: new Set(),
    findProject: () => project,
    put: p => p,
    currentModelSettings: () => ({}),
    safeFileName: name => name,
    protectMediaFiles: async () => {},
    recordExport: () => {}
  });

  // 即使默认未勾 frames 块，只要勾选了 summary 且 notes.frames 存在，也要拷出关键画面
  const preview = studio.composeProject('p-compose', { blocks: { summary: true, frames: false } });
  assert.equal(preview.available.frames, true);
  assert.match(preview.markdown, /file:\/\//);

  const saved = await studio.saveComposed('p-compose', {
    blocks: { summary: true, annotations: true, frames: true, answers: false, chapters: false, highlights: false, flashcards: false }
  });
  assert.ok(saved && saved.folder);
  assert.equal(saved.frames, 2);
  const md = await fsp.readFile(saved.file, 'utf8');
  assert.match(md, new RegExp(`frames/${noteFrameId}\\.jpg`));
  assert.match(md, new RegExp(`frames/${annFrameId}\\.jpg`));
  assert.equal(fs.existsSync(path.join(saved.folder, 'frames', noteFrameId + '.jpg')), true);
  assert.equal(fs.existsSync(path.join(saved.folder, 'frames', annFrameId + '.jpg')), true);

  // 空白 summary 文本 + 未勾 frames 块时，saveComposed 走单文件保存并报无内容，不提前建目录拷图
  const emptyProject = {
    ...project,
    notes: { text: '   \n  ', citations: [], frames: [{ id: noteFrameId, time: 12, caption: '关键画面 00:12' }] },
    annotations: []
  };
  let saveDialogCalled = false;
  const emptyStudio = createStudioHandlers({
    app: { getPath: name => (name === 'userData' ? userData : outRoot) },
    dialog: {
      showOpenDialog: async () => { throw new Error('无内容时不应建目录导出'); },
      showSaveDialog: async () => { saveDialogCalled = true; return { canceled: false, filePaths: [], filePath: path.join(outRoot, 'empty.md') }; }
    },
    getWin: () => null,
    jobs: new Set(),
    findProject: () => emptyProject,
    put: p => p,
    currentModelSettings: () => ({}),
    safeFileName: name => name,
    protectMediaFiles: async () => {},
    recordExport: () => {}
  });
  await assert.rejects(emptyStudio.saveComposed('p-compose', {
    blocks: { summary: true, annotations: false, frames: false, answers: false, chapters: false, highlights: false, flashcards: false }
  }), /没有勾选任何有内容的块/);
  assert.equal(saveDialogCalled, true);
});

function bootWave3Dom(t, overrides = {}) {
  const console = new VirtualConsole();
  const errors = [];
  console.on('jsdomError', error => errors.push(error.message));
  const toasts = [];
  const api = {
    list: async () => ({ projects: [], collections: [], configured: false }),
    collections: async () => [],
    modelStatus: async () => ({ configured: false, provider: 'deepseek', model: 'deepseek-flash', baseUrl: '', visionModel: '', visionMode: 'follow', visionBaseUrl: '', visionServiceModel: '', hasSavedKey: false, hasSavedVisionKey: false, encryptionAvailable: true }),
    saveModelSettings: async input => ({ configured: true, provider: input.provider, model: input.model, baseUrl: input.baseUrl || '', visionModel: input.visionModel || '', visionMode: input.visionMode || 'follow', visionBaseUrl: input.visionBaseUrl || '', visionServiceModel: input.visionServiceModel || '', hasSavedKey: Boolean(input.key), hasSavedVisionKey: Boolean(input.visionKey), encryptionAvailable: true }),
    probeModels: async () => null,
    jobList: async () => [],
    exportList: async () => [],
    watchList: async () => [],
    vaultStatus: async () => ({}),
    feedList: async () => [],
    imageStatus: async () => ({}),
    promptRules: async () => ({ rules: '' }),
    promptPresets: async () => [],
    usageSummary: async () => ({ thisMonth: { input: 0, output: 0, calls: 0 }, all: { input: 0, output: 0, calls: 0 }, models: [], recent: [], prices: { input: 0, output: 0 }, monthEstimate: null, allEstimate: null }),
    baiduStatus: async () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
    lanStatus: async () => ({ enabled: false }),
    onProjects() {},
    onGenerateStream() {},
    ...overrides
  };

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/#/content',
    virtualConsole: console,
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = () => {};
      window.HTMLMediaElement.prototype.load = () => {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.HTMLElement.prototype.scrollIntoView = function () {};
      window.desk = new Proxy(api, { get: (target, key) => target[key] || (async () => ({})) });
    }
  });
  const { window } = dom;
  for (const src of uiScripts) {
    const script = window.document.createElement('script');
    script.textContent = src;
    window.document.body.append(script);
  }
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  return { window, $: id => window.document.getElementById(id), toasts };
}

test('JSDOM: modelDisplayName、generationErrors 收敛与关闭清理、clearConfigurationErrors、offerLocalModel', async t => {
  const savedCalls = [];
  const projectA = {
    id: 'pa', title: '项目 A', prompt: '', answers: [], learning: {},
    segments: [{ id: 's1', start: 0, end: 5, text: '第一句' }]
  };
  const projectB = {
    id: 'pb', title: '项目 B', prompt: '', answers: [], learning: {},
    segments: [{ id: 's2', start: 0, end: 5, text: '第二句' }]
  };

  const { window, $ } = bootWave3Dom(t, {
    list: async () => ({ projects: [projectA, projectB], collections: [], configured: false, provider: 'deepseek', model: '' }),
    probeModels: async input => input?.startup ? { baseUrl: 'http://127.0.0.1:8080/v1', service: 'llama.cpp', port: 8080, model: 'Qwen4-14B.gguf' } : { models: [] },
    saveModelSettings: async (input, options) => {
      savedCalls.push({ input, options });
      return { configured: true, provider: input.provider, model: input.model, baseUrl: input.baseUrl || '', visionModel: input.visionModel || '' };
    }
  });

  await new Promise(r => setTimeout(r, 40));

  // 1) modelDisplayName
  assert.equal(window.modelDisplayName('C:\\models\\Qwen4-14B-Instruct.gguf'), 'Qwen4-14B-Instruct');
  assert.equal(window.modelDisplayName('/home/user/very-long-local-model-name-over-24.gguf'), 'very-long-local-model-n…');
  assert.equal(window.modelDisplayName(''), '');

  // 2) offerLocalModel 提示条并一键启用
  assert.equal($('local-model-offer').hidden, false);
  assert.match($('local-model-offer').textContent, /llama\.cpp 8080 · Qwen4-14B\.gguf/);
  const useBtn = [...$('local-model-offer').querySelectorAll('button')].find(b => b.textContent.includes('使用这个模型'));
  useBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(savedCalls.length, 1);
  assert.deepEqual({ ...savedCalls[0].options }, { onlyIfUnconfigured: true });
  assert.equal(savedCalls[0].input.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal($('local-model-offer').hidden, true);
  assert.equal($('model-state').textContent, 'Qwen4-14B');

  // 3) generationErrors 在可见面板不重复塞进 #assistant-notice 和 toast，关闭后清理 notices 并调 renderBusy
  window.selectProject('pa');
  $('qa-tab').click(); // 打开 chat-panel
  $('toast').hidden = true;
  window.showGenerationError('pa', 'answer', '请在模型设置中配置 API 密钥。');
  assert.ok($('qa-result').querySelector('.generation-error'));
  assert.equal($('assistant-notice').textContent, '');
  assert.equal($('toast').hidden, true);

  // 非当前项目出错仍写 notices 并弹 toast
  window.showGenerationError('pb', 'notes', '模型请求超时');
  assert.equal($('toast').hidden, false);
  assert.match($('toast').textContent, /模型请求超时/);

  // 切回 pb 并点关闭按钮 -> 清 notices 并刷新 renderBusy
  window.selectProject('pb');
  assert.ok($('notes-result').querySelector('.generation-error'));
  $('notes-result').querySelector('.generation-error button:last-child').click();
  assert.equal($('notes-result').querySelector('.generation-error'), null);
  assert.equal($('assistant-notice').textContent, '');

  // 4) clearConfigurationErrors 只清缺配置报错，保留真正的超时报错
  window.selectProject('pa');
  window.showGenerationError('pa', 'answer', '模型未配置，请在模型设置中配置。');
  window.showGenerationError('pa', 'notes', '模型请求超时');
  window.clearConfigurationErrors();
  assert.equal($('qa-result').querySelector('.generation-error'), null, '配置报错应被清除');
  assert.ok($('notes-result').querySelector('.generation-error'), '真实请求超时报错必须保留');

  // 5) 抽屉收起或处于非内容页时，notes 错误不可见 -> 仍弹 toast 提醒
  $('toast').hidden = true;
  $('assistant-drawer').setAttribute('aria-hidden', 'true');
  window.showGenerationError('pa', 'notes', '抽屉收起时超时');
  assert.equal($('toast').hidden, false);
  assert.match($('toast').textContent, /抽屉收起时超时/);
  $('assistant-drawer').setAttribute('aria-hidden', 'false');
});

test('JSDOM: 可点关键画面 figure、resultCard 帧芯片与单条问答用量、Agent 队列项以及双模型设置页', async t => {
  const frameId = randomUUID();
  const project = {
    id: 'p-ui',
    title: '图文问答',
    prompt: '',
    segments: [{ id: 's1', start: 83, end: 90, text: '重点内容' }],
    notes: {
      text: `## 第一节\n\n![关键画面 01:23](frames/${frameId}.jpg)`,
      citations: ['s1'],
      frames: [{ id: frameId, time: 83, caption: '关键画面 01:23' }],
      usage: { input: 500, output: 120, total: 620 }
    },
    answers: [
      { question: '重点是什么？', text: '重点在 [01:23]。', citations: ['s1'], agent: true, usage: { input: 240, output: 60, total: 300 } }
    ],
    learning: {}
  };

  let savedSubmission = null;
  const { window, $ } = bootWave3Dom(t, {
    list: async () => ({ projects: [project], collections: [], configured: true, provider: 'deepseek', model: 'deepseek-chat', visionMode: 'follow' }),
    modelStatus: async provider => ({
      configured: true,
      provider: provider || 'deepseek',
      model: provider === 'compat' ? '' : 'deepseek-chat',
      baseUrl: '',
      visionModel: '',
      isLocal: false,
      hasSavedKey: true,
      environmentKey: false,
      encryptionAvailable: true,
      visionMode: 'follow',
      visionBaseUrl: '',
      visionServiceModel: '',
      visionIsLocal: false,
      hasSavedVisionKey: false,
      visionConfigured: true
    }),
    probeModels: async () => ({ models: ['BAAI/bge-m3', 'Qwen/Qwen2.5-VL-72B-Instruct'] }),
    saveModelSettings: async input => {
      savedSubmission = input;
      return {
        configured: true,
        provider: input.provider,
        model: input.model,
        baseUrl: input.baseUrl,
        visionModel: input.visionServiceModel,
        visionMode: input.visionMode,
        visionBaseUrl: input.visionBaseUrl,
        visionServiceModel: input.visionServiceModel,
        hasSavedKey: true,
        hasSavedVisionKey: Boolean(input.visionKey),
        encryptionAvailable: true,
        visionConfigured: true
      };
    },
    jobList: async () => [
      { id: 'j-agent', kind: 'answer', projectId: 'p-ui', projectTitle: '图文问答', status: 'fail', payload: { question: '再问一遍' }, error: '超时' },
      { id: 'j-qa', kind: 'notes', projectId: 'p-ui', projectTitle: '图文问答', status: 'fail', payload: { question: '普通问答' }, error: '网络错' }
    ]
  });

  await new Promise(r => setTimeout(r, 40));

  // 1) 关键画面 figure[data-time] 点击跳转 + 笔记帧时间芯片
  const fig = $('notes-result').querySelector('.note-figure[data-time="83"]');
  assert.ok(fig, 'figure 应带有 data-time="83"');
  fig.click();
  assert.match($('media-time').textContent, /^01:23/);

  const frameChip = $('notes-result').querySelector('.frame-citation');
  assert.ok(frameChip);
  assert.match(frameChip.textContent, /画面 01:23/);

  // 2) 单条问答显示微妙用量，总结卡不显示 .result-usage
  assert.equal($('notes-result').querySelector('.result-usage'), null);
  const qaUsage = $('qa-result').querySelector('.result-usage');
  assert.ok(qaUsage);
  assert.match(qaUsage.textContent, /300 token.*输入 240 \/ 输出 60/);

  // 3) 队列支持 answer 与带 question 的 notes
  assert.equal(window.queueKind({ kind: 'answer', payload: { question: 'q' } }), 'Agent 问答');
  assert.equal(window.queueKind({ kind: 'notes', payload: { question: 'q' } }), '问答');
  const entries = window.queueEntries([
    { id: 'j-agent', kind: 'answer', projectId: 'p-ui', status: 'fail', payload: { question: 'q' } }
  ]);
  assert.equal(entries[0].blocked, '');
  assert.equal(entries[0].failed, true);

  // 4) 设置页独立配置 SiliconFlow 视觉服务，主模型保留 DeepSeek
  $('settings-open').click();
  await new Promise(r => setTimeout(r, 20));
  $('vision-mode').value = 'custom';
  $('vision-mode').dispatchEvent(new window.Event('change'));
  assert.equal($('vision-custom').hidden, false);
  $('vision-preset-siliconflow').click();
  assert.equal($('vision-base').value, 'https://api.siliconflow.cn/v1');
  $('vision-probe-models').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal($('vision-model').value, 'Qwen/Qwen2.5-VL-72B-Instruct');
  $('vision-key').value = 'sk-sf-vision';
  $('model-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(r => setTimeout(r, 20));

  assert.equal(savedSubmission.provider, 'deepseek');
  assert.equal(savedSubmission.visionMode, 'custom');
  assert.equal(savedSubmission.visionBaseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(savedSubmission.visionServiceModel, 'Qwen/Qwen2.5-VL-72B-Instruct');
  assert.equal(savedSubmission.visionKey, 'sk-sf-vision');
  assert.equal($('vision-key').value, '');

  // 保存后编辑 vision-base 不应丢掉已保存密钥提示；#model-clear 应与状态同步
  assert.equal($('model-clear').disabled, false);
  $('vision-preset-siliconflow').click();
  assert.match($('vision-hint').textContent, /已保存视觉密钥；留空可保留/);
  assert.match($('vision-hint').textContent, /密钥由系统加密保存在本机/);
});
