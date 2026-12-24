'use strict';

// 手机访问的端到端测试：真起一版桌面应用，从界面里读地址，
// 再用 HTTP 走一遍手机要走的每一步（令牌、静态资源、接口、媒体 Range）。
//
// 为什么不塞进 desktop.cjs：那条链要连开三四个实例，每个都起局域网服务
// 会拖慢启动、还容易撞 Windows 防火墙，表现为随机超时。手机端单独测更稳。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
  os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
));

const root = path.join(__dirname, '..');

async function main() {
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pianke-web-e2e-'));
  const profile = path.join(temp, 'profile');
  const packaged = process.env.PIANKE_TEST_EXE;
  const args = [`--user-data-dir=${profile}`];
  if (!packaged) args.push(root);
  // Removing the inherited PIANKE_NO_WEB flag lets this suite start the LAN server.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ELECTRON_.*|NODE_OPTIONS|NODE_PATH|(?:OPENAI|DEEPSEEK)_(?:API_KEY|MODEL)|PIANKE_NO_WEB)$/i.test(key)));

  let app;
  try {
    app = await electron.launch({
      // 本机 dev 版 electron 起不来时，用 PIANKE_TEST_EXE 指到打包版来测。
      executablePath: packaged || process.env.PIANKE_ELECTRON_EXE || require('electron'),
      args,
      cwd: root,
      env,
      timeout: 30000
    });
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile);
    const page = await Promise.race([
      app.firstWindow(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('25 秒内没出窗口')), 25000))
    ]);
    await page.locator('#segments').getByText(/第一点/).waitFor();

    // 1. 桌面窗口里 bridge.js 必须老实待着：有原生桥时它不该接管。
    const desktopBridge = await page.evaluate(() => ({
      hasDesk: Boolean(window.desk),
      webFlag: Boolean(window.PIANKE_WEB),
      mediaBase: window.PIANKE_MEDIA || null,
      lanStatus: typeof window.desk?.lanStatus
    }));
    assert.equal(desktopBridge.hasDesk, true, '桌面版应该有原生桥');
    assert.equal(desktopBridge.webFlag, false, '桌面版不该被 bridge.js 判成网页版');
    assert.equal(desktopBridge.mediaBase, null, '桌面版的媒体前缀该由 renderer 用默认值');
    assert.equal(desktopBridge.lanStatus, 'function');

    // 2. 状态：服务起来了，地址看起来像样。
    await page.waitForFunction(async () => (await window.desk.lanStatus()).enabled, null, { timeout: 15000 });
    const status = await page.evaluate(() => window.desk.lanStatus());
    assert.equal(status.enabled, true, '局域网服务应该起来了');
    assert.ok(Number.isInteger(status.port) && status.port > 0, '端口应该是个正整数：' + status.port);
    assert.ok(Array.isArray(status.urls), 'urls 要是数组');
    assert.ok(status.token.length >= 32, '令牌要够长');
    // 局域网地址可能是 IPv4，也可能是 [IPv6]，两种都算数。
    const usable = status.urls.filter(item => /^http:\/\/(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[[0-9a-fA-F:]+\]):\d+\/\?t=/.test(item.url));
    assert.equal(usable.length, status.urls.length, '每条地址都要带协议、端口和令牌');
    assert.ok(status.primary, '至少给一个主地址');

    const base = 'http://127.0.0.1:' + status.port;
    const token = status.token;

    // 3. 没令牌不许进。
    const anonymous = await fetch(base + '/');
    assert.equal(anonymous.status, 401, '没令牌开首页应该 401');
    assert.match(await anonymous.text(), /少了钥匙/);
    const anonStyle = await fetch(base + '/styles.css');
    assert.equal(anonStyle.status, 401, '没令牌连样式都不给');
    const anonApi = await fetch(base + '/desk/list', { method: 'POST', body: '[]' });
    assert.equal(anonApi.status, 401);

    // 4. 带令牌进页面：种 cookie，后续 <video>/<img> 靠它。
    const pageResponse = await fetch(base + '/?t=' + encodeURIComponent(token));
    assert.equal(pageResponse.status, 200);
    const cookieHeader = pageResponse.headers.get('set-cookie') || '';
    assert.match(cookieHeader, /pianke_token=/);
    assert.match(cookieHeader, /SameSite=Strict/);
    const html = await pageResponse.text();
    assert.match(html, /bridge\.js/, '网页版要能拿到 bridge.js');
    assert.match(html, /<video/, '页面结构应该完整');
    const cookie = { Cookie: 'pianke_token=' + token };

    for (const [name, type] of [['styles.css', /text\/css/], ['renderer.js', /javascript/], ['bridge.js', /javascript/]]) {
      const response = await fetch(base + '/' + name, { headers: cookie });
      assert.equal(response.status, 200, name + ' 应该能拿到');
      assert.match(response.headers.get('content-type') || '', type, name + ' 的类型不对');
    }

    // 5. 接口：拿得到真实项目，媒体地址换成了同源路径。
    const listResponse = await fetch(base + '/desk/list', {
      method: 'POST',
      headers: { ...cookie, 'Content-Type': 'application/json' },
      body: '[]'
    });
    assert.equal(listResponse.status, 200);
    const listed = await listResponse.json();
    assert.ok(listed.value, 'list 应该返回值而不是错误：' + JSON.stringify(listed).slice(0, 200));
    assert.equal(listed.value.configured, false, '全新测试配置不应加载真实模型密钥');
    const projects = listed.value.projects || [];
    assert.ok(projects.length >= 1, '至少有内置示例项目');
    const withMedia = projects.find(project => project.id === 'demo');
    assert.deepEqual(projects.map(project => project.id), ['demo'], '局域网只应读取隔离库里的示例');
    assert.ok(withMedia, '示例项目应该带媒体');
    assert.ok(!withMedia.media.includes('pianke-media://'), '网页里不该出现自定义协议：' + withMedia.media);
    assert.match(withMedia.media, /^\/media\//, '媒体地址要换成同源路径');

    // 6. 媒体：真拿一段字节回来，且支持 Range（手机播放和拖动全靠它）。
    const mediaHead = await fetch(base + withMedia.media, { headers: { ...cookie, Range: 'bytes=0-1023' } });
    assert.equal(mediaHead.status, 206, 'Range 请求应该回 206');
    assert.match(mediaHead.headers.get('content-range') || '', /^bytes 0-1023\//);
    const bytes = Buffer.from(await mediaHead.arrayBuffer());
    assert.equal(bytes.length, 1024);

    // 7. 会弹原生框的通道必须被拒，而且理由是人话。
    const denied = await fetch(base + '/desk/importFiles', {
      method: 'POST',
      headers: { ...cookie, 'Content-Type': 'application/json' },
      body: '[]'
    });
    assert.equal(denied.status, 403);
    const deniedBody = await denied.json();
    assert.match(deniedBody.error, /电脑上/, '拒绝理由要说人话：' + deniedBody.error);

    // 用局域网接口导出示例字幕，文件应写入本次测试的应用数据目录。
    const target = path.join(profile, 'exports', 'lan-demo.vtt');
    const exportResponse = await fetch(base + '/desk/exportFile', {
      method: 'POST',
      headers: { ...cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify([withMedia.id, 'vtt', { savePath: target }])
    });
    assert.equal(exportResponse.status, 200);
    const exported = await exportResponse.json();
    assert.deepEqual(exported, { value: { ok: true, path: target } });
    const vtt = await fs.promises.readFile(exported.value.path, 'utf8');
    assert.match(vtt, /^WEBVTT\n\n/);
    assert.match(vtt, /第一点/);

    // 8. 越界读取要挡住。
    const escape = await fetch(base + '/../main.cjs', { headers: cookie });
    assert.ok([403, 404].includes(escape.status), '不该读到应用目录外的文件：' + escape.status);

    // 9. 令牌是持久的：界面上报的令牌应该和落盘文件里的一致。
    const tokenFile = path.join(profile, 'lan-token.json');
    const saved = JSON.parse(await fs.promises.readFile(tokenFile, 'utf8'));
    assert.equal(saved.token, token, '令牌应该写进 userData，重启后手机书签才不会失效');

    console.log('PASS: 手机访问（令牌门禁、静态资源、接口、媒体 Range、字幕导出、通道白名单、越界拦截、令牌持久化）');
  } finally {
    if (app) {
      try { await Promise.race([app.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000))]); }
      catch { try { app.process().kill(); } catch { /* 已经退了 */ } }
    }
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error('FAIL:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
