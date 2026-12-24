'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { sanitizeName, classifyName, matchSubtitle, selectAutoSubtitles, CHUNK_BYTES } = require('./baidu.cjs');
const { MemoryCookieJar, fetchWithJar, stripJsonp, parseCookieString } = require('./pan-cookies.cjs');

const DEFAULT_SHARE_HOSTS = {
  pan: 'https://pan.baidu.com',
  passport: 'https://passport.baidu.com'
};

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DOWNLOAD_UAS = ['netdisk;P2SP;3.0.20.88', 'LogStatistic', BROWSER_UA];
const KEEP_COOKIES = ['BDUSS', 'STOKEN', 'BAIDUID', 'PTOKEN'];
const QR_TTL_MS = 3 * 60 * 1000;
const SHARE_PAGE_SIZE = 100;

const SHARE_DOWNLOAD_ERRORS = {
  '-6': '百度网盘 Cookie 登录已失效，请重新扫码或更新 Cookie。',
  '-9': '文件已被分享者删除或取消分享。',
  '-20': '百度网盘要求输入验证码。',
  '2': '分享下载参数错误。',
  '112': '分享页面签名已过期，请重试一次。',
  '113': '分享签名校验失败，请重新解析链接后再试。',
  '116': '该百度网盘分享不存在或已失效。',
  '118': '没有下载权限（可能被分享者禁止下载）。',
  '121': '单次请求的文件数量过多。'
};

function resolveShareHosts(input) {
  if (!input) return { ...DEFAULT_SHARE_HOSTS };
  const trim = v => String(v || '').replace(/\/+$/, '');
  if (typeof input === 'string') {
    const one = trim(input);
    return one ? { pan: one, passport: one } : { ...DEFAULT_SHARE_HOSTS };
  }
  return {
    pan: trim(input.pan) || DEFAULT_SHARE_HOSTS.pan,
    passport: trim(input.passport) || DEFAULT_SHARE_HOSTS.passport
  };
}

function parseBaiduJson(text) {
  const safeText = String(text || '').replace(/"(fs_id|share_id|uk)"\s*:\s*(\d{15,})/g, '"$1":"$2"');
  return JSON.parse(safeText);
}

function createQrStore() {
  const map = new Map();
  const purge = () => {
    const now = Date.now();
    for (const [k, v] of map.entries()) {
      if (now - v.createdAt > QR_TTL_MS * 2) map.delete(k);
    }
  };
  return { map, purge };
}

function newGid() {
  const b = crypto.randomBytes(16).toString('hex').toUpperCase();
  return `${b.slice(0, 8)}-${b.slice(8, 12)}-${b.slice(12, 16)}-${b.slice(16, 20)}-${b.slice(20, 32)}`;
}

function normalizeBaiduResourceUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(s)) return 'https://' + s;
  return s;
}

function isTrustedBaiduUrl(raw, baseUrl) {
  let u;
  let base;
  try {
    base = new URL(baseUrl);
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const sameOrigin = u.protocol === base.protocol && u.host === base.host;
  const baiduHttps = u.protocol === 'https:' && (host === 'baidu.com' || host.endsWith('.baidu.com')) && (!u.port || u.port === '443');
  return sameOrigin || baiduHttps ? u.href : null;
}

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  return '';
}

function extractErrInfo(text) {
  const noMatch = /['"]?errInfo['"]?\s*:\s*\{[^}]*?['"]?no['"]?\s*:\s*['"]?(-?\d+)/.exec(text);
  const msgMatch = /['"]?errInfo['"]?\s*:\s*\{[^}]*?['"]?msg['"]?\s*:\s*['"]([^'"]*)['"]/.exec(text);
  return {
    no: noMatch ? noMatch[1] : '',
    msg: msgMatch ? msgMatch[1] : ''
  };
}

function cookieHeaderFromMap(cookies) {
  const parts = [];
  for (const k of KEEP_COOKIES) {
    if (cookies && cookies[k]) parts.push(`${k}=${cookies[k]}`);
  }
  return parts.join('; ');
}

function seedBaiduJar(jar, panBase, cookies) {
  const u = new URL(panBase);
  const h = u.hostname.toLowerCase();
  const isRealBaidu = h === 'baidu.com' || h.endsWith('.baidu.com');
  for (const [name, value] of Object.entries(cookies || {})) {
    if (!value) continue;
    jar.setCookie({
      name,
      value: String(value),
      domain: isRealBaidu && name !== 'STOKEN' ? 'baidu.com' : h,
      path: '/',
      hostOnly: !isRealBaidu || name === 'STOKEN'
    });
  }
}

async function readJsonFromResponse(res, what) {
  const text = await res.text();
  try {
    return parseBaiduJson(stripJsonp(text));
  } catch {
    throw new Error(`${what}返回了无法识别的数据（HTTP ${res.status}）。`);
  }
}

async function checkCookieAccount(cookies, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const { pan } = resolveShareHosts(hosts);
  const header = cookieHeaderFromMap(cookies);
  if (!cookies?.BDUSS || !header) {
    throw new Error('缺少 BDUSS 登录凭证，请先扫码或粘贴 Cookie。');
  }
  const res = await fetchImpl(`${pan}/api/loginStatus?clienttype=0&app_id=250528&web=1&channel=chunlei`, {
    method: 'GET',
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: `${pan}/disk/home`,
      Cookie: header
    },
    signal
  });
  const body = await readJsonFromResponse(res, '查询百度登录状态');
  if (body.errno === -6) {
    const err = new Error('百度网盘 Cookie 已失效，请重新登录。');
    err.code = 'COOKIE_EXPIRED';
    throw err;
  }
  if (body.errno !== 0 || !body.login_info) {
    throw new Error(`查询百度登录状态失败（错误码 ${body.errno}）。`);
  }
  const info = body.login_info;
  let isVIP = false;
  let vipLabel = '';
  try {
    const mRes = await fetchImpl(`${pan}/rest/2.0/membership/user?clienttype=0&app_id=250528&web=1&channel=chunlei&method=query`, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: `${pan}/disk/home`,
        Cookie: header
      },
      signal
    });
    if (mRes.ok) {
      const m = await readJsonFromResponse(mRes, '查询会员信息');
      if (m && m.error_code === 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        const list = Array.isArray(m.product_infos) ? m.product_infos : [];
        const bestEnd = cluster => list
          .filter(p => p?.detail_cluster === cluster && Number(p.end_time) > nowSec)
          .reduce((acc, p) => Math.max(acc, Math.floor(Number(p.end_time))), 0);
        let kind = '';
        let end = 0;
        if (m.current_product?.detail_cluster === 'svip' || bestEnd('svip') > 0) {
          kind = 'svip';
          end = bestEnd('svip');
        } else if (m.current_product?.detail_cluster === 'vip' || bestEnd('vip') > 0) {
          kind = 'vip';
          end = bestEnd('vip');
        }
        const level = Number(m.level_info?.current_level || info.vip_level || 0);
        if (kind) {
          isVIP = true;
          vipLabel = kind === 'svip' ? '超级会员' : '会员';
          if (level > 0) vipLabel += ` V${level}`;
          if (end > 0) vipLabel += `（${new Date((end + 8 * 3600) * 1000).toISOString().slice(0, 10)} 到期）`;
        }
      }
    }
  } catch {
    // Membership query is best-effort; loginStatus already succeeded.
  }
  return {
    uid: String(info.uk || ''),
    nickname: String(info.username || '百度网盘用户'),
    isVIP,
    vipLabel,
    hasStoken: Boolean(cookies.STOKEN),
    bdstoken: String(info.bdstoken || '')
  };
}

function parseCookieInput(raw) {
  const trimmed = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed) throw new Error('Cookie 或 BDUSS 不能为空。');
  if (trimmed.includes('=')) {
    const parsed = parseCookieString(trimmed, KEEP_COOKIES);
    if (!parsed.BDUSS) throw new Error('粘贴的 Cookie 中未找到 BDUSS。');
    return parsed;
  }
  if (/[\s\r\n;]/.test(trimmed) || trimmed.length < 16) {
    throw new Error('BDUSS 格式无效，请粘贴完整的 BDUSS 或 Cookie 字符串。');
  }
  return { BDUSS: trimmed };
}

async function loginWithCookie(rawCookie, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  const cookies = parseCookieInput(rawCookie);
  const account = await checkCookieAccount(cookies, { hosts, fetchImpl, signal });
  return {
    cookies,
    account: {
      uid: account.uid,
      nickname: account.nickname,
      isVIP: account.isVIP,
      vipLabel: account.vipLabel,
      hasStoken: account.hasStoken
    }
  };
}

function createQrClient(qrStore = createQrStore()) {
  async function startQr({ hosts, fetchImpl = globalThis.fetch, signal } = {}) {
    const { pan, passport } = resolveShareHosts(hosts);
    const gid = newGid();
    const tt = Date.now();
    const url = `${passport}/v2/api/getqrcode?lp=pc&qrloginfrom=pc&gid=${encodeURIComponent(gid)}&apiver=v3&tt=${tt}&tpl=netdisk&_=${tt}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
      signal
    });
    const body = await readJsonFromResponse(res, '生成百度登录二维码');
    if (body.errno !== 0 || !body.sign || !body.imgurl) {
      throw new Error(`生成百度二维码失败（错误码 ${body.errno ?? '未知'}）。`);
    }
    const rawImg = normalizeBaiduResourceUrl(body.imgurl);
    const imgUrl = isTrustedBaiduUrl(rawImg, passport);
    if (!imgUrl) throw new Error('百度二维码图片地址不受信任。');
    const imgRes = await fetchImpl(imgUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      signal
    });
    if (!imgRes.ok) throw new Error(`下载百度二维码图片失败（HTTP ${imgRes.status}）。`);
    const buf = Buffer.from(await imgRes.arrayBuffer());
    if (!buf.length || buf.length > 1024 * 1024) throw new Error('百度二维码图片无效或过大。');
    const mime = detectImageMime(buf);
    if (!mime) throw new Error('百度返回的二维码图片格式无效。');
    qrStore.purge();
    qrStore.map.set(String(body.sign), { gid, createdAt: Date.now() });
    return {
      id: String(body.sign),
      imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      hint: '请用百度网盘 App 扫码登录（首页右上角「扫一扫」）'
    };
  }

  async function pollQr(sign, { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
    const key = String(sign || '');
    const entry = qrStore.map.get(key);
    if (!entry || Date.now() - entry.createdAt > QR_TTL_MS) {
      qrStore.map.delete(key);
      return { state: 'expired' };
    }
    const { pan, passport } = resolveShareHosts(hosts);
    const tt = Date.now();
    const u = `${passport}/channel/unicast?channel_id=${encodeURIComponent(key)}&gid=${encodeURIComponent(entry.gid)}&tpl=netdisk&_sdkFrom=1&apiver=v3&tt=${tt}&_=${tt}`;
    let body;
    try {
      const res = await fetchImpl(u, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
        signal
      });
      body = await readJsonFromResponse(res, '查询百度扫码状态');
    } catch (error) {
      if (signal?.aborted) throw error;
      return { state: 'waiting' };
    }
    if (!body || body.errno !== 0 || !body.channel_v) {
      return { state: 'waiting' };
    }
    let cv;
    try { cv = JSON.parse(String(body.channel_v)); } catch { return { state: 'waiting' }; }
    if (cv.status === 1) return { state: 'scanned' };
    if (cv.status === 2) {
      qrStore.map.delete(key);
      return { state: 'rejected' };
    }
    if (cv.status !== 0 || !cv.v) return { state: 'waiting' };

    qrStore.map.delete(key);
    const jar = new MemoryCookieJar();
    const home = `${pan}/disk/home`;
    const exTs = Date.now();
    const q = new URLSearchParams({
      v: String(exTs),
      bduss: String(cv.v),
      u: home,
      loginVersion: 'v5',
      qrcode: '1',
      tpl: 'netdisk',
      maskId: '',
      fileId: '',
      apiver: 'v3',
      tt: String(exTs),
      traceid: '',
      callback: 'bd__cbs__pianke'
    });
    const loginRes = await fetchWithJar(jar, `${passport}/v3/login/main/qrbdusslogin?${q.toString()}`, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
      signal
    }, {
      fetchImpl,
      isAllowedRedirect: nextUrl => Boolean(isTrustedBaiduUrl(nextUrl.href, pan) || isTrustedBaiduUrl(nextUrl.href, passport))
    });
    const loginText = await loginRes.text();
    const { no, msg } = extractErrInfo(loginText);
    if (no !== '0') {
      throw new Error(`扫码登录失败：${msg || '凭证校验失败'}（错误码 ${no || '未知'}）。`);
    }
    const authUrl = `${passport}/v3/login/api/auth/?return_type=5&tpl=netdisk&u=${encodeURIComponent(home)}`;
    try {
      const authRes = await fetchWithJar(jar, authUrl, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Referer: `${pan}/` },
        signal
      }, {
        fetchImpl,
        isAllowedRedirect: nextUrl => Boolean(isTrustedBaiduUrl(nextUrl.href, pan) || isTrustedBaiduUrl(nextUrl.href, passport))
      });
      await authRes.body?.cancel?.();
    } catch {
      // Best-effort STOKEN pickup; BDUSS check below will validate session.
    }
    const cookies = jar.getCookiesMap(`${pan}/`, KEEP_COOKIES);
    if (!cookies.BDUSS) {
      throw new Error('扫码登录失败：未能获取到 BDUSS 凭证。');
    }
    const account = await checkCookieAccount(cookies, { hosts, fetchImpl, signal });
    return {
      state: 'confirmed',
      cookies,
      account: {
        uid: account.uid,
        nickname: account.nickname,
        isVIP: account.isVIP,
        vipLabel: account.vipLabel,
        hasStoken: account.hasStoken
      }
    };
  }

  return { startQr, pollQr };
}

function parseShareInput(input, explicitPwd = '') {
  const text = String(input || '').trim();
  const candMatch = text.match(/(?:https?:\/\/|\b(?:pan|yun)\.baidu\.com\/)[^\s"'<>，。；！？、（）【】《》「」\u0080-\uffff]+/i);
  if (!candMatch) throw new Error('请输入有效的百度网盘分享链接。');
  let rawUrl = candMatch[0].replace(/[.,;:!?)]+$/, '');
  if (!/^https?:\/\//i.test(rawUrl)) rawUrl = 'https://' + rawUrl;

  let surlFull = '';
  let matchedEnd = 0;
  const sMatch = /^https?:\/\/(?:pan|yun)\.baidu\.com\/s\/(1[A-Za-z0-9_-]+)/i.exec(rawUrl);
  const initMatch = /^https?:\/\/(?:pan|yun)\.baidu\.com\/(?:share|wap)\/init\?(?:[^#]*&)?surl=([A-Za-z0-9_-]+)/i.exec(rawUrl);
  if (sMatch) {
    surlFull = sMatch[1];
    matchedEnd = sMatch[0].length;
  } else if (initMatch) {
    surlFull = initMatch[1].startsWith('1') ? initMatch[1] : '1' + initMatch[1];
    matchedEnd = initMatch[0].length;
  } else {
    throw new Error('不支持的百度网盘分享链接格式（需要 /s/1... 或 /share/init?surl=...）。');
  }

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
    if (afterMatch) {
      pwd = afterMatch[1];
    } else if (idx > 0) {
      const beforeMatch = codeRe.exec(text.slice(0, idx));
      if (beforeMatch) pwd = beforeMatch[1];
    }
  }

  return {
    surlFull,
    surl: surlFull.replace(/^1/, ''),
    pwd,
    url: `https://pan.baidu.com/s/${surlFull}`
  };
}

function mapShareErrno(errno, hadPwd) {
  if (errno === 0) return null;
  if (errno === -9) {
    const err = new Error(hadPwd ? '提取码不正确，请检查后重试。' : '该分享链接需要提取码，请输入提取码。');
    err.code = 'NEED_PASSWORD';
    err.wrongPassword = Boolean(hadPwd);
    return err;
  }
  if (errno === -62 || errno === -63) {
    return new Error('百度提示需要验证码或提取码试错次数过多，请稍后再试。');
  }
  if ([2, 105, 115, 117, 140, 145, -21].includes(errno)) {
    return new Error(`百度网盘分享链接不存在或已失效（错误码 ${errno}）。`);
  }
  return new Error(`百度网盘分享接口返回错误（错误码 ${errno}）。`);
}

async function fetchCaptchaChallenge(jar, prod, referer, attempt, { pan, fetchImpl, onCaptcha, signal }) {
  if (typeof onCaptcha !== 'function') {
    throw new Error('百度要求输入图形验证码，当前无法弹出验证窗口。');
  }
  const res = await fetchWithJar(jar, `${pan}/api/getcaptcha?channel=chunlei&clienttype=0&web=1&app_id=250528&prod=${encodeURIComponent(prod)}`, {
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Referer: referer },
    signal
  }, { fetchImpl });
  const body = await readJsonFromResponse(res, '获取百度验证码');
  let token = String(body.vcode_str || '');
  let imgRaw = String(body.vcode_img || '');
  if (!token && imgRaw) {
    try {
      const u = new URL(imgRaw, pan);
      if (u.search && /^[A-Za-z0-9_-]{1,4096}$/.test(u.search.slice(1))) token = u.search.slice(1);
    } catch { /* ignore */ }
  }
  if (body.errno !== 0 || !token) {
    throw new Error(`获取百度验证码失败（错误码 ${body.errno ?? '未知'}）。`);
  }
  if (!imgRaw) imgRaw = `${pan}/genimage?${encodeURIComponent(token)}`;
  const imgUrl = isTrustedBaiduUrl(normalizeBaiduResourceUrl(imgRaw), pan);
  if (!imgUrl) throw new Error('百度验证码图片来源不受信任。');

  const imgRes = await fetchWithJar(jar, imgUrl, {
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Referer: referer },
    signal
  }, {
    fetchImpl,
    maxRedirects: 5,
    isAllowedRedirect: nextUrl => Boolean(isTrustedBaiduUrl(nextUrl.href, pan))
  });
  if (!imgRes.ok) throw new Error(`读取百度验证码图片失败（HTTP ${imgRes.status}）。`);
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (!buf.length || buf.length > 1024 * 1024) throw new Error('百度验证码图片无效或过大。');
  const mime = detectImageMime(buf);
  if (!mime) throw new Error('百度返回的验证码图片格式无效。');

  const prompt = attempt > 0 ? '验证码未通过，请重新输入图片中的字符' : '请输入图片中的验证码字符';
  const code = String(await onCaptcha({
    provider: 'baidu',
    stage: prod,
    prompt,
    imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`
  }) || '').trim();
  if (!code || code.length > 32) {
    throw new Error('验证码不能为空或超过 32 个字符。');
  }
  return { code, token };
}

async function verifySharePassword(jar, surl, pwd, { pan, fetchImpl, onCaptcha, signal }) {
  const verifyUrl = `${pan}/share/verify?surl=${encodeURIComponent(surl)}&t=${Date.now()}&channel=chunlei&web=1&app_id=250528&clienttype=0`;
  const referer = `${pan}/share/init?surl=${encodeURIComponent(surl)}`;
  let vcode = '';
  let vcodeStr = '';
  for (let attempt = 0; ; attempt += 1) {
    const form = new URLSearchParams({ pwd, vcode, vcode_str: vcodeStr });
    const res = await fetchWithJar(jar, verifyUrl, {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: referer,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString(),
      signal
    }, { fetchImpl });
    const body = await readJsonFromResponse(res, '校验提取码');
    if (body.errno === -12 || body.errno === -62 || body.errno === -63) {
      if (attempt >= 3) throw new Error('百度验证码连续验证失败，请稍后重试。');
      const challenge = await fetchCaptchaChallenge(jar, 'shareverify', referer, attempt, { pan, fetchImpl, onCaptcha, signal });
      vcode = challenge.code;
      vcodeStr = challenge.token;
      continue;
    }
    const err = mapShareErrno(body.errno, true);
    if (err) throw err;
    if (!body.randsk) throw new Error('百度未返回提取码校验凭证。');
    const panHost = new URL(pan).hostname;
    jar.setCookie({ name: 'BDCLND', value: String(body.randsk), domain: panHost, path: '/', hostOnly: true });
    return String(body.randsk);
  }
}

function normalizeShareEntry(item) {
  const isDir = Number(item.isdir) === 1;
  return {
    fsid: String(item.fs_id || item.fsid || ''),
    name: String(item.server_filename || ''),
    isDir,
    size: isDir ? 0 : (Number(item.size) || 0),
    modifiedAt: Number(item.server_mtime) || 0,
    path: String(item.path || '')
  };
}

function sortEntries(entries) {
  return entries.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name, 'zh'));
}

async function openShare({ url, pwd = '', hosts, fetchImpl = globalThis.fetch, onCaptcha, signal } = {}) {
  const parsed = parseShareInput(url, pwd);
  const { pan } = resolveShareHosts(hosts);
  const jar = new MemoryCookieJar();
  const sharePageUrl = `${pan}/s/${parsed.surlFull}`;

  // Pick up initial cookies (BAIDUID / PANPSC)
  try {
    const initRes = await fetchWithJar(jar, sharePageUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      signal
    }, {
      fetchImpl,
      isAllowedRedirect: nextUrl => Boolean(isTrustedBaiduUrl(nextUrl.href, pan))
    });
    await initRes.body?.cancel?.();
  } catch (error) {
    if (signal?.aborted) throw new Error('已取消解析。');
    throw error;
  }

  let verifiedPwd = '';
  if (parsed.pwd) {
    await verifySharePassword(jar, parsed.surl, parsed.pwd, { pan, fetchImpl, onCaptcha, signal });
    verifiedPwd = parsed.pwd;
  }

  const root = [];
  let shareId = '';
  let uk = '';
  let title = '';
  for (let page = 1; page <= 500; page += 1) {
    const listUrl = `${pan}/share/list?web=5&app_id=250528&desc=1&showempty=0&page=${page}&num=${SHARE_PAGE_SIZE}&order=time&shorturl=${encodeURIComponent(parsed.surl)}&root=1&view_mode=1&channel=chunlei&clienttype=0`;
    const res = await fetchWithJar(jar, listUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: sharePageUrl },
      signal
    }, { fetchImpl });
    const body = await readJsonFromResponse(res, '读取分享文件列表');
    const err = mapShareErrno(body.errno, Boolean(verifiedPwd));
    if (err) throw err;
    if (page === 1) {
      shareId = String(body.share_id || '');
      uk = String(body.uk || '');
      title = body.title ? path.posix.basename(String(body.title)) : '';
    }
    const list = Array.isArray(body.list) ? body.list : [];
    for (const item of list) root.push(normalizeShareEntry(item));
    if (list.length < SHARE_PAGE_SIZE) break;
  }

  sortEntries(root);
  if (root.length > 1) title = `${root[0].name} 等 ${root.length} 项`;
  else if (root.length === 1) title = root[0].name;

  const dirs = new Map([['/', { serverPath: '/', relPath: '/' }]]);
  for (const entry of root) {
    if (entry.isDir) {
      const rel = '/' + entry.name;
      dirs.set(rel, { serverPath: entry.path || rel, relPath: rel });
      if (entry.path) dirs.set(entry.path, { serverPath: entry.path, relPath: rel });
    }
  }

  return {
    provider: 'baidu-share',
    surlFull: parsed.surlFull,
    surl: parsed.surl,
    pwd: verifiedPwd,
    shareId,
    uk,
    title: title || parsed.surlFull,
    dir: '/',
    entries: root,
    dirs,
    jar
  };
}

async function listShareDir(session, dir = '/', { hosts, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!session) throw new Error('分享会话无效，请重新解析链接。');
  const rawTarget = String(dir || '/').replace(/\/+/g, '/').trim() || '/';
  const target = rawTarget.length > 1 ? rawTarget.replace(/\/+$/, '') : rawTarget;
  if (target === '/') {
    return { dir: '/', entries: session.entries };
  }
  const info = session.dirs.get(target);
  if (!info) throw new Error('找不到这个分享目录，请返回上一级或重新解析链接。');
  const { pan } = resolveShareHosts(hosts);
  const referer = `${pan}/s/${session.surlFull}`;
  const out = [];
  for (let page = 1; page <= 500; page += 1) {
    const q = new URLSearchParams({
      uk: session.uk,
      shareid: session.shareId,
      order: 'other',
      desc: '1',
      showempty: '0',
      web: '1',
      page: String(page),
      num: String(SHARE_PAGE_SIZE),
      dir: info.serverPath,
      channel: 'chunlei',
      app_id: '250528',
      clienttype: '0'
    });
    const res = await fetchWithJar(session.jar, `${pan}/share/list?${q.toString()}`, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: referer },
      signal
    }, { fetchImpl });
    const body = await readJsonFromResponse(res, '读取分享子目录');
    const err = mapShareErrno(body.errno, true);
    if (err) throw err;
    const list = Array.isArray(body.list) ? body.list : [];
    for (const item of list) {
      const entry = normalizeShareEntry(item);
      out.push(entry);
      if (entry.isDir) {
        const rel = info.relPath.replace(/\/$/, '') + '/' + entry.name;
        session.dirs.set(rel, { serverPath: entry.path || rel, relPath: rel });
        if (entry.path) session.dirs.set(entry.path, { serverPath: entry.path, relPath: rel });
      }
    }
    if (list.length < SHARE_PAGE_SIZE) break;
  }
  sortEntries(out);
  return { dir: info.relPath, entries: out };
}

async function resolveRealCdnLink(dlink, cookieStr, { pan, fetchImpl, signal }) {
  let lastError = null;
  for (const agent of DOWNLOAD_UAS) {
    try {
      const res = await fetchImpl(dlink, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': agent,
          ...(cookieStr ? { Cookie: cookieStr } : {}),
          Range: 'bytes=0-0'
        },
        signal
      });
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        if (loc) {
          const resolved = new URL(loc, dlink);
          const basePan = new URL(pan);
          const sameTestOrigin = resolved.protocol === basePan.protocol && resolved.host === basePan.host;
          if ((resolved.protocol === 'https:' || sameTestOrigin) && !resolved.username && !resolved.password) {
            return { url: resolved.href, userAgent: agent };
          }
        }
      }
      if (res.status === 200 || res.status === 206) {
        return { url: dlink, userAgent: agent };
      }
      lastError = new Error(`获取直链失败（HTTP ${res.status}）`);
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError || new Error('百度网盘没有给出真实下载地址。');
}

async function resolveShareDownload({ cookies, surlFull, pwd = '', shareId, uk, fsid, hosts, fetchImpl = globalThis.fetch, onCaptcha, signal } = {}) {
  if (!cookies?.BDUSS) throw new Error('下载百度网盘分享文件需要先登录百度账号（扫码或 Cookie）。');
  const { pan } = resolveShareHosts(hosts);
  const surl = String(surlFull || '').replace(/^1/, '');
  const referer = `${pan}/s/${surlFull}`;

  const jar = new MemoryCookieJar();
  seedBaiduJar(jar, pan, cookies);

  // Simulate full browser visit to collect BAIDUID / PANPSC (prevents errno 9019).
  try {
    const visitRes = await fetchWithJar(jar, referer, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      signal
    }, {
      fetchImpl,
      isAllowedRedirect: nextUrl => Boolean(isTrustedBaiduUrl(nextUrl.href, pan))
    });
    await visitRes.body?.cancel?.();
  } catch (error) {
    if (signal?.aborted) throw new Error('已取消下载。');
    throw error;
  }

  let randsk = '';
  if (pwd) {
    randsk = await verifySharePassword(jar, surl, pwd, { pan, fetchImpl, onCaptcha, signal });
  }

  const lsRes = await fetchWithJar(jar, `${pan}/api/loginStatus?clienttype=0&app_id=250528&web=1&channel=chunlei`, {
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Referer: referer },
    signal
  }, { fetchImpl });
  const lsBody = await readJsonFromResponse(lsRes, '校验百度登录状态');
  if (lsBody.errno === -6) {
    const err = new Error('百度网盘 Cookie 已失效，请重新扫码或更新 Cookie。');
    err.code = 'COOKIE_EXPIRED';
    throw err;
  }
  const bdstoken = String(lsBody.login_info?.bdstoken || '');

  const tcRes = await fetchWithJar(jar, `${pan}/share/tplconfig?surl=${encodeURIComponent(surlFull)}&fields=sign,timestamp&channel=chunlei&web=1&app_id=250528&clienttype=0`, {
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA, Referer: referer },
    signal
  }, { fetchImpl });
  const tcBody = await readJsonFromResponse(tcRes, '获取百度分享签名');
  if (tcBody.errno === -6) {
    const err = new Error('百度网盘 Cookie 已失效，请重新扫码或更新 Cookie。');
    err.code = 'COOKIE_EXPIRED';
    throw err;
  }
  if (tcBody.errno !== 0 || !tcBody.data?.sign) {
    throw new Error(`获取百度分享下载签名失败（错误码 ${tcBody.errno ?? '未知'}）。`);
  }

  let sekey = '';
  try { sekey = randsk ? decodeURIComponent(randsk) : ''; } catch { sekey = randsk; }
  const q = new URLSearchParams({
    app_id: '250528',
    channel: 'chunlei',
    clienttype: '0',
    web: '1',
    sign: String(tcBody.data.sign),
    timestamp: String(tcBody.data.timestamp || ''),
    bdstoken
  });
  const sdUrl = `${pan}/api/sharedownload?${q.toString()}`;
  const baseForm = {
    encrypt: '0',
    extra: JSON.stringify({ sekey }),
    fid_list: `[${String(fsid)}]`,
    primaryid: String(shareId),
    uk: String(uk),
    product: 'share',
    type: 'nolimit'
  };

  let sdBody = null;
  let vcodeInput = '';
  let vcodeStr = '';
  for (let attempt = 0; ; attempt += 1) {
    const form = new URLSearchParams(baseForm);
    if (vcodeInput && vcodeStr) {
      form.set('vcode_input', vcodeInput);
      form.set('vcode_str', vcodeStr);
    }
    const sdRes = await fetchWithJar(jar, sdUrl, {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: referer,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString(),
      signal
    }, { fetchImpl });
    sdBody = await readJsonFromResponse(sdRes, '获取分享下载地址');
    if (sdBody.errno !== -20) break;
    if (attempt >= 3) throw new Error('百度下载验证码连续验证失败，请稍后重试。');
    const challenge = await fetchCaptchaChallenge(jar, 'share', referer, attempt, { pan, fetchImpl, onCaptcha, signal });
    vcodeInput = challenge.code;
    vcodeStr = challenge.token;
  }

  if (sdBody.errno !== 0) {
    const known = SHARE_DOWNLOAD_ERRORS[String(sdBody.errno)];
    const extra = [sdBody.show_msg, sdBody.errmsg].filter(Boolean).join(' ').trim();
    const msg = known
      ? (extra ? `${known}（${extra}）` : known)
      : `百度网盘分享下载失败${extra ? '：' + extra : ''}（错误码 ${sdBody.errno}）。`;
    const err = new Error(msg);
    if (sdBody.errno === -6) err.code = 'COOKIE_EXPIRED';
    throw err;
  }

  const first = Array.isArray(sdBody.list) ? sdBody.list[0] : null;
  if (!first || !first.dlink) {
    throw new Error('百度网盘没有返回下载地址。');
  }
  const resolved = await resolveRealCdnLink(String(first.dlink), cookieHeaderFromMap(cookies), { pan, fetchImpl, signal });
  return {
    url: resolved.url,
    userAgent: resolved.userAgent,
    size: Number(first.size) || 0,
    maxChunk: CHUNK_BYTES
  };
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

async function readResumeState(partPath, statePath, key, totalSize) {
  try {
    const raw = await fsp.readFile(statePath, 'utf8');
    const saved = JSON.parse(raw);
    if (!saved || String(saved.key) !== String(key) || saved.size !== totalSize) return 0;
    const downloaded = Number(saved.downloaded);
    if (!Number.isInteger(downloaded) || downloaded <= 0 || downloaded >= totalSize) return 0;
    const stat = await fsp.stat(partPath);
    if (!stat.isFile() || stat.size < downloaded) return 0;
    if (stat.size > downloaded) await fsp.truncate(partPath, downloaded);
    return downloaded;
  } catch {
    return 0;
  }
}

async function cleanupPartFiles(partPath, statePath) {
  await Promise.all([
    fsp.rm(partPath, { force: true }).catch(() => {}),
    fsp.rm(statePath, { force: true }).catch(() => {})
  ]);
}

async function downloadShareFile({
  cookies, surlFull, pwd = '', shareId, uk, fsid, name, size = 0,
  destDir, hosts, fetchImpl = globalThis.fetch, onCaptcha, onProgress, signal
} = {}) {
  if (!destDir) throw new Error('请先设置下载目录。');
  if (signal?.aborted) throw new Error('已取消下载。');

  const resolveLink = () => resolveShareDownload({
    cookies, surlFull, pwd, shareId, uk, fsid, hosts, fetchImpl, onCaptcha, signal
  });

  let linkInfo = await resolveLink();
  const totalSize = Number(size) > 0 ? Number(size) : linkInfo.size;
  const fileName = sanitizeName(String(name || 'baidu-share-file'));
  await fsp.mkdir(destDir, { recursive: true });
  const target = await uniquePath(destDir, fileName);

  // Sequential single-connection streaming download; <= 4MB uses single GET, > 4MB uses 4MB Range chunks.
  if (!(totalSize > CHUNK_BYTES)) {
    const res = await fetchImpl(linkInfo.url, {
      method: 'GET',
      headers: { 'User-Agent': linkInfo.userAgent },
      signal
    });
    if (!res.ok) {
      throw new Error(`百度网盘下载失败（HTTP ${res.status}）。`);
    }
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
  const statePath = target + '.state';
  const resumeKey = `${surlFull}:${fsid}`;
  let offset = await readResumeState(partPath, statePath, resumeKey, totalSize);
  if (offset === 0) await cleanupPartFiles(partPath, statePath);

  let refreshedThisChunk = false;
  while (offset < totalSize) {
    if (signal?.aborted) {
      await cleanupPartFiles(partPath, statePath);
      throw new Error('已取消下载。');
    }
    const end = Math.min(offset + CHUNK_BYTES - 1, totalSize - 1);
    let res;
    try {
      res = await fetchImpl(linkInfo.url, {
        method: 'GET',
        headers: {
          'User-Agent': linkInfo.userAgent,
          Range: `bytes=${offset}-${end}`
        },
        signal
      });
    } catch (error) {
      if (signal?.aborted || offset === 0) await cleanupPartFiles(partPath, statePath);
      throw signal?.aborted ? new Error('已取消下载。') : new Error(`下载中断（${error.message || '连接断开'}）。`);
    }

    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && offset > 0 && !refreshedThisChunk) {
        refreshedThisChunk = true;
        try {
          linkInfo = await resolveLink();
          continue;
        } catch (refreshError) {
          await cleanupPartFiles(partPath, statePath);
          if (signal?.aborted) throw new Error('已取消下载。');
          throw refreshError;
        }
      }
      const isTransient = (res.status === 429 || res.status >= 500) && offset > 0 && !signal?.aborted;
      if (!isTransient) await cleanupPartFiles(partPath, statePath);
      throw new Error(`百度网盘下载失败（HTTP ${res.status}）。`);
    }

    if (res.status === 200) {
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
        await pipeline(source, fs.createWriteStream(partPath, { flags: 'w' }), { signal });
      } catch (error) {
        await cleanupPartFiles(partPath, statePath);
        throw signal?.aborted ? new Error('已取消下载。') : new Error(`下载中断（${error.message || '连接断开'}）。`);
      }
      await fsp.rm(statePath, { force: true }).catch(() => {});
      await fsp.rename(partPath, target);
      return { path: target, name: fileName, size: written || total };
    }

    if (offset > 0) await fsp.truncate(partPath, offset);
    let chunkWritten = 0;
    try {
      if (!res.body) throw new Error('下载响应体为空');
      const source = Readable.fromWeb(res.body);
      source.on('data', chunk => {
        chunkWritten += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ written: offset + chunkWritten, total: totalSize }); } catch { /* ignore */ }
        }
      });
      await pipeline(source, fs.createWriteStream(partPath, { flags: offset === 0 ? 'w' : 'a' }), { signal });
    } catch (error) {
      if (signal?.aborted || offset === 0) await cleanupPartFiles(partPath, statePath);
      else await fsp.truncate(partPath, offset).catch(() => {});
      throw signal?.aborted ? new Error('已取消下载。') : new Error(`下载中断（${error.message || '连接断开'}）。`);
    }
    if (chunkWritten === 0) {
      if (offset === 0) await cleanupPartFiles(partPath, statePath);
      throw new Error('下载中断（服务器返回了空数据块）。');
    }
    offset += chunkWritten;
    refreshedThisChunk = false;
    await fsp.writeFile(statePath, JSON.stringify({ key: resumeKey, size: totalSize, downloaded: offset }), 'utf8');
  }

  await fsp.rm(statePath, { force: true }).catch(() => {});
  await fsp.rename(partPath, target);
  return { path: target, name: fileName, size: offset };
}

module.exports = {
  DEFAULT_SHARE_HOSTS,
  BROWSER_UA,
  DOWNLOAD_UAS,
  KEEP_COOKIES,
  QR_TTL_MS,
  resolveShareHosts,
  parseBaiduJson,
  parseCookieInput,
  loginWithCookie,
  checkCookieAccount,
  createQrClient,
  parseShareInput,
  openShare,
  listShareDir,
  resolveShareDownload,
  downloadShareFile,
  classifyName,
  matchSubtitle,
  selectAutoSubtitles
};
