'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { cleanupStep, closeOwnedProcesses, launchOwned, releasePageMedia } = require('./real-cleanup.cjs');

function deadline(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
  })]).finally(() => clearTimeout(timer));
}

// This function runs in the packaged main process before application entry.
function installIsolation(config) {
  if (process.type !== 'browser' || process.env.PIANKE_SURFACE_TOKEN !== config.token) {
    throw new Error('Unexpected inspector process');
  }
  const Module = process.getBuiltinModule('module');
  const require = Module.createRequire(config.executablePath);
  const electron = require('electron');
  const path = require('node:path');
  const fs = require('node:fs');
  const { ChildProcess } = require('node:child_process');
  const isUnder = (base, file) => {
    const relative = path.relative(base, path.resolve(file));
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (electron.app.isReady()) throw new Error('Isolation must be installed before app readiness');
  if (path.relative(config.archivePath, electron.app.getAppPath())) throw new Error('Unexpected packaged application path');
  if (path.relative(config.profile, electron.app.commandLine.getSwitchValue('user-data-dir'))) {
    throw new Error('Profile switch did not take effect');
  }
  electron.app.setPath('userData', config.profile);
  electron.app.setPath('home', config.home);
  electron.app.setPath('temp', config.temp);
  const state = { ready: false, ipc: [], effects: [], feedRevision: 1, plan: {}, mediaChildren: new Set() };
  const record = (kind, detail) => state.effects.push({ caseId: state.caseId ?? null, kind, detail });
  const localPath = value => {
    if (typeof value !== 'string' || !path.isAbsolute(value) || !isUnder(config.root, value) ||
        !isUnder(config.root, fs.realpathSync(fs.existsSync(value) ? value : path.dirname(value)))) {
      throw new Error('Surface guard rejected a non-fixture path');
    }
    return value;
  };
  const blocked = kind => () => {
    record('blocked', kind);
    throw new Error('Surface isolation blocked ' + kind);
  };
  for (const name of ['showOpenDialog', 'showOpenDialogSync', 'showSaveDialog', 'showSaveDialogSync',
    'showMessageBox', 'showMessageBoxSync', 'showErrorBox']) {
    electron.dialog[name] = () => {
      record('dialog', name);
      if (name === 'showOpenDialog' || name === 'showOpenDialogSync') {
        const files = (state.plan.open || []).map(localPath);
        return name.endsWith('Sync') ? (files.length ? files : undefined) : { canceled: !files.length, filePaths: files };
      }
      if (name === 'showSaveDialog' || name === 'showSaveDialogSync') {
        const filePath = state.plan.save ? localPath(state.plan.save) : undefined;
        return name.endsWith('Sync') ? filePath : { canceled: !filePath, filePath };
      }
      if (name === 'showErrorBox') return;
      const response = state.plan.confirm ?? 0;
      return name.endsWith('Sync') ? response : { response, checkboxChecked: false };
    };
  }
  electron.shell.openExternal = async href => { record('openExternal', new URL(href).protocol); };
  electron.shell.openPath = async file => { record('openPath', path.basename(localPath(file))); return ''; };
  electron.shell.showItemInFolder = blocked('file manager');
  electron.desktopCapturer.getSources = async () => {
    record('displaySources', 'one synthetic screen and one synthetic window');
    return [{ id: 'screen:991:0', name: 'Surface fixture screen' }, { id: 'window:992:0', name: 'Surface fixture window' }];
  };
  electron.globalShortcut.register = () => false;
  electron.globalShortcut.registerAll = () => {};
  const handle = electron.ipcMain.handle.bind(electron.ipcMain);
  electron.ipcMain.handle = (channel, handler) => handle(channel, async (event, ...args) => {
    if (!channel.startsWith('desk:')) return handler(event, ...args);
    const trace = { channel, caseId: state.caseId, sender: event.sender.id, completion: 'pending' };
    state.ipc.push(trace);
    try {
      const envelope = await handler(event, ...args);
      trace.completion = envelope?.error ? 'product-rejection' : 'product-return';
      return envelope;
    } catch (error) {
      trace.completion = 'transport-rejection';
      throw error;
    }
  });
  // The fixture never accesses the OS credential store.
  electron.safeStorage.isEncryptionAvailable = () => true;
  electron.safeStorage.encryptString = value => Buffer.from('surface:' + value, 'utf8');
  electron.safeStorage.decryptString = value => {
    const decoded = value.toString('utf8');
    if (!decoded.startsWith('surface:')) throw new Error('Unexpected surface credential');
    return decoded.slice(8);
  };
  const configuredSessions = new WeakSet();
  const guardSession = session => {
    if (configuredSessions.has(session)) return;
    configuredSessions.add(session);
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      const allowed = /^(?:file:|pianke-media:|data:|blob:|devtools:)/.test(details.url);
      if (!allowed) record('blocked', 'renderer request');
      callback({ cancel: !allowed });
    });
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    for (const method of ['setPermissionRequestHandler', 'setPermissionCheckHandler', 'setDisplayMediaRequestHandler']) {
      session[method] = () => {};
    }
  };
  electron.app.on('session-created', guardSession);
  electron.app.once('ready', () => guardSession(electron.session.defaultSession));
  for (const kind of ['http', 'https', 'http2']) {
    const module = require('node:' + kind);
    for (const method of ['get', 'request', 'connect']) if (method in module) module[method] = blocked(kind + '.' + method);
  }
  const socket = require('node:net').Socket;
  socket.prototype.connect = blocked('Node network socket');
  const tls = require('node:tls');
  tls.connect = blocked('Node TLS socket');
  require('node:dgram').createSocket = blocked('UDP socket');
  electron.net.fetch = blocked('Electron net.fetch');
  electron.net.request = blocked('Electron net.request');
  globalThis.WebSocket = class { constructor() { blocked('Node WebSocket')(); } };

  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input?.url || input);
    const body = options.body;
    const match = (host, route) => url.hostname === host && url.pathname === route;
    if (match('127.0.0.1', '/v1/models') && url.port === '1') {
      record('fetch', 'models');
      return Response.json({ data: [{ id: 'surface-model' }] });
    }
    if (match('api.bilibili.com', '/x/web-interface/view') && url.searchParams.get('bvid') === 'BV1surface12') {
      record('fetch', 'bilibili view');
      return Response.json({
        code: 0,
        data: {
          title: 'Surface Bili Multi-P',
          pages: [
            { page: 1, part: 'Part 1', duration: 60 },
            { page: 2, part: 'Part 2', duration: 90 }
          ]
        }
      });
    }
    if (match('passport.baidu.com', '/v2/api/getqrcode')) {
      record('fetch', 'baidu qr');
      return Response.json({ errno: 0, sign: 'surface-baidu-qr', imgurl: 'https://passport.baidu.com/static/surface-qr.png' });
    }
    if (match('passport.baidu.com', '/static/surface-qr.png')) {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kGp8AAAAASUVORK5CYII=', 'base64');
      return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (match('uop.quark.cn', '/cas/ajax/getTokenForQrcodeLogin')) {
      record('fetch', 'quark qr');
      return Response.json({ status: 2000000, data: { members: { token: 'surface-quark-qr' } } });
    }
    if (match('feeds.surface.invalid', '/fixture.xml')) {
      record('fetch', 'atom revision ' + state.feedRevision);
      const entries = Array.from({ length: state.feedRevision }, (_, i) =>
        '<entry><id>fixture-' + i + '</id><title>Surface episode ' + i + '</title>' +
        '<link href="https://example.invalid/episode-' + i + '"/></entry>').join('');
      return new Response('<feed xmlns="http://www.w3.org/2005/Atom"><title>Surface fixture feed</title>' + entries + '</feed>');
    }
    if (match('hooks.surface.invalid', '/fixture') && options.method === 'POST') {
      const payload = JSON.parse(body);
      if (!payload.markdown || !payload.projectId) throw new Error('Webhook did not receive composed content');
      record('fetch', 'webhook composed markdown');
      return new Response('fixture received');
    }
    if (match('127.0.0.1', '/v1/chat/completions') && url.port === '1' && state.plan.modelReply !== undefined) {
      const payload = JSON.parse(body);
      if (payload.model !== 'surface-model' || !payload.messages?.length) throw new Error('Unexpected fixture model request');
      record('fetch', 'chat completion');
      if (payload.stream) {
        const chunk = { choices: [{ delta: { content: state.plan.modelReply }, finish_reason: null }] };
        const end = { choices: [{ delta: {}, finish_reason: 'stop' }] };
        return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' }
        });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: state.plan.modelReply } }] });
    }
    return blocked('unmatched fetch ' + url.hostname + url.pathname)();
  };

  // No PATH-based launch. Only explicitly resolved local FFmpeg binaries may run.
  const originalSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (!config.mediaTools.some(file => path.relative(file, options.file) === '')) {
      return blocked('child process ' + path.basename(options.file))();
    }
    const args = options.args.slice(1);
    if (args.some(arg => /^(?:[a-z][a-z\d+.-]*:\/\/|\\\\)/i.test(arg) ||
      (path.isAbsolute(arg) && !isUnder(config.root, arg)))) {
      return blocked('non-fixture media argument')();
    }
    for (let index = args.length - 1; index >= 0; index--) {
      if (args[index] === '-i') args.splice(index, 0, '-protocol_whitelist', 'file,pipe');
    }
    const probeInput = process.env.PIANKE_FFPROBE &&
      path.relative(options.file, process.env.PIANKE_FFPROBE) === '' && args.at(-1) !== '-version';
    if (probeInput && !args.includes('-i')) args.unshift('-protocol_whitelist', 'file,pipe');
    record('localChild', path.basename(options.file));
    const result = originalSpawn.call(this, { ...options, args: [options.args[0], ...args], windowsHide: true });
    if (this.pid) {
      state.mediaChildren.add(this);
      this.once('exit', () => state.mediaChildren.delete(this));
    }
    return result;
  };
  for (const method of ['execSync', 'execFileSync', 'spawnSync', 'fork']) {
    require('node:child_process')[method] = blocked('child_process.' + method);
  }
  state.ready = true;
  globalThis.__piankeSurface = state;
  return true;
}

async function findMediaTool(name) {
  const configured = process.env['PIANKE_' + name.toUpperCase()];
  const candidates = configured && path.isAbsolute(configured)
    ? [configured]
    : (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)
      .map(dir => path.join(dir, name + (process.platform === 'win32' ? '.exe' : '')));
  for (const candidate of candidates) {
    if (path.basename(candidate).toLowerCase().replace(/\.exe$/, '') !== name || /^\\\\/.test(candidate)) continue;
    const found = await fs.stat(candidate).catch(() => null);
    if (found?.isFile()) return fs.realpath(candidate);
  }
  return '';
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function childEnv(config, ffmpeg, ffprobe) {
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'LANG', 'LC_ALL']);
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toUpperCase()))),
    PATH: '',
    USERPROFILE: config.home, HOME: config.home, APPDATA: config.home, LOCALAPPDATA: config.home,
    TMP: config.temp, TEMP: config.temp, TMPDIR: config.temp,
    NO_PROXY: '', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    PIANKE_NO_WEB: '1', PIANKE_FFMPEG: ffmpeg, PIANKE_FFPROBE: ffprobe,
    OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', PIANKE_SURFACE_TOKEN: config.token
  };
}

async function verifyPackagedEntry(executablePath) {
  const archivePath = path.join(path.dirname(executablePath), 'resources', 'app.asar');
  const { extractFile, statFile } = await import('@electron/asar');
  const checkFile = name => {
    const entry = statFile(archivePath, name, false);
    assert.ok(entry.size > 0 && !entry.unpacked, 'Expected a regular file in app.asar: ' + name);
  };
  checkFile('package.json');
  const manifest = JSON.parse(extractFile(archivePath, 'package.json', false).toString('utf8'));
  assert.equal(manifest.name, 'pianke-desktop', 'Unexpected packaged application name');
  assert.equal(manifest.main, 'main.cjs', 'Unexpected packaged application entry');
  checkFile(manifest.main);
  return { archivePath, entryPath: path.join(archivePath, manifest.main) };
}

function isPackagedEntry(url, entryPath) {
  try {
    const file = url.startsWith('file:') ? fileURLToPath(url) : url;
    return path.isAbsolute(file) && path.relative(entryPath, file) === '';
  } catch { return false; }
}

async function guardPausedMain(port, config, stopped) {
  const signal = AbortSignal.any([stopped, AbortSignal.timeout(16000)]);
  let endpoint;
  const host = '127.0.0.1:' + port;
  while (!signal.aborted) {
    try {
      const response = await fetch('http://' + host + '/json/list', { signal: AbortSignal.timeout(500) });
      const [target] = await response.json();
      endpoint = target?.webSocketDebuggerUrl;
      if (endpoint && new URL(endpoint).host === host) break;
    } catch { /* The inspector is still starting. */ }
    await delay(80, undefined, { signal });
  }
  signal.throwIfAborted();
  const ws = new WebSocket(endpoint);
  // Keep the debugger attached on failure until the launcher has reaped the process.
  stopped.addEventListener('abort', () => ws.close(), { once: true });
  const pending = new Map();
  const scripts = new Map();
  const pauses = [];
  let pauseWaiter;
  let matchedProcess = false;
  let seq = 0;
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Debugger.scriptParsed') {
      scripts.set(message.params.scriptId, message.params);
      return;
    }
    if (message.method === 'Debugger.paused') {
      if (pauseWaiter) {
        const resolve = pauseWaiter;
        pauseWaiter = null;
        resolve(message.params);
      } else pauses.push(message.params);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  let failed = false;
  const continueStartup = method => {
    signal.throwIfAborted();
    assert.ok(!failed, 'Inspector isolation failed');
    return send(method);
  };
  try {
    await deadline(new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Cannot connect to packaged main inspector')), { once: true });
    }), 4000, 'Inspector connect');
    const run = async () => {
      const preflight = await send('Runtime.evaluate', {
        // Electron has not set process.type at the initial inspector stop.
        expression: `typeof process === 'object' &&
          process.env.PIANKE_SURFACE_TOKEN === ${JSON.stringify(config.token)}`,
        returnByValue: true
      });
      if (preflight.result?.value !== true) throw new Error('Unexpected inspector process');
      matchedProcess = true;
      await send('Debugger.enable');
      const entryUrls = [pathToFileURL(config.entryPath).href, config.entryPath, config.entryPath.replaceAll('\\', '/')];
      const escapedUrls = [...new Set(entryUrls)].map(url => url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const entryBreakpoint = await send('Debugger.setBreakpointByUrl', {
        urlRegex: '^(?:' + escapedUrls.join('|') + ')$', lineNumber: 0
      });
      // Pause before any script executes, even when its URL differs from the expected entry.
      const instrumentation = await send('Debugger.setInstrumentationBreakpoint', {
        instrumentation: 'beforeScriptExecution'
      });
      assert.ok(entryBreakpoint.breakpointId && instrumentation.breakpointId, 'Could not arm startup breakpoints');
      await continueStartup('Runtime.runIfWaitingForDebugger');
      for (;;) {
        const pause = pauses.shift() || await new Promise(resolve => { pauseWaiter = resolve; });
        const script = scripts.get(pause.callFrames?.[0]?.location.scriptId);
        const url = script?.url || '';
        const beforeScript = script && pause.reason === 'instrumentation' && pause.data?.scriptId === script.scriptId;
        const atStart = pause.reason === 'Break on start' || beforeScript ||
          pause.hitBreakpoints?.includes(entryBreakpoint.breakpointId);
        if (atStart && script && !script.hasSourceURL && isPackagedEntry(url, config.entryPath)) break;
        // Only runtime-provided scripts may run while Electron is loading the entry.
        const bootstrap = /^(?:node:)?(?:internal\/)?electron\/js2c\/browser_init$/.test(url);
        const builtin = /^node:[a-z][a-z0-9_/-]*$/.test(url);
        // Node's getInternalGlobal reads the global object in a fresh VM context.
        const internalGlobal = beforeScript && !script.hasSourceURL && url === 'evalmachine.<anonymous>' && [
          ['node:vm', 'runInContext'], ['node:vm', 'runInNewContext'], ['node:vm', 'runInNewContext'],
          ['node:internal/util', 'getInternalGlobal']
        ].every(([callerUrl, name], index) => {
          const frame = pause.callFrames[index + 1];
          const caller = scripts.get(frame?.location.scriptId);
          return caller?.url === callerUrl && !caller.hasSourceURL && frame.functionName === name;
        }) && (await send('Debugger.getScriptSource', { scriptId: script.scriptId })).scriptSource === 'this';
        const bootPause = (bootstrap && pause.reason === 'Break on start') ||
          (beforeScript && (bootstrap || builtin || internalGlobal));
        if (!script || script.hasSourceURL || !bootPause) {
          const callers = (pause.callFrames || []).slice(1, 6).map(frame =>
            (frame.functionName || '<anonymous>') + ' at ' + (scripts.get(frame.location.scriptId)?.url || '<unknown script>'));
          const stack = callers.length ? '\n  ' + callers.join('\n  ') : '';
          throw new Error('Unexpected startup pause (' + pause.reason + ') at ' + (url || '<unknown script>') + stack);
        }
        await continueStartup('Debugger.resume');
      }
      const response = await send('Runtime.evaluate', {
        expression: '(' + installIsolation.toString() + ')(' + JSON.stringify(config) + ')',
        returnByValue: true
      });
      if (response.exceptionDetails || response.result?.value !== true) {
        throw new Error('Could not install isolation before entry: ' + (response.result?.description || 'unexpected inspector reply'));
      }
      await send('Debugger.removeBreakpoint', { breakpointId: instrumentation.breakpointId });
      await send('Debugger.removeBreakpoint', { breakpointId: entryBreakpoint.breakpointId });
      await continueStartup('Debugger.resume');
    };
    await deadline(run(), 5000, 'Inspector isolation');
    ws.close();
  } catch (error) {
    failed = true;
    if (matchedProcess && ws.readyState === WebSocket.OPEN) {
      await deadline(send('Runtime.evaluate', {
        expression: 'process.reallyExit(91)'
      }), 500, 'Stop unguarded packaged main').catch(() => {});
    }
    throw error;
  }
}

async function launch(electron, executablePath, directory, children, cleanup) {
  const root = await fs.realpath(directory);
  const config = {
    root, profile: path.join(root, 'profile'), home: path.join(root, 'home'),
    temp: path.join(root, 'temp'), executablePath, token: randomUUID(), mediaTools: [],
    ...await verifyPackagedEntry(executablePath)
  };
  await Promise.all([config.profile, config.home, config.temp].map(dir => fs.mkdir(dir)));
  const [ffmpeg, ffprobe] = await Promise.all([findMediaTool('ffmpeg'), findMediaTool('ffprobe')]);
  config.mediaTools = [ffmpeg, ffprobe].filter(Boolean);
  const port = await freePort();
  const stop = new AbortController();
  const launchAbort = new AbortController();
  // This Playwright launcher creates several independent stderr promises.
  // On an early executable exit it can reject abandoned promises in addition
  // to rejecting launch(). Keep the latter available to the report writer.
  const onLaunchRejection = error => {
    if (error?.message === 'Process failed to launch!' && /playwright-core[\\/]/.test(error.stack || '')) return;
    throw error;
  };
  process.on('unhandledRejection', onLaunchRejection);
  const instancePromise = launchOwned(children, marker => electron.launch({
    executablePath, cwd: root, env: childEnv(config, ffmpeg, ffprobe), timeout: 18000,
    args: [
      marker, '--inspect-brk=127.0.0.1:' + port, '--user-data-dir=' + config.profile,
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-domain-reliability', '--disable-breakpad', '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', '--proxy-server=http://127.0.0.1:1',
      '--disable-renderer-backgrounding', '--disable-background-timer-throttling'
    ]
  }), launchAbort.signal);
  let instance;
  let detachInspector = true;
  try {
    const guard = guardPausedMain(port, config, stop.signal);
    [, instance] = await Promise.all([guard, instancePromise]);
    const state = await deadline(instance.evaluate(({ app }) => ({
      ready: globalThis.__piankeSurface?.ready, profile: app.getPath('userData')
    })), 4000, 'Verify isolation');
    assert.equal(state.ready, true);
    assert.equal(path.relative(config.profile, state.profile), '', 'Packaged app must use the temporary profile');
    return { instance, ...config, ffmpeg, ffprobe };
  } catch (error) {
    launchAbort.abort();
    const settled = await cleanupStep('electron-launch', () => instancePromise.catch(() => {}), 19000);
    if (settled.status !== 'ok') cleanup.push({ ...settled, exited: false });
    const results = await closeOwnedProcesses('electron-launch', children, instance && (() => instance.close()));
    for (const result of results) {
      // The startup guard uses this exit code when isolation could not be installed.
      cleanup.push(result.exitCode === 91 ? { ...result, status: 'forced', reason: 'startup-guard-exit' } : result);
    }
    children.clear();
    detachInspector = settled.status === 'ok' && results.every(result => result.exited);
    throw error;
  } finally {
    if (detachInspector) stop.abort();
    await new Promise(resolve => setImmediate(resolve));
    process.removeListener('unhandledRejection', onLaunchRejection);
  }
}

async function close(instance, children) {
  const results = [];
  if (instance) {
    let pages = [];
    const windows = await cleanupStep('electron-windows', () => { pages = instance.windows(); });
    if (windows.status !== 'ok') results.push(windows);
    results.push(...await Promise.all(pages.map((page, index) => releasePageMedia('electron-media-' + (index + 1), page))));

    let tools;
    const drain = await cleanupStep('fixture-media-tools', async () => {
      tools = await instance.evaluate(async () => {
        const children = globalThis.__piankeSurface.mediaChildren;
        const wait = async (ms) => {
          const until = Date.now() + ms;
          while (children.size && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
        };
        await wait(2000);
        let forced = 0;
        for (const child of children) {
          try { if (child.kill('SIGKILL')) forced++; } catch { /* Report any process still present. */ }
        }
        await wait(2000);
        return { forced, remaining: children.size };
      });
    }, 5500);
    if (drain.status !== 'ok') results.push({ ...drain, exited: false });
    else if (tools.remaining) results.push({ ...drain, status: 'failed', reason: 'exit-unconfirmed', exited: false, ...tools });
    else if (tools.forced) results.push({ ...drain, status: 'forced', reason: 'fixture-media-tools-active', exited: true, ...tools });
    else results.push({ ...drain, exited: true });
  }
  results.push(...await closeOwnedProcesses('electron', children, instance && (() => instance.close())));
  return results;
}

module.exports = { launch, close, deadline };
