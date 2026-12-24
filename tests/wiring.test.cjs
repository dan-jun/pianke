'use strict';

// 静态一致性检查（除 id 之外）：
// 1. renderer 里 querySelector('#x') / getElementById('x') 也必须存在
// 2. renderer 调用的 backend.xxx 必须在 preload 里暴露
// 3. preload 暴露的每个通道必须在 main 里注册
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const rendererFile = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
const uiDir = path.join(root, 'ui');
const uiSources = fs.existsSync(uiDir)
  ? fs.readdirSync(uiDir).filter(name => name.endsWith('.js')).sort().map(name => fs.readFileSync(path.join(uiDir, name), 'utf8')).join('\n')
  : '';
const renderer = rendererFile + '\n' + uiSources;
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.cjs'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.cjs'), 'utf8');
const ipcDir = path.join(root, 'ipc');
const ipcSources = fs.existsSync(ipcDir)
  ? fs.readdirSync(ipcDir).filter(name => name.endsWith('.cjs')).sort().map(name => fs.readFileSync(path.join(ipcDir, name), 'utf8')).join('\n')
  : '';
const mainAndIpc = main + '\n' + ipcSources;

test('querySelector("#id") / getElementById 引用的元素都存在', () => {
  const declared = new Set([...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map(match => match[1]));
  const used = new Set();
  for (const match of renderer.matchAll(/querySelector(?:All)?\(['"]#([A-Za-z0-9_-]+)['"]\)/g)) used.add(match[1]);
  for (const match of renderer.matchAll(/getElementById\(['"]([A-Za-z0-9_-]+)['"]\)/g)) used.add(match[1]);
  const missing = [...used].filter(id => !declared.has(id)).sort();
  assert.deepEqual(missing, [], '这些 id 在 index.html 里找不到：' + missing.join(', '));
});

test('renderer 用的 backend.xxx 都在 preload 里暴露了', () => {
  const exposed = new Set();
  const block = /const channels = \[([\s\S]*?)\];/.exec(preload)?.[1] || '';
  for (const match of block.matchAll(/'([A-Za-z0-9_]+)'/g)) exposed.add(match[1]);
  // 事件订阅类方法（onProjects / onTranscribeProgress…）是在 exposeInMainWorld 里手写的
  for (const match of preload.matchAll(/^\s{2}([A-Za-z0-9_]+)\s*:/gm)) exposed.add(match[1]);
  const used = new Set([...renderer.matchAll(/backend\.([A-Za-z0-9_]+)\(/g)].map(match => match[1]));
  const missing = [...used].filter(name => !exposed.has(name)).sort();
  assert.deepEqual(missing, [], '这些后台方法没在 preload 暴露：' + missing.join(', '));
});

test('preload 暴露的每个通道都在 main 里注册了', () => {
  const exposed = new Set();
  const block = /const channels = \[([\s\S]*?)\];/.exec(preload)?.[1] || '';
  for (const match of block.matchAll(/'([A-Za-z0-9_]+)'/g)) exposed.add(match[1]);
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const missing = [...exposed].filter(name => !registered.has(name)).sort();
  assert.deepEqual(missing, [], '这些通道没在 main 注册：' + missing.join(', '));
});

test('画面问答 / 画面摘要 / 硬字幕识别都走 visionModelSettings（填了视觉模型就优先用兼容接口）', () => {
  const sites = [...mainAndIpc.matchAll(/visionModelSettings\(\)/g)].length;
  assert.ok(sites >= 4, 'visionModelSettings 至少要有一处定义 + 三处调用，当前 ' + sites);
  assert.match(mainAndIpc, /askFrame\(\{[^}]*\}, visionModelSettings\(\)\)/);
  assert.match(mainAndIpc, /extractHardSubtitles\(source, \{[^}]*visionModelSettings\(\)/);
});

// ===== 百度网盘与用量记账的接线（2026-11-29 新增）=====

test('百度网盘这一组通道都注册了，界面才点得动', () => {
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  for (const name of ['baiduStatus', 'baiduSaveApp', 'baiduAuthUrl', 'baiduAuthorize', 'baiduList', 'baiduImport', 'baiduCancel']) {
    assert.ok(registered.has(name), '主进程没注册 ' + name);
  }
});

test('用量这一组通道都注册了', () => {
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  for (const name of ['usageSummary', 'saveUsagePrices']) {
    assert.ok(registered.has(name), '主进程没注册 ' + name);
  }
});

test('用量记账钩子真的接在启动流程里，不是写了没人调', () => {
  assert.match(main, /onUsage\(/, 'main.cjs 要把 content.cjs 的记账钩子挂上');
  assert.match(main, /function recordUsage\(/, '要有 recordUsage 实现');
  // 钩子必须在 start() 里注册；挂在模块顶层会在 app.getPath 还没准备好时炸。
  const startBody = /async function start\(\)[\s\S]*?onUsage\(/.test(main);
  assert.ok(startBody, 'onUsage 要在 start() 里注册');
});

// 记账是在 generate() 里触发的。如果忘了调 recordUsage，界面会永远显示 0 token
// ——比报错还糟，因为它看起来"正常"。
test('content.cjs 的 generate 真的会读用量并上报', () => {
  const content = fs.readFileSync(path.join(root, 'content.cjs'), 'utf8');
  assert.match(content, /const usage = readUsage\(result, chat\)/, '要从响应里读 usage');
  assert.match(content, /recordUsage\(\{[\s\S]{0,120}?provider/, '要上报 provider/model/token');
});

test('百度与用量的通道和网页版白名单口径一致', () => {
  const policy = require('../web-policy.cjs');
  // 只读/遥控的要在白名单里，碰密钥和授权的必须被拒。
  for (const name of ['baiduStatus', 'baiduList', 'baiduImport', 'baiduCancel', 'usageSummary']) {
    assert.ok(policy.isAllowed(name), name + ' 应该允许手机端调用');
  }
  for (const name of ['baiduSaveApp', 'baiduAuthUrl', 'baiduAuthorize', 'saveUsagePrices']) {
    assert.ok(!policy.isAllowed(name), name + ' 涉及密钥/设置，手机端不该放行');
    assert.ok(policy.denyReason(name).length > 8, name + ' 要有给人看的拒绝理由');
  }
});

test('generateNoteInner 先抽关键帧再写入自定义总结，避免 customSummaries 与 notes 正文不一致', () => {
  const fnMatch = /async function generateNoteInner[\s\S]*?\n\}/.exec(main);
  assert.ok(fnMatch, '找不到 generateNoteInner');
  const body = fnMatch[0];
  const captureIdx = body.indexOf('await captureKeyFrames(');
  const customIdx = body.indexOf('upsertCustomSummary(');
  assert.ok(captureIdx >= 0 && customIdx >= 0, '应同时包含 captureKeyFrames 与 upsertCustomSummary');
  assert.ok(captureIdx < customIdx, 'captureKeyFrames 必须在 upsertCustomSummary 之前执行');
});

test('loginSiteCookies 与 onBaiduProgress 接线完整且符合桌面专属约束', () => {
  const policy = require('../web-policy.cjs');
  const bridge = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  assert.match(main, /register\('loginSiteCookies',\s*loginSiteCookies\)/);
  assert.match(preload, /'loginSiteCookies'/);
  assert.match(bridge, /'loginSiteCookies'/);
  assert.equal(policy.isAllowed('loginSiteCookies'), false);
  assert.ok(policy.denyReason('loginSiteCookies').length >= 8);

  assert.match(main, /webContents\.send\('desk:baidu-progress'/);
  assert.match(main, /webServer\?\.broadcast\('baidu'/);
  assert.match(preload, /onBaiduProgress\s*:\s*callback\s*=>/);
  assert.match(preload, /ipcRenderer\.on\('desk:baidu-progress'/);
  assert.match(bridge, /api\.onBaiduProgress\s*=\s*callback\s*=>/);

  const fnMatch = /async function baiduImportFiles\(input\)[\s\S]*?\n\}/.exec(main);
  assert.ok(fnMatch);
  assert.match(fnMatch[0], /Array\.isArray\(input\)/, '应向后兼容原始数组入参');
  assert.match(fnMatch[0], /baidu\.listDirectory\(/);
  assert.match(fnMatch[0], /baidu\.selectAutoSubtitles\(/);
});

test('百度分享与夸克网盘通道 5 端对齐且符合 web-policy 口径', () => {
  const policy = require('../web-policy.cjs');
  const bridge = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const preloadChannels = new Set([...(/const channels = \[([\s\S]*?)\];/.exec(preload)?.[1] || '').matchAll(/'([A-Za-z0-9_]+)'/g)].map(m => m[1]));
  const bridgeChannels = new Set([...(/const channels = \[([\s\S]*?)\];/.exec(bridge)?.[1] || '').matchAll(/'([A-Za-z0-9_]+)'/g)].map(m => m[1]));

  const allowedChannels = [
    'baiduShareOpen', 'baiduShareList', 'baiduShareImport', 'baiduShareCancel',
    'panCaptchaSubmit',
    'quarkStatus', 'quarkShareOpen', 'quarkShareList', 'quarkShareImport', 'quarkShareCancel', 'quarkCleanupTemp'
  ];
  const deniedChannels = [
    'baiduQrStart', 'baiduQrPoll', 'baiduCookieLogin', 'baiduCookieLogout',
    'quarkQrStart', 'quarkQrPoll', 'quarkCookieLogin', 'quarkCookieLogout'
  ];

  for (const ch of [...allowedChannels, ...deniedChannels]) {
    assert.ok(registered.has(ch), 'main.cjs 未注册 ' + ch);
    assert.ok(preloadChannels.has(ch), 'preload.cjs 未暴露 ' + ch);
    assert.ok(bridgeChannels.has(ch), 'bridge.js 未暴露 ' + ch);
  }
  for (const ch of allowedChannels) {
    assert.equal(policy.isAllowed(ch), true, ch + ' 应在 web-policy 中放行');
  }
  for (const ch of deniedChannels) {
    assert.equal(policy.isAllowed(ch), false, ch + ' 涉及登录写凭证，应在 web-policy 中拒绝');
    assert.ok(policy.denyReason(ch).length >= 8);
  }

  assert.match(preload, /onQuarkProgress\s*:/);
  assert.match(preload, /ipcRenderer\.on\('desk:quark-progress'/);
  assert.match(bridge, /api\.onQuarkProgress\s*=/);
  assert.match(preload, /onPanCaptcha\s*:/);
  assert.match(preload, /ipcRenderer\.on\('desk:pan-captcha'/);
  assert.match(bridge, /api\.onPanCaptcha\s*=/);
});

test('Stage 5->7 增量重算与 Anytime 预算选择器 5 端接线完整', () => {
  const policy = require('../web-policy.cjs');
  const bridge = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(m => m[1]));
  const preloadChannels = new Set([...(/const channels = \[([\s\S]*?)\];/.exec(preload)?.[1] || '').matchAll(/'([A-Za-z0-9_]+)'/g)].map(m => m[1]));
  const bridgeChannels = new Set([...(/const channels = \[([\s\S]*?)\];/.exec(bridge)?.[1] || '').matchAll(/'([A-Za-z0-9_]+)'/g)].map(m => m[1]));

  for (const ch of ['incrementalRecompute', 'dagStatus']) {
    assert.ok(registered.has(ch), 'main.cjs 未注册 ' + ch);
    assert.ok(preloadChannels.has(ch), 'preload.cjs 未暴露 ' + ch);
    assert.ok(bridgeChannels.has(ch), 'bridge.js 未暴露 ' + ch);
    assert.equal(policy.isAllowed(ch), true, ch + ' 应在 web-policy 中放行');
  }

  assert.match(main, /recomputeIncremental\(/, 'main.cjs 必须调用 recomputeIncremental');
  assert.match(html, /id="incremental-recompute"/);
  assert.match(html, /id="dag-dirty-badge"/);
  assert.match(html, /id="agent-budget-mode"/);
  assert.match(renderer, /backend\.incrementalRecompute\(/);
  assert.match(renderer, /backend\.dagStatus\(/);
  assert.match(renderer, /backend\.agent\([^)]*anytimeBudget:/);
});
