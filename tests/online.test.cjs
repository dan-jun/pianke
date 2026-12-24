const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const {
  importOnline, probeOnlineCollection, extractBatchVideoUrls, validateUrl, describeFailure,
  parseOnlineProgressLine, resolveCookieLoginTarget, formatNetscapeCookies, hosts
} = require('../online.cjs');

const url = 'https://www.youtube.com/watch?v=example';
async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-online-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function fakeSpawn(callback) {
  return (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.emit('close', null); return true; };
    setImmediate(() => callback({ child, args, options, executable }));
    return child;
  };
}

test('only accepts supported HTTPS hosts without credentials or custom ports', () => {
  assert.equal(validateUrl(url), url);
  for (const bad of ['http://youtube.com/watch', 'https://youtube.com.evil.test/', 'https://user:password@youtube.com/', 'https://youtube.com:444/', 'file:///etc/passwd', 'http://127.0.0.1/']) {
    assert.throws(() => validateUrl(bad));
  }
});

test('accepts b23.tv short links and digs them out of share text', () => {
  const short = 'https://b23.tv/AbCd123';
  // 纯短链：手机 App 点"复制链接"拿到的就是它
  assert.equal(validateUrl(short), short);
  // 分享到微信/QQ 的那整段文案
  assert.equal(validateUrl('【三分钟学会冒泡排序】 ' + short), short);
  // 后面还跟着文字和中文标点
  assert.equal(validateUrl('看这个 ' + short + '，讲得不错'), short);
  // 链接尾部带句读
  assert.equal(validateUrl(short + '。'), short);
  assert.equal(validateUrl('【标题】' + short + '）'), short);
  // 完整 bilibili 链接同样能从文案里捞出来
  assert.equal(validateUrl('分享 https://www.bilibili.com/video/BV1xx411c7mD 一起看'), 'https://www.bilibili.com/video/BV1xx411c7mD');
  // 一个链接都没有的文本还是要报错，不能让它去跑 yt-dlp
  assert.throws(() => validateUrl('随便一段没有链接的话'), /有效的在线视频链接/);
  assert.throws(() => validateUrl(''), /有效的在线视频链接/);
});

test('imports media and preferred subtitle without browser cookies', async t => {
  const directory = await temporary(t);
  const result = await importOnline(url, { directory, spawnProcess: fakeSpawn(async ({ child, args, options }) => {
    assert.equal(options.shell, false);
    for (const flag of ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-playlist', '--no-exec']) assert.ok(args.includes(flag));
    assert.equal(args.at(-1), url);
    const output = args[args.indexOf('-o') + 1];
    await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
    await fs.writeFile(output.replace('%(ext)s', 'en.vtt'), 'WEBVTT');
    await fs.writeFile(output.replace('%(ext)s', 'zh-Hans.vtt'), 'WEBVTT');
    child.stdout.emit('data', Buffer.from('"测试标题"\n'));
    child.emit('close', 0);
  }) });
  assert.equal(result.title, '测试标题');
  assert.equal(path.basename(result.mediaPath), 'media.mp4');
  assert.equal(path.basename(result.subtitlePath), 'media.zh-Hans.vtt');
});

test('passes a cookies file when one is configured', async t => {
  const directory = await temporary(t);
  let seen = [];
  const result = await importOnline(url, { directory, cookiesFile: 'C:/tmp/cookies.txt', spawnProcess: fakeSpawn(async ({ child, args }) => {
    seen = args;
    const output = args[args.indexOf('-o') + 1];
    await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
    child.emit('close', 0);
  }) });
  assert.ok(seen.includes('--cookies'), '有 cookies 要传给 yt-dlp');
  assert.equal(seen[seen.indexOf('--cookies') + 1], 'C:/tmp/cookies.txt');
  assert.ok(!seen.includes('--no-cookies'), '配了 cookies 就不要再说 --no-cookies');
  assert.equal(path.basename(result.mediaPath), 'media.mp4');
});

test('turns yt-dlp stderr into a readable reason', () => {
  assert.match(describeFailure('ERROR: [youtube] x: Sign in to confirm you are not a bot.'), /登录校验/);
  assert.match(describeFailure('ERROR: [bilibili] x: This video is members-only'), /需要登录或权限/);
  assert.match(describeFailure('ERROR: Unsupported URL: https://x'), /下载失败/);
  assert.match(describeFailure(''), /下载失败/);
});

test('reports failure and removes incomplete downloads', async t => {
  const directory = await temporary(t);
  await assert.rejects(importOnline(url, { directory, spawnProcess: fakeSpawn(({ child }) => child.emit('close', 1)) }), /下载失败/);
  // 有 stderr 时要把原因翻成人话
  await assert.rejects(importOnline(url, { directory, spawnProcess: fakeSpawn(({ child }) => {
    child.stderr.emit('data', Buffer.from('ERROR: [youtube] x: Sign in to confirm you are not a bot.' + '\n'));
    child.emit('close', 1);
  }) }), /登录校验/);
  assert.deepEqual(await fs.readdir(directory), []);
  await assert.rejects(importOnline(url, { directory, spawnProcess: fakeSpawn(({ child }) => child.emit('error', new Error('ENOENT'))) }), /安装/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('cancels an active download and cleans up', async t => {
  const directory = await temporary(t);
  const controller = new AbortController();
  await assert.rejects(importOnline(url, { directory, signal: controller.signal, spawnProcess: fakeSpawn(() => controller.abort()) }), /取消/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('resolves PIANKE_YTDLP, --ffmpeg-location, --js-runtimes and omits missing tools', async t => {
  const directory = await temporary(t);
  const binDir = await temporary(t);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const fakeFfmpeg = path.join(binDir, 'ffmpeg' + suffix);
  const fakeNode = path.join(binDir, 'node' + suffix);
  const fakeYtdlp = path.join(binDir, 'yt-dlp' + suffix);
  await Promise.all([
    fs.writeFile(fakeFfmpeg, 'stub'),
    fs.writeFile(fakeNode, 'stub'),
    fs.writeFile(fakeYtdlp, 'stub')
  ]);

  const prev = { ytdlp: process.env.PIANKE_YTDLP, ffmpeg: process.env.PIANKE_FFMPEG, node: process.env.PIANKE_NODE, path: process.env.PATH };
  try {
    process.env.PIANKE_YTDLP = fakeYtdlp;
    process.env.PIANKE_FFMPEG = fakeFfmpeg;
    process.env.PIANKE_NODE = fakeNode;
    process.env.PATH = '';

    let captured = null;
    await importOnline(url, {
      directory,
      spawnProcess: fakeSpawn(async ({ child, args, executable }) => {
        captured = { executable, args };
        const output = args[args.indexOf('-o') + 1];
        await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
        child.emit('close', 0);
      })
    });
    assert.equal(captured.executable, fakeYtdlp);
    assert.equal(captured.args[captured.args.indexOf('--ffmpeg-location') + 1], path.resolve(fakeFfmpeg));
    assert.equal(captured.args[captured.args.indexOf('--js-runtimes') + 1], 'node:' + path.resolve(fakeNode));
    for (const flag of ['--progress', '--newline', '--progress-template', '--retries', '--fragment-retries', '--extractor-retries', '--retry-sleep', '--socket-timeout']) {
      assert.ok(captured.args.includes(flag), 'missing flag ' + flag);
    }

    delete process.env.PIANKE_YTDLP;
    process.env.PIANKE_FFMPEG = path.join(binDir, 'missing-ffmpeg' + suffix);
    delete process.env.PIANKE_NODE;
    process.env.PATH = '';

    let missingCaptured = null;
    await importOnline(url, {
      directory,
      spawnProcess: fakeSpawn(async ({ child, args, executable }) => {
        missingCaptured = { executable, args };
        const output = args[args.indexOf('-o') + 1];
        await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
        child.emit('close', 0);
      })
    });
    assert.equal(missingCaptured.executable, 'yt-dlp');
    assert.ok(!missingCaptured.args.includes('--ffmpeg-location'));
    assert.ok(!missingCaptured.args.includes('--js-runtimes'));
  } finally {
    if (prev.ytdlp === undefined) delete process.env.PIANKE_YTDLP; else process.env.PIANKE_YTDLP = prev.ytdlp;
    if (prev.ffmpeg === undefined) delete process.env.PIANKE_FFMPEG; else process.env.PIANKE_FFMPEG = prev.ffmpeg;
    if (prev.node === undefined) delete process.env.PIANKE_NODE; else process.env.PIANKE_NODE = prev.node;
    if (prev.path === undefined) delete process.env.PATH; else process.env.PATH = prev.path;
  }
});

test('requests expanded subtitle languages and ranks Chinese variants before English', async t => {
  const directory = await temporary(t);
  let seenLangs = '';
  const runWithSubs = async files => importOnline(url, {
    directory,
    spawnProcess: fakeSpawn(async ({ child, args }) => {
      seenLangs = args[args.indexOf('--sub-langs') + 1];
      const output = args[args.indexOf('-o') + 1];
      await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
      for (const ext of files) await fs.writeFile(output.replace('%(ext)s', ext), 'WEBVTT');
      child.emit('close', 0);
    })
  });

  const aiOverEn = await runWithSubs(['en.vtt', 'ai-zh.vtt']);
  assert.equal(seenLangs, 'ai-zh,zh-Hans,zh-CN,zh-Hant,zh-TW,zh-HK,zh,en,en-orig');
  assert.equal(path.basename(aiOverEn.subtitlePath), 'media.ai-zh.vtt');

  const tradOverEnOrig = await runWithSubs(['en-orig.srt', 'zh-TW.srt']);
  assert.equal(path.basename(tradOverEnOrig.subtitlePath), 'media.zh-TW.srt');

  const hansOverAi = await runWithSubs(['ai-zh.vtt', 'zh-Hans.vtt']);
  assert.equal(path.basename(hansOverAi.subtitlePath), 'media.zh-Hans.vtt');

  const enOrigOnly = await runWithSubs(['en-orig.vtt']);
  assert.equal(path.basename(enOrigOnly.subtitlePath), 'media.en-orig.vtt');
});

test('accepts .flv and .ts downloaded media extensions', async t => {
  const directory = await temporary(t);
  for (const ext of ['flv', 'ts']) {
    const result = await importOnline(url, {
      directory,
      spawnProcess: fakeSpawn(async ({ child, args }) => {
        const output = args[args.indexOf('-o') + 1];
        await fs.writeFile(output.replace('%(ext)s', ext), 'media');
        child.emit('close', 0);
      })
    });
    assert.equal(path.basename(result.mediaPath), 'media.' + ext);
  }
});

test('parseOnlineProgressLine parses download/postprocess progress and ignores malformed lines', () => {
  const dl = parseOnlineProgressLine('PIANKE_PROGRESS ' + JSON.stringify({
    status: 'downloading',
    downloaded_bytes: 512000,
    total_bytes: 1024000,
    speed: 2097152,
    eta: 4,
    _percent: 50
  }));
  assert.deepEqual(dl, {
    stage: 'downloading',
    status: 'downloading',
    percent: 50,
    downloadedBytes: 512000,
    totalBytes: 1024000,
    speedBytes: 2097152,
    speedText: '2.0 MB/s',
    etaSeconds: 4,
    postprocessor: ''
  });

  const est = parseOnlineProgressLine('PIANKE_PROGRESS ' + JSON.stringify({
    status: 'downloading',
    downloaded_bytes: 250,
    total_bytes: null,
    total_bytes_estimate: 1000,
    speed: 51200,
    _percent_str: ' 25.0%'
  }));
  assert.equal(est.percent, 25);
  assert.equal(est.totalBytes, 1000);
  assert.equal(est.speedText, '50 KB/s');

  const pp = parseOnlineProgressLine('PIANKE_POSTPROCESS ' + JSON.stringify({
    status: 'started',
    postprocessor: 'Merger'
  }));
  assert.equal(pp.stage, 'postprocessing');
  assert.equal(pp.postprocessor, 'Merger');

  for (const bad of [
    null,
    undefined,
    123,
    '',
    'ordinary log line',
    '"Video Title"',
    'PIANKE_PROGRESS not-json',
    'PIANKE_PROGRESS null',
    'PIANKE_PROGRESS []',
    'PIANKE_PROGRESS "string"',
    'PIANKE_PROGRESS {}',
    'PIANKE_POSTPROCESS not-json',
    'PIANKE_POSTPROCESS {}'
  ]) {
    assert.equal(parseOnlineProgressLine(bad), null);
  }
});

test('streams split progress lines without losing final title or abort cleanup', async t => {
  const directory = await temporary(t);
  const events = [];
  const result = await importOnline(url, {
    directory,
    onProgress: info => {
      events.push(info);
      if (events.length === 1) throw new Error('listener error must not abort download');
    },
    spawnProcess: fakeSpawn(async ({ child, args }) => {
      const output = args[args.indexOf('-o') + 1];
      await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
      // Emit >64KB of progress chatter split across chunks before the title line.
      const filler = 'PIANKE_PROGRESS ' + JSON.stringify({ status: 'downloading', downloaded_bytes: 10, total_bytes: 100, speed: 1024, _percent: 10 }) + '\n';
      for (let i = 0; i < 650; i += 1) child.stdout.emit('data', Buffer.from(filler));
      child.stdout.emit('data', Buffer.from('PIANKE_PROGRESS {"status":"down'));
      child.stdout.emit('data', Buffer.from('loading","downloaded_bytes":80,"total_bytes":100,"_percent":80}\n'));
      child.stderr.emit('data', Buffer.from('PIANKE_POSTPROCESS {"status":"started","postprocessor":"Merger"}\n'));
      child.stdout.emit('data', Buffer.from('"超长进度后的真实标题"\n'));
      child.emit('close', 0);
    })
  });
  assert.equal(result.title, '超长进度后的真实标题');
  assert.equal(events.length, 652);
  assert.equal(events.at(-2).percent, 80);
  assert.equal(events.at(-1).stage, 'postprocessing');

  const controller = new AbortController();
  const cancelEvents = [];
  await assert.rejects(importOnline(url, {
    directory,
    signal: controller.signal,
    onProgress: info => cancelEvents.push(info),
    spawnProcess: fakeSpawn(async ({ child, args }) => {
      const output = args[args.indexOf('-o') + 1];
      await fs.writeFile(output + '.part', 'partial');
      child.stdout.emit('data', Buffer.from('PIANKE_PROGRESS {"status":"downloading","_percent":33}\n'));
      controller.abort();
    })
  }), /取消/);
  assert.equal(cancelEvents.length, 1);
  assert.equal(cancelEvents[0].percent, 33);
  assert.deepEqual(await fs.readdir(directory), [path.basename(path.dirname(result.mediaPath))]);
});

test('decodes multi-byte UTF-8 title split across raw Buffer chunks without setEncoding', async t => {
  const directory = await temporary(t);
  const result = await importOnline(url, {
    directory,
    spawnProcess: fakeSpawn(async ({ child, args }) => {
      const output = args[args.indexOf('-o') + 1];
      await fs.writeFile(output.replace('%(ext)s', 'mp4'), 'media');
      // Omit setEncoding to verify StringDecoder inside createLineReader handles split UTF-8 bytes.
      const titleLine = Buffer.from('"分段中文标题"\n', 'utf8');
      child.stdout.emit('data', titleLine.subarray(0, 3));
      child.stdout.emit('data', titleLine.subarray(3, 7));
      child.stdout.emit('data', titleLine.subarray(7));
      child.emit('close', 0);
    })
  });
  assert.equal(result.title, '分段中文标题');
});

test('probeOnlineCollection prefers ugc_season over pages and caps at 200 entries', async () => {
  const bvid = 'BV1xx411c7mD';
  const episodes = Array.from({ length: 205 }, (_, i) => ({
    bvid: `BV1xx411c${String(i).padStart(3, '0')}`.slice(0, 12),
    title: `第 ${i + 1} 集`,
    arc: { duration: 120 + i }
  }));
  episodes[3].bvid = bvid;
  const seen = [];
  const result = await probeOnlineCollection(`https://www.bilibili.com/video/${bvid}/?p=2`, {
    fetchImpl: async (target, init) => {
      seen.push({ target, init });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          title: '单P标题',
          pages: [{ page: 1, part: 'p1', duration: 10 }, { page: 2, part: 'p2', duration: 20 }],
          ugc_season: {
            title: '高等数学合集',
            sections: [{ episodes }]
          }
        }
      }), { status: 200 });
    }
  });
  assert.equal(seen.length, 1);
  assert.match(seen[0].target, /^https:\/\/api\.bilibili\.com\/x\/web-interface\/view\?bvid=BV1xx411c7mD$/);
  assert.equal(result.kind, '合集');
  assert.equal(result.title, '高等数学合集');
  assert.equal(result.current, 3);
  assert.equal(result.entries.length, 200);
  assert.deepEqual(result.entries[0], {
    url: `https://www.bilibili.com/video/${episodes[0].bvid}/`,
    id: episodes[0].bvid,
    title: '第 1 集',
    duration: 120
  });
});

test('probeOnlineCollection resolves b23.tv redirect, detects ?p=N for multi-P, and passes matching cookies', async t => {
  const dir = await temporary(t);
  const cookiesFile = path.join(dir, 'cookies.txt');
  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 3600;
  await fs.writeFile(cookiesFile, [
    '# Netscape HTTP Cookie File',
    `#HttpOnly_.bilibili.com\tTRUE\t/\tFALSE\t${future}\tSESSDATA\tsecret_sess`,
    `.bilibili.com\tTRUE\t/\tFALSE\t0\tbili_jct\tcsrf123`,
    `.bilibili.com\tTRUE\t/\tFALSE\t${past}\texpired_ck\tbad`,
    `.youtube.com\tTRUE\t/\tFALSE\t${future}\tYSC\tother`
  ].join('\n'), 'utf8');

  const requests = [];
  const pages = Array.from({ length: 205 }, (_, i) => ({
    page: i + 1,
    part: `小节 ${i + 1}`,
    duration: 60 + i
  }));
  const result = await probeOnlineCollection('【好课分享】https://b23.tv/ShortAbc。', {
    cookiesFile,
    fetchImpl: async (target, init) => {
      requests.push({ target, headers: init?.headers || {}, redirect: init?.redirect });
      if (target === 'https://b23.tv/ShortAbc') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.bilibili.com/video/BV1hu4m1P7Mu?p=3&spm_id_from=333' }
        });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          title: '分P总课程',
          pages
        }
      }), { status: 200 });
    }
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].redirect, 'manual');
  assert.match(requests[1].target, /bvid=BV1hu4m1P7Mu/);
  assert.equal(requests[1].headers.Cookie, 'SESSDATA=secret_sess; bili_jct=csrf123');
  assert.equal(result.kind, '分P');
  assert.equal(result.title, '分P总课程');
  assert.equal(result.current, 2);
  assert.equal(result.entries.length, 200);
  assert.deepEqual(result.entries[2], {
    url: 'https://www.bilibili.com/video/BV1hu4m1P7Mu/?p=3',
    id: 'BV1hu4m1P7Mu_p3',
    title: 'P3  小节 3',
    duration: 62
  });
});

test('probeOnlineCollection returns null cleanly on single-episode, non-Bilibili, unsafe redirect, error, or timeout', async () => {
  let called = 0;
  assert.equal(await probeOnlineCollection('https://www.youtube.com/watch?v=example', {
    fetchImpl: async () => { called += 1; return new Response('{}'); }
  }), null);
  assert.equal(await probeOnlineCollection('not-a-link', {
    fetchImpl: async () => { called += 1; return new Response('{}'); }
  }), null);
  assert.equal(called, 0);

  // Single-episode Bilibili video
  assert.equal(await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD', {
    fetchImpl: async () => new Response(JSON.stringify({
      code: 0,
      data: { title: '单集', pages: [{ page: 1, part: 'p1', duration: 50 }] }
    }), { status: 200 })
  }), null);

  // Unsafe redirect target out of Bilibili
  assert.equal(await probeOnlineCollection('https://b23.tv/Evil123', {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/BV1xx411c7mD' } })
  }), null);

  // API error / HTTP error / malformed JSON
  assert.equal(await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD', {
    fetchImpl: async () => new Response(JSON.stringify({ code: -404, message: 'not found' }), { status: 200 })
  }), null);
  assert.equal(await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD', {
    fetchImpl: async () => new Response('bad', { status: 502 })
  }), null);
  assert.equal(await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD', {
    fetchImpl: async () => { throw new Error('network down'); }
  }), null);

  // Timeout
  assert.equal(await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD', {
    timeoutMs: 15,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
    })
  }), null);
});

test('probeOnlineCollection handles 5-hop b23.tv redirect and ugc_season page.duration/data.title fallbacks', async () => {
  let hopCount = 0;
  const result = await probeOnlineCollection('https://b23.tv/Hop0', {
    fetchImpl: async target => {
      if (target.startsWith('https://b23.tv/')) {
        hopCount += 1;
        const next = hopCount < 5
          ? `https://b23.tv/Hop${hopCount}`
          : 'https://www.bilibili.com/video/BV1xx411c7mD/';
        return new Response(null, { status: 302, headers: { location: next } });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          title: '主视频标题兜底',
          ugc_season: {
            title: '',
            sections: [{
              episodes: [
                { bvid: 'BV1xx411c7mD', title: '第1集', page: { duration: 95 } },
                { bvid: 'BV1yy411c7mE', title: '第2集', page: { duration: 110 } }
              ]
            }]
          }
        }
      }), { status: 200 });
    }
  });
  assert.equal(hopCount, 5);
  assert.equal(result.kind, '合集');
  assert.equal(result.title, '主视频标题兜底');
  assert.equal(result.current, 0);
  assert.equal(result.entries[0].duration, 95);
  assert.equal(result.entries[1].duration, 110);

  // Exceeding 5 hops while still on b23.tv returns null cleanly
  assert.equal(await probeOnlineCollection('https://b23.tv/Loop0', {
    fetchImpl: async target => new Response(null, {
      status: 302,
      headers: { location: target + 'x' }
    })
  }), null);
});

test('supports expanded video platforms and rejects Kuaishou or unsafe URLs', () => {
  assert.ok(!hosts.includes('kuaishou.com'));
  for (const good of [
    'https://www.douyin.com/video/7123456789',
    'https://v.douyin.com/iRNBho6V/',
    'https://www.iesdouyin.com/share/video/7123456789/',
    'https://www.xiaohongshu.com/explore/6611223344',
    'https://xhslink.com/a/abc123',
    'https://www.rednote.com/discovery/item/6611223344',
    'https://www.tiktok.com/@user/video/7123456789',
    'https://vm.tiktok.com/ZM6abc/',
    'https://weibo.com/tv/show/1034:5000000001',
    'https://www.iqiyi.com/v_19rrabc.html',
    'https://v.youku.com/v_show/id_XNjAw.html',
    'https://v.qq.com/x/cover/abc/def.html'
  ]) {
    assert.equal(validateUrl(good), good);
  }
  // Share copy extraction works for new platforms
  assert.equal(
    validateUrl('5.67 复制打开抖音，看看【好视频】 https://v.douyin.com/iRNBho6V/ 复制此链接'),
    'https://v.douyin.com/iRNBho6V/'
  );
  for (const bad of [
    'https://www.kuaishou.com/short-video/3xabc',
    'http://www.douyin.com/video/1',
    'https://douyin.com.evil.test/video/1',
    'https://evil.qq.com/x/cover/abc',
    'https://user:pass@www.tiktok.com/@a/video/1',
    'https://weibo.com:8443/tv/show/1'
  ]) {
    assert.throws(() => validateUrl(bad));
  }
});

test('resolveCookieLoginTarget validates presets and HTTPS URLs', () => {
  assert.equal(resolveCookieLoginTarget('bilibili'), 'https://passport.bilibili.com/login');
  assert.equal(resolveCookieLoginTarget('douyin'), 'https://www.douyin.com/');
  assert.equal(resolveCookieLoginTarget('xiaohongshu'), 'https://www.xiaohongshu.com/explore');
  assert.match(resolveCookieLoginTarget('youtube'), /^https:\/\/accounts\.google\.com\//);
  assert.equal(resolveCookieLoginTarget('https://www.xiaohongshu.com/'), 'https://www.xiaohongshu.com/');
  assert.throws(() => resolveCookieLoginTarget(''), /请选择/);
  assert.throws(() => resolveCookieLoginTarget('http://bilibili.com/'), /HTTPS/);
  assert.throws(() => resolveCookieLoginTarget('ftp://invalid.example'), /HTTPS/);
  assert.throws(() => resolveCookieLoginTarget('https://user:pass@bilibili.com/'), /HTTPS/);
});

test('formatNetscapeCookies serializes valid Netscape cookies compatible with readBilibiliCookies', async t => {
  const dir = await temporary(t);
  const cookiesFile = path.join(dir, 'site-cookies.txt');
  const future = Math.floor(Date.now() / 1000) + 7200;
  const past = Math.floor(Date.now() / 1000) - 600;
  const serialized = formatNetscapeCookies([
    { domain: '.bilibili.com', path: '/', secure: true, httpOnly: true, session: false, expirationDate: future + 0.9, name: 'SESSDATA', value: 'abc\r\n\t123' },
    { domain: 'api.bilibili.com', path: '/x', secure: false, httpOnly: false, session: true, name: 'bili_jct', value: 'csrf\n456' },
    { domain: '.bilibili.com', path: '/', secure: false, httpOnly: false, session: true, name: 'empty_val', value: '' },
    { domain: '.bilibili.com', path: '/', secure: false, httpOnly: false, session: false, expirationDate: past, name: 'expired_one', value: 'old' },
    { domain: '.youtube.com', path: '/', secure: true, httpOnly: false, session: false, expirationDate: future, name: 'YSC', value: 'yt' }
  ]);
  const lines = serialized.trim().split('\n');
  assert.equal(lines[0], '# Netscape HTTP Cookie File');
  assert.ok(lines.some(line => line.startsWith('#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t' + future + '\tSESSDATA\tabc123')));
  assert.ok(lines.some(line => line.startsWith('api.bilibili.com\tFALSE\t/x\tFALSE\t0\tbili_jct\tcsrf456')));
  await fs.writeFile(cookiesFile, serialized, 'utf8');

  let seenCookie = '';
  const probed = await probeOnlineCollection('https://www.bilibili.com/video/BV1xx411c7mD/', {
    cookiesFile,
    fetchImpl: async (_url, init) => {
      seenCookie = init?.headers?.Cookie || '';
      return new Response(JSON.stringify({
        code: 0,
        data: { title: '合集', pages: [{ page: 1, part: 'p1', duration: 10 }, { page: 2, part: 'p2', duration: 20 }] }
      }), { status: 200 });
    }
  });
  assert.equal(probed.kind, '分P');
  assert.equal(seenCookie, 'SESSDATA=abc123; bili_jct=csrf456; empty_val=');
});

test('main.cjs loginSiteCookies creates sandboxed BrowserWindow, blocks non-HTTP navigation, and writes Netscape cookies.txt', async t => {
  const dir = await temporary(t);
  const mainSource = fsSync.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const start = mainSource.indexOf('async function loginSiteCookies(');
  const end = mainSource.indexOf('// 选一个放 faster-whisper', start);
  assert.ok(start >= 0 && end > start);

  let createdWin = null;
  let workspaceState = { downloadDir: dir, cookiesFile: '' };
  const fakeSession = {
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    setDisplayMediaRequestHandler: () => {},
    cookies: {
      get: async () => [
        { domain: '.bilibili.com', path: '/', secure: true, httpOnly: true, session: false, expirationDate: Math.floor(Date.now() / 1000) + 3600, name: 'SESSDATA', value: 'cookie\r\nval' }
      ]
    }
  };
  let requestedPartition = '';
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.loadedUrls = [];
      this.menuRemoved = false;
      this.destroyed = false;
      this.shown = 0;
      this.focused = 0;
      const wc = new EventEmitter();
      wc.setWindowOpenHandler = fn => { this.windowOpenHandler = fn; };
      this.webContents = wc;
      createdWin = this;
    }
    isDestroyed() { return this.destroyed; }
    removeMenu() { this.menuRemoved = true; }
    show() { this.shown += 1; }
    focus() { this.focused += 1; }
    async loadURL(target) { this.loadedUrls.push(target); }
  }

  const ctx = vm.createContext({
    fs: fsSync,
    path,
    URL,
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: name => { requestedPartition = name; return fakeSession; }
    },
    app: { getPath: () => dir },
    win: { isDestroyed: () => false },
    loginWin: null,
    workspace: workspaceState,
    saveWorkspace: next => { workspaceState = next; },
    workspaceSettings: () => ({ ...workspaceState, custom: false, cookiesMissing: false }),
    resolveCookieLoginTarget,
    formatNetscapeCookies,
    Error
  });
  vm.runInContext(mainSource.slice(start, end), ctx);

  const pending = ctx.loginSiteCookies('bilibili');
  assert.equal(requestedPartition, 'persist:pianke-login');
  assert.ok(createdWin);
  assert.equal(createdWin.menuRemoved, true);
  assert.equal(createdWin.opts.webPreferences.session, fakeSession);
  assert.equal(createdWin.opts.webPreferences.preload, undefined);
  assert.equal(createdWin.opts.webPreferences.contextIsolation, true);
  assert.equal(createdWin.opts.webPreferences.nodeIntegration, false);
  assert.equal(createdWin.opts.webPreferences.sandbox, true);
  assert.equal(createdWin.loadedUrls[0], 'https://passport.bilibili.com/login');

  // Duplicate call while open rejects and focuses existing window
  await assert.rejects(() => ctx.loginSiteCookies('youtube'), /登录窗口已经打开/);
  assert.equal(createdWin.shown, 1);
  assert.equal(createdWin.focused, 1);

  // Navigation guards allow https/http and block file/javascript
  const navEvent1 = { prevented: false, preventDefault() { this.prevented = true; } };
  createdWin.webContents.emit('will-navigate', navEvent1, 'file:///etc/passwd');
  assert.equal(navEvent1.prevented, true);
  const navEvent2 = { prevented: false, preventDefault() { this.prevented = true; } };
  createdWin.webContents.emit('will-navigate', navEvent2, 'https://passport.bilibili.com/qr');
  assert.equal(navEvent2.prevented, false);
  const redirEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  createdWin.webContents.emit('will-redirect', redirEvent, 'javascript:alert(1)');
  assert.equal(redirEvent.prevented, true);
  assert.equal(createdWin.windowOpenHandler({ url: 'https://www.bilibili.com/' }).action, 'deny');
  assert.equal(createdWin.loadedUrls.at(-1), 'https://www.bilibili.com/');

  // Close writes Netscape cookies.txt and updates workspaceSettings
  createdWin.emit('closed');
  const updated = await pending;
  const expectedFile = path.join(dir, 'site-cookies.txt');
  assert.equal(updated.cookiesFile, expectedFile);
  const savedText = await fs.readFile(expectedFile, 'utf8');
  assert.match(savedText, /^# Netscape HTTP Cookie File/);
  assert.match(savedText, /#HttpOnly_\.bilibili\.com\tTRUE\t\/\tTRUE\t\d+\tSESSDATA\tcookieval/);
});

test('importOnline subtitlesOnly uses Bilibili API fast path and falls back to yt-dlp --skip-download', async t => {
  const directory = await temporary(t);
  let ytdlpCalled = false;
  const biliResult = await importOnline('https://www.bilibili.com/video/BV1xx411c7mD/?p=1', {
    directory,
    subtitlesOnly: true,
    spawnProcess: () => { ytdlpCalled = true; throw new Error('should not spawn yt-dlp'); },
    fetchImpl: async target => {
      if (target.includes('/x/web-interface/view')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { title: 'B站极速字幕测试', cid: 12345, pages: [{ page: 1, cid: 12345, part: '导学' }] }
        }), { status: 200 });
      }
      if (target.includes('/x/player/v2')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/bfs/subtitle/test.json' }] } }
        }), { status: 200 });
      }
      if (target.includes('aisubtitle.hdslb.com')) {
        return new Response(JSON.stringify({
          body: [
            { from: 0.5, to: 2.5, content: '第一句B站字幕' },
            { from: 3.0, to: 5.0, content: '第二句B站字幕' }
          ]
        }), { status: 200 });
      }
      throw new Error('Unexpected fetch: ' + target);
    }
  });
  assert.equal(ytdlpCalled, false);
  assert.equal(biliResult.mediaPath, null);
  assert.equal(biliResult.subtitlesOnly, true);
  assert.equal(biliResult.title, 'B站极速字幕测试');
  assert.equal(biliResult.sourceUrl, 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1');
  const srtContent = await fs.readFile(biliResult.subtitlePath, 'utf8');
  assert.match(srtContent, /第一句B站字幕/);
  assert.match(srtContent, /00:00:00,500 --> 00:00:02,500/);

  // Non-Bilibili falls back to yt-dlp --skip-download --write-subs --write-auto-subs
  let seenArgs = [];
  const ytResult = await importOnline(url, {
    directory,
    subtitlesOnly: true,
    spawnProcess: fakeSpawn(async ({ child, args }) => {
      seenArgs = args;
      const output = args[args.indexOf('-o') + 1];
      await fs.writeFile(output.replace('%(ext)s', 'en.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello');
      child.stdout.emit('data', Buffer.from('"YouTube 字幕标题"\n'));
      child.emit('close', 0);
    })
  });
  assert.ok(seenArgs.includes('--skip-download'));
  assert.ok(seenArgs.includes('--write-subs'));
  assert.ok(seenArgs.includes('--write-auto-subs'));
  assert.ok(!seenArgs.includes('--no-simulate'));
  assert.equal(seenArgs[seenArgs.indexOf('--print') + 1], '%(title)j');
  assert.equal(ytResult.mediaPath, null);
  assert.equal(ytResult.title, 'YouTube 字幕标题');
  assert.equal(path.basename(ytResult.subtitlePath), 'media.en.vtt');

  // Rejects cleanly if no subtitle file was fetched
  await assert.rejects(importOnline(url, {
    directory,
    subtitlesOnly: true,
    spawnProcess: fakeSpawn(({ child }) => {
      child.stdout.emit('data', Buffer.from('"无字幕视频"\n'));
      child.emit('close', 0);
    })
  }), /未获取到可用字幕/);
});

test('importOnline supports Xiaoyuzhou podcast episodes and blocks subtitlesOnly on podcasts', async t => {
  const directory = await temporary(t);
  const xyzUrl = 'https://www.xiaoyuzhoufm.com/episode/65a1b2c3d4e5f6';
  await assert.rejects(importOnline(xyzUrl, { directory, subtitlesOnly: true }), /小宇宙播客通常不包含外挂字幕/);

  const res = await importOnline(xyzUrl, {
    directory,
    fetchImpl: async target => {
      if (target === xyzUrl) {
        const nextData = {
          props: {
            pageProps: {
              episode: {
                title: '第42期：理解强化学习',
                enclosure: { url: 'https://media.xyzcdn.net/ep42.m4a' }
              }
            }
          }
        };
        return new Response(`<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }
      if (target === 'https://media.xyzcdn.net/ep42.m4a') {
        return new Response(Buffer.from('fake-m4a-audio-bytes'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '20' }
        });
      }
      throw new Error('Unexpected fetch ' + target);
    }
  });
  assert.equal(res.title, '第42期：理解强化学习');
  assert.equal(path.extname(res.mediaPath), '.m4a');
  assert.equal(res.subtitlePath, null);
  assert.equal(res.audioUrl, 'https://media.xyzcdn.net/ep42.m4a');
});

test('extractBatchVideoUrls extracts unique valid HTTPS video URLs from multi-line or share text', () => {
  assert.deepEqual(extractBatchVideoUrls(''), []);
  assert.deepEqual(extractBatchVideoUrls('没有链接的纯文本'), []);
  const raw = [
    '【第1集】https://www.bilibili.com/video/BV1xx411c7mD。',
    'https://www.youtube.com/watch?v=abc123,',
    'https://www.bilibili.com/video/BV1xx411c7mD', // duplicate
    'http://www.youtube.com/watch?v=insecure', // http rejected
    'https://evil.example/video/1', // unsupported host rejected
    'https://user:pass@youtube.com/watch?v=cred', // credentials rejected
    'https://youtube.com:8443/watch?v=port', // custom port rejected
    '看这个 https://b23.tv/AbCd123 还有 https://www.xiaoyuzhoufm.com/episode/65a1b2！'
  ].join('\n');
  assert.deepEqual(extractBatchVideoUrls(raw), [
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://www.youtube.com/watch?v=abc123',
    'https://b23.tv/AbCd123',
    'https://www.xiaoyuzhoufm.com/episode/65a1b2'
  ]);
});

test('probeOnlineCollection attaches altPages and expandedEntries when ugc_season episodes have multi-P pages', async () => {
  const bvid1 = 'BV1xx411c7m1';
  const bvid2 = 'BV1xx411c7m2';
  const result = await probeOnlineCollection(`https://www.bilibili.com/video/${bvid1}/?p=2`, {
    fetchImpl: async () => new Response(JSON.stringify({
      code: 0,
      data: {
        title: '信号速成精讲课 (1/8)',
        pages: [
          { page: 1, part: '导论', duration: 60 },
          { page: 2, part: '时域信号', duration: 120 },
          { page: 3, part: '频域分析', duration: 180 }
        ],
        ugc_season: {
          title: '信号与系统合集',
          sections: [{
            episodes: [
              { bvid: bvid1, title: '第1讲 信号基础', arc: { duration: 360 }, pages: [{ page: 1, part: '导论', duration: 60 }] },
              {
                bvid: bvid2,
                title: '第2讲 系统响应',
                arc: { duration: 300 },
                pages: [
                  { page: 1, part: '零输入响应', duration: 150 },
                  { page: 2, part: '零状态响应', duration: 150 }
                ]
              }
            ]
          }]
        }
      }
    }), { status: 200 })
  });

  assert.equal(result.kind, '合集');
  assert.equal(result.title, '信号与系统合集');
  assert.equal(result.current, 0);
  assert.equal(result.entries.length, 2);

  assert.equal(result.altPages.kind, '分P');
  assert.equal(result.altPages.title, '信号速成精讲课 (1/8)');
  assert.equal(result.altPages.current, 1);
  assert.equal(result.altPages.entries.length, 3);
  assert.deepEqual(result.altPages.entries[1], {
    url: `https://www.bilibili.com/video/${bvid1}/?p=2`,
    id: `${bvid1}_p2`,
    title: 'P2  时域信号',
    duration: 120
  });

  assert.equal(result.expandedEntries.length, 5);
  assert.equal(result.expandedEntries[0].url, `https://www.bilibili.com/video/${bvid1}/?p=1`);
  assert.equal(result.expandedEntries[2].url, `https://www.bilibili.com/video/${bvid1}/?p=3`);
  assert.equal(result.expandedEntries[3].url, `https://www.bilibili.com/video/${bvid2}/?p=1`);
  assert.equal(result.expandedEntries[4].url, `https://www.bilibili.com/video/${bvid2}/?p=2`);

  // Single-P episodes without multi-P data.pages do not attach altPages or expandedEntries
  const plain = await probeOnlineCollection(`https://www.bilibili.com/video/${bvid1}/`, {
    fetchImpl: async () => new Response(JSON.stringify({
      code: 0,
      data: {
        title: '单P合集视频',
        pages: [{ page: 1, part: 'p1', duration: 60 }],
        ugc_season: {
          title: '普通合集',
          sections: [{
            episodes: [
              { bvid: bvid1, title: '第1集', arc: { duration: 60 } },
              { bvid: bvid2, title: '第2集', arc: { duration: 60 } }
            ]
          }]
        }
      }
    }), { status: 200 })
  });
  assert.equal(plain.altPages, undefined);
  assert.equal(plain.expandedEntries, undefined);
});
