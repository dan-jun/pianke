'use strict';

// 白名单体检：手机端能调的通道，处理函数里不许出现弹原生框 / 桌面硬件。
//
// 起因：把通道放进 web-policy 时如果没注意它内部会 dialog.showOpenDialog，
// 手机点一下，电脑上就挂着一个没人点的框，体验比不给还差。
// 这个测试把每个白名单通道追到 main.cjs 的函数体里（连同它调用的本地函数），
// 碰到禁用 API 就判红。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const policy = require('../web-policy.cjs');

const root = path.join(__dirname, '..');
const mainFile = fs.readFileSync(path.join(root, 'main.cjs'), 'utf8');
const ipcDir = path.join(root, 'ipc');
const ipcSources = fs.existsSync(ipcDir)
  ? fs.readdirSync(ipcDir).filter(name => name.endsWith('.cjs')).sort().map(name => fs.readFileSync(path.join(ipcDir, name), 'utf8')).join('\n')
  : '';
const main = mainFile + '\n' + ipcSources;

// 只禁「会卡住用户」和「手机根本用不了」的；safeStorage 是解密密钥用的，
// 生成类通道（generate / translate / askProjects …）都离不开它，所以不在禁用列表。
const FORBIDDEN = /(?:^|[^A-Za-z0-9_])(dialog\s*\.|desktopCapturer\s*\.|shell\s*\.\s*openExternal|new\s+BrowserWindow)/g;

function matchParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\') { i += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '/' && text[i + 1] === '/') {
      const newline = text.indexOf('\n', i);
      i = newline === -1 ? text.length : newline;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 收集顶层函数与箭头函数常量的源码，供递归查找。
function collectDefinitions(source) {
  const found = new Map();
  for (const match of source.matchAll(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/gm)) {
    const open = source.indexOf('(', match.index);
    const close = matchParen(source, open);
    if (close === -1) continue;
    const brace = source.indexOf('{', close);
    if (brace === -1) continue;
    const end = matchParen(source, brace);
    if (end === -1) continue;
    found.set(match[1], source.slice(match.index, end + 1));
  }
  return found;
}

const definitions = collectDefinitions(main);

function scanForbidden(text, depth = 0, seen = new Set()) {
  const hits = [...text.matchAll(FORBIDDEN)].map(item => item[1].replace(/\s+/g, ''));
  if (depth >= 3) return hits;
  for (const call of text.matchAll(/([A-Za-z0-9_]+)\s*\(/g)) {
    const name = call[1];
    if (seen.has(name) || !definitions.has(name)) continue;
    seen.add(name);
    hits.push(...scanForbidden(definitions.get(name), depth + 1, seen));
  }
  return [...new Set(hits)];
}

// 从 register('通道', ...) 里切出第二个参数的源码。
function handlerSource(channel) {
  const needle = `register('${channel}',`;
  const at = main.indexOf(needle);
  if (at === -1) return null;
  const open = main.indexOf('(', at);
  const close = matchParen(main, open);
  if (close === -1) return null;
  return main.slice(open + 1, close);
}

test('白名单里的每个通道都在 main.cjs 注册了', () => {
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const missing = [...policy.ALLOWED].filter(name => !registered.has(name)).sort();
  assert.deepEqual(missing, [], '这些放行的通道没在 main 注册：' + missing.join(', '));
});

test('放行的通道不会弹原生对话框、不会用桌面硬件', () => {
  const offenders = [];
  for (const channel of policy.ALLOWED) {
    const source = handlerSource(channel);
    if (source === null) continue; // 上面那条测试会报注册缺失
    const named = /^\s*([A-Za-z0-9_]+)\s*$/.exec(source);
    const body = named && definitions.has(named[1]) ? definitions.get(named[1]) : source;
    const hits = scanForbidden(body, 0, new Set(named ? [named[1]] : []));
    if (hits.length) offenders.push(channel + ' → ' + hits.join('/'));
  }
  assert.deepEqual(offenders, [], '这些通道在手机端会卡住或根本不可用：\n  ' + offenders.join('\n  '));
});

test('给了拒绝理由的通道不能同时被放行', () => {
  const both = Object.keys(policy.DENIED).filter(channel => policy.ALLOWED.has(channel));
  assert.deepEqual(both, [], '这两个表打架了：' + both.join(', '));
});

test('拒绝理由都是人话，不是通道名', () => {
  for (const [channel, reason] of Object.entries(policy.DENIED)) {
    assert.ok(reason.length >= 8, channel + ' 的理由太短了：' + reason);
    assert.ok(/[\u4e00-\u9fa5]/.test(reason), channel + ' 的理由应该是中文：' + reason);
    assert.ok(!reason.includes(channel), channel + ' 的理由不该只是把通道名念一遍');
  }
});

test('没登记的通道也有兜底理由', () => {
  assert.match(policy.denyReason('madeUpChannel'), /没有开放/);
  assert.match(policy.denyReason(''), /无效/);
  assert.equal(policy.denyReason(null).includes('null'), false);
});

test('拒绝理由表里的通道都是真实存在的', () => {
  // 表里写错名字不会有任何报错，只会让某个通道落到兜底文案，这里把它抓出来。
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const unknown = Object.keys(policy.DENIED).filter(name => !registered.has(name)).sort();
  assert.deepEqual(unknown, [], '拒绝理由里写了不存在的通道：' + unknown.join(', '));
});

test('遥控器要用的几个通道确实放行了', () => {
  // 手机版的核心用法：看内容 + 让电脑干活。少了它们这个功能就没意义。
  for (const name of ['list', 'importOnline', 'generate', 'generateLearning', 'jobList', 'lanStatus']) {
    assert.equal(policy.isAllowed(name), true, name + ' 应该放行');
  }
});

test('会弹文件框的通道确实挡住了', () => {
  for (const name of ['importFiles', 'importBatch', 'courseware', 'saveFrame', 'pickImages', 'openExternal', 'loginSiteCookies']) {
    assert.equal(policy.isAllowed(name), false, name + ' 不该放行');
  }
});

test('五个导出通道仅在末位提供非空 savePath 时放行', () => {
  for (const name of ['exportPptx', 'exportInfographic', 'exportChart', 'exportAnim', 'exportFile']) {
    assert.ok(policy.DENIED[name]);
    assert.equal(policy.isAllowed(name, []), false, name);
    assert.equal(policy.isAllowed(name, [{ savePath: '' }]), false, name);
    assert.equal(policy.isAllowed(name, ['id', { savePath: 'x' }]), true, name);
  }
});

test('所有注册与暴露的通道都在 web-policy 中显式登记', () => {
  const registered = new Set([...main.matchAll(/register\('([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const preload = fs.readFileSync(path.join(root, 'preload.cjs'), 'utf8');
  const block = /const channels = \[([\s\S]*?)\];/.exec(preload)?.[1] || '';
  const exposed = new Set([...block.matchAll(/'([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  const all = new Set([...registered, ...exposed]);
  const unregistered = [...all].filter(name => !policy.ALLOWED.has(name) && !Object.prototype.hasOwnProperty.call(policy.DENIED, name)).sort();
  assert.deepEqual(unregistered, [], '这些通道漏登记在 web-policy.cjs：' + unregistered.join(', '));
});

test('增量重算与 DAG 状态通道在 web-policy 中放行且无桌面阻塞 API', () => {
  for (const name of ['dagStatus', 'incrementalRecompute']) {
    assert.equal(policy.isAllowed(name), true, name + ' 应该放行');
  }
});
