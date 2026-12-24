'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { THEMES, buildXhsCards, renderXhsCardsHtml, exportXhsCardsHtml } = require('../exporters/xhs-cards.cjs');

test('buildXhsCards creates cover, paginated body cards, and takeaway card', () => {
  assert.throws(() => buildXhsCards({ title: '空' }), /无法生成/);

  const cards = buildXhsCards({
    title: 'Python 列表推导式 3 分钟精讲',
    notes: [
      '## 1. 基础语法',
      '- [x for x in items] 比循环更紧凑 [00:12]',
      '- 可配合条件过滤 if x > 0',
      '## 2. 常见误区',
      '- 不要嵌套超过两层，否则可读性变差',
      '- 需要惰性求值时改用生成器表达式'
    ].join('\n'),
    highlights: [{ text: '可读性永远优先于炫技' }],
    maxCards: 6
  });

  assert.ok(cards.length >= 3 && cards.length <= 6);
  assert.equal(cards[0].kind, 'cover');
  assert.equal(cards[cards.length - 1].kind, 'summary');
  assert.doesNotMatch(cards.map(c => c.points.join(' ')).join(' '), /\[00:12\]/);
});

test('renderXhsCardsHtml escapes XSS and exportXhsCardsHtml writes atomic html file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-xhs-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'cards.html');

  const res = await exportXhsCardsHtml({
    title: '安全测试 <script>alert(1)</script>',
    notes: '## 重点\n- 内容 <img src=x onerror=alert(1)>',
    theme: 'mint',
    filePath: out
  });

  assert.equal(res.theme, 'mint');
  assert.ok(Object.keys(THEMES).includes(res.theme));
  const html = await fs.readFile(out, 'utf8');
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /aspect-ratio: 3 \/ 4/);
});
