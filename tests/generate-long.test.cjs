const fs = require('node:fs');
'use strict';

// generateLong：先把分段计划要出来，再逐段生成，最后按标题拼起来。
const assert = require('node:assert/strict');
const test = require('node:test');

const { generateLong } = require('../content.cjs');

function stubRequest(responses) {
  let index = 0;
  return async (url, options) => {
    const body = JSON.parse(options.body);
    const reply = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const content = typeof reply === 'function' ? reply(body) : reply;
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] })
    };
  };
}

const baseSettings = { key: 'k', provider: 'deepseek', model: 'deepseek-flash' };

test('generateLong 按分段计划逐段生成并拼接', async () => {
  const segments = [
    { id: 's1', start: 0, end: 5, text: '第一段讲矩阵乘法的四种视角' },
    { id: 's2', start: 5, end: 9, text: '第二段讲逆矩阵' }
  ];
  const request = stubRequest([
    JSON.stringify({ text: '四种视角｜行列点积、列组合、行组合、秩1分解\n逆矩阵｜可逆条件与求法', citations: [1] }),
    JSON.stringify({ text: '（1）行乘列…（2）列组合…', citations: [1] }),
    JSON.stringify({ text: '逆矩阵存在当且仅当行列式非零。', citations: [2] })
  ]);
  const result = await generateLong({ segments, prompt: '请写详细笔记' }, { ...baseSettings, request });
  assert.equal(result.sections, 2);
  assert.match(result.text, /^## 四种视角/);
  assert.match(result.text, /## 逆矩阵/);
  assert.match(result.text, /行列式非零/);
  assert.deepEqual(result.citations.slice().sort(), ['s1', 's2']);
});

test('generateLong 计划为空时给出明确错误', async () => {
  const segments = [{ id: 's1', start: 0, end: 5, text: '一句字幕' }];
  const request = stubRequest([JSON.stringify({ text: '｜｜', citations: [] })]);
  await assert.rejects(generateLong({ segments, prompt: 'x' }, { ...baseSettings, request }), /分段计划/);
});

test('系统指令里带开场速览规则（主题 + 顶三条要点带时间戳）', () => {
  const source = fs.readFileSync(require('node:path').join(__dirname, '..', 'content.cjs'), 'utf8');
  assert.match(source, /速览/);
  assert.match(source, /时间戳/);
});

test('generateChunked 把长字幕拆段且只保留一个速览', async () => {
  const { generateChunked } = require('../content.cjs');
  const segments = Array.from({ length: 900 }, (_, i) => ({ id: 's' + i, start: i * 2, end: i * 2 + 2, text: '第' + i + '句' }));
  const replies = [
    JSON.stringify({ text: '【速览】\n视频主题：A\n\n### 1. 甲【速览】\n正文一', citations: [1] }),
    JSON.stringify({ text: '【速览】\n视频主题：B\n\n### 2. 乙', citations: [2] }),
    JSON.stringify({ text: '### 3. 丙', citations: [3] })
  ];
  let call = 0;
  const request = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: replies[Math.min(call++, replies.length - 1)] } }] }) });
  const result = await generateChunked({ segments, prompt: '写笔记' }, { key: 'k', provider: 'deepseek', model: 'deepseek-flash', request }, { parts: 3 });
  assert.equal((result.text.match(/【速览】/g) || []).length, 1, '只保留第一段速览');
  assert.match(result.text, /### 2\. 乙/);
  assert.ok(Array.isArray(result.citations) && result.citations.length > 0, '引用要合并保留');
  assert.ok(call >= 3, '至少调了三次模型');
});

test('ensureCodeBlocks：提示词要代码但正文没有时，补一次代码附录', async () => {
  const { ensureCodeBlocks } = require('../content.cjs');
  const segments = [{ id: 's1', start: 0, end: 5, text: '这节课讲 HTML 表格' }];
  let call = 0;
  const replies = [
    JSON.stringify({ text: '表格\n```python\nrows = [[1, 2]]\n```', citations: [1] })
  ];
  const request = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: replies[Math.min(call++, 0)] } }] })
  });
  const settings = { key: 'k', provider: 'deepseek', model: 'deepseek-flash', request };
  const first = { text: '### 1. 表格\n用 table/thead 写表格，没有代码。', citations: ['s1'] };
  const result = await ensureCodeBlocks(first, { prompt: '所有代码用 ```python 代码块包裹', segments }, settings);
  assert.match(result.text, /代码附录/);
  assert.match(result.text, /```python/);
});

test('ensureCodeBlocks：提示词没要求代码时保持原样', async () => {
  const { ensureCodeBlocks } = require('../content.cjs');
  const result = await ensureCodeBlocks({ text: '纯文字笔记', citations: [] }, { prompt: '写要点', segments: [] }, { key: 'k', provider: 'deepseek', model: 'deepseek-flash' });
  assert.equal(result.text, '纯文字笔记');
});

test('mergeSectionHeadings：同名小节合并、编号重排', () => {
  const { mergeSectionHeadings } = require('../content.cjs');
  const text = [
    '【速览】',
    '视频主题：x',
    '',
    '### 1. 本节课核心思维',
    'A 段内容',
    '',
    '### 2. 重点知识点',
    'B 段',
    '',
    '### 1. 本节课核心思维',
    'A 段续',
    '',
    '### 3. 作业',
    'C 段'
  ].join('\n');
  const merged = mergeSectionHeadings(text);
  assert.equal((merged.match(/本节课核心思维/g) || []).length, 1, '同名小节只保留一个');
  assert.match(merged, /A 段内容/);
  assert.match(merged, /A 段续/);
  assert.match(merged, /### 3\. 作业/, '编号要重排');
  assert.match(merged, /【速览】/, '速览要留在最前面');
});

test('dedupeOverview：只保留第一份速览', () => {
  const { dedupeOverview } = require('../content.cjs');
  const text = ['# 标题', '', '【速览】', '视频主题：A', '要点：a [00:01]', '', '## 小节一', '', '【速览】', '视频主题：B', '要点：b [00:02]', '', '正文一'].join('\n');
  const out = dedupeOverview(text);
  assert.equal((out.match(/【速览】/g) || []).length, 1);
  assert.match(out, /正文一/);
  assert.doesNotMatch(out, /视频主题：B/);
});

test('系统指令要求公式用 LaTeX（两个 provider 分支都有）', () => {
  const source = fs.readFileSync(require('node:path').join(__dirname, '..', 'content.cjs'), 'utf8');
  const hits = (source.match(/涉及数学表达式时必须用 LaTeX/g) || []).length;
  assert.ok(hits >= 2, '两个分支都要有公式规则，实际 ' + hits);
});

test('ensureReadableParagraphs：长段落按句切开，不调模型也不丢内容', async () => {
  const { ensureReadableParagraphs, paragraphLengths, splitLongParagraphs } = require('../content.cjs');
  const long = '这是一句很短的话。'.repeat(30);
  const text = '### 1. 小节\n\n' + long;
  const before = paragraphLengths(text);
  assert.ok(Math.max(...before) > 200, '构造的样本必须超长');
  const result = await ensureReadableParagraphs({ text, citations: [] });
  const after = paragraphLengths(result.text);
  assert.ok(Math.max(...after) <= 130, '拆完最长段应在一百多字，实际 ' + Math.max(...after));
  assert.ok(result.text.replace(/\s+/g, '').includes(long.slice(0, 20)), '内容不能丢');
  assert.match(result.text, /^### 1\. 小节/, '标题要保留');
  const short = { text: '### 1. 小节\n\n- 一句话\n- 两句话', citations: [] };
  const untouched = await ensureReadableParagraphs(short);
  assert.equal(untouched.text, short.text, '短段落不动');
  assert.match(splitLongParagraphs('- 列表项\n\n正文'), /- 列表项/);
});
