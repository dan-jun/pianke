'use strict';

// note-render：Markdown + LaTeX 渲染（标题/列表/代码/公式），浏览器与 Node 共用同一份实现。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const katex = require('../vendor/katex/katex.min.js');
const { render } = require('../note-render.js');

test('标题、列表、加粗、行内代码都渲染出来', () => {
  const html = render([
    '此处讲三个要点：',
    '',
    '### 1. 矩阵乘法',
    '',
    '**形状规则**：`A` 的列数等于 `B` 的行数。',
    '',
    '- 列的组合',
    '- 行的组合',
    '',
    '1. 先看列',
    '2. 再看行'
  ].join('\n'), { katex });
  assert.match(html, /<h3[^>]*>1\. 矩阵乘法<\/h3>/);
  assert.match(html, /<strong>形状规则<\/strong>/);
  assert.match(html, /<code>A<\/code>/);
  assert.match(html, /<ul>/);
  assert.equal((html.match(/<li>/g) || []).length, 4);
  assert.match(html, /<ol>/);
});

test('行内公式与块级公式交给 KaTeX 渲染，不再是纯文本', () => {
  const html = render('设 $A$ 是 $m \\times n$ 的矩阵。\n\n$$C_{ij}=\\sum_{k=1}^{n} A_{ik}B_{kj}$$', { katex });
  assert.equal((html.match(/class="katex"/g) || []).length, 3);
  assert.match(html, /class="math-block"/);
  assert.doesNotMatch(html, /\$\$C_\{ij\}/);
});

test('代码块保留原文并转义，不参与 Markdown 解析', () => {
  const html = render('```python\nA = np.array([[1, 2]])  # a*b\n```', { katex });
  assert.match(html, /<pre class="code-block" data-lang="python">/);
  assert.match(html, /A = np\.array\(\[\[1, 2\]\]\)/);
});

test('模型返回的 HTML 被转义，不会当标签执行', () => {
  const html = render('<script>alert(1)</script> 和 <img src=x onerror=alert(1)>', { katex });
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;script&gt;/);
});

test('没有 KaTeX 时公式退化为代码，不抛错', () => {
  const html = render('式子 $a^2 + b^2$', {});
  assert.match(html, /math-fallback/);
});

test('note-render.js 被 renderer 与页面正确接入', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /vendor\/katex\/katex\.min\.css/);
  assert.match(html, /vendor\/katex\/katex\.min\.js/);
  assert.match(html, /note-render\.js/);
  const renderer = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
  assert.match(renderer, /PiankeNote\.render/);
  for (const file of ['katex.min.js', 'katex.min.css']) {
    assert.ok(fs.existsSync(path.join(root, 'vendor', 'katex', file)), '缺少 ' + file);
  }
  assert.ok(fs.readdirSync(path.join(root, 'vendor', 'katex', 'fonts')).length >= 10, 'KaTeX 字体缺失');
});

test('表格渲染成 table，表头/数据行都对', () => {
  const html = render(['| 视角 | 含义 |', '|---|---|', '| 行乘列 | 点积 |', '| 列组合 | 线性组合 |'].join('\n'), { katex });
  assert.match(html, /<table>/);
  assert.equal((html.match(/<th>/g) || []).length, 2);
  assert.equal((html.match(/<td>/g) || []).length, 4);
  assert.match(html, /行乘列/);
});

test('三个以上标题才给目录，锚点对得上', () => {
  const text = ['### 一', '内容', '### 二', '内容', '### 三', '内容'].join('\n');
  const html = render(text, { katex });
  assert.match(html, /note-outline/);
  assert.equal((html.match(/id="note-h-/g) || []).length, 3);
  assert.equal((html.match(/href="#note-h-/g) || []).length, 3);
  const short = render('### 只有一个\n\n正文', { katex });
  assert.doesNotMatch(short, /note-outline/);
});

test('笔记里的 [mm:ss] 变成可点时间片，且不破坏公式', () => {
  const { render, toSeconds } = require('../note-render.js');
  const katex = require('../vendor/katex/katex.min.js');
  const html = render('要点一 [01:23]，另一点 [1:02:03]。公式 $x[0:1]$ 不动。', { katex });
  assert.equal((html.match(/class="time-chip"/g) || []).length, 2, '两个时间戳都要变成时间片');
  assert.match(html, /data-time="83"/);
  assert.match(html, /data-time="3723"/);
  assert.equal((html.match(/class="katex"/g) || []).length, 1, '公式照常渲染');
  assert.equal(toSeconds('01:23'), 83);
  assert.equal(toSeconds('1:02:03'), 3723);
  assert.equal(toSeconds('abc'), -1);
});

test('公式内包含 < > & 与行内代码包含 $ * 时不会产生 HTML 乱码或截断', () => {
  const html = render([
    '设集合满足 $a < b \\land x > 0$，矩阵为 $\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}$。',
    '环境变量 `$PATH` 和表达式 `a * b` 与价格 $100 到 $200 不应误伤。',
    '使用 \\(E = mc^2\\) 与块级定界：',
    '\\[J(w) = \\mathbb{E}[f(w, x)]\\]'
  ].join('\n\n'), { katex });
  assert.doesNotMatch(html, /class="math-fallback"/);
  assert.doesNotMatch(html, /&amp;lt;|&lt;.*\\land/);
  assert.match(html, /<code>\$PATH<\/code>/);
  assert.match(html, /<code>a \* b<\/code>/);
  assert.match(html, /价格 \$100 到 \$200/);
  assert.ok((html.match(/class="katex"/g) || []).length >= 4);
});

test('历史被切坏的跨段公式与带空行表格在渲染时自愈', () => {
  const broken = [
    '其中 $q_\\pi(s,',
    '',
    'a\')$ 表示动作值，另有表如下：',
    '',
    '| BGD | 1 |',
    '',
    '|---|---|',
    '',
    '| SGD | 2 |'
  ].join('\n');
  const html = render(broken, { katex });
  assert.match(html, /class="katex"/, '跨段公式应合并回一条完整 KaTeX');
  assert.match(html, /<table>[\s\S]*<th>BGD<\/th>[\s\S]*<td>SGD<\/td>/, '带空行的表格应合并渲染');
});

test('关键画面 figure 从图注提取时间戳写入 data-time，无时间戳时不写', () => {
  const html = render([
    '![关键画面 01:23](frames/11111111-1111-4111-8111-111111111111.jpg)',
    '',
    '![[1:02:03] 重点](frames/22222222-2222-4222-8222-222222222222.jpg)',
    '',
    '![没有时间的图](frames/33333333-3333-4333-8333-333333333333.jpg)'
  ].join('\n'), { katex });
  assert.match(html, /<figure class="note-figure" data-time="83"[^>]*>/);
  assert.match(html, /<figure class="note-figure" data-time="3723"[^>]*>/);
  assert.match(html, /<figure class="note-figure"><img[^>]*alt="没有时间的图"/);
});

test('HTML 属性中的双引号与单引号会被安全转义，防止 data-lang / src / alt 注入', () => {
  const { JSDOM } = require('jsdom');
  const html = render([
    '```python" onclick="alert(1)',
    "print('hi')",
    '```',
    '',
    '![图注" onmouseover="alert(2)\'](frames/x"onload="alert_3.jpg)'
  ].join('\n'), { katex });
  assert.match(html, /data-lang="python&quot; onclick=&quot;alert\(1\)"/);
  assert.match(html, /src="frames\/x&quot;onload=&quot;alert_3\.jpg"/);
  assert.match(html, /alt="图注&quot; onmouseover=&quot;alert\(2\)&#39;"/);
  const doc = new JSDOM(html).window.document;
  const pre = doc.querySelector('pre.code-block');
  const img = doc.querySelector('figure.note-figure img');
  assert.equal(pre.getAttribute('onclick'), null);
  assert.equal(pre.getAttribute('data-lang'), 'python" onclick="alert(1)');
  assert.equal(img.getAttribute('onload'), null);
  assert.equal(img.getAttribute('onmouseover'), null);
  assert.equal(img.getAttribute('src'), 'frames/x"onload="alert_3.jpg');
});
