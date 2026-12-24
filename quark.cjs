'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { sanitizeName, classifyName, matchSubtitle, selectAutoSubtitles, CHUNK_BYTES } = require('./baidu.cjs');
const { MemoryCookieJar, fetchWithJar, parseCookieString } = require('./pan-cookies.cjs');
const { encodeQrSvg } = require('./qr.cjs');

const DEFAULT_QUARK_HOSTS = {
  api: 'https://drive-pc.quark.cn/1/clouddrive',
  pan: 'https://pan.quark.cn',
  uop: 'https://uop.quark.cn'
};

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.56 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 Safari/537.36 Channel/pckk_other_ch';
const SCAN_LOGIN_PAGE = 'https://su.quark.cn/4_eMHBJ';
const COMMON_QUERY = 'pr=ucpro&fr=pc&uc_param_str=';
const TEMP_DIR_NAME = '片刻临时转存（可删除）';
const QR_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;
const CODE_OWN_SHARE = 41017;

const MEMBER_NAMES = {
  SUPER_VIP: '超级会员',
  EXP_SVIP: '超级会员（体验）',
  VIP: '会员',
  EXP_VIP: '会员（体验）',
  Z_VIP: 'Z 会员'
};

function resolveQuarkHosts(input) {
  if (!input) return { ...DEFAULT_QUARK_HOSTS };
  const trim = v => String(v || '').replace(/\/+$/, '');
  if (typeof input === 'string') {
    const one = trim(input);
    return one ? { api: one + '/1/clouddrive', pan: one, uop: one } : { ...DEFAULT_QUARK_HOSTS };
  }
  return {
    api: trim(input.api) || DEFAULT_QUARK_HOSTS.api,
    pan: trim(input.pan) || DEFAULT_QUARK_HOSTS.pan,
    uop: trim(input.uop) || DEFAULT_QUARK_HOSTS.uop
  };
}

function tickQuery() {
  const dt = 100 + Math.floor(Math.random() * 900);
  return `&__dt=${dt}&__t=${Date.now()}`;
}

function cookieStringFromMap(cookies) {
  if (!cookies || typeof cookies !== 'object') return '';
  return Object.keys(cookies)
    .filter(k => cookies[k] !== undefined && cookies[k] !== null && cookies[k] !== '')
    .sort()
    .map(k => `${k}=${cookies[k]}`)
    .join('; ');
}

function humanBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return (v / (1024 ** 3)).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / (1024 ** 2)).toFixed(1) + ' MB';
  return Math.max(0, Math.round(v / 1024)) + ' KB';
}

function isTrustedQuarkUrl(raw, baseUrl) {
  let u;
  let base;
  try {
    base = new URL(baseUrl);
    u = new URL(raw, base);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const sameOrigin = u.protocol === base.protocol && u.host === base.host;
  const quarkHttps = u.protocol === 'https:' && (host === 'quark.cn' || host.endsWith('.quark.cn')) && (!u.port || u.port === '443');
  return sameOrigin || quarkHttps;
}

async function doQuarkJson(method, url, { body = null, cookies = null, userAgent = BROWSER_UA, panBase, fetchImpl = globalThis.fetch, signal } = {}) {
  const headers = {
    'User-Agent': userAgent || BROWSER_UA,
    Referer: panBase + '/',
    Origin: panBase
  };
  const cookieHeader = typeof cookies === 'string' ? cookies : cookieStringFromMap(cookies);
  if (cookieHeader) headers.Cookie = cookieHeader;
  let payload;
  if (body !== null && body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetchImpl(url, { method, headers, body: payload, signal });
  let parsed;
  try {
    parsed = await res.json();
  } catch {
    throw new Error(`夸克返回了无法识别的数据（HTTP ${res.status}）。`);
  }
  return { res, body: parsed };
}

function mapQuarkApiError(respBody, what) {
  if (!respBody || typeof respBody !== 'object') return new Error(`夸克${what}失败：响应格式异常。`);
  if (respBody.code === 0) return null;
  const msg = String(respBody.message || '');
  if (respBody.status === 401 || respBody.code === 31001 || /login|登录/i.test(msg)) {
    const err = new Error('夸克网盘登录已失效，请重新扫码或更新 Cookie。');
    err.code = 'COOKIE_EXPIRED';
    return err;
  }
  return new Error(`夸克${what}失败：${msg || '未知错误'}（${respBody.code ?? respBody.status ?? '未知'}）。`);
}

function isGoneError(error) {
  const msg = String(error?.message || '');
  return /不存在|not exist|not found|已删除/i.test(msg);
}

async function refreshCookies(cookies, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const { api, pan } = resolveQuarkHosts(hosts);
  const merged = { ...(cookies || {}) };
  const res = await fetchImpl(`${api}/member?${COMMON_QUERY}&fetch_subscribe=true&_ch=home&fetch_identity=true`, {
    method: 'GET',
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: `${pan}/`,
      Cookie: cookieStringFromMap(merged)
    },
    signal
  });
  let setLines = [];
  if (typeof res.headers?.getSetCookie === 'function') {
    setLines = res.headers.getSetCookie();
  } else if (typeof res.headers?.get === 'function' && res.headers.get('set-cookie')) {
    setLines = String(res.headers.get('set-cookie')).split(/,(?=[^;=,\s]+=)/g);
  }
  for (const line of setLines) {
    const parts = String(line || '').split(';');
    const first = parts.shift() || '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    const maxAgeZero = parts.some(p => /^max-age\s*=\s*(?:0|-\d+)/i.test(p.trim()));
    if (name && val && !maxAgeZero) merged[name] = val;
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('夸克会员信息无法识别。');
  }
  if (body.code !== 0) {
    const err = mapQuarkApiError(body, '查询会员信息');
    throw err;
  }
  const data = body.data || {};
  return {
    cookies: merged,
    member: {
      memberType: String(data.member_type || 'NORMAL'),
      totalCapacity: Number(data.total_capacity) || 0,
      useCapacity: Number(data.use_capacity) || 0
    }
  };
}

async function checkAccount(cookies, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const { pan } = resolveQuarkHosts(hosts);
  const cookieHeader = cookieStringFromMap(cookies);
  if (!cookieHeader) {
    throw new Error('缺少夸克网盘 Cookie，请先扫码或粘贴 Cookie。');
  }
  const res = await fetchImpl(`${pan}/account/info?fr=pc&platform=pc`, {
    method: 'GET',
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: `${pan}/`,
      Cookie: cookieHeader
    },
    signal
  });
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('夸克账号信息无法识别。');
  }
  if (!body || !body.success || !body.data?.nickname) {
    const err = new Error('夸克网盘登录已失效，请重新扫码或更新 Cookie。');
    err.code = 'COOKIE_EXPIRED';
    throw err;
  }
  const nickname = String(body.data.nickname);
  let nextCookies = { ...cookies };
  let isVIP = false;
  let vipLabel = '';
  let totalCapacity = 0;
  let useCapacity = 0;
  try {
    const refreshed = await refreshCookies(nextCookies, { hosts, fetchImpl, signal });
    nextCookies = refreshed.cookies;
    totalCapacity = refreshed.member.totalCapacity;
    useCapacity = refreshed.member.useCapacity;
    const mt = refreshed.member.memberType;
    if (mt && mt !== 'NORMAL') {
      isVIP = true;
      vipLabel = MEMBER_NAMES[mt] || mt;
    }
  } catch {
    // Member query is best-effort once account/info succeeded.
  }
  return {
    cookies: nextCookies,
    account: {
      uid: nickname,
      nickname,
      isVIP,
      vipLabel,
      totalCapacity,
      useCapacity,
      freeCapacity: totalCapacity > 0 ? Math.max(0, totalCapacity - useCapacity) : 0
    }
  };
}

async function loginWithCookie(rawCookie, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const cookies = parseCookieString(rawCookie);
  if (!Object.keys(cookies).length) {
    throw new Error('请粘贴完整的夸克 Cookie（例如 __pus=...; __puus=...）。');
  }
  return checkAccount(cookies, { hosts, fetchImpl, signal });
}

function createQrClient() {
  const qrs = new Map();
  const purge = () => {
    const now = Date.now();
    for (const [k, v] of qrs.entries()) {
      if (now - v.createdAt > QR_TTL_MS * 2) qrs.delete(k);
    }
  };

  async function startQr({ hosts, fetchImpl = globalThis.fetch, signal } = {}) {
    const { pan, uop } = resolveQuarkHosts(hosts);
    const requestId = crypto.randomUUID();
    const res = await fetchImpl(`${uop}/cas/ajax/getTokenForQrcodeLogin?client_id=532&v=1.2&request_id=${encodeURIComponent(requestId)}`, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
      signal
    });
    let body;
    try { body = await res.json(); } catch { throw new Error('生成夸克二维码失败：接口返回格式异常。'); }
    const token = String(body?.data?.members?.token || '');
    if (body?.status !== 2000000 || !token) {
      throw new Error(`生成夸克二维码失败：${body?.message || '未知错误'}（${body?.status ?? '未知'}）。`);
    }
    const q = new URLSearchParams({
      token,
      client_id: '532',
      ssb: 'weblogin',
      uc_param_str: '',
      uc_biz_str: 'S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0'
    });
    const content = `${SCAN_LOGIN_PAGE}?${q.toString()}`;
    const { dataUrl } = encodeQrSvg(content, { level: 'M', margin: 3, scale: 5 });
    purge();
    qrs.set(token, { requestId, createdAt: Date.now() });
    return {
      id: token,
      imageDataUrl: dataUrl,
      content,
      hint: '请用夸克 App 扫码登录（首页右上角「扫一扫」）'
    };
  }

  async function pollQr(token, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
    const key = String(token || '');
    const entry = qrs.get(key);
    if (!entry || Date.now() - entry.createdAt > QR_TTL_MS) {
      qrs.delete(key);
      return { state: 'expired' };
    }
    const { pan, uop } = resolveQuarkHosts(hosts);
    let body;
    try {
      const res = await fetchImpl(
        `${uop}/cas/ajax/getServiceTicketByQrcodeToken?client_id=532&v=1.2&request_id=${encodeURIComponent(entry.requestId)}&token=${encodeURIComponent(key)}`,
        {
          method: 'GET',
          headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
          signal
        }
      );
      body = await res.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      return { state: 'waiting' };
    }
    if (!body) return { state: 'waiting' };
    if (body.status === 50004001) return { state: 'waiting' };
    if (body.status === 50004002) {
      qrs.delete(key);
      return { state: 'expired' };
    }
    if (body.status !== 2000000) {
      throw new Error(`查询夸克扫码状态失败：${body.message || '未知错误'}（${body.status}）。`);
    }
    const st = String(body?.data?.members?.service_ticket || '');
    if (!st) throw new Error('扫码成功但未获取到登录票据，请重新扫码。');
    qrs.delete(key);

    const jar = new MemoryCookieJar();
    const exRes = await fetchWithJar(jar, `${pan}/account/info?st=${encodeURIComponent(st)}&lw=scan`, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
      signal
    }, {
      fetchImpl,
      isAllowedRedirect: nextUrl => isTrustedQuarkUrl(nextUrl.href, pan)
    });
    let exBody = null;
    try { exBody = await exRes.json(); } catch { exBody = null; }
    if (exBody && exBody.success === false) {
      throw new Error(`夸克扫码登录失败：${exBody.msg || '凭证无效'}（${exBody.code ?? '未知'}）。`);
    }
    const baseCookies = jar.getCookiesMap(`${pan}/`);
    if (!Object.keys(baseCookies).length) {
      throw new Error('夸克扫码登录失败：未获取到登录 Cookie。');
    }
    const checked = await checkAccount(baseCookies, { hosts, fetchImpl, signal });
    return {
      state: 'confirmed',
      cookies: checked.cookies,
      account: checked.account
    };
  }

  return { startQr, pollQr };
}

function parseShareInput(input, explicitPwd = '') {
  const text = String(input || '').trim();
  const candMatch = text.match(/(?:https?:\/\/|\bpan\.quark\.cn\/)[^\s"'<>，。；！？、（）【】《》「」\u0080-\uffff]+/i);
  if (!candMatch) throw new Error('请输入有效的夸克网盘分享链接。');
  let rawUrl = candMatch[0].replace(/[.,;:!?)]+$/, '');
  if (!/^https?:\/\//i.test(rawUrl)) rawUrl = 'https://' + rawUrl;

  const qMatch = /^https?:\/\/pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i.exec(rawUrl);
  if (!qMatch) {
    throw new Error('不支持的夸克网盘分享链接格式（需要 https://pan.quark.cn/s/...）。');
  }
  const pwdId = qMatch[1];
  const matchedEnd = qMatch[0].length;

  let pwd = String(explicitPwd || '').trim();
  if (!pwd) {
    try {
      const parsed = new URL(rawUrl);
      for (const k of ['pwd', 'password', 'passcode']) {
        const v = (parsed.searchParams.get(k) || '').trim();
        if (v) { pwd = v; break; }
      }
    } catch { /* ignore */ }
  }
  if (!pwd) {
    const idx = text.indexOf(candMatch[0]);
    const after = rawUrl.slice(matchedEnd) + ' ' + (idx >= 0 ? text.slice(idx + candMatch[0].length) : '');
    const codeRe = /(?:提取码|提取碼|访问码|訪問碼|密码|密碼|passcode|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})\b/i;
    const afterMatch = codeRe.exec(after);
    if (afterMatch) pwd = afterMatch[1];
    else if (idx > 0) {
      const beforeMatch = codeRe.exec(text.slice(0, idx));
      if (beforeMatch) pwd = beforeMatch[1];
    }
  }

  return {
    pwdId,
    pwd,
    url: `https://pan.quark.cn/s/${pwdId}`
  };
}

async function getStoken(pwdId, passcode, cookies, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const { api, pan } = resolveQuarkHosts(hosts);
  const { body } = await doQuarkJson('POST', `${api}/share/sharepage/token?pr=ucpro&fr=pc`, {
    body: { pwd_id: pwdId, passcode: passcode || '' },
    cookies,
    panBase: pan,
    fetchImpl,
    signal
  });
  if (body.code !== 0) {
    const msg = String(body.message || '');
    if (body.code === 41006 || body.status === 404) {
      throw new Error(`夸克分享链接不存在或已失效（${msg || 41006}）。`);
    }
    if (body.code === 41007 || body.code === 41008 || /提取码|密码/.test(msg)) {
      const err = new Error(passcode ? '夸克提取码不正确，请检查后重试。' : '该夸克分享需要提取码，请输入提取码。');
      err.code = 'NEED_PASSWORD';
      err.wrongPassword = Boolean(passcode);
      throw err;
    }
    throw new Error(`夸克分享解析失败：${msg || '未知错误'}（${body.code}）。`);
  }
  const stoken = String(body.data?.stoken || '');
  if (!stoken) throw new Error('夸克没有返回分享令牌。');
  return { stoken, title: String(body.data?.title || '') };
}

async function listSharePage({ pwdId, stoken, pdirFid, page, cookies, hosts, fetchImpl = globalThis.fetch, signal }) {
  const { api, pan } = resolveQuarkHosts(hosts);
  const q = new URLSearchParams({
    pr: 'ucpro',
    fr: 'pc',
    pwd_id: pwdId,
    stoken,
    pdir_fid: pdirFid,
    force: '0',
    _page: String(page),
    _size: String(PAGE_SIZE),
    _fetch_banner: '0',
    _fetch_share: '0',
    _fetch_total: '1',
    _sort: 'file_type:asc,file_name:asc'
  });
  const { body } = await doQuarkJson('GET', `${api}/share/sharepage/detail?${q.toString()}`, {
    cookies,
    panBase: pan,
    fetchImpl,
    signal
  });
  if (body.code !== 0) {
    throw new Error(`读取夸克分享目录失败：${body.message || '未知错误'}（${body.code}）。`);
  }
  return {
    list: Array.isArray(body.data?.list) ? body.data.list : [],
    total: Number(body.metadata?._total) || 0
  };
}

function normalizeShareEntries(session, items, pdirFid, parentRel) {
  const out = [];
  for (const item of items) {
    const fid = String(item.fid || '');
    const name = String(item.file_name || '');
    const isDir = Boolean(item.dir);
    const rel = parentRel === '/' ? '/' + name : parentRel + '/' + name;
    const entry = {
      fsid: fid,
      fid,
      name,
      isDir,
      size: isDir ? 0 : (Number(item.size) || 0),
      modifiedAt: item.updated_at ? Math.floor(Number(item.updated_at) / 1000) : 0,
      path: rel,
      pdirFid,
      shareToken: String(item.share_fid_token || '')
    };
    if (isDir) {
      session.dirs.set(fid, { fid, relPath: rel });
      session.dirsByPath.set(rel, { fid, relPath: rel });
    }
    session.files.set(fid, { fid, shareToken: entry.shareToken, pdirFid, name, size: entry.size });
    out.push(entry);
  }
  return out;
}

function sortEntries(entries) {
  return entries.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name, 'zh'));
}

async function listShareDir(session, dirTarget = '0', { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!session) throw new Error('夸克分享会话无效，请重新解析链接。');
  const rawKey = String(dirTarget || '0').trim() || '0';
  const dirInfo = rawKey === '/' ? session.dirs.get('0') : (session.dirs.get(rawKey) || session.dirsByPath.get(rawKey));
  if (!dirInfo) throw new Error('找不到这个夸克分享目录，请返回上一级或重新解析链接。');
  const pdirFid = dirInfo.fid;

  const first = await listSharePage({ pwdId: session.pwdId, stoken: session.stoken, pdirFid, page: 1, cookies: '', hosts, fetchImpl, signal });
  const pages = [first.list];
  const total = first.total;
  if (first.list.length >= PAGE_SIZE) {
    const totalPages = total > 0 ? Math.ceil(total / PAGE_SIZE) : 1;
    if (totalPages > 1) {
      const pageNums = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
      const rest = new Array(pageNums.length);
      let cursor = 0;
      const workerCount = Math.min(4, pageNums.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < pageNums.length) {
          const idx = cursor;
          cursor += 1;
          const p = pageNums[idx];
          const res = await listSharePage({ pwdId: session.pwdId, stoken: session.stoken, pdirFid, page: p, cookies: '', hosts, fetchImpl, signal });
          rest[idx] = res.list;
        }
      }));
      pages.push(...rest);
    } else {
      for (let p = 2; p <= 100 && pages[pages.length - 1].length >= PAGE_SIZE; p += 1) {
        const res = await listSharePage({ pwdId: session.pwdId, stoken: session.stoken, pdirFid, page: p, cookies: '', hosts, fetchImpl, signal });
        pages.push(res.list);
      }
    }
  }

  const seen = new Set();
  const entries = [];
  for (const pageItems of pages) {
    for (const entry of normalizeShareEntries(session, pageItems, pdirFid, dirInfo.relPath)) {
      if (seen.has(entry.fid)) continue;
      seen.add(entry.fid);
      entries.push(entry);
    }
  }
  sortEntries(entries);
  if (pdirFid === '0' && !session.title && entries.length) {
    session.title = entries[0].name;
  }
  return { dir: dirInfo.relPath, dirId: pdirFid, entries };
}

async function openShare({ url, pwd = '', hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const parsed = parseShareInput(url, pwd);
  const { stoken, title } = await getStoken(parsed.pwdId, parsed.pwd, '', { hosts, fetchImpl, signal });
  const session = {
    provider: 'quark-share',
    pwdId: parsed.pwdId,
    passcode: parsed.pwd,
    stoken,
    title,
    dirs: new Map([['0', { fid: '0', relPath: '/' }]]),
    dirsByPath: new Map([['/', { fid: '0', relPath: '/' }]]),
    files: new Map()
  };
  const root = await listShareDir(session, '0', { hosts, fetchImpl, signal });
  return {
    ...session,
    dir: root.dir,
    dirId: root.dirId,
    entries: root.entries
  };
}

async function listDriveDir(cookies, pdirFid = '0', { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const { api, pan } = resolveQuarkHosts(hosts);
  const out = [];
  for (let page = 1; page < 100; page += 1) {
    const q = new URLSearchParams({
      pr: 'ucpro',
      fr: 'pc',
      uc_param_str: '',
      pdir_fid: pdirFid,
      _page: String(page),
      _size: String(PAGE_SIZE),
      _fetch_total: '1',
      _fetch_sub_dirs: '0',
      _sort: 'file_type:asc,updated_at:desc'
    });
    const { body } = await doQuarkJson('GET', `${api}/file/sort?${q.toString()}`, {
      cookies,
      panBase: pan,
      fetchImpl,
      signal
    });
    const err = mapQuarkApiError(body, '读取网盘目录');
    if (err) throw err;
    const list = Array.isArray(body.data?.list) ? body.data.list : [];
    out.push(...list);
    const total = Number(body.metadata?._total) || 0;
    if (list.length < PAGE_SIZE || (total > 0 && out.length >= total)) break;
  }
  return out;
}

async function findOrCreateTempDir(cookies, { create = true, hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const items = await listDriveDir(cookies, '0', { hosts, fetchImpl, signal });
  const existing = items.find(it => it && it.dir && it.file_name === TEMP_DIR_NAME);
  if (existing && existing.fid) return String(existing.fid);
  if (!create) return '';
  const { api, pan } = resolveQuarkHosts(hosts);
  const { body } = await doQuarkJson('POST', `${api}/file?${COMMON_QUERY}`, {
    body: { pdir_fid: '0', file_name: TEMP_DIR_NAME, dir_path: '', dir_init_lock: false },
    cookies,
    panBase: pan,
    fetchImpl,
    signal
  });
  const err = mapQuarkApiError(body, '创建临时转存文件夹');
  if (err) throw err;
  const fid = String(body.data?.fid || '');
  if (!fid) throw new Error('夸克创建临时转存文件夹失败。');
  return fid;
}

async function deleteDriveFiles(cookies, fids, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const list = (Array.isArray(fids) ? fids : [fids]).map(String).filter(Boolean);
  if (!list.length) return;
  const { api, pan } = resolveQuarkHosts(hosts);
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    const { body } = await doQuarkJson('POST', `${api}/file/delete?${COMMON_QUERY}`, {
      body: { action_type: 2, filelist: batch, exclude_fids: [] },
      cookies,
      panBase: pan,
      fetchImpl,
      signal
    });
    const err = mapQuarkApiError(body, '清理临时文件');
    if (err && !isGoneError(err)) throw err;
  }
}

async function findAuthenticatedShareToken({ cookies, pwdId, stoken, pdirFid, fid, hosts, fetchImpl, signal }) {
  for (let page = 1; page < 100; page += 1) {
    const { list, total } = await listSharePage({ pwdId, stoken, pdirFid, page, cookies, hosts, fetchImpl, signal });
    const found = list.find(it => String(it.fid) === String(fid));
    if (found) return String(found.share_fid_token || '');
    if (list.length < PAGE_SIZE || (total > 0 && page * PAGE_SIZE >= total)) break;
  }
  throw new Error('分享中已找不到这个文件（可能已被分享者删除）。');
}

async function waitTransferTask(cookies, taskId, { hosts, fetchImpl, signal, pollIntervalMs = 400 } = {}) {
  const { api, pan } = resolveQuarkHosts(hosts);
  for (let i = 0; i < 60; i += 1) {
    if (signal?.aborted) throw new Error('已取消下载。');
    const url = `${api}/task?${COMMON_QUERY}&task_id=${encodeURIComponent(taskId)}&retry_index=${i}${tickQuery()}`;
    const { body } = await doQuarkJson('GET', url, { cookies, panBase: pan, fetchImpl, signal });
    const err = mapQuarkApiError(body, '转存');
    if (err) throw err;
    const status = Number(body.data?.status);
    const topFids = body.data?.save_as?.save_as_top_fids;
    if (status === 2 && Array.isArray(topFids) && topFids[0]) {
      return String(topFids[0]);
    }
    if (status === 3) {
      throw new Error('夸克转存任务失败，请检查网盘剩余空间后重试。');
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, pollIntervalMs);
      const onAbort = () => { clearTimeout(timer); reject(new Error('已取消下载。')); };
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); reject(new Error('已取消下载。')); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  throw new Error('夸克转存超时，请稍后重试。');
}

async function getDownloadUrl(cookies, fid, { hosts, fetchImpl, signal } = {}) {
  const { api, pan } = resolveQuarkHosts(hosts);
  const { body } = await doQuarkJson('POST', `${api}/file/download?${COMMON_QUERY}&sys=win32&ve=2.5.56`, {
    body: { fids: [String(fid)] },
    cookies,
    userAgent: PC_UA,
    panBase: pan,
    fetchImpl,
    signal
  });
  const err = mapQuarkApiError(body, '获取下载地址');
  if (err) throw err;
  const list = Array.isArray(body.data) ? body.data : [];
  const url = list[0]?.download_url ? String(list[0].download_url) : '';
  if (!url) throw new Error('夸克没有返回下载地址（文件可能不存在）。');
  return url;
}

async function uniquePath(dir, fileName) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  let candidate = path.join(dir, fileName);
  for (let i = 1; i <= 999; i += 1) {
    try {
      await fsp.access(candidate);
      candidate = path.join(dir, `${base}-${i}${ext}`);
    } catch {
      return candidate;
    }
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

async function streamDownload({ url, cookieStr, panBase, totalSize, target, fileName, fetchImpl, onProgress, signal }) {
  const headers = {
    'User-Agent': PC_UA,
    Referer: `${panBase}/`,
    ...(cookieStr ? { Cookie: cookieStr } : {})
  };
  if (!(totalSize > CHUNK_BYTES)) {
    const res = await fetchImpl(url, { method: 'GET', headers, signal });
    if (!res.ok) throw new Error(`夸克网盘下载失败（HTTP ${res.status}）。`);
    const total = Number(res.headers?.get?.('content-length')) || totalSize || 0;
    let written = 0;
    try {
      if (!res.body) throw new Error('下载响应体为空');
      const source = Readable.fromWeb(res.body);
      source.on('data', chunk => {
        written += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ written, total }); } catch { /* ignore */ }
        }
      });
      await pipeline(source, fs.createWriteStream(target), { signal });
    } catch (error) {
      await fsp.rm(target, { force: true }).catch(() => {});
      throw signal?.aborted ? new Error('已取消下载。') : new Error(`下载中断（${error.message || '连接断开'}）。`);
    }
    return { path: target, name: fileName, size: written || total };
  }

  const partPath = target + '.part';
  let offset = 0;
  try {
    while (offset < totalSize) {
      if (signal?.aborted) throw new Error('已取消下载。');
      const end = Math.min(offset + CHUNK_BYTES - 1, totalSize - 1);
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { ...headers, Range: `bytes=${offset}-${end}` },
        signal
      });
      if (!res.ok) throw new Error(`夸克网盘下载失败（HTTP ${res.status}）。`);
      if (res.status === 200) {
        const total = Number(res.headers?.get?.('content-length')) || totalSize || 0;
        let written = 0;
        if (!res.body) throw new Error('下载响应体为空');
        const source = Readable.fromWeb(res.body);
        source.on('data', chunk => {
          written += chunk.length;
          if (typeof onProgress === 'function') {
            try { onProgress({ written, total }); } catch { /* ignore */ }
          }
        });
        await pipeline(source, fs.createWriteStream(partPath, { flags: 'w' }), { signal });
        await fsp.rename(partPath, target);
        return { path: target, name: fileName, size: written || total };
      }
      let chunkWritten = 0;
      if (!res.body) throw new Error('下载响应体为空');
      const source = Readable.fromWeb(res.body);
      source.on('data', chunk => {
        chunkWritten += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ written: offset + chunkWritten, total: totalSize }); } catch { /* ignore */ }
        }
      });
      await pipeline(source, fs.createWriteStream(partPath, { flags: offset === 0 ? 'w' : 'a' }), { signal });
      if (chunkWritten === 0) throw new Error('下载中断（服务器返回了空数据块）。');
      offset += chunkWritten;
    }
    await fsp.rename(partPath, target);
    return { path: target, name: fileName, size: offset };
  } catch (error) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    await fsp.rm(target, { force: true }).catch(() => {});
    if (signal?.aborted) throw new Error('已取消下载。');
    if (/夸克网盘下载失败|下载中断/.test(String(error?.message || ''))) throw error;
    throw new Error(`下载中断（${error?.message || '连接断开'}）。`);
  }
}

async function downloadShareFile({
  cookies, onCookiesUpdated, pwdId, passcode = '', fid, pdirFid = '0', name, size = 0,
  destDir, hosts, fetchImpl = globalThis.fetch, onProgress, onPhase, signal, pollIntervalMs = 400
} = {}) {
  if (!cookies || !Object.keys(cookies).length) {
    throw new Error('下载夸克网盘文件需要先登录夸克账号（扫码或 Cookie）。');
  }
  if (!destDir) throw new Error('请先设置下载目录。');
  if (signal?.aborted) throw new Error('已取消下载。');

  const { api, pan } = resolveQuarkHosts(hosts);
  let activeCookies = { ...cookies };
  try {
    const refreshed = await refreshCookies(activeCookies, { hosts, fetchImpl, signal });
    activeCookies = refreshed.cookies;
    if (typeof onCookiesUpdated === 'function') {
      try { await onCookiesUpdated(activeCookies); } catch { /* ignore */ }
    }
    if (refreshed.member.totalCapacity > 0 && size > 0) {
      const free = Math.max(0, refreshed.member.totalCapacity - refreshed.member.useCapacity);
      if (free < size) {
        throw new Error(`夸克网盘剩余空间不足（需要 ${humanBytes(size)}，剩余 ${humanBytes(free)}）。下载前需要先临时转存到你的夸克网盘，请清理空间后再试。`);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new Error('已取消下载。');
    if (error.code === 'COOKIE_EXPIRED' || /剩余空间不足/.test(String(error.message || ''))) throw error;
  }

  onPhase?.('正在临时转存到夸克网盘（下载完成后自动删除）…');
  const tempDirFid = await findOrCreateTempDir(activeCookies, { create: true, hosts, fetchImpl, signal });
  const { stoken } = await getStoken(pwdId, passcode, activeCookies, { hosts, fetchImpl, signal });
  const shareToken = await findAuthenticatedShareToken({
    cookies: activeCookies, pwdId, stoken, pdirFid: pdirFid || '0', fid, hosts, fetchImpl, signal
  });

  const { body: saveBody } = await doQuarkJson('POST', `${api}/share/sharepage/save?${COMMON_QUERY}${tickQuery()}`, {
    body: {
      fid_list: [String(fid)],
      fid_token_list: [shareToken],
      to_pdir_fid: tempDirFid,
      pwd_id: pwdId,
      stoken,
      pdir_fid: pdirFid || '0',
      scene: 'link'
    },
    cookies: activeCookies,
    panBase: pan,
    fetchImpl,
    signal
  });

  let targetFid = '';
  let tempFid = '';
  if (saveBody.code === CODE_OWN_SHARE) {
    onPhase?.('这是你自己的分享，直接下载原文件…');
    targetFid = String(fid);
  } else {
    const err = mapQuarkApiError(saveBody, '临时转存');
    if (err) throw err;
    const taskId = String(saveBody.data?.task_id || '');
    if (!taskId) throw new Error('夸克转存没有返回任务编号。');
    tempFid = await waitTransferTask(activeCookies, taskId, { hosts, fetchImpl, signal, pollIntervalMs });
    targetFid = tempFid;
  }

  let result = null;
  let cleanupWarning = '';
  try {
    onPhase?.('正在获取下载地址…');
    const dlUrl = await getDownloadUrl(activeCookies, targetFid, { hosts, fetchImpl, signal });
    const fileName = sanitizeName(String(name || 'quark-file'));
    await fsp.mkdir(destDir, { recursive: true });
    const target = await uniquePath(destDir, fileName);
    const saved = await streamDownload({
      url: dlUrl,
      cookieStr: cookieStringFromMap(activeCookies),
      panBase: pan,
      totalSize: Number(size) || 0,
      target,
      fileName,
      fetchImpl,
      onProgress,
      signal
    });
    result = { ...saved, cleanupWarning: '' };
  } finally {
    if (tempFid) {
      try {
        await deleteDriveFiles(activeCookies, [tempFid], { hosts, fetchImpl });
      } catch (cleanupErr) {
        cleanupWarning = String(cleanupErr?.message || cleanupErr || '临时转存文件清理失败，可稍后在设置里点击「清理临时转存」。');
        if (result) result.cleanupWarning = cleanupWarning;
      }
    }
  }
  return result;
}

async function cleanupTempFolder(cookies, { maxAgeMs = 0, hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!cookies || !Object.keys(cookies).length) {
    throw new Error('请先登录夸克网盘账号后再清理临时转存目录。');
  }
  const dirFid = await findOrCreateTempDir(cookies, { create: false, hosts, fetchImpl, signal });
  if (!dirFid) return { deletedCount: 0, message: '夸克网盘里没有待清理的临时转存目录。' };
  const items = await listDriveDir(cookies, dirFid, { hosts, fetchImpl, signal });
  const now = Date.now();
  const stale = items
    .filter(it => it && it.fid && (!maxAgeMs || (Number(it.updated_at) > 0 && now - Number(it.updated_at) >= maxAgeMs)))
    .map(it => String(it.fid));
  if (!stale.length) {
    return { deletedCount: 0, message: '临时转存目录已是空的，无需清理。' };
  }
  await deleteDriveFiles(cookies, stale, { hosts, fetchImpl, signal });
  return { deletedCount: stale.length, message: `已清理 ${stale.length} 个夸克临时转存文件。` };
}

module.exports = {
  DEFAULT_QUARK_HOSTS,
  BROWSER_UA,
  PC_UA,
  TEMP_DIR_NAME,
  QR_TTL_MS,
  resolveQuarkHosts,
  refreshCookies,
  checkAccount,
  loginWithCookie,
  createQrClient,
  parseShareInput,
  openShare,
  listShareDir,
  downloadShareFile,
  cleanupTempFolder,
  classifyName,
  matchSubtitle,
  selectAutoSubtitles,
  humanBytes
};
