'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const {
  markdownToNotionBlocks,
  deliverToNotion,
  buildObsidianUri,
  deliverToWebhook
} = require('../exporters/deliver.cjs');

test('markdownToNotionBlocks parses headings, lists, quotes, code blocks, and splits long paragraphs', () => {
  const longText = 'A'.repeat(2100);
  const md = [
    '# 主标题',
    '## 小节',
    '### 三级',
    '- 要点一',
    '1. 步骤一',
    '> 引用内容',
    '```python',
    'print("hi")',
    '```',
    longText
  ].join('\n');

  const blocks = markdownToNotionBlocks(md);
  assert.equal(blocks[0].type, 'heading_1');
  assert.equal(blocks[1].type, 'heading_2');
  assert.equal(blocks[2].type, 'heading_3');
  assert.equal(blocks[3].type, 'bulleted_list_item');
  assert.equal(blocks[4].type, 'numbered_list_item');
  assert.equal(blocks[5].type, 'quote');
  assert.equal(blocks[6].type, 'code');
  assert.equal(blocks[6].code.language, 'python');
  assert.equal(blocks[7].type, 'paragraph');
  assert.equal(blocks[7].paragraph.rich_text.length, 2);
});

test('deliverToNotion creates page and appends overflow blocks in batches of 100', async () => {
  const calls = [];
  const lines = Array.from({ length: 125 }, (_, i) => `- 行 ${i + 1}`).join('\n');
  const result = await deliverToNotion(
    { token: 'secret_abc', parentPageId: 'page_123', title: '测试课程', markdown: lines },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, body: JSON.parse(init.body) });
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'new_page_1', url: 'https://notion.so/new_page_1' }), { status: 200 });
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.blocks, 125);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.children.length, 100);
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].body.children.length, 25);
});

test('buildObsidianUri encodes vault/name/content and truncates overly long notes safely', () => {
  const short = buildObsidianUri({ vault: 'MyVault', title: 'CS50: Lesson 1', markdown: '# 笔记\n正文' });
  assert.match(short.uri, /^obsidian:\/\/new\?/);
  assert.match(short.uri, /vault=MyVault/);
  assert.equal(short.truncated, false);

  const huge = buildObsidianUri({ vault: '', title: 'Big', markdown: '字'.repeat(15000) });
  assert.equal(huge.truncated, true);
  assert.ok(huge.uri.length <= 24000);
});

test('deliverToWebhook validates URL, signs payload with HMAC-SHA256, and handles errors', async () => {
  await assert.rejects(deliverToWebhook({ url: 'ftp://bad.example.com', payload: {} }), /http 或 https/);

  const seen = [];
  const payload = { title: 'Test', markdown: '# Hi' };
  const secret = 'my-secret';
  const res = await deliverToWebhook(
    { url: 'https://hook.example.com/ingest', secret, payload },
    {
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers, body: init.body });
        return new Response('ok', { status: 202 });
      }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 202);
  const expectedSig = 'sha256=' + crypto.createHmac('sha256', secret).update(seen[0].body).digest('hex');
  assert.equal(seen[0].headers['X-Pianke-Signature'], expectedSig);
});
