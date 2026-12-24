'use strict';

const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');

const loopback = '127.0.0.1';
const uiTimeout = 15000;
const points = [
  { target: 0, clock: '00:00', start: '00:00:00,000', end: '00:00:02,000', caption: 'Playback sample zero' },
  { target: 30, clock: '00:30', start: '00:00:29,750', end: '00:00:32,000', caption: 'Playback sample thirty' },
  { target: 120, clock: '02:00', start: '00:01:59,750', end: '00:02:02,000', caption: 'Playback sample one twenty' }
];

class TestFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new TestFailure(message);
}

async function deadline(action, ms) {
  let timer;
  try {
    return await Promise.race([
      action,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TestFailure('operation timed out')), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function localFile(input, variable) {
  const isLocal = filename => path.isAbsolute(filename) && !/^[/\\]{2}/.test(filename);
  check(input && isLocal(input), 'Set ' + variable + ' to a local absolute file path');
  const filename = await fs.realpath(input);
  check(isLocal(filename) && (await fs.stat(filename)).isFile(), variable + ' must resolve to a local file');
  return filename;
}

function isolatedEnvironment(home, temporary) {
  const env = {};
  for (const name of ['SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {
    ...env,
    PATH: '',
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: loopback,
    PIANKE_NO_WEB: '1'
  };
}

async function startLoopback(instance, fileUrl, address) {
  return deadline(instance.evaluate(async ({ app, BrowserWindow, net, session }, { fileUrl, address }) => {
    const builtin = process.getBuiltinModule;
    const fs = builtin('node:fs');
    const path = builtin('node:path');
    const http = builtin('node:http');
    const vm = builtin('node:vm');
    const root = app.getAppPath();
    const entry = path.join(root, 'web.cjs');
    const load = builtin('node:module').createRequire(entry);
    const desktop = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().split('#')[0] === fileUrl);
    if (!desktop) throw new Error('Desktop window missing');
    const packagedProtocol = session.defaultSession.protocol;
    if (!(await packagedProtocol.isProtocolHandled('pianke-media'))) throw new Error('Media protocol missing');
    session.defaultSession.webRequest.onBeforeRequest(({ url }, callback) => {
      callback({ cancel: !url.startsWith('file:') && !url.startsWith('pianke-media:') });
    });

    const state = { socket: null, web: null, window: null, mediaId: null, rangeResponses: 0 };
    globalThis.__piankeRealMediaWeb = state;

    // Give this copy of the packaged web module its own HTTP binding. The
    // production module tries wildcard binds, including on fallback.
    const loopbackHttp = {
      createServer(dispatch) {
        const socket = http.createServer((request, response) => {
          const bound = socket.address();
          if (!bound || bound.address !== address || request.socket.remoteAddress !== address ||
              request.headers.host !== address + ':' + bound.port) {
            response.writeHead(403).end();
            return;
          }
          dispatch(request, response);
        });
        const listen = socket.listen.bind(socket);
        socket.listen = () => listen({ host: address, port: 0, exclusive: true });
        state.socket = socket;
        return socket;
      }
    };
    const module = { exports: {} };
    const requireLocal = name => {
      if (name === 'node:http') return loopbackHttp;
      if (name === 'node:os') return { networkInterfaces: () => ({}) };
      return load(name);
    };
    const compile = vm.compileFunction(fs.readFileSync(entry, 'utf8'), ['require', 'module'], { filename: entry });
    compile(requireLocal, module);
    const { createWebServer, DEFAULT_PORT } = module.exports;
    const policy = load('./web-policy.cjs');
    const readMethods = ['list', 'watchList', 'vaultStatus', 'feedList', 'imageStatus',
      'promptRules', 'promptPresets', 'jobList'];
    const handlers = new Map(readMethods.map(name => [name, async () => {
      const reply = await desktop.webContents.executeJavaScript('window.desk[' + JSON.stringify(name) + ']()');
      if (name === 'list') reply.projects = reply.projects.filter(project => project.id === state.mediaId);
      return reply;
    }]));

    state.web = createWebServer({
      root,
      port: 0,
      handlers,
      isAllowed: (name, args) => handlers.has(name) && args.length === 0 && policy.isAllowed(name, args),
      denyReason: () => 'This isolated playback server permits read-only project access.',
      async serveMedia(request) {
        if (!state.mediaId || request.url !== 'pianke-media://library/' + state.mediaId) {
          return new Response(null, { status: 404 });
        }
        const range = request.headers.get('range');
        const response = await net.fetch(request.url, {
          method: request.method,
          headers: range ? { Range: range } : {},
          redirect: 'error'
        });
        if (request.method === 'GET' && range && response.status === 206) state.rangeResponses += 1;
        return response;
      }
    });
    await state.web.start();
    const actual = state.socket.address();
    if (!actual || actual.address !== address || actual.family !== 'IPv4' ||
        actual.port !== state.web.port || actual.port <= 0 || actual.port === DEFAULT_PORT) {
      state.web.close();
      throw new Error('Expected an ephemeral IPv4 loopback listener');
    }
    return actual.port;
  }, { fileUrl, address }), uiTimeout);
}

function anonymousStatus(port) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: loopback, port, path: '/', agent: false, signal: AbortSignal.timeout(5000)
    }, response => {
      response.on('error', reject);
      response.on('end', () => resolve(response.statusCode));
      response.resume();
    });
    request.on('error', reject);
  });
}

async function importMedia(desktop, instance, copy, subtitle) {
  await deadline(instance.evaluate(({ dialog }, files) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: files };
    };
  }, [copy, subtitle]), uiTimeout);
  return deadline(desktop.evaluate(async () => {
    const project = await window.desk.importFiles();
    const listed = (await window.desk.list()).projects.find(item => item.id === project?.id);
    if (!listed || !/^[a-f0-9-]{36}$/.test(listed.id) ||
        !listed.media?.startsWith('pianke-media://library/' + listed.id + '?')) return null;
    return { id: listed.id, captions: listed.segments.map(cue => cue.text) };
  }), uiTimeout);
}

async function openWebPage(instance, port, projectId) {
  const [page] = await Promise.all([
    instance.waitForEvent('window', { timeout: uiTimeout }),
    deadline(instance.evaluate(async ({ BrowserWindow, session }, { port, projectId }) => {
      const state = globalThis.__piankeRealMediaWeb;
      state.mediaId = projectId;
      const bound = state.socket.address();
      if (bound?.address !== '127.0.0.1' || bound.port !== port) throw new Error('Loopback bind changed');
      const origin = 'http://127.0.0.1:' + port;
      const scopedSession = session.fromPartition('real-media-web');
      scopedSession.webRequest.onBeforeRequest(({ url }, callback) => {
        callback({ cancel: !url.startsWith(origin + '/') });
      });
      const window = new BrowserWindow({
        width: 1280, height: 900,
        webPreferences: { session: scopedSession, sandbox: true, contextIsolation: true,
          nodeIntegration: false, backgroundThrottling: false, disableDialogs: true }
      });
      state.window = window;
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith(origin + '/')) event.preventDefault();
      });
      await window.loadURL(origin + '/?t=' + encodeURIComponent(state.web.token) + '#/content');
    }, { port, projectId }), uiTimeout)
  ]);
  page.setDefaultTimeout(uiTimeout);
  return page;
}

async function frameDuringPlayback(page, target) {
  return deadline(page.evaluate(target => new Promise(resolve => {
    const media = document.querySelector('#media');
    if (!media?.requestVideoFrameCallback) return resolve(false);
    const progress = Math.min(0.2, (media.duration - target) / 3);
    const stop = setTimeout(() => {
      media.cancelVideoFrameCallback(callback);
      resolve(false);
    }, 9000);
    let callback;
    const next = (_now, frame) => {
      if (media.error || media.paused || media.currentTime > target + 1.5) {
        clearTimeout(stop);
        return resolve(false);
      }
      if (progress > 0 && frame.presentedFrames > 0 && frame.mediaTime >= target - 0.15 &&
          frame.mediaTime <= target + 1.5 && media.currentTime >= target + progress) {
        clearTimeout(stop);
        return resolve(true);
      }
      callback = media.requestVideoFrameCallback(next);
    };
    callback = media.requestVideoFrameCallback(next);
  }), target), uiTimeout);
}

async function verifySeek(page, point) {
  const slider = page.locator('#media-position:enabled');
  await deadline(slider.evaluate((input, target) => {
    input.value = String(target);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, point.target), uiTimeout);
  const settled = await page.waitForFunction(({ target, clock, caption }) => {
    const media = document.querySelector('#media');
    const overlay = document.querySelector('#subtitle-overlay');
    const activeCue = document.querySelector('#segments .segment.active [aria-current=true] .segment-text');
    const position = document.querySelector('#media-position');
    if (media.error) return 'media-error';
    return !media.seeking && media.paused && media.readyState >= 2 &&
      Math.abs(media.currentTime - target) <= 0.15 && Math.abs(Number(position.value) - media.currentTime) <= 0.02 &&
      document.querySelector('#media-time').firstChild.nodeValue.trim() === clock &&
      position.getAttribute('aria-valuetext') === clock && !overlay.hidden &&
      overlay.textContent.trim() === caption && activeCue?.textContent.trim() === caption && 'ready';
  }, point, { timeout: uiTimeout });
  check(await deadline(settled.jsonValue(), uiTimeout) === 'ready', 'media reported a seek error');

  const play = page.locator('#play-toggle');
  await play.click();
  check(await frameDuringPlayback(page, point.target), 'playback did not present a video frame at the target');
  await play.click();
  await page.waitForFunction(() => document.querySelector('#media').paused, null, { timeout: uiTimeout });
}

async function closeApp(instance) {
  let clean = true;
  try {
    await deadline(instance.evaluate(() => {
      const state = globalThis.__piankeRealMediaWeb;
      try {
        state?.window?.destroy();
      } finally {
        state?.web?.close();
        state?.socket?.closeAllConnections();
      }
    }), 5000);
  } catch {
    clean = false;
  }
  try {
    await deadline(instance.close(), 10000);
  } catch {
    const child = instance.process();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await deadline(exited, 5000);
    }
    clean = false;
  }
  check(clean, 'packaged app or web listener required forced cleanup');
}

async function run() {
  let phase = 'validate test inputs';
  let temporary;
  let copy;
  let app;
  const stage = label => {
    phase = label;
    console.log('> ' + label);
  };

  try {
    stage(phase);
    const exe = await localFile(process.env.PIANKE_TEST_EXE, 'PIANKE_TEST_EXE');
    check(path.extname(exe).toLowerCase() === '.exe' && !exe.split(path.sep).some(part => part.toLowerCase() === 'node_modules'),
      'PIANKE_TEST_EXE must be the standalone packaged executable');
    const archive = path.join(path.dirname(exe), 'resources', 'app.asar');
    check((await fs.stat(archive)).isFile(), 'packaged application archive missing');
    const source = await localFile(process.env.PIANKE_TEST_MEDIA, 'PIANKE_TEST_MEDIA');
    const extension = path.extname(source).toLowerCase();
    check(['.mp4', '.m4v', '.webm', '.mov', '.mkv'].includes(extension), 'test input must be a supported video');

    for (const flag of ['DEBUG', 'DEBUG_FILE', 'PWDEBUG', 'PWDEBUGIMPL', 'PW_TEST_DEBUG']) delete process.env[flag];
    const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
      os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
    ));

    stage('launch standalone app with an isolated profile');
    const tempRoot = await fs.realpath(os.tmpdir());
    temporary = await fs.mkdtemp(path.join(tempRoot, 'pianke-real-media-web-'));
    const profile = path.join(temporary, 'profile');
    const home = path.join(temporary, 'home');
    const scratch = path.join(temporary, 'tmp');
    await Promise.all([profile, home, scratch].map(directory => fs.mkdir(directory)));
    app = await electron.launch({
      executablePath: exe, cwd: temporary, env: isolatedEnvironment(home, scratch), timeout: 30000,
      args: [
        '--user-data-dir=' + profile, '--disable-background-networking', '--disable-component-update',
        '--disable-sync', '--disable-breakpad', '--no-first-run',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:1'
      ]
    });
    const location = await deadline(app.evaluate(({ app }) => ({
      packaged: app.isPackaged, profile: app.getPath('userData'), archive: app.getAppPath()
    })), uiTimeout);
    check(location.packaged && path.relative(profile, location.profile) === '' &&
      path.relative(archive, location.archive) === '', 'standalone archive or temporary profile verification failed');
    const desktop = await deadline(app.firstWindow(), uiTimeout);
    await desktop.waitForFunction(() => Boolean(window.desk?.lanStatus), null, { timeout: uiTimeout });
    const isolated = await deadline(desktop.evaluate(async () => {
      const status = await window.desk.lanStatus();
      const library = await window.desk.list();
      return status.enabled === false && status.port === 0 && status.urls.length === 0 &&
        library.configured === false && library.projects.length === 1 && library.projects[0].id === 'demo';
    }), uiTimeout);
    check(isolated, 'the built-in server or library isolation check failed');

    stage('verify the loopback listener before import');
    const port = await startLoopback(app, desktop.url().split('#')[0], loopback);
    check(await anonymousStatus(port) === 401, 'web listener did not require authentication');

    stage('import a read-only video copy and synthetic subtitles');
    copy = path.join(temporary, 'sample-media' + extension);
    const subtitle = path.join(temporary, 'sample-captions.srt');
    await pipeline(createReadStream(source), createWriteStream(copy, { flags: 'wx' }), {
      signal: AbortSignal.timeout(120000)
    });
    await fs.chmod(copy, 0o444);
    check(((await fs.stat(copy)).mode & 0o222) === 0, 'temporary test media is writable');
    await fs.writeFile(subtitle, points.map(({ start, end, caption }, index) =>
      [index + 1, start + ' --> ' + end, caption, ''].join('\n')).join('\n'), { flag: 'wx' });
    const imported = await importMedia(desktop, app, copy, subtitle);
    check(imported && imported.captions.length === points.length &&
      points.every(({ caption }, index) => imported.captions[index] === caption), 'packaged library did not import the test media and cues');

    stage('load the authenticated web player and start real playback');
    const page = await openWebPage(app, port, imported.id);
    await page.locator('#page-content').waitFor({ state: 'visible' });
    const loaded = await page.waitForFunction(({ port, projectId }) => {
      const media = document.querySelector('#media');
      if (media?.error) return 'media-error';
      if (!window.PIANKE_WEB || media?.readyState < 2 || !media?.currentSrc) return false;
      const url = new URL(media.currentSrc);
      if (url.origin !== 'http://127.0.0.1:' + port || url.pathname !== '/media/library/' + projectId) return false;
      return media.videoWidth > 0 && Number.isFinite(media.duration) && media.duration > 120 ? 'ready' : 'invalid-video';
    }, { port, projectId: imported.id }, { timeout: uiTimeout });
    check(await deadline(loaded.jsonValue(), uiTimeout) === 'ready', 'web playback requires a decodable video longer than 120 seconds');
    await deadline(page.locator('#media').evaluate(media => { media.muted = true; }), uiTimeout);
    const play = page.locator('#play-toggle');
    await play.click();
    await page.waitForFunction(() => document.querySelector('#media').currentTime >= 0.5, null, { timeout: uiTimeout });
    await play.click();

    for (const point of points) {
      stage('verify seek, decoded video and subtitles at ' + point.target + ' seconds');
      await verifySeek(page, point);
      console.log('PASS ' + point.target + ' seconds');
    }

    stage('confirm the web player used HTTP range responses');
    const usedRanges = await deadline(app.evaluate(() => globalThis.__piankeRealMediaWeb.rangeResponses > 0), uiTimeout);
    check(usedRanges, 'web player did not receive a partial media response');
  } catch (error) {
    process.exitCode = 1;
    const reason = error instanceof TestFailure ? error.message : 'step failed; sensitive details withheld';
    console.error('FAIL ' + phase + ' (' + reason + ')');
  } finally {
    stage('close the temporary web listener and remove isolated files');
    if (app) {
      try { await closeApp(app); }
      catch {
        process.exitCode = 1;
        console.error('FAIL close packaged app or web listener');
      }
    }
    if (temporary) {
      try {
        // Windows may require clearing the read-only attribute before removal.
        if (copy) await fs.chmod(copy, 0o600).catch(() => {});
        await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        process.exitCode = 1;
        console.error('FAIL remove isolated files');
      }
    }
  }
  if (!process.exitCode) console.log('PASS packaged web playback, seeking, decoding and subtitles');
}

process.on('unhandledRejection', () => {
  process.exitCode = 1;
  console.error('FAIL unexpected promise rejection');
});

run().catch(() => {
  process.exitCode = 1;
  console.error('FAIL unexpected test error');
});
