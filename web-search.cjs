'use strict';

// 联网检索：按 provider 组装请求并解析结果。
// 不内置任何密钥；没配置时抛出可读错误，由界面提示用户去设置里填。

const PROVIDERS = ['none', 'searxng', 'tavily', 'deepseek'];
const DEEPSEEK_TOOLS = 'https://api.deepseek.com/v1/tools';
const TAVILY_DEFAULT_ENDPOINT = 'https://api.tavily.com/search';

function normalizeProvider(value) {
  return PROVIDERS.includes(value) ? value : 'none';
}

function buildRequest(provider, { query, endpoint, key, limit = 5 } = {}) {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) throw new Error('检索内容为空。');
  const count = Math.max(1, Math.min(10, Number(limit) || 5));

  if (provider === 'searxng') {
    const base = typeof endpoint === 'string' ? endpoint.trim().replace(/\/+$/, '') : '';
    if (!base) throw new Error('联网检索需要先填写 SearXNG 地址。');
    const url = `${base}/search?q=${encodeURIComponent(text)}&format=json&language=zh-CN&safesearch=0`;
    return { url, init: { method: 'GET', headers: { accept: 'application/json' } } };
  }

  if (provider === 'deepseek') {
    const token = typeof key === 'string' ? key.trim() : '';
    if (!token) throw new Error('联网检索要用 DeepSeek 密钥：请先在「模型服务」里配置 DeepSeek。');
    return {
      url: DEEPSEEK_TOOLS + '/search',
      init: {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: text, count })
      }
    };
  }

  if (provider === 'tavily') {
    const token = typeof key === 'string' ? key.trim() : '';
    if (!token) throw new Error('联网检索需要先填写 Tavily 密钥。');
    const base = typeof endpoint === 'string' && endpoint.trim()
      ? endpoint.trim().replace(/\/+$/, '')
      : TAVILY_DEFAULT_ENDPOINT;
    return {
      url: base.endsWith('/search') ? base : `${base}/search`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: text, max_results: count, search_depth: 'basic', include_answer: false })
      }
    };
  }

  throw new Error('还没选择联网检索服务，请到设置里配置。');
}

function parseResults(provider, payload) {
  const items = [];
  if (provider === 'searxng') {
    for (const entry of Array.isArray(payload?.results) ? payload.results : []) {
      if (!entry || typeof entry.url !== 'string' || !entry.url) continue;
      items.push({
        title: String(entry.title || entry.url).slice(0, 200),
        url: entry.url,
        snippet: String(entry.content || '').trim().slice(0, 400)
      });
    }
  } else if (provider === 'deepseek') {
    for (const entry of Array.isArray(payload?.results) ? payload.results : []) {
      if (!entry || typeof entry.url !== 'string' || !entry.url) continue;
      items.push({
        title: String(entry.title || entry.url).slice(0, 200),
        url: entry.url,
        snippet: String(entry.snippet || entry.summary || entry.content || '').trim().slice(0, 400)
      });
    }
  } else if (provider === 'tavily') {
    for (const entry of Array.isArray(payload?.results) ? payload.results : []) {
      if (!entry || typeof entry.url !== 'string' || !entry.url) continue;
      items.push({
        title: String(entry.title || entry.url).slice(0, 200),
        url: entry.url,
        snippet: String(entry.content || '').trim().slice(0, 400)
      });
    }
  }
  return items;
}

async function searchWeb({ provider, query, endpoint, key, limit } = {}, { request = fetch, timeoutMs = 15000 } = {}) {
  const mode = normalizeProvider(provider);
  const { url, init } = buildRequest(mode, { query, endpoint, key, limit });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await request(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error('检索服务返回 ' + response.status + '。');
    const payload = await response.json();
    const results = parseResults(mode, payload);
    if (!results.length) throw new Error('检索没有返回结果。');
    return results;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('检索超时。');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// 网页抓取：DeepSeek 的 Fetch 直接回 Markdown，比本机正则提取稳（反爬页面也能拿到正文）。
async function fetchWithDeepSeek(url, { key, request = fetch, timeoutMs = 60000 } = {}) {
  const token = typeof key === 'string' ? key.trim() : '';
  if (!token) throw new Error('网页抓取要用 DeepSeek 密钥。');
  const target = typeof url === 'string' ? url.trim() : '';
  if (!/^https?:\/\//i.test(target)) throw new Error('网页地址无效。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await request(DEEPSEEK_TOOLS + '/fetch', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ url: target }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error('网页抓取服务返回 ' + response.status + '。');
    const payload = await response.json();
    const content = typeof payload?.content === 'string' ? payload.content.trim() : '';
    if (!content) throw new Error('网页抓取没有返回正文。');
    return { title: typeof payload.title === 'string' ? payload.title : '', content };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('网页抓取超时。');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// 把检索结果拼成给模型的资料块，编号与界面上的来源列表一一对应。
function contextBlock(results) {
  return results.map((item, index) =>
    `[${index + 1}] ${item.title}\n${item.url}\n${item.snippet || '（无摘要）'}`).join('\n\n');
}

module.exports = { PROVIDERS, TAVILY_DEFAULT_ENDPOINT, normalizeProvider, buildRequest, parseResults, searchWeb, contextBlock, fetchWithDeepSeek };
