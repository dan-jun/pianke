'use strict';

// 局域网 Web 版：在同一个进程里把桌面界面和后台能力挂到 HTTP 上，
// 手机连同一个 WiFi 就能用（看笔记、看字幕、点按钮让电脑干活）。
//
// 设计约束（都不是随便定的）：
// 1. 页面和媒体必须是「同源」的：<video>/<img> 带不了自定义请求头，
//    所以令牌走 cookie，API 另外还认 X-Pianke-Token 头，双保险。
// 2. 媒体直接复用主进程那份 serveMedia：它吃 WHATWG Request、吐 Response，
//    这里只要把 IncomingMessage 包成它认的形状，Range/206 就原样成立了。
// 3. 通道默认拒绝：放行清单在 web-policy.cjs，这里只负责执行。
// 4. 局域网里谁都能试端口，所以令牌是唯一防线，必须 24 字节随机。

const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const DEFAULT_PORT = 7621;
const MAX_BODY = 20 * 1024 * 1024;
// 页面会用到的静态文件类型；表里没有的一律不对外给。
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8'
};

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

// 手机要的是「打开就能用」的地址，所以要挑真正的网卡地址：
// 跳过回环、跳过虚拟网卡里那些点不着的（169.254 是自动私有地址）。
//
// 校园网这类环境会开 AP 隔离：同一个 WiFi 下 IPv4 互相访问不了，
// 但 IPv6（CERNET2 那种 2001:da8::/32 全局地址）一般是路由可达的。
// 所以这里两种地址都收，界面上 IPv6 排在后面，IPv4 通了就用 IPv4。
function lanAddresses() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.internal) continue;
      if (item.family === 'IPv4') {
        if (item.address.startsWith('169.254.')) continue;
        found.push({ name, address: item.address, family: 4 });
        continue;
      }
      if (item.family !== 'IPv6' && item.family !== 6) continue;
      const address = String(item.address).split('%')[0];
      // 只留全局单播：链路本地（fe80::）和 ULA（fc00::/7）手机通常打不到。
      if (!/^[23]/.test(address)) continue;
      found.push({ name, address, family: 6 });
    }
  }
  // 家里的私有网段排最前，其次是校园网/运营商给的私有网段，最后才是 IPv6。
  const rank = (address, family) => {
    if (family === 6) return 10;
    if (address.startsWith('192.168.')) return 0;
    if (address.startsWith('10.')) return 1;
    if (address.startsWith('172.')) return 2;
    return 3;
  };
  return found.sort((a, b) => rank(a.address, a.family) - rank(b.address, b.family));
}

// IPv6 地址拼进 URL 必须加方括号，否则冒号会被当成端口分隔符。
function urlHost(item) {
  return item.family === 6 ? '[' + item.address + ']' : item.address;
}

function readCookie(header, key) {
  if (typeof header !== 'string' || !header) return '';
  for (const part of header.split(';')) {
    const cut = part.indexOf('=');
    if (cut === -1) continue;
    if (part.slice(0, cut).trim() !== key) continue;
    return part.slice(cut + 1).trim();
  }
  return '';
}

// 把 Node 的请求包成 serveMedia 认的 WHATWG Request 形状。
function mediaRequest(req, target) {
  return {
    url: target,
    method: req.method,
    headers: {
      get: name => {
        const value = req.headers[String(name).toLowerCase()];
        return Array.isArray(value) ? value.join(', ') : value ?? null;
      }
    }
  };
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体太大了。'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function corsHeaders(req) {
  const origin = String(req?.headers?.origin || '');
  if (/^(?:chrome-extension|moz-extension|extension):\/\/[A-Za-z0-9._-]+$/i.test(origin) ||
      /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Pianke-Token',
      Vary: 'Origin'
    };
  }
  return {};
}

function sendJson(res, status, payload, extraHeaders) {
  // pianke-media:// 只有 Electron 认，网页里换成同源路径。
  // 在序列化结果上做一次替换，而不是深拷贝整棵树——
  // list 一次会带上所有项目的全部字幕，几百兆的深拷贝没必要。
  let text = JSON.stringify(payload);
  if (text.includes('pianke-media://')) text = text.replace(/pianke-media:\/\//g, '/media/');
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

/**
 * @param {object} options
 * @param {string} options.root          应用目录（index.html 所在）
 * @param {Map<string, Function>} options.handlers  通道名 → 处理函数
 * @param {(request: any) => Promise<Response>} options.serveMedia  主进程那份媒体服务
 * @param {(channel: string) => boolean} options.isAllowed
 * @param {(channel: string) => string} options.denyReason
 * @param {number} [options.port]
 */
function createWebServer(options) {
  const {
    root, handlers, serveMedia, isAllowed, denyReason,
    port = DEFAULT_PORT, name = '片刻', token: savedToken = ''
  } = options;
  // 令牌要能跨重启复用：不然电脑一关，手机上存的地址就全失效了。
  // 主进程会把它写进 userData，下次原样传回来。
  const token = typeof savedToken === 'string' && savedToken.length >= 32 ? savedToken : newToken();
  const clients = new Set();
  let server = null;
  let listeningPort = 0;

  function authorized(req) {
    const header = req.headers['x-pianke-token'];
    if (typeof header === 'string' && timingSafeEqual(header, token)) return true;
    return timingSafeEqual(readCookie(req.headers.cookie, 'pianke_token'), token);
  }

  function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
  }

  // 静态文件：只给 root 底下的、且类型表里认识的，防止 ../ 穿越。
  //
  // 用 readFile 而不是 createReadStream：打包后这些文件都在 asar 里，
  // 流式读要在 Electron 的 asar 补丁下走，整读最稳，而这些文件本来也就几十到几百 KB。
  async function serveStatic(req, res, pathname) {
    let relative = decodeURIComponent(pathname);
    if (relative === '/' || relative === '') relative = '/index.html';
    const target = path.resolve(root, '.' + (relative.startsWith('/') ? relative : '/' + relative));
    if (target !== root && !target.startsWith(root + path.sep)) {
      return sendJson(res, 403, { error: '路径不在允许范围内。' });
    }
    const type = STATIC_TYPES[path.extname(target).toLowerCase()];
    if (!type) return sendJson(res, 404, { error: '找不到这个文件。' });
    let stat;
    try { stat = await fsp.stat(target); } catch { return sendJson(res, 404, { error: '找不到这个文件。' }); }
    if (!stat.isFile()) return sendJson(res, 404, { error: '找不到这个文件。' });
    // 开发时改了文件要能立刻看到，所以不缓存。
    const headers = {
      'Content-Type': type,
      'Content-Length': String(stat.size),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      return res.end();
    }
    if (req.method !== 'GET') {
      res.writeHead(405, headers);
      return res.end();
    }
    let body;
    try { body = await fsp.readFile(target); } catch { return sendJson(res, 500, { error: '读取失败。' }); }
    res.writeHead(200, headers);
    res.end(body);
  }

  async function serveMediaRoute(req, res, url) {
    // /media/library/<id>  →  pianke-media://library/<id>
    const host = url.pathname.split('/')[2] || '';
    const rest = url.pathname.split('/').slice(3).join('/');
    if (!host || !rest) return sendJson(res, 404, { error: '媒体地址不完整。' });
    const target = 'pianke-media://' + host + '/' + rest;
    let response;
    try {
      response = await serveMedia(mediaRequest(req, target));
    } catch {
      return sendJson(res, 500, { error: '读取媒体失败。' });
    }
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    headers['Cache-Control'] = 'no-store';
    res.writeHead(response.status, headers);
    if (!response.body || req.method === 'HEAD') return res.end();
    Readable.fromWeb(response.body).pipe(res);
  }

  // 手机端打开页面时会先落到这里，把令牌种成 cookie，
  // 之后 <video>/<img> 这些带不了请求头的请求也能过。
  function serveIndex(req, res, url) {
    const given = url.searchParams.get('t') || '';
    const cookies = [];
    if (given && timingSafeEqual(given, token)) {
      cookies.push('pianke_token=' + token + '; Path=/; SameSite=Strict; Max-Age=31536000');
    } else if (!authorized(req)) {
      // 没令牌不许进页面：局域网里谁都能敲端口，页面本身也别白给。
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(unauthorizedPage());
    }
    return serveFileWithCookies(res, path.join(root, 'index.html'), cookies);
  }

  async function serveFileWithCookies(res, file, cookies) {
    let body;
    try { body = await fsp.readFile(file); } catch { return sendJson(res, 500, { error: '界面文件缺失。' }); }
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store'
    };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    res.writeHead(200, headers);
    res.end(body);
  }

  async function handleDesk(req, res, channel) {
    if (!authorized(req)) return sendJson(res, 401, { error: '令牌无效，请从电脑上重新拿地址。' });
    let args = [];
    if (req.method === 'POST') {
      const raw = await parseBody(req);
      if (raw.trim()) {
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return sendJson(res, 400, { error: '请求体必须是数组。' });
          args = parsed;
        } catch {
          return sendJson(res, 400, { error: '请求体不是合法 JSON。' });
        }
      }
    } else if (req.method !== 'GET') {
      return sendJson(res, 405, { error: '只支持 GET 和 POST。' });
    }
    if (!isAllowed(channel, args)) return sendJson(res, 403, { error: denyReason(channel) });
    const exportArgs = { exportPptx: 2, exportInfographic: 2, exportChart: 2, exportAnim: 2, exportFile: 3 };
    if (Object.prototype.hasOwnProperty.call(exportArgs, channel) && args.length !== exportArgs[channel]) {
      return sendJson(res, 400, { error: '导出参数不完整。' });
    }
    const action = handlers.get(channel);
    if (typeof action !== 'function') return sendJson(res, 404, { error: '「' + channel + '」没有注册。' });
    try {
      const value = await action(...args);
      return sendJson(res, 200, { value });
    } catch (error) {
      return sendJson(res, 200, { error: error?.message || String(error) });
    }
  }

  function serveEvents(req, res) {
    if (!authorized(req)) return sendJson(res, 401, { error: '令牌无效。' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    clients.add(res);
    // 心跳：手机切到后台再回来时，连接可能已经被中间设备掐了。
    const beat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* 连接已经断了 */ }
    }, 25000);
    const drop = () => {
      clearInterval(beat);
      clients.delete(res);
    };
    req.on('close', drop);
    req.on('error', drop);
  }

  function broadcast(event, data) {
    const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data ?? null) + '\n\n';
    for (const client of [...clients]) {
      try { client.write(payload); } catch { clients.delete(client); }
    }
  }

  async function dispatch(req, res) {
    const cors = corsHeaders(req);
    for (const [key, value] of Object.entries(cors)) res.setHeader(key, value);
    if (req.method === 'OPTIONS') {
      if (!cors['Access-Control-Allow-Origin']) return sendJson(res, 403, { error: '不允许的跨域来源。' });
      const extra = {};
      if (String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') {
        extra['Access-Control-Allow-Private-Network'] = 'true';
      }
      res.writeHead(204, { 'Cache-Control': 'no-store', ...extra });
      return res.end();
    }
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { error: '地址不合法。' });
    }
    const pathname = url.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: '只支持 GET。' });
      return serveIndex(req, res, url);
    }
    if (pathname === '/ping') {
      return sendJson(res, 200, { ok: true, name, media: '/media/' });
    }
    if (pathname === '/events') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: '只支持 GET。' });
      return serveEvents(req, res);
    }
    if (pathname.startsWith('/media/')) {
      if (!authorized(req)) return sendJson(res, 401, { error: '令牌无效。' });
      if (!['GET', 'HEAD'].includes(req.method)) return sendJson(res, 405, { error: '只支持 GET。' });
      return serveMediaRoute(req, res, url);
    }
    if (pathname.startsWith('/desk/')) {
      const channel = pathname.slice('/desk/'.length);
      if (!/^[A-Za-z0-9_]+$/.test(channel)) return sendJson(res, 400, { error: '通道名不合法。' });
      return handleDesk(req, res, channel);
    }
    // 其余 GET 当静态资源，但要先有令牌。
    if (!authorized(req)) return sendJson(res, 401, { error: '令牌无效。' });
    if (!['GET', 'HEAD'].includes(req.method)) return sendJson(res, 405, { error: '只支持 GET。' });
    return serveStatic(req, res, pathname);
  }

  // host 传 '::' 时 Windows 默认是双栈（同时收 IPv4 和 IPv6），
  // 这样校园网 AP 隔离了 IPv4 也还有 IPv6 那条路可走。
  function listenOnce(server, wanted, host) {
    return new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve(address && typeof address === 'object' ? address.port : wanted);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(wanted, host);
    });
  }

  // 建一个干净的 server。端口被占时要换 host/端口重试，
  // 而同一个 http.Server 在 listen 失败后再 listen 很容易抛 ERR_SERVER_ALREADY_LISTEN
  // 之类的错误（不是 EADDRINUSE，会直接把整个服务带崩），所以每次重试都新建一个。
  function buildServer() {
    const candidate = http.createServer((req, res) => {
      dispatch(req, res).catch(error => {
        try { sendJson(res, 500, { error: error?.message || '服务器内部错误。' }); } catch { /* 已经回过包了 */ }
      });
    });
    // 手机把界面留在后台时，TCP 连接会被回收得很突然；别让 Node 抛未捕获错误。
    candidate.on('clientError', (_error, socket) => {
      try { socket.destroy(); } catch { /* 已经关了 */ }
    });
    return candidate;
  }

  async function start() {
    // 先试双栈（::，同时收 IPv4/IPv6），退不回去再只收 IPv4。
    // 校园网那类开了 AP 隔离的地方，IPv6 往往是唯一还能互访的路。
    const attempts = [
      ['::', port], ['::', 0],
      ['0.0.0.0', port], ['0.0.0.0', 0]
    ];
    let lastError = null;
    for (const [host, wanted] of attempts) {
      const candidate = buildServer();
      try {
        listeningPort = await listenOnce(candidate, wanted, host);
        server = candidate;
        return listening();
      } catch (error) {
        lastError = error;
        try { candidate.close(); } catch { /* 还没起来 */ }
      }
    }
    throw lastError || new Error('没有可用的监听地址。');
  }

  function listening() {
    const hosts = lanAddresses();
    const urls = hosts.map(item => ({
      name: item.name,
      address: item.address,
      family: item.family,
      url: 'http://' + urlHost(item) + ':' + listeningPort + '/?t=' + token
    }));
    return {
      port: listeningPort,
      token,
      urls,
      // 第一个地址通常是家里那个网段的，给界面一个现成的默认值。
      primary: urls[0] || null,
      ipv6: urls.filter(item => item.family === 6),
      clientCount: clients.size
    };
  }

  function close() {
    for (const client of [...clients]) {
      try { client.end(); } catch { /* 已经断了 */ }
    }
    clients.clear();
    if (server) {
      try { server.close(); } catch { /* 已经关了 */ }
      server = null;
    }
  }

  return { start, close, listening, broadcast, token, get port() { return listeningPort; } };
}

function unauthorizedPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>片刻 · 需要地址里的钥匙</title>
<style>
body { margin: 0; padding: 32px 20px; background: #f4f2eb; color: #22302b;
  font-family: system-ui, -apple-system, "Microsoft YaHei", sans-serif; line-height: 1.7; }
main { max-width: 480px; margin: 0 auto; }
h1 { font-size: 20px; margin: 0 0 12px; }
p { font-size: 14px; color: #4a5a52; }
code { background: #e9e6db; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
</style></head><body><main>
<h1>这个地址少了钥匙</h1>
<p>片刻的局域网版本只接受带令牌的地址。</p>
<p>到电脑上打开「片刻 → 设置 → 手机访问」，用那里显示的完整地址（结尾带 <code>?t=…</code>）再打开一次。</p>
<p>令牌像是密码，别贴到群里。</p>
</main></body></html>`;
}

module.exports = { createWebServer, lanAddresses, newToken, unauthorizedPage, corsHeaders, DEFAULT_PORT };
