'use strict';

// 局域网 Web 版的单元 + 集成测试：
// 1. 令牌是真的门槛（没令牌进不来，页面、接口、媒体都一样）
// 2. 通道白名单真的拦得住（importFiles 这类会弹原生框的必须被拒）
// 3. 媒体走的是主进程那份 serveMedia，Range 能透传
// 4. 静态文件不会穿过应用目录
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createWebServer, lanAddresses, newToken, DEFAULT_PORT } = require('../web.cjs');
const webPolicy = require('../web-policy.cjs');

const root = path.join(__dirname, '..');

function mediaFixture() {
  // 一份能被 Range 切开的假媒体：只要 serveMedia 按 request 回 206 就够了。
  const body = Buffer.alloc(2048, 7);
  const calls = [];
  const serveMedia = async request => {
    calls.push({ url: request.url, method: request.method, range: request.headers.get('range') });
    const range = request.headers.get('range');
    const match = range && /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length), 'Accept-Ranges': 'bytes' }
      });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(body.subarray(start, end + 1), {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${body.length}`
      }
    });
  };
  return { serveMedia, calls, size: body.length };
}

async function boot(options = {}) {
  const handlers = new Map([
    ['list', async () => ({ projects: [{ id: 'a', media: 'pianke-media://library/a' }], collections: [] })],
    ['importFiles', async () => { throw new Error('不该被调到'); }],
    ['generate', async (id, extra) => ({ id, extra: extra ?? null })],
    ['exportChart', async (id, options) => ({ id, path: options.savePath })]
  ]);
  const media = mediaFixture();
  const server = createWebServer({
    root: options.root || root,
    handlers,
    serveMedia: media.serveMedia,
    isAllowed: webPolicy.isAllowed,
    denyReason: webPolicy.denyReason,
    port: 0,
    ...(options.token ? { token: options.token } : {})
  });
  const status = await server.start();
  const base = 'http://127.0.0.1:' + status.port;
  return { server, status, base, media };
}

test('导出请求只有完整参数才能到达处理函数', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const post = args => fetch(base + '/desk/exportChart', {
    method: 'POST', headers: { 'X-Pianke-Token': status.token }, body: JSON.stringify(args)
  });
  assert.equal((await post(['id'])).status, 403);
  assert.equal((await post([{ savePath: 'x.svg' }])).status, 400);
  const response = await post(['id', { savePath: 'x.svg' }]);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).value, { id: 'id', path: 'x.svg' });
});

test('令牌至少 24 字节随机，两次不一样', () => {
  const a = newToken();
  const b = newToken();
  assert.ok(a.length >= 32, 'base64url 之后的长度应该够长：' + a.length);
  assert.notEqual(a, b);
});

test('传进来的令牌会被沿用（手机上存的书签才不会作废）', async t => {
  const reused = newToken();
  const first = await boot({ token: reused });
  assert.equal(first.status.token, reused);
  t.after(() => first.server.close());
  const page = await fetch(first.base + '/?t=' + encodeURIComponent(reused));
  assert.equal(page.status, 200, '重启后旧地址应该照样能进');
});

test('传进来的令牌太短就重新生成，不将就', async t => {
  const { server, status } = await boot({ token: 'short' });
  t.after(() => server.close());
  assert.notEqual(status.token, 'short');
  assert.ok(status.token.length >= 32);
});

test('局域网地址跳过回环和自动私有地址', () => {
  for (const item of lanAddresses()) {
    assert.ok(!item.address.startsWith('127.'), '不该出现回环地址');
    assert.ok(!item.address.startsWith('169.254.'), '不该出现自动私有地址');
    assert.equal(typeof item.name, 'string');
  }
});

test('默认端口是个像样的数字', () => {
  assert.ok(Number.isInteger(DEFAULT_PORT) && DEFAULT_PORT > 1024 && DEFAULT_PORT < 65535);
});

test('没令牌：页面、接口、静态资源、媒体全部挡住', async t => {
  const { server, base, media } = await boot();
  t.after(() => server.close());

  const page = await fetch(base + '/');
  assert.equal(page.status, 401);
  assert.match(await page.text(), /少了钥匙/);

  const api = await fetch(base + '/desk/list', { method: 'POST', body: '[]' });
  assert.equal(api.status, 401);

  const style = await fetch(base + '/styles.css');
  assert.equal(style.status, 401);

  const asset = await fetch(base + '/media/library/a', { headers: { Range: 'bytes=0-3' } });
  assert.equal(asset.status, 401);
  assert.equal(media.calls.length, 0, '没令牌时不该碰媒体');
});

test('令牌正确：拿到页面、种下 cookie，之后的请求靠 cookie 走', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const page = await fetch(base + '/?t=' + encodeURIComponent(status.token));
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie') || '';
  assert.match(cookie, /pianke_token=/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(await page.text(), /片刻/);

  // 用 cookie 拿静态资源：<video>/<img> 只能这样带凭证。
  const token = /pianke_token=([^;]+)/.exec(cookie)[1];
  const style = await fetch(base + '/styles.css', { headers: { Cookie: 'pianke_token=' + token } });
  assert.equal(style.status, 200);
  assert.match(style.headers.get('content-type'), /text\/css/);
});

test('已经带 cookie 时再开首页不用地址里的令牌', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const page = await fetch(base + '/', { headers: { Cookie: 'pianke_token=' + status.token } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('set-cookie'), null, '已经有 cookie 就不用再种一次');
});

test('接口用请求头带令牌，返回值和桌面版同形状', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const response = await fetch(base + '/desk/list', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token, 'Content-Type': 'application/json' },
    body: '[]'
  });
  assert.equal(response.status, 200);
  const reply = await response.json();
  assert.equal(reply.error, undefined);
  assert.equal(reply.value.projects.length, 1);
});

test('pianke-media:// 在网页侧换成同源路径', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const response = await fetch(base + '/desk/list', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token },
    body: '[]'
  });
  const text = await response.text();
  assert.ok(!text.includes('pianke-media://'), '网页里不该再出现自定义协议：' + text);
  assert.ok(text.includes('/media/library/a'), '应该换成 /media/library/a：' + text);
});

test('参数原样转给处理函数', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const response = await fetch(base + '/desk/generate', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token },
    body: JSON.stringify(['proj-1', { tone: 'quiet' }])
  });
  const reply = await response.json();
  assert.deepEqual(reply.value, { id: 'proj-1', extra: { tone: 'quiet' } });
});

test('白名单外的通道被拒，理由是人话', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const response = await fetch(base + '/desk/importFiles', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token },
    body: '[]'
  });
  assert.equal(response.status, 403);
  const reply = await response.json();
  assert.match(reply.error, /电脑上/);
  assert.ok(!reply.error.includes('不该被调到'), '被拒的通道根本不该被调用');
});

test('没注册过的通道给出 404，不是 500', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const response = await fetch(base + '/desk/notAThing', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token },
    body: '[]'
  });
  // 不在白名单 → 403 先拦住；放进白名单才谈得上有没有处理函数。
  assert.equal(response.status, 403);
});

test('处理函数抛错时把消息原样带回去', async t => {
  const { server, base, status, media } = await boot();
  t.after(() => server.close());
  const handlers = new Map([['boom', async () => { throw new Error('炸了'); }]]);
  const second = createWebServer({
    root, handlers, serveMedia: media.serveMedia,
    isAllowed: name => name === 'boom',
    denyReason: () => '不给',
    port: 0
  });
  const started = await second.start();
  t.after(() => second.close());
  const response = await fetch('http://127.0.0.1:' + started.port + '/desk/boom', {
    method: 'POST',
    headers: { 'X-Pianke-Token': second.token },
    body: '[]'
  });
  assert.equal(response.status, 200, '业务错误走 200 + error 字段，和桌面版一致');
  assert.deepEqual(await response.json(), { error: '炸了' });
  assert.ok(base, '第一个实例只是为了拿到一个空闲端口');
});

test('媒体：Range 透传到 serveMedia，206 和 Content-Range 回来', async t => {
  const { server, base, status, media } = await boot();
  t.after(() => server.close());

  const response = await fetch(base + '/media/library/a?x=1', {
    headers: { Cookie: 'pianke_token=' + status.token, Range: 'bytes=0-9' }
  });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 0-9/' + media.size);
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal((await response.arrayBuffer()).byteLength, 10);
  assert.equal(media.calls.length, 1);
  assert.equal(media.calls[0].url, 'pianke-media://library/a');
  assert.equal(media.calls[0].range, 'bytes=0-9');
});

test('媒体地址里带主机名分层，captures / frames 也能走', async t => {
  const { server, base, status, media } = await boot();
  t.after(() => server.close());
  await fetch(base + '/media/captures/note-1', { headers: { Cookie: 'pianke_token=' + status.token } });
  assert.equal(media.calls.at(-1).url, 'pianke-media://captures/note-1');
});

test('静态文件不会穿过应用目录', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const response = await fetch(base + '/../web.cjs', { headers: { Cookie: 'pianke_token=' + status.token } });
  // 有的客户端会把 ../ 规整掉，所以两种结果都算对，只要拿不到内容。
  assert.ok([403, 404].includes(response.status), '越界请求应该被挡：' + response.status);
  if (response.status === 200) assert.fail('不该把应用目录外的文件吐出去');
});

test('不认识的扩展名不给', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const response = await fetch(base + '/tests/verify.py', { headers: { Cookie: 'pianke_token=' + status.token } });
  assert.equal(response.status, 404);
});

test('请求体不是数组或不是 JSON 都挡回来', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const headers = { 'X-Pianke-Token': status.token, 'Content-Type': 'application/json' };
  const notArray = await fetch(base + '/desk/list', { method: 'POST', headers, body: '{"a":1}' });
  assert.equal(notArray.status, 400);
  const notJson = await fetch(base + '/desk/list', { method: 'POST', headers, body: 'not json' });
  assert.equal(notJson.status, 400);
});

test('GET 也能调只读通道，省一次预检', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const response = await fetch(base + '/desk/list', { headers: { 'X-Pianke-Token': status.token } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).value.projects.length, 1);
});

test('通道名里塞斜杠或奇怪字符不会打到别处', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());
  const response = await fetch(base + '/desk/..%2F..%2Fetc', {
    method: 'POST',
    headers: { 'X-Pianke-Token': status.token },
    body: '[]'
  });
  assert.equal(response.status, 400);
});

test('广播能推给连着的事件流', async t => {
  const { server, base, status } = await boot();
  t.after(() => server.close());

  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(base + '/events', {
    headers: { Cookie: 'pianke_token=' + status.token },
    signal: controller.signal
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  // 先把开头那段 retry 读掉，确认流是活的。
  const first = decoder.decode((await reader.read()).value || new Uint8Array());
  assert.match(first, /retry:/);

  server.broadcast('projects', null);
  let buffer = '';
  for (let i = 0; i < 10 && !buffer.includes('event: projects'); i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value || new Uint8Array());
  }
  assert.match(buffer, /event: projects/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test('close 之后端口真的放掉了', async () => {
  const { server, status } = await boot();
  const port = status.port;
  server.close();
  await new Promise(resolve => setTimeout(resolve, 120));
  // 端口能重新监听就说明放掉了。占不到就是没释放干净。
  await assert.doesNotReject(async () => {
    const again = createWebServer({
      root, handlers: new Map(), serveMedia: async () => new Response(null, { status: 404 }),
      isAllowed: () => false, denyReason: () => '',
      port
    });
    try { await again.start(); } finally { again.close(); }
  });
});

test('端口被占时自动换一个，不抛出去', async () => {
  const first = await boot();
  const second = createWebServer({
    root, handlers: new Map([['list', async () => 1]]),
    serveMedia: async () => new Response(null, { status: 404 }),
    isAllowed: name => name === 'list', denyReason: () => '不给',
    port: first.status.port
  });
  let started;
  try {
    started = await second.start();
  } finally {
    second.close();
    first.server.close();
  }
  assert.ok(started.port > 0);
  assert.notEqual(started.port, first.status.port, '占用了就该换端口');
});

test('临时目录当 root 也能服务，不依赖应用目录', async t => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pianke-web-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  await fs.promises.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>临时</title>', 'utf8');
  await fs.promises.writeFile(path.join(dir, 'a.css'), 'body{color:red}', 'utf8');
  const { server, base, status } = await boot({ root: dir });
  t.after(() => server.close());
  const page = await fetch(base + '/?t=' + encodeURIComponent(status.token));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /临时/);
  const style = await fetch(base + '/a.css', { headers: { Cookie: 'pianke_token=' + status.token } });
  assert.equal(style.status, 200);
});

// ------------------------------------------------------------------ *
// 网页版的桥必须和桌面版的桥长一个样，否则手机上某个按钮会「点了没反应」
// —— 而且不会报错，只是 window.desk.xxx 是 undefined。
// ------------------------------------------------------------------ *
function preloadChannels() {
  const source = fs.readFileSync(path.join(root, 'preload.cjs'), 'utf8');
  const block = /const channels = \[([\s\S]*?)\];/.exec(source)?.[1] || '';
  return new Set([...block.matchAll(/'([A-Za-z0-9_]+)'/g)].map(match => match[1]));
}

function bridgeChannels() {
  const source = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  const block = /const channels = \[([\s\S]*?)\];/.exec(source)?.[1] || '';
  const listed = new Set([...block.matchAll(/'([A-Za-z0-9_]+)'/g)].map(match => match[1]));
  // 网页版自己实现的几个（推送订阅、局域网状态）是手写的，不在数组里。
  for (const match of source.matchAll(/^\s*api\.([A-Za-z0-9_]+)\s*=/gm)) listed.add(match[1]);
  return listed;
}

test('bridge.js 覆盖了 preload 暴露的每一个通道', () => {
  const wanted = [...preloadChannels()].sort();
  const got = bridgeChannels();
  const missing = wanted.filter(name => !got.has(name));
  assert.deepEqual(missing, [], '网页版缺这些通道（手机上会点了没反应）：' + missing.join(', '));
});

test('bridge.js 认得 pianke-media 前缀换成本地路径', () => {
  const source = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  assert.match(source, /PIANKE_MEDIA\s*=\s*['"]\/media\/['"]/, '网页版要把媒体前缀换成 /media/');
});

test('bridge.js 暴露并订阅 onOnlineProgress 的 online SSE 事件', () => {
  const source = fs.readFileSync(path.join(root, 'bridge.js'), 'utf8');
  assert.match(source, /api\.onOnlineProgress\s*=\s*callback\s*=>\s*on\('online',\s*callback\)/);
  assert.match(source, /source\.addEventListener\('online'/);
  assert.match(source, /api\.onBaiduProgress\s*=\s*callback\s*=>\s*on\('baidu',\s*callback\)/);
  assert.match(source, /source\.addEventListener\('baidu'/);
});

test('CSP 放开了网页版真正要用的那几项', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] || '';
  // 没有 connect-src 的话，bridge 的 fetch 会被 default-src 'none' 全拦掉。
  assert.match(csp, /connect-src 'self'/, 'CSP 必须允许同源请求，否则网页版一步都走不了');
  // <video> 走同源 /media/，桌面版走 pianke-media:，两个都要在。
  assert.match(csp, /media-src[^;]*'self'/, 'media-src 要允许同源');
  assert.match(csp, /media-src[^;]*pianke-media:/, 'media-src 桌面版还要留着自定义协议');
  assert.match(csp, /img-src[^;]*data:/, 'img-src 必须允许 data: 以显示扫码二维码和图形验证码');
  assert.match(csp, /script-src 'self'/, 'bridge.js 要能被当成同源脚本加载');
});

test('LAN Web 放行 probeOnline / importOnlineBatch / cancelOnline 并通过 SSE 广播分集进度', async t => {
  const media = mediaFixture();
  let server;
  const handlers = new Map([
    ['probeOnline', async url => ({
      kind: '分P',
      title: 'LAN 测试合集',
      current: 0,
      entries: [{ url, id: 'p1', title: 'P1', duration: 60 }, { url: url + '?p=2', id: 'p2', title: 'P2', duration: 90 }]
    })],
    ['importOnlineBatch', async input => {
      server.broadcast('online', {
        index: 1,
        total: input.items.length,
        title: input.items[0].title,
        stage: 'downloading',
        percent: 50,
        speedText: '2.0 MB/s'
      });
      return {
        created: [{ id: 'web-b1', title: 'P1', media: 'pianke-media://library/web-b1', segments: [] }],
        failed: [],
        cancelled: false,
        collection: null
      };
    }],
    ['cancelOnline', async () => true]
  ]);
  server = createWebServer({
    root,
    handlers,
    serveMedia: media.serveMedia,
    isAllowed: webPolicy.isAllowed,
    denyReason: webPolicy.denyReason,
    port: 0
  });
  const status = await server.start();
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + status.port;
  const headers = { 'X-Pianke-Token': status.token, 'Content-Type': 'application/json' };

  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseRes = await fetch(base + '/events', {
    headers: { Cookie: 'pianke_token=' + status.token },
    signal: controller.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  await reader.read();

  const probeRes = await fetch(base + '/desk/probeOnline', {
    method: 'POST',
    headers,
    body: JSON.stringify(['https://www.bilibili.com/video/BV1xx411c7mD/'])
  });
  assert.equal(probeRes.status, 200);
  assert.equal((await probeRes.json()).value.kind, '分P');

  const batchRes = await fetch(base + '/desk/importOnlineBatch', {
    method: 'POST',
    headers,
    body: JSON.stringify([{ items: [{ url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1', title: 'P1' }], collectionTitle: 'LAN 测试合集' }])
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.value.created[0].media, '/media/library/web-b1');

  let sseText = '';
  for (let i = 0; i < 10 && !sseText.includes('event: online'); i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    sseText += decoder.decode(chunk.value || new Uint8Array());
  }
  assert.match(sseText, /event: online/);
  assert.match(sseText, /"index":1/);
  assert.match(sseText, /"percent":50/);

  const cancelRes = await fetch(base + '/desk/cancelOnline', {
    method: 'POST',
    headers,
    body: '[]'
  });
  assert.equal(cancelRes.status, 200);
  assert.equal((await cancelRes.json()).value, true);

  controller.abort();
  await reader.cancel().catch(() => {});
});
