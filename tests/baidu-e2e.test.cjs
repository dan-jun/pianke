const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const baidu = require('../baidu.cjs');
const {
  authorizeUrl, exchangeCode, refreshAccessToken, listDirectory,
  fileMetas, download, matchSubtitle, selectAutoSubtitles, resolveHosts, CHUNK_BYTES
} = baidu;
const { parseSubtitles, decodeSubtitles } = require('../content.cjs');

// ------------------------------------------------------------------ *
// 一个假的百度网盘。它只说百度那套协议（errno / 分页 / dlink 防盗链），
// 但跑在 127.0.0.1 上，所以「授权 → 列目录 → 拿直链 → 流式下载」这条真链路
// 能在不联网、也没有 AppKey 的情况下被完整验证。
// 这台机器起不了 Electron GUI，主进程那层只能靠它兜底。
// ------------------------------------------------------------------ *
const VIDEO = Buffer.alloc(1024 * 1024 * 3 + 777, 0x5a); // 3MB 出头，专治「一次性读进内存」
const BIG_VIDEO = Buffer.alloc(CHUNK_BYTES + 1024 * 512 + 111, 0x6b); // >4MB，验证 Range 分片续传
const SUBTITLE = [
  '1',
  '00:00:00,000 --> 00:00:04,000',
  '第一句：这节课讲矩阵乘法',
  '',
  '2',
  '00:00:04,000 --> 00:00:09,000',
  '第二句：先看一个最小的例子',
  ''
].join('\n');

function startFakeBaidu(options = {}) {
  const state = {
    requests: [],
    // 每个用例可以单独把某个接口改成失败，验错误翻译
    failList: options.failList || null,
    failDlink: options.failDlink || null,
    tokenFail: options.tokenFail || null,
    // 下载拖慢一点，好让取消/进度有意义
    chunkDelayMs: options.chunkDelayMs || 0
  };
  const files = new Map([
    [101, { name: '第01讲 矩阵乘法.mp4', data: VIDEO }],
    [102, { name: '第01讲 矩阵乘法.srt', data: Buffer.from(SUBTITLE, 'utf8') }],
    [103, { name: '第02讲 线性相关.mp4', data: Buffer.from('second-lesson', 'utf8') }],
    [104, { name: '第03讲 特征值.mp4', data: BIG_VIDEO }],
    [105, { name: '第03讲 特征值.vtt', data: Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n特征值定义\n', 'utf8') }]
  ]);
  const dirs = new Map([
    // 字段名照抄百度的真实协议：目录项叫 server_filename，不是 name。
    ['/', [{ fsid: 201, server_filename: '机器学习课', isdir: 1 }]],
    ['/机器学习课', [
      { fsid: 101, server_filename: '第01讲 矩阵乘法.mp4', isdir: 0, size: VIDEO.length },
      { fsid: 102, server_filename: '第01讲 矩阵乘法.srt', isdir: 0, size: Buffer.byteLength(SUBTITLE) },
      { fsid: 103, server_filename: '第02讲 线性相关.mp4', isdir: 0, size: 13 }
    ]],
    // 1002 个：超过百度单页上限 1000，逼客户端真的翻到第二页
    ['/大量文件', Array.from({ length: 1002 }, (_, index) => ({
      fsid: 10000 + index, server_filename: 'f' + index + '.mp4', isdir: 0, size: 1
    }))]
  ]);

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    state.requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const send = (status, body) => {
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length });
      response.end(payload);
    };

    // 1) 授权码换 token
    if (url.pathname === '/oauth/2.0/token') {
      if (state.tokenFail) return send(200, state.tokenFail);
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        return send(200, { access_token: 'AT-REFRESHED', refresh_token: 'RT-2', expires_in: 3600 });
      }
      if (url.searchParams.get('code') !== 'GOOD-CODE') {
        return send(400, { error: 'invalid_grant', error_description: 'authorization code has been used' });
      }
      return send(200, { access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 2592000, scope: 'basic netdisk' });
    }

    // 2) 列目录（带分页）
    if (url.pathname === '/rest/2.0/xpan/file') {
      if (state.failList) return send(200, state.failList);
      if (url.searchParams.get('method') !== 'list') return send(200, { errno: -1 });
      if (url.searchParams.get('access_token') !== 'AT-1') return send(200, { errno: 111 });
      const dir = url.searchParams.get('dir');
      const list = dirs.get(dir);
      if (!list) return send(200, { errno: -7 });
      const start = Number(url.searchParams.get('start')) || 0;
      // 照百度的规矩按 limit 切页（默认 1000），客户端才知道「不满一页 = 到底了」。
      const limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 1000);
      return send(200, { errno: 0, list: list.slice(start, start + limit) });
    }

    // 3) 拿直链
    if (url.pathname === '/rest/2.0/xpan/multimedia') {
      if (url.searchParams.get('method') !== 'filemetas') return send(200, { errno: -1 });
      if (url.searchParams.get('access_token') !== 'AT-1') return send(200, { errno: 111 });
      const ids = JSON.parse(url.searchParams.get('fsids') || '[]');
      const list = ids.filter(id => files.has(Number(id))).map(id => ({
        fsid: Number(id),
        filename: files.get(Number(id)).name,
        size: files.get(Number(id)).data.length,
        dlink: 'http://127.0.0.1:' + server.address().port + '/dl/' + id + '?sign=abc'
      }));
      return send(200, { errno: 0, list });
    }

    // 4) 真下载（dlink）。百度这里会看 UA/Referer 防盗链。
    if (url.pathname.startsWith('/dl/')) {
      if (state.failDlink) return send(state.failDlink.status || 403, state.failDlink.body || { errno: -6 });
      const id = Number(url.pathname.split('/').pop());
      const file = files.get(id);
      if (!file) return send(404, { errno: -9 });
      if (url.searchParams.get('access_token') !== 'AT-1') return send(403, { errno: 111 });
      if (!String(request.headers['user-agent'] || '').includes('pan.baidu.com')) {
        return send(403, { errno: -1 });
      }
      const rangeHeader = String(request.headers.range || '');
      const rangeMatch = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), file.data.length - 1) : file.data.length - 1;
        if (start >= file.data.length || start > end) return send(416, { errno: -1 });
        const slice = file.data.subarray(start, end + 1);
        response.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': slice.length,
          'content-range': `bytes ${start}-${end}/${file.data.length}`
        });
        return response.end(slice);
      }
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': file.data.length
      });
      if (!state.chunkDelayMs) return response.end(file.data);
      // 慢慢吐，让取消和进度回调有机会发生
      const step = Math.ceil(file.data.length / 4);
      for (let offset = 0; offset < file.data.length; offset += step) {
        if (response.writableEnded || response.destroyed) return;
        response.write(file.data.subarray(offset, offset + step));
        await new Promise(resolve => setTimeout(resolve, state.chunkDelayMs));
      }
      return response.end();
    }

    send(404, { errno: -1 });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        state,
        base: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise(done => {
          server.closeAllConnections?.();
          server.close(() => done());
        })
      });
    });
  });
}

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-baidu-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

test('完整链路：授权 → 翻页列目录 → 拿直链 → 流式下载 → 配字幕', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const downloadDir = await temporary(t);

  // ① 授权链接指向这个假服务器（这也是 hosts 覆盖存在的理由）
  const authUrl = authorizeUrl({ appKey: 'AK1', hosts: fake.base });
  assert.ok(authUrl.startsWith(fake.base + '/oauth/2.0/authorize?'), authUrl);

  // ② 换 token
  const token = await exchangeCode({ appKey: 'AK1', secretKey: 'SK1', code: 'GOOD-CODE', hosts: fake.base });
  assert.equal(token.accessToken, 'AT-1');
  assert.equal(token.refreshToken, 'RT-1');

  // ③ 进目录：根目录只有一个文件夹，点进去
  const root = await listDirectory({ token: token.accessToken, dir: '/', hosts: fake.base });
  assert.equal(root.entries.length, 1);
  assert.equal(root.entries[0].isDir, true);
  assert.equal(root.entries[0].name, '机器学习课');

  // ④ 课程目录里有三项
  const course = await listDirectory({ token: token.accessToken, dir: '/机器学习课', hosts: fake.base });
  assert.equal(course.entries.length, 3, '目录没读全：' + course.entries.map(e => e.name).join(','));
  assert.ok(course.entries.some(e => e.name === '第01讲 矩阵乘法.mp4'));
  assert.ok(course.entries.some(e => e.name === '第01讲 矩阵乘法.srt'));

  // ④b 超大目录（1002 个 > 单页 1000）要翻页合并，不能只拿到第一页
  const many = await listDirectory({ token: token.accessToken, dir: '/大量文件', hosts: fake.base });
  assert.equal(many.entries.length, 1002, '翻页没合并全，只拿到 ' + many.entries.length + ' 条');
  // 第二页确实发过（start=1000）
  assert.ok(fake.state.requests.some(r => r.query.dir === '/大量文件' && r.query.start === '1000'));

  // ⑤ 下载视频 + 字幕
  const videoId = course.entries.find(e => e.name.endsWith('.mp4')).fsid;
  const subId = course.entries.find(e => e.name.endsWith('.srt')).fsid;
  const video = await download({
    token: token.accessToken, fsid: videoId, name: '第01讲 矩阵乘法.mp4',
    destDir: downloadDir, hosts: fake.base
  });
  const sub = await download({
    token: token.accessToken, fsid: subId, name: '第01讲 矩阵乘法.srt',
    destDir: path.join(downloadDir, 'baidu-subs'), hosts: fake.base
  });

  // ⑥ 内容一个字节都不能差（3MB 走的是流，不是内存里攒出来再写）
  const videoBytes = await fs.readFile(video.path);
  assert.equal(videoBytes.length, VIDEO.length);
  assert.equal(sha(videoBytes), sha(VIDEO));
  assert.equal(video.size, VIDEO.length);

  // ⑦ 字幕能解析成真正的时间段
  const cues = parseSubtitles(decodeSubtitles(await fs.readFile(sub.path)));
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[1].end, 9);
  assert.match(cues[0].text, /矩阵乘法/);

  // ⑧ 配对：视频找到自己的字幕，且不会错配到第 02 讲
  const paired = matchSubtitle('第01讲 矩阵乘法.mp4', [{ name: sub.name, path: sub.path }]);
  assert.ok(paired, '同名主干应该配上');
  assert.equal(paired.path, sub.path);
  assert.equal(matchSubtitle('第02讲 线性相关.mp4', [{ name: sub.name, path: sub.path }]), null);

  // ⑨ 每一次请求都该落在假服务器上，且下载带了 token 和 pan UA
  assert.ok(fake.state.requests.length >= 4);
  const dlRequests = fake.state.requests.filter(r => r.path.startsWith('/dl/'));
  assert.ok(dlRequests.length >= 2);
  for (const req of dlRequests) assert.equal(req.query.access_token, 'AT-1');
});

test('令牌失效（errno 111）翻成「重新授权」，不是裸报 errno', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  await assert.rejects(
    () => listDirectory({ token: 'EXPIRED', dir: '/', hosts: fake.base }),
    /重新授权/
  );
});

test('授权码重复使用：把百度的原话透出来', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  await assert.rejects(
    () => exchangeCode({ appKey: 'AK1', secretKey: 'SK1', code: 'USED', hosts: fake.base }),
    /has been used/
  );
});

test('刷新令牌能拿到新 access_token', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const renewed = await refreshAccessToken({ appKey: 'AK1', secretKey: 'SK1', refreshToken: 'RT-1', hosts: fake.base });
  assert.equal(renewed.accessToken, 'AT-REFRESHED');
  assert.equal(renewed.refreshToken, 'RT-2');
});

test('下载被拒时把百度的 errno 翻成人话', async t => {
  const fake = await startFakeBaidu({ failDlink: { status: 403, body: { errno: -6 } } });
  t.after(() => fake.close());
  const dir = await temporary(t);
  await assert.rejects(
    () => download({ token: 'AT-1', fsid: 101, name: 'a.mp4', destDir: dir, hosts: fake.base }),
    /提取码/
  );
  // 失败不该在磁盘上留东西
  const left = await fs.readdir(dir);
  assert.deepEqual(left, []);
});

test('下载中途取消：抛「已取消」且不留半截文件', async t => {
  const fake = await startFakeBaidu({ chunkDelayMs: 40 });
  t.after(() => fake.close());
  const dir = await temporary(t);
  const controller = new AbortController();
  const progress = [];
  const job = download({
    token: 'AT-1', fsid: 101, name: '第01讲 矩阵乘法.mp4', destDir: dir,
    hosts: fake.base, signal: controller.signal,
    onProgress: event => {
      progress.push(event.written);
      if (progress.length === 2) controller.abort();
    }
  });
  await assert.rejects(() => job, /取消/);
  assert.ok(progress.length >= 1, '取消前应该已经在收数据');
  const left = await fs.readdir(dir);
  assert.deepEqual(left, [], '取消后半截文件必须删掉，否则它看起来像个能播的视频');
});

test('不传 hosts 时走官方域名（测试服务器不会拦到线上流量）', () => {
  assert.deepEqual(resolveHosts(), { openapi: 'https://openapi.baidu.com', pan: 'https://pan.baidu.com' });
  const official = new URL(authorizeUrl({ appKey: 'AK' }));
  assert.equal(official.host, 'openapi.baidu.com');
  // 也支持只覆盖一个域
  const only = resolveHosts({ pan: 'http://127.0.0.1:1' });
  assert.equal(only.pan, 'http://127.0.0.1:1');
  assert.equal(only.openapi, 'https://openapi.baidu.com');
});

test('fileMetas 的直链不带 token，但 download 会补上并且用 pan UA', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const dir = await temporary(t);
  const metas = await fileMetas({ token: 'AT-1', fsids: [103], hosts: fake.base });
  assert.equal(metas.length, 1);
  assert.doesNotMatch(metas[0].dlink, /access_token/);
  const saved = await download({ token: 'AT-1', fsid: 103, name: metas[0].name, destDir: dir, hosts: fake.base });
  assert.equal(saved.name, '第02讲 线性相关.mp4');
  const content = await fs.readFile(saved.path, 'utf8');
  assert.equal(content, 'second-lesson');
});

test('端到端：大于 4MB 走 206 Range 分片下载并自动配对目录同主干字幕', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const dir = await temporary(t);

  const saved = await download({ token: 'AT-1', fsid: 104, name: '第03讲 特征值.mp4', destDir: dir, hosts: fake.base });
  assert.equal(saved.size, BIG_VIDEO.length);
  assert.equal(sha(await fs.readFile(saved.path)), sha(BIG_VIDEO));
  const dlReqs = fake.state.requests.filter(r => r.path === '/dl/104');
  assert.equal(dlReqs.length, 2, '4.5MB 应分 2 片 4MB Range 请求');

  const autoSubs = selectAutoSubtitles(
    [
      { fsid: 104, name: '第03讲 特征值.mp4', isDir: false },
      { fsid: 105, name: '第03讲 特征值.vtt', isDir: false }
    ],
    [{ fsid: 104, name: '第03讲 特征值.mp4' }],
    []
  );
  assert.equal(autoSubs.length, 1);
  const subSaved = await download({ token: 'AT-1', fsid: autoSubs[0].fsid, name: autoSubs[0].name, destDir: path.join(dir, 'baidu-subs'), hosts: fake.base });
  const cues = parseSubtitles(decodeSubtitles(await fs.readFile(subSaved.path)));
  assert.equal(cues[0].text, '特征值定义');
});

test('main.cjs baiduImportFiles：自动配对未勾选同主干字幕、推流进度并兼容旧版数组入参', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const dir = await temporary(t);
  const mainSource = fsSync.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const startMarker = 'function emitBaiduProgress(';
  const endMarker = 'function cancelBaiduImport(';
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start);

  const ipcEvents = [];
  const sseEvents = [];
  const stored = [];
  let notifyCount = 0;
  let listDirCalls = 0;

  const patchedBaidu = {
    ...baidu,
    listDirectory: async args => {
      listDirCalls += 1;
      return {
        dir: baidu.normalizeDir(args?.dir || '/'),
        entries: [
          { fsid: 104, name: '第03讲 特征值.mp4', isDir: false, size: BIG_VIDEO.length },
          { fsid: 105, name: '第03讲 特征值.vtt', isDir: false, size: 120 },
          { fsid: 101, name: '第01讲 矩阵乘法.mp4', isDir: false, size: VIDEO.length },
          { fsid: 102, name: '第01讲 矩阵乘法.srt', isDir: false, size: Buffer.byteLength(SUBTITLE) }
        ]
      };
    },
    download: args => baidu.download({ ...args, hosts: fake.base })
  };

  const ctx = vm.createContext({
    fs: fsSync,
    path,
    AbortController,
    baidu: patchedBaidu,
    baiduController: null,
    baiduToken: async () => 'AT-1',
    downloadDirectory: () => dir,
    parseSubtitles,
    decodeSubtitles,
    put: project => { stored.push(project); return project; },
    randomUUID: () => crypto.randomUUID(),
    defaultPrompt: 'default',
    notifyProjects: () => { notifyCount += 1; },
    win: {
      isDestroyed: () => false,
      webContents: { send: (ch, payload) => ipcEvents.push({ ch, payload }) }
    },
    webServer: {
      broadcast: (event, payload) => sseEvents.push({ event, payload })
    },
    Error,
    Number,
    String,
    Array
  });
  vm.runInContext(mainSource.slice(start, end), ctx);

  // 1) { files, dir }：只勾选第03讲视频 + 已勾选第01讲视频与字幕；第03讲.vtt 自动配对，第01讲.srt 不重复下载
  const result = await ctx.baiduImportFiles({
    files: [
      { fsid: 104, name: '第03讲 特征值.mp4', size: BIG_VIDEO.length },
      { fsid: 101, name: '第01讲 矩阵乘法.mp4', size: VIDEO.length },
      { fsid: 102, name: '第01讲 矩阵乘法.srt', size: Buffer.byteLength(SUBTITLE) }
    ],
    dir: '/课程'
  });
  assert.equal(listDirCalls, 1, 'baiduImportFiles 应调用一次 listDirectory');
  assert.equal(result.created.length, 2);
  assert.equal(result.failed.length, 0);
  const p3 = result.created.find(p => p.title === '第03讲 特征值');
  const p1 = result.created.find(p => p.title === '第01讲 矩阵乘法');
  assert.equal(p3.segments.length, 1);
  assert.equal(p3.segments[0].text, '特征值定义');
  assert.equal(p1.segments.length, 2);
  assert.equal(notifyCount, 1);

  assert.ok(ipcEvents.some(e => e.ch === 'desk:baidu-progress' && e.payload.index === 1 && e.payload.totalFiles === 2 && e.payload.written === BIG_VIDEO.length));
  assert.ok(sseEvents.some(e => e.event === 'baidu' && e.payload.index === 2 && e.payload.totalFiles === 2 && e.payload.name === '第01讲 矩阵乘法.mp4'));

  // 2) 向后兼容原始数组入参（不调 listDirectory）
  listDirCalls = 0;
  const legacyResult = await ctx.baiduImportFiles([{ fsid: 103, name: '第02讲 线性相关.mp4' }]);
  assert.equal(listDirCalls, 0);
  assert.equal(legacyResult.created.length, 1);
  assert.equal(legacyResult.created[0].title, '第02讲 线性相关');
});

test('main.cjs baiduImportFiles：递归文件夹导入、循环防护与去重、同目录字幕优先、重名叶目录消歧与 200 视频上限', async t => {
  const fake = await startFakeBaidu();
  t.after(() => fake.close());
  const dir = await temporary(t);
  const mainSource = fsSync.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const startMarker = 'function emitBaiduProgress(';
  const endMarker = 'function cancelBaiduImport(';
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start);

  const panFolderUtils = require('../ipc/pan-folder-utils.cjs');
  const collectionTools = require('../collections.cjs');
  let collections = [];

  const dirTree = {
    '/高数': [
      { fsid: 201, name: '第1章', isDir: true, path: '/高数/第1章' },
      { fsid: 201, name: '第1章', isDir: true, path: '/高数/第1章' } // 重复目录条目
    ],
    '/高数/第1章': [
      { fsid: 101, name: '01.mp4', isDir: false, size: VIDEO.length, path: '/高数/第1章/01.mp4' },
      { fsid: 102, name: '01.srt', isDir: false, size: Buffer.byteLength(SUBTITLE), path: '/高数/第1章/01.srt' },
      { fsid: 201, name: '循环目录', isDir: true, path: '/高数/第1章' } // 自指循环
    ],
    '/线代': [
      { fsid: 202, name: '第1章', isDir: true, path: '/线代/第1章' }
    ],
    '/线代/第1章': [
      { fsid: 104, name: '01.mp4', isDir: false, size: BIG_VIDEO.length, path: '/线代/第1章/01.mp4' },
      { fsid: 105, name: '01.vtt', isDir: false, size: 120, path: '/线代/第1章/01.vtt' },
      { fsid: 104, name: '01.mp4', isDir: false, size: BIG_VIDEO.length, path: '/线代/第1章/01.mp4' } // 重复文件
    ],
    '/201目录': Array.from({ length: 201 }, (_, i) => ({
      fsid: 5000 + i,
      name: `v${i + 1}.mp4`,
      isDir: false,
      size: 100,
      path: `/201目录/v${i + 1}.mp4`
    }))
  };

  const patchedBaidu = {
    ...baidu,
    listDirectory: async args => {
      const target = baidu.normalizeDir(args?.dir || '/');
      return { dir: target, entries: dirTree[target] || [] };
    },
    download: args => baidu.download({ ...args, hosts: fake.base })
  };

  const ctx = vm.createContext({
    fs: fsSync,
    path,
    AbortController,
    baidu: patchedBaidu,
    baiduController: null,
    baiduToken: async () => 'AT-1',
    downloadDirectory: () => dir,
    parseSubtitles,
    decodeSubtitles,
    put: project => project,
    randomUUID: () => crypto.randomUUID(),
    defaultPrompt: 'default',
    notifyProjects: () => {},
    win: null,
    webServer: null,
    ...panFolderUtils,
    collectionTools,
    get collections() { return collections; },
    saveCollections: next => { collections = next; return collections; },
    Error,
    Number,
    String,
    Array
  });
  vm.runInContext(mainSource.slice(start, end), ctx);

  // 1) 递归选中 /高数 与 /线代，各自第1章均有 01.mp4，自动按同目录配对字幕，并消歧合集名
  const res = await ctx.baiduImportFiles({
    files: [
      { fsid: 200, name: '高数', isDir: true, path: '/高数' },
      { fsid: 210, name: '线代', isDir: true, path: '/线代' }
    ],
    dir: '/',
    groupByFolder: true
  });
  assert.equal(res.created.length, 2, '重复文件应被去重，共导入 2 个视频');
  assert.equal(res.collections.length, 2);
  const colNames = res.collections.map(c => c.name).sort();
  assert.deepEqual(colNames, ['线代 / 第1章', '高数 / 第1章'].sort());

  // 同目录字幕配对验证：线代/第1章/01.mp4 应匹配 01.vtt（「特征值定义」），高数/第1章/01.mp4 应匹配 01.srt
  const gaoshuCol = res.collections.find(c => c.name === '高数 / 第1章');
  const xiandaiCol = res.collections.find(c => c.name === '线代 / 第1章');
  const pGaoshu = res.created.find(p => p.id === gaoshuCol.projectIds[0]);
  const pXiandai = res.created.find(p => p.id === xiandaiCol.projectIds[0]);
  assert.equal(pGaoshu.segments.length, 2);
  assert.equal(pXiandai.segments[0].text, '特征值定义');

  // 2) 超过 200 个视频必须在下载前报错
  await assert.rejects(
    () => ctx.baiduImportFiles({
      files: [{ fsid: 299, name: '201目录', isDir: true, path: '/201目录' }],
      dir: '/'
    }),
    /超过 200 个视频/
  );
});
