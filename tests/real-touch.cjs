'use strict';

// PowerShell: set $env:PIANKE_TEST_EXE to the packaged Pianke executable,
// Then run & D:/node.exe tests/real-touch.cjs.
// Optional PIANKE_TEST_VIEWS and PIANKE_TEST_SCENARIOS accept comma-separated names below.
// PIANKE_TEST_SHOTS enables best-effort screenshots in a separate run directory.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  cleanupStep, closeOwnedProcesses, createRunDirectory, exitIfCleanupKeepsRunnerAlive, launchOwned,
  releasePageMedia, removeRunDirectory
} = require('./real-cleanup.cjs');

const TIMEOUT = 9000;
const SHOT_TIMEOUT = 5000;
const ACTION_TIMEOUT = 30000;
const VIEWS = [
  { name: 'phone-390', width: 390, height: 844, touch: true },
  { name: 'phone-320', width: 320, height: 640, touch: true },
  { name: 'desktop-1440', width: 1440, height: 900, touch: false }
];

const SCENARIOS = [
  'navigation', 'playback', 'subtitle-jump', 'library-search',
  'menu-read-write', 'desktop-tools', 'export-menu'
];

class TestFailure extends Error {}
class ActionTimeout extends TestFailure {}

function selection(variable, available) {
  const value = process.env[variable];
  if (value === undefined) return available;
  const requested = value.split(',').map(name => name.trim());
  check(requested.every(name => available.includes(name)),
    variable + ' must select at least one valid name from ' + available.join(', '));
  return [...new Set(requested)];
}

function check(condition, message) {
  if (!condition) throw new TestFailure(message);
}

// Playwright errors and application output can contain URLs, paths or request details.
function failureText(error) {
  if (error instanceof TestFailure) return error.message;
  if (error?.name === 'TimeoutError') return 'timed out';
  const frame = /[\\/]real-touch\.cjs:(\d+)/.exec(error?.stack || '');
  return 'operation failed' + (frame ? ' at test line ' + frame[1] : '');
}

function deadline(promise, ms, message, Failure = TestFailure) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Failure(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}

function isolatedEnv(home, temp) {
  const keep = /^(SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_ALL)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
  return {
    ...env,
    PATH: path.join(process.env.SystemRoot || '/usr', process.platform === 'win32' ? 'System32' : 'bin'),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
    TEMP: temp, TMP: temp, TMPDIR: temp, PIANKE_NO_WEB: '1'
  };
}

function loadPlaywright() {
  delete process.env.DEBUG;
  delete process.env.DEBUG_FILE;
  delete process.env.PWDEBUG;
  delete process.env.PWDEBUGIMPL;
  if (process.env.PIANKE_PLAYWRIGHT) return require(process.env.PIANKE_PLAYWRIGHT);
  let local;
  try { local = require.resolve('playwright'); } catch { /* Use the shared test runtime. */ }
  return require(local || path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime',
    'dependencies', 'node', 'node_modules', 'playwright'));
}

async function launchBrowser(chromium, directory, args, children, cleanup) {
  const engines = [];
  if (process.platform === 'win32') {
    const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramW6432,
      process.env.ProgramFiles, process.env.LOCALAPPDATA];
    for (const root of new Set(roots.filter(Boolean))) {
      const executablePath = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if ((await fs.stat(executablePath).catch(() => null))?.isFile()) {
        engines.push(['MS Edge executable', { executablePath }]);
      }
    }
  }
  engines.push(['MS Edge channel', { channel: 'msedge' }], ['Chrome channel', { channel: 'chrome' }],
    ['local Chromium', {}]);
  for (const [index, [name, options]] of engines.entries()) {
    // A failed engine launch must not share Electron's home or its scratch files.
    const browserDirectory = path.join(directory, 'browser-' + (index + 1));
    const home = path.join(browserDirectory, 'home');
    const temp = path.join(browserDirectory, 'temp');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(temp);
    const attempt = new Set();
    try {
      const browser = await launchOwned(attempt, marker => chromium.launch({
        ...options, headless: true, env: isolatedEnv(home, temp), args: [marker, ...args], timeout: 8000
      }));
      for (const child of attempt) children.add(child);
      return { browser, name };
    } catch (error) {
      console.log('BROWSER ' + name + ' unavailable / ' + failureText(error));
      const exited = await closeOwnedProcesses('browser-launch-' + (index + 1), attempt);
      cleanup.push(...exited);
      check(exited.every(result => result.exited), 'a browser from a failed launch has an unconfirmed exit');
    }
  }
  return { browser: null, name: 'hidden Electron' };
}

async function createView(app, browser, client, origin) {
  const { view } = client;
  const { width, height, touch } = view;
  if (browser) {
    client.context = await browser.newContext({
      viewport: { width, height }, screen: { width, height },
      deviceScaleFactor: 1, isMobile: touch, hasTouch: touch
    });
    client.page = await client.context.newPage();
  } else {
    // A separate in-memory session, with no native bridge or preload.
    const readingWindow = app.waitForEvent('window', { timeout: TIMEOUT }).then(page => { client.page = page; });
    await Promise.all([
      deadline(app.evaluate(async ({ BrowserWindow }, { width, height, name, origin }) => {
        const win = new BrowserWindow({
          width, height, useContentSize: true, show: false,
          webPreferences: {
            partition: 'real-touch-' + name, sandbox: true, contextIsolation: true,
            nodeIntegration: false, backgroundThrottling: false
          }
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
        win.webContents.session.webRequest.onBeforeRequest(({ url }, callback) => {
          callback({ cancel: url !== 'about:blank' && new URL(url).origin !== origin });
        });
        await win.loadURL('about:blank');
      }, { ...view, origin }), TIMEOUT, 'hidden Electron window did not load'),
      readingWindow
    ]);
  }
  const { page } = client;
  page.setDefaultTimeout(TIMEOUT);
  const cdp = client.cdp = await page.context().newCDPSession(page);
  if (!browser) {
    await deadline(cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: touch
    }), TIMEOUT, 'could not set the hidden Electron CSS viewport');
    await deadline(cdp.send('Emulation.setTouchEmulationEnabled', touch
      ? { enabled: true, maxTouchPoints: 1 } : { enabled: false }), TIMEOUT, 'could not set Electron input mode');
  }
}

async function closeView({ view, page, context }, cleanup) {
  if (page) {
    cleanup.push(await releasePageMedia(view.name + '-media', page));
    cleanup.push(await cleanupStep(view.name + '-page', async () => {
      if (!page.isClosed()) await page.close();
      if (!page.isClosed()) throw new Error('view-still-open');
    }));
  }
  if (context) cleanup.push(await cleanupStep(view.name + '-context', () => context.close()));
}

async function point(locator, fraction = 0.5, checkSides = false) {
  // Measure and send input in viewport CSS pixels on both engines. Native window and PNG sizes
  // can be different on Windows with display scaling.
  const measure = scroll => locator.evaluate((node, { fraction, checkSides, scroll }) => {
    if (scroll) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const rect = node.getBoundingClientRect();
    const describe = element => element && { tag: element.localName, id: element.id || undefined };
    const y = rect.top + rect.height / 2;
    const positions = (checkSides ? [0.25, fraction, 0.75] : [fraction]).map(part => {
      const x = rect.left + rect.width * part;
      const top = document.elementFromPoint(x, y);
      return { x, ownsPoint: top === node || node.contains(top), top: describe(top) };
    });
    return {
      target: describe(node), left: rect.left, right: rect.right, width: rect.width, height: rect.height,
      viewport: document.documentElement.clientWidth,
      y, x: rect.left + rect.width * fraction,
      misses: positions.filter(sample => !sample.ownsPoint).map(sample => [Math.round(sample.x), sample.top])
    };
  }, { fraction, checkSides, scroll });

  const reachable = hit => hit.width > 0 && hit.height > 0 && hit.left >= -1 &&
    hit.right <= hit.viewport + 1 && hit.misses.length === 0;
  const expires = Date.now() + 900;
  let hit = await measure(false);
  if (!reachable(hit)) hit = await measure(true);
  while (!reachable(hit) && Date.now() < expires) {
    await delay(50);
    hit = await measure(false);
  }
  check(reachable(hit), 'target clipped or covered ' + JSON.stringify(hit));
  return hit;
}

async function touchAt(cdp, type, coords) {
  const touchPoints = coords ? [{ x: coords.x, y: coords.y, id: 1 }] : [];
  await deadline(cdp.send('Input.dispatchTouchEvent', { type, touchPoints }), TIMEOUT, type + ' input timed out');
}

async function press(client, locator, fraction) {
  const coords = await point(locator, fraction);
  if (!client.view.touch) {
    await client.page.mouse.click(coords.x, coords.y);
    return;
  }
  await touchAt(client.cdp, 'touchStart', coords);
  await touchAt(client.cdp, 'touchEnd');
}

async function dragSeek(client) {
  const slider = client.page.locator('#media-position');
  const { left, y, width } = await point(slider, 0.5, true);
  const fraction = await slider.evaluate(node => (node.value - node.min) / (node.max - node.min));
  const begin = { x: left + 8 + fraction * (width - 16), y };
  const end = { x: left + width * 0.73, y };
  if (!client.view.touch) {
    await client.page.mouse.move(begin.x, begin.y);
    await client.page.mouse.down();
    try { await client.page.mouse.move(end.x, end.y, { steps: 10 }); }
    finally { await client.page.mouse.up(); }
    return;
  }
  await touchAt(client.cdp, 'touchStart', begin);
  try {
    for (let step = 1; step <= 10; step++) {
      await touchAt(client.cdp, 'touchMove', { x: begin.x + (end.x - begin.x) * step / 10, y: end.y });
      await delay(16);
    }
  } finally {
    await touchAt(client.cdp, 'touchEnd');
  }
}

async function layout(page, selectors) {
  const boxes = await page.evaluate(selectors => selectors.map(selector => {
    const node = document.querySelector(selector);
    if (!node?.getClientRects().length) return { selector, missing: true };
    const rect = node.getBoundingClientRect();
    return {
      selector, left: Math.round(rect.left), right: Math.round(rect.right), viewport: document.documentElement.clientWidth,
      overflow: node.scrollWidth - node.clientWidth
    };
  }), selectors);
  const problems = boxes.filter(box => box.missing || box.left < -1 || box.right > box.viewport + 1 || box.overflow > 2);
  check(!problems.length, 'horizontal layout ' + JSON.stringify(problems));
}

// Timer polling also works when the hidden renderer delivers animation frames slowly.
function waitUntil(page, predicate, arg) {
  return page.waitForFunction(predicate, arg, { polling: 50, timeout: TIMEOUT });
}

async function openRail(client) {
  const { page } = client;
  await press(client, page.locator('#mobile-rail-toggle'));
  await waitUntil(page, () => {
    const drawer = document.querySelector('.project-sidebar');
    return document.querySelector('#mobile-rail-toggle').getAttribute('aria-expanded') === 'true' &&
      !document.querySelector('#mobile-scrim').hidden && Math.abs(drawer.getBoundingClientRect().left) <= 1 &&
      drawer.getAnimations().every(animation => animation.playState !== 'running');
  });
}

async function closedRail(page) {
  await waitUntil(page, () => {
    const drawer = document.querySelector('.project-sidebar');
    return document.querySelector('#mobile-rail-toggle').getAttribute('aria-expanded') === 'false' &&
      document.querySelector('#mobile-scrim').hidden && drawer.getBoundingClientRect().right <= 1 &&
      drawer.getAnimations().every(animation => animation.playState !== 'running');
  });
}

async function railAction(client, selector) {
  if (client.view.touch) await openRail(client);
  await press(client, client.page.locator(selector));
  if (client.view.touch) await closedRail(client.page);
}

async function assertFixture(page, web) {
  const isolated = await deadline(page.evaluate(async web => {
    if (Boolean(window.PIANKE_WEB) !== web || !window.desk) return false;
    const value = await window.desk.list();
    return value.configured === false && value.projects.length === 1 && value.projects[0].id === 'demo' &&
      (!web || (value.projects[0].media.startsWith('/media/') && window.PIANKE_MEDIA === '/media/'));
  }, web), TIMEOUT, 'isolated library check timed out');
  check(isolated, 'expected only the bundled example and an unconfigured model in the isolated library');
}

async function content(page) {
  await page.locator('#project-workspace').waitFor();
  await page.locator('#segments .segment-main').filter({ hasText: '第一点' }).waitFor();
}

async function seeked(page, target, cue) {
  await waitUntil(page, ({ target, cue }) => {
    const video = document.querySelector('#media');
    const active = document.querySelector('#segments .segment-main[aria-current="true"]');
    return !video.seeking && Math.abs(video.currentTime - target) < 0.35 && active?.textContent.includes(cue);
  }, { target, cue });
}

async function nativeDenial(client, channel, control, expected) {
  const { page, origin } = client;
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + '/desk/' + channel &&
      response.request().method() === 'POST').catch(error => {
      if (error?.name === 'TimeoutError') throw new TestFailure(channel + ' POST received no response');
      throw error;
    }),
    press(client, control)
  ]);
  check(response.status() === 403, channel + ' HTTP ' + response.status() + ', expected 403');
  try {
    await page.locator('#toast.error').filter({ hasText: expected }).waitFor();
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new TestFailure(channel + ' returned HTTP 403 but no matching error toast appeared');
    throw error;
  }
}

async function evidence(page) {
  return page.evaluate(() => {
    const video = document.querySelector('#media');
    const activePage = document.querySelector('#page-host > [data-page]:not([hidden])');
    const drawer = document.querySelector('.project-sidebar');
    const menu = document.querySelector('#export-menu');
    const toast = document.querySelector('#toast');
    const rect = node => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    };
    return {
      cssViewport: [document.documentElement.clientWidth, document.documentElement.clientHeight],
      inner: [innerWidth, innerHeight],
      visualViewport: visualViewport && [visualViewport.width, visualViewport.height, visualViewport.scale],
      dpr: devicePixelRatio, visibility: document.visibilityState, activePage: activePage?.id,
      documentWidth: document.documentElement.scrollWidth, workspaceWidth: document.querySelector('.workspace')?.scrollWidth,
      scrim: document.querySelector('#mobile-scrim')?.hidden === false,
      drawer: rect(drawer), drawerExpanded: document.querySelector('#mobile-rail-toggle')?.getAttribute('aria-expanded'),
      exportMenu: {
        open: menu?.open, summary: rect(menu?.querySelector('summary')), options: rect(menu?.querySelector('.export-options')),
        input: menu?.dataset.testInput
      },
      toast: toast?.hidden === false ? (toast.classList.contains('error') ? 'error' : 'visible') : 'hidden',
      media: video && {
        ready: video.readyState, errorCode: video.error?.code, paused: video.paused, seeking: video.seeking,
        current: video.currentTime, duration: video.duration
      }
    };
  });
}

async function optionalScreenshot(client, name) {
  const { page, cdp, shots, token, origin, view, hiddenElectron } = client;
  if (!shots) return;
  const label = view.name + ' ' + name;
  let stage = 'check screenshot safety';
  try {
    const safe = await deadline(page.evaluate(({ origin, token }) => location.origin === origin &&
      !location.search && window.PIANKE_WEB === true &&
      !document.body.innerText.includes(token) &&
      [...document.querySelectorAll('input, textarea, #lan-panel')].every(field =>
        !field.value?.includes(token) &&
        (!field.matches('#lan-panel, input[type=password]') || !field.getClientRects().length)),
    { origin, token }), 1500, 'page safety check timed out');
    check(safe, 'page has visible credentials controls or connection details');
    stage = hiddenElectron ? 'capture hidden Electron surface' : 'capture browser viewport';
    // A hidden Electron window may have no fresh frame. Capture its surface directly, without
    // resizing, focusing, scrolling or waiting for Playwright screenshot masks.
    const png = hiddenElectron
      ? Buffer.from((await deadline(cdp.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: false
      }), SHOT_TIMEOUT, 'hidden window capture timed out')).data, 'base64')
      : await page.screenshot({ timeout: SHOT_TIMEOUT });
    check(png.length > 24 && png.readUInt32BE(0) === 0x89504e47 &&
      png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0, 'capture did not return a valid PNG header');
    stage = 'write screenshot';
    await fs.writeFile(path.join(shots, view.name + '-' + name + '.png'), png, {
      flag: 'wx', signal: AbortSignal.timeout(SHOT_TIMEOUT)
    });
    console.log('SHOT ' + label);
  } catch (error) {
    console.warn('WARN optional screenshot ' + label + ' / ' + stage + ' / ' + failureText(error));
  }
}

async function exercise(client, selectedScenarios) {
  const { page, view, origin, token } = client;
  const results = { started: 0, failures: 0 };
  let stalled = false;
  const steps = async (name, actions, { shot = false } = {}) => {
    if (stalled || !selectedScenarios.includes(name)) return;
    results.started++;
    let action = 'reset example page';
    try {
      console.log('RUN ' + view.name + ' ' + name + ' / ' + action);
      // Alternate equivalent entry paths to force a fresh document, even on the same hash route.
      const entry = new URL(page.url()).pathname === '/index.html' ? '/' : '/index.html';
      const response = await page.goto(origin + entry + '#/content/demo', { waitUntil: 'domcontentloaded' });
      check(response?.status() === 200, 'example entry HTTP ' + response?.status());
      await content(page);
      if (view.touch) {
        action = 'wait for the mobile assistant drawer to settle';
        await waitUntil(page, () => document.querySelector('#assistant-drawer').getAttribute('aria-hidden') === 'true');
      }
      for (const step of actions) {
        if (typeof step === 'string') {
          await optionalScreenshot(client, step);
          continue;
        }
        const [label, run] = step;
        action = label;
        console.log('RUN ' + view.name + ' ' + name + ' / ' + action);
        await deadline(run(), ACTION_TIMEOUT, 'required action exceeded 30 seconds', ActionTimeout);
      }
      console.log('PASS ' + view.name + ' ' + name);
    } catch (error) {
      results.failures++;
      const details = await deadline(evidence(page), 2000, 'evidence unavailable').catch(() => null);
      console.error('FAIL ' + view.name + ' ' + name + ' / ' + action + ' / ' + failureText(error) +
        (details ? ' ' + JSON.stringify(details) : ' / page evidence unavailable'));
      if (error instanceof ActionTimeout) {
        stalled = true;
        console.error('FAIL ' + view.name + ' remaining scenarios stopped after the action deadline');
      } else {
        await optionalScreenshot(client, name + '-failure');
      }
      return;
    }
    if (shot) await optionalScreenshot(client, name);
  };

  const anonymous = await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  check(anonymous?.status() === 401, 'fresh view must receive HTTP 401 without the temporary token');
  const response = await page.goto(origin + '/?t=' + encodeURIComponent(token) + '#/content/demo',
    { waitUntil: 'domcontentloaded' });
  check(response?.status() === 200, 'authenticated LAN entry HTTP ' + response?.status());
  await content(page);
  await assertFixture(page, true);
  const geometry = await deadline(page.evaluate(() => ({
    width: document.documentElement.clientWidth, height: document.documentElement.clientHeight,
    touchPoints: navigator.maxTouchPoints, coarse: matchMedia('(pointer: coarse)').matches,
    credentialsRemoved: !location.search, dpr: devicePixelRatio
  })), TIMEOUT, 'CSS viewport check timed out');
  check(Math.abs(geometry.width - view.width) <= 1 && Math.abs(geometry.height - view.height) <= 1 &&
    (geometry.touchPoints > 0) === view.touch && geometry.coarse === view.touch && geometry.credentialsRemoved,
  'unexpected CSS viewport or input mode ' + JSON.stringify(geometry));

  await steps('navigation', [
    ['measure workspace and key hit areas', async () => {
      await layout(page, ['html', 'body', '.shell', '.workspace', '#page-content', '.project-actions', '.player-controls', '#edge-rail']);
      await point(page.locator('#play-toggle'));
      await point(page.locator('#media-position'), 0.5, true);
      if (view.touch) await point(page.locator('#rail-make'));
    }],
    ['open the drawer by touch', async () => {
      const toggle = page.locator('#mobile-rail-toggle');
      if (!view.touch) {
        check(!await toggle.isVisible(), 'phone drawer toggle appeared on desktop');
        return;
      }
      await toggle.evaluate(node => node.addEventListener('pointerdown', event => {
        node.dataset.testPointer = event.isTrusted && event.pointerType === 'touch' ? 'touch' : 'other';
      }, { once: true }));
      await openRail(client);
      check(await toggle.getAttribute('data-test-pointer') === 'touch', 'drawer did not receive trusted touch input');
      await layout(page, ['.project-sidebar']);
    }],
    ...(view.touch ? ['drawer', ['dismiss the drawer with the scrim', async () => {
      await press(client, page.locator('#mobile-scrim'), 0.96);
      await closedRail(page);
    }]] : []),
    ['visit overview and return to workspace', async () => {
      await railAction(client, '#home-open');
      await page.locator('#page-home').waitFor();
      await layout(page, ['.workspace', '#page-home']);
      await press(client, page.locator('#home-close'));
      await content(page);
    }]
  ], { shot: true });

  await steps('playback', [
    ['wait for bundled video', async () => {
      await waitUntil(page, () => {
        const video = document.querySelector('#media');
        return video.readyState >= 2 && video.videoWidth > 0 && video.duration >= 27;
      });
    }],
    ['play and verify progress and slider advance', async () => {
      await press(client, page.locator('#play-toggle'));
      await waitUntil(page, () => {
        const video = document.querySelector('#media');
        const range = document.querySelector('#media-position');
        return !video.paused && video.currentTime >= 0.6 && Number(range.value) > 0.4;
      });
      await press(client, page.locator('#play-toggle'));
      await waitUntil(page, () => document.querySelector('#media').paused);
    }],
    ['drag the slider to about 73% of the video', async () => {
      await dragSeek(client);
      await waitUntil(page, () => {
        const video = document.querySelector('#media');
        const range = document.querySelector('#media-position');
        const fraction = video.currentTime / video.duration;
        return video.paused && !video.seeking && fraction > 0.65 && fraction < 0.81 &&
          Math.abs(video.currentTime - Number(range.value)) < 0.1;
      });
    }]
  ], { shot: true });

  await steps('subtitle-jump', [
    ['open the second cue at 8 seconds', async () => {
      await waitUntil(page, () => document.querySelector('#media').readyState >= 1);
      const cue = page.locator('#segments .segment-main').filter({ hasText: '第一点' });
      await press(client, cue);
      await seeked(page, 8, '第一点');
    }]
  ], { shot: true });

  await steps('library-search', [
    ['open search and find the demo result', async () => {
      if (view.touch) await railAction(client, '#search-open');
      else await press(client, page.locator('#top-search'));
      await page.locator('#page-search').waitFor();
      await layout(page, ['.workspace', '#page-search']);
      const query = page.locator('#library-query');
      await press(client, query);
      await query.fill('枯叶');
      await page.locator('#library-results .search-row').filter({ hasText: '枯叶' }).waitFor();
    }],
    'search-results',
    ['open the hit, return to the example and locate 19 seconds', async () => {
      await press(client, page.locator('#library-results .search-row').filter({ hasText: '枯叶' }));
      await content(page);
      await page.locator('#page-search').waitFor({ state: 'hidden' });
      await seeked(page, 19, '第三点');
    }]
  ]);

  const name = 'real-touch-' + view.name;
  const prompt = '用于隔离触控测试的示例写法';
  const preset = page.locator('#market-list .artifact-row').filter({ hasText: name });
  await steps('menu-read-write', [
    ['open prompt menu and read existing presets', async () => {
      await railAction(client, '#market-open');
      await page.locator('#market-list .artifact-row').first().waitFor();
      await layout(page, ['.workspace', '#page-market']);
    }],
    ['save a new preset', async () => {
      const nameInput = page.locator('#market-name');
      const textInput = page.locator('#market-text');
      await press(client, nameInput);
      await nameInput.fill(name);
      await press(client, textInput);
      await textInput.fill(prompt);
      await press(client, page.locator('#market-form button[type=submit]'));
      await page.locator('#toast:not(.error)').filter({ hasText: '预设已保存' }).waitFor();
      await preset.waitFor();
    }],
    ['reload and read the stored value through the menu', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await preset.waitFor();
      await press(client, preset.getByRole('button', { name: '编辑', exact: true }));
      check(await page.locator('#market-text').inputValue() === prompt, 'saved preset content did not survive reload');
    }],
    'saved-preset',
    ['delete the test preset and return to the workspace', async () => {
      await press(client, preset.getByRole('button', { name: '删除', exact: true }));
      await preset.waitFor({ state: 'detached' });
      await press(client, page.locator('#market-close'));
      await content(page);
    }]
  ]);

  await steps('desktop-tools', [
    ['verify availability of desktop layout menu', async () => {
      const menu = page.locator('#layout-menu');
      check(await menu.isVisible() === !view.touch, 'multi-panel menu visibility does not match the viewport');
      check(await page.locator('#immersive').isVisible() === !view.touch, 'immersive button visibility does not match the viewport');
      if (view.touch) return;
      const summary = menu.locator('summary');
      const sidebar = page.locator('#layout-sidebar');
      await press(client, summary);
      check(await sidebar.isChecked(), 'desktop layout should start with the sidebar enabled');
      await press(client, sidebar);
      check(!await sidebar.isChecked(), 'desktop layout menu did not write the sidebar setting');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await content(page);
      await press(client, summary);
      check(!await sidebar.isChecked(), 'desktop layout did not remember the sidebar setting');
      await press(client, page.locator('#layout-reset'));
      check(await sidebar.isChecked(), 'desktop layout reset did not restore the sidebar');
      await page.keyboard.press('Escape');
    }],
    ['hide the desktop LAN credentials panel in the web settings', async () => {
      await railAction(client, '#settings-open');
      await page.locator('#page-settings').waitFor();
      check(!await page.locator('#lan-panel').isVisible(), 'web settings displayed the desktop LAN panel');
      await press(client, page.locator('#model-cancel'));
      await content(page);
    }],
    ['deny import and explain the desktop requirement', () =>
      nativeDenial(client, 'importFiles', page.locator('#import-project'), '请在电脑上导入')]
  ]);

  await steps('export-menu', [
    ['tap the export summary and wait for the native details menu to open', async () => {
      const summary = page.locator('#export-menu summary');
      await summary.evaluate(node => {
        for (const type of ['pointerdown', 'click']) {
          node.addEventListener(type, event => {
            node.parentElement.dataset.testInput =
              type + ':' + (event.isTrusted ? (event.pointerType || 'mouse') : 'untrusted');
          }, { once: true });
        }
      });
      await press(client, summary);
      await waitUntil(page, () => document.querySelector('#export-menu').open);
    }],
    ['check the open export menu bounds and subtitle item hit area', async () => {
      await page.locator('#export-menu[open] .export-options').waitFor();
      await layout(page, ['.workspace', '.export-options']);
      await point(page.locator('#export-vtt'));
    }],
    'export-options',
    ['select VTT and verify the desktop-only denial', () =>
      nativeDenial(client, 'exportFile', page.locator('#export-vtt'), '导出文件要在电脑上选保存位置')],
    ['close menu after selection', () => page.locator('#export-menu[open]').waitFor({ state: 'detached' })]
  ]);

  return results;
}

async function startLoopback(app, desktopURL) {
  return deadline(app.evaluate(async ({ app, BrowserWindow, dialog, net, session }, desktopURL) => {
    const builtin = process.getBuiltinModule;
    const path = builtin('node:path');
    const http = builtin('node:http');
    const entry = path.join(app.getAppPath(), 'web.cjs');
    const load = builtin('node:module').createRequire(entry);
    const desktop = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().split('#')[0] === desktopURL);
    if (!desktop) throw new Error('Isolated desktop window missing');
    session.defaultSession.webRequest.onBeforeRequest(({ url }, callback) => {
      callback({ cancel: !/^(file|pianke-media|blob|data):/.test(url) });
    });

    const state = { socket: null, web: null, nativeDialogs: 0 };
    globalThis.piankeTouchTest = state;
    for (const method of ['showOpenDialog', 'showSaveDialog', 'showOpenDialogSync', 'showSaveDialogSync']) {
      dialog[method] = () => {
        state.nativeDialogs++;
        throw new Error('Unexpected native file dialog in the touch test');
      };
    }

    // Run the packaged HTTP module and policy with a loopback-only socket. The normal
    // app listener tries the production port and wildcard addresses, even on fallback.
    const localHttp = {
      createServer(dispatch) {
        const socket = http.createServer((request, response) => {
          const bound = socket.address();
          if (bound?.address !== '127.0.0.1' || request.socket.remoteAddress !== '127.0.0.1' ||
              request.headers.host !== '127.0.0.1:' + bound.port) {
            response.writeHead(403).end();
            return;
          }
          dispatch(request, response);
        });
        const listen = socket.listen.bind(socket);
        socket.listen = () => listen({ host: '127.0.0.1', port: 0, exclusive: true });
        state.socket = socket;
        return socket;
      }
    };
    const scopedRequire = name => {
      if (name === 'node:http') return localHttp;
      if (name === 'node:os') return { networkInterfaces: () => ({}) };
      return load(name);
    };
    const module = { exports: {} };
    const compile = builtin('node:vm').compileFunction(builtin('node:fs').readFileSync(entry, 'utf8'),
      ['require', 'module'], { filename: entry });
    compile(scopedRequire, module);
    const { createWebServer, DEFAULT_PORT } = module.exports;
    const { isAllowed, denyReason } = load('./web-policy.cjs');
    // Forward only local fixture operations to the actual packaged preload/IPC.
    // All HTTP permission decisions, including native denial, use the packaged policy.
    const channels = [
      'list', 'setActiveProject', 'watchList', 'vaultStatus', 'feedList', 'imageStatus', 'promptRules',
      'promptPresets', 'savePromptPreset', 'deletePromptPreset', 'pptxStatus', 'jobList', 'searchLibrary',
      'modelStatus', 'searchStatus', 'deliveryStatus', 'workspaceSettings', 'baiduStatus', 'exportList'
    ];
    const handlers = new Map(channels.map(name => [name, (...args) =>
      desktop.webContents.executeJavaScript('window.desk[' + JSON.stringify(name) + '](...' + JSON.stringify(args) + ')')
    ]));
    state.web = createWebServer({
      root: app.getAppPath(), port: 0, handlers, isAllowed, denyReason,
      async serveMedia(request) {
        if (request.url !== 'pianke-media://library/demo') return new Response(null, { status: 404 });
        const range = request.headers.get('range');
        return net.fetch(request.url, {
          method: request.method, headers: range ? { Range: range } : {}, redirect: 'error'
        });
      }
    });
    const { token } = await state.web.start();
    const actual = state.socket.address();
    if (actual?.address !== '127.0.0.1' || actual.port <= 0 ||
        actual.port === DEFAULT_PORT || actual.port !== state.web.port) {
      state.web.close();
      throw new Error('Expected an ephemeral IPv4 loopback listener');
    }
    return { token, port: actual.port };
  }, desktopURL.split('#')[0]), TIMEOUT, 'isolated web listener did not start');
}

async function closeLoopback(app) {
  return app.evaluate(async () => {
    const state = globalThis.piankeTouchTest;
    const socket = state?.socket;
    if (!socket?.listening) return false;
    const closed = new Promise(resolve => socket.once('close', resolve));
    state.web?.close();
    if (socket.listening) socket.close();
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      socket.closeAllConnections();
    }, 2000);
    try {
      await closed;
      if (socket.listening) throw new Error('loopback-still-listening');
      return forced;
    } finally {
      clearTimeout(timer);
    }
  });
}

async function main() {
  let stage = 'validate PIANKE_TEST_EXE';
  let run;
  let app;
  let desktop;
  let browser;
  let loopbackAttempted = false;
  let passedCases = 0;
  const cleanup = [];
  const appChildren = new Set();
  const browserChildren = new Set();
  try {
    const executable = process.env.PIANKE_TEST_EXE;
    check(executable && path.isAbsolute(executable) && !/^[/\\]{2}/.test(executable),
      'set PIANKE_TEST_EXE to a local absolute packaged executable path');
    const executablePath = await fs.realpath(executable);
    check(!/^[/\\]{2}/.test(executablePath), 'packaged executable must be on a local path');
    const archive = path.join(path.dirname(executablePath), 'resources', 'app.asar');
    check((await fs.stat(executablePath).catch(() => null))?.isFile() &&
      (await fs.stat(archive).catch(() => null))?.isFile(), 'expected an executable beside resources/app.asar');
    stage = 'select views and scenarios';
    const viewNames = selection('PIANKE_TEST_VIEWS', VIEWS.map(view => view.name));
    const views = VIEWS.filter(view => viewNames.includes(view.name));
    const scenarios = selection('PIANKE_TEST_SCENARIOS', SCENARIOS);
    const planned = views.length * scenarios.length;
    check(planned > 0, 'the filters must select at least one view and scenario');
    console.log('PLAN ' + planned + ' cases / ' + viewNames.join(', ') + ' / ' + scenarios.join(', '));

    stage = 'load Playwright';
    const { _electron: electron, chromium } = loadPlaywright();
    stage = 'create isolated directories';
    run = await createRunDirectory('pianke-real-touch-');
    const directory = run.directory;
    const [profile, home, temp] = ['profile', 'home', 'temp'].map(name => path.join(directory, name));
    await Promise.all([profile, home, temp].map(dir => fs.mkdir(dir)));
    const env = isolatedEnv(home, temp);
    const args = [
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-breakpad', '--no-first-run', '--disable-renderer-backgrounding',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'
    ];
    let shots;
    if (process.env.PIANKE_TEST_SHOTS) {
      try {
        const out = path.resolve(process.env.PIANKE_TEST_SHOTS);
        await fs.mkdir(out, { recursive: true });
        shots = await fs.mkdtemp(path.join(out, 'real-touch-'));
      } catch (error) {
        console.warn('WARN optional screenshot directory / ' + failureText(error));
      }
    }

    stage = 'launch packaged Electron';
    console.log('RUN ' + stage);
    app = await launchOwned(appChildren, marker => electron.launch({
      executablePath, cwd: directory, env, args: [marker, `--user-data-dir=${profile}`, ...args], timeout: 25000
    }));
    stage = 'verify the isolated Electron profile';
    const location = await deadline(app.evaluate(({ app }) => ({
      profile: app.getPath('userData'), archive: app.getAppPath(), packaged: app.isPackaged
    })), TIMEOUT, 'packaged Electron profile check timed out');
    check(location.packaged && path.relative(profile, location.profile) === '' &&
      path.relative(archive, location.archive) === '', 'expected the packaged archive and isolated profile');
    desktop = await app.firstWindow({ timeout: TIMEOUT });
    desktop.setDefaultTimeout(TIMEOUT);
    await content(desktop);
    await assertFixture(desktop, false);
    const productionDisabled = await deadline(desktop.evaluate(async () => {
      const status = await window.desk.lanStatus();
      return !status.enabled && status.port === 0;
    }), TIMEOUT, 'production listener check timed out');
    check(productionDisabled, 'the production LAN listener is enabled');
    stage = 'start the isolated web listener';
    console.log('RUN ' + stage);
    loopbackAttempted = true;
    const { port, token } = await startLoopback(app, desktop.url());
    check(Number.isInteger(port) && port > 0 && port <= 65535 && typeof token === 'string' && token.length >= 32,
      'the isolated web listener did not return usable connection details');
    const origin = 'http://127.0.0.1:' + port;
    stage = 'choose a browser';
    const engine = await launchBrowser(chromium, directory, args, browserChildren, cleanup);
    browser = engine.browser;
    console.log('LAN browser ' + engine.name);

    let failures = 0;
    let started = 0;
    for (const view of views) {
      const client = { view, hiddenElectron: !browser };
      try {
        console.log('RUN ' + view.name + ' prepare LAN viewport');
        await deadline(createView(app, browser, client, origin), TIMEOUT + 1000, 'LAN viewport setup timed out');
        const results = await exercise({ ...client, shots, origin, token }, scenarios);
        failures += results.failures;
        started += results.started;
      } catch (error) {
        failures++;
        const details = client.page && await deadline(evidence(client.page), 2000, 'evidence unavailable').catch(() => null);
        console.error('FAIL ' + view.name + ' prepare or run LAN viewport / ' + failureText(error) +
          (details ? ' ' + JSON.stringify(details) : ''));
      } finally {
        await closeView(client, cleanup);
      }
    }
    stage = 'verify the desktop-only actions never opened native dialogs';
    check(await deadline(app.evaluate(() => globalThis.piankeTouchTest.nativeDialogs),
      TIMEOUT, 'native dialog check timed out') === 0, 'a LAN action reached a native file dialog');
    if (failures || started !== planned) {
      process.exitCode = 1;
      console.error('FAIL suite / ' + started + ' of ' + planned + ' selected cases started / ' + failures + ' failures');
    } else {
      passedCases = started;
    }
  } catch (error) {
    console.error('FAIL ' + stage + ' / ' + failureText(error));
    process.exitCode = 1;
  } finally {
    if (loopbackAttempted) {
      let forced;
      const listener = await cleanupStep('isolated-web-listener', async () => { forced = await closeLoopback(app); });
      cleanup.push(forced ? { ...listener, status: 'forced', reason: 'connections-still-open' } : listener);
    }
    cleanup.push(...await closeOwnedProcesses('browser', browserChildren, browser && (() => browser.close())));
    if (desktop) cleanup.push(await releasePageMedia('electron-media', desktop));
    cleanup.push(...await closeOwnedProcesses('electron', appChildren, app && (() => app.close())));
    if (run) cleanup.push(await removeRunDirectory(run, cleanup));
    for (const result of cleanup) console.log(JSON.stringify({ event: 'cleanup', ...result }));
    if (cleanup.some(result => result.status !== 'ok')) {
      console.error('FAIL cleanup');
      process.exitCode = 1;
      exitIfCleanupKeepsRunnerAlive();
    } else if (passedCases && !process.exitCode) {
      console.log('PASS ' + passedCases + ' selected LAN cases');
    }
  }
}

process.on('unhandledRejection', error => {
  console.error('FAIL asynchronous operation / ' + failureText(error));
  process.exitCode = 1;
});
void main();
