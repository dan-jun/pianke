'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PORT = 7621;

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function defaultTokenFile() {
  const appData = process.env.APPDATA || '';
  if (!appData) return '';
  return path.join(appData, 'Pianke', 'lan-token.json');
}

function readSavedToken(tokenFile = '') {
  const target = tokenFile || defaultTokenFile();
  if (!target) return '';
  try {
    const raw = fs.readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  } catch {
    return '';
  }
}

function parseConnection({ url = '', token = '', port = DEFAULT_PORT, allowLan = false, tokenFile = '' } = {}) {
  const rawUrl = String(url || process.env.PIANKE_URL || '').trim();
  const envToken = String(token || process.env.PIANKE_TOKEN || '').trim();
  let baseUrl = `http://127.0.0.1:${Number(port) || DEFAULT_PORT}`;
  let resolvedToken = envToken;

  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('片刻服务地址格式无效，请使用 http://127.0.0.1:7621/?t=... 格式。');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('片刻服务地址只支持 http 或 https。');
    }
    const queryToken = (parsed.searchParams.get('t') || '').trim();
    if (!resolvedToken && queryToken) resolvedToken = queryToken;
    baseUrl = parsed.origin;
  }

  if (!allowLan && !isLoopbackUrl(baseUrl)) {
    throw new Error('出于安全限制，CLI / MCP 默认只允许连接本机回环地址（127.0.0.1 / localhost）。如需访问局域网实例请显式传入 --allow-lan。');
  }

  if (!resolvedToken) {
    resolvedToken = readSavedToken(tokenFile);
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token: resolvedToken };
}

function createLocalClient({ url = '', token = '', port = DEFAULT_PORT, allowLan = false, tokenFile = '', fetchImpl = globalThis.fetch } = {}) {
  const conn = parseConnection({ url, token, port, allowLan, tokenFile });
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 运行环境缺少 fetch。');

  async function ping() {
    const res = await fetchImpl(conn.baseUrl + '/ping', { method: 'GET' });
    if (!res.ok) throw new Error(`片刻本机服务返回 HTTP ${res.status}`);
    return res.json();
  }

  async function invoke(channel, ...args) {
    if (!conn.token) {
      throw new Error('未找到片刻访问令牌。请先启动片刻桌面端，或通过 --token / PIANKE_TOKEN / --url "http://127.0.0.1:7621/?t=..." 传入令牌。');
    }
    const res = await fetchImpl(conn.baseUrl + '/desk/' + encodeURIComponent(channel), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pianke-Token': conn.token
      },
      body: JSON.stringify(args)
    });
    if (res.status === 401) {
      throw new Error('访问令牌无效，请在片刻「设置 → 手机与浏览器扩展访问」重新复制本机地址。');
    }
    let reply;
    try {
      reply = await res.json();
    } catch {
      throw new Error(`片刻服务响应异常（HTTP ${res.status}）`);
    }
    if (!res.ok || reply?.error) {
      throw new Error(reply?.error || `调用 ${channel} 失败（HTTP ${res.status}）`);
    }
    return reply.value;
  }

  return {
    baseUrl: conn.baseUrl,
    hasToken: Boolean(conn.token),
    ping,
    invoke
  };
}

module.exports = {
  DEFAULT_PORT,
  isLoopbackUrl,
  readSavedToken,
  parseConnection,
  createLocalClient
};
