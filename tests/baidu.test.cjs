const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  authorizeUrl, exchangeCode, refreshAccessToken, listDirectory, fileMetas,
  download, classifyName, sanitizeName, normalizeDir, describeErrno,
  matchSubtitle, selectAutoSubtitles, CHUNK_BYTES
} = require('../baidu.cjs');

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-baidu-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// 一个能按顺序吐预设响应的假 fetch：既验请求长什么样，也验响应怎么解析。
function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const next = responses.shift();
    if (!next) throw new Error('假 fetch 用完了：' + String(url));
    if (typeof next === 'function') return next(url, options);
    return next;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body
  };
}

test('授权链接带上扫码、oob 回调和网盘 scope', () => {
  const url = new URL(authorizeUrl({ appKey: 'app123' }));
  assert.equal(url.origin + url.pathname, 'https://openapi.baidu.com/oauth/2.0/authorize');
  assert.equal(url.searchParams.get('client_id'), 'app123');
  assert.equal(url.searchParams.get('redirect_uri'), 'oob');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'basic,netdisk');
  assert.equal(url.searchParams.get('qrcode'), '1');
  assert.throws(() => authorizeUrl({ appKey: '' }), /AppKey/);
});

test('授权码换 token：解析 expires_in，缺 code 立刻报错', async () => {
  const request = fakeFetch([jsonResponse({
    access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 2592000, scope: 'basic netdisk'
  })]);
  const before = Date.now();
  const result = await exchangeCode({ appKey: 'a', secretKey: 's', code: '  CODE  ', request });
  assert.equal(result.accessToken, 'AT-1');
  assert.equal(result.refreshToken, 'RT-1');
  assert.ok(result.expiresAt > before + 2000000 * 1000);
  const sent = request.calls[0].url;
  assert.match(sent, /grant_type=authorization_code/);
  // code 两端空白要去掉：用户从授权页复制常常带上换行
  assert.match(sent, /code=CODE/);
  assert.match(sent, /client_secret=s/);
  await assert.rejects(() => exchangeCode({ appKey: 'a', secretKey: 's', code: '   ', request: fakeFetch([]) }), /授权码/);
});

test('授权码过期要提示重新授权，不能只说失败', async () => {
  const request = fakeFetch([jsonResponse({ error: 'invalid_grant', error_description: 'authorization code has been used' })]);
  await assert.rejects(
    () => exchangeCode({ appKey: 'a', secretKey: 's', code: 'used', request }),
    /authorization code has been used/
  );
});

test('刷新令牌保留原 refresh_token，接口没给新的时候不丢', async () => {
  const request = fakeFetch([jsonResponse({ access_token: 'AT-2', expires_in: 100 })]);
  const result = await refreshAccessToken({ appKey: 'a', secretKey: 's', refreshToken: 'RT-OLD', request });
  assert.equal(result.accessToken, 'AT-2');
  assert.equal(result.refreshToken, 'RT-OLD');
  await assert.rejects(() => refreshAccessToken({ appKey: 'a', secretKey: 's', refreshToken: '', request: fakeFetch([]) }), /重新授权/);
});

test('列目录：目录排前面、翻页到不满一页为止、只留导入要用的字段', async () => {
  const full = Array.from({ length: 1000 }, (_, index) => ({
    fsid: index + 1, server_filename: 'file' + index + '.mp4', isdir: 0, size: 10, server_mtime: 1
  }));
  const request = fakeFetch([
    jsonResponse({ errno: 0, list: full }),
    jsonResponse({ errno: 0, list: [
      { fsid: 9001, server_filename: '课程', isdir: 1, size: 0, server_mtime: 2 },
      { fsid: 9002, server_filename: 'a.mp4', isdir: 0, size: 99, server_mtime: 3 }
    ] })
  ]);
  const { dir, entries } = await listDirectory({ token: 'AT', dir: 'apps', request });
  assert.equal(dir, '/apps', '相对路径要补上前导斜杠');
  assert.equal(entries.length, 1002);
  // 目录优先，同组按名字排
  assert.equal(entries[0].name, '课程');
  assert.equal(entries[0].isDir, true);
  // 不该把百度返回的二十多个字段整包往回传
  assert.deepEqual(Object.keys(entries[1]).sort(), ['fsid', 'isDir', 'modifiedAt', 'name', 'path', 'size']);
  assert.match(request.calls[1].url, /start=1000/);
});

test('errno 翻译：token 失效、文件不存在都有明确说法', async () => {
  assert.match(describeErrno(111), /重新授权/);
  assert.match(describeErrno(-7), /不存在/);
  assert.match(describeErrno(99999, '列目录'), /列目录.*99999/);
  const request = fakeFetch([jsonResponse({ errno: 111 })]);
  await assert.rejects(() => listDirectory({ token: 'AT', request }), /重新授权/);
  await assert.rejects(() => listDirectory({ token: '', request: fakeFetch([]) }), /先授权/);
});

test('filemetas 用 JSON 数组传 fsids，返回直链', async () => {
  const request = fakeFetch([jsonResponse({ errno: 0, list: [{ fsid: 42, filename: 'lec1.mp4', size: 100, dlink: 'https://d.pcs.baidu.com/file/x' }] })]);
  const metas = await fileMetas({ token: 'AT', fsids: [42], request });
  assert.equal(metas.length, 1);
  assert.equal(metas[0].dlink, 'https://d.pcs.baidu.com/file/x');
  assert.equal(metas[0].name, 'lec1.mp4');
  assert.match(request.calls[0].url, /fsids=%5B42%5D/, 'fsids 要按 JSON 数组编码');
});

test('下载：直链补 access_token、带 pan UA、流式落盘、重名自动加序号', async (t) => {
  const dir = await temporary(t);
  const payload = Buffer.from('fake-mp4-bytes'.repeat(1000));
  const request = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 7, filename: '第01讲.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/abc?sign=x' }] }),
    {
      ok: true, status: 200,
      headers: new Headers({ 'content-length': String(payload.length) }),
      body: new Response(payload).body
    }
  ]);
  const progress = [];
  const result = await download({ token: 'AT', fsid: 7, name: '第01讲.mp4', destDir: dir, request, onProgress: e => progress.push(e) });
  assert.equal(path.basename(result.path), '第01讲.mp4');
  assert.equal(await fs.readFile(result.path, 'utf8'), payload.toString());
  assert.equal(result.size, payload.length);
  assert.ok(progress.length > 0, '应该报进度');
  assert.equal(progress.at(-1).written, payload.length);
  // 直链本身不带 token，要在下载请求上补
  assert.match(request.calls[1].url, /access_token=AT/);
  assert.match(request.calls[1].url, /sign=x&access_token=AT/);
  assert.equal(request.calls[1].options.headers['User-Agent'], 'pan.baidu.com');

  // 第二次同名导入不能覆盖第一次
  const again = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 7, filename: '第01讲.mp4', size: 1, dlink: 'https://d.pcs.baidu.com/file/abc' }] }),
    { ok: true, status: 200, headers: new Headers({ 'content-length': '1' }), body: new Response('x').body }
  ]);
  const second = await download({ token: 'AT', fsid: 7, name: '第01讲.mp4', destDir: dir, request: again });
  assert.equal(path.basename(second.path), '第01讲-1.mp4');
});

test('下载被拒时把百度回的错误 JSON 翻成人话', async (t) => {
  const dir = await temporary(t);
  const request = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 7, filename: 'a.mp4', size: 10, dlink: 'https://d.pcs.baidu.com/file/abc' }] }),
    jsonResponse({ errno: -6 }, { status: 403 })
  ]);
  await assert.rejects(
    () => download({ token: 'AT', fsid: 7, name: 'a.mp4', destDir: dir, request }),
    /提取码|权限|直链/
  );
});

test('文件名过 Windows 非法字符，保留中文', () => {
  assert.equal(sanitizeName('a/b:c*d?.mp4'), 'a_b_c_d_.mp4');
  assert.equal(sanitizeName('第 01 讲  线性代数.mp4'), '第 01 讲 线性代数.mp4');
  assert.equal(sanitizeName('..hidden'), 'hidden');
  assert.equal(sanitizeName(''), 'baidu-file');
  assert.ok(sanitizeName('x'.repeat(500)).length <= 180);
});

test('按扩展名分辨媒体 / 字幕 / 其他', () => {
  assert.equal(classifyName('lec.MP4'), 'media');
  assert.equal(classifyName('lec.mkv'), 'media');
  assert.equal(classifyName('lec.srt'), 'subtitle');
  assert.equal(classifyName('lec.ass'), 'subtitle');
  assert.equal(classifyName('说明.txt'), 'other');
  assert.equal(normalizeDir(''), '/');
  assert.equal(normalizeDir('abc/'), '/abc/');
});

test('大于 4MB 走 4MB Range 分片下载并支持断线续传与 dlink 过期刷新', async (t) => {
  const dir = await temporary(t);
  const payload = Buffer.alloc(CHUNK_BYTES + 1024 * 512 + 37, 0x42); // ~4.5MB
  const chunk0 = payload.subarray(0, CHUNK_BYTES);
  const chunk1 = payload.subarray(CHUNK_BYTES);

  // 第 1 次：第 0 片成功，第 1 片遇到 503 临时中断，保留 .part 和 .state
  const firstFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 88, filename: 'big.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/old?sign=1' }] }),
    {
      ok: true, status: 206,
      headers: new Headers({ 'content-length': String(chunk0.length), 'content-range': `bytes 0-${CHUNK_BYTES - 1}/${payload.length}` }),
      body: new Response(chunk0).body
    },
    { ok: false, status: 503, headers: new Headers(), json: async () => { throw new Error('not json'); } }
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 88, name: 'big.mp4', destDir: dir, request: firstFetch }), /503/);
  assert.equal(firstFetch.calls[1].options.headers.Range, `bytes=0-${CHUNK_BYTES - 1}`);
  assert.equal(firstFetch.calls[2].options.headers.Range, `bytes=${CHUNK_BYTES}-${payload.length - 1}`);
  const afterFirst = (await fs.readdir(dir)).sort();
  assert.deepEqual(afterFirst, ['big.mp4.part', 'big.mp4.state']);

  // 第 2 次：从 .state 续传；旧 dlink 返回 403 过期后自动刷新 fileMetas 拿到新 dlink 并完成
  const progress = [];
  const resumeFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 88, filename: 'big.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/stale?sign=2' }] }),
    jsonResponse({ errno: -6 }, { status: 403 }),
    jsonResponse({ errno: 0, list: [{ fsid: 88, filename: 'big.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/fresh?sign=3' }] }),
    {
      ok: true, status: 206,
      headers: new Headers({ 'content-length': String(chunk1.length), 'content-range': `bytes ${CHUNK_BYTES}-${payload.length - 1}/${payload.length}` }),
      body: new Response(chunk1).body
    }
  ]);
  const result = await download({
    token: 'AT', fsid: 88, name: 'big.mp4', destDir: dir,
    request: resumeFetch, onProgress: e => progress.push(e)
  });
  assert.equal(path.basename(result.path), 'big.mp4');
  assert.equal(result.size, payload.length);
  assert.deepEqual(await fs.readFile(result.path), payload);
  assert.deepEqual(await fs.readdir(dir), ['big.mp4'], '完成后不能残留 .part / .state');
  assert.equal(resumeFetch.calls[1].options.headers.Range, `bytes=${CHUNK_BYTES}-${payload.length - 1}`);
  assert.match(resumeFetch.calls[3].url, /\/file\/fresh\?sign=3/);
  assert.equal(progress.at(-1).written, payload.length);
  assert.equal(progress.at(-1).total, payload.length);
});

test('大于 4MB 若服务器直接回 200 整包则单次落盘，且遇到 404/403 终态错误或取消时清理残留', async (t) => {
  const dir = await temporary(t);
  const payload = Buffer.alloc(CHUNK_BYTES + 123, 0x33);
  const full200 = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 90, filename: 'full.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/full' }] }),
    { ok: true, status: 200, headers: new Headers({ 'content-length': String(payload.length) }), body: new Response(payload).body }
  ]);
  const res = await download({ token: 'AT', fsid: 90, name: 'full.mp4', destDir: dir, request: full200 });
  assert.equal(full200.calls.length, 2, '不能多发 0-0 探测请求');
  assert.deepEqual(await fs.readFile(res.path), payload);
  assert.deepEqual(await fs.readdir(dir), ['full.mp4']);

  // 终态 404 必须清理 .part/.state
  const errDir = await temporary(t);
  const terminal404 = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 91, filename: 'gone.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/gone' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(CHUNK_BYTES) }), body: new Response(payload.subarray(0, CHUNK_BYTES)).body },
    jsonResponse({ errno: -7 }, { status: 404 })
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 91, name: 'gone.mp4', destDir: errDir, request: terminal404 }), /不存在/);
  assert.deepEqual(await fs.readdir(errDir), []);

  // 取消也必须清理 .part/.state
  const abortDir = await temporary(t);
  const controller = new AbortController();
  const abortFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 92, filename: 'abort.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/abort' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(CHUNK_BYTES) }), body: new Response(payload.subarray(0, CHUNK_BYTES)).body },
    async () => { controller.abort(); throw new Error('aborted'); }
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 92, name: 'abort.mp4', destDir: abortDir, request: abortFetch, signal: controller.signal }), /取消/);
  assert.deepEqual(await fs.readdir(abortDir), []);
});

test('matchSubtitle 优先 .srt/.vtt 且 selectAutoSubtitles 跳过已勾选字幕', () => {
  const best = matchSubtitle('第01讲.mp4', [
    { name: '第01讲.ass', path: 'a.ass' },
    { name: '第01讲.vtt', path: 'a.vtt' },
    { name: '第01讲.srt', path: 'a.srt' }
  ]);
  assert.equal(best.name, '第01讲.srt');

  const entries = [
    { fsid: 1, name: '第01讲.mp4', isDir: false },
    { fsid: 2, name: '第01讲.srt', isDir: false },
    { fsid: 3, name: '第02讲.mp4', isDir: false },
    { fsid: 4, name: '第02讲.ass', isDir: false },
    { fsid: 5, name: '第02讲.vtt', isDir: false },
    { fsid: 6, name: '第03讲.srt', isDir: false },
    { fsid: 7, name: '第01讲.vtt', isDir: false }
  ];
  const auto = selectAutoSubtitles(
    entries,
    [{ fsid: 1, name: '第01讲.mp4' }, { fsid: 3, name: '第02讲.mp4' }],
    [{ fsid: 2, name: '第01讲.srt' }]
  );
  // 第01讲.srt 已勾选，跳过第01讲.srt 和同主干第01讲.vtt；第02讲 跳过 .ass 只选 .vtt；第03讲 未选媒体不配
  assert.deepEqual(auto.map(item => item.name), ['第02讲.vtt']);
});

test('分片中途流断开回滚 .part 到已提交偏移，后续续传仍逐字节一致', async (t) => {
  const dir = await temporary(t);
  const payload = Buffer.alloc(CHUNK_BYTES + 1024 * 256, 0x51);
  const chunk0 = payload.subarray(0, CHUNK_BYTES);
  const chunk1 = payload.subarray(CHUNK_BYTES);

  const dropStream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk1.subarray(0, 64 * 1024));
      controller.error(new Error('socket reset'));
    }
  });
  const firstFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 95, filename: 'drop.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/drop' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(chunk0.length) }), body: new Response(chunk0).body },
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(chunk1.length) }), body: dropStream }
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 95, name: 'drop.mp4', destDir: dir, request: firstFetch }), /下载中断/);
  const partStat = await fs.stat(path.join(dir, 'drop.mp4.part'));
  assert.equal(partStat.size, CHUNK_BYTES, '第 1 片写半截断线后，.part 应回滚截断到已提交 offset');
  const savedState = JSON.parse(await fs.readFile(path.join(dir, 'drop.mp4.state'), 'utf8'));
  assert.equal(savedState.downloaded, CHUNK_BYTES);

  const secondFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 95, filename: 'drop.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/drop' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(chunk1.length) }), body: new Response(chunk1).body }
  ]);
  const res = await download({ token: 'AT', fsid: 95, name: 'drop.mp4', destDir: dir, request: secondFetch });
  assert.deepEqual(await fs.readFile(res.path), payload);
  assert.deepEqual(await fs.readdir(dir), ['drop.mp4']);
});

test('dlink 刷新无结果时保留原始错误详情并清理残留，刷新遇 403/404 也清理残留', async (t) => {
  const payload = Buffer.alloc(CHUNK_BYTES + 1024, 0x37);

  // 1) 403 后刷新返回空 dlink：仍抛出原始 errno -6 翻译且清理 .part/.state
  const dir1 = await temporary(t);
  const noDlinkFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 96, filename: 'nodlink.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/old' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(CHUNK_BYTES) }), body: new Response(payload.subarray(0, CHUNK_BYTES)).body },
    jsonResponse({ errno: -6 }, { status: 403 }),
    jsonResponse({ errno: 0, list: [{ fsid: 96, filename: 'nodlink.mp4', size: payload.length, dlink: '' }] })
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 96, name: 'nodlink.mp4', destDir: dir1, request: noDlinkFetch }), /提取码/);
  assert.deepEqual(await fs.readdir(dir1), []);

  // 2) 403 后刷新 fileMetas 返回 HTTP 404 终态错误：清理 .part/.state
  const dir2 = await temporary(t);
  const refresh404Fetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 97, filename: 'ref404.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/old' }] }),
    { ok: true, status: 206, headers: new Headers({ 'content-length': String(CHUNK_BYTES) }), body: new Response(payload.subarray(0, CHUNK_BYTES)).body },
    jsonResponse({ errno: -1 }, { status: 403 }),
    jsonResponse({}, { status: 404 })
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 97, name: 'ref404.mp4', destDir: dir2, request: refresh404Fetch }), /404/);
  assert.deepEqual(await fs.readdir(dir2), []);

  // 3) 响应体缺失时清理残留
  const dir3 = await temporary(t);
  const emptyBodyFetch = fakeFetch([
    jsonResponse({ errno: 0, list: [{ fsid: 98, filename: 'nobody.mp4', size: payload.length, dlink: 'https://d.pcs.baidu.com/file/nobody' }] }),
    { ok: true, status: 200, headers: new Headers({ 'content-length': String(payload.length) }), body: null }
  ]);
  await assert.rejects(() => download({ token: 'AT', fsid: 98, name: 'nobody.mp4', destDir: dir3, request: emptyBodyFetch }), /下载中断/);
  assert.deepEqual(await fs.readdir(dir3), []);
});
