'use strict';

// Minimal readable-text extraction for 网页总结: no dependencies, no DOM.
// Scripts, styles, comments and navigation noise are dropped first, then block
// tags become line breaks so paragraphs survive.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", hellip: '…', mdash: '—', ndash: '–', middot: '·', laquo: '«', raquo: '»' };

function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, name) => {
    const key = name.toLowerCase();
    if (Object.hasOwn(ENTITIES, key)) return ENTITIES[key];
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(Math.min(0x10ffff, code)) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(Math.min(0x10ffff, code)) : match;
    }
    return match;
  });
}

function stripNoise(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, ' ');
}

function extractReadableText(html) {
  const source = stripNoise(html);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(source);
  const title = decodeEntities((titleMatch?.[1] || h1Match?.[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const body = source
    .replace(/<\/?h[1-6][^>]*>/gi, '\n')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/section|\/article|\/blockquote)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n· ')
    .replace(/<[^>]+>/g, ' ');
  const paragraphs = decodeEntities(body)
    .split(/\n+/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => {
      const body = line.replace(/^[·•\-]\s*/, '');
      return line.startsWith('·') ? body.length >= 2 : body.length >= 5;
    })
    .slice(0, 400);
  return { title: title || '网页内容', paragraphs, text: paragraphs.join('\n\n') };
}

const MAX_WEBTEXT_BYTES = 4_000_000;
const WEBTEXT_TIMEOUT_MS = 20000;
const MAX_WEBTEXT_REDIRECTS = 5;

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0' || host.endsWith('.local')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isPrivateHost(mapped);
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateHost(ipv4);
      }
    }
    return true;
  }
  if (/^0\./.test(host) || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

function assertPublicUrl(value) {
  let parsed;
  try { parsed = new URL(String(value).trim()); } catch { throw new Error('网址格式不对。'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('只支持 http/https 网址。');
  if (parsed.username || parsed.password) throw new Error('网址不能包含用户名或密码。');
  if (isPrivateHost(parsed.hostname)) throw new Error('出于安全考虑，不能抓取本机或内网地址。');
  return parsed;
}

async function readLimitedText(response, maxBytes = MAX_WEBTEXT_BYTES) {
  const headerLen = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw new Error('网页太大，超过 4MB。');
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error('网页太大，超过 4MB。');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
  if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error('网页太大，超过 4MB。');
    return buf.toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('网页太大，超过 4MB。');
  return text;
}

async function fetchWebText(value, { fetchImpl = globalThis.fetch, timeoutMs = WEBTEXT_TIMEOUT_MS, maxBytes = MAX_WEBTEXT_BYTES } = {}) {
  let current = assertPublicUrl(value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop <= MAX_WEBTEXT_REDIRECTS; hop += 1) {
      const response = await fetchImpl(current.toString(), {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; Pianke/0.1)', accept: 'text/html,application/xhtml+xml' }
      });
      const status = Number(response?.status || 0);
      const location = response?.headers?.get?.('location');
      if (status >= 300 && status < 400 && location) {
        try { await response?.body?.cancel?.(); } catch { /* ignore */ }
        if (hop === MAX_WEBTEXT_REDIRECTS) throw new Error('网页重定向次数过多。');
        let nextHref;
        try { nextHref = new URL(location, current).toString(); } catch { throw new Error('网页重定向地址无效。'); }
        current = assertPublicUrl(nextHref);
        continue;
      }
      if (!response?.ok) {
        try { await response?.body?.cancel?.(); } catch { /* ignore */ }
        throw new Error('网页返回 ' + (response?.status || '网络错误') + '。');
      }
      if (response.url) {
        try {
          assertPublicUrl(response.url);
        } catch (err) {
          try { await response?.body?.cancel?.(); } catch { /* ignore */ }
          throw err;
        }
      }
      const type = response.headers?.get?.('content-type') || '';
      if (!/text\/(html|plain)|application\/xhtml/i.test(type)) {
        try { await response?.body?.cancel?.(); } catch { /* ignore */ }
        throw new Error('这个地址不是网页正文。');
      }
      const html = await readLimitedText(response, maxBytes);
      return { url: response.url || current.toString(), html };
    }
    throw new Error('网页重定向次数过多。');
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('抓取网页超时。');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { extractReadableText, decodeEntities, isPrivateHost, assertPublicUrl, fetchWebText };
