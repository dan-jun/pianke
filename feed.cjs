'use strict';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 50;

const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, code) => {
    if (code[0] === '#') {
      const hex = code[1] === 'x' || code[1] === 'X';
      const value = parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : match;
    }
    return named[code.toLowerCase()] ?? match;
  });
}

const stripTags = text => decodeEntities(String(text ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function textOf(block, tag) {
  const cdata = new RegExp(`<${tag}\\b[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`, 'i').exec(block);
  if (cdata) return cdata[1].replace(/\s+/g, ' ').trim();
  const plain = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return plain ? stripTags(plain[1]) : '';
}

// Atom puts the address in href; RSS puts it in the element text.
function linkOf(block) {
  const attribute = /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i.exec(block);
  if (attribute) return decodeEntities(attribute[1]).trim();
  return textOf(block, 'link');
}

const blocksOf = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))].map(match => match[1]);

function parseFeed(xml, { limit = MAX_ITEMS } = {}) {
  if (typeof xml !== 'string' || !xml.trim()) throw new Error('订阅内容为空。');
  const atom = /<feed\b/i.test(xml) && /<entry\b/i.test(xml);
  const blocks = blocksOf(xml, atom ? 'entry' : 'item');
  if (!blocks.length) throw new Error('这个地址里没有找到可用的订阅条目。');
  // The channel title lives before the first item; searching the whole document
  // would pick up an item title that happens to be wrapped in CDATA.
  const header = atom
    ? (/<feed\b[^>]*>([\s\S]*?)<entry\b/i.exec(xml)?.[1] ?? '')
    : (/<channel\b[^>]*>([\s\S]*?)<item\b/i.exec(xml)?.[1] ?? '');
  const title = textOf(header || xml, 'title');
  const items = blocks.slice(0, limit).map(block => {
    const itemTitle = textOf(block, 'title');
    const link = linkOf(block);
    const id = textOf(block, 'guid') || textOf(block, 'id') || link || itemTitle;
    const date = textOf(block, 'pubDate') || textOf(block, 'published') || textOf(block, 'updated');
    const time = date ? Date.parse(date) : NaN;
    return {
      id,
      title: itemTitle || '(无标题)',
      link: /^https?:/i.test(link) ? link : '',
      published: Number.isFinite(time) ? new Date(time).toISOString() : ''
    };
  }).filter(item => item.id);
  if (!items.length) throw new Error('这个地址里的条目都没有可识别的编号。');
  return { title, items };
}

async function fetchFeed(url, { timeoutMs = 15000, limit = MAX_ITEMS, request = fetch } = {}) {
  let address;
  try { address = new URL(String(url ?? '').trim()); } catch { throw new Error('请输入有效的订阅地址。'); }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') throw new Error('订阅地址必须是 http 或 https。');
  let response;
  try {
    response = await request(address.href, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? '读取订阅超时，请检查网络。' : '无法读取订阅，请检查网络或地址。');
  }
  if (!response.ok) throw new Error(`订阅地址返回 ${response.status}。`);
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw new Error('订阅内容过大，已停止读取。');
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error('订阅内容过大，已停止读取。');
  return { ...parseFeed(text, { limit }), url: address.href };
}

// Only entries that were not in the previous snapshot count as new.
function diffNew(previous, items) {
  const seen = new Set(Array.isArray(previous) ? previous : []);
  return (Array.isArray(items) ? items : []).filter(item => {
    if (!item?.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

module.exports = { parseFeed, fetchFeed, diffNew, decodeEntities, MAX_ITEMS };
