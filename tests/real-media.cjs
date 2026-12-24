const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  closeOwnedProcesses, createRunDirectory, exitIfCleanupKeepsRunnerAlive, launchOwned, releasePageMedia, removeRunDirectory
} = require('./real-cleanup.cjs');

const prefix = 'pianke-real-media-';
const waitOptions = { timeout: 12000 };

async function bounded(promise, timeout = waitOptions.timeout) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('deadline')), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function childEnv(temp) {
  const keys = ['SystemRoot', 'WINDIR', 'SystemDrive', 'PATH', 'PATHEXT', 'ComSpec'];
  const system = Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
  return { ...system, PIANKE_NO_WEB: '1', HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
    TMP: temp, TEMP: temp };
}

function observeMediaRequests(page) {
  const observed = new Map();
  page.on('request', request => {
    if (!/^pianke-media:\/\/library\/(?!demo(?:\?|$))/.test(request.url())) return;
    const method = request.method();
    if (method !== 'GET' && method !== 'HEAD') return;
    const range = request.headers().range;
    observed.set(request, { method, range: /^bytes=(?:\d+-\d*|-\d+)$/.test(range) ? range : null });
    if (observed.size > 20) observed.delete(observed.keys().next().value);
  });
  page.on('response', response => {
    const sample = observed.get(response.request());
    if (!sample) return;
    const headers = response.headers();
    const range = headers['content-range'];
    const length = headers['content-length'];
    sample.status = response.status();
    sample.contentRange = /^bytes (?:\d+-\d+|\*)\/\d+$/.test(range) ? range : null;
    sample.contentLength = /^\d+$/.test(length) ? Number(length) : null;
  });
  page.on('requestfailed', request => {
    const sample = observed.get(request);
    if (sample) sample.failed = true;
  });
  return source => Array.from(observed, ([request, sample]) => ({ request, sample }))
    .filter(({ request }) => !source || request.url() === source)
    .map(({ sample }) => sample);
}

async function diagnostics(page, expectedSource, observedRequests) {
  if (!page) return null;
  const media = await bounded(page.evaluate(expectedSource => {
    const video = document.querySelector('#media');
    if (!(video instanceof HTMLVideoElement)) return null;
    const quality = video.getVideoPlaybackQuality?.();
    const probe = window.__piankeRealMediaProbe;
    return {
      elementMatchesImport: expectedSource ? video.getAttribute('src') === expectedSource : null,
      currentSourceMatchesImport: expectedSource ? video.currentSrc === expectedSource : null,
      errorCode: video.error?.code ?? null, readyState: video.readyState, networkState: video.networkState,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      width: video.videoWidth, height: video.videoHeight, currentTime: video.currentTime,
      paused: video.paused, seeking: video.seeking, seekedEvents: probe?.seeked ?? null,
      totalVideoFrames: quality?.totalVideoFrames ?? null, droppedVideoFrames: quality?.droppedVideoFrames ?? null,
      presentedFrames: probe?.frame?.presentedFrames ?? null, frameTime: probe?.frame?.mediaTime ?? null
    };
  }, expectedSource), 2000).catch(() => null);
  return { media, protocolRequests: observedRequests?.(expectedSource) ?? [] };
}

async function playAndCheck(page) {
  const before = await bounded(page.evaluate(() => ({
    time: document.querySelector('#media').currentTime,
    frames: window.__piankeRealMediaProbe.frame?.presentedFrames ?? 0
  })));
  const play = page.locator('#play-toggle');
  await play.click(waitOptions);
  await page.waitForFunction(({ time, frames }) => {
    const video = document.querySelector('#media');
    const frame = window.__piankeRealMediaProbe.frame;
    if (video.error) throw new Error('media');
    return !video.paused && !video.seeking && video.currentTime >= time + 0.2 &&
      frame?.presentedFrames >= frames + 2 && frame.width > 0 && frame.height > 0 &&
      frame.mediaTime >= time + 0.1 && Math.abs(video.currentTime - frame.mediaTime) < 1;
  }, before, waitOptions);
  await play.click(waitOptions);
  await page.waitForFunction(() => document.querySelector('#media').paused, undefined, waitOptions);
}

async function seek(page, target) {
  const previousSeeked = await bounded(page.evaluate(target => {
    const position = document.querySelector('#media-position');
    const count = window.__piankeRealMediaProbe.seeked;
    position.value = String(target);
    if (position.disabled || Number(position.value) !== target) throw new Error('seek-control');
    position.dispatchEvent(new Event('input', { bubbles: true }));
    return count;
  }, target));
  await page.waitForFunction(({ target, previousSeeked }) => {
    const video = document.querySelector('#media');
    if (video.error) throw new Error('media');
    return window.__piankeRealMediaProbe.seeked > previousSeeked &&
      !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - target) <= 0.2;
  }, { target, previousSeeked }, waitOptions);
}

async function main() {
  let stage = 'input-executable';
  let instance, page, run, failure, expectedSource, observedRequests, cleanupPromise;
  let hardTimedOut = false;
  let launchPending = false;
  const children = new Set();
  const launchAbort = new AbortController();
  const enter = name => {
    if (hardTimedOut) throw new Error('hard-timeout');
    stage = name;
    console.log(JSON.stringify({ event: 'stage', stage }));
  };
  const clean = () => cleanupPromise ??= (async () => {
    const results = [];
    if (page) results.push(await releasePageMedia('desktop-media', page));
    if (!hardTimedOut) enter('close');
    results.push(...await closeOwnedProcesses('electron', children, instance && (() => instance.close())));
    if (!hardTimedOut) enter('cleanup');
    if (launchPending) results.push({ target: 'electron-launch', status: 'failed', reason: 'launch-pending', exited: false });
    if (run) results.push(await removeRunDirectory(run, results));
    return results;
  })();
  const hardLimit = setTimeout(async () => {
    hardTimedOut = true;
    launchAbort.abort();
    process.exitCode = 1;
    const cleanup = await clean();
    console.error(JSON.stringify({ result: 'FAIL', stage, reason: 'hard-timeout', cleanup,
      media: failure?.media ?? null, protocolRequests: observedRequests?.(expectedSource) ?? [] }));
    exitIfCleanupKeepsRunnerAlive();
  }, 120000);
  try {
    enter('input-executable');
    const exeInput = process.env.PIANKE_TEST_EXE;
    if (!exeInput) throw new Error('PIANKE_TEST_EXE-required');
    const executablePath = path.resolve(exeInput);
    if (path.extname(executablePath).toLowerCase() !== '.exe' || !(await fs.stat(executablePath)).isFile()) {
      throw new Error('PIANKE_TEST_EXE-invalid');
    }
    enter('input-media');
    const mediaInput = process.env.PIANKE_TEST_MEDIA;
    if (!mediaInput) throw new Error('PIANKE_TEST_MEDIA-required');
    const media = path.resolve(mediaInput);
    const mediaStat = await fs.stat(media);
    if (path.extname(media).toLowerCase() !== '.mp4' || !mediaStat.isFile() || !mediaStat.size) {
      throw new Error('PIANKE_TEST_MEDIA-invalid');
    }

    enter('launch');
    delete process.env.DEBUG;
    delete process.env.DEBUG_FILE;
    delete process.env.PWDEBUG;
    delete process.env.PWDEBUGIMPL;
    const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
      os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
    ));
    run = await createRunDirectory(prefix);
    const temp = run.directory;
    const profile = path.join(temp, 'profile');
    if (hardTimedOut) throw new Error('hard-timeout');
    launchPending = true;
    try {
      instance = await launchOwned(children, marker => electron.launch({
        executablePath, cwd: temp, env: childEnv(temp), timeout: 25000,
        args: [
          marker, '--user-data-dir=' + profile, '--disable-background-networking', '--disable-component-update',
          '--disable-sync', '--disable-breakpad', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'
        ]
      }), launchAbort.signal);
    } finally {
      launchPending = false;
    }
    enter('desktop-isolation');
    const actualProfile = await bounded(instance.evaluate(({ app, session }) => {
      if (!app.isPackaged) return null;
      session.defaultSession.webRequest.onBeforeRequest(({ url }, callback) => {
        callback({ cancel: !/^(?:file|pianke-media|data|blob|devtools|about):/i.test(url) });
      });
      return app.getPath('userData');
    }));
    if (!actualProfile || path.relative(profile, actualProfile)) throw new Error('isolation');
    page = await bounded(instance.firstWindow());
    observedRequests = observeMediaRequests(page);
    await page.waitForFunction(() => /^pianke-media:\/\/library\/demo(?:\?|$)/.test(document.querySelector('#media')?.getAttribute('src')),
      undefined, waitOptions);
    const isolated = await bounded(page.evaluate(async () => {
      const status = await window.desk.lanStatus();
      const { projects } = await window.desk.list();
      return !window.PIANKE_WEB && status.enabled === false && status.port === 0 &&
        projects.length === 1 && projects[0].id === 'demo';
    }));
    if (!isolated) throw new Error('desktop-only');

    enter('import');
    await bounded(instance.evaluate(({ dialog }, filePath) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths: [filePath] };
      };
    }, media));
    await page.locator('#new-project').click(waitOptions);
    const imported = await page.waitForFunction(async title => {
      const { projects } = await window.desk.list();
      const added = projects.filter(project => project.id !== 'demo');
      if (added.length !== 1) return false;
      const [project] = added;
      return project.title === title && /^[0-9a-f-]{36}$/i.test(project.id) &&
        project.media?.startsWith('pianke-media://library/' + project.id + '?v=') && project.media;
    }, path.parse(media).name, waitOptions);
    expectedSource = await bounded(imported.jsonValue());
    await bounded(imported.dispose());
    enter('imported-player-source');
    await page.waitForFunction(source => {
      const video = document.querySelector('#media');
      return video?.getAttribute('src') === source && video.currentSrc === source;
    }, expectedSource, waitOptions);

    enter('video-metadata');
    await bounded(page.evaluate(() => {
      const video = document.querySelector('#media');
      const probe = window.__piankeRealMediaProbe = { frame: null, seeked: 0 };
      const onSeeked = () => { probe.seeked += 1; };
      video.addEventListener('seeked', onSeeked);
      const onFrame = (_now, { presentedFrames, mediaTime, width, height }) => {
        probe.frame = { presentedFrames, mediaTime, width, height };
        frameRequest = video.requestVideoFrameCallback(onFrame);
      };
      let frameRequest = video.requestVideoFrameCallback(onFrame);
      probe.stop = () => {
        video.removeEventListener('seeked', onSeeked);
        video.cancelVideoFrameCallback(frameRequest);
        delete window.__piankeRealMediaProbe;
      };
    }));
    await page.waitForFunction(() => {
      const video = document.querySelector('#media');
      if (video.error) throw new Error('media');
      return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 &&
        Number.isFinite(video.duration) && video.duration > 120.25;
    }, undefined, waitOptions);
    await page.locator('#media').waitFor({ state: 'visible', ...waitOptions });

    enter('initial-playback');
    await playAndCheck(page);
    for (const target of [0, 30, 120]) {
      enter('seek-' + target);
      await seek(page, target);
      enter('playback-' + target);
      await playAndCheck(page);
    }
  } catch (error) {
    if (hardTimedOut) return;
    const reason = ['PIANKE_TEST_EXE-required', 'PIANKE_TEST_EXE-invalid', 'PIANKE_TEST_MEDIA-required',
      'PIANKE_TEST_MEDIA-invalid', 'isolation', 'desktop-only', 'deadline'].includes(error.message) ? error.message :
      ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'MODULE_NOT_FOUND'].includes(error.code) ? error.code :
        error.name === 'TimeoutError' ? 'timeout' : 'operation-failed';
    const diagnostic = await diagnostics(page, expectedSource, observedRequests);
    failure = { stage, reason, ...diagnostic };
  } finally {
    clearTimeout(hardLimit);
  }
  if (hardTimedOut) return;
  const cleanup = await clean();
  const cleanupFailed = cleanup.some(result => result.status !== 'ok');
  if (failure || cleanupFailed) {
    console.error(JSON.stringify({ result: 'FAIL', ...(failure ?? { stage: 'cleanup', reason: 'cleanup-failed', media: null }), cleanup }));
    process.exitCode = 1;
    if (cleanupFailed) exitIfCleanupKeepsRunnerAlive();
  } else {
    console.log(JSON.stringify({ event: 'cleanup', cleanup }));
    console.log('PASS: packaged desktop import, frame presentation, playback, and seeks at 0, 30, and 120 seconds.');
  }
}

main().catch(() => {
  console.error(JSON.stringify({ result: 'FAIL', stage: 'test-runner', media: null }));
  process.exitCode = 1;
});
