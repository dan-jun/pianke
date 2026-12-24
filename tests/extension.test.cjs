'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWebServer } = require('../web.cjs');
const webPolicy = require('../web-policy.cjs');
const extClient = require('../extension/client.js');

const root = path.join(__dirname, '..');
const extDir = path.join(root, 'extension');

test('extension MV3 manifest and all referenced assets exist and are valid', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.host_permissions.includes('http://127.0.0.1/*'));
  assert.equal(manifest.side_panel?.default_path, 'sidepanel.html');
  assert.equal(manifest.background?.service_worker, 'background.js');
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1);
  const cs = manifest.content_scripts[0];
  assert.ok(cs.matches.includes('https://www.bilibili.com/video/*'));
  assert.ok(cs.matches.includes('https://www.bilibili.com/list/*'));
  assert.ok(cs.matches.includes('https://www.youtube.com/watch*'));
  assert.deepEqual(cs.js, ['client.js', 'content.js']);

  for (const rel of [
    'background.js',
    'client.js',
    'content.js',
    'sidepanel.html',
    'sidepanel.css',
    'sidepanel.js',
    'README.md',
    manifest.icons['16'],
    manifest.icons['48'],
    manifest.icons['128']
  ]) {
    assert.ok(fs.existsSync(path.join(extDir, rel)), 'Missing extension asset: ' + rel);
  }
});

test('extension client parses connection URLs/tokens, classifies pages, and formats SSE packets', () => {
  assert.deepEqual(
    extClient.parseConnectionInput('http://192.168.1.55:7621/?t=abc123token'),
    { baseUrl: 'http://127.0.0.1:7621', port: 7621, token: 'abc123token' }
  );
  assert.deepEqual(
    extClient.parseConnectionInput('http://localhost:8888/?t=xyz'),
    { baseUrl: 'http://localhost:8888', port: 8888, token: 'xyz' }
  );
  assert.deepEqual(
    extClient.parseConnectionInput('raw-token-only', 7622),
    { baseUrl: 'http://127.0.0.1:7622', port: 7622, token: 'raw-token-only' }
  );

  assert.equal(extClient.classifyPageUrl('https://www.bilibili.com/video/BV1xx411c7mD').isBilibili, true);
  assert.equal(extClient.classifyPageUrl('https://www.youtube.com/watch?v=123').kind, 'video');
  assert.equal(extClient.classifyPageUrl('https://www.xiaoyuzhoufm.com/episode/65a1b2').kind, 'podcast');
  assert.equal(extClient.classifyPageUrl('https://cdn.example.com/show.m4a').kind, 'podcast');
  assert.equal(extClient.classifyPageUrl('https://mp.weixin.qq.com/s/abcdef').kind, 'article');
  assert.equal(extClient.classifyPageUrl('chrome://extensions').kind, 'unsupported');

  const onlineMsg = extClient.formatSseEvent('online', { stage: 'downloading', percent: 64.6, speedText: '3.2 MB/s' });
  assert.equal(onlineMsg.text, '正在下载 65% · 3.2 MB/s');
  assert.equal(onlineMsg.percent, 65);

  const packets = [];
  const rest = extClient.parseSseBuffer('event: online\ndata: {"percent":50}\n\n: ping\n\nevent: projects\ndata: null\n\npartial', p => packets.push(p));
  assert.equal(rest, 'partial');
  assert.equal(packets.length, 2);
  assert.deepEqual(packets[0], { event: 'online', data: { percent: 50 } });
  assert.deepEqual(packets[1], { event: 'projects', data: null });
});

test('web.cjs CORS + SSE + HTTP RPC integration works for Chrome/Edge extension and blocks evil origins', async t => {
  const createdProjects = [];
  let server;
  const handlers = new Map([
    ['lanStatus', async () => ({ enabled: true, port: server.port, urls: [] })],
    ['importTextProject', async input => {
      const proj = { id: 'ext-1', title: input.title, sourceType: input.sourceType || 'webpage', segments: [{ id: 's1', start: 0, end: 1, text: input.text }] };
      createdProjects.push(proj);
      server.broadcast('online', { stage: 'downloading', percent: 100, status: 'finished' });
      server.broadcast('projects', null);
      return proj;
    }],
    ['summarizeWeb', async input => ({ title: input.title || '网页', markdown: '# ' + (input.title || '网页') + '\n\n' + input.text })]
  ]);
  server = createWebServer({
    root,
    handlers,
    serveMedia: async () => new Response(null, { status: 404 }),
    isAllowed: webPolicy.isAllowed,
    denyReason: webPolicy.denyReason,
    port: 0
  });
  const status = await server.start();
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${status.port}`;

  // CORS preflight allows Chrome and Edge extension origins, blocks evil external origins
  for (const goodOrigin of ['chrome-extension://abcdefghijklmnop', 'extension://edgeextensionid', 'http://127.0.0.1:7621']) {
    const preflight = await fetch(baseUrl + '/desk/importTextProject', {
      method: 'OPTIONS',
      headers: { Origin: goodOrigin }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), goodOrigin);
  }
  const badOrigin = await fetch(baseUrl + '/desk/list', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get('access-control-allow-origin'), null);

  // Extension client streams SSE + invokes importTextProject + summarizeWeb
  const client = extClient.createPiankeClient({ baseUrl, token: status.token });
  const ping = await client.ping();
  assert.equal(ping.ok, true);

  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const seenEvents = [];
  const ssePromise = client.streamEvents({
    signal: sseAbort.signal,
    onEvent: pkt => {
      seenEvents.push(pkt);
      if (seenEvents.length >= 2) sseAbort.abort();
    }
  });
  // Give SSE connection a moment to register
  await new Promise(resolve => setTimeout(resolve, 40));

  const imported = await client.invoke('importTextProject', {
    title: '需登录公众号文章',
    url: 'https://mp.weixin.qq.com/s/test123',
    text: '第一段核心观点。\n\n第二段技术细节。'
  });
  assert.equal(imported.id, 'ext-1');
  assert.equal(createdProjects.length, 1);

  const summary = await client.invoke('summarizeWeb', {
    url: 'https://mp.weixin.qq.com/s/test123',
    title: '需登录公众号文章',
    text: '第一段核心观点。\n\n第二段技术细节。'
  });
  assert.match(summary.markdown, /需登录公众号文章/);

  await ssePromise;
  assert.ok(seenEvents.some(e => e.event === 'online'));
  assert.ok(seenEvents.some(e => e.event === 'projects'));
});

test('extension client streamEvents reports HTTP/network errors via onError and handles PNA preflight', async t => {
  let seenErr = null;
  const badClient = extClient.createPiankeClient({
    baseUrl: 'http://127.0.0.1:7621',
    token: 'test-token-123',
    fetchImpl: async () => new Response('unauthorized', { status: 401 })
  });
  await badClient.streamEvents({
    onError: err => { seenErr = err; }
  });
  assert.match(seenErr?.message || '', /401|鉴权/);

  const netClient = extClient.createPiankeClient({
    baseUrl: 'http://127.0.0.1:7621',
    token: 'test-token-123',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  let netErr = null;
  await netClient.streamEvents({
    onError: err => { netErr = err; }
  });
  assert.match(netErr?.message || '', /ECONNREFUSED/);

  // Private Network Access preflight allowed only for trusted extension/loopback origins
  const server = createWebServer({
    root,
    handlers: new Map(),
    serveMedia: async () => new Response(null, { status: 404 }),
    isAllowed: webPolicy.isAllowed,
    denyReason: webPolicy.denyReason,
    port: 0
  });
  const status = await server.start();
  t.after(() => server.close());
  const pnaOk = await fetch(`http://127.0.0.1:${status.port}/desk/list`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'chrome-extension://abcdefghijklmnop',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(pnaOk.status, 204);
  assert.equal(pnaOk.headers.get('access-control-allow-private-network'), 'true');
});

test('sidepanel DOM extraction preserves paragraph line breaks on WeChat-style articles and routes podcast tabs to importPodcast', async t => {
  const { JSDOM } = require('jsdom');
  const sidepanelHtml = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const sidepanelJs = fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8');
  const invoked = [];
  let executedFunc = null;

  const dom = new JSDOM(sidepanelHtml, {
    url: 'chrome-extension://testext/sidepanel.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        tabs: {
          query: async () => [{ id: 7, url: 'https://cdn.example.com/talk.m4a', title: 'Direct Podcast' }],
          onActivated: { addListener() {} },
          onUpdated: { addListener() {} },
          create() {}
        },
        scripting: {
          executeScript: async ({ func }) => {
            executedFunc = func;
            const docDom = new JSDOM(`<!doctype html><html><head><title>公众号测试文章</title></head><body>
              <nav>导航菜单不要</nav>
              <div id="js_content">
                <p>第一段<b>加粗词</b>后面有 <i>斜体</i>。</p>
                <p>第二段继续说明技术细节，长度足够超过八十字用来验证提取结果不会丢换行。</p>
                <pre>line1\nline2</pre>
                <script>window.evil = 1;</script>
              </div>
              <footer>版权声明不要</footer>
            </body></html>`, { url: 'https://mp.weixin.qq.com/s/test', runScripts: 'dangerously' });
            try {
              return [{ result: docDom.window.eval('(' + func.toString() + ')()') }];
            } finally {
              docDom.window.close();
            }
          }
        }
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/ping')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (String(url).endsWith('/events')) return new Response('', { status: 401 });
        const ch = decodeURIComponent(String(url).split('/desk/')[1]);
        const args = JSON.parse(init.body || '[]');
        invoked.push({ ch, args });
        if (ch === 'lanStatus') return new Response(JSON.stringify({ value: { enabled: true } }), { status: 200 });
        if (ch === 'importPodcast') return new Response(JSON.stringify({ value: { id: 'pod-1', title: 'Direct Podcast' } }), { status: 200 });
        if (ch === 'importTextProject') return new Response(JSON.stringify({ value: { id: 'txt-1', title: '公众号测试文章', segments: [{ id: '1' }, { id: '2' }] } }), { status: 200 });
        return new Response(JSON.stringify({ value: {} }), { status: 200 });
      };
    }
  });
  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const s = dom.window.document.createElement('script');
  s.textContent = sidepanelJs;
  dom.window.document.body.append(s);
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 25));

  const { document } = dom.window;
  document.getElementById('conn-input').value = 'http://127.0.0.1:7621/?t=tok-12345678901234567890';
  document.getElementById('conn-save').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(document.getElementById('conn-badge').textContent, '已连接', document.getElementById('conn-hint').textContent);

  // Direct .m4a podcast tab hides subtitles-only toggle and calls importPodcast
  assert.equal(document.getElementById('subs-only-row').hidden, true);
  document.getElementById('import-media-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(invoked.some(c => c.ch === 'importPodcast' && c.args[0]?.url === 'https://cdn.example.com/talk.m4a'), JSON.stringify({ invoked, log: document.getElementById('log-list').textContent }));

  // Push DOM text preserves paragraph line breaks and strips nav/script/footer
  document.getElementById('push-dom-project').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(typeof executedFunc === 'function');
  const pushed = invoked.find(c => c.ch === 'importTextProject')?.args[0];
  assert.ok(pushed);
  assert.match(pushed.text, /第一段加粗词后面有 斜体。\n第二段继续说明技术细节/);
  assert.match(pushed.text, /line1\nline2/);
  assert.doesNotMatch(pushed.text, /导航菜单不要|window\.evil|版权声明不要/);
});

test('extension client parses [MM:SS] / [HH:MM:SS] timestamps and seeks active <video>', () => {
  const { JSDOM } = require('jsdom');
  assert.equal(extClient.parseTimestampToSeconds('01:23'), 83);
  assert.equal(extClient.parseTimestampToSeconds('[1:02:03]'), 3723);
  assert.equal(extClient.parseTimestampToSeconds('00:00'), 0);
  assert.equal(extClient.parseTimestampToSeconds('01:75'), null);
  assert.equal(extClient.parseTimestampToSeconds('bad'), null);

  const tokens = extClient.splitTextWithTimestamps('开头 [00:15] 讲重点，后面 [01:02:05] 总结。[01:99] 无效');
  assert.deepEqual(tokens, [
    { type: 'text', text: '开头 ' },
    { type: 'timestamp', raw: '[00:15]', label: '00:15', seconds: 15 },
    { type: 'text', text: ' 讲重点，后面 ' },
    { type: 'timestamp', raw: '[01:02:05]', label: '01:02:05', seconds: 3725 },
    { type: 'text', text: ' 总结。[01:99] 无效' }
  ]);

  const dom = new JSDOM(`<!doctype html><html><body><video id="v1"></video><video id="v2"></video></body></html>`);
  const v1 = dom.window.document.getElementById('v1');
  const v2 = dom.window.document.getElementById('v2');
  Object.defineProperty(v2, 'readyState', { value: 4 });
  let played = 0;
  v1.play = async () => {};
  v2.play = async () => { played += 1; };

  assert.equal(extClient.seekVideoElement(125, dom.window.document), true);
  assert.equal(v2.currentTime, 125);
  assert.equal(played, 1);
  assert.equal(extClient.seekVideoElement(-5, dom.window.document), false);
  dom.window.close();
});

test('background.js proxies HTTP RPC + SSE to loopback Pianke server and blocks non-loopback targets', async () => {
  const extBg = require('../extension/background.js');
  const createdTabs = [];
  let aborted = false;

  const proxy = extBg.createBackgroundProxy({
    chromeApi: {
      tabs: { create: async opts => { createdTabs.push(opts.url); } }
    },
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith('/ping')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (String(url).includes('/desk/')) {
        assert.equal(init.headers['X-Pianke-Token'], 'tok-abc');
        return new Response(JSON.stringify({ value: { id: 'p1', title: 'Test' } }), { status: 200 });
      }
      if (String(url).endsWith('/events')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('event: generate\ndata: {"phase":"content","contentChars":42}\n\n'));
            init.signal?.addEventListener?.('abort', () => {
              aborted = true;
              try { controller.close(); } catch { /* ignore */ }
            });
          }
        });
        return new Response(stream, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }
  });

  // Blocks non-loopback SSRF attempts
  const evilPing = await proxy.handleMessage({ type: 'pianke:ping', baseUrl: 'https://evil.example' });
  assert.equal(evilPing.ok, false);
  const evilTab = await proxy.handleMessage({ type: 'pianke:open-tab', url: 'https://evil.example' });
  assert.equal(evilTab.ok, false);

  // Proxies valid loopback ping, invoke, and open-tab
  const okPing = await proxy.handleMessage({ type: 'pianke:ping', baseUrl: 'http://127.0.0.1:7621' });
  assert.equal(okPing.ok, true);
  const okInvoke = await proxy.handleMessage({
    type: 'pianke:invoke',
    baseUrl: 'http://127.0.0.1:7621',
    token: 'tok-abc',
    channel: 'importOnline',
    args: [{ url: 'https://www.bilibili.com/video/BV1test', subtitlesOnly: true }]
  });
  assert.equal(okInvoke.ok, true);
  assert.equal(okInvoke.value.id, 'p1');
  const okTab = await proxy.handleMessage({ type: 'pianke:open-tab', url: 'http://127.0.0.1:7621/?t=tok-abc' });
  assert.equal(okTab.ok, true);
  assert.deepEqual(createdTabs, ['http://127.0.0.1:7621/?t=tok-abc']);

  // Proxies SSE port and aborts on disconnect
  const portMessages = [];
  let onMsg = null;
  let onDisc = null;
  proxy.handlePortConnect({
    name: 'pianke-sse',
    postMessage: msg => portMessages.push(msg),
    onMessage: { addListener: fn => { onMsg = fn; } },
    onDisconnect: { addListener: fn => { onDisc = fn; } }
  });
  const streamDone = onMsg({ type: 'start', baseUrl: 'http://127.0.0.1:7621', token: 'tok-abc' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(portMessages.some(m => m.type === 'open'));
  assert.ok(portMessages.some(m => m.type === 'event' && m.event === 'generate' && m.data?.contentChars === 42));
  onDisc();
  await streamDone;
  assert.equal(aborted, true);
});

test('content.js mounts Shadow DOM floating widget, runs one-click subtitle->summary, and seeks <video> on chip click', async t => {
  const { JSDOM } = require('jsdom');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const contentJs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
  const rpcCalls = [];
  const stored = {};

  const dom = new JSDOM(`<!doctype html><html><head><title>测试视频 - 哔哩哔哩</title></head><body><video id="player"></video></body></html>`, {
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: {
            get: async key => ({ [key]: stored[key] }),
            set: async obj => { Object.assign(stored, obj); }
          },
          onChanged: { addListener() {} }
        },
        runtime: {
          sendMessage: (msg, cb) => {
            if (msg.type === 'pianke:ping') return cb({ ok: true, data: { ok: true } });
            if (msg.type === 'pianke:invoke') {
              rpcCalls.push({ channel: msg.channel, args: msg.args });
              if (msg.channel === 'lanStatus') return cb({ ok: true, value: { enabled: true } });
              if (msg.channel === 'importOnline') {
                return cb({ ok: true, value: { id: 'proj-99', title: '测试视频', subtitlesOnly: true, segments: [{ id: 's1', start: 0, end: 5, text: '你好' }] } });
              }
              if (msg.channel === 'generate') {
                return cb({ ok: true, value: { id: 'proj-99', notes: { text: '### 核心要点\n- [01:30] 重点推导' } } });
              }
            }
            cb({ ok: false, error: 'unknown' });
          },
          connect: () => ({
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage() {},
            disconnect() {}
          })
        }
      };
    }
  });
  t.after(() => dom.window.close());

  const video = dom.window.document.getElementById('player');
  Object.defineProperty(video, 'readyState', { value: 4 });
  let videoPlayed = 0;
  video.play = async () => { videoPlayed += 1; };

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const fScript = dom.window.document.createElement('script');
  fScript.textContent = contentJs;
  dom.window.document.body.append(fScript);
  await new Promise(resolve => setTimeout(resolve, 25));

  const host = dom.window.document.getElementById('pianke-floating-root');
  assert.ok(host && host.shadowRoot, 'Should mount isolated Shadow DOM root');
  t.after(() => { host?.cleanup?.(); });
  const sr = host.shadowRoot;
  sr.getElementById('pk-trigger').click();
  assert.equal(sr.getElementById('pk-panel').hidden, false);

  sr.getElementById('pk-conn-input').value = 'http://127.0.0.1:7621/?t=tok-floating-123456';
  sr.getElementById('pk-conn-save').click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sr.getElementById('pk-conn-badge').textContent, '已连接');
  assert.ok(stored.pianke_ext_connection?.rawInput?.includes('tok-floating-123456'));

  sr.getElementById('pk-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(rpcCalls.some(c => c.channel === 'importOnline' && c.args[0]?.subtitlesOnly === true));
  assert.ok(rpcCalls.some(c => c.channel === 'generate' && c.args[0] === 'proj-99'));
  const chip = sr.querySelector('.pk-ts-chip');
  assert.ok(chip, 'Should render clickable timestamp chip');
  assert.equal(chip.textContent, '01:30');
  chip.click();
  assert.equal(video.currentTime, 90);
  assert.equal(videoPlayed, 1);
});

test('sidepanel quick-summary-btn runs subtitlesOnly -> generate and renders clickable timestamp chips', async t => {
  const { JSDOM } = require('jsdom');
  const sidepanelHtml = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const sidepanelJs = fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8');
  const invoked = [];
  let seekedSeconds = null;

  const dom = new JSDOM(sidepanelHtml, {
    url: 'chrome-extension://testext/sidepanel.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        tabs: {
          query: async () => [{ id: 12, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'YouTube Demo' }],
          onActivated: { addListener() {} },
          onUpdated: { addListener() {} },
          create() {}
        },
        scripting: {
          executeScript: async ({ args }) => {
            seekedSeconds = args?.[0] ?? null;
            return [{ result: true }];
          }
        }
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/ping')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (String(url).endsWith('/events')) return new Response('', { status: 401 });
        const ch = decodeURIComponent(String(url).split('/desk/')[1]);
        const args = JSON.parse(init.body || '[]');
        invoked.push({ ch, args });
        if (ch === 'lanStatus') return new Response(JSON.stringify({ value: { enabled: true } }), { status: 200 });
        if (ch === 'importOnline') return new Response(JSON.stringify({ value: { id: 'yt-1', title: 'YouTube Demo', subtitlesOnly: true } }), { status: 200 });
        if (ch === 'generate') return new Response(JSON.stringify({ value: { id: 'yt-1', notes: { text: '要点 [02:15] 结论' } } }), { status: 200 });
        return new Response(JSON.stringify({ value: {} }), { status: 200 });
      };
    }
  });
  t.after(() => dom.window.close());

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const s = dom.window.document.createElement('script');
  s.textContent = sidepanelJs;
  dom.window.document.body.append(s);
  await new Promise(resolve => setTimeout(resolve, 25));

  const { document } = dom.window;
  document.getElementById('conn-input').value = 'http://127.0.0.1:7621/?t=tok-sidepanel-123456';
  document.getElementById('conn-save').click();
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(document.getElementById('quick-summary-btn').hidden, false);
  document.getElementById('quick-summary-btn').click();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(invoked.some(c => c.ch === 'importOnline' && c.args[0]?.subtitlesOnly === true));
  assert.ok(invoked.some(c => c.ch === 'generate' && c.args[0] === 'yt-1'));
  const chip = document.querySelector('#result-output .ts-chip');
  assert.ok(chip);
  assert.equal(chip.textContent, '02:15');
  chip.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(seekedSeconds, 135);
});

test('content.js discards stale summary on SPA navigation and guards against empty segments', async t => {
  const { JSDOM } = require('jsdom');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const contentJs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
  let resolveGenerate = null;
  let generateCalls = 0;

  const dom = new JSDOM(`<!doctype html><html><head><title>Video A - YouTube</title></head><body><video id="v"></video></body></html>`, {
    url: 'https://www.youtube.com/watch?v=videoA',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: { get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-spa-123456', port: 7621 } }), set: async () => {} },
          onChanged: { addListener() {} }
        },
        runtime: {
          sendMessage: (msg, cb) => {
            if (msg.type === 'pianke:ping') return cb({ ok: true, data: { ok: true } });
            if (msg.type === 'pianke:invoke') {
              if (msg.channel === 'lanStatus') return cb({ ok: true, value: { enabled: true } });
              if (msg.channel === 'importOnline') {
                if (msg.args[0]?.url?.includes('videoB')) {
                  return cb({ ok: true, value: { id: 'pB', title: 'Video B', segments: [] } });
                }
                return cb({ ok: true, value: { id: 'pA', title: 'Video A', segments: [{ id: 's1', start: 0, end: 2, text: 'hi' }] } });
              }
              if (msg.channel === 'generate') {
                generateCalls += 1;
                resolveGenerate = () => cb({ ok: true, value: { id: 'pA', notes: { text: 'Stale [00:10] summary' } } });
                return;
              }
            }
            cb({ ok: false, error: 'unknown' });
          },
          connect: () => ({
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage() {},
            disconnect() {}
          })
        }
      };
    }
  });
  t.after(() => dom.window.close());

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const fScript = dom.window.document.createElement('script');
  fScript.textContent = contentJs;
  dom.window.document.body.append(fScript);
  await new Promise(resolve => setTimeout(resolve, 40));

  const host = dom.window.document.getElementById('pianke-floating-root');
  t.after(() => { host?.cleanup?.(); });
  const sr = host.shadowRoot;
  sr.getElementById('pk-trigger').click();

  // Start summary on Video A, then navigate SPA to Video B before generate resolves
  sr.getElementById('pk-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(generateCalls, 1);

  dom.reconfigure({ url: 'https://www.youtube.com/watch?v=videoB' });
  dom.window.dispatchEvent(new dom.window.Event('yt-navigate-finish'));
  resolveGenerate();
  await new Promise(resolve => setTimeout(resolve, 25));

  // Stale summary from Video A must NOT appear on Video B
  assert.equal(sr.getElementById('pk-summary-card').hidden, true);
  assert.equal(sr.getElementById('pk-summary-output').textContent, '');

  // Empty segments on Video B must NOT call generate
  sr.getElementById('pk-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(generateCalls, 1);
  assert.match(sr.getElementById('pk-status-hint').textContent, /未提取到可用字幕/);
});

test('extension client parseBatchUrls extracts unique valid HTTPS video URLs', () => {
  assert.deepEqual(extClient.parseBatchUrls(''), []);
  const text = `
    1. https://www.bilibili.com/video/BV1xx411c7mD?p=1，
    2. https://www.youtube.com/watch?v=dQw4w9WgXcQ
    重复 https://www.bilibili.com/video/BV1xx411c7mD?p=1
    不支持 https://evil.example/watch?v=1
    不安全 http://www.youtube.com/watch?v=2
    带端口 https://www.youtube.com:8443/watch?v=3
    短链 https://b23.tv/XyZ789！
  `;
  assert.deepEqual(extClient.parseBatchUrls(text), [
    'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://b23.tv/XyZ789'
  ]);
});

test('content.js probes Bilibili multi-P collection, runs batch subtitle->summary with episode switcher and seeks <video>', async t => {
  const { JSDOM } = require('jsdom');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const contentJs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
  const rpcCalls = [];

  const dom = new JSDOM(`<!doctype html><html><head><title>合集课程 - 哔哩哔哩</title></head><body><video id="bili-player"></video></body></html>`, {
    url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: { get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-bili-batch-123', port: 7621 } }), set: async () => {} },
          onChanged: { addListener() {} }
        },
        runtime: {
          sendMessage: (msg, cb) => {
            if (msg.type === 'pianke:ping') return cb({ ok: true, data: { ok: true } });
            if (msg.type === 'pianke:invoke') {
              rpcCalls.push({ channel: msg.channel, args: msg.args });
              if (msg.channel === 'lanStatus') return cb({ ok: true, value: { enabled: true } });
              if (msg.channel === 'probeOnline') {
                return cb({
                  ok: true,
                  value: {
                    kind: '分P',
                    title: '线性代数合集',
                    current: 1,
                    entries: [
                      { url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1', title: 'P1 向量空间' },
                      { url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2', title: 'P2 矩阵乘法' },
                      { url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=3', title: 'P3 无字幕集' }
                    ]
                  }
                });
              }
              if (msg.channel === 'importOnlineBatch') {
                return cb({
                  ok: true,
                  value: {
                    created: [
                      { id: 'p1', title: 'P1 向量空间', segments: [{ id: 's1', start: 0, end: 3, text: 'a' }] },
                      { id: 'p2', title: 'P2 矩阵乘法', segments: [{ id: 's2', start: 0, end: 3, text: 'b' }] },
                      { id: 'p3', title: 'P3 无字幕集', segments: [] }
                    ],
                    failed: []
                  }
                });
              }
              if (msg.channel === 'generate') {
                const pid = msg.args[0];
                const text = pid === 'p1' ? '第一集总结 [00:45] 向量' : '第二集总结 [01:20] 矩阵';
                return cb({ ok: true, value: { id: pid, notes: { text } } });
              }
            }
            cb({ ok: false, error: 'unknown' });
          },
          connect: () => ({
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage() {},
            disconnect() {}
          })
        }
      };
    }
  });
  t.after(() => dom.window.close());

  const video = dom.window.document.getElementById('bili-player');
  Object.defineProperty(video, 'readyState', { value: 4 });
  video.play = async () => {};

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const fScript = dom.window.document.createElement('script');
  fScript.textContent = contentJs;
  dom.window.document.body.append(fScript);
  await new Promise(resolve => setTimeout(resolve, 40));

  const host = dom.window.document.getElementById('pianke-floating-root');
  t.after(() => { host?.cleanup?.(); });
  const sr = host.shadowRoot;
  sr.getElementById('pk-trigger').click();

  const probeBtn = sr.getElementById('pk-probe-btn');
  assert.equal(probeBtn.hidden, false, 'B站视频页应显示选集批量按钮');
  probeBtn.click();
  await new Promise(resolve => setTimeout(resolve, 35));

  assert.equal(sr.getElementById('pk-collection-box').hidden, false);
  const boxes = [...sr.querySelectorAll('#pk-collection-list input[type="checkbox"]')];
  assert.equal(boxes.length, 3);
  assert.equal(boxes[1].checked, true, '当前集 P2 应默认勾选');
  assert.equal(boxes[0].checked, false);

  sr.getElementById('pk-col-all').click();
  assert.ok(boxes.every(b => b.checked));

  sr.getElementById('pk-col-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 60));

  const batchCall = rpcCalls.find(c => c.channel === 'importOnlineBatch');
  assert.ok(batchCall);
  assert.equal(batchCall.args[0].subtitlesOnly, true);
  assert.equal(batchCall.args[0].collectionTitle, '线性代数合集');
  assert.equal(batchCall.args[0].items.length, 3);

  const genCalls = rpcCalls.filter(c => c.channel === 'generate').map(c => c.args[0]);
  assert.deepEqual(genCalls, ['p1', 'p2'], '空字幕项目 P3 不应触发 generate');

  const tabs = [...sr.querySelectorAll('#pk-summary-tabs .pk-ep-tab')];
  assert.equal(tabs.length, 2);
  assert.match(sr.getElementById('pk-summary-output').textContent, /第一集总结/);
  tabs[1].click();
  assert.match(sr.getElementById('pk-summary-output').textContent, /第二集总结/);
  const chip = sr.querySelector('#pk-summary-output .pk-ts-chip');
  assert.equal(chip.textContent, '01:20');
  chip.click();
  assert.equal(video.currentTime, 80);

  // 批量导入完整视频
  sr.getElementById('pk-col-full-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  const fullBatch = rpcCalls.filter(c => c.channel === 'importOnlineBatch').at(-1);
  assert.equal(fullBatch.args[0].subtitlesOnly, false);

  // 批量总结中途取消：第 1 集完成后点击取消，不再触发第 2 集且保留第 1 集总结并提示已取消
  let resolveSecondGen;
  const origSend = dom.window.chrome.runtime.sendMessage;
  dom.window.chrome.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'pianke:invoke' && msg.channel === 'generate' && msg.args[0] === 'p2') {
      resolveSecondGen = () => cb({ ok: true, value: { id: 'p2', notes: { text: '第二集总结' } } });
      sr.getElementById('pk-cancel-btn').click();
      return;
    }
    origSend(msg, cb);
  };
  sr.getElementById('pk-col-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 35));
  resolveSecondGen?.();
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.match(sr.getElementById('pk-progress-text').textContent, /已取消/);
  assert.match(sr.getElementById('pk-summary-output').textContent, /第一集总结/);
});

test('sidepanel supports multi-URL batch paste + auto-summarize and collection batch summary', async t => {
  const { JSDOM } = require('jsdom');
  const sidepanelHtml = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const sidepanelJs = fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8');
  const invoked = [];

  const dom = new JSDOM(sidepanelHtml, {
    url: 'chrome-extension://testext/sidepanel.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: { local: { get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-sp-batch-123456', port: 7621 } }), set: async () => {} } },
        tabs: {
          query: async () => [{ id: 15, url: 'https://www.bilibili.com/video/BV1xx411c7mD', title: 'Bili Series' }],
          onActivated: { addListener() {} },
          onUpdated: { addListener() {} },
          create() {}
        },
        scripting: { executeScript: async () => [{ result: true }] }
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/ping')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (String(url).endsWith('/events')) return new Response('', { status: 401 });
        const ch = decodeURIComponent(String(url).split('/desk/')[1]);
        const args = JSON.parse(init.body || '[]');
        invoked.push({ ch, args });
        if (ch === 'lanStatus') return new Response(JSON.stringify({ value: { enabled: true } }), { status: 200 });
        if (ch === 'probeOnline') {
          return new Response(JSON.stringify({
            value: {
              kind: '合集',
              title: 'B站合集',
              current: 0,
              entries: [
                { url: 'https://www.bilibili.com/video/BV1aa411c7m1', title: '第1集' },
                { url: 'https://www.bilibili.com/video/BV1aa411c7m2', title: '第2集' }
              ]
            }
          }), { status: 200 });
        }
        if (ch === 'importOnlineBatch') {
          const items = args[0]?.items || [];
          return new Response(JSON.stringify({
            value: {
              created: items.map((it, idx) => ({
                id: `b-${idx + 1}`,
                title: it.title || `视频${idx + 1}`,
                segments: [{ id: 's1', start: 0, end: 2, text: 'ok' }]
              })),
              failed: []
            }
          }), { status: 200 });
        }
        if (ch === 'generate') {
          const pid = args[0];
          return new Response(JSON.stringify({ value: { id: pid, notes: { text: `总结 ${pid} [00:30] 重点` } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ value: {} }), { status: 200 });
      };
    }
  });
  t.after(() => dom.window.close());

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const s = dom.window.document.createElement('script');
  s.textContent = sidepanelJs;
  dom.window.document.body.append(s);
  await new Promise(resolve => setTimeout(resolve, 45));

  const { document } = dom.window;
  // 1) Multi-URL batch paste + auto-summarize
  const textarea = document.getElementById('batch-urls-input');
  textarea.value = 'https://www.bilibili.com/video/BV1aa411c7m1\nhttps://www.youtube.com/watch?v=abc12345';
  textarea.dispatchEvent(new dom.window.Event('input'));
  assert.match(document.getElementById('batch-url-count').textContent, /2 个/);
  document.getElementById('batch-auto-summary').checked = true;
  document.getElementById('batch-paste-btn').click();
  await new Promise(resolve => setTimeout(resolve, 60));

  const pasteBatch = invoked.find(c => c.ch === 'importOnlineBatch');
  assert.ok(pasteBatch);
  assert.equal(pasteBatch.args[0].items.length, 2);
  assert.equal(pasteBatch.args[0].subtitlesOnly, true);
  assert.equal(pasteBatch.args[0].collectionTitle, '批量导入');
  const epTabs = [...document.querySelectorAll('#result-ep-tabs .ep-tab')];
  assert.equal(epTabs.length, 2);
  assert.match(document.getElementById('result-output').textContent, /总结 b-1/);
  epTabs[1].click();
  assert.match(document.getElementById('result-output').textContent, /总结 b-2/);

  // 2) Collection probe -> #col-quick-summary
  document.getElementById('import-media-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(document.getElementById('collection-box').hidden, false);
  document.getElementById('col-all').click();
  document.getElementById('col-quick-summary').click();
  await new Promise(resolve => setTimeout(resolve, 60));
  const colBatch = invoked.filter(c => c.ch === 'importOnlineBatch').at(-1);
  assert.equal(colBatch.args[0].collectionTitle, 'B站合集');
  assert.equal(colBatch.args[0].subtitlesOnly, true);
});

test('content.js and sidepanel.js switch between ugc_season, altPages, and expandedEntries views', async t => {
  const { JSDOM } = require('jsdom');
  const richProbe = {
    kind: '合集',
    title: '信号合集',
    current: 0,
    entries: [
      { url: 'https://www.bilibili.com/video/BV1xx411c7m1/', id: 'BV1xx411c7m1', title: '第1讲' },
      { url: 'https://www.bilibili.com/video/BV1xx411c7m2/', id: 'BV1xx411c7m2', title: '第2讲' }
    ],
    altPages: {
      kind: '分P',
      title: '信号速成精讲课 (1/8)',
      current: 1,
      entries: Array.from({ length: 52 }, (_, i) => ({
        url: `https://www.bilibili.com/video/BV1xx411c7m1/?p=${i + 1}`,
        id: `BV1xx411c7m1_p${i + 1}`,
        title: `P${i + 1} 小节${i + 1}`
      }))
    },
    expandedEntries: Array.from({ length: 53 }, (_, i) => ({
      url: i < 52
        ? `https://www.bilibili.com/video/BV1xx411c7m1/?p=${i + 1}`
        : 'https://www.bilibili.com/video/BV1xx411c7m2/',
      id: i < 52 ? `BV1xx411c7m1_p${i + 1}` : 'BV1xx411c7m2',
      title: i < 52 ? `第1讲 · P${i + 1}` : '第2讲'
    }))
  };

  // 1) content.js view switching
  const cBatchCalls = [];
  const cDom = new JSDOM(`<!doctype html><html><head><title>信号速成精讲课 - 哔哩哔哩</title></head><body><video></video></body></html>`, {
    url: 'https://www.bilibili.com/video/BV1xx411c7m1/?p=2',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: {
            get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-view-123', port: 7621 } }),
            set: async () => {}
          },
          onChanged: { addListener() {} }
        },
        runtime: {
          sendMessage: (msg, cb) => {
            if (msg.type === 'pianke:ping') return cb({ ok: true, data: { ok: true } });
            if (msg.type === 'pianke:invoke') {
              if (msg.channel === 'probeOnline') return cb({ ok: true, value: richProbe });
              if (msg.channel === 'importOnlineBatch') {
                cBatchCalls.push(msg.args[0]);
                return cb({
                  ok: true,
                  value: {
                    created: msg.args[0].items.map((it, idx) => ({
                      id: `c-${idx}`,
                      title: it.title,
                      segments: [{ start: 0, end: 2, text: 'hello' }]
                    })),
                    failed: []
                  }
                });
              }
              if (msg.channel === 'generate') return cb({ ok: true, value: { id: msg.args[0], notes: { text: '[00:00] ok' } } });
              return cb({ ok: true, value: {} });
            }
            return cb({ ok: false, error: 'unknown' });
          },
          connect: () => ({
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
            postMessage() {},
            disconnect() {}
          }),
          onMessage: { addListener() {} }
        }
      };
    }
  });
  t.after(() => cDom.window.close());
  cDom.window.eval(fs.readFileSync(path.join(extDir, 'client.js'), 'utf8'));
  cDom.window.eval(fs.readFileSync(path.join(extDir, 'content.js'), 'utf8'));
  await new Promise(resolve => setTimeout(resolve, 40));

  const host = cDom.window.document.getElementById('pianke-floating-root');
  t.after(() => { host?.cleanup?.(); });
  const shadow = host.shadowRoot;
  shadow.getElementById('pk-trigger').click();
  shadow.getElementById('pk-probe-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));

  const cTabs = [...shadow.querySelectorAll('#pk-collection-views .pk-ep-tab')];
  assert.equal(cTabs.length, 3);
  assert.match(cTabs[0].textContent, /合集 \(2 集\)/);
  assert.match(cTabs[1].textContent, /当前视频分P \(52 集\)/);
  assert.match(cTabs[2].textContent, /全部展开 \(53 集\)/);

  // Switch to altPages
  cTabs[1].click();
  assert.match(shadow.getElementById('pk-collection-meta').textContent, /一次最多勾选 50 集，多于 50 集可分批勾选/);
  const cChecks = [...shadow.querySelectorAll('#pk-collection-list input[type="checkbox"]')];
  assert.equal(cChecks.length, 52);
  assert.equal(cChecks[1].checked, true);
  shadow.getElementById('pk-col-quick-btn').click();
  assert.ok(cTabs.every(b => b.disabled), '批量处理期间应禁用视图切换标签');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(cTabs.every(b => !b.disabled), '批量处理结束后应恢复视图切换标签');
  assert.equal(cBatchCalls.length, 1);
  assert.equal(cBatchCalls[0].collectionTitle, '信号速成精讲课 (1/8)');
  assert.equal(cBatchCalls[0].items[0].url, 'https://www.bilibili.com/video/BV1xx411c7m1/?p=2');

  // 2) sidepanel.js view switching
  const html = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const sBatchCalls = [];
  const sDom = new JSDOM(html, {
    url: 'chrome-extension://test/sidepanel.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: {
            get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-sp-view-123', port: 7621 } }),
            set: async () => {}
          }
        },
        tabs: {
          query: async () => [{ id: 1, url: 'https://www.bilibili.com/video/BV1xx411c7m1/?p=2', title: '信号速成精讲课' }],
          onActivated: { addListener() {} },
          onUpdated: { addListener() {} },
          create() {}
        },
        scripting: { executeScript: async () => [{ result: true }] }
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/ping')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (String(url).endsWith('/events')) return new Response('', { status: 401 });
        const ch = decodeURIComponent(String(url).split('/desk/')[1]);
        const args = JSON.parse(init.body || '[]');
        if (ch === 'lanStatus') return new Response(JSON.stringify({ value: { enabled: true } }), { status: 200 });
        if (ch === 'probeOnline') return new Response(JSON.stringify({ value: richProbe }), { status: 200 });
        if (ch === 'importOnlineBatch') {
          sBatchCalls.push(args[0]);
          return new Response(JSON.stringify({ value: { created: [{ id: 's-1', title: 'p2' }], failed: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ value: {} }), { status: 200 });
      };
    }
  });
  t.after(() => sDom.window.close());
  sDom.window.eval(fs.readFileSync(path.join(extDir, 'client.js'), 'utf8'));
  sDom.window.eval(fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8'));
  await new Promise(resolve => setTimeout(resolve, 40));

  sDom.window.document.getElementById('import-media-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  const sTabs = [...sDom.window.document.querySelectorAll('#collection-views .ep-tab')];
  assert.equal(sTabs.length, 3);
  sTabs[2].click(); // switch to expandedEntries (53)
  assert.match(sDom.window.document.getElementById('collection-meta').textContent, /一次最多勾选 50 集，多于 50 集可分批勾选/);
  assert.equal(sDom.window.document.querySelectorAll('#collection-list input[type="checkbox"]').length, 53);
  sDom.window.document.getElementById('col-import').click();
  assert.ok(sTabs.every(b => b.disabled), 'sidepanel 批量导入期间应禁用视图切换标签');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(sTabs.every(b => !b.disabled), 'sidepanel 批量导入结束后应恢复视图切换标签');
  assert.equal(sBatchCalls.length, 1);
  assert.equal(sBatchCalls[0].collectionTitle, '信号合集');
  assert.equal(sBatchCalls[0].items[0].url, 'https://www.bilibili.com/video/BV1xx411c7m1/?p=2');
});

test('extension client parses Bilibili favorites, filters entries, and tracks active subtitle index', () => {
  assert.ok(Array.isArray(extClient.AI_PLATFORM_PRESETS) && extClient.AI_PLATFORM_PRESETS.length >= 5);
  assert.equal(extClient.formatSeconds(65), '01:05');
  assert.equal(extClient.formatSeconds(3661), '01:01:01');

  const segs = [
    { start: 0, end: 5, text: '第一句' },
    { start: 6, end: 12, text: '第二句' },
    { start: 15, end: 20, text: '第三句' }
  ];
  assert.equal(extClient.findActiveSegmentIndex(segs, 2), 0);
  assert.equal(extClient.findActiveSegmentIndex(segs, 8.5), 1);
  assert.equal(extClient.findActiveSegmentIndex(segs, 18), 2);

  const folders = extClient.parseBiliFavFolders({
    data: { list: [{ id: 101, title: '深度学习课程', media_count: 12 }, { id: 102, title: '稍后再看', media_count: 3 }] }
  });
  assert.deepEqual(folders, [
    { id: '101', title: '深度学习课程', count: 12 },
    { id: '102', title: '稍后再看', count: 3 }
  ]);

  const res = extClient.parseBiliFavResources({
    data: {
      info: { title: '深度学习课程' },
      has_more: false,
      medias: [
        { bvid: 'BV1aaa111222', title: 'Transformer 原理详解', upper: { name: '张三' }, duration: 920 },
        { bvid: 'BV1bbb333444', title: '已失效视频', attr: 9, duration: 0 },
        { bvid: 'BV1ccc555666', title: 'PyTorch 实战训练', upper: { name: '李四' }, duration: 600 }
      ]
    }
  });
  assert.equal(res.title, '深度学习课程');
  assert.equal(res.entries.length, 2);
  assert.equal(extClient.filterFavEntries(res.entries, 'transformer 张三').length, 1);
  assert.equal(extClient.filterFavEntries(res.entries, 'pytorch').length, 1);
  assert.equal(extClient.classifyPageUrl('https://space.bilibili.com/12345/favlist?fid=101').isBiliFavorites, true);
});

test('content.js focus mode syncs subtitles on video timeupdate, seeks on subtitle click, and tests desktop connection', async t => {
  const { JSDOM } = require('jsdom');
  const clientJs = fs.readFileSync(path.join(extDir, 'client.js'), 'utf8');
  const contentJs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');

  const dom = new JSDOM(`<!doctype html><html><head><title>专注模式测试 - 哔哩哔哩</title></head><body><video id="player"></video></body></html>`, {
    url: 'https://www.bilibili.com/video/BV1focusTest01',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: { get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-focus-123456', port: 7621 } }), set: async () => {} },
          onChanged: { addListener() {} }
        },
        runtime: {
          sendMessage: (msg, cb) => {
            if (msg.type === 'pianke:ping') return cb({ ok: true, data: { ok: true } });
            if (msg.type === 'pianke:invoke') {
              if (msg.channel === 'lanStatus') return cb({ ok: true, value: { enabled: true } });
              if (msg.channel === 'modelStatus') return cb({ ok: true, value: { configured: true, provider: 'deepseek', model: 'deepseek-chat' } });
              if (msg.channel === 'importOnline') {
                return cb({
                  ok: true,
                  value: {
                    id: 'pf-1',
                    title: '专注模式测试',
                    segments: [
                      { id: 's1', start: 0, end: 10, text: '第一段导论' },
                      { id: 's2', start: 10, end: 25, text: '第二段公式推导' }
                    ]
                  }
                });
              }
              if (msg.channel === 'generate') {
                return cb({ ok: true, value: { id: 'pf-1', notes: { text: '要点 [00:10] 公式推导' } } });
              }
            }
            cb({ ok: false, error: 'unknown' });
          },
          connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} })
        }
      };
    }
  });
  t.after(() => dom.window.close());

  const video = dom.window.document.getElementById('player');
  Object.defineProperty(video, 'readyState', { value: 4 });
  video.play = async () => {};

  const cScript = dom.window.document.createElement('script');
  cScript.textContent = clientJs;
  dom.window.document.body.append(cScript);
  const fScript = dom.window.document.createElement('script');
  fScript.textContent = contentJs;
  dom.window.document.body.append(fScript);
  await new Promise(resolve => setTimeout(resolve, 40));

  const host = dom.window.document.getElementById('pianke-floating-root');
  t.after(() => { host?.cleanup?.(); });
  const sr = host.shadowRoot;
  sr.getElementById('pk-trigger').click();

  // Test connection button
  sr.getElementById('pk-toggle-conn').click();
  sr.getElementById('pk-conn-test').click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(sr.getElementById('pk-conn-hint').textContent, /连接正常.*deepseek-chat/);

  // Focus mode toggles docked layout and restores margin on exit
  sr.getElementById('pk-focus-btn').click();
  assert.equal(sr.getElementById('pk-panel').classList.contains('pk-focus'), true);
  assert.equal(dom.window.document.documentElement.style.marginRight, '420px');

  // Quick summary populates synced subtitles tab
  sr.getElementById('pk-quick-btn').click();
  await new Promise(resolve => setTimeout(resolve, 50));
  sr.getElementById('pk-tab-subs').click();
  const subRows = [...sr.querySelectorAll('#pk-sub-list .pk-sub-row')];
  assert.equal(subRows.length, 2);

  video.currentTime = 14;
  video.dispatchEvent(new dom.window.Event('timeupdate'));
  assert.equal(subRows[1].classList.contains('active'), true);

  subRows[0].click();
  assert.equal(video.currentTime, 0);

  sr.getElementById('pk-focus-btn').click();
  assert.equal(sr.getElementById('pk-panel').classList.contains('pk-focus'), false);
  assert.equal(dom.window.document.documentElement.style.marginRight, '');
});

test('sidepanel loads Bilibili favorites, filters by keyword, runs batch import, and tests connection with AI presets', async t => {
  const { JSDOM } = require('jsdom');
  const html = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const batchCalls = [];

  const dom = new JSDOM(html, {
    url: 'chrome-extension://test/sidepanel.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.chrome = {
        storage: {
          local: {
            get: async () => ({ pianke_ext_connection: { rawInput: 'http://127.0.0.1:7621/?t=tok-fav-123456', port: 7621 } }),
            set: async () => {}
          }
        },
        tabs: {
          query: async () => [{ id: 8, url: 'https://space.bilibili.com/12345/favlist?fid=101', title: '我的收藏夹' }],
          onActivated: { addListener() {} },
          onUpdated: { addListener() {} },
          create() {}
        },
        scripting: {
          executeScript: async () => [{
            result: {
              foldersPayload: { data: { list: [{ id: 101, title: '机器学习精选', media_count: 2 }] } },
              resourcesPayload: {
                data: {
                  info: { title: '机器学习精选' },
                  has_more: false,
                  medias: [
                    { bvid: 'BV1aaa111222', title: '反向传播推导', upper: { name: '老师A' }, duration: 480 },
                    { bvid: 'BV1bbb333444', title: 'CUDA 算子优化', upper: { name: '老师B' }, duration: 720 }
                  ]
                }
              },
              domEntries: []
            }
          }]
        }
      };
      window.fetch = async (url, init) => {
        if (String(url).endsWith('/ping')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (String(url).endsWith('/events')) return new Response('', { status: 401 });
        const ch = decodeURIComponent(String(url).split('/desk/')[1]);
        const args = JSON.parse(init.body || '[]');
        if (ch === 'lanStatus') return new Response(JSON.stringify({ value: { enabled: true } }), { status: 200 });
        if (ch === 'modelStatus') return new Response(JSON.stringify({ value: { configured: true, provider: 'deepseek', model: 'deepseek-chat' } }), { status: 200 });
        if (ch === 'importOnlineBatch') {
          batchCalls.push(args[0]);
          return new Response(JSON.stringify({ value: { created: [{ id: 'f1', title: 'CUDA 算子优化' }], failed: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ value: {} }), { status: 200 });
      };
    }
  });
  t.after(() => dom.window.close());
  dom.window.eval(fs.readFileSync(path.join(extDir, 'client.js'), 'utf8'));
  dom.window.eval(fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8'));
  await new Promise(resolve => setTimeout(resolve, 40));

  const { document } = dom.window;
  // Connection test & AI presets
  document.getElementById('conn-test').click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(document.getElementById('conn-hint').textContent, /连接正常.*deepseek-chat/);
  assert.ok(document.querySelectorAll('#ai-preset-select option').length >= 5);

  // Favorites load + filter + batch import
  assert.equal(document.getElementById('fav-card').hidden, false);
  document.getElementById('fav-load-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(document.querySelectorAll('#fav-list input[type="checkbox"]').length, 2);

  document.getElementById('fav-filter-input').value = 'CUDA';
  document.getElementById('fav-filter-input').dispatchEvent(new dom.window.Event('input'));
  assert.equal(document.querySelectorAll('#fav-list input[type="checkbox"]').length, 1);

  document.getElementById('fav-import-btn').click();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].collectionTitle, '机器学习精选');
  assert.equal(batchCalls[0].items[0].url, 'https://www.bilibili.com/video/BV1bbb333444');
});
