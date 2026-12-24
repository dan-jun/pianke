'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  closeOwnedProcesses, createRunDirectory, exitIfCleanupKeepsRunnerAlive, launchOwned, releasePageMedia, removeRunDirectory
} = require('./real-cleanup.cjs');

const SHORT = 25000;
const RENDER = 120000;
const SAMPLE_RATE = 24000;
const STORY_LINES = ['这是清晨的湖面，蓝色的天空映在水里。', '我们沿着小路向前，绿色的树叶在风中轻轻摇动。'];

class Failure extends Error {}

function check(condition, category) {
  if (!condition) throw new Failure(category);
}

function productError(message) {
  if (/来源无效|Error invoking remote method/.test(message)) return 'ipc-rejected';
  if (/未找到可用的中文音色/.test(message)) return 'chinese-voice-missing';
  if (/无法启动 Windows 系统语音/.test(message)) return 'speech-start-failed';
  if (/无法枚举或选用中文音色/.test(message)) return 'speech-voice-selection-failed';
  if (/离线语音无法读取/.test(message)) return 'speech-input-failed';
  if (/离线语音无法写入/.test(message)) return 'speech-output-failed';
  if (/WAV 音频无效/.test(message)) return 'speech-invalid-wav';
  if (/合成超时/.test(message)) return 'speech-timeout';
  if (/离线语音合成失败/.test(message)) return 'speech-failed';
  if (/无法启动 ffmpeg|音频合并失败|小动画合成失败/.test(message)) return 'media-tool-failed';
  if (/DeepSeek 密钥|模型未配置/.test(message)) return 'unexpected-online-engine';
  if (/保存位置|保存路径|不能覆盖/.test(message)) return 'output-rejected';
  if (/已取消/.test(message)) return 'canceled';
  if (/unexpected test dialog/.test(message)) return 'wrong-dialog';
  return 'product-error';
}

function failureCategory(error) {
  if (error instanceof Failure) return error.message;
  if (error?.name === 'TimeoutError') return 'ui-timeout';
  if (['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'ETIMEDOUT'].includes(error?.code)) return error.code;
  const message = String(error?.message || '');
  if (/target.*closed|process exited|execution context was destroyed/i.test(message)) return 'window-closed';
  if (/NotSupportedError|could not be decoded/i.test(message)) return 'media-playback-failed';
  return 'unexpected-error';
}

function report(ctx, event, details = {}) {
  const line = JSON.stringify({ scenario: ctx.name, step: ctx.step, event, ...details });
  if (event === 'fail') console.error(line);
  else console.log(line);
}

function reportFailure(ctx, error) {
  const line = /real-voice\.cjs:(\d+):\d+/.exec(error?.stack || '')?.[1];
  const blockedRequests = ctx.blockedRequests?.length ? ctx.blockedRequests : undefined;
  report(ctx, 'fail', {
    category: failureCategory(error),
    ...(line ? { line: Number(line) } : {}),
    ...(blockedRequests ? { blockedRequests } : {})
  });
}

async function step(ctx, label, work) {
  ctx.step = label;
  report(ctx, 'start');
  const result = await work();
  report(ctx, 'pass');
  return result;
}

function deadline(work, category, timeout = SHORT) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Failure(category)), timeout);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

async function mediaExecutable(name) {
  const configured = process.env['PIANKE_' + name.toUpperCase()]?.trim() || name;
  const command = path.extname(configured) ? configured : configured + '.exe';
  const directories = (process.env.PATH || '').split(path.delimiter).map(dir => dir.replace(/^"|"$/g, ''));
  const candidates = command === path.basename(command)
    ? directories.filter(path.isAbsolute).map(dir => path.join(dir, command))
    : [path.resolve(command)];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || /^\\\\/.test(candidate)) continue;
    const resolved = await fs.realpath(candidate).catch(() => '');
    if (resolved && !/^\\\\/.test(resolved) && (await fs.stat(resolved)).isFile()) return resolved;
  }
  throw new Failure(name + '-executable-not-found');
}

async function isolatedEnvironment(ctx) {
  const home = path.join(ctx.directory, 'home');
  const roaming = path.join(home, 'roaming');
  const local = path.join(home, 'local');
  const appDataDir = path.join(home, 'AppData');
  const localLowDir = path.join(appDataDir, 'LocalLow');
  const scratch = path.join(ctx.directory, 'scratch');
  await Promise.all([roaming, local, localLowDir, scratch, ctx.profile].map(folder => fs.mkdir(folder, { recursive: true })));
  // Block Windows TSF / Sogou Pinyin (SGTool.exe) from creating LocalLow\SogouPY lock files inside ctx.directory.
  await fs.writeFile(path.join(localLowDir, 'SogouPY'), '');
  const keep = /^(SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|PATH|ProgramData|ProgramFiles(?:\(x86\))?|CommonProgramFiles(?:\(x86\))?|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  return {
    ...inherited,
    APPDATA: roaming, LOCALAPPDATA: local, USERPROFILE: home, HOME: home,
    HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2),
    TEMP: scratch, TMP: scratch, TMPDIR: scratch, PIANKE_NO_WEB: '1',
    PIANKE_FFMPEG: ctx.tools.ffmpeg, PIANKE_FFPROBE: ctx.tools.ffprobe
  };
}

function runTool(ctx, tool, args) {
  const result = spawnSync(ctx.tools[tool], args, {
    cwd: ctx.directory, env: ctx.env, windowsHide: true, timeout: SHORT, maxBuffer: 8 * 1024 * 1024
  });
  if (result.error) throw result.error;
  check(result.status === 0, tool + '-failed-' + (result.status ?? 'no-exit-code'));
  return result.stdout;
}

function probe(ctx, file) {
  return JSON.parse(runTool(ctx, 'ffprobe', [
    '-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,duration,width,height,sample_rate,channels',
    '-of', 'json', file
  ]).toString('utf8'));
}

async function launch(ctx) {
  ctx.instance = await launchOwned(ctx.children, marker => ctx.electron.launch({
    executablePath: ctx.packaged, cwd: ctx.directory, env: ctx.env,
    args: [
      marker, '--user-data-dir=' + ctx.profile, '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>'
    ],
    timeout: SHORT
  }));
  const flags = await deadline(ctx.instance.evaluate(async ({ app, session }, expected) => {
    const path = process.getBuiltinModule('path');
    const fs = process.getBuiltinModule('fs');
    const { ChildProcess } = process.getBuiltinModule('child_process');
    await app.whenReady();
    const samePath = (a, b) => Boolean(a && b) && path.relative(a, b) === '';
    const checks = {
      profile: samePath(app.getPath('userData'), expected.profile) &&
        samePath(app.commandLine.getSwitchValue('user-data-dir'), expected.profile),
      scratch: samePath(app.getPath('temp'), expected.scratch) && samePath(process.env.TEMP, expected.scratch),
      home: samePath(process.env.USERPROFILE, expected.home) && samePath(process.env.APPDATA, expected.roaming) &&
        samePath(process.env.LOCALAPPDATA, expected.local),
      packaged: app.isPackaged && samePath(app.getAppPath(), expected.archive),
      tools: samePath(process.env.PIANKE_FFMPEG, expected.tools.ffmpeg) && samePath(process.env.PIANKE_FFPROBE, expected.tools.ffprobe),
      noWeb: process.env.PIANKE_NO_WEB === '1'
    };
    if (!Object.values(checks).every(Boolean)) return checks;

    const audit = globalThis.realVoiceAudit = { attempts: 0, events: [], photoTurns: null, subtitles: null };
    function denied(input) {
      audit.attempts++;
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      audit.events.push({
        tool: 'blocked-request',
        url: String(rawUrl || 'unknown').slice(0, 160),
        type: 'main-api'
      });
      throw new Error('network disabled in voice test');
    }
    globalThis.fetch = denied;
    globalThis.WebSocket = denied;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const cancel = /^(https?|wss?):/i.test(details.url);
      if (cancel) {
        audit.attempts++;
        // 记录被拦下的地址，失败时能看出是谁在发请求。
        audit.events.push({ tool: 'blocked-request', url: String(details.url).slice(0, 160), type: details.resourceType });
      }
      callback({ cancel });
    });

    function fixtureDirectory(directory) {
      const resolved = fs.realpathSync(directory);
      const relative = path.relative(expected.directory, resolved);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('outside test workspace');
      }
      return resolved;
    }

    const speechExecutable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    function isSpeechSynthesis(options) {
      if (process.platform !== 'win32' || !samePath(options.file, speechExecutable)) return false;
      const [, noLogo, noProfile, nonInteractive, encodedCommand, payload] = options.args;
      if (options.args.length !== 6 || noLogo !== '-NoLogo' || noProfile !== '-NoProfile' ||
          nonInteractive !== '-NonInteractive' || encodedCommand !== '-EncodedCommand') return false;
      const script = Buffer.from(payload, 'base64').toString('utf16le');
      return script.includes('[System.Speech.Synthesis.SpeechSynthesizer]::new()') &&
        script.includes("'turns.json'") && script.includes('$speaker.SetOutputToWaveFile(');
    }

    // Observe the real processes. Copy only this scenario's generated source WAVs
    // and subtitle input before the app removes its own temporary files.
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function (options) {
      const file = options.file;
      const tool = isSpeechSynthesis(options) ? 'speech'
        : samePath(file, expected.tools.ffmpeg) ? 'ffmpeg'
        : samePath(file, expected.tools.ffprobe) ? 'ffprobe' : '';
      if (!tool) return spawn.call(this, options);
      if (tool === 'speech') {
        fixtureDirectory(options.cwd);
        // The temporary USERPROFILE prevents System.Speech from selecting Huihui.
        options.envPairs = options.envPairs.filter(pair => !/^USERPROFILE=/i.test(pair));
      }
      const record = (event, details = {}) => audit.events.push({ tool, event, ...details });
      record('start');
      if (expected.scenario === 'photostory' && tool === 'ffmpeg' &&
          options.args.some(arg => arg.startsWith('subtitles=subs.srt:'))) {
        try {
          audit.subtitles = fs.readFileSync(path.join(fixtureDirectory(options.cwd), 'subs.srt'), 'utf8');
          record('subtitle-input');
        } catch { record('subtitle-input-unavailable'); }
      }
      this.once('error', error => {
        const code = ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ? error.code : 'other';
        record('error', { code });
      });
      this.once('close', (code, signal) => {
        record('exit', { code, signaled: Boolean(signal) });
        if (expected.scenario === 'photostory' && tool === 'speech' && code === 0) {
          try {
            const directory = fixtureDirectory(options.cwd);
            const turns = JSON.parse(fs.readFileSync(path.join(directory, 'turns.json'), 'utf8'));
            for (let index = 0; index < 2; index++) {
              fs.copyFileSync(path.join(directory, index + '.wav'),
                path.join(expected.directory, 'voice-reference-' + index + '.wav'), fs.constants.COPYFILE_EXCL);
            }
            audit.photoTurns = turns;
            record('speech-input-and-wavs');
          } catch { record('speech-input-or-wav-unavailable'); }
        }
      });
      return spawn.call(this, options);
    };
    return checks;
  }, {
    scenario: ctx.name, directory: ctx.directory, profile: ctx.profile, scratch: ctx.env.TEMP,
    home: ctx.env.USERPROFILE, roaming: ctx.env.APPDATA, local: ctx.env.LOCALAPPDATA,
    archive: ctx.archive, tools: ctx.tools
  }), 'main-process-timeout');
  const mismatches = Object.keys(flags).filter(key => !flags[key]);
  check(mismatches.length === 0, 'isolation-failed-' + mismatches.join('-'));
  ctx.page = await ctx.instance.firstWindow({ timeout: SHORT });
  ctx.page.setDefaultTimeout(SHORT);
  await ctx.page.waitForFunction(() => typeof window.desk?.lanStatus === 'function');
  const lan = await deadline(ctx.page.evaluate(() => window.desk.lanStatus()), 'lan-status-timeout');
  check(lan.enabled === false && lan.port === 0 && lan.urls.length === 0, 'lan-service-enabled');
}

async function close(ctx) {
  const instance = ctx.instance;
  if (!instance) {
    const results = await closeOwnedProcesses('electron', ctx.children);
    for (const [index, child] of [...ctx.children].entries()) {
      if (results[index].exited) ctx.children.delete(child);
    }
    const failure = results.find(result => result.status !== 'ok');
    if (failure) throw new Failure(failure.status === 'forced' ? 'forced-close' : failure.reason);
    return;
  }
  const child = instance.process();
  const alive = () => child.exitCode === null && child.signalCode === null;
  let onExit;
  const exited = new Promise(resolve => { onExit = resolve; });
  child.once('exit', onExit);
  try {
    check(alive(), 'exited-before-close');
    const media = ctx.page && await releasePageMedia('electron-media', ctx.page);
    const closed = Promise.resolve().then(() => instance.close()).catch(() => {
      throw new Failure('graceful-close-rejected');
    });
    try {
      await deadline(Promise.all([closed, exited]), 'graceful-close-timeout', SHORT);
    } catch (error) {
      if (!alive()) throw error;
      let signaled = false;
      try { signaled = child.kill('SIGKILL'); } catch { /* Confirm exit separately. */ }
      if (!signaled && alive()) throw new Failure('force-close-failed');
      await deadline(exited, 'force-close-unconfirmed', 5000);
      throw signaled ? new Failure('forced-close') : error;
    }
    check(child.exitCode === 0 && child.signalCode === null, 'unexpected-app-exit');
    if (media?.status === 'failed') throw new Failure('media-release-' + media.reason);
  } finally {
    child.off('exit', onExit);
    if (!alive()) {
      ctx.children.delete(child);
      ctx.instance = null;
      ctx.page = null;
    }
  }
}

async function audit(ctx) {
  const result = await deadline(ctx.instance.evaluate(() => {
    const audit = globalThis.realVoiceAudit;
    if (!audit) return null;
    const blockedRequests = audit.events
      .filter(entry => entry.tool === 'blocked-request')
      .slice(-16)
      .map(({ url, type }) => ({ url, type }));
    return { attempts: audit.attempts, events: audit.events.slice(-32), blockedRequests };
  }), 'audit-timeout', 2500);
  if (result?.blockedRequests?.length) ctx.blockedRequests = result.blockedRequests;
  return result;
}

async function snapshot(ctx) {
  const [ui, main, output] = await Promise.allSettled([
    deadline(ctx.page.evaluate(scenario => {
      const byId = id => document.getElementById(id);
      const player = byId('podcast-audio');
      const podcast = scenario === 'podcast';
      const button = byId(podcast ? 'podcast-export' : 'story-run');
      const cancel = byId(podcast ? 'podcast-cancel' : 'story-cancel');
      return {
        busy: Boolean(button?.disabled), cancelVisible: cancel ? !cancel.hidden : null,
        engine: byId(podcast ? 'podcast-voice' : 'story-voice-engine')?.value === 'windows' ? 'windows' : 'other',
        player: podcast && player ? { hidden: player.hidden, srcSet: player.hasAttribute('src'),
          ready: player.readyState, error: player.error?.code ?? null } : null,
        notice: window.realVoiceNotice ?? null
      };
    }, ctx.name), 'ui-diagnostics-timeout', 2500),
    audit(ctx),
    ctx.output ? fs.stat(ctx.output).catch(() => null) : null
  ]);
  const state = ui.status === 'fulfilled' ? ui.value : null;
  const notice = state?.notice;
  if (state) state.notice = notice ? (notice.error ? productError(notice.text) : 'success-or-info') : null;
  ctx.reportedStep = ctx.step;
  report(ctx, 'state', {
    ui: state, main: main.status === 'fulfilled' ? main.value : null,
    outputExists: output.status === 'fulfilled' && Boolean(output.value?.size)
  });
}

function chooseFile(ctx, method, title, choice) {
  return deadline(ctx.instance.evaluate(({ dialog }, picked) => {
    dialog[picked.method] = async (...args) => {
      const matches = args.at(-1)?.title === picked.title;
      globalThis.realVoiceAudit.events.push({ tool: picked.method, event: matches ? 'accepted-fixture' : 'wrong-dialog' });
      if (!matches) throw new Error('unexpected test dialog');
      return picked.choice;
    };
  }, { method, title, choice }), 'dialog-setup-timeout');
}

async function action(ctx, button, { text, selector, exportJob = false, timeout = SHORT }) {
  const { page } = ctx;
  await page.evaluate(() => {
    window.realVoiceToastWatch?.disconnect();
    window.realVoiceNotice = null;
    const toast = document.getElementById('toast');
    const observer = new MutationObserver(() => {
      if (toast.hidden || !toast.textContent.trim()) return;
      if (!window.realVoiceNotice?.error) {
        window.realVoiceNotice = { text: toast.textContent.trim(), error: toast.classList.contains('error') };
      }
    });
    observer.observe(toast, { attributes: true, childList: true, characterData: true, subtree: true });
    window.realVoiceToastWatch = observer;
  });
  let inFlight;
  const logState = () => {
    if (!inFlight) inFlight = snapshot(ctx).finally(() => { inFlight = null; });
    return inFlight;
  };
  const progress = setInterval(logState, 8000);
  try {
    await page.locator(button).click();
    const result = await page.waitForFunction(({ text, selector, exportButton }) => {
      const notice = window.realVoiceNotice;
      if (notice?.error) return notice;
      if (selector) {
        const node = document.querySelector(selector);
        if (node?.getClientRects().length && (!text || node.textContent.includes(text))) return { error: false };
      } else if (notice?.text.includes(text)) return { error: false };
      if (exportButton && !document.querySelector(exportButton)?.disabled) return { idle: true };
      return false;
    }, { text, selector, exportButton: exportJob ? button : '' }, { timeout });
    const outcome = await result.jsonValue();
    await result.dispose();
    check(!outcome.error, productError(outcome.text || ''));
    check(!outcome.idle, 'export-ended-without-ui-result');
  } finally {
    clearInterval(progress);
    await logState();
  }
}

async function openPodcast(page) {
  const panel = page.locator('#podcast-panel');
  await panel.locator('summary').waitFor();
  if (!(await panel.evaluate(node => node.open))) await panel.locator('summary').click();
  return page.locator('#podcast-turns textarea');
}

function readPodcast(page) {
  return deadline(page.evaluate(async () => (await window.desk.list()).projects.find(project => project.id === 'demo')),
    'project-read-timeout');
}

async function playPodcast(page) {
  const player = page.locator('#podcast-audio');
  await player.waitFor();
  await deadline(player.evaluate(node => node.play()), 'play-start-timeout');
  await page.waitForFunction(() => {
    const audio = document.getElementById('podcast-audio');
    return audio.currentTime > 0.2 && !audio.paused && !audio.error;
  });
  await player.evaluate(node => node.pause());
}

function sameTurns(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((turn, index) => turn?.speaker === expected[index].speaker && turn.text === expected[index].text);
}

async function podcast(ctx) {
  const { page } = ctx;
  const turns = [
    { speaker: 'A', text: '早上好。今天我们一起观察盆栽的新叶，看看它怎样朝着阳光生长。' },
    { speaker: 'B', text: '我发现新叶比老叶更浅，也更柔软。我们可以每天记录它的变化。' }
  ];
  const edited = [{ ...turns[0], text: turns[0].text + ' 这是一句新补充。' }, turns[1]];
  ctx.output = path.join(ctx.directory, '双人 离线音频.wav');
  const fields = await step(ctx, 'save-podcast-script', async () => {
    await page.locator('#demo-project').click();
    await page.locator('#project-workspace').waitFor();
    const fields = await openPodcast(page);
    for (const [index, turn] of turns.entries()) await fields.nth(index).fill(turn.text);
    await action(ctx, '#podcast-save', { text: '双人讲稿已保存' });
    check(sameTurns((await readPodcast(page))?.podcast?.turns, turns), 'saved-turns-mismatch');
    check(await page.locator('#podcast-voice').inputValue() === 'deepseek', 'default-voice-changed');
    return fields;
  });

  const player = page.locator('#podcast-audio');
  const source = await step(ctx, 'export-windows-podcast', async () => {
    await page.locator('#podcast-voice').selectOption('windows');
    await page.locator('#podcast-voice-hint').waitFor();
    await chooseFile(ctx, 'showSaveDialog', '合成双人讲解音频', { canceled: false, filePath: ctx.output });
    await action(ctx, '#podcast-export', { selector: '#podcast-audio:not([hidden])', exportJob: true, timeout: RENDER });
    const audio = probe(ctx, ctx.output);
    check(audio.format.format_name === 'wav' && Number(audio.format.duration) > 0 &&
      audio.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'pcm_s16le' &&
        Number(stream.sample_rate) === SAMPLE_RATE && stream.channels === 1), 'invalid-podcast-wav');
    const source = await player.getAttribute('src');
    check(/^pianke-media:\/\/podcast\/demo\?v=.+/.test(source || ''), 'invalid-podcast-media-url');
    return source;
  });

  await step(ctx, 'play-podcast-and-edit-script', async () => {
    await playPodcast(page);
    await fields.first().fill(edited[0].text);
    await action(ctx, '#podcast-save', { text: '讲稿已更改', selector: '#podcast-audio-label' });
    check(await player.getAttribute('src') === source, 'edit-replaced-podcast-audio');
    check(sameTurns((await readPodcast(page))?.podcast?.turns, edited), 'edited-turns-mismatch');
  });

  await step(ctx, 'restart-podcast-with-same-profile', async () => {
    check((await audit(ctx))?.attempts === 0, 'external-access-attempt');
    await close(ctx);
    await launch(ctx);
  });
  await step(ctx, 'verify-podcast-readback-and-playback', async () => {
    const saved = await readPodcast(ctx.page);
    check(sameTurns(saved?.podcast?.turns, edited) && saved.podcastAudio === source && saved.podcastAudioStale === true,
      'podcast-readback-mismatch');
    await ctx.page.locator('#project-workspace').waitFor();
    const fields = await openPodcast(ctx.page);
    for (const [index, turn] of edited.entries()) {
      check(await fields.nth(index).inputValue() === turn.text, 'podcast-restart-field-mismatch');
    }
    const player = ctx.page.locator('#podcast-audio');
    check(await player.getAttribute('src') === source, 'podcast-restart-source-mismatch');
    check((await ctx.page.locator('#podcast-audio-label').textContent()).includes('讲稿已更改'), 'podcast-stale-label-missing');
    await playPodcast(ctx.page);
  });
}

function pcm(ctx, file) {
  return runTool(ctx, 'ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0',
    '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1']);
}

function voiceScore(output, reference, start) {
  const refSamples = reference.length / 2;
  const outputSamples = output.length / 2;
  let best = 0;
  // Allow sub-frame sample differences from resampling and AAC encoding.
  for (let shift = -24; shift <= 24; shift++) {
    let dot = 0;
    let refEnergy = 0;
    let actualEnergy = 0;
    for (let index = 0; index < refSamples; index += 8) {
      const position = start + shift + index;
      if (position < 0 || position >= outputSamples) continue;
      const expected = reference.readInt16LE(index * 2);
      const actual = output.readInt16LE(position * 2);
      dot += expected * actual;
      refEnergy += expected * expected;
      actualEnergy += actual * actual;
    }
    if (refEnergy > 0 && actualEnergy > 0) best = Math.max(best, dot / Math.sqrt(refEnergy * actualEnergy));
  }
  return best;
}

function cueSeconds(stamp) {
  const parts = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(stamp);
  check(parts, 'invalid-caption-time');
  const [hours, minutes, seconds, millis] = parts.slice(1).map(Number);
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function checkCaptions(subtitles, durations) {
  check(typeof subtitles === 'string', 'caption-input-not-observed');
  const cues = subtitles.trim().split(/\r?\n\r?\n/);
  check(cues.length === STORY_LINES.length, 'caption-count-mismatch');
  let cursor = 0;
  for (const [index, cue] of cues.entries()) {
    const [number, range, ...lines] = cue.split(/\r?\n/);
    const [start, end] = (range || '').split(' --> ');
    check(number === String(index + 1) && lines.join(' ') === STORY_LINES[index], 'caption-text-or-order-mismatch');
    const endTime = cueSeconds(end);
    check(Math.abs(cueSeconds(start) - cursor) < 0.08 &&
      Math.abs(endTime - cursor - durations[index]) < 0.10, 'caption-audio-timing-mismatch');
    cursor += durations[index];
  }
}

function checkFrame(ctx, time, width, height, color) {
  const frame = runTool(ctx, 'ffmpeg', [
    '-v', 'error', '-nostdin', '-ss', String(time), '-i', ctx.output, '-map', '0:v:0', '-frames:v', '1',
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', 'pipe:1'
  ]);
  check(frame.length === width * height * 3, 'missing-story-frame');
  const offset = (Math.floor(height / 4) * width + Math.floor(width / 2)) * 3;
  const [r, g, b] = frame.subarray(offset, offset + 3);
  check(r < 55 && (color === 'blue' ? b > 145 && g < 65 : g > 85 && b < 65), 'photo-order-or-transition-mismatch');

  let white = 0;
  for (let index = Math.floor(height * 0.72) * width * 3; index < frame.length; index += 3) {
    if (frame[index] > 200 && frame[index + 1] > 200 && frame[index + 2] > 200) white++;
  }
  check(white >= 32, 'burned-caption-missing');
  return white;
}

async function photostory(ctx) {
  const { page } = ctx;
  ctx.output = path.join(ctx.directory, '照片 离线旁白.mp4');
  const pictures = ['照片 一.png', '照片 二.png'].map(name => path.join(ctx.directory, name));
  await step(ctx, 'select-two-photos-and-windows-narration', async () => {
    for (const [index, color] of ['blue', 'green'].entries()) {
      runTool(ctx, 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=640x360',
        '-frames:v', '1', '-threads', '1', '-y', pictures[index]]);
    }
    await chooseFile(ctx, 'showOpenDialog', '选择照片', { canceled: false, filePaths: pictures });
    await page.locator('#story-open').click();
    await action(ctx, '#story-pick', { text: '2 张', selector: '#story-count' });
    await page.locator('#story-voice').check();
    await page.locator('#story-voice-engine').selectOption('windows');
    await page.locator('#story-voice-hint').waitFor();
    await page.locator('#story-text').fill(STORY_LINES.join('\n\n'));
  });

  await step(ctx, 'export-windows-photo-story', async () => {
    await chooseFile(ctx, 'showSaveDialog', '导出照片故事', { canceled: false, filePath: ctx.output });
    await action(ctx, '#story-run', { text: '照片故事已导出', exportJob: true, timeout: RENDER });
  });

  await step(ctx, 'verify-photo-frames-speech-and-captions', async () => {
    const story = probe(ctx, ctx.output);
    const video = story.streams.find(stream => stream.codec_type === 'video' && Number(stream.duration) > 0);
    const audio = story.streams.find(stream => stream.codec_type === 'audio' && stream.codec_name === 'aac' && Number(stream.duration) > 0);
    check(story.format.format_name.split(',').includes('mp4') && video?.width > 0 && video?.height > 0 && audio,
      'invalid-photo-story-streams');

    const { turns, subtitles } = await deadline(ctx.instance.evaluate(() => ({
      turns: globalThis.realVoiceAudit.photoTurns, subtitles: globalThis.realVoiceAudit.subtitles
    })), 'story-evidence-timeout');
    check(sameTurns(turns, STORY_LINES.map(text => ({ speaker: 'A', text }))), 'speech-text-or-photo-order-mismatch');
    const references = STORY_LINES.map((_, index) => pcm(ctx, path.join(ctx.directory, 'voice-reference-' + index + '.wav')));
    const durations = references.map(reference => reference.length / (SAMPLE_RATE * 2));
    check(durations.every(seconds => seconds >= 0.5), 'empty-source-narration');
    const output = pcm(ctx, ctx.output);
    const total = durations[0] + durations[1];
    check(Math.abs(output.length / (SAMPLE_RATE * 2) - total) < 0.15 &&
      Math.abs(Number(video.duration) - total) < 0.19, 'story-duration-does-not-match-speech');
    const scores = [voiceScore(output, references[0], 0), voiceScore(output, references[1], references[0].length / 2)];
    check(scores.every(score => score > 0.82), 'story-speech-does-not-match-photo-order');
    checkCaptions(subtitles, durations);
    const { width, height } = video;
    const before = checkFrame(ctx, durations[0] - 0.16, width, height, 'blue');
    const after = checkFrame(ctx, durations[0] + 0.16, width, height, 'green');
    report(ctx, 'media-evidence', { audioSimilarity: scores.map(score => Number(score.toFixed(3))), captionPixels: [before, after] });
  });
}

async function exercise() {
  const scenarios = { podcast, photostory };
  const args = process.argv.slice(2);
  const selected = args.length ? [...new Set(args)] : Object.keys(scenarios);
  check(selected.every(name => Object.hasOwn(scenarios, name)), 'select-podcast-or-photostory');
  check(process.platform === 'win32', 'windows-required');
  const executable = process.env.PIANKE_TEST_EXE?.trim();
  check(executable && path.extname(executable).toLowerCase() === '.exe', 'packaged-test-executable-required');
  const packaged = await fs.realpath(executable);
  check((await fs.stat(packaged)).isFile(), 'packaged-test-executable-missing');
  const archive = path.join(path.dirname(packaged), 'resources', 'app.asar');
  check((await fs.stat(archive)).isFile(), 'packaged-app-archive-missing');
  const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  ));
  const [ffmpeg, ffprobe] = await Promise.all([mediaExecutable('ffmpeg'), mediaExecutable('ffprobe')]);

  for (const name of selected) {
    const ctx = { name, step: 'prepare', electron, packaged, archive, children: new Set(), tools: { ffmpeg, ffprobe } };
    try {
      ctx.run = await createRunDirectory('pianke-real-voice-' + name + '-');
      ctx.directory = ctx.run.directory;
      ctx.profile = path.join(ctx.directory, 'profile');
      await step(ctx, 'launch-isolated-desktop', async () => {
        ctx.env = await isolatedEnvironment(ctx);
        await launch(ctx);
      });
      await scenarios[name](ctx);
      await step(ctx, 'verify-no-network-or-render-leftovers', async () => {
        check((await audit(ctx))?.attempts === 0, 'external-access-attempt');
        const entries = (await fs.readdir(ctx.directory)).concat(await fs.readdir(ctx.env.TEMP));
        check(!entries.some(entry => /^\.podcast-|^\.pianke-story-|^pianke-anim-/.test(entry)), 'render-work-directory-left-behind');
      });
    } catch (error) {
      if (ctx.instance) {
        await audit(ctx).catch(() => null);
      }
      reportFailure(ctx, error);
      process.exitCode = 1;
      if (ctx.page && ctx.instance && ctx.reportedStep !== ctx.step) await snapshot(ctx);
    } finally {
      try {
        if (ctx.instance || ctx.children.size) await step(ctx, 'close-isolated-desktop', () => close(ctx));
      } catch (error) {
        reportFailure(ctx, error);
        process.exitCode = 1;
      }
      try {
        if (ctx.run) await step(ctx, 'remove-isolated-directory', async () => {
          check(!ctx.instance && ctx.children.size === 0, 'isolated-process-still-running');
          const result = await removeRunDirectory(ctx.run, []);
          check(result.status === 'ok', result.reason);
        });
      } catch (error) {
        reportFailure(ctx, error);
        process.exitCode = 1;
      }
    }
  }
}

exercise().catch(error => {
  reportFailure({ name: 'setup', step: 'validate-inputs' }, error);
  process.exitCode = 1;
}).finally(exitIfCleanupKeepsRunnerAlive);
