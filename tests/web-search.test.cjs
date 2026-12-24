'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeProvider, buildRequest, parseResults, searchWeb, contextBlock, fetchWithDeepSeek } = require('../web-search.cjs');

test('unknown providers fall back to none', () => {
  assert.equal(normalizeProvider('searxng'), 'searxng');
  assert.equal(normalizeProvider('tavily'), 'tavily');
  assert.equal(normalizeProvider('bing'), 'none');
  assert.equal(normalizeProvider(undefined), 'none');
});

test('searxng builds a json search url and needs an endpoint', () => {
  assert.throws(() => buildRequest('searxng', { query: '盆栽' }), /SearXNG/);
  const { url, init } = buildRequest('searxng', { query: '盆栽 浇水', endpoint: 'https://searx.example.com/' });
  assert.equal(url, 'https://searx.example.com/search?q=%E7%9B%86%E6%A0%BD%20%E6%B5%87%E6%B0%B4&format=json&language=zh-CN&safesearch=0');
  assert.equal(init.method, 'GET');
});

test('tavily needs a key and posts the query', () => {
  assert.throws(() => buildRequest('tavily', { query: 'x' }), /Tavily/);
  const { url, init } = buildRequest('tavily', { query: '盆栽', key: 'k-1', limit: 3 });
  assert.equal(url, 'https://api.tavily.com/search');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer k-1');
  assert.equal(JSON.parse(init.body).max_results, 3);
});

test('an unconfigured provider is refused with a readable message', async () => {
  assert.throws(() => buildRequest('none', { query: 'x' }), /设置里配置/);
  await assert.rejects(searchWeb({ provider: 'none', query: 'x' }), /设置里配置/);
});

test('both providers parse into the same result shape', () => {
  const searx = parseResults('searxng', { results: [
    { title: 'A', url: 'https://a.test', content: '摘要 A' },
    { title: 'B', url: '', content: '没有链接会被丢掉' }
  ] });
  assert.deepEqual(searx, [{ title: 'A', url: 'https://a.test', snippet: '摘要 A' }]);

  const tavily = parseResults('tavily', { results: [{ title: 'C', url: 'https://c.test', content: '摘要 C' }] });
  assert.deepEqual(tavily, [{ title: 'C', url: 'https://c.test', snippet: '摘要 C' }]);
});

test('searchWeb returns results through an injected fetch', async () => {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ results: [{ title: 'T', url: 'https://t.test', content: 'S' }] }) };
  };
  const results = await searchWeb({ provider: 'searxng', query: 'q', endpoint: 'https://s.test' }, { request });
  assert.equal(results.length, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /s\.test\/search/);
});

test('searchWeb surfaces service errors and empty results', async () => {
  await assert.rejects(
    searchWeb({ provider: 'searxng', query: 'q', endpoint: 'https://s.test' },
      { request: async () => ({ ok: false, status: 503 }) }),
    /503/
  );
  await assert.rejects(
    searchWeb({ provider: 'searxng', query: 'q', endpoint: 'https://s.test' },
      { request: async () => ({ ok: true, json: async () => ({ results: [] }) }) }),
    /没有返回结果/
  );
});

test('contextBlock numbers sources to match the ui list', () => {
  const block = contextBlock([
    { title: '甲', url: 'https://a.test', snippet: '摘甲' },
    { title: '乙', url: 'https://b.test', snippet: '' }
  ]);
  assert.match(block, /^\[1\] 甲/);
  assert.match(block, /\[2\] 乙[\s\S]*（无摘要）/);
});

test('deepseek reuses the model key and posts to the tools search endpoint', () => {
  assert.equal(normalizeProvider('deepseek'), 'deepseek');
  assert.throws(() => buildRequest('deepseek', { query: 'x' }), /DeepSeek/);
  const { url, init } = buildRequest('deepseek', { query: '盆栽', key: 'sk-1', limit: 3 });
  assert.equal(url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer sk-1');
  assert.equal(JSON.parse(init.body).count, 3);
});

test('deepseek endpoint accepts a bare host, /v1 or the full search url', () => {
  const urlFor = endpoint => buildRequest('deepseek', { query: 'x', key: 'k', endpoint }).url;
  assert.equal(urlFor('https://api.deepseek.com'), 'https://api.deepseek.com/v1/tools/search');
  assert.equal(urlFor('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/tools/search');
  assert.equal(urlFor('https://api.deepseek.com/v1/tools'), 'https://api.deepseek.com/v1/tools/search');
  assert.equal(urlFor('https://api.deepseek.com/v1/tools/search'), 'https://api.deepseek.com/v1/tools/search');
});

test('deepseek results fall back from snippet to summary', () => {
  const out = parseResults('deepseek', { results: [
    { title: 'A', url: 'https://a.test', snippet: '摘 A' },
    { title: 'B', url: 'https://b.test', summary: '摘 B' },
    { title: 'C', url: '', snippet: '没有链接会被丢掉' }
  ] });
  assert.deepEqual(out, [
    { title: 'A', url: 'https://a.test', snippet: '摘 A' },
    { title: 'B', url: 'https://b.test', snippet: '摘 B' }
  ]);
});

test('fetchWithDeepSeek posts the url and returns markdown', async () => {
  const calls = [];
  const result = await fetchWithDeepSeek('https://a.test/p', { key: 'k', request: async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ title: 'T', content: '# 正文' }) };
  } });
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/fetch');
  assert.equal(JSON.parse(calls[0].init.body).url, 'https://a.test/p');
  assert.deepEqual(result, { title: 'T', content: '# 正文' });
  await assert.rejects(fetchWithDeepSeek('https://a.test/p', { key: 'k', request: async () => ({ ok: true, json: async () => ({}) }) }), /没有返回正文/);
  await assert.rejects(fetchWithDeepSeek('https://a.test/p', {}), /DeepSeek 密钥/);
});
