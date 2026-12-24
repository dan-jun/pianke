'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { encodeQrMatrix, encodeQrSvg } = require('../qr.cjs');
const { MemoryCookieJar, fetchWithJar, stripJsonp, parseCookieString } = require('../pan-cookies.cjs');
const baiduShare = require('../baidu-share.cjs');
const quark = require('../quark.cjs');
const { CHUNK_BYTES } = require('../baidu.cjs');
const { createPanHandlers } = require('../ipc/pan-ipc.cjs');
const { parseSubtitles, decodeSubtitles } = require('../content.cjs');

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kGp8AAAAASUVORK5CYII=',
  'base64'
);

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-pan-share-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

test('qr.cjs encodes short, medium, and long URLs into valid SVG data URLs', () => {
  const shortRes = encodeQrSvg('hello');
  assert.equal(shortRes.version, 1);
  assert.equal(shortRes.size, 21);
  assert.match(shortRes.dataUrl, /^data:image\/svg\+xml;base64,/);

  const quarkUrl = 'https://su.quark.cn/4_eMHBJ?token=tok1234567890&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400';
  const medRes = encodeQrMatrix(quarkUrl, { level: 'M' });
  assert.ok(medRes.version >= 8 && medRes.version <= 12);
  assert.equal(medRes.modules.length, medRes.size);
  // Top-left finder pattern corner is always dark
  assert.equal(medRes.modules[0][0], true);
  assert.equal(medRes.modules[0][6], true);
  assert.equal(medRes.modules[6][0], true);
  assert.equal(medRes.modules[1][1], false);

  assert.throws(() => encodeQrMatrix(''), /不能为空/);
  assert.throws(() => encodeQrMatrix('x'.repeat(2000)), /过长/);
});

test('pan-cookies.cjs MemoryCookieJar and fetchWithJar preserve cookies across redirects and isolate domains', async t => {
  const jar = new MemoryCookieJar();
  jar.setFromHeaderLine('BDUSS=secret1; Domain=.baidu.com; Path=/', 'https://passport.baidu.com/login');
  jar.setFromHeaderLine('STOKEN=st1; Path=/disk', 'https://pan.baidu.com/disk/home');
  jar.setFromHeaderLine('EVIL=x; Domain=evil.com; Path=/', 'https://pan.baidu.com/disk/home');

  assert.equal(jar.getCookieHeader('https://pan.baidu.com/disk/home'), 'STOKEN=st1; BDUSS=secret1');
  assert.equal(jar.getCookieHeader('https://pan.baidu.com/other'), 'BDUSS=secret1');
  assert.equal(jar.getCookieHeader('https://evil.com/'), '');

  assert.equal(stripJsonp('cb_1({"ok":true});'), '{"ok":true}');
  assert.deepEqual(parseCookieString('bduss=A; stoken=B; extra=C', ['BDUSS', 'STOKEN']), { BDUSS: 'A', STOKEN: 'B' });

  const srv = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, {
        Location: '/finish',
        'Set-Cookie': ['A=1; Path=/', 'B=2; Path=/']
      });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ cookie: req.headers.cookie || '', method: req.method }));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());

  const base = `http://127.0.0.1:${srv.address().port}`;
  const reqJar = new MemoryCookieJar();
  const finalRes = await fetchWithJar(reqJar, `${base}/start`, { method: 'POST', body: 'x=1' });
  const body = await finalRes.json();
  assert.equal(body.method, 'GET');
  assert.match(body.cookie, /A=1/);
  assert.match(body.cookie, /B=2/);
});

function startMockBaiduShareServer() {
  const BIG_SIZE = CHUNK_BYTES + 256 * 1024 + 19;
  const bigBuf = Buffer.alloc(BIG_SIZE, 0x51);
  const subText = '1\n00:00:00,000 --> 00:00:03,000\n百度分享字幕第一句\n';
  const files = new Map([
    ['9007199254740999123', { name: '第01讲 极限.mp4', buf: bigBuf }],
    ['9007199254740999124', { name: '第01讲 极限.srt', buf: Buffer.from(subText, 'utf8') }],
    ['1002', { name: '第02讲 导数.mp4', buf: Buffer.from('lesson-2-bytes', 'utf8') }]
  ]);

  const state = {
    qrPolls: 0,
    verifyAttempts: 0,
    sdAttempts: 0,
    transientChunkFail: true,
    cdnHits: 0
  };

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (status, obj, extraHeaders = {}) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(payload);
    };

    if (u.pathname === '/v2/api/getqrcode') {
      return json(200, { errno: 0, sign: 'qr-sign-1', imgurl: `http://127.0.0.1:${srv.address().port}/qr.png` });
    }
    if (u.pathname === '/qr.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(ONE_PIXEL_PNG);
    }
    if (u.pathname === '/channel/unicast') {
      state.qrPolls += 1;
      if (state.qrPolls === 1) return json(200, { errno: 0, channel_v: JSON.stringify({ status: 1 }) });
      return json(200, { errno: 0, channel_v: JSON.stringify({ status: 0, v: 'TMP-QR-BDUSS' }) });
    }
    if (u.pathname === '/v3/login/main/qrbdusslogin') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript',
        'Set-Cookie': 'BDUSS=BD-QR-1234567890123456; Path=/'
      });
      return res.end("bd__cbs__pianke({'errInfo': {'no': '0', 'msg': ''}})");
    }
    if (u.pathname === '/v3/login/api/auth/') {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${srv.address().port}/disk/home`,
        'Set-Cookie': 'STOKEN=ST-QR-XYZ; Path=/'
      });
      return res.end();
    }
    if (u.pathname === '/disk/home') {
      res.writeHead(200);
      return res.end('ok');
    }
    if (u.pathname === '/api/loginStatus') {
      const ck = String(req.headers.cookie || '');
      if (!ck.includes('BDUSS=BD-QR-1234567890123456') && !ck.includes('BDUSS=MANUAL-BDUSS-123456')) {
        return json(200, { errno: -6 });
      }
      return json(200, {
        errno: 0,
        login_info: { username: '百度测试号', uk: 88990011, vip_level: 3, bdstoken: 'BDSTOK-1' }
      });
    }
    if (u.pathname === '/rest/2.0/membership/user') {
      return json(200, {
        error_code: 0,
        current_product: { detail_cluster: 'svip' },
        level_info: { current_level: 5 },
        product_infos: [{ detail_cluster: 'svip', end_time: Math.floor(Date.now() / 1000) + 864000 }]
      });
    }
    if (u.pathname === '/s/1ShareAbc') {
      res.writeHead(200, { 'Set-Cookie': 'PANPSC=psc1; Path=/' });
      return res.end('<html>share</html>');
    }
    if (u.pathname === '/share/verify') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      state.verifyAttempts += 1;
      if (form.get('pwd') !== 'ab12') return json(200, { errno: -9 });
      if (form.get('vcode') !== 'CAP1') return json(200, { errno: -12 });
      return json(200, { errno: 0, randsk: 'RANDSK%2B1' });
    }
    if (u.pathname === '/api/getcaptcha') {
      const prod = u.searchParams.get('prod');
      return json(200, {
        errno: 0,
        vcode_str: `VCSTR-${prod}`,
        vcode_img: `http://127.0.0.1:${srv.address().port}/genimage?VCSTR-${prod}`
      });
    }
    if (u.pathname === '/genimage') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(ONE_PIXEL_PNG);
    }
    if (u.pathname === '/share/list') {
      const ck = String(req.headers.cookie || '');
      if (!ck.includes('BDCLND=RANDSK')) return json(200, { errno: -9 });
      const dir = u.searchParams.get('dir') || '';
      if (dir === '/高数') {
        const raw = `{
          "errno": 0,
          "list": [
            {"fs_id": 9007199254740999123, "isdir": 0, "size": ${BIG_SIZE}, "server_filename": "第01讲 极限.mp4", "path": "/高数/第01讲 极限.mp4", "server_mtime": 1700000001},
            {"fs_id": 9007199254740999124, "isdir": 0, "size": ${Buffer.byteLength(subText)}, "server_filename": "第01讲 极限.srt", "path": "/高数/第01讲 极限.srt", "server_mtime": 1700000002},
            {"fs_id": 1002, "isdir": 0, "size": 14, "server_filename": "第02讲 导数.mp4", "path": "/高数/第02讲 导数.mp4", "server_mtime": 1700000003}
          ]
        }`;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(raw);
      }
      return json(200, {
        errno: 0,
        share_id: 556677,
        uk: 112233,
        title: '高数',
        list: [{ fs_id: 900, isdir: 1, size: 0, server_filename: '高数', path: '/高数', server_mtime: 1700000000 }]
      });
    }
    if (u.pathname === '/share/tplconfig') {
      return json(200, { errno: 0, data: { sign: 'SIG-OK', timestamp: 1700000100 } });
    }
    if (u.pathname === '/api/sharedownload') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      assert.equal(u.searchParams.get('bdstoken'), 'BDSTOK-1');
      if (form.get('vcode_input') !== 'DL99') return json(200, { errno: -20 });
      const fids = String(form.get('fid_list') || '').replace(/[\[\]\s"]/g, '').split(',').filter(Boolean);
      const item = files.get(fids[0]);
      if (!item) return json(200, { errno: -9 });
      return json(200, {
        errno: 0,
        list: [{ dlink: `http://127.0.0.1:${srv.address().port}/dlink/${fids[0]}`, size: item.buf.length }]
      });
    }
    if (u.pathname.startsWith('/dlink/')) {
      const fid = u.pathname.split('/').pop();
      if (req.headers['user-agent'] !== 'netdisk;P2SP;3.0.20.88') {
        res.writeHead(403);
        return res.end();
      }
      res.writeHead(302, { Location: `http://127.0.0.1:${srv.address().port}/cdn/${fid}` });
      return res.end();
    }
    if (u.pathname.startsWith('/cdn/')) {
      const fid = u.pathname.split('/').pop();
      const item = files.get(fid);
      if (!item) { res.writeHead(404); return res.end(); }
      state.cdnHits += 1;
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), item.buf.length - 1) : item.buf.length - 1;
        if (start > 0 && state.transientChunkFail) {
          state.transientChunkFail = false;
          res.writeHead(503);
          return res.end();
        }
        const slice = item.buf.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Length': slice.length,
          'Content-Range': `bytes ${start}-${end}/${item.buf.length}`
        });
        return res.end(slice);
      }
      res.writeHead(200, { 'Content-Length': item.buf.length });
      return res.end(item.buf);
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      resolve({
        base,
        state,
        bigBuf,
        close: () => new Promise(done => { srv.closeAllConnections?.(); srv.close(() => done()); })
      });
    });
  });
}

test('baidu-share.cjs: link parsing, QR/cookie login, captcha challenge, 64-bit fsid, Range resume download', async t => {
  const srv = await startMockBaiduShareServer();
  t.after(() => srv.close());
  const dir = await temporary(t);

  // 1) Share link parsing
  const p1 = baiduShare.parseShareInput('复制这段内容后打开百度网盘App，链接：https://pan.baidu.com/s/1ShareAbc 提取码: ab12');
  assert.equal(p1.surlFull, '1ShareAbc');
  assert.equal(p1.surl, 'ShareAbc');
  assert.equal(p1.pwd, 'ab12');
  const p2 = baiduShare.parseShareInput('https://yun.baidu.com/share/init?surl=ShareAbc&pwd=xy99');
  assert.equal(p2.surlFull, '1ShareAbc');
  assert.equal(p2.pwd, 'xy99');
  const p3 = baiduShare.parseShareInput('https://pan.baidu.com/s/1ShareAbc?pwd=ab12复制这段内容打开百度网盘');
  assert.equal(p3.surlFull, '1ShareAbc');
  assert.equal(p3.pwd, 'ab12');
  assert.throws(() => baiduShare.parseShareInput('https://example.com/nope'), /百度网盘分享链接/);

  // 2) QR login flow: start -> scanned -> confirmed (with STOKEN + VIP)
  const qrClient = baiduShare.createQrClient();
  const qr = await qrClient.startQr({ hosts: srv.base });
  assert.equal(qr.id, 'qr-sign-1');
  assert.match(qr.imageDataUrl, /^data:image\/png;base64,/);
  const poll1 = await qrClient.pollQr(qr.id, { hosts: srv.base });
  assert.equal(poll1.state, 'scanned');
  const poll2 = await qrClient.pollQr(qr.id, { hosts: srv.base });
  assert.equal(poll2.state, 'confirmed');
  assert.equal(poll2.cookies.BDUSS, 'BD-QR-1234567890123456');
  assert.equal(poll2.cookies.STOKEN, 'ST-QR-XYZ');
  assert.equal(poll2.account.nickname, '百度测试号');
  assert.equal(poll2.account.isVIP, true);
  assert.match(poll2.account.vipLabel, /超级会员 V5/);

  // Manual cookie login + expired cookie check
  const manual = await baiduShare.loginWithCookie('MANUAL-BDUSS-123456', { hosts: srv.base });
  assert.equal(manual.cookies.BDUSS, 'MANUAL-BDUSS-123456');
  await assert.rejects(() => baiduShare.loginWithCookie('BAD-EXPIRED-BDUSS-1234', { hosts: srv.base }), /失效/);

  // Schemeless host-prefixed imgurl (actual Baidu API behavior) & non-image HTML rejection
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const seenImgUrls = [];
  const hostQr = await baiduShare.createQrClient().startQr({
    hosts: 'https://passport.baidu.com',
    fetchImpl: async url => {
      seenImgUrls.push(url);
      if (url.includes('/v2/api/getqrcode')) {
        return new Response(JSON.stringify({ errno: 0, sign: 's-host', imgurl: 'passport.baidu.com/v2/api/qrcode?sign=s-host' }), { status: 200 });
      }
      return new Response(pngBytes, { status: 200 });
    }
  });
  assert.equal(seenImgUrls[1], 'https://passport.baidu.com/v2/api/qrcode?sign=s-host');
  assert.match(hostQr.imageDataUrl, /^data:image\/png;base64,/);
  await assert.rejects(() => baiduShare.createQrClient().startQr({
    hosts: srv.base,
    fetchImpl: async url => {
      if (url.includes('/v2/api/getqrcode')) {
        return new Response(JSON.stringify({ errno: 0, sign: 's-html', imgurl: `${srv.base}/v2/api/qrcode?sign=s-html` }), { status: 200 });
      }
      return new Response('<!DOCTYPE html><html>not-png</html>', { status: 200 });
    }
  }), /二维码图片格式无效/);

  // 3) Open share with wrong password -> NEED_PASSWORD
  await assert.rejects(
    () => baiduShare.openShare({ url: 'https://pan.baidu.com/s/1ShareAbc', pwd: 'xxxx', hosts: srv.base }),
    err => err.code === 'NEED_PASSWORD' && err.wrongPassword === true
  );

  // 4) Open share with captcha challenge during verify -> browse subdir -> check 64-bit fsid precision
  const captchas = [];
  const session = await baiduShare.openShare({
    url: '链接 https://pan.baidu.com/s/1ShareAbc 提取码：ab12',
    hosts: srv.base,
    onCaptcha: async c => {
      captchas.push(c);
      assert.match(c.imageDataUrl, /^data:image\/png;base64,/);
      return 'CAP1';
    }
  });
  assert.equal(captchas.length, 1);
  assert.equal(session.entries.length, 1);
  assert.equal(session.entries[0].name, '高数');

  const subDir = await baiduShare.listShareDir(session, '/高数', { hosts: srv.base });
  assert.equal(subDir.entries.length, 3);
  const videoEntry = subDir.entries.find(e => e.name === '第01讲 极限.mp4');
  // Must NOT suffer JS Number precision loss!
  assert.equal(videoEntry.fsid, '9007199254740999123');

  // 5) Download big >4MB file: hits sharedownload captcha (-20), transient 503 on chunk 2, then resumes cleanly
  const dlCaptcha = async c => (c.stage === 'shareverify' ? 'CAP1' : 'DL99');
  await assert.rejects(
    () => baiduShare.downloadShareFile({
      cookies: poll2.cookies,
      surlFull: session.surlFull,
      pwd: session.pwd,
      shareId: session.shareId,
      uk: session.uk,
      fsid: videoEntry.fsid,
      name: videoEntry.name,
      size: videoEntry.size,
      destDir: dir,
      hosts: srv.base,
      onCaptcha: dlCaptcha
    }),
    /503/
  );
  const midFiles = (await fs.readdir(dir)).sort();
  assert.deepEqual(midFiles, ['第01讲 极限.mp4.part', '第01讲 极限.mp4.state']);

  const progress = [];
  const doneVideo = await baiduShare.downloadShareFile({
    cookies: poll2.cookies,
    surlFull: session.surlFull,
    pwd: session.pwd,
    shareId: session.shareId,
    uk: session.uk,
    fsid: videoEntry.fsid,
    name: videoEntry.name,
    size: videoEntry.size,
    destDir: dir,
    hosts: srv.base,
    onCaptcha: dlCaptcha,
    onProgress: e => progress.push(e)
  });
  assert.equal(doneVideo.size, srv.bigBuf.length);
  assert.equal(sha256(await fs.readFile(doneVideo.path)), sha256(srv.bigBuf));
  assert.deepEqual(await fs.readdir(dir), ['第01讲 极限.mp4']);
  assert.equal(progress.at(-1).written, srv.bigBuf.length);

  // 6) Subtitle auto-pairing & download
  const subEntry = subDir.entries.find(e => e.name === '第01讲 极限.srt');
  const subFile = await baiduShare.downloadShareFile({
    cookies: poll2.cookies,
    surlFull: session.surlFull,
    pwd: session.pwd,
    shareId: session.shareId,
    uk: session.uk,
    fsid: subEntry.fsid,
    name: subEntry.name,
    size: subEntry.size,
    destDir: path.join(dir, 'baidu-subs'),
    hosts: srv.base,
    onCaptcha: dlCaptcha
  });
  const cues = parseSubtitles(decodeSubtitles(await fs.readFile(subFile.path)));
  assert.equal(cues.length, 1);
  assert.match(cues[0].text, /百度分享字幕/);
});

function startMockQuarkServer() {
  const BIG_SIZE = CHUNK_BYTES + 128 * 1024 + 7;
  const bigBuf = Buffer.alloc(BIG_SIZE, 0x3a);
  const subBuf = Buffer.from('1\n00:00:00,000 --> 00:00:02,000\n夸克字幕\n', 'utf8');

  const state = {
    qrPolls: 0,
    tempDirCreated: false,
    tempDirFid: 'temp-dir-fid',
    savedFids: [],
    deletedFids: [],
    taskPolls: 0,
    freeSpace: 50 * 1024 * 1024,
    ownShareFid: 'own-fid-1',
    failDelete: false
  };

  const shareItems = [
    { fid: 'q-dir-1', file_name: '第一单元', size: 0, dir: true, updated_at: 1700000000000, share_fid_token: 'st-dir-1' },
    { fid: 'q-vid-1', file_name: '01_线性空间.mp4', size: BIG_SIZE, dir: false, updated_at: 1700000001000, share_fid_token: 'tok-anon-vid' },
    { fid: 'q-sub-1', file_name: '01_线性空间.srt', size: subBuf.length, dir: false, updated_at: 1700000002000, share_fid_token: 'tok-anon-sub' },
    { fid: state.ownShareFid, file_name: '02_自己的分享.mp4', size: 8, dir: false, updated_at: 1700000003000, share_fid_token: 'tok-anon-own' }
  ];

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (status, obj, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };
    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return Buffer.concat(chunks).toString('utf8');
    };

    if (u.pathname === '/cas/ajax/getTokenForQrcodeLogin') {
      return json(200, { status: 2000000, data: { members: { token: 'q-qr-tok-1' } } });
    }
    if (u.pathname === '/cas/ajax/getServiceTicketByQrcodeToken') {
      state.qrPolls += 1;
      if (state.qrPolls === 1) return json(200, { status: 50004001, message: 'waiting' });
      return json(200, { status: 2000000, data: { members: { service_ticket: 'Q-ST-99' } } });
    }
    if (u.pathname === '/account/info') {
      if (u.searchParams.get('st') === 'Q-ST-99') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': '__pus=PUS-123; Path=/'
        });
        return res.end(JSON.stringify({ success: true }));
      }
      const ck = String(req.headers.cookie || '');
      if (!ck.includes('__pus=PUS-123')) return json(200, { success: false });
      return json(200, { success: true, data: { nickname: '夸克测试号' } });
    }
    if (u.pathname === '/1/clouddrive/member') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': '__puus=PUUS-FRESH; Path=/'
      });
      return res.end(JSON.stringify({
        code: 0,
        data: {
          member_type: 'SUPER_VIP',
          total_capacity: 100 * 1024 * 1024,
          use_capacity: 100 * 1024 * 1024 - state.freeSpace
        }
      }));
    }
    if (u.pathname === '/1/clouddrive/share/sharepage/token') {
      const body = JSON.parse(await readBody());
      if (body.pwd_id === 'missing') return json(404, { status: 404, code: 41006, message: '分享不存在' });
      if (body.passcode !== '8899') return json(200, { code: 41008, message: '提取码错误' });
      const authed = String(req.headers.cookie || '').includes('__pus=PUS-123');
      return json(200, { code: 0, data: { stoken: authed ? 'STOKEN-AUTH' : 'STOKEN-ANON', title: '线性代数分享' } });
    }
    if (u.pathname === '/1/clouddrive/share/sharepage/detail') {
      const authed = String(req.headers.cookie || '').includes('__pus=PUS-123');
      const pdir = u.searchParams.get('pdir_fid') || '0';
      if (pdir === 'q-dir-1') {
        return json(200, {
          code: 0,
          metadata: { _total: 1 },
          data: { list: [{ fid: 'q-subfile-1', file_name: '子目录视频.mp4', size: 6, dir: false, updated_at: 1700000004000, share_fid_token: authed ? 'tok-auth-subfile' : 'tok-anon-subfile' }] }
        });
      }
      return json(200, {
        code: 0,
        metadata: { _total: shareItems.length },
        data: {
          list: shareItems.map(it => ({
            ...it,
            share_fid_token: authed ? it.share_fid_token.replace('anon', 'auth') : it.share_fid_token
          }))
        }
      });
    }
    if (u.pathname === '/1/clouddrive/file/sort') {
      const pdir = u.searchParams.get('pdir_fid');
      if (pdir === '0') {
        const list = state.tempDirCreated
          ? [{ fid: state.tempDirFid, file_name: quark.TEMP_DIR_NAME, dir: true, updated_at: Date.now() }]
          : [];
        return json(200, { code: 0, metadata: { _total: list.length }, data: { list } });
      }
      if (pdir === state.tempDirFid) {
        const list = state.savedFids
          .filter(fid => !state.deletedFids.includes(fid))
          .map(fid => ({ fid, file_name: 'temp-' + fid, dir: false, updated_at: Date.now() - 3 * 3600 * 1000 }));
        return json(200, { code: 0, metadata: { _total: list.length }, data: { list } });
      }
      return json(200, { code: 0, metadata: { _total: 0 }, data: { list: [] } });
    }
    if (u.pathname === '/1/clouddrive/file') {
      const body = JSON.parse(await readBody());
      assert.equal(body.file_name, quark.TEMP_DIR_NAME);
      state.tempDirCreated = true;
      return json(200, { code: 0, data: { fid: state.tempDirFid } });
    }
    if (u.pathname === '/1/clouddrive/share/sharepage/save') {
      const body = JSON.parse(await readBody());
      assert.equal(body.stoken, 'STOKEN-AUTH');
      assert.match(body.fid_token_list[0], /^tok-auth-/);
      if (body.fid_list[0] === state.ownShareFid) {
        return json(200, { code: 41017, message: '不能转存自己的分享' });
      }
      state.taskPolls = 0;
      const tempFid = 'temp-fid-' + body.fid_list[0];
      state.savedFids.push(tempFid);
      return json(200, { code: 0, data: { task_id: 'task-' + tempFid } });
    }
    if (u.pathname === '/1/clouddrive/task') {
      state.taskPolls += 1;
      const taskId = u.searchParams.get('task_id') || '';
      const tempFid = taskId.replace(/^task-/, '');
      if (state.taskPolls === 1) return json(200, { code: 0, data: { status: 0 } });
      return json(200, { code: 0, data: { status: 2, save_as: { save_as_top_fids: [tempFid] } } });
    }
    if (u.pathname === '/1/clouddrive/file/download') {
      assert.match(String(req.headers['user-agent'] || ''), /quark-cloud-drive/);
      const body = JSON.parse(await readBody());
      const fid = body.fids[0];
      return json(200, { code: 0, data: [{ download_url: `http://127.0.0.1:${srv.address().port}/qcdn/${fid}` }] });
    }
    if (u.pathname === '/1/clouddrive/file/delete') {
      if (state.failDelete) return json(200, { code: 50000, message: '模拟删除失败' });
      const body = JSON.parse(await readBody());
      for (const f of body.filelist || []) state.deletedFids.push(f);
      return json(200, { code: 0, data: {} });
    }
    if (u.pathname.startsWith('/qcdn/')) {
      const ck = String(req.headers.cookie || '');
      if (!ck.includes('__puus=PUUS-FRESH')) {
        res.writeHead(412);
        return res.end();
      }
      const fid = u.pathname.split('/').pop();
      const origFid = fid.replace(/^temp-fid-/, '');
      const payload = origFid === 'q-vid-1' ? bigBuf : origFid === 'q-sub-1' ? subBuf : Buffer.from('own-data', 'utf8');
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), payload.length - 1) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, { 'Content-Length': slice.length, 'Content-Range': `bytes ${start}-${end}/${payload.length}` });
        return res.end(slice);
      }
      res.writeHead(200, { 'Content-Length': payload.length });
      return res.end(payload);
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      resolve({
        base,
        state,
        bigBuf,
        close: () => new Promise(done => { srv.closeAllConnections?.(); srv.close(() => done()); })
      });
    });
  });
}

test('quark.cjs: QR login + __puus refresh, share browse, controlled temp transfer & guaranteed cleanup', async t => {
  const srv = await startMockQuarkServer();
  t.after(() => srv.close());
  const dir = await temporary(t);

  // 1) Parse share link (including glued Chinese text after ?pwd=)
  const parsed = quark.parseShareInput('我用夸克网盘分享了「线性代数」，链接：https://pan.quark.cn/s/abc123def 提取码：8899');
  assert.equal(parsed.pwdId, 'abc123def');
  assert.equal(parsed.pwd, '8899');
  const glued = quark.parseShareInput('https://pan.quark.cn/s/abc123def?pwd=8899打开夸克App');
  assert.equal(glued.pwdId, 'abc123def');
  assert.equal(glued.pwd, '8899');

  // 2) QR login: start -> waiting -> confirmed with __puus & capacity
  const qrClient = quark.createQrClient();
  const qr = await qrClient.startQr({ hosts: srv.base });
  assert.equal(qr.id, 'q-qr-tok-1');
  assert.match(qr.imageDataUrl, /^data:image\/svg\+xml;base64,/);
  const w = await qrClient.pollQr(qr.id, { hosts: srv.base });
  assert.equal(w.state, 'waiting');
  const ok = await qrClient.pollQr(qr.id, { hosts: srv.base });
  assert.equal(ok.state, 'confirmed');
  assert.equal(ok.cookies.__pus, 'PUS-123');
  assert.equal(ok.cookies.__puus, 'PUUS-FRESH');
  assert.equal(ok.account.nickname, '夸克测试号');
  assert.equal(ok.account.vipLabel, '超级会员');

  // 3) Share open & extraction code validation
  await assert.rejects(
    () => quark.openShare({ url: 'https://pan.quark.cn/s/abc123def', pwd: '0000', hosts: srv.base }),
    err => err.code === 'NEED_PASSWORD'
  );
  const session = await quark.openShare({ url: 'https://pan.quark.cn/s/abc123def', pwd: '8899', hosts: srv.base });
  assert.equal(session.entries.length, 4);
  const sub = await quark.listShareDir(session, 'q-dir-1', { hosts: srv.base });
  assert.equal(sub.entries[0].name, '子目录视频.mp4');

  // 4) Transfer -> PC-UA Range download -> guaranteed temp file deletion
  const vid = session.entries.find(e => e.fid === 'q-vid-1');
  const updatedCookies = [];
  const res = await quark.downloadShareFile({
    cookies: { __pus: 'PUS-123' }, // Deliberately missing __puus; refreshCookies must populate it
    onCookiesUpdated: c => updatedCookies.push(c),
    pwdId: session.pwdId,
    passcode: session.passcode,
    fid: vid.fid,
    pdirFid: vid.pdirFid,
    name: vid.name,
    size: vid.size,
    destDir: dir,
    hosts: srv.base,
    pollIntervalMs: 10
  });
  assert.equal(res.size, srv.bigBuf.length);
  assert.equal(sha256(await fs.readFile(res.path)), sha256(srv.bigBuf));
  assert.equal(updatedCookies[0].__puus, 'PUUS-FRESH');
  assert.ok(srv.state.deletedFids.includes('temp-fid-q-vid-1'), 'Temp file must be deleted after download');

  // 5) Own share (41017): downloads directly and NEVER deletes user's original file
  const own = session.entries.find(e => e.fid === srv.state.ownShareFid);
  const deletedBeforeOwn = srv.state.deletedFids.length;
  const ownRes = await quark.downloadShareFile({
    cookies: ok.cookies,
    pwdId: session.pwdId,
    passcode: session.passcode,
    fid: own.fid,
    pdirFid: own.pdirFid,
    name: own.name,
    size: own.size,
    destDir: dir,
    hosts: srv.base,
    pollIntervalMs: 10
  });
  assert.equal(await fs.readFile(ownRes.path, 'utf8'), 'own-data');
  assert.equal(srv.state.deletedFids.length, deletedBeforeOwn, 'Own share must not delete original file');

  // 6) Insufficient free space rejects cleanly before transfer
  srv.state.freeSpace = 100;
  await assert.rejects(
    () => quark.downloadShareFile({
      cookies: ok.cookies,
      pwdId: session.pwdId,
      passcode: session.passcode,
      fid: vid.fid,
      pdirFid: vid.pdirFid,
      name: vid.name,
      size: vid.size,
      destDir: dir,
      hosts: srv.base
    }),
    /剩余空间不足/
  );
  srv.state.freeSpace = 50 * 1024 * 1024;

  // 7) Abort mid-download STILL cleans up temp file in Quark drive AND local .part file
  const abortDir = await temporary(t);
  const controller = new AbortController();
  srv.state.deletedFids.length = 0;
  await assert.rejects(
    () => quark.downloadShareFile({
      cookies: ok.cookies,
      pwdId: session.pwdId,
      passcode: session.passcode,
      fid: vid.fid,
      pdirFid: vid.pdirFid,
      name: vid.name,
      size: vid.size,
      destDir: abortDir,
      hosts: srv.base,
      pollIntervalMs: 10,
      signal: controller.signal,
      onProgress: ({ written }) => { if (written > 0) controller.abort(); }
    }),
    /取消/
  );
  assert.ok(srv.state.deletedFids.includes('temp-fid-q-vid-1'), 'Temp file must be deleted even on abort');
  assert.deepEqual(await fs.readdir(abortDir), [], 'Local .part files must be cleaned on abort');

  // 8) Stale cleanup in controlled temp folder + cleanupWarning propagation when delete fails
  srv.state.savedFids.push('stale-orphan-1');
  const cleaned = await quark.cleanupTempFolder(ok.cookies, { hosts: srv.base });
  assert.equal(cleaned.deletedCount, 1);
  assert.ok(srv.state.deletedFids.includes('stale-orphan-1'));

  srv.state.failDelete = true;
  const warnRes = await quark.downloadShareFile({
    cookies: ok.cookies,
    pwdId: session.pwdId,
    passcode: session.passcode,
    fid: vid.fid,
    pdirFid: vid.pdirFid,
    name: vid.name,
    size: vid.size,
    destDir: dir,
    hosts: srv.base,
    pollIntervalMs: 10
  });
  assert.match(warnRes.cleanupWarning, /模拟删除失败/);
  srv.state.failDelete = false;
});

test('ipc/pan-ipc.cjs: status never leaks secrets and panCaptchaSubmit resolves/cancels cleanly', async t => {
  const userData = await temporary(t);
  let baiduSettings = { appKey: 'AK-1', encryptedSecretKey: Buffer.from('enc:SK-1').toString('base64') };
  const handlers = createPanHandlers({
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from('enc:' + s, 'utf8'),
      decryptString: buf => {
        const str = buf.toString('utf8');
        if (!str.startsWith('enc:')) throw new Error('bad');
        return str.slice(4);
      }
    },
    getWin: () => null,
    getWebServer: () => null,
    getBaiduSettings: () => baiduSettings,
    writeBaiduSettings: next => { baiduSettings = next; },
    baiduStatus: () => ({ hasApp: true, appKey: 'AK-1', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
    downloadDirectory: () => userData,
    parseSubtitles,
    decodeSubtitles,
    put: x => x,
    defaultPrompt: '',
    notifyProjects: () => {}
  });

  const bdStatus = handlers.baiduStatus();
  assert.equal(bdStatus.hasApp, true);
  assert.equal(bdStatus.cookieAuthorized, false);
  assert.equal(bdStatus.cookieAccount, null);
  assert.equal(JSON.stringify(bdStatus).includes('BDUSS'), false);

  const qkStatus = handlers.quarkStatus();
  assert.equal(qkStatus.authorized, false);
  assert.equal(qkStatus.account, null);

  assert.equal(handlers.panCaptchaSubmit({ challengeId: 'non-existent', code: '1234' }), false);
  assert.equal(await handlers.baiduQrPoll({ id: 'missing' }).then(r => r.state), 'expired');
  assert.equal(await handlers.quarkQrPoll({ id: 'missing' }).then(r => r.state), 'expired');
});

test('ipc/pan-ipc.cjs E2E: Baidu & Quark QR login, encrypted persistence, captcha, subtitle pairing, progress events, and stale sweep', async t => {
  const baiduSrv = await startMockBaiduShareServer();
  const quarkSrv = await startMockQuarkServer();
  t.after(() => Promise.all([baiduSrv.close(), quarkSrv.close()]));

  const userData = await temporary(t);
  const dlDir = path.join(userData, 'downloads');
  let baiduSettings = {};
  const ipcEvents = [];
  const sseEvents = [];
  const projects = [];
  let notifyCount = 0;

  const handlers = createPanHandlers({
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from('enc:' + s, 'utf8'),
      decryptString: buf => {
        const str = buf.toString('utf8');
        if (!str.startsWith('enc:')) throw new Error('bad');
        return str.slice(4);
      }
    },
    getWin: () => ({
      isDestroyed: () => false,
      webContents: { send: (ch, payload) => ipcEvents.push({ ch, payload }) }
    }),
    getWebServer: () => ({ broadcast: (ev, payload) => sseEvents.push({ ev, payload }) }),
    getBaiduSettings: () => baiduSettings,
    writeBaiduSettings: next => { baiduSettings = next; },
    baiduStatus: () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
    downloadDirectory: () => dlDir,
    parseSubtitles,
    decodeSubtitles,
    put: project => { projects.push(project); return project; },
    defaultPrompt: 'default-prompt',
    notifyProjects: () => { notifyCount += 1; },
    baiduHosts: baiduSrv.base,
    quarkHosts: quarkSrv.base,
    pollIntervalMs: 10
  });

  // Auto-reply to desk:pan-captcha events
  const originalPush = ipcEvents.push.bind(ipcEvents);
  ipcEvents.push = item => {
    originalPush(item);
    if (item.ch === 'desk:pan-captcha') {
      const code = item.payload.stage === 'shareverify' ? 'CAP1' : 'DL99';
      queueMicrotask(() => handlers.panCaptchaSubmit({ challengeId: item.payload.challengeId, code }));
    }
    return ipcEvents.length;
  };

  // --- Baidu E2E through ipc/pan-ipc.cjs ---
  const bQr = await handlers.baiduQrStart();
  assert.equal(bQr.id, 'qr-sign-1');
  const bPoll1 = await handlers.baiduQrPoll({ id: bQr.id });
  assert.equal(bPoll1.state, 'scanned');
  const bPoll2 = await handlers.baiduQrPoll({ id: bQr.id });
  assert.equal(bPoll2.state, 'confirmed');
  assert.equal(bPoll2.status.cookieAuthorized, true);
  assert.ok(baiduSettings.encryptedCookieAuth, 'Baidu cookies must be persisted encrypted');
  assert.equal(JSON.stringify(bPoll2).includes('BD-QR-1234567890123456'), false, 'Secrets must not appear in poll response');

  const bOpen = await handlers.baiduShareOpen({ url: 'https://pan.baidu.com/s/1ShareAbc 提取码：ab12' });
  assert.equal(bOpen.needsLogin, false);
  const bSub = await handlers.baiduShareList({ sessionId: bOpen.sessionId, dir: '/高数' });
  const bVid = bSub.entries.find(e => e.name === '第01讲 极限.mp4');
  // First attempt hits mock server's simulated transient 503 on chunk 2, then second attempt resumes cleanly
  await assert.rejects(
    () => handlers.baiduShareImport({
      sessionId: bOpen.sessionId,
      dir: '/高数',
      files: [{ fsid: bVid.fsid, name: bVid.name, size: bVid.size }]
    }),
    /503/
  );
  const bImport = await handlers.baiduShareImport({
    sessionId: bOpen.sessionId,
    dir: '/高数',
    files: [{ fsid: bVid.fsid, name: bVid.name, size: bVid.size }]
  });
  assert.equal(bImport.created.length, 1);
  assert.equal(bImport.created[0].sourceType, 'baidu');
  assert.equal(bImport.created[0].segments.length, 1);
  assert.match(bImport.created[0].segments[0].text, /百度分享字幕/);
  assert.ok(ipcEvents.some(e => e.ch === 'desk:baidu-progress'));
  assert.ok(sseEvents.some(e => e.ev === 'baidu'));
  assert.ok(ipcEvents.some(e => e.ch === 'desk:pan-captcha'));

  const bOut = handlers.baiduCookieLogout();
  assert.equal(bOut.cookieAuthorized, false);

  // --- Quark E2E through ipc/pan-ipc.cjs (including lazy stale sweep + cleanupWarnings) ---
  const qQr = await handlers.quarkQrStart();
  assert.equal(qQr.id, 'q-qr-tok-1');
  assert.equal((await handlers.quarkQrPoll({ id: qQr.id })).state, 'waiting');
  const qPoll2 = await handlers.quarkQrPoll({ id: qQr.id });
  assert.equal(qPoll2.state, 'confirmed');
  assert.equal(qPoll2.status.authorized, true);
  assert.equal(JSON.stringify(qPoll2).includes('PUS-123'), false, 'Quark cookies must not appear in poll response');

  const qOpen = await handlers.quarkShareOpen({ url: 'https://pan.quark.cn/s/abc123def 提取码：8899' });
  assert.equal(qOpen.needsLogin, false);
  const qVid = qOpen.entries.find(e => e.fid === 'q-vid-1');

  // Seed a stale orphan in Quark temp dir; first quarkShareImport should auto-sweep it
  quarkSrv.state.tempDirCreated = true;
  quarkSrv.state.savedFids.push('stale-crash-leftover');
  quarkSrv.state.failDelete = true;
  const qImport = await handlers.quarkShareImport({
    sessionId: qOpen.sessionId,
    dir: qOpen.dir,
    dirId: qOpen.dirId,
    files: [{ fsid: qVid.fsid, fid: qVid.fid, pdirFid: qVid.pdirFid, name: qVid.name, size: qVid.size }]
  });
  assert.equal(qImport.created.length, 1);
  assert.equal(qImport.created[0].sourceType, 'quark');
  assert.equal(qImport.created[0].segments.length, 1);
  assert.match(qImport.created[0].segments[0].text, /夸克字幕/);
  assert.ok(qImport.cleanupWarnings.length >= 1, 'cleanupWarnings must surface failed temp-file cleanup');
  assert.match(qImport.cleanupWarnings[0], /模拟删除失败/);
  assert.ok(ipcEvents.some(e => e.ch === 'desk:quark-progress'));
  assert.ok(sseEvents.some(e => e.ev === 'quark'));

  quarkSrv.state.failDelete = false;
  const qCleaned = await handlers.quarkCleanupTemp();
  assert.ok(qCleaned.deletedCount >= 1);
  assert.ok(notifyCount >= 2);
  const qOut = handlers.quarkCookieLogout();
  assert.equal(qOut.authorized, false);
});

test('ipc/pan-folder-utils.cjs: recursive scan, cycle/dedup, 200-video cap, and leaf-folder disambiguation', async () => {
  const {
    collectPanEntriesRecursive,
    matchSubtitleForFile,
    buildFolderCollectionPlan
  } = require('../ipc/pan-folder-utils.cjs');
  const { classifyName, selectAutoSubtitles, matchSubtitle } = require('../baidu.cjs');

  const tree = {
    '/高数': [
      { fsid: 'd1', name: '第1章', isDir: true, path: '/高数/第1章' }
    ],
    '/高数/第1章': [
      { fsid: 'f1', name: '01.mp4', isDir: false, size: 10, path: '/高数/第1章/01.mp4' },
      { fsid: 's1', name: '01.srt', isDir: false, size: 5, path: '/高数/第1章/01.srt' },
      { fsid: 'd1', name: '循环', isDir: true, path: '/高数/第1章' } // cycle
    ],
    '/线代': [
      { fsid: 'd2', name: '第1章', isDir: true, path: '/线代/第1章' }
    ],
    '/线代/第1章': [
      { fsid: 'f2', name: '01.mp4', isDir: false, size: 10, path: '/线代/第1章/01.mp4' },
      { fsid: 's2', name: '01.vtt', isDir: false, size: 5, path: '/线代/第1章/01.vtt' },
      { fsid: 'f2', name: '01.mp4', isDir: false, size: 10, path: '/线代/第1章/01.mp4' } // dup
    ],
    '/大目录': Array.from({ length: 201 }, (_, i) => ({
      fsid: `big-${i}`, name: `v${i}.mp4`, isDir: false, size: 1, path: `/大目录/v${i}.mp4`
    }))
  };

  const scanned = await collectPanEntriesRecursive({
    items: [
      { fsid: 'd-math', name: '高数', isDir: true, path: '/高数' },
      { fsid: 'd-alg', name: '线代', isDir: true, path: '/线代' }
    ],
    baseDir: '/',
    listDir: async ({ dir }) => ({ dir, entries: tree[dir] || [] }),
    classifyName,
    selectAutoSubtitles
  });
  assert.equal(scanned.media.length, 2);
  assert.equal(scanned.subtitles.length, 2);

  // Same-directory subtitle pairing even when disk name is deduplicated
  const savedSubs = [
    { name: '01.srt', origName: '01.srt', path: '/tmp/01.srt', parentDir: '/高数/第1章' },
    { name: '01 (1).vtt', origName: '01.vtt', path: '/tmp/01 (1).vtt', parentDir: '/线代/第1章' }
  ];
  const m1 = matchSubtitleForFile(scanned.media[0], savedSubs, matchSubtitle, '01.mp4');
  const m2 = matchSubtitleForFile(scanned.media[1], savedSubs, matchSubtitle, '01 (1).mp4');
  assert.equal(m1.parentDir, '/高数/第1章');
  assert.equal(m2.parentDir, '/线代/第1章');

  // Disambiguation
  const plan = buildFolderCollectionPlan([
    { projectId: 'p1', parentDir: '/高数/第1章' },
    { projectId: 'p2', parentDir: '/线代/第1章' },
    { projectId: 'p3', parentDir: '/第2章' },
    { projectId: 'p4', parentDir: '/' }
  ]);
  assert.deepEqual(plan, [
    { name: '高数 / 第1章', projectIds: ['p1'] },
    { name: '线代 / 第1章', projectIds: ['p2'] },
    { name: '第2章', projectIds: ['p3'] }
  ]);

  // 200-video cap
  await assert.rejects(
    () => collectPanEntriesRecursive({
      items: [{ fsid: 'd-big', name: '大目录', isDir: true, path: '/大目录' }],
      baseDir: '/',
      listDir: async ({ dir }) => ({ dir, entries: tree[dir] || [] }),
      classifyName,
      selectAutoSubtitles
    }),
    /超过 200 个视频/
  );

  // Checked subtitle in one folder must not suppress auto-subtitle with same stem in another scanned folder,
  // and flat item with explicit path must keep its own parentDir even when baseDir is '/'.
  const crossDir = await collectPanEntriesRecursive({
    items: [
      { fsid: 'f1', name: '01.mp4', isDir: false, size: 10, path: '/高数/第1章/01.mp4' },
      { fsid: 's1', name: '01.srt', isDir: false, size: 5, path: '/高数/第1章/01.srt' },
      { fsid: 'd-alg', name: '线代', isDir: true, path: '/线代' }
    ],
    baseDir: '/',
    listDir: async ({ dir }) => ({ dir, entries: tree[dir] || [] }),
    classifyName,
    selectAutoSubtitles
  });
  assert.equal(crossDir.media[0].parentDir, '/高数/第1章');
  assert.ok(crossDir.subtitles.some(s => s.parentDir === '/线代/第1章' && s.name === '01.vtt'));
});

test('ipc/pan-ipc.cjs: Baidu & Quark share folder import creates per-folder collections & enforces 200-video cap', async t => {
  const baiduSrv = await startMockBaiduShareServer();
  const quarkSrv = await startMockQuarkServer();
  t.after(() => Promise.all([baiduSrv.close(), quarkSrv.close()]));

  const userData = await temporary(t);
  const dlDir = path.join(userData, 'downloads');
  const collectionTools = require('../collections.cjs');
  let baiduSettings = {};
  let collections = [];
  let challengeCount = 0;

  const handlers = createPanHandlers({
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from('enc:' + s, 'utf8'),
      decryptString: buf => buf.toString('utf8').slice(4)
    },
    getWin: () => ({
      isDestroyed: () => false,
      webContents: {
        send: (ch, payload) => {
          if (ch === 'desk:pan-captcha') {
            challengeCount += 1;
            const code = payload.stage === 'shareverify' ? 'CAP1' : 'DL99';
            queueMicrotask(() => handlers.panCaptchaSubmit({ challengeId: payload.challengeId, code }));
          }
        }
      }
    }),
    getWebServer: () => null,
    getBaiduSettings: () => baiduSettings,
    writeBaiduSettings: next => { baiduSettings = next; },
    baiduStatus: () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
    downloadDirectory: () => dlDir,
    parseSubtitles,
    decodeSubtitles,
    put: project => project,
    defaultPrompt: '',
    notifyProjects: () => {},
    baiduHosts: baiduSrv.base,
    quarkHosts: quarkSrv.base,
    pollIntervalMs: 10,
    getCollections: () => collections,
    saveCollections: next => { collections = next; return collections; },
    collectionTools
  });

  // Login Baidu & Quark
  const bQr = await handlers.baiduQrStart();
  await handlers.baiduQrPoll({ id: bQr.id });
  await handlers.baiduQrPoll({ id: bQr.id });
  const qQr = await handlers.quarkQrStart();
  await handlers.quarkQrPoll({ id: qQr.id });
  await handlers.quarkQrPoll({ id: qQr.id });

  // 1) Baidu share: select folder 高数 (isDir: true) -> recursive scan -> creates collection 高数
  const bOpen = await handlers.baiduShareOpen({ url: 'https://pan.baidu.com/s/1ShareAbc 提取码：ab12' });
  const bDirEntry = bOpen.entries.find(e => e.isDir && e.name === '高数');
  const bRes = await handlers.baiduShareImport({
    sessionId: bOpen.sessionId,
    dir: '/',
    files: [{ fsid: bDirEntry.fsid, name: bDirEntry.name, isDir: true, path: bDirEntry.path }]
  });
  assert.equal(bRes.created.length, 1);
  assert.equal(bRes.collections.length, 1);
  assert.equal(bRes.collections[0].name, '高数');
  assert.deepEqual(bRes.collections[0].projectIds, [bRes.created[0].id]);
  assert.ok(challengeCount >= 1);

  // 2) Baidu share with groupByFolder: false does not create new collections
  const prevCount = collections.length;
  const bResNoGroup = await handlers.baiduShareImport({
    sessionId: bOpen.sessionId,
    dir: '/',
    groupByFolder: false,
    files: [{ fsid: bDirEntry.fsid, name: bDirEntry.name, isDir: true, path: bDirEntry.path }]
  });
  assert.equal(bResNoGroup.collections.length, 0);
  assert.equal(collections.length, prevCount);

  // 3) Quark share: select folder 第一单元 (isDir: true) -> recursive scan -> creates collection 第一单元
  const qOpen = await handlers.quarkShareOpen({ url: 'https://pan.quark.cn/s/abc123def 提取码：8899' });
  const qDirEntry = qOpen.entries.find(e => e.isDir && e.name === '第一单元');
  const qRes = await handlers.quarkShareImport({
    sessionId: qOpen.sessionId,
    dir: '/',
    dirId: '0',
    files: [{ fsid: qDirEntry.fsid, fid: qDirEntry.fid, pdirFid: qDirEntry.pdirFid, isDir: true, path: qDirEntry.path, name: qDirEntry.name }]
  });
  assert.equal(qRes.created.length, 1);
  assert.equal(qRes.collections.length, 1);
  assert.equal(qRes.collections[0].name, '第一单元');
  assert.deepEqual(qRes.collections[0].projectIds, [qRes.created[0].id]);

  // 4) 200-video cap validation on Quark share
  const over200 = Array.from({ length: 201 }, (_, i) => ({
    fsid: `ov-${i}`, fid: `ov-${i}`, pdirFid: '0', isDir: false, name: `v${i}.mp4`, size: 10
  }));
  await assert.rejects(
    () => handlers.quarkShareImport({
      sessionId: qOpen.sessionId,
      dir: '/',
      dirId: '0',
      files: over200
    }),
    /超过 200 个视频/
  );
});

test('ipc/pan-ipc.cjs: 损坏的 quark-settings.json 启动读取时保留备份而非静默清空', async t => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-quark-corrupt-'));
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
  const qFile = path.join(userDataDir, 'quark-settings.json');
  await fs.writeFile(qFile, '{broken quark json', 'utf8');

  const handlers = createPanHandlers({
    app: { getPath: () => userDataDir },
    safeStorage: { isEncryptionAvailable: () => false },
    getWin: () => null,
    getWebServer: () => null,
    getBaiduSettings: () => ({}),
    writeBaiduSettings: () => {},
    baiduStatus: () => ({}),
    downloadDirectory: () => userDataDir,
    parseSubtitles: () => [],
    decodeSubtitles: b => b.toString('utf8'),
    put: p => p,
    defaultPrompt: () => '',
    notifyProjects: () => {},
    getCollections: () => [],
    saveCollections: () => {},
    collectionTools: {}
  });
  const st = handlers.quarkStatus();
  assert.equal(st.authorized, false);
  const files = await fs.readdir(userDataDir);
  const backup = files.find(f => f.startsWith('quark-settings.json.corrupt-'));
  assert.ok(backup, '应保留损坏夸克配置的备份文件');
  assert.equal(await fs.readFile(path.join(userDataDir, backup), 'utf8'), '{broken quark json');
});

test('ipc/ai-ipc.cjs: batchGenerate 对无字幕但有媒体的网盘视频先自动转写再总结', async () => {
  const { createAiHandlers } = require('../ipc/ai-ipc.cjs');
  const seq = [];
  const store = {
    p1: { id: 'p1', title: '百度视频', mediaPath: 'C:/fake.mp4', segments: [], notes: null }
  };
  const ai = createAiHandlers({
    app: { getPath: () => os.tmpdir() },
    jobs: new Set(),
    findProject: id => store[id],
    put: p => { store[p.id] = p; return p; },
    transcribeProject: async id => {
      seq.push('transcribe:' + id);
      store[id].segments = [{ id: 's1', start: 0, end: 2, text: '转写字幕' }];
      return store[id];
    },
    generateNote: async id => {
      seq.push('generate:' + id);
      assert.ok(store[id].segments.length > 0, '生成总结前必须已有字幕');
      store[id].notes = { text: '批量总结完成', citations: [] };
      return store[id];
    },
    visionModelSettings: () => ({})
  });
  const res = await ai.batchGenerate({ ids: ['p1'], prompt: '总结', summary: {} });
  assert.deepEqual(seq, ['transcribe:p1', 'generate:p1']);
  assert.equal(res.done[0].ok, true);
});
