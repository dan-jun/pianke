'use strict';

const crypto = require('node:crypto');

const NOTION_VERSION = '2022-06-28';
const MAX_RICH_TEXT = 1900;
const MAX_URI_LENGTH = 24000;

function splitRichText(text) {
  const value = String(text || '');
  if (!value) return [{ type: 'text', text: { content: '' } }];
  const chunks = [];
  for (let i = 0; i < value.length; i += MAX_RICH_TEXT) {
    chunks.push({ type: 'text', text: { content: value.slice(i, i + MAX_RICH_TEXT) } });
  }
  return chunks;
}

function markdownToNotionBlocks(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let inCode = false;
  let codeLang = 'plain text';
  let codeLines = [];

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (!inCode) {
        inCode = true;
        codeLang = line.trim().slice(3).trim() || 'plain text';
        codeLines = [];
      } else {
        inCode = false;
        blocks.push({
          object: 'block',
          type: 'code',
          code: {
            language: codeLang.slice(0, 40),
            rich_text: splitRichText(codeLines.join('\n'))
          }
        });
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('### ')) {
      blocks.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: splitRichText(trimmed.slice(4)) } });
    } else if (trimmed.startsWith('## ')) {
      blocks.push({ object: 'block', type: 'heading_2', heading_2: { rich_text: splitRichText(trimmed.slice(3)) } });
    } else if (trimmed.startsWith('# ')) {
      blocks.push({ object: 'block', type: 'heading_1', heading_1: { rich_text: splitRichText(trimmed.slice(2)) } });
    } else if (trimmed.startsWith('> ')) {
      blocks.push({ object: 'block', type: 'quote', quote: { rich_text: splitRichText(trimmed.slice(2)) } });
    } else if (/^[-*]\s+/.test(trimmed)) {
      blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: splitRichText(trimmed.replace(/^[-*]\s+/, '')) } });
    } else if (/^\d+\.\s+/.test(trimmed)) {
      blocks.push({ object: 'block', type: 'numbered_list_item', numbered_list_item: { rich_text: splitRichText(trimmed.replace(/^\d+\.\s+/, '')) } });
    } else {
      blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: splitRichText(trimmed) } });
    }
  }
  if (inCode && codeLines.length) {
    blocks.push({
      object: 'block',
      type: 'code',
      code: { language: codeLang.slice(0, 40), rich_text: splitRichText(codeLines.join('\n')) }
    });
  }
  return blocks;
}

async function deliverToNotion({ token, parentPageId, title, markdown }, { fetchImpl = globalThis.fetch } = {}) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const cleanParent = typeof parentPageId === 'string' ? parentPageId.trim() : '';
  if (!cleanToken) throw new Error('请先配置 Notion Integration Token。');
  if (!cleanParent) throw new Error('请先配置 Notion 目标页面 ID。');
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络请求。');

  const allBlocks = markdownToNotionBlocks(markdown);
  if (!allBlocks.length) throw new Error('没有可投递的笔记内容。');

  const headers = {
    Authorization: `Bearer ${cleanToken}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json'
  };

  const firstBatch = allBlocks.slice(0, 100);
  const createResp = await fetchImpl('https://api.notion.com/v1/pages', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      parent: { page_id: cleanParent },
      properties: {
        title: { title: [{ type: 'text', text: { content: String(title || '片刻笔记').slice(0, 200) } }] }
      },
      children: firstBatch
    })
  });
  if (!createResp.ok) {
    const text = await createResp.text().catch(() => '');
    throw new Error(`投递 Notion 失败（HTTP ${createResp.status}）${text ? '：' + text.slice(0, 140) : ''}`);
  }
  const page = await createResp.json();
  const pageId = page?.id || '';

  for (let offset = 100; offset < allBlocks.length; offset += 100) {
    const batch = allBlocks.slice(offset, offset + 100);
    const appendResp = await fetchImpl(`https://api.notion.com/v1/blocks/${encodeURIComponent(pageId)}/children`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ children: batch })
    });
    if (!appendResp.ok) {
      const text = await appendResp.text().catch(() => '');
      throw new Error(`追加 Notion 区块失败（HTTP ${appendResp.status}）${text ? '：' + text.slice(0, 140) : ''}`);
    }
  }

  return { ok: true, id: pageId, url: page?.url || '', blocks: allBlocks.length };
}

function buildObsidianUri({ vault = '', title, markdown } = {}) {
  const safeName = String(title || '片刻笔记').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').trim().slice(0, 120) || '片刻笔记';
  let content = String(markdown || '');
  if (!content.trim()) throw new Error('没有可投递的笔记内容。');

  const params = new URLSearchParams();
  if (typeof vault === 'string' && vault.trim()) params.set('vault', vault.trim());
  params.set('name', safeName);
  params.set('content', content);
  let uri = 'obsidian://new?' + params.toString();
  let truncated = false;
  if (uri.length > MAX_URI_LENGTH) {
    truncated = true;
    while (uri.length > MAX_URI_LENGTH && content.length > 100) {
      content = content.slice(0, Math.floor(content.length * 0.8));
      params.set('content', content + '\n\n...(内容过长已截断)');
      uri = 'obsidian://new?' + params.toString();
    }
  }
  return { uri, truncated, name: safeName };
}

async function deliverToWebhook({ url, secret = '', payload }, { fetchImpl = globalThis.fetch } = {}) {
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Webhook 地址格式无效。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Webhook 只支持 http 或 https 地址。');
  }
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络请求。');

  const body = JSON.stringify(payload || {});
  const headers = { 'Content-Type': 'application/json' };
  if (typeof secret === 'string' && secret.trim()) {
    const sig = crypto.createHmac('sha256', secret.trim()).update(body).digest('hex');
    headers['X-Pianke-Signature'] = `sha256=${sig}`;
  }
  const response = await fetchImpl(parsed.href, { method: 'POST', headers, body });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Webhook 投递失败（HTTP ${response.status}）${text ? '：' + text.slice(0, 140) : ''}`);
  }
  return { ok: true, status: response.status };
}

module.exports = {
  NOTION_VERSION,
  markdownToNotionBlocks,
  deliverToNotion,
  buildObsidianUri,
  deliverToWebhook
};
