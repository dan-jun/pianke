'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ffprobe } = require('../media-tools.cjs');

// Run all local cases with PIANKE_TEST_EXE set, or pass case names as arguments.
// --list prints the names. PIANKE_TEST_ONLINE=1 enables the Vimeo case.
// Use bili for Bilibili, or bili-cancel to cancel a real Bilibili download and retry.
const root = path.join(__dirname, '..');
const demoVideo = path.join(root, 'demo', 'demo.mp4');
const vimeoUrl = 'https://vimeo.com/35572051';
const biliUrl = 'https://www.bilibili.com/video/BV1hu4m1P7Mu/';
const onlineMedia = /^media\.(?:mp4|m4v|webm|mov|mkv|flv|ts|mp3|m4a|wav|ogg)$/i;
const fixtureNote = '片刻真实平台回归时间笔记';
const startupMs = 25000;
const operationMs = 22000;
const vimeoMs = 90000;
const biliMs = 180000;

async function deadline(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（${ms / 1000} 秒）`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function samePath(actual, expected, message = '路径与隔离目录中的预期位置不一致') {
  assert.equal(path.relative(expected, actual), '', message);
}

function inside(rootDir, file) {
  const relative = path.relative(rootDir, file);
  return Boolean(relative) && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function briefError(error) {
  if (error?.generatedMessage) return '断言失败（' + error.operator + '）';
  const line = String(error?.message ?? error).split(/\r?\n/, 1)[0];
  return line
    .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, '[地址]')
    .replace(/\b(?:Bearer\s+|(?:api[_ -]?key|token|secret|password|cookie)\s*[:=]\s*)\S+/gi, '[凭据]')
    .replace(/(?:\b[a-z]:[\\/]|\\\\|(?:^|\s)\/[^\s/])[^\r\n]*/gi, '[路径]')
    .trim().slice(0, 240);
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function closeApp(app, env, progress) {
  const child = app.process();
  if (hasExited(child)) return;
  const listener = new AbortController();
  const exited = once(child, 'exit', { signal: listener.signal });
  try {
    const closed = Promise.resolve().then(() => app.close()).then(() => exited);
    // The child can exit before Playwright finishes closing its connection.
    await deadline(Promise.race([exited, closed]), 10000, '正常关闭 Electron');
  } catch (error) {
    if (hasExited(child)) return;
    let terminationError;
    try {
      if (process.platform === 'win32') {
        const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { env, windowsHide: true, timeout: 5000 });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error('taskkill 退出码 ' + result.status);
      } else {
        assert.ok(child.kill('SIGKILL'), '未能发出强制结束请求');
      }
    } catch (killError) {
      terminationError = killError;
    }

    try {
      await deadline(exited, 5000, '确认 Electron 退出');
    } catch (exitError) {
      const issues = new Set([error, terminationError, exitError].filter(Boolean).map(briefError));
      throw new Error([...issues].join('，'), { cause: exitError });
    }
    progress(briefError(error) + '，已确认 Electron 退出');
  } finally {
    listener.abort();
  }
}

async function serveFixture() {
  const state = { entries: ['1'], feedRequests: [], deliveries: [] };
  const server = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.method === 'GET' && req.url === '/feed.xml') {
      state.feedRequests.push(req.headers.accept);
      const xml = state.entries.map(id => `<item><title>测试第 ${id} 集</title>` +
        `<guid isPermaLink="false">episode-${id}</guid><link>${origin}/episodes/${id}</link></item>`).join('');
      res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel>` +
        `<title>片刻本地 RSS</title><link>${origin}/</link><description>测试发布源</description>${xml}</channel></rss>`);
      return;
    }
    if (req.method === 'POST' && req.url === '/webhook') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        state.deliveries.push({ type: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    })
  };
}

function appEnv(temp) {
  // Forward runtime discovery and Windows essentials only. App data and child
  // process configuration directories point at disposable locations.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|COMMONPROGRAMFILES(?:\(X86\))?|COMMONPROGRAMW6432)$/i.test(key)));
  return {
    ...inherited,
    PIANKE_NO_WEB: '1',
    HOME: temp,
    USERPROFILE: temp,
    APPDATA: path.join(temp, 'appdata'),
    LOCALAPPDATA: path.join(temp, 'localappdata'),
    XDG_CONFIG_HOME: path.join(temp, 'appdata'),
    XDG_CACHE_HOME: path.join(temp, 'localappdata'),
    TEMP: path.join(temp, 'scratch'),
    TMP: path.join(temp, 'scratch'),
    TMPDIR: path.join(temp, 'scratch')
  };
}

async function runIsolated(electron, executablePath, temp, fixture, run, state, progress) {
  const profile = path.join(temp, 'profile');
  const env = appEnv(temp);
  await Promise.all([env.APPDATA, env.LOCALAPPDATA, env.TEMP].map(dir => fs.mkdir(dir)));
  let app;
  let page;
  let phase = '启动';
  async function start() {
    app = await electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, '--disable-background-networking',
        `--proxy-server=${fixture.origin}`, '--proxy-bypass-list=127.0.0.1'],
      cwd: root,
      env,
      timeout: startupMs
    });
    state.child = app.process();
    const actualProfile = await deadline(app.evaluate(({ app }) => app.getPath('userData')), operationMs, '读取测试用户目录');
    samePath(actualProfile, profile);
    await deadline(app.evaluate(({ shell }, origin) => {
      // Pass the approved requests to the actual fetch implementation. External
      // HTTPS for the opt-in case is handled separately by the app's downloader.
      const request = globalThis.fetch.bind(globalThis);
      globalThis.fetch = (input, options) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== origin || !['/feed.xml', '/webhook'].includes(url.pathname)) {
          throw new Error('测试禁止访问外部地址');
        }
        return request(input, { ...options, redirect: 'error' });
      };
      shell.openExternal = async () => { throw new Error('测试禁止启动外部应用'); };
    }, fixture.origin), operationMs, '启用测试网络限制');
    page = await deadline(app.firstWindow(), startupMs, '等待打包应用窗口');
    await page.waitForFunction(() => typeof window.desk?.list === 'function', null, { timeout: startupMs });
    assert.equal((await desk('lanStatus')).enabled, false, '测试期间局域网服务必须关闭');
  }
  function desk(name, ...args) {
    return deadline(page.evaluate(({ name, args }) => window.desk[name](...args), { name, args }),
      operationMs, `window.desk.${name}`);
  }
  function pick(...files) {
    return deadline(app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths });
    }, files), operationMs, '选择临时测试文件');
  }
  async function stop() {
    const instance = app;
    app = null;
    if (instance) await closeApp(instance, env, progress);
  }
  async function restart() {
    phase = '重启关闭';
    await stop();
    phase = '重启启动';
    await start();
    phase = '业务';
  }
  let detail;
  try {
    await start();
    phase = '业务';
    progress('窗口与隔离用户目录已就绪');
    detail = await run({ temp, profile, fixture, page, desk, pick, restart, progress });
  } catch (error) {
    state.failures.push({ phase, error });
  } finally {
    try {
      await stop();
    } catch (error) {
      state.failures.push({ phase: '关闭', error });
    }
  }
  return detail;
}

async function demoProject(desk) {
  const demo = (await desk('list')).projects.find(project => project.id === 'demo');
  assert.ok(demo?.notes?.text && demo.segments.length, '示例项目需要包含总结与字幕');
  return demo;
}

async function webhook({ desk, fixture, progress }) {
  const demo = await demoProject(desk);
  const url = `${fixture.origin}/webhook`;
  assert.equal((await desk('saveDeliverySettings', { webhookUrl: url })).webhookUrl, url);
  const sentAfter = Date.now();
  progress('向本地 HTTP 接收端发送示例笔记');
  assert.deepEqual(await desk('deliverNote', demo.id, { target: 'webhook', blocks: { transcript: true } }),
    { ok: true, status: 202 });
  assert.equal(fixture.state.deliveries.length, 1);
  const [request] = fixture.state.deliveries;
  assert.match(request.type, /^application\/json\b/i);
  const payload = JSON.parse(request.body);
  assert.equal(payload.projectId, demo.id);
  assert.equal(payload.title, demo.title);
  assert.deepEqual(payload.sections, ['总结', '字幕列表']);
  assert.ok(payload.markdown.startsWith(`# ${demo.title}\n`));
  assert.ok(payload.markdown.includes(`## 总结\n\n${demo.notes.text}`));
  assert.match(payload.markdown, /## 字幕列表\n\n\[\d{2}:\d{2}:\d{2}\]/);
  assert.ok(payload.markdown.includes(demo.segments[0].text));
  assert.ok(Date.parse(payload.sentAt) >= sentAfter && Date.parse(payload.sentAt) <= Date.now());
  return `POST 正文通过核对，应用收到 HTTP 202（${Buffer.byteLength(request.body)} 字节）`;
}

async function obsidianLink({ desk, progress }) {
  const demo = await demoProject(desk);
  const vault = '片刻测试库 A&B';
  assert.equal((await desk('saveDeliverySettings', { obsidianVault: vault })).obsidianVault, vault, '库名应原样保存');
  progress('生成链接并核对库名、文件名与正文');
  const result = await desk('deliverNote', demo.id, { target: 'obsidian' });
  assert.equal(result.truncated, false, '示例笔记正文应完整保留');
  const uri = new URL(result.uri);
  assert.equal(uri.protocol, 'obsidian:', '链接协议应为 obsidian');
  assert.equal(uri.hostname, 'new', '链接动作应为 new');
  assert.equal(uri.searchParams.get('vault'), vault, '链接中的库名应可还原');
  assert.equal(uri.searchParams.get('name'), demo.title, '链接中的文件名应与示例标题一致');
  assert.equal(result.name, demo.title, '返回的文件名应与示例标题一致');
  const markdown = uri.searchParams.get('content');
  assert.ok(markdown?.startsWith('# ' + demo.title + '\n'), 'Markdown 首行应为示例标题');
  assert.ok(markdown.includes(demo.notes.text), 'Markdown 应包含示例总结');
  return '链接中的库名、文件名与 Markdown 正文均可还原';
}

async function obsidianVault({ desk, pick, temp }) {
  const demo = await demoProject(desk);
  const folder = path.join(temp, '临时笔记库');
  await fs.mkdir(folder);
  await pick(folder);
  assert.deepEqual(await desk('vaultChoose'), { path: folder, exists: true });
  const { file } = await desk('exportVault', demo.id);
  samePath(file, path.join(folder, `${demo.title}.md`));
  assert.deepEqual(await fs.readdir(folder), [path.basename(file)]);
  const markdown = await fs.readFile(file, 'utf8');
  assert.ok(markdown.startsWith(`# ${demo.title}\n`));
  assert.ok(markdown.includes(demo.notes.text));
  assert.ok(markdown.includes(demo.segments[0].text));
  return '片刻笔记库目录已生成并读回 Markdown';
}

async function rss({ desk, fixture, progress }) {
  const url = `${fixture.origin}/feed.xml`;
  assert.deepEqual(await desk('feedList'), []);
  const [subscription] = await desk('feedAdd', url);
  assert.equal(subscription.url, url);
  assert.equal(subscription.title, '片刻本地 RSS');
  assert.equal(subscription.count, 1);
  await assert.rejects(desk('feedAdd', url), /已经添加过/);

  async function check(ids, expected) {
    fixture.state.entries = ids;
    const step = '第 ' + (fixture.state.feedRequests.length + 1) + ' 次 RSS 请求';
    const results = await desk('feedCheck');
    assert.equal(results.length, 1, step + '应返回一条订阅结果');
    const [result] = results;
    assert.equal(result.url, url, step + '应来自本地测试订阅');
    assert.equal(result.error, '', step + '失败 ' + result.error);
    assert.deepEqual(result.fresh.map(({ id, title, link }) => ({ id, title, link })), expected,
      step + '的新增条目与预期不符');
  }
  progress('检查新增条目、重复刷新和旧条目重新出现');
  await check(['1'], []);
  await check(['2', '1'], [{ id: 'episode-2', title: '测试第 2 集', link: `${fixture.origin}/episodes/2` }]);
  await check(['2', '1'], []);
  await check(['2'], []);
  await check(['2', '1'], []);
  assert.equal((await desk('feedList'))[0].count, 2);
  assert.deepEqual(await desk('feedRemove', url), []);
  assert.deepEqual(await desk('feedList'), []);
  assert.deepEqual(await desk('feedCheck'), []);
  assert.equal(fixture.state.feedRequests.length, 6,
    '预期 6 次本地 RSS 请求，实际 ' + fixture.state.feedRequests.length + ' 次');
  assert.ok(fixture.state.feedRequests.every(accept => /application\/rss\+xml/.test(accept)));
  return '6 次本地 RSS 请求通过核对，增量条目只报告一次，移除后停止请求';
}

async function watch({ desk, pick, page, temp, progress }) {
  const folder = path.join(temp, '监听目录');
  const preexisting = '监听启动前';
  const incoming = '监听启动后';
  await fs.mkdir(folder);
  await fs.copyFile(demoVideo, path.join(folder, preexisting + '.mp4'));
  await deadline(page.evaluate(() => {
    window.piankeTestProjectEvents = 0;
    window.desk.onProjects(() => { window.piankeTestProjectEvents++; });
  }), operationMs, '订阅 onProjects');
  await pick(folder);
  assert.deepEqual(await desk('watchAdd'), [{ folder, active: true, exists: true }], '监听目录应已激活');
  assert.ok((await desk('list')).projects.some(project => project.title === preexisting && project.media),
    '启动扫描应导入已存在的视频');
  // Consume the startup scan notification before counting notifications for the new file.
  await page.waitForFunction(() => window.piankeTestProjectEvents > 0, null, { timeout: 5000 });
  const eventCount = () => page.evaluate(() => window.piankeTestProjectEvents);
  const baseline = await deadline(eventCount(), operationMs, '读取启动扫描通知计数');
  const staged = path.join(temp, 'staged.mp4');
  await fs.copyFile(demoVideo, staged);
  await fs.rename(staged, path.join(folder, incoming + '.mp4'));
  progress('新视频已放入监听目录，等待入库与 onProjects 通知');

  const expires = performance.now() + 20000;
  const remaining = () => Math.max(0, Math.ceil(expires - performance.now()));
  let matches = [];
  let notifications = 0;
  let polls = 0;
  const snapshot = () => '轮询 ' + polls + ' 次，匹配项目 ' + matches.length +
    ' 个，有媒体 ' + matches.filter(project => project.media).length + ' 个，新增通知 ' + notifications + ' 次';
  try {
    while (remaining() > 0) {
      polls++;
      const { projects } = await deadline(desk('list'), remaining(), '读取监听项目列表');
      matches = projects.filter(project => project.title === incoming);
      notifications = await deadline(eventCount(), remaining(), '读取监听通知计数') - baseline;
      if (matches.length > 1 || (matches[0]?.media && notifications > 0)) break;
      await delay(Math.min(250, remaining()));
    }
  } catch (error) {
    progress(snapshot());
    throw error;
  }
  assert.equal(matches.length, 1, '运行期应恰好导入一个项目。' + snapshot());
  assert.ok(matches[0].media, '运行期导入项目应包含媒体。' + snapshot());
  assert.ok(notifications > 0, '运行期导入应触发 onProjects。' + snapshot());
  assert.deepEqual(await desk('watchRemove', folder), [], '应能移除监听目录');
  assert.deepEqual(await desk('watchList'), [], '移除后监听目录列表应为空');
  return '启动扫描与运行期文件事件均导入视频，已收到通知并移除监听目录';
}

async function mediaFixture(temp, title, format) {
  const media = path.join(temp, `${title}.mp4`);
  const subtitle = path.join(temp, `${title}.${format}`);
  const cue = { start: 0.5, end: 1.75, text: `${title} 字幕内容` };
  const body = format === 'srt'
    ? `1\n00:00:00,500 --> 00:00:01,750\n${cue.text}\n`
    : `WEBVTT\n\n00:00:00.500 --> 00:00:01.750\n${cue.text}\n`;
  await Promise.all([fs.copyFile(demoVideo, media), fs.writeFile(subtitle, body, 'utf8')]);
  return { title, media, subtitle, cue };
}

function cues(project) {
  return project.segments.map(({ start, end, text }) => ({ start, end, text }));
}

async function batch({ desk, pick, temp, progress }) {
  const files = await Promise.all([
    mediaFixture(temp, '批量视频甲', 'srt'), mediaFixture(temp, '批量视频乙', 'vtt')
  ]);
  await pick(...files.map(file => file.media));
  progress('从临时目录批量导入两段示例视频');
  const imported = await desk('importBatch');
  assert.deepEqual(imported.map(project => project.title).sort(), files.map(file => file.title).sort(),
    '批量导入应返回两个示例项目，实际返回 ' + imported.length + ' 个');
  assert.equal(new Set(imported.map(project => project.id)).size, files.length, '批量导入的项目 ID 应互不相同');
  progress('对两条批量导入项目分别挂载 SRT 与 VTT');
  for (const file of files) {
    const project = imported.find(entry => entry.title === file.title);
    assert.match(project.media, /^pianke-media:\/\/library\//);
    await pick(file.subtitle);
    const updated = await desk('importFiles', project.id);
    assert.equal(updated.id, project.id);
    assert.equal(updated.media, project.media);
    assert.deepEqual(cues(updated), [file.cue], file.title + '挂载后的字幕时间码或正文不符');
  }
  const { projects } = await desk('list');
  for (const file of files) {
    const persisted = projects.find(entry => entry.title === file.title);
    assert.ok(persisted, '项目列表缺少' + file.title);
    assert.deepEqual(cues(persisted), [file.cue], file.title + '读回的字幕时间码或正文不符');
  }
  return '一次选入两段本地视频，分别挂载的 SRT 和 VTT 已读回';
}

async function exportFixture(desk, pick, temp) {
  const file = await mediaFixture(temp, '导出测试视频', 'srt');
  await pick(file.media, file.subtitle);
  const project = await desk('importFiles');
  assert.deepEqual(cues(project), [file.cue]);
  const annotated = await desk('annotation', project.id, { time: 1, text: fixtureNote });
  const { exportDir } = await desk('workspaceSettings');
  assert.ok(inside(temp, exportDir), '导出目录必须位于临时目录内');
  await fs.mkdir(exportDir, { recursive: true });
  const output = {};
  for (const kind of ['srt', 'md']) {
    const target = path.join(exportDir, `real-platform.${kind}`);
    assert.deepEqual(await desk('exportFile', project.id, kind, { savePath: target }), { ok: true, path: target });
    output[kind] = { target, text: await fs.readFile(target, 'utf8') };
  }
  assert.match(output.srt.text, /^1\r?\n00:00:00,500 --> 00:00:01,750\r?\n/);
  assert.ok(output.srt.text.includes(file.cue.text));
  assert.ok(output.md.text.startsWith(`# ${file.title}\n`));
  assert.ok(output.md.text.includes(file.cue.text));
  assert.ok(output.md.text.includes(fixtureNote));
  return { project: annotated, output };
}

async function exportsCase({ desk, pick, temp }) {
  await exportFixture(desk, pick, temp);
  return '导出 SRT 与 Markdown，核对时间码、字幕和时间笔记';
}

async function restartCase({ desk, pick, temp, restart, progress }) {
  const { project, output } = await exportFixture(desk, pick, temp);
  progress('关闭打包应用，用同一临时用户目录重新启动');
  await restart();
  const restored = (await desk('list')).projects.find(entry => entry.id === project.id);
  assert.ok(restored, '重启后应按原项目 ID 读回');
  assert.equal(restored.title, project.title);
  assert.equal(restored.media, project.media);
  assert.deepEqual(restored.segments, project.segments);
  assert.deepEqual(restored.annotations, project.annotations);
  const ledger = (await desk('exportList')).filter(entry => entry.projectId === project.id);
  for (const [kind, { target, text }] of Object.entries(output)) {
    assert.ok(ledger.some(entry => entry.kind === kind && entry.path === target), `重启后缺少 ${kind} 导出记录`);
    assert.equal(await fs.readFile(target, 'utf8'), text);
  }
  return '重启后按原 ID 读回媒体引用、字幕、时间笔记及两种导出记录，文件正文保留';
}

async function downloadEntries(directory) {
  return fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function waitForPartialMedia(download, running, remaining) {
  const fragment = /\.part(?:-Frag\d+)?$/i;
  const separateStream = /^media\.f[\w-]+\./i;
  while (running() && remaining() > 0) {
    for (const directory of await downloadEntries(download)) {
      if (!directory.isDirectory() || !directory.name.startsWith('online-')) continue;
      const folder = path.join(download, directory.name);
      for (const entry of await downloadEntries(folder)) {
        if (!entry.isFile() || !(fragment.test(entry.name) || separateStream.test(entry.name))) continue;
        if (!onlineMedia.test(entry.name.replace(fragment, '').replace(separateStream, 'media.'))) continue;
        const stat = await fs.lstat(path.join(folder, entry.name)).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (stat?.isFile() && stat.size > 0) return true;
      }
    }
    await delay(Math.min(50, remaining()));
  }
  return false;
}

async function online({ desk, page, profile, temp, progress }) {
  const mode = process.env.PIANKE_TEST_ONLINE;
  const isBili = mode !== '1';
  const platform = isBili ? 'B站' : 'Vimeo';
  const url = isBili ? biliUrl : vimeoUrl;
  const limit = isBili ? biliMs : vimeoMs;
  const expires = performance.now() + limit;
  const remaining = () => Math.max(0, Math.ceil(expires - performance.now()));
  const withinBudget = (promise, label) => deadline(promise, remaining(), label);
  const download = path.join(profile, 'downloads');
  const library = path.join(profile, 'library.json');
  const settings = await withinBudget(desk('workspaceSettings'), '读取在线导入设置');
  samePath(settings.downloadDir, download);
  assert.equal(settings.cookiesFile, '', '在线用例应使用空白的 Cookie 文件设置');

  let pending;
  function startImport() {
    assert.ok(remaining() > 0, '在线测试时间已用完');
    const request = page.evaluate(link => window.desk.importOnline(link), url);
    pending = request;
    const settled = () => { pending = undefined; };
    request.then(settled, settled);
    return request;
  }

  progress(`${platform} 公开视频，在线检查限时 ${limit / 1000} 秒`);
  try {
    if (mode === 'bili-cancel') {
      async function snapshot() {
        const [entries, jobs, listing, libraryText] = await withinBudget(Promise.all([
          downloadEntries(download), desk('jobList'), desk('list'), fs.readFile(library, 'utf8')
        ]), '读取下载目录、任务与项目库');
        return { downloads: entries.map(entry => entry.name).sort(), jobs, projects: listing.projects, libraryText };
      }
      const before = await snapshot();
      assert.deepEqual(before.downloads, [], '取消用例开始时下载目录应为空');

      progress('开始真实下载，等待写入媒体临时文件');
      const first = startImport();
      const partial = await withinBudget(waitForPartialMedia(download, () => pending === first, remaining),
        '等待真实媒体写入临时文件');
      if (pending !== first) {
        await first;
        assert.fail('下载先于取消完成');
      }
      assert.ok(partial, '取消前应观察到真实媒体临时文件');
      progress('已观察到媒体写入，正在取消并等待下载退出');
      assert.equal(await withinBudget(desk('cancelOnline'), '取消在线导入'), true, '取消接口应返回成功');
      await assert.rejects(withinBudget(first, '等待取消后的在线导入退出'), /已取消在线导入/,
        '真实下载应以在线导入已取消结束');

      const after = await snapshot();
      assert.deepEqual(after.downloads, before.downloads, '取消后下载目录应清除临时产物');
      assert.deepEqual(after.jobs, before.jobs, '取消后任务列表应恢复到导入前');
      assert.deepEqual(after.projects, before.projects, '取消后项目列表应保持导入前状态');
      assert.equal(after.libraryText, before.libraryText, '取消后磁盘项目库应保持导入前状态');
      await withinBudget(Promise.all(['library.json.tmp', 'jobs.json.tmp'].map(name =>
        assert.rejects(fs.lstat(path.join(profile, name)), { code: 'ENOENT' }, '取消后不得留下库或任务临时文件')
      )), '检查项目库和任务临时文件');
      progress('已核对下载目录、任务和项目库，开始重新导入同一链接');
    } else {
      progress('开始导入公开视频');
    }

    const project = await withinBudget(startImport(), 'window.desk.importOnline');
    assert.ok(project.id && project.title && project.media, '应用应返回有媒体的项目');
    const { projects } = await withinBudget(desk('list'), '读回在线项目列表');
    assert.ok(projects.some(entry => entry.id === project.id && entry.title === project.title && entry.media === project.media),
      '项目列表应包含下载项目和对应的媒体引用');

    const dirs = (await withinBudget(downloadEntries(download), '查看下载目录')).filter(entry => entry.isDirectory());
    assert.equal(dirs.length, 1, '一次导入应生成一个新下载目录');
    const directory = path.join(download, dirs[0].name);
    const files = (await withinBudget(downloadEntries(directory), '查看落盘媒体'))
      .filter(entry => entry.isFile() && onlineMedia.test(entry.name));
    assert.equal(files.length, 1, '应有一份实际下载完成的媒体');
    const file = await withinBudget(fs.realpath(path.join(directory, files[0].name)), '解析落盘媒体路径');
    assert.ok(inside(download, file), '下载媒体必须位于隔离下载目录');
    const { size } = await withinBudget(fs.stat(file), '读取落盘媒体大小');
    assert.ok(size > 0, '下载文件不能为空');

    const stored = JSON.parse(await withinBudget(fs.readFile(library, 'utf8'), '读回磁盘项目库'))
      .find(entry => entry.id === project.id);
    assert.equal(stored?.title, project.title, '磁盘项目库应包含已导入的项目');
    samePath(stored.mediaPath, file, '磁盘项目库应引用实际下载的媒体');
    progress('项目已读回，媒体已落盘，开始用 ffprobe 核对视频流与时长');
    assert.ok(remaining() > 0, 'ffprobe 检查前在线测试时间已用完');
    const probe = spawnSync(ffprobe(), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json', file], { encoding: 'utf8', env: appEnv(temp), windowsHide: true, timeout: Math.min(10000, remaining()) || 1 });
    if (probe.error) throw probe.error;
    assert.equal(probe.status, 0, 'ffprobe 读取失败 · ' + briefError(String(probe.stderr).trim() || probe.signal || probe.status));
    const metadata = JSON.parse(probe.stdout);
    assert.ok(metadata.streams?.some(stream => stream.codec_type === 'video'), '下载文件必须包含视频流');
    const seconds = Number(metadata.format?.duration);
    assert.ok(Number.isFinite(seconds) && seconds > 0, '下载视频必须有正时长');
    if (isBili) assert.ok(Math.abs(seconds - 235) <= 5, 'B站样片时长应接近 235 秒');
    return `${files[0].name}，${size} 字节，${seconds.toFixed(2)} 秒，字幕 ${project.segments.length} 条` +
      (project.importWarning ? '，应用报告字幕导入警告' : '');
  } catch (error) {
    const request = pending;
    if (request) {
      progress('正在取消尚未结束的下载');
      try {
        await deadline(desk('cancelOnline'), 5000, '取消在线导入');
        await deadline(request.catch(() => {}), 5000, '等待下载退出');
      } catch (cancelError) {
        progress('取消或等待下载退出失败 · ' + briefError(cancelError));
      }
    }
    throw error;
  }
}

const cases = new Map([
  ['webhook', webhook], ['obsidian-link', obsidianLink], ['obsidian-vault', obsidianVault], ['rss', rss],
  ['watch', watch], ['batch', batch], ['export', exportsCase], ['restart', restartCase], ['online', online]
]);

async function main() {
  const requested = process.argv.slice(2);
  if (requested.length === 1 && requested[0] === '--list') {
    console.log([...cases.keys()].join('\n'));
    return;
  }
  const selected = requested.length ? [...new Set(requested)] : [...cases.keys()];
  for (const name of selected) assert.ok(cases.has(name), `未知用例 ${name}，可用 --list 查看用例`);
  const onlineEnabled = ['1', 'bili', 'bili-cancel'].includes(process.env.PIANKE_TEST_ONLINE);
  const results = { PASS: 0, FAIL: 0, SKIP: 0 };
  let electron;
  let executablePath;
  let tempBase;
  if (selected.some(name => name !== 'online' || onlineEnabled)) {
    assert.ok(process.env.PIANKE_TEST_EXE, '请将 PIANKE_TEST_EXE 指向打包的应用程序');
    executablePath = path.resolve(process.env.PIANKE_TEST_EXE);
    assert.ok((await fs.stat(executablePath)).isFile(), 'PIANKE_TEST_EXE 必须指向可执行文件');
    ({ _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
      os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
    )));
    tempBase = await fs.realpath(os.tmpdir());
  }
  let exitUnconfirmed = false;
  for (const name of selected) {
    if (name === 'online' && !onlineEnabled) {
      console.log(`[SKIP] ${name} · 设置 PIANKE_TEST_ONLINE=1、bili 或 bili-cancel 后运行`);
      results.SKIP++;
      continue;
    }
    let temp;
    let fixture;
    let detail;
    let retainTemp = false;
    const state = { child: null, failures: [] };
    const started = Date.now();
    const progress = message => console.log(`[RUN] ${name} · ${message}`);
    progress('启动隔离的打包应用');
    try {
      temp = await fs.mkdtemp(path.join(tempBase, 'pianke-real-platform-'));
      fixture = await serveFixture();
      detail = await runIsolated(electron, executablePath, temp, fixture, cases.get(name), state, progress);
    } catch (error) {
      state.failures.push({ phase: '准备', error });
    } finally {
      try {
        if (fixture) await deadline(fixture.close(), 5000, '关闭本地测试服务');
      } catch (error) {
        state.failures.push({ phase: '关闭本地测试服务', error });
      }
      try {
        retainTemp = Boolean(state.child && !hasExited(state.child));
        if (retainTemp) exitUnconfirmed = true;
        else if (temp) {
          const resolved = await fs.realpath(temp);
          samePath(resolved, temp);
          samePath(path.dirname(resolved), tempBase);
          assert.ok(path.basename(resolved).startsWith('pianke-real-platform-'));
          await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3 });
        }
      } catch (error) {
        state.failures.push({ phase: '清理临时目录', error });
      }
    }
    const elapsed = `${((Date.now() - started) / 1000).toFixed(1)} 秒`;
    if (state.failures.length) {
      results.FAIL++;
      const diagnostics = state.failures.map(({ phase, error }) => {
        const location = /real-platform\.cjs:(\d+):\d+/.exec(error?.stack || '');
        return phase + ' · ' + briefError(error) + (location ? '（第 ' + location[1] + ' 行）' : '');
      });
      if (retainTemp) diagnostics.push('Electron 退出尚未确认，临时目录已保留');
      console.error(`[FAIL] ${name} · ${elapsed}\n${diagnostics.join('\n')}`);
    } else {
      results.PASS++;
      console.log(`[PASS] ${name} · ${elapsed} · ${detail}`);
    }
  }
  console.log(`合计 PASS ${results.PASS} / FAIL ${results.FAIL} / SKIP ${results.SKIP}`);
  if (results.FAIL) process.exitCode = 1;
  if (exitUnconfirmed) {
    await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', resolve))));
    process.exit(1);
  }
}

main().catch(error => {
  console.error('[FAIL] 准备 · ' + briefError(error));
  process.exitCode = 1;
});
