'use strict';

function normalizeCookiePath(rawPath, requestPath) {
  if (rawPath && rawPath.startsWith('/')) return rawPath;
  const idx = requestPath ? requestPath.lastIndexOf('/') : -1;
  if (idx <= 0) return '/';
  return requestPath.slice(0, idx) || '/';
}

function domainMatches(requestHost, cookieDomain, hostOnly) {
  const host = String(requestHost || '').toLowerCase();
  const domain = String(cookieDomain || '').toLowerCase().replace(/^\.+/, '');
  if (!host || !domain) return false;
  if (hostOnly) return host === domain;
  return host === domain || host.endsWith('.' + domain);
}

function pathMatches(requestPath, cookiePath) {
  const reqP = requestPath || '/';
  const ckP = cookiePath || '/';
  if (reqP === ckP) return true;
  if (!reqP.startsWith(ckP)) return false;
  if (ckP.endsWith('/')) return true;
  return reqP[ckP.length] === '/';
}

function splitSetCookieFallback(header) {
  if (!header) return [];
  // Split on commas that start a new cookie (not inside Expires=Wed, 01 Jan ...)
  return String(header).split(/,(?=[^;=,\s]+=)/g).map(s => s.trim()).filter(Boolean);
}

class MemoryCookieJar {
  constructor() {
    this._cookies = [];
  }

  setCookie({ name, value, domain, path = '/', hostOnly = false, expiresAt = Infinity }) {
    const cleanName = String(name || '').trim();
    const cleanDomain = String(domain || '').toLowerCase().replace(/^\.+/, '');
    const cleanPath = path && path.startsWith('/') ? path : '/';
    if (!cleanName || !cleanDomain) return;
    this._cookies = this._cookies.filter(c => !(c.name === cleanName && c.domain === cleanDomain && c.path === cleanPath));
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) return;
    this._cookies.push({
      name: cleanName,
      value: String(value ?? ''),
      domain: cleanDomain,
      path: cleanPath,
      hostOnly: Boolean(hostOnly),
      expiresAt: expiresAt === Infinity ? Infinity : Number(expiresAt)
    });
  }

  seed(urlStr, cookiesObj, { hostOnlyNames = [] } = {}) {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    const parts = host.split('.');
    const parentDomain = parts.length >= 2 ? parts.slice(-2).join('.') : host;
    const hostOnlySet = new Set(hostOnlyNames);
    for (const [name, value] of Object.entries(cookiesObj || {})) {
      if (!name || value === undefined || value === null || value === '') continue;
      const isHostOnly = hostOnlySet.has(name) || parts.length < 2;
      this.setCookie({
        name,
        value: String(value),
        domain: isHostOnly ? host : parentDomain,
        path: '/',
        hostOnly: isHostOnly
      });
    }
  }

  setFromHeaderLine(line, requestUrl) {
    const u = new URL(requestUrl);
    const reqHost = u.hostname.toLowerCase();
    const segments = String(line || '').split(';');
    const first = segments.shift();
    if (!first) return;
    const eq = first.indexOf('=');
    if (eq <= 0) return;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) return;

    let domain = reqHost;
    let hostOnly = true;
    let cookiePath = '';
    let expiresAt = Infinity;

    for (const attr of segments) {
      const idx = attr.indexOf('=');
      const k = (idx === -1 ? attr : attr.slice(0, idx)).trim().toLowerCase();
      const v = idx === -1 ? '' : attr.slice(idx + 1).trim();
      if (k === 'domain' && v) {
        const candidate = v.toLowerCase().replace(/^\.+/, '');
        if (domainMatches(reqHost, candidate, false)) {
          domain = candidate;
          hostOnly = false;
        } else {
          return; // Ignore cross-domain Set-Cookie per RFC 6265
        }
      } else if (k === 'path' && v) {
        cookiePath = v;
      } else if (k === 'max-age') {
        const secs = Number(v);
        if (Number.isFinite(secs)) {
          expiresAt = secs <= 0 ? 0 : Date.now() + secs * 1000;
        }
      } else if (k === 'expires' && expiresAt === Infinity) {
        const ts = Date.parse(v);
        if (Number.isFinite(ts)) expiresAt = ts;
      }
    }

    this.setCookie({
      name,
      value,
      domain,
      path: normalizeCookiePath(cookiePath, u.pathname),
      hostOnly,
      expiresAt
    });
  }

  setFromHeaders(response, requestUrl) {
    if (!response || !response.headers) return;
    let lines = [];
    if (typeof response.headers.getSetCookie === 'function') {
      lines = response.headers.getSetCookie();
    } else if (typeof response.headers.get === 'function') {
      lines = splitSetCookieFallback(response.headers.get('set-cookie'));
    }
    for (const line of lines) this.setFromHeaderLine(line, requestUrl);
  }

  getCookies(requestUrl) {
    const u = new URL(requestUrl);
    const now = Date.now();
    this._cookies = this._cookies.filter(c => c.expiresAt === Infinity || c.expiresAt > now);
    const matches = this._cookies.filter(c => domainMatches(u.hostname, c.domain, c.hostOnly) && pathMatches(u.pathname, c.path));
    // Longer path first
    matches.sort((a, b) => b.path.length - a.path.length);
    return matches;
  }

  getCookieHeader(requestUrl) {
    return this.getCookies(requestUrl).map(c => `${c.name}=${c.value}`).join('; ');
  }

  getCookiesMap(requestUrl, filterNames = null) {
    const allow = filterNames ? new Set(filterNames) : null;
    const out = {};
    for (const c of this.getCookies(requestUrl)) {
      if (allow && !allow.has(c.name)) continue;
      if (!(c.name in out)) out[c.name] = c.value;
    }
    return out;
  }
}

async function fetchWithJar(jar, urlStr, options = {}, { fetchImpl = globalThis.fetch, maxRedirects = 8, isAllowedRedirect = null } = {}) {
  let currentUrl = String(urlStr);
  let method = (options.method || 'GET').toUpperCase();
  let body = options.body;
  const baseHeaders = { ...(options.headers || {}) };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const headers = { ...baseHeaders };
    if (jar) {
      const jarCookie = jar.getCookieHeader(currentUrl);
      if (jarCookie) {
        const existingKey = Object.keys(headers).find(k => k.toLowerCase() === 'cookie');
        headers[existingKey || 'Cookie'] = existingKey ? `${headers[existingKey]}; ${jarCookie}` : jarCookie;
      }
    }
    const response = await fetchImpl(currentUrl, {
      ...options,
      method,
      body,
      headers,
      redirect: 'manual'
    });
    if (jar) jar.setFromHeaders(response, currentUrl);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) return response;
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      if (hop === maxRedirects) throw new Error('重定向次数过多。');
      const nextUrl = new URL(location, currentUrl);
      if (!['http:', 'https:'].includes(nextUrl.protocol) || nextUrl.username || nextUrl.password) {
        throw new Error('跳转地址无效。');
      }
      if (typeof isAllowedRedirect === 'function' && !isAllowedRedirect(nextUrl, new URL(currentUrl))) {
        throw new Error('跳转来源不受信任。');
      }
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        if (method !== 'GET' && method !== 'HEAD') {
          method = 'GET';
          body = undefined;
          for (const k of Object.keys(baseHeaders)) {
            if (k.toLowerCase() === 'content-type' || k.toLowerCase() === 'content-length') delete baseHeaders[k];
          }
        }
      }
      currentUrl = nextUrl.href;
      continue;
    }
    return response;
  }
  throw new Error('重定向次数过多。');
}

function stripJsonp(raw) {
  const text = String(raw || '').trim();
  const m = /^\s*[\w.$]+\s*\(([\s\S]*)\)\s*;?\s*$/.exec(text);
  return m ? m[1] : text;
}

function parseCookieString(raw, allowedNames = null) {
  const trimmed = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return {};
  const allowMap = allowedNames
    ? new Map(allowedNames.map(n => [n.toLowerCase(), n]))
    : null;
  const out = {};
  for (const part of trimmed.split(';')) {
    const cut = part.indexOf('=');
    if (cut <= 0) continue;
    const rawKey = part.slice(0, cut).trim();
    const val = part.slice(cut + 1).trim();
    if (!rawKey) continue;
    if (allowMap) {
      const canonical = allowMap.get(rawKey.toLowerCase());
      if (canonical && val) out[canonical] = val;
    } else if (val) {
      out[rawKey] = val;
    }
  }
  return out;
}

module.exports = {
  MemoryCookieJar,
  fetchWithJar,
  stripJsonp,
  parseCookieString
};
