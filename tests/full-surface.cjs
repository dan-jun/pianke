'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { launch, close, deadline } = require('./full-surface-isolation.cjs');
const { cases, title, cue } = require('./full-surface-probes.cjs');
const { createRunDirectory, exitIfCleanupKeepsRunnerAlive, removeRunDirectory } = require('./real-cleanup.cjs');

const root = path.join(__dirname, '..');
const reportFile = path.join(root, 'runs', 'real-ux-20261212', 'surface.json');
const cannedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kGp8AAAAASUVORK5CYII=';

function parsePreload(source) {
  const list = /\bconst channels\s*=\s*\[([\s\S]*?)\]\s*;/.exec(source)?.[1];
  assert.ok(list, 'Cannot find preload channel declarations');
  const channels = [...list.matchAll(/(['"])([a-zA-Z]\w*)\1/g)].map(match => match[2]);
  const events = [...source.matchAll(/\b(on[A-Z]\w*)\s*:\s*callback\s*=>\s*\{([\s\S]*?)\n\s*\}/g)]
    .map(([, name, code]) => {
      const wire = /ipcRenderer\.on\(\s*['"](desk:[\w-]+)['"]/.exec(code)?.[1];
      assert.ok(wire, 'Cannot determine event message for ' + name);
      return { name, wire, withPayload: /callback\(payload\)/.test(code) };
    });
  assert.ok(channels.length && new Set(channels).size === channels.length, 'Empty or duplicate channel declarations');
  assert.ok(events.length && new Set(events.map(event => event.wire)).size === events.length, 'Empty or duplicate event declarations');
  return { channels, events };
}

const errorText = error => String(error?.message || error)
  .replace(/\x1b\[[0-9;]*m/g, '')
  .replace(/\b(?:file|https?|wss?|pianke-media):\/\/[^\s'"<>]+/gi, '[url]')
  .replace(/(?:\b[a-z]:[\\/]|\\\\)[^'"\r\n)\]]*/gi, '[path]')
  .replace(/\b(?:Bearer\s+|(?:api[_ -]?key|token|secret|password|cookie)\s*[:=]\s*)[^\s'";,]+/gi, '[credential]')
  .slice(0, 3000);

async function mainWindow(instance) {
  const expires = Date.now() + 6000;
  do {
    const page = instance.windows().find(window => /^file:\/.*\/app\.asar\/index\.html(?:[?#]|$)/i.test(window.url()));
    if (page) return page;
    await delay(50);
  } while (Date.now() < expires);
  throw new Error('Packaged Pianke main window did not load');
}

function fixturePaths(temp) {
  return Object.fromEntries(Object.entries({
    srt: 'surface.srt', track: 'track.srt', video: 'surface-video.mp4', video2: 'surface-video-2.mp4',
    cookies: 'fixture-cookies.txt', models: 'models', download: 'downloads', watch: 'watch',
    vault: 'vault', out: 'exports', image: 'fixture-picture.png', png: 'exports/frame.png'
  }).map(([key, relative]) => [key, path.join(temp, relative)]));
}

async function makeFixtures(temp) {
  const f = fixturePaths(temp);
  await Promise.all([f.models, f.download, f.watch, f.vault, f.out].map(dir => fs.mkdir(dir)));
  const timings = ['00:00:00,500 --> 00:00:01,500', '00:00:01,600 --> 00:00:02,600'];
  const srt = (first, second) => '1\n' + timings[0] + '\n' + first + '\n\n2\n' + timings[1] + '\n' + second + '\n';
  await Promise.all([
    fs.writeFile(f.srt, srt(cue, 'Surface fixture second cue')),
    fs.writeFile(f.track, srt('fixture translation', 'fixture translation two')),
    fs.writeFile(f.cookies, '# Netscape HTTP Cookie File\n'),
    fs.writeFile(f.image, Buffer.from(cannedPng, 'base64')),
    ...[f.video, f.video2].map(file => fs.copyFile(path.join(root, 'demo', 'demo.mp4'), file))
  ]);
  const relative = file => path.relative(temp, file);
  f.checkFile = async (file, check) => {
    assert.ok(typeof file === 'string' && path.isAbsolute(file), 'Missing artifact path');
    const real = await fs.realpath(file);
    const key = relative(real);
    assert.ok(key && key !== '..' && !key.startsWith('..' + path.sep) && !path.isAbsolute(key), 'Artifact outside fixture directory');
    const bytes = await fs.readFile(real);
    assert.ok(bytes.length > 0, 'Empty artifact ' + key);
    if (check) check(bytes);
    return { path: key, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  return f;
}

function resultShape(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return { type: value === null ? 'null' : typeof value, value: value ?? null };
  }
  if (Array.isArray(value)) return { type: 'array', length: value.length };
  if (typeof value === 'object') return { type: 'object', keys: Object.keys(value).sort() };
  return { type: typeof value, sample: String(value).slice(0, 200) };
}

async function probe(f, row, spec, index) {
  const result = { case: index + 1, mode: spec.mode, outcome: 'blocked', passed: false, ipc: false, gap: spec.gap || null };
  row.cases.push(result);
  let started = false;
  try {
    if (spec.when && !spec.when()) {
      result.gap = 'The local media tools required for this optional positive path were not found.';
      result.optional = true;
      return;
    }
    const args = typeof spec.args === 'function' ? spec.args() : spec.args;
    await deadline(f.instance.evaluate((_electron, { id, plan, feedRevision }) => {
      const state = globalThis.__piankeSurface;
      state.caseId = id;
      state.plan = plan;
      if (feedRevision) state.feedRevision = feedRevision;
    }, { id: index + 1, plan: spec.plan || {}, feedRevision: spec.feedRevision }), 4000, 'Configure fixture');
    started = true;
    const reply = await deadline(f.page.evaluate(async ({ name, args }) => {
      const call = window.desk?.[name];
      if (typeof call !== 'function') return { kind: 'missing-preload-method' };
      try { return { kind: 'return', value: await call(...args) }; }
      catch (error) { return { kind: 'rejection', error: String(error?.message || error) }; }
    }, { name: row.name, args }), 14000, 'desk:' + row.name);
    const main = await deadline(f.instance.evaluate((_electron, { id, wire, sender }) => {
      const state = globalThis.__piankeSurface;
      return {
        trace: state.ipc.filter(item => item.caseId === id && item.channel === wire && item.sender === sender),
        effects: state.effects.filter(effect => effect.caseId === id)
      };
    }, { id: index + 1, wire: row.wire, sender: f.sender }), 4000, 'Read main-process evidence');
    result.evidence = { reply: reply.kind === 'return' ? resultShape(reply.value) : reply, main: main.trace, effects: main.effects };
    result.ipc = main.trace.length > 0;
    assert.ok(result.ipc, 'No matching packaged main-process handler invocation');
    assert.ok(main.trace.some(trace => trace.completion === (spec.error ? 'product-rejection' : 'product-return')),
      'The handler did not complete the expected product branch');
    if (spec.error) {
      assert.equal(reply.kind, 'rejection', 'Expected a product rejection');
      assert.match(reply.error, spec.error);
      result.outcome = 'rejected';
    } else {
      assert.equal(reply.kind, 'return', reply.error || reply.kind);
      await spec.verify(reply.value);
      if (spec.artifact) result.evidence.artifact = await spec.artifact(reply.value);
      result.outcome = spec.outcome || 'returned';
    }
    if (spec.effect) assert.ok(main.effects.some(effect => effect.kind === spec.effect.kind && effect.detail === spec.effect.detail),
      'Missing expected isolation effect ' + JSON.stringify(spec.effect));
    result.passed = true;
  } catch (error) {
    result.outcome = started ? 'failed' : 'blocked';
    result.error = errorText(error);
    if (!result.gap) result.gap = 'Expected product evidence was unavailable or failed its assertion.';
    if (/timed out/.test(result.error)) throw error;
  }
}

async function subscribeLive(f, events) {
  await f.page.evaluate(events => {
    window.surfaceLive = Object.fromEntries(events.map(event => [event.name, []]));
    window.surfaceLiveOff = events.map(({ name }) => window.desk[name]?.((...args) => window.surfaceLive[name].push(args)));
  }, events);
}

async function exerciseEvent(f, event) {
  const result = { ...event, passed: false, mode: 'simulated', gap: null };
  const token = 'surface-probe-event';
  try {
    const live = await f.page.evaluate(name => window.surfaceLive[name] || [], event.name);
    result.liveSamples = live.slice(0, 4).map(args => event.withPayload
      ? { keys: Object.keys(args[0] || {}), id: args[0]?.id || null }
      : { arguments: args.length });
    result.liveCount = live.length;
    result.gap = live.length ? 'Unsubscribe verified with tagged main-process sends.' :
      'Only synthetic main-to-renderer sends were observed during this run.';
    const statuses = await f.page.evaluate(({ name, token, withPayload }) => {
      const first = [];
      const sentinel = [];
      const relevant = args => !withPayload || args[0]?.surfaceToken === token;
      const unsubscribe = window.desk[name]((...args) => { if (relevant(args)) first.push(args); });
      const keep = window.desk[name]((...args) => { if (relevant(args)) sentinel.push(args); });
      const noOp = window.desk[name](null);
      window.surfaceEventProbe = { first, sentinel, unsubscribe, keep, noOp };
      return [unsubscribe, keep, noOp].map(value => typeof value);
    }, { ...event, token });
    assert.deepEqual(statuses, ['function', 'function', 'function']);
    const send = sequence => f.instance.evaluate(({ webContents }, { sender, wire, payload }) => {
      const browser = webContents.fromId(sender);
      if (!browser || browser.isDestroyed()) throw new Error('No event target');
      browser.send(wire, payload);
    }, { sender: f.sender, wire: event.wire, payload: { surfaceToken: token, sequence } });
    await send(1);
    await f.page.waitForFunction(() => window.surfaceEventProbe.sentinel.length >= 1, null, { timeout: 3000 });
    await f.page.evaluate(() => {
      const probe = window.surfaceEventProbe;
      probe.unsubscribe();
      probe.unsubscribe();
      probe.noOp();
    });
    await send(2);
    await f.page.waitForFunction(() => window.surfaceEventProbe.sentinel.length >= 2, null, { timeout: 3000 });
    const received = await f.page.evaluate(() => {
      const { first, sentinel, keep } = window.surfaceEventProbe;
      keep();
      delete window.surfaceEventProbe;
      return { first, sentinel };
    });
    const payload = sequence => event.withPayload ? [{ surfaceToken: token, sequence }] : [];
    assert.deepEqual(received, { first: [payload(1)], sentinel: [payload(1), payload(2)] });
    result.evidence = received;
    result.passed = true;
  } catch (error) { result.error = errorText(error); }
  return result;
}

async function route(page, name, id) {
  await page.evaluate(({ name, id }) => window.PiankeRouter.navigate(name, { id }), { name, id });
  await page.locator('#page-' + name).waitFor({ state: 'visible', timeout: 3000 });
}

async function exerciseUi(f, report) {
  const { page, instance, sender } = f;
  const routes = await page.evaluate(() => [...document.querySelectorAll('#page-host [data-page]')].map(node => node.dataset.page));
  const detached = await page.evaluate(routes => [...document.querySelectorAll('[data-route]')]
    .map(node => node.dataset.route).filter(name => !routes.includes(name)), routes);
  assert.deepEqual(detached, []);
  const interact = async (name, action) => {
    const test = { name, passed: false };
    report.interactions.push(test);
    try { test.evidence = await action(); test.passed = true; }
    catch (error) { test.error = errorText(error); }
  };
  for (const name of routes) {
    const check = { route: name, passed: false };
    report.pages.push(check);
    try {
      await route(page, name, 'demo');
      const details = page.locator('#page-' + name + ' details:visible');
      const menus = [];
      for (const menu of await details.all()) {
        const summary = menu.locator('summary').first();
        if (!(await summary.isVisible())) continue;
        const wasOpen = await menu.evaluate(node => node.open);
        if (!wasOpen) await summary.click({ timeout: 3000 });
        try {
          assert.equal(await menu.evaluate(node => node.open), true);
          menus.push({
            id: await menu.getAttribute('id'),
            label: (await summary.textContent()).trim(),
            visibleControls: await menu.locator('button:visible, input:visible, select:visible, a[href]:visible').count()
          });
        } finally {
          if (!wasOpen) {
            await summary.click({ timeout: 3000 });
            assert.equal(await menu.evaluate(node => node.open), false);
          }
        }
      }
      const controls = await page.locator('#page-' + name).evaluate(region =>
        [...region.querySelectorAll('button, input:not([type=hidden]), select, textarea, a[href], summary')].map(node => ({
          id: node.id || null,
          label: (node.getAttribute('aria-label') || node.getAttribute('title') || node.getAttribute('placeholder') ||
            [...(node.labels || [])].map(label => label.textContent.trim()).join(' ') || node.textContent || '').trim().slice(0, 100),
          type: node.tagName.toLowerCase(),
          visible: node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible',
          enabled: !node.disabled && node.getAttribute('aria-disabled') !== 'true'
        })));
      assert.ok(controls.some(control => control.visible && control.enabled), 'No visible actionable control');
      check.menus = menus;
      check.controls = controls;
      check.passed = true;
    } catch (error) { check.error = errorText(error); }
  }
  await interact('content-tabs', async () => {
    await route(page, 'content', 'demo');
    await page.locator('#tab-annotations').click();
    assert.equal(await page.locator('#tab-annotations').getAttribute('aria-selected'), 'true');
    await page.locator('#annotations-panel').waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('#tab-highlights').click();
    assert.equal(await page.locator('#tab-highlights').getAttribute('aria-selected'), 'true');
    return { activated: ['annotations', 'highlights'] };
  });
  await interact('subtitle-filter', async () => {
    await route(page, 'content', 'demo');
    await page.locator('#subtitle-search').fill('第一点');
    await page.locator('#segments').getByText(/第一点/).first().waitFor({ timeout: 3000 });
    assert.equal(await page.locator('#segments').getByText(/第二点/).count(), 0);
    await page.locator('#subtitle-search').fill('');
    await page.locator('#segments').getByText(/第二点/).first().waitFor({ timeout: 3000 });
    return { matchingCueVisible: true, excludedCueRestored: true };
  });
  await interact('library-search', async () => {
    await route(page, 'search');
    await page.locator('#library-query').fill(cue);
    await page.locator('#library-results').getByText(new RegExp(cue, 'i')).first().waitFor({ timeout: 4000 });
    return { query: cue, fixtureTitle: title };
  });
  await interact('studio-find', async () => {
    await route(page, 'studio', 'demo');
    await page.locator('#studio-tool-find').click();
    await page.locator('#studio-find-query').fill('第一点');
    await page.locator('#studio-list .hit-current').first().waitFor({ timeout: 4000 });
    return { status: await page.locator('#studio-find-status').textContent() };
  });
  await interact('recorder-select-without-capture', async () => {
    await route(page, 'record');
    await page.locator('#record-kind').selectOption('screen');
    await page.locator('#record-screen-source option').filter({ hasText: 'Surface fixture screen' })
      .waitFor({ state: 'attached', timeout: 4000 });
    assert.equal(await page.locator('#record-stop').isDisabled(), true);
    await page.locator('#record-kind').selectOption('audio');
    assert.equal(await page.locator('#record-screen-field').isHidden(), true);
    return { syntheticScreenListed: true, captureInactive: true };
  });
  await interact('compose-preview', async () => {
    await route(page, 'content', 'demo');
    const menu = page.locator('#export-menu');
    if (!(await menu.evaluate(node => node.open))) await menu.locator('summary').click();
    await page.locator('#export-compose').click();
    await page.locator('#compose-dialog[open]').waitFor({ timeout: 3000 });
    await page.locator('#compose-blocks input[data-block=transcript]').check();
    await page.locator('#compose-preview-toggle').click();
    await page.waitForFunction(() => {
      const preview = document.querySelector('#compose-preview');
      return preview && !preview.hidden && /字幕列表/.test(preview.textContent);
    }, null, { timeout: 4000 });
    await page.keyboard.press('Escape');
    return { transcriptPreview: true };
  });
  await interact('native-import-cancel', async () => {
    await route(page, 'new');
    const before = await page.evaluate(async () => (await window.desk.list()).projects.length);
    const offsets = await deadline(instance.evaluate(() => {
      const state = globalThis.__piankeSurface;
      return { ipc: state.ipc.length, effects: state.effects.length };
    }), 3500, 'Read import trace offsets');
    await page.locator('#new-import').click();
    const expires = Date.now() + 3500;
    let evidence;
    do {
      evidence = await deadline(instance.evaluate((_electron, { offsets, sender }) => {
        const state = globalThis.__piankeSurface;
        return {
          trace: state.ipc.slice(offsets.ipc).find(item => item.channel === 'desk:importFiles' && item.sender === sender),
          dialog: state.effects.slice(offsets.effects).find(item => item.kind === 'dialog' && item.detail === 'showOpenDialog')
        };
      }, { offsets, sender }), Math.max(1, expires - Date.now()), 'Read import cancellation evidence');
      if (evidence.trace && evidence.trace.completion !== 'pending') {
        assert.equal(evidence.trace.completion, 'product-return', 'Import cancellation handler failed');
        if (evidence.dialog) break;
      }
      await delay(50);
    } while (Date.now() < expires);
    assert.equal(evidence.trace?.completion, 'product-return', 'No completed importFiles call from the test window');
    assert.ok(evidence.dialog, 'Import did not open the native file picker');
    await page.locator('#new-import:enabled').waitFor({ timeout: 3500 });
    const after = await page.evaluate(async () => (await window.desk.list()).projects.length);
    assert.equal(after, before);
    return { ...evidence, projectsBefore: before, projectsAfter: after };
  });
}

async function run() {
  const inventory = parsePreload(await fs.readFile(path.join(root, 'preload.cjs'), 'utf8'));
  const inventoryCases = cases(fixturePaths(root));
  assert.deepEqual([...new Set(inventoryCases.map(spec => spec.name))].sort(), [...inventory.channels].sort(),
    'Every preload channel must have an explicit test case');
  if (process.argv.includes('--inventory')) {
    process.stdout.write(JSON.stringify({ channels: inventory.channels.length, events: inventory.events.length, cases: inventoryCases.length }) + '\n');
    return;
  }

  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    completedAt: null,
    status: 'blocked',
    scope: {
      package: null,
      ipc: 'Every scenario invokes the packaged window.desk method and verifies the matching ipcMain handler from that renderer.',
      classification: {
        isolated: 'Real packaged IPC and product logic in a throwaway profile, with native pickers redirected.',
        simulated: 'Real packaged IPC with an in-process substitute at the OS or external-service boundary.',
        'error-only': 'Real handler reaches a specific expected validation or no-credential rejection.',
        blocked: 'No qualifying runtime evidence was obtained.'
      },
      restrictions: 'No external network, device capture, real credentials, external delivery or shell handoff.'
    },
    channels: inventory.channels.map(name => ({ name, wire: 'desk:' + name, classification: 'blocked', ipc: false, cases: [] })),
    events: inventory.events.map(event => ({ ...event, mode: 'blocked', passed: false, gap: 'No event runtime evidence.' })),
    ui: { pages: [], interactions: [], rendererErrors: [] },
    startupError: null,
    cleanup: [],
    cleanupError: null
  };
  let temporary;
  let instance;
  let phase = 'launch';
  const children = new Set();
  try {
    const configured = process.env.PIANKE_TEST_EXE;
    assert.ok(configured, 'Set PIANKE_TEST_EXE to the independent packaged Pianke executable.');
    assert.equal(path.extname(configured).toLowerCase(), '.exe', 'PIANKE_TEST_EXE must be a packaged Windows executable');
    assert.ok(!/^\\\\/.test(configured), 'Use a local executable on this machine');
    const exe = await fs.realpath(configured);
    assert.ok(!path.relative(root, exe).split(path.sep).includes('node_modules'), 'Use a packaged executable');
    assert.ok((await fs.stat(exe)).isFile() && (await fs.stat(path.join(path.dirname(exe), 'resources', 'app.asar'))).isFile(),
      'PIANKE_TEST_EXE must be adjacent to resources/app.asar');
    report.scope.package = path.basename(exe);
    const playwright = require(process.env.PIANKE_PLAYWRIGHT || path.join(
      os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
    ));
    temporary = await createRunDirectory('pianke-full-surface-');
    const f = await makeFixtures(temporary.directory);
    const isolated = await launch(playwright._electron, exe, temporary.directory, children, report.cleanup);
    instance = isolated.instance;
    Object.assign(f, isolated);
    f.page = await mainWindow(instance);
    f.page.setDefaultTimeout(3500);
    f.page.on('pageerror', error => report.ui.rendererErrors.push(errorText(error)));
    f.page.on('dialog', async dialog => {
      report.ui.rendererErrors.push('Unexpected renderer dialog: ' + dialog.type());
      await dialog.dismiss().catch(() => {});
    });
    await f.page.waitForFunction(() => Boolean(window.desk && window.PiankeRouter), null, { timeout: 3500 });
    f.sender = await instance.evaluate(({ BrowserWindow }, documentUrl) => {
      const windows = BrowserWindow.getAllWindows().filter(win => win.webContents.getURL().split(/[?#]/, 1)[0] === documentUrl);
      if (windows.length !== 1) throw new Error('Expected one packaged Pianke main window, found ' + windows.length);
      return windows[0].webContents.id;
    }, f.page.url().split(/[?#]/, 1)[0]);
    phase = 'runtime';
    const actual = await f.page.evaluate(() => Object.keys(window.desk).sort());
    const declared = [...inventory.channels, ...inventory.events.map(event => event.name)].sort();
    report.bridge = { actual: actual.length, missing: declared.filter(name => !actual.includes(name)), extra: actual.filter(name => !declared.includes(name)) };
    await subscribeLive(f, inventory.events);
    const rows = new Map(report.channels.map(row => [row.name, row]));
    for (const [index, spec] of cases(f).entries()) await probe(f, rows.get(spec.name), spec, index);
    for (const [index, event] of inventory.events.entries()) report.events[index] = await exerciseEvent(f, event);
    await f.page.evaluate(() => { for (const unsubscribe of window.surfaceLiveOff) unsubscribe?.(); });
    await instance.evaluate(() => {
      globalThis.__piankeSurface.plan = {};
      globalThis.__piankeSurface.caseId = null;
    });
    await exerciseUi(f, report.ui);
    report.isolationEffects = await instance.evaluate(() => globalThis.__piankeSurface.effects
      .filter(effect => effect.kind === 'blocked').map(({ caseId, detail }) => ({ caseId, detail })));
  } catch (error) {
    report.startupError = { phase, message: errorText(error) };
    console.error(report.startupError.message);
  } finally {
    report.cleanup.push(...await close(instance, children));
    if (temporary) report.cleanup.push(await removeRunDirectory(temporary, report.cleanup));
    report.cleanupError = report.cleanup.filter(result => result.status !== 'ok')
      .map(result => [result.target, result.status, result.reason].join(' / ')).join('\n') || null;
    for (const row of report.channels) {
      const supported = row.cases.filter(test => test.passed);
      row.ipc = row.cases.some(test => test.ipc);
      row.classification = supported.find(test => test.mode === 'simulated')?.mode ||
        supported.find(test => test.mode === 'isolated')?.mode ||
        supported.find(test => test.mode === 'error-only')?.mode || 'blocked';
      row.passed = supported.length > 0 && row.cases.every(test => test.passed || test.optional);
      row.gaps = [...new Set(row.cases.map(test => test.gap).filter(Boolean))];
      if (!row.cases.length) row.gaps.push('The runtime did not reach this channel.');
    }
    report.completedAt = new Date().toISOString();
    report.totals = {
      declared: report.channels.length,
      invoked: report.channels.filter(row => row.ipc).length,
      channelsPassed: report.channels.filter(row => row.passed).length,
      eventsPassed: report.events.filter(row => row.passed).length,
      pagesPassed: report.ui.pages.filter(row => row.passed).length,
      interactionsPassed: report.ui.interactions.filter(row => row.passed).length
    };
    report.totals.classifications = Object.fromEntries(Object.keys(report.scope.classification)
      .map(mode => [mode, report.channels.filter(row => row.classification === mode).length]));
    if (report.startupError?.phase !== 'launch') report.status =
      !report.startupError && !report.cleanupError && report.channels.every(row => row.passed) &&
      report.events.every(row => row.passed) && report.ui.pages.length && report.ui.pages.every(row => row.passed) &&
      report.ui.interactions.every(row => row.passed) && !report.ui.rendererErrors.length &&
      !report.bridge?.missing.length && !report.bridge?.extra.length ? 'passed' : 'failed';
    await fs.mkdir(path.dirname(reportFile), { recursive: true });
    const staging = reportFile + '.' + process.pid + '.tmp';
    await fs.writeFile(staging, JSON.stringify(report, null, 2) + '\n');
    await fs.rename(staging, reportFile);
    console.log(JSON.stringify({ status: report.status, ...report.totals, cleanup: report.cleanup, report: path.relative(root, reportFile) }));
    if (report.status !== 'passed') process.exitCode = 1;
    if (report.cleanupError) exitIfCleanupKeepsRunnerAlive();
  }
}

run().catch(error => {
  console.error(errorText(error));
  process.exitCode = 1;
});
