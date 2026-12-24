'use strict';

// 模型服务的地址与称呼。
// - deepseek / compat 走 Chat Completions；
// - openai 走 Responses（官方专有，国内兼容服务普遍没有）。
// compat = 用户自己填地址的「兼容接口」：硅基流动、智谱、阿里百炼、火山方舟、中转站都归这一类。

const DEFAULT_BASE = {
  deepseek: 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  compat: ''
};

const PROVIDERS = ['deepseek', 'openai', 'compat'];

function isProvider(value) {
  return PROVIDERS.includes(value);
}

function serviceLabel(provider) {
  if (provider === 'openai') return 'OpenAI';
  if (provider === 'compat') return '兼容接口';
  return 'DeepSeek';
}

// 去掉尾部斜杠；空值原样返回，交给调用方决定是否用默认地址。
function trimBase(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

function baseFor(provider, baseUrl) {
  return trimBase(baseUrl) || DEFAULT_BASE[provider] || '';
}

function chatCompletionsUrl(provider, baseUrl) {
  const base = baseFor(provider, baseUrl);
  if (!base) throw new Error('兼容接口还没填地址，请到设置里补上。');
  return /\/chat\/completions$/i.test(base) ? base : base + '/chat/completions';
}

function responsesUrl(provider, baseUrl) {
  const base = baseFor(provider, baseUrl);
  if (!base) throw new Error('OpenAI 接口地址缺失。');
  return /\/responses$/i.test(base) ? base : base + '/responses';
}

function isLocalBaseUrl(baseUrl) {
  const clean = trimBase(baseUrl);
  if (!clean) return false;
  try {
    const { protocol, hostname } = new URL(clean);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    const host = hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

function modelsUrl(provider, baseUrl) {
  const base = baseFor(provider, baseUrl).replace(/\/chat\/completions$/i, '');
  if (!base) throw new Error('兼容接口还没填地址，请到设置里补上。');
  return /\/models$/i.test(base) ? base : base + '/models';
}

function authHeaders(key) {
  const trimmed = typeof key === 'string' ? key.trim() : '';
  return trimmed
    ? { Authorization: `Bearer ${trimmed}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
}

module.exports = {
  PROVIDERS,
  isProvider,
  serviceLabel,
  trimBase,
  baseFor,
  chatCompletionsUrl,
  responsesUrl,
  isLocalBaseUrl,
  modelsUrl,
  authHeaders
};
