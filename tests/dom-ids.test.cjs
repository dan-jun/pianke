'use strict';

// 静态检查：renderer.js 里引用的每个 $(id) 都必须在 index.html 里存在。
// 起因：新增 #retranscribe 时忘了加 HTML，渲染器启动时 null.addEventListener 直接把界面搞死。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function referencedIds(source) {
  const ids = new Set();
  for (const match of source.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)) ids.add(match[1]);
  return ids;
}

function declaredIds(html) {
  const ids = new Set();
  for (const match of html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)) ids.add(match[1]);
  return ids;
}

test('renderer 引用的每个元素 id 都在 index.html 里存在', () => {
  const renderer = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
  const uiDir = path.join(root, 'ui');
  const uiSources = fs.existsSync(uiDir)
    ? fs.readdirSync(uiDir).filter(name => name.endsWith('.js')).sort().map(name => fs.readFileSync(path.join(uiDir, name), 'utf8')).join('\n')
    : '';
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const declared = declaredIds(html);
  const used = referencedIds(renderer + '\n' + uiSources);
  const missing = [...used].filter(id => !declared.has(id)).sort();
  assert.deepEqual(missing, [], '这些 id 在 index.html 里找不到：' + missing.join(', '));
});

test('页面路由里的 data-route 都有对应 section', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const routes = new Set();
  for (const match of html.matchAll(/data-route="([A-Za-z0-9_-]+)"/g)) routes.add(match[1]);
  const pages = new Set();
  for (const match of html.matchAll(/data-page="([A-Za-z0-9_-]+)"/g)) pages.add(match[1]);
  const missing = [...routes].filter(route => !pages.has(route)).sort();
  assert.deepEqual(missing, [], '这些路由没有对应的页面：' + missing.join(', '));
});
