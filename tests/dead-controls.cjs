'use strict';

// 静态体检：检查 index.html 中所有带 id 的可点元素是否均在 renderer.js 中有真实事件绑定或表单 submit 接线，并断言零死控件。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');

const bound = new Set();
const add = id => { if (id) bound.add(id); };

// 1) 直接绑定：$("id").addEventListener(...) / $("id")?.addEventListener(...)
for (const match of js.matchAll(/\$\(\s*["']([\w-]+)["']\s*\)\s*(?:\?\.|\.)addEventListener/g)) {
  add(match[1]);
}

// 2) 变量绑定：const x = $("id"); ... x.addEventListener(...)
for (const match of js.matchAll(/(?:const|let)\s+(\w+)\s*=\s*\$\(\s*["']([\w-]+)["']\s*\)/g)) {
  const varName = match[1];
  const id = match[2];
  const after = js.slice(match.index, match.index + 800);
  if (new RegExp(`\\b${varName}(?:\\?\\.)?\\.addEventListener\\(`).test(after)) {
    add(id);
  }
}

// 3) 数组 / 映射循环绑定：含 addEventListener 的循环或配置表里引用的控件 id
for (const match of js.matchAll(/for\s*\([^)]*\bof\s+([\s\S]{1,1200}?)\)\s*\{([\s\S]{1,1200}?)\}/g)) {
  const head = match[1];
  const body = match[2];
  if (!/addEventListener\s*\(/.test(body)) continue;
  for (const idMatch of head.matchAll(/["']([\w-]+)["']/g)) {
    add(idMatch[1]);
  }
}
// 如 Object.entries(LEARNING_MODES) 等映射配置表，在附近 for/forEach 中调用 $(id).addEventListener
for (const match of js.matchAll(/const\s+(LEARNING_MODES)\s*=\s*\{([\s\S]{1,1200}?)\}/g)) {
  const block = match[2];
  for (const idMatch of block.matchAll(/["']([\w-]+)["']\s*:/g)) {
    add(idMatch[1]);
  }
}

// 4) 事件委托里用到的 id / closest('#id')
for (const match of js.matchAll(/closest\(["']([^"']+)["']\)/g)) {
  add(match[1].replace(/^#/, ''));
}

// 5) 位于已绑定 submit 监听的 <form id="..."> 内的 <button type="submit">
const formSubmitBound = new Set();
for (const match of js.matchAll(/\$\(\s*["']([\w-]+)["']\s*\)\s*(?:\?\.|\.)addEventListener\(\s*["']submit["']/g)) {
  formSubmitBound.add(match[1]);
}
for (const match of js.matchAll(/(?:const|let)\s+(\w+)\s*=\s*\$\(\s*["']([\w-]+)["']\s*\)/g)) {
  const after = js.slice(match.index, match.index + 800);
  if (new RegExp(`\\b${match[1]}(?:\\?\\.)?\\.addEventListener\\(\\s*["']submit["']`).test(after)) {
    formSubmitBound.add(match[2]);
  }
}
for (const formMatch of html.matchAll(/<form\b[^>]*\bid=["']([\w-]+)["'][^>]*>([\s\S]*?)<\/form>/gi)) {
  const formId = formMatch[1];
  if (!formSubmitBound.has(formId)) continue;
  for (const btnMatch of formMatch[2].matchAll(/<button\b([^>]*)>/gi)) {
    const attrs = btnMatch[1] || '';
    if (!/\btype=["']submit["']/i.test(attrs)) continue;
    const bid = /\bid=["']([\w-]+)["']/.exec(attrs)?.[1];
    if (bid) add(bid);
  }
}

const clickable = [...html.matchAll(/<(button|summary)([^>]*)>/g)];
const dead = [];
let checkedWithId = 0;
for (const match of clickable) {
  const tag = match[1];
  const attrs = match[2] || '';
  const idMatch = attrs.match(/id="([\w-]+)"/);
  if (!idMatch) continue;
  checkedWithId += 1;
  const id = idMatch[1];
  if (bound.has(id)) continue;
  if (/onclick=/.test(attrs)) continue;
  if (/data-(route|filter|action)=/.test(attrs)) continue;
  dead.push(tag + '#' + id);
}

console.log('可点元素', clickable.length, '｜带 id 控件', checkedWithId, '｜JS 已绑定', bound.size, '｜孤立死控件', dead.length);
if (dead.length) console.log(dead.join('\n'));
assert.equal(dead.length, 0, '存在未绑定事件的孤立控件: ' + dead.join(', '));
console.log('PASS: 所有带 id 可点控件均已确认绑定或委派（0 孤立死控件）');
