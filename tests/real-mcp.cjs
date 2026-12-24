'use strict';

// PIANKE_TEST_EXE must point to the packaged desktop app under test.
// Run all tools with node tests/real-mcp.cjs, or pass --only pianke_export,pianke_call.
// Child diagnostics and service response bodies must never reach the report.

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const root = path.join(__dirname, '..');
const serverEntry = path.resolve(root, '..', 'pianke-mcp', 'server.mjs');
const modelBase = 'http://127.0.0.1:8080/v1';
const publicPage = 'https://www.iana.org/help/example-domains';
const defaultLanPort = 7621;
const tempPrefix = 'pianke-real-mcp-';
const keyword = 'piankecopper42';
const editedKeyword = 'piankeedited73';
const initialTitle = 'pianke-mcp-fixture';
const editedTitle = '片刻 MCP 盆栽测试';
const originalTag = 'pianke-mcp-test';
const renamedTag = 'pianke-mcp-renamed';
const notePrompt = '只根据字幕写一段简短的盆栽养护笔记，包含浇水前的检查、光照和叶片养护。';

const cues = [
  ['00:00:01,250 --> 00:00:03,750', '给盆栽浇水之前要摸一摸表土，干了再浇水。养护示例编号 ' + keyword + '。'],
  ['00:00:07,000 --> 00:00:09,500', '盆栽要放在明亮的位置，避免正午的强光。'],
  ['00:00:14,000 --> 00:00:16,250', '每个月检查一次叶片，清理枯叶。']
];
const subtitles = cues.map(([time, text], index) => [index + 1, time, text].join('\n')).join('\n\n') + '\n';
const gardenText = /浇水|土壤|光照|叶[片子]|盆栽|water|soil|plant|leaves/i;

class CheckError extends Error {}
class Deadline extends Error {}
class Untested extends Error {}
class ToolRejection extends Error {
  constructor(detail) {
    super('工具返回业务错误');
    this.detail = detail;
  }
}

function check(condition, evidence) {
  if (!condition) throw new CheckError(evidence);
}

function success(evidence) { return { status: '成功', passed: true, evidence }; }
function refused(evidence) { return { status: '拒绝', passed: true, evidence }; }
function untested(evidence) { return { status: '未测', passed: null, evidence }; }

function explain(error) {
  if (error instanceof Deadline) return { status: '未测', passed: false, evidence: '达到本项时限，未取得完整业务证据' };
  if (error instanceof Untested || error instanceof CheckError) {
    return { status: '未测', passed: false, evidence: error.message };
  }
  if (!(error instanceof ToolRejection)) {
    return { status: '未测', passed: false, evidence: '执行异常，未取得完整业务证据' };
  }
  return { status: '拒绝', passed: false, evidence: businessErrorKind(error.detail) };
}

function businessErrorKind(detail) {
  const kinds = [
    [/生产|局域网|令牌|连不上片刻/, '桌面服务连接或认证失败'],
    [/正在处理|正在生成/, '测试项目仍有任务在运行'],
    [/模型.*密钥|密钥.*验证|API.?KEY/i, '模型服务未通过配置或认证检查'],
    [/视觉模型|读图片|画面识别失败/, '视觉模型拒绝图像或未识别画面'],
    [/ffmpeg|提取画面失败|抽样画面失败/i, '媒体处理失败'],
    [/超时/i, '请求超时'],
    [/连接失败|fetch failed|抓到正文/i, '请求连接失败或正文抓取失败'],
    [/结果|格式|JSON|引用/i, '返回内容未通过应用校验']
  ];
  return kinds.find(([pattern]) => pattern.test(detail))?.[1] || '工具返回其他业务错误';
}

function within(ms, operation) {
  const controller = new AbortController();
  let timer;
  const expires = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Deadline();
      reject(error);
      controller.abort(error);
    }, ms);
  });
  return Promise.race([expires, Promise.resolve().then(() => operation(controller.signal))])
    .finally(() => clearTimeout(timer));
}

function samePath(left, right) {
  return typeof left === 'string' && path.isAbsolute(left) && path.relative(left, right) === '';
}

function isolatedEnv(directory) {
  const keys = /^(?:PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|PIANKE_FFMPEG|PIANKE_FFPROBE)$/i;
  return {
    ...Object.fromEntries(Object.keys(process.env).filter(key => keys.test(key)).map(key => [key, process.env[key]])),
    HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, XDG_DATA_HOME: directory,
    TEMP: directory, TMP: directory, TMPDIR: directory,
    PIANKE_NO_WEB: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1'
  };
}

function listen(server, host, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true, ipv6Only: false }, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function reserveDefaultPort(guards) {
  // Match the app's dual-stack wildcard bind. Drop every connection without reading or sending data.
  const guard = net.createServer({ pauseOnConnect: true }, socket => socket.destroy());
  try {
    try {
      await listen(guard, '::', defaultLanPort);
    } catch (error) {
      if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
      await listen(guard, '0.0.0.0', defaultLanPort);
    }
  } catch {
    throw new CheckError('无法占用默认端口作为保护，已停止启动测试实例');
  }
  guards.push(guard);
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  return new Promise(resolve => child.once('exit', resolve));
}

async function closeDesktop(app) {
  if (!app) return;
  const child = app.process();
  const exited = waitForExit(child);
  try {
    await within(8000, async () => { await app.close(); await exited; });
  } catch {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        await new Promise(resolve => execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, () => resolve()));
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await within(5000, () => exited);
  }
}

class StdioMcp {
  #child;
  #pending = new Map();
  #nextId = 0;
  #failure;
  #closed;

  constructor(directory, baseUrl, token) {
    // The client also consults its APPDATA fallback when redacting tool results.
    // Its working directory and every data directory resolve to this fresh temp tree.
    this.#child = spawn(process.execPath, [serverEntry], {
      cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...isolatedEnv(directory), PIANKE_BASE_URL: baseUrl, PIANKE_TOKEN: token }
    });
    const lines = readline.createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    const fail = evidence => {
      this.#failure ??= new CheckError(evidence);
      for (const request of this.#pending.values()) request.finish(this.#failure);
    };
    this.#closed = new Promise(resolve => this.#child.once('close', () => {
      fail('MCP 子进程已关闭');
      resolve();
    }));
    this.#child.on('error', () => fail('无法启动 MCP 子进程'));
    this.#child.stdin.on('error', () => fail('MCP 输入管道已关闭'));
    this.#child.stdout.on('error', () => fail('MCP 输出管道已关闭'));
    lines.on('line', line => {
      if (line.includes(token)) {
        fail('MCP 输出含未脱敏的测试令牌');
        this.#child.kill();
        return;
      }
      let response;
      try { response = JSON.parse(line); } catch {
        fail('MCP 输出含无效 JSON-RPC 消息');
        return;
      }
      if (response?.jsonrpc !== '2.0') {
        fail('MCP 响应协议版本无效');
        return;
      }
      const request = this.#pending.get(response.id);
      if (!request) return;
      if (response.error || !Object.hasOwn(response, 'result')) {
        request.finish(new CheckError('MCP 返回 JSON-RPC 错误或缺少 result'));
      } else {
        request.finish(null, response.result);
      }
    });
  }

  notify(method) {
    if (this.#failure) throw this.#failure;
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  request(method, params, signal) {
    signal.throwIfAborted();
    if (this.#failure) throw this.#failure;
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const abort = () => finish(signal.reason);
      const finish = (error, result) => {
        this.#pending.delete(id);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      this.#pending.set(id, { finish });
      signal.addEventListener('abort', abort, { once: true });
      this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async tool(name, args, signal) {
    const result = await this.request('tools/call', { name, arguments: args }, signal);
    const first = result?.content?.[0];
    check(first?.type === 'text' && typeof first.text === 'string', 'MCP 工具缺少文本结果');
    if (result.isError === true) throw new ToolRejection(first.text);
    try { return JSON.parse(first.text); } catch { throw new CheckError('MCP 工具结果未编码为 JSON'); }
  }

  async close() {
    this.#child.stdin.end();
    try { await within(3000, () => this.#closed); }
    catch {
      this.#child.kill('SIGKILL');
      await within(5000, () => this.#closed);
    }
  }
}

async function expectRejection(operation, pattern, evidence) {
  try {
    await operation();
  } catch (error) {
    if (!(error instanceof ToolRejection)) throw error;
    check(pattern.test(error.detail), evidence + '。实际错误类别为' + businessErrorKind(error.detail));
    return;
  }
  throw new CheckError('应当拒绝的调用返回了成功');
}


function loopbackReceiver() {
  const deliveries = [];
  const server = http.createServer((request, response) => {
    const handle = async () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/deliver') {
        let size = 0;
        const chunks = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 256 * 1024) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        deliveries.push({ payload, contentType: request.headers['content-type'] });
        response.writeHead(204).end();
        return;
      }
      response.writeHead(404).end();
    };
    handle().catch(() => response.writeHead(400).end());
  });
  return { server, deliveries };
}

function desk(page, channel, ...args) {
  return page.evaluate(({ channel, args }) => window.desk[channel](...args), { channel, args });
}

function titlesAndIds(projects, ...ids) {
  return Array.isArray(projects) && projects.length === ids.length &&
    ids.every(id => projects.some(project => project.id === id));
}

async function boot(ctx, signal) {
  const executable = process.env.PIANKE_TEST_EXE;
  check(executable, '请通过 PIANKE_TEST_EXE 指定打包版桌面程序');
  ctx.phase = '准备临时配置';
  await fs.mkdir(ctx.profile);
  await fs.mkdir(ctx.desktopHome);
  await fs.mkdir(ctx.mcpHome);
  check((await fs.readdir(ctx.profile)).length === 0, '桌面测试配置目录应为空');
  await reserveDefaultPort(ctx.guards);
  ctx.services = loopbackReceiver();
  ctx.serviceBase = 'http://127.0.0.1:' + await listen(ctx.services.server, '127.0.0.1');

  // Playwright captures the app output, which includes its newly generated LAN URL.
  // Keep Playwright browser diagnostics off and never emit launch errors verbatim.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  delete process.env.PWDEBUGIMPL;
  const playwright = process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  );
  ctx.phase = '启动打包版桌面';
  const { _electron: electron } = require(playwright);
  ctx.app = await electron.launch({
    executablePath: path.resolve(root, executable),
    args: ['--user-data-dir=' + ctx.profile],
    cwd: root,
    // MCP requires the packaged application's real Web server.
    env: { ...isolatedEnv(ctx.desktopHome), PIANKE_NO_WEB: '0' },
    timeout: 30_000
  });
  signal.throwIfAborted();
  const paths = await ctx.app.evaluate(({ app }) => ({
    userData: app.getPath('userData'), sessionData: app.getPath('sessionData')
  }));
  check(samePath(paths.userData, ctx.profile) && samePath(paths.sessionData, ctx.profile) &&
    samePath(await fs.realpath(ctx.profile), ctx.profile), '运行实例未同时使用独立的用户配置目录和会话目录');
  await ctx.app.evaluate(({ app }, scratch) => app.setPath('temp', scratch), ctx.desktopHome);

  ctx.phase = '验证 LAN 与隔离库';
  ctx.page = await ctx.app.firstWindow();
  await ctx.page.waitForFunction(async () => Boolean(window.desk && (await window.desk.lanStatus()).enabled),
    null, { timeout: 15_000 });
  const lan = await ctx.page.evaluate(async () => {
    const { enabled, port, token } = await window.desk.lanStatus();
    return { enabled, port, token };
  });
  check(lan.enabled && Number.isInteger(lan.port) && lan.port > 0 && lan.port <= 65535 && lan.port !== defaultLanPort,
    '必须启用 Web 并使用独立的非默认端口');
  check(typeof lan.token === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(lan.token), '测试实例未生成有效的 LAN 令牌');
  ctx.port = lan.port;
  ctx.baseUrl = 'http://127.0.0.1:' + ctx.port;

  // Disable redirects and other destinations while preserving the real HTTP requests and responses.
  await ctx.app.evaluate((_electron, { modelBase, publicPage, serviceBase }) => {
    const realFetch = globalThis.fetch;
    const allowed = new Set([
      'GET ' + modelBase + '/models',
      'POST ' + modelBase + '/chat/completions',
      'GET ' + publicPage,
      'POST ' + serviceBase + '/deliver'
    ]);
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const method = String(init?.method || input.method || 'GET').toUpperCase();
      const route = method + ' ' + url.origin + url.pathname;
      if (!allowed.has(route) || url.search || url.username || url.password) {
        throw new Error('测试实例拒绝请求未授权的地址。');
      }
      return realFetch(input, { ...init, redirect: 'error' });
    };
  }, { modelBase, publicPage, serviceBase: ctx.serviceBase });

  ctx.phase = '连接相邻 MCP 服务';
  ctx.mcp = new StdioMcp(ctx.mcpHome, ctx.baseUrl, lan.token);
  const initialize = await ctx.mcp.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pianke-real-mcp', version: '1' }
  }, signal);
  check(initialize?.protocolVersion === '2025-06-18' && initialize?.serverInfo?.name === 'pianke-mcp' &&
    initialize.capabilities?.tools, 'MCP 初始化握手或工具能力不符');
  ctx.mcp.notify('notifications/initialized');
  const catalog = await ctx.mcp.request('tools/list', {}, signal);
  const names = catalog?.tools?.map(entry => entry.name);
  check(cases.size === 32 && names?.length === 32 && new Set(names).size === 32 &&
    names.every(name => cases.has(name)), '服务返回的 32 工具与用例清单不一致');

  ctx.phase = '确认干净配置';
  const checkup = scope(ctx, signal);
  const desktopList = await checkup.desk('list');
  const webList = await checkup.run('pianke_list_projects');
  for (const list of [desktopList, webList]) {
    check(titlesAndIds(list?.projects, 'demo') && list.collections?.length === 0 && !list.libraryWarning &&
      list.projects[0].title === '如何照顾盆栽' && list.projects[0].segments?.some(cue => cue.text.includes('第一点')),
    '初始桌面库和 MCP 库只能有随包示例和空合集');
    check(list.configured === false && list.hasSavedKey === false && list.environmentKey === false,
      '干净配置出现已设置的模型凭证');
  }
  const workspace = await checkup.channel('workspaceSettings');
  check(samePath(workspace?.exportDir, path.join(ctx.profile, 'exports')) &&
    samePath(workspace?.downloadDir, path.join(ctx.profile, 'downloads')) &&
    !workspace.custom && !workspace.cookiesFile && !workspace.whisperModelDir,
  '默认导出和下载目录必须在临时配置内，且没有自定义 Cookie 或模型路径');
  const search = await checkup.desk('searchStatus');
  const delivery = await checkup.desk('deliveryStatus');
  check(search?.provider === 'none' && !search.hasKey && !search.endpoint && !delivery?.notionConfigured &&
    !delivery?.webhookHasSecret && !delivery?.webhookUrl && !delivery?.obsidianVault,
  '空配置含第三方检索或投递配置');
  check((await checkup.run('pianke_list_jobs')).length === 0 && (await checkup.channel('exportList')).length === 0,
    '干净库不应含作业或导出记录');
  ctx.usageBaseline = await checkup.run('pianke_usage', { summary: true });
  check(ctx.usageBaseline?.all?.calls === 0 && ctx.usageBaseline?.thisMonth?.calls === 0,
    '干净库的用量基线应为零');

  signal.throwIfAborted();
  ctx.phase = '导入生成的隔离项目';
  const video = path.join(ctx.temp, initialTitle + '.mp4');
  const srt = path.join(ctx.temp, initialTitle + '.srt');
  await fs.copyFile(path.join(root, 'demo', 'demo.mp4'), video);
  await fs.writeFile(srt, subtitles, 'utf8');
  await ctx.app.evaluate(({ dialog }, filePaths) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async (_window, options) => {
      dialog.showOpenDialog = original;
      if (options?.title !== '导入视频、音频或字幕') return { canceled: true, filePaths: [] };
      return { canceled: false, filePaths };
    };
  }, [video, srt]);
  const created = await checkup.desk('importFiles');
  check(typeof created?.id === 'string' && created.id !== 'demo' && created.title === initialTitle &&
    created.segments?.length === cues.length && created.segments[0].text === cues[0][1] && !created.notes,
  '桌面导入没有从临时媒体和字幕创建新项目');
  ctx.projectId = created.id;
  const after = await checkup.project(created.id, { segments: true, media: true });
  check(after.title === initialTitle && after.segments?.length === cues.length && after.media?.startsWith('/media/library/'),
    'MCP 未读回桌面创建的项目和同源媒体地址');
  const isolatedList = await checkup.run('pianke_list_projects', { summary: true });
  check(titlesAndIds(isolatedList.projects, 'demo', created.id), '隔离库出现非测试项目');
}

function scope(ctx, signal) {
  const run = (name, args = {}) => ctx.mcp.tool(name, args, signal);
  return {
    ctx, signal, run,
    channel: (channel, args = []) => run('pianke_call', { channel, args }),
    project: (id = ctx.projectId, include = {}) => run('pianke_get_project', { id, compact: true, include }),
    desk: (name, ...args) => {
      signal.throwIfAborted();
      return desk(ctx.page, name, ...args);
    }
  };
}

async function requireModel(test) {
  const { ctx, signal } = test;
  if (ctx.model) return ctx.model;
  if (ctx.modelUnavailable) throw new Untested(ctx.modelUnavailable);
  const discovery = await ctx.app.evaluate(async (_electron, endpoint) => {
    let response;
    try {
      response = await fetch(endpoint, { signal: AbortSignal.timeout(6000) });
    } catch {
      return { unavailable: true };
    }
    if (!response.ok) return { status: response.status };
    try {
      return { models: (await response.json())?.data };
    } catch {
      return {};
    }
  }, modelBase + '/models');
  signal.throwIfAborted();
  if (discovery.unavailable) {
    ctx.modelUnavailable = '本机模型列表接口未连接，本项未调用模型';
    throw new Untested(ctx.modelUnavailable);
  }
  check(discovery.status === undefined, '本机模型列表接口返回 HTTP ' + discovery.status);
  const { models } = discovery;
  check(Array.isArray(models), '本机模型列表缺少标准 data 数组');
  const candidates = models.filter(entry =>
    typeof entry?.id === 'string' && entry.id.length <= 200 && entry.id.trim() === entry.id &&
    entry.id && !/[\u0000-\u001f]|embed|rerank/i.test(entry.id));
  if (!candidates.length) {
    ctx.modelUnavailable = '本机 127.0.0.1:8080/v1/models 未提供可用的模型，本项未调用模型';
    throw new Untested(ctx.modelUnavailable);
  }
  const vision = candidates.find(entry => entry.capabilities?.includes?.('multimodal') ||
    entry.modalities?.includes?.('image') || /vision|llava|minicpm|[-_.\/]vl(?:\b|\d)/i.test(entry.id));
  const model = candidates.find(entry => entry !== vision) || candidates[0];
  signal.throwIfAborted();
  const settings = { provider: 'compat', model: model.id, visionModel: vision?.id || model.id, baseUrl: modelBase, key: '' };
  const saved = await test.desk('saveModelSettings', settings);
  check(saved?.provider === 'compat' && saved.configured === true && saved.isLocal === true &&
    saved.baseUrl === modelBase && saved.model === settings.model && !saved.hasSavedKey && !saved.environmentKey,
  '桌面接口没有保存无真实密钥的本机兼容模型');
  ctx.model = settings;
  return settings;
}

async function missingModelJob(test) {
  const { ctx } = test;
  if (ctx.failedJob) return ctx.failedJob;
  check(!ctx.model, '失败重试用例必须从未配置模型的隔离实例开始');
  await expectRejection(() => test.run('pianke_generate', { id: ctx.projectId, options: { prompt: notePrompt } }),
    /配置.*(?:API.*密钥|模型)|DEEPSEEK_API_KEY/i, '未配置模型时没有返回预期的模型配置错误');
  const jobs = await test.run('pianke_list_jobs', { summary: true, status: 'fail', limit: 10 });
  const failure = jobs.find(job => job.projectId === ctx.projectId && job.kind === 'notes');
  const project = await test.project(ctx.projectId, { notes: true });
  check(failure?.id && failure.status === 'fail' && Number.isFinite(Date.parse(failure.endedAt)) &&
    failure.error && !project.notes?.text, '失败记录、结束时间或失败后项目的空笔记状态不符');
  ctx.failedJob = failure;
  return failure;
}

function substantive(text, topic, min = 12) {
  return typeof text === 'string' && text.trim().length >= min && topic.test(text);
}

async function verifyNote(test, id, result, prompt) {
  check(result?.id === id && substantialNote(result.notes), '没有生成可识别的盆栽养护笔记');
  const stored = await test.project(id, { notes: true, prompt: true });
  check(stored.notes?.text === result.notes.text && stored.prompt === prompt, '生成笔记或指定提示词没有写入项目');
  check(result.notes.citations.every(citation => result.segments?.some(cue => cue.id === citation)), '笔记引用不属于项目字幕');
  return stored.notes.text.trim().length;
}

function substantialNote(note) {
  return substantive(note?.text, gardenText, 24) && Array.isArray(note.citations);
}


const cases = new Map();
// Local requests can each take six minutes. Some tools retry or make sequential calls.
const modelRequestTimeout = 360_000;
const modelTimeout = modelRequestTimeout + 40_000;
const twoModelCallsTimeout = modelTimeout + modelRequestTimeout;
const fourModelCallsTimeout = modelTimeout + 3 * modelRequestTimeout;

function testCase(tool, name, run, timeout = 20_000) {
  if (!cases.has(tool)) cases.set(tool, []);
  cases.get(tool).push({ name, run, timeout });
}

testCase('pianke_status', '在线状态', async ({ run, ctx }) => {
  const status = await run('pianke_status');
  check(status?.ok === true && status.name === '片刻' && status.media === '/media/' && status.baseUrl === ctx.baseUrl &&
    status.modelStatus?.configured === false && status.modelStatus.environmentKey === false,
  'MCP 服务端口、应用标识或未配置模型状态不符');
  return success('真实 Web 服务已响应，模型状态来自未配置的隔离实例');
});

testCase('pianke_list_projects', '新建项目可发现', async ({ run, ctx }) => {
  const list = await run('pianke_list_projects', { summary: true });
  const imported = list.projects?.find(project => project.id === ctx.projectId);
  check(titlesAndIds(list.projects, 'demo', ctx.projectId) && list.collections?.length === 0 &&
    imported?.title === initialTitle && imported.segmentCount === cues.length && imported.hasNotes === false &&
    !Object.hasOwn(imported, 'segments'), '摘要列表未返回新建项目的字幕条数，或含其它项目');
  return success('桌面真实导入后，MCP 摘要只列内置示例和新建项目，新项目有 3 条字幕');
});

testCase('pianke_update', '编辑标题、标签和字幕', async ({ run, project, ctx }) => {
  const before = await project(ctx.projectId, { segments: true });
  const segments = before.segments.map((cue, index) => index === 0
    ? { ...cue, text: cue.text + ' 校对标记 ' + editedKeyword + '。' } : cue);
  const result = await run('pianke_update', { id: ctx.projectId, change: { title: editedTitle, tags: [originalTag], segments } });
  const stored = await project(ctx.projectId, { segments: true });
  check(result?.id === ctx.projectId && stored.title === editedTitle && stored.tags?.length === 1 &&
    stored.tags[0] === originalTag && stored.segments?.[0]?.text === segments[0].text &&
    stored.segments[0].start === before.segments[0].start && stored.segments[0].end === before.segments[0].end,
  '编辑后的标题、标签或字幕没有持久化回读');
  return success('通过 MCP 编辑标题、标签与首条字幕，独立回读确认新值且时间轴保持');
});

testCase('pianke_get_project', '读取项目和选择字段', async ({ project, ctx }) => {
  const basic = await project(ctx.projectId);
  const detailed = await project(ctx.projectId, { segments: true, media: true });
  check(basic.id === ctx.projectId && !Object.hasOwn(basic, 'segments') && !Object.hasOwn(basic, 'prompt') &&
    detailed.id === basic.id && detailed.title === basic.title && detailed.segments?.length === cues.length &&
    detailed.segments[0].text.includes(keyword) && detailed.media?.startsWith('/media/library/'),
  '精简项目读取未按请求返回字幕与同源媒体');
  return success('同一项目精简结果省略字幕，按需展开读回首条字幕及媒体地址');
});

testCase('pianke_search_library', '命中具体字幕与时间', async ({ run, project, ctx }) => {
  const projectData = await project(ctx.projectId, { segments: true });
  const text = projectData.segments[0].text;
  const query = text.includes(editedKeyword) ? editedKeyword : keyword;
  const hit = await run('pianke_search_library', { query, projectId: ctx.projectId });
  const miss = await run('pianke_search_library', { query, projectId: 'demo' });
  check(hit.results?.length === 1 && hit.cues === cues.length && hit.results[0].projectId === ctx.projectId &&
    hit.results[0].start === 1.25 && hit.results[0].text === text && miss.results?.length === 0,
  '检索未命中目标项目的真实首条字幕，或项目范围过滤失效');
  return success('命中隔离项目 1.25 秒字幕，切换到示例项目后同词零命中');
});

testCase('pianke_transcript', '字幕时间窗、分页与关键字', async ({ run, ctx }) => {
  const args = { id: ctx.projectId, from: 1, to: 16.25, mergeGap: 0, maxParagraphs: 1 };
  const first = await run('pianke_transcript', args);
  const next = await run('pianke_transcript', { ...args, offset: first.nextOffset });
  const match = await run('pianke_transcript', { ...args, keyword, context: 0, from: 1, to: 4 });
  check(first.id === ctx.projectId && first.paragraphs?.length === 1 && first.paragraphs[0].text.includes(keyword) &&
    first.truncated === true && first.totalParagraphs === cues.length && first.nextOffset === 1 &&
    next.paragraphs?.length === 1 && next.paragraphs[0].start === 7 && next.paragraphs[0].text === cues[1][1] &&
    match.paragraphs?.length === 1 && match.truncated === false && match.paragraphs[0].matches?.length === 1 &&
    match.paragraphs[0].matches[0].start === 1.25 && match.paragraphs[0].matches[0].end === 3.75,
  '字幕分页或关键词命中的实际时间与测试字幕不符');
  return success('按时间窗读回两页，关键字保留原始 1.25 至 3.75 秒区间');
});

testCase('pianke_annotate', '新增、编辑与删除时间笔记', async ({ run, project, ctx }) => {
  const id = ctx.projectId;
  const added = await run('pianke_annotate', { id, input: { time: 1.25, text: '测试盆栽笔记' } });
  const note = added.annotations?.find(entry => entry.time === 1.25 && entry.text === '测试盆栽笔记');
  check(note?.id, '没有新增可编辑的时间笔记');
  await run('pianke_annotate', { id, input: { noteId: note.id, time: 7, text: '测试盆栽笔记已校对' } });
  const saved = await project(id, { annotations: true });
  check(saved.annotations?.some(entry => entry.id === note.id && entry.time === 7 && entry.text === '测试盆栽笔记已校对'),
    '时间笔记的编辑没有持久化');
  await run('pianke_annotate', { id, input: { action: 'delete', noteId: note.id } });
  check((await project(id, { annotations: true })).annotations?.length === 0, '删除后仍存在测试时间笔记');
  return success('7 秒处回读到编辑后的笔记，删除后项目笔记列表为空');
});

testCase('pianke_rules', '保存并回读提示词规则', async ({ run }) => {
  const rules = '以项目字幕为依据。缺少证据时请说明。';
  const before = await run('pianke_rules');
  check(before?.rules === '', '隔离实例的提示词规则应为空');
  const saved = await run('pianke_rules', { action: 'save', rules });
  check(saved?.rules === rules && (await run('pianke_rules', { action: 'get' })).rules === rules,
    '新规则没有被持久化');
  return success('隔离实例的规则由空变为测试规则，独立查询确认');
});

testCase('pianke_presets', '创建、编辑与删除提示词预设', async ({ run }) => {
  const name = '片刻 MCP 测试预设';
  const text = '用两句话整理盆栽养护要点。';
  const created = await run('pianke_presets', { action: 'save', name, text });
  const preset = created.find(entry => entry.name === name && entry.text === text);
  check(preset?.id, '保存预设后没有返回新增的测试预设');
  const edited = '保留原始字幕的养护时间和频率。';
  await run('pianke_presets', { action: 'save', id: preset.id, name, text: edited });
  const brief = await run('pianke_presets', { action: 'list', fields: 'brief' });
  check(brief.some(entry => entry.id === preset.id && entry.textLength === edited.length && !Object.hasOwn(entry, 'text')),
    '预设编辑结果或简略列表不符');
  await run('pianke_presets', { action: 'delete', id: preset.id });
  check(!(await run('pianke_presets')).some(entry => entry.id === preset.id), '删除后预设仍在列表中');
  return success('通过实际预设 ID 更新，精简列表反映新内容长度，删除后查询不到');
});

testCase('pianke_tags', '重命名与删除标签', async ({ run, project, ctx }) => {
  const id = ctx.projectId;
  const start = await project(id);
  if (!start.tags?.includes(originalTag)) await run('pianke_update', { id, change: { tags: [originalTag] } });
  const listed = await run('pianke_tags');
  check(Array.isArray(listed) && listed.some(entry => entry?.tag === originalTag && entry.count === 1),
    '标签列表没有返回该标签及项目计数 1');
  const renamed = await run('pianke_tags', { action: 'rename', from: originalTag, to: renamedTag });
  const renamedProject = await project(id);
  check(renamed?.changed === 1 && Array.isArray(renamed.tags) &&
    renamed.tags.some(entry => entry?.tag === renamedTag && entry.count === 1) &&
    !renamed.tags.some(entry => entry?.tag === originalTag) &&
    renamedProject.tags?.includes(renamedTag) && !renamedProject.tags.includes(originalTag),
  '重命名没有同步更新目标项目和标签索引');
  const removed = await run('pianke_tags', { action: 'delete', tag: renamedTag });
  const finalTags = await run('pianke_tags');
  check(removed?.changed === 1 && Array.isArray(removed.tags) &&
    !removed.tags.some(entry => entry?.tag === renamedTag) &&
    !(await project(id)).tags?.includes(renamedTag) &&
    Array.isArray(finalTags) && !finalTags.some(entry => [originalTag, renamedTag].includes(entry?.tag)),
  '删除标签后项目与索引未同步');
  return success('隔离项目标签计数为 1，重命名与删除各更新 1 个项目');
});

testCase('pianke_export', '真实 VTT 导出与同名保护', async ({ run, project, channel, ctx }) => {
  const target = path.join(ctx.profile, 'exports', 'fixture.vtt');
  const args = { id: ctx.projectId, kind: 'file', format: 'vtt', savePath: target };
  const result = await run('pianke_export', args);
  check(result?.ok === true && samePath(result.path, target), '导出结果未指向隔离目录中的 VTT 文件');
  const actual = await fs.realpath(target);
  check(samePath(actual, target), '导出的文件指向了其他路径');
  const text = await fs.readFile(target, 'utf8');
  const stored = await project(ctx.projectId, { segments: true });
  check(text.startsWith('WEBVTT\n\n') && (text.match(/ --> /g) || []).length === cues.length &&
    cues.every(([time]) => text.includes(time.replaceAll(',', '.'))) &&
    stored.segments.every(cue => text.includes(cue.text)), 'VTT 文件缺少应导出的字幕或精确时间');
  const ledger = await channel('exportList');
  check(ledger.some(entry => entry.projectId === ctx.projectId && entry.kind === 'vtt' && samePath(entry.path, target)),
    '成功导出的文件未进入隔离导出记录');
  await expectRejection(() => run('pianke_export', args), /同名文件已存在/, '同名导出未返回预期保护错误');
  check((await fs.readFile(target, 'utf8')) === text, '拒绝同名导出后源文件发生变化');
  return success('读取真实 VTT 文件，3 条字幕和毫秒时间轴吻合，产出已登记，同名写入被拒绝');
});

testCase('pianke_visualize', '实际长图和时间轴预览', async ({ run, project, ctx }) => {
  const projectData = await project(ctx.projectId);
  const result = await run('pianke_visualize', { id: ctx.projectId });
  check(typeof result?.infographic === 'string' && result.infographic.startsWith('<!doctype html>') &&
    typeof result.chart === 'string' && result.chart.startsWith('<svg ') && /时间轴/.test(result.chart) &&
    result.infographic.includes(projectData.title) && result.chart.includes(projectData.title) &&
    result.chart.includes('00:00 – 00:16'), '长图或时间轴未渲染隔离项目的标题和字幕时点');
  return success('HTML 长图和 SVG 时间轴均包含实际项目标题与派生时间信息');
});

testCase('pianke_env', '检查本机依赖状态', async ({ run }) => {
  const env = await run('pianke_env');
  const names = ['ffmpeg', 'ffprobe', 'ytdlp', 'python', 'asr', 'production'];
  check(env?.items?.length === names.length && names.every(key =>
    env.items.some(item => item.key === key && typeof item.ok === 'boolean' && typeof item.detail === 'string')) &&
    env.items.find(item => item.key === 'production')?.ok === false, '环境探测项缺失，或使用了现有制作环境');
  return success('返回六项依赖状态，隔离环境无预装的用户制作环境');
}, 25_000);

testCase('pianke_import_online', '空链接拒绝且库不变', async ({ run, ctx }) => {
  await expectRejection(() => run('pianke_import_online', { url: '' }), /有效的在线视频链接|粘贴.*视频链接/,
    '空链接未返回预期校验错误');
  const listed = await run('pianke_list_projects', { summary: true });
  check(titlesAndIds(listed.projects, 'demo', ctx.projectId), '拒绝空链接后项目库有变化');
  return refused('空链接被拒绝，隔离库仍只有两个预期项目。实际在线视频导入留给独立测试');
});

testCase('pianke_list_jobs', '读出真实的失败任务', async test => {
  const job = await missingModelJob(test);
  const jobs = await test.run('pianke_list_jobs', { summary: true, status: 'fail', limit: 1 });
  const entry = jobs[0];
  check(jobs.length === 1 && entry.id === job.id && entry.status === 'fail' && entry.error && !Object.hasOwn(entry, 'payload'),
    '任务摘要没有按失败状态筛选，或暴露了任务输入');
  return success('真实发起笔记任务，在配置模型前失败，摘要读回同一失败记录及结束时间');
});

testCase('pianke_call', '受控通道和令牌脱敏', async ({ channel, ctx }) => {
  const lan = await channel('lanStatus');
  check(lan?.enabled === true && lan.port === ctx.port && lan.port !== defaultLanPort &&
    lan.token === '<hidden>' && Array.isArray(lan.urls) &&
    lan.urls.every(item => new URL(item.url).searchParams.get('t') === '<hidden>') &&
    (!lan.primary || new URL(lan.primary.url).searchParams.get('t') === '<hidden>'),
  'MCP LAN 状态未保持临时端口，或令牌与地址未脱敏');
  await expectRejection(() => channel('beginRecording', ['audio']), /电脑|麦克风|屏幕/,
    'MCP 未返回录制通道的预期拒绝理由');
  return success('白名单内状态通道可读，令牌及地址参数均脱敏，桌面录制通道被拒绝');
});

testCase('pianke_call', '失败任务重试后写回项目', async test => {
  const failed = await missingModelJob(test);
  await requireModel(test);
  const { ctx, channel, run } = test;
  const result = await channel('jobRetry', [failed.id]);
  const length = await verifyNote(test, ctx.projectId, result, notePrompt);
  const fresh = await run('pianke_list_jobs', { summary: true, status: 'ok', limit: 10 });
  const old = await run('pianke_list_jobs', { summary: true, status: 'fail', limit: 10 });
  check(fresh.some(job => job.id !== failed.id && job.projectId === ctx.projectId && job.kind === failed.kind &&
    job.status === 'ok' && Number.isFinite(Date.parse(job.endedAt))) && old.some(job => job.id === failed.id),
  '重试未留下独立成功记录或丢失了原失败记录');
  return success('用同一失败任务 ID 重试后，保留失败记录并新增成功记录，回读笔记 ' + length + ' 字');
}, twoModelCallsTimeout);


testCase('pianke_generate', '本机模型生成笔记', async test => {
  await requireModel(test);
  const before = await test.project('demo', { notes: true });
  const generated = await test.run('pianke_generate', { id: 'demo', options: { prompt: notePrompt } });
  const length = await verifyNote(test, 'demo', generated, notePrompt);
  check(generated.notes.text !== before.notes?.text, '生成调用沿用了示例内置笔记');
  return success('本机模型生成并保存 ' + length + ' 字养护笔记，内容不同于随包笔记');
}, twoModelCallsTimeout);

testCase('pianke_batch_generate', '两项目批量生成', async test => {
  await requireModel(test);
  const ids = ['demo', test.ctx.projectId];
  const prompt = '请用简短清单说明字幕里提到的浇水、光照和叶片养护方法。';
  const result = await test.run('pianke_batch_generate', { input: { ids, prompt } });
  check(Array.isArray(result?.done) && result.done.length === ids.length &&
    ids.every(id => result.done.filter(entry => entry?.id === id).length === 1),
  '批量工具未分别返回两个项目的结果');
  const failures = ids.flatMap((id, index) => {
    const entry = result.done.find(item => item.id === id);
    return entry.ok === true ? [] : [(index === 0 ? '内置示例' : '导入示例') + '：' + businessErrorKind(entry.error)];
  });
  check(failures.length === 0, '批量生成失败。' + failures.join('，'));
  for (const id of ids) {
    const stored = await test.project(id, { notes: true, prompt: true });
    check(substantialNote(stored.notes) && stored.prompt === prompt, '批量生成未更新项目的笔记和提示词');
  }
  return success('逐项确认 2 个批量结果成功，两项目均回读到本次提示词与养护笔记');
}, fourModelCallsTimeout);

testCase('pianke_ask_projects', '跨项目问题与引用', async test => {
  await requireModel(test);
  const { ctx, project, run } = test;
  const ids = [ctx.projectId, 'demo'];
  const sources = await Promise.all(ids.map(id => project(id, { segments: true })));
  const question = '两个项目都说浇水前应检查什么？请分别引用每个项目至少一条字幕。';
  const result = await run('pianke_ask_projects', { id: ctx.projectId, input: { projectIds: ids, question } });
  const answer = result.collectionAnswers?.at(-1);
  const stored = await project(ctx.projectId, { collectionAnswers: true });
  check(answer?.question === question && substantive(answer.text, /表土|土壤|盆土/, 6) &&
    ids.every(id => answer.citations?.some(citation => citation.projectId === id)) &&
    answer.citations.every(citation => sources.some(source => source.id === citation.projectId &&
      source.segments.some(cue => cue.id === citation.segmentId && cue.start === citation.time))) &&
    stored.collectionAnswers?.at(-1)?.text === answer.text, '跨项目回答没有覆盖两个项目的有效字幕引用，或未落库');
  return success('答复提到浇水前检查表土，引用映射到两个项目的字幕编号和时间');
}, modelTimeout);

testCase('pianke_translate', '字幕翻译与译轨持久化', async test => {
  await requireModel(test);
  const { ctx, project, run } = test;
  const result = await run('pianke_translate', { id: ctx.projectId, language: '英语' });
  const stored = await project(ctx.projectId, { segments: true, translations: true });
  const items = stored.translations?.en?.items;
  check(result?.activeTranslationLang === 'en' && stored.translations?.en?.source === 'translation' &&
    Object.keys(items || {}).length === cues.length && stored.segments.every(cue =>
      substantive(items[cue.id], /[A-Za-z]{3}/, 8) && items[cue.id] !== cue.text) &&
    /water|soil|plant/i.test(items[stored.segments[0].id]), '英语译文没有完整对应隔离项目的原字幕');
  return success('英语译轨已激活，3 条英文译文按原字幕 ID 持久保存');
}, modelTimeout);

testCase('pianke_proofread', '校对草稿中的实际错字', async test => {
  await requireModel(test);
  const { ctx, project, run } = test;
  const first = (await project(ctx.projectId, { segments: true })).segments[0];
  const typo = { ...first, text: '给盆栽浇氺之前，请先检查土壤表面是否干燥。' };
  const result = await run('pianke_proofread', { id: ctx.projectId, input: { segments: [typo] } });
  check(result?.checked === 1 && result.batches === 1 && result.changed === 1 &&
    result.items?.some(item => item.id === first.id && item.before === typo.text &&
      item.after.includes('浇水') && !item.after.includes('浇氺')), '校对未在同一条草稿字幕上修复已知错字');
  const stored = await project(ctx.projectId, { segments: true });
  check(stored.segments[0].text === first.text && stored.segments[0].start === first.start, '校对建议直接改动了原字幕');
  return success('模型在草稿中把“浇氺”改为“浇水”，原字幕等待读者采纳且内容与时间保持');
}, modelTimeout);

async function verifyCards(test, generate) {
  const { ctx, project, run } = test;
  await requireModel(test);
  const id = ctx.projectId;
  let stored = await project(id, { learning: true, segments: true });
  if (generate || !stored.learning?.flashcards?.length) {
    await run('pianke_learning', { id, type: 'flashcards' });
    stored = await project(id, { learning: true, segments: true });
  }
  const cards = stored.learning?.flashcards;
  check(cards?.length > 0 && cards.every(card =>
    typeof card.question === 'string' && card.question.trim() && typeof card.answer === 'string' && card.answer.trim() &&
    ['简单', '中等', '困难'].includes(card.difficulty) && Array.isArray(card.citations) &&
    card.citations.every(citation => stored.segments.some(cue => cue.id === citation))) &&
    cards.some(card => gardenText.test(card.question + card.answer)), '学习卡缺少养护问答、合法难度或字幕引用结构');
  return cards;
}

testCase('pianke_learning', '生成并读取学习卡', async test => {
  const cards = await verifyCards(test, true);
  return success('隔离项目持久化 ' + cards.length + ' 张养护学习卡，核对问答、难度与引用范围');
}, modelTimeout);

testCase('pianke_flashcard', '改难度并保留原卡片', async test => {
  const { ctx, project, run } = test;
  const [card] = await verifyCards(test, false);
  const target = card.difficulty === '困难' ? '简单' : '困难';
  await run('pianke_flashcard', { input: { id: ctx.projectId, index: 0, difficulty: target } });
  const stored = (await project(ctx.projectId, { learning: true })).learning.flashcards[0];
  check(stored.difficulty === target && stored.question === card.question && stored.answer === card.answer &&
    JSON.stringify(stored.citations) === JSON.stringify(card.citations), '学习卡未持久化新难度，或问答及引用被改动');
  return success('第一张学习卡的难度变更生效，原始问答及字幕引用保留');
}, modelTimeout);

testCase('pianke_web_search', '未配置检索服务时拒绝查询', async ({ run }) => {
  const settings = await run('pianke_call', { channel: 'searchStatus', args: [] });
  check(settings?.provider === 'none' && !settings.hasKey && !settings.endpoint,
    '隔离实例已有联网检索服务配置');
  await expectRejection(() => run('pianke_web_search', { query: '示例域名' }),
    /还没选择联网检索服务/, '未配置检索服务时没有返回预期的拒绝');
  return refused('真实应用拒绝无检索服务的查询，未配置外部检索');
});

testCase('pianke_summarize_web', '抓取 IANA 页面并生成总结', async test => {
  await requireModel(test);
  const result = await test.run('pianke_summarize_web', {
    input: { url: publicPage, prompt: '用中文概括示例域名用于什么，以及它们为什么被保留。' }
  });
  check(substantive(result?.markdown, /示例域名|example domains/i, 60) &&
    typeof result.title === 'string' && result.title.trim() && result.markdown.startsWith('# ' + result.title + '\n') &&
    result.markdown.includes('来源：' + publicPage) &&
    /(?:保留|文档|文献|示例|documentation|reserved)/i.test(result.markdown.split('来源：' + publicPage)[1] || ''),
  '网页结果未保留 IANA 来源和实际正文总结');
  return success('实际抓取许可的 IANA 页面，本机模型输出标题、来源及示例域名内容');
}, modelTimeout);

testCase('pianke_deliver_note', '本机 Webhook 实际收件', async ({ ctx, desk: desktop, run, project }) => {
  const webhookUrl = ctx.serviceBase + '/deliver';
  const settings = await desktop('saveDeliverySettings', { webhookUrl, clearWebhookSecret: true, clearNotionToken: true });
  check(settings?.webhookUrl === webhookUrl && !settings.notionConfigured && !settings.webhookHasSecret,
    '桌面接口未保存本次用例的本机 Webhook 地址');
  const id = ctx.projectId;
  const projectData = await project(id, { segments: true });
  const before = ctx.services.deliveries.length;
  const result = await run('pianke_deliver_note', { id, input: { target: 'webhook', blocks: { transcript: true } } });
  const delivery = ctx.services.deliveries[before];
  check(result?.ok === true && result.status === 204 && ctx.services.deliveries.length === before + 1 &&
    delivery?.contentType?.startsWith('application/json') && delivery.payload.projectId === id &&
    delivery.payload.title === projectData.title && delivery.payload.sections?.includes('字幕列表') &&
    delivery.payload.markdown?.startsWith('# ' + projectData.title + '\n') &&
    projectData.segments.every(cue => delivery.payload.markdown.includes(cue.text)) &&
    Number.isFinite(Date.parse(delivery.payload.sentAt)), '本机接收器未收到预期项目、完整字幕和发送时间');
  return success('本机 HTTP 接收器实际收到 1 次 JSON POST，项目、3 条字幕及发送时间正确');
});

testCase('pianke_polish', '润色有实际改动且保留原意', async test => {
  await requireModel(test);
  const text = '在给盆栽浇水之前的时候，先去检查一下土壤表面到底干不干。如果是干了，再给盆栽浇水。';
  const result = await test.run('pianke_polish', { input: { text, mode: '润色', prompt: '精简成一句话，保留先检查土壤再浇水的顺序。' } });
  const body = typeof result?.markdown === 'string' ? result.markdown.split('\n').slice(2).join('\n').trim() : '';
  check(typeof result?.title === 'string' && result.title.trim() && result.markdown?.startsWith('# ' + result.title) &&
    substantive(body, /土壤|表土|盆土/) && /浇水/.test(body) && body !== text,
  '润色没有生成新正文，或丢失检查土壤和浇水的意思');
  return success('本机模型返回新标题与润色正文，保留检查土壤和浇水两项原意');
}, modelTimeout);

testCase('pianke_ask_frame', '真实截帧后的画面问答', async test => {
  await requireModel(test);
  const question = '读出画面上的养护建议。浇水前要检查什么？';
  const result = await test.run('pianke_ask_frame', { id: 'demo', input: { time: 15, question } });
  const answer = result.answers?.at(-1);
  const stored = await test.project('demo', { answers: true });
  check(answer?.question === question && answer.frameTime === 15 &&
    substantive(answer.text, /土壤|盆土|表土|泥土/, 6) && /[浇澆]水/.test(answer.text) &&
    stored.answers?.at(-1)?.frameTime === 15 && stored.answers.at(-1).text === answer.text,
  '未读回与 15 秒画面相符的养护回答');
  return success('用内置视频 15 秒的实际截图问答，回读到带画面时间的浇水与土壤建议');
}, modelTimeout);

testCase('pianke_translate_vision', '抽帧识别并翻译画面文字', async test => {
  await requireModel(test);
  const result = await test.run('pianke_translate_vision', {
    id: 'demo', input: { interval: 5, duration: 20, region: { x: 0.05, y: 0.32, width: 0.65, height: 0.30 } }
  });
  const stored = (await test.run('pianke_list_projects')).projects?.find(project => project.id === 'demo');
  if (Number.isInteger(result?.failedFrames) && result.failedFrames > 0) {
    throw new CheckError('产品返回 ' + result.failedFrames + ' 张画面识别失败');
  }
  check(result?.frames >= 3 && result.uniqueFrames > 0 && result.uniqueFrames <= result.frames &&
    Number.isInteger(result.failedFrames) && result.segments?.some(cue => /土壤|光照|[浇澆]水/.test(cue.text)) &&
    result.segments.every(cue => Number.isFinite(cue.start) && cue.start >= 0 &&
      Number.isFinite(cue.end) && cue.end > cue.start && cue.end <= 25) &&
    JSON.stringify(stored?.visionSubs) === JSON.stringify(result.segments) && stored.visionMeta?.frames === result.frames,
  '抽帧、译文时间段或项目中保存的视觉翻译不符');
  return success('实际抽取 ' + result.frames + ' 帧，零识别失败，回读 ' + result.segments.length + ' 条有时点的译文');
}, fourModelCallsTimeout);

testCase('pianke_podcast', '保存双人讲稿', async ({ ctx, run, project }) => {
  const id = ctx.projectId;
  const turns = [{ speaker: 'A', text: '给盆栽浇水前看一下表土。' }, { speaker: 'B', text: '表土干了再浇水。' }];
  const result = await run('pianke_podcast', { action: 'save', id, turns });
  const stored = await project(id, { podcast: true });
  check(result?.id === id && JSON.stringify(stored.podcast?.turns) === JSON.stringify(turns), '双人讲稿未写回项目');
  return success('实际保存后回读两人各一轮讲稿，发言者与文字吻合');
});

testCase('pianke_podcast', '本机模型生成双人讲稿', async test => {
  await requireModel(test);
  const id = test.ctx.projectId;
  const before = await test.project(id, { podcast: true, podcastHistory: true });
  const result = await test.run('pianke_podcast', { action: 'create', id });
  const stored = await test.project(id, { podcast: true, podcastHistory: true });
  const turns = stored.podcast?.turns;
  check(result?.id === id && turns?.length >= 2 && ['A', 'B'].every(speaker => turns.some(turn => turn.speaker === speaker)) &&
    turns.every(turn => typeof turn.text === 'string' && turn.text.trim()) &&
    turns.some(turn => gardenText.test(turn.text)) && JSON.stringify(turns) !== JSON.stringify(before.podcast?.turns),
    '未生成新的双人养护讲稿');
  if (before.podcast) {
    check(stored.podcastHistory?.length === (before.podcastHistory?.length || 0) + 1 &&
      JSON.stringify(stored.podcastHistory.at(-1).turns) === JSON.stringify(before.podcast.turns), '旧讲稿没有进入历史');
  }
  return success('本机模型生成 ' + turns.length + ' 轮双人养护讲稿，回读结果与项目历史吻合');
}, twoModelCallsTimeout);

testCase('pianke_podcast', '通过 MCP 取消等待保存路径的 Windows 播客任务', async test => {
  const { ctx, run, project, channel, signal } = test;
  const id = ctx.projectId;
  const before = await project(id, { podcast: true, podcastAudio: true });
  check(before.podcast?.turns?.length, '取消用例需要已保存的隔离讲稿');
  const directory = path.join(ctx.profile, 'exports');
  const output = path.join(directory, 'canceled-podcast.wav');
  await fs.mkdir(directory, { recursive: true });

  // Pause only the native save picker, then choose a temp path after the MCP
  // cancellation. The real controller must abort before local TTS can start.
  const key = 'pianke-real-mcp.podcast-dialog';
  await ctx.app.evaluate(({ dialog }, { key, output }) => {
    const original = dialog.showSaveDialog;
    const symbol = Symbol.for(key);
    let markOpened;
    let pick;
    const opened = new Promise(resolve => { markOpened = resolve; });
    dialog.showSaveDialog = (_window, options) => {
      if (options?.title !== '合成双人讲解音频') return original.call(dialog, _window, options);
      return new Promise(resolve => {
        pick = resolve;
        markOpened(true);
      });
    };
    globalThis[symbol] = {
      opened,
      finish(selectFile) {
        dialog.showSaveDialog = original;
        delete globalThis[symbol];
        markOpened(false);
        pick?.(selectFile ? { canceled: false, filePath: output } : { canceled: true });
      }
    };
  }, { key, output });
  const finishPicker = selectFile => ctx.app.evaluate((_electron, { key, selectFile }) => {
    globalThis[Symbol.for(key)]?.finish(selectFile);
  }, { key, selectFile });
  const releaseOnTimeout = () => { finishPicker(false).catch(() => {}); };
  signal.addEventListener('abort', releaseOnTimeout, { once: true });
  let caseFailed = false;
  try {
    signal.throwIfAborted();
    const synthesize = test.desk('exportPodcast', id, 'windows').then(
      () => ({ error: null }), error => ({ error })
    );
    const opening = await Promise.race([
      ctx.app.evaluate((_electron, key) => globalThis[Symbol.for(key)]?.opened, key)
        .then(opened => ({ opened })),
      synthesize.then(({ error }) => ({ opened: false, error }))
    ]);
    check(opening.opened === true, '合成任务没有进入临时保存对话框' +
      (opening.error ? '。实际错误类别为' + businessErrorKind(opening.error.message) : ''));
    const save = { action: 'save', id, turns: before.podcast.turns };
    await expectRejection(() => run('pianke_podcast', save), /项目正在处理/,
      '取消前未验证同一项目已有活跃合成任务');
    const canceled = await run('pianke_podcast', { action: 'cancel', id });
    check(canceled === true, 'MCP 取消调用未被接受');
    signal.throwIfAborted();
    await finishPicker(true);
    const { error } = await synthesize;
    check(/语音合成已取消/.test(error?.message || ''), '合成任务没有以应用的取消错误结束' +
      (error ? '。实际错误类别为' + businessErrorKind(error.message) : ''));
    const after = await project(id, { podcast: true, podcastAudio: true });
    const files = await fs.readdir(directory);
    const ledger = await channel('exportList');
    check(JSON.stringify(after.podcast) === JSON.stringify(before.podcast) && after.podcastAudio === before.podcastAudio &&
      !files.includes(path.basename(output)) && !files.some(name => name.startsWith('.podcast-')) &&
      !ledger.some(entry => entry.projectId === id && entry.kind === 'podcast'),
    '取消后讲稿或音频状态发生变化，或遗留了导出文件');
    const saved = await run('pianke_podcast', save);
    check(saved?.id === id, '取消后未能重新编辑该项目的讲稿');
    return success('Windows 播客任务在等待保存路径时经 MCP 取消，应用报告取消，项目解锁且无音频产出');
  } catch (error) {
    caseFailed = true;
    throw error;
  } finally {
    signal.removeEventListener('abort', releaseOnTimeout);
    try {
      await finishPicker(false);
    } catch (error) {
      if (!caseFailed) throw new CheckError('未能恢复播客保存对话框');
    }
  }
});


testCase('pianke_agent', '本机模型先查字幕再答复', async test => {
  const settings = await requireModel(test);
  const { ctx, desk: desktop, run, project } = test;
  const question = '请先用 search_subtitles 搜索“' + keyword + '”，再说给盆栽浇水之前要检查什么。';
  // The desktop Agent handler requires a nonempty key even for compat.
  // This fixture credential is only ever sent to the allowed loopback model.
  let caseFailed = false;
  try {
    const state = await desktop('saveModelSettings', { ...settings, key: 'pianke-loopback-agent-fixture' });
    check(state?.isLocal && state.baseUrl === modelBase && state.hasSavedKey, '未保存本机 Agent 所需的测试凭证');
    const result = await run('pianke_agent', { id: ctx.projectId, input: { question } });
    const answer = result.answers?.at(-1);
    const stored = await project(ctx.projectId, { answers: true });
    check(answer?.agent === true && answer.question === question && substantive(answer.text, /土壤|表土|盆土/, 6) &&
      !answer.text.startsWith('未能生成完整回答') && answer.steps?.some(step =>
        step.action === 'search_subtitles' && typeof step.observation === 'string' && step.observation.includes(keyword)) &&
      stored.answers?.at(-1)?.text === answer.text, '未观察到 Agent 实际查到隔离字幕并保存完整回答');
    return success('检查到真实字幕查找步骤及唯一命中标记，持久答复包含浇水前检查表土');
  } catch (error) {
    caseFailed = true;
    throw error;
  } finally {
    if (!test.signal.aborted) {
      try {
        const restored = await desktop('saveModelSettings', { ...settings, clearKey: true });
        check(restored?.hasSavedKey === false, '未能清除本机 Agent 测试凭证');
      } catch (error) {
        if (!caseFailed) throw new CheckError('未能清除本机 Agent 测试凭证');
      }
    }
  }
}, fourModelCallsTimeout);

testCase('pianke_usage', '校验本机模型调用产生的用量', async test => {
  const { ctx, run } = test;
  let counts = await run('pianke_usage', { summary: true });
  check(counts?.all?.calls >= 0 && counts.thisMonth?.calls >= 0 && !Object.hasOwn(counts, 'recent'),
    '用量摘要字段不符');
  if (counts.all.calls === ctx.usageBaseline.all.calls) {
    await requireModel(test);
    const result = await run('pianke_polish', { input: { text: '给盆栽浇水之前先检查土壤是否已经干燥。' } });
    check(substantive(result?.markdown, gardenText), '本机模型依赖调用未生成可计量内容');
    counts = await run('pianke_usage', { summary: true });
  }
  const recent = await run('pianke_usage', { days: 2 });
  check(counts.all.calls > ctx.usageBaseline.all.calls && counts.all.input + counts.all.output > 0 &&
    counts.thisMonth.calls <= counts.all.calls && recent.recent?.some(entry =>
      entry.provider === 'compat' && entry.input + entry.output > 0),
  '未观察到本机兼容模型的真实计量增量');
  return success('调用数从 0 增至 ' + counts.all.calls + '，近期记录含兼容模型的正数用量');
}, modelTimeout);

function emit(data) {
  process.stdout.write(JSON.stringify(data) + '\n');
}

function selectTools(args) {
  if (!args.length) return new Set(cases.keys());
  const names = (args[0] === '--only' ? args.slice(1) : args).flatMap(arg => arg.split(',')).filter(Boolean);
  check(names.length > 0 && names.every(name => cases.has(name)), '只接受清单中的工具名，使用 --list 查看');
  return new Set(names);
}

async function cleanup(ctx, tempRoot) {
  const actions = [
    () => ctx.mcp?.close(),
    () => closeDesktop(ctx.app),
    () => Promise.all([...ctx.guards, ctx.services?.server].map(closeServer))
  ];
  let closed = true;
  for (const action of actions) {
    try { await action(); } catch { closed = false; }
  }
  check(closed, '临时实例或服务未能确认关闭');
  const actual = await fs.realpath(ctx.temp);
  check(samePath(actual, ctx.temp) && samePath(path.dirname(actual), tempRoot) &&
    path.basename(actual).startsWith(tempPrefix), '临时目录未通过清理路径检查');
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}

async function runToolCases(tool, steps, ctx) {
  const results = [];
  for (const step of steps) {
    emit({ phase: '开始用例', target: tool, check: step.name });
    const started = performance.now();
    const result = await within(step.timeout, signal => step.run(scope(ctx, signal))).catch(explain);
    results.push({ check: step.name, ...result, ms: Math.round(performance.now() - started) });
  }
  const mainResult = results.find(result => result.passed === false) ||
    results.find(result => result.status === '成功') ||
    results.find(result => result.status === '拒绝') || results[0];
  return { tool, status: mainResult.status, passed: mainResult.passed, evidence: results };
}

async function main() {
  check(cases.size === 32, '脚本必须为全部 32 个工具提供业务用例');
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list') {
    for (const tool of cases.keys()) process.stdout.write(tool + '\n');
    return;
  }
  const selected = selectTools(args);
  const outcomes = [];
  let ctx;
  let ready = false;
  let cleaned = true;
  try {
    const tempRoot = await fs.realpath(os.tmpdir());
    const temp = await fs.mkdtemp(path.join(tempRoot, tempPrefix));
    ctx = {
      temp, tempRoot, profile: path.join(temp, 'profile'), desktopHome: path.join(temp, 'desktop-home'),
      mcpHome: path.join(temp, 'mcp-home'), guards: [], phase: '准备临时配置'
    };
    await within(65_000, signal => boot(ctx, signal));
    ready = true;
    emit({ phase: '隔离检查', status: '成功', port: ctx.port,
      evidence: '独立用户配置与会话目录、非默认 Web 端口、空账本和配置、stdio 握手及 32 工具清单均已核验' });
    for (const [tool, steps] of cases) {
      const record = selected.has(tool)
        ? await runToolCases(tool, steps, ctx)
        : { tool, ...untested('本次筛选未选择该工具') };
      emit(record);
      outcomes.push(record);
    }
  } catch (error) {
    const result = explain(error);
    emit({ phase: ctx?.phase || '准备临时配置', ...result });
    for (const tool of cases.keys()) {
      if (outcomes.some(result => result.tool === tool)) continue;
      const record = { tool, ...untested(selected.has(tool) ? '隔离或初始化未通过' : '本次筛选未选择该工具') };
      emit(record);
      outcomes.push(record);
    }
    ready = false;
  } finally {
    if (ctx) {
      try { await cleanup(ctx, ctx.tempRoot); }
      catch { cleaned = false; emit({ phase: '清理隔离实例', ...untested('未确认全部临时资源已清理') }); }
    }
  }
  const active = outcomes.filter(result => selected.has(result.tool));
  emit({
    summary: {
      tools: cases.size, selected: active.length,
      success: active.filter(result => result.status === '成功').length,
      rejected: active.filter(result => result.status === '拒绝').length,
      untested: active.filter(result => result.status === '未测').length,
      failed: active.filter(result => result.passed !== true).length,
      untestedSubchecks: active.flatMap(result => Array.isArray(result.evidence) ? result.evidence : [])
        .filter(result => result.status === '未测').length,
      cleaned
    }
  });
  process.exitCode = ready && cleaned && active.every(result => result.passed === true) ? 0 : 1;
}

main().catch(error => {
  emit({ phase: '准备运行', ...explain(error) });
  process.exitCode = 1;
});
