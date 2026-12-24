'use strict';

const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ffmpeg, ffprobe } = require('../media-tools.cjs');

const root = path.join(__dirname, '..');
const toneHz = 997;
const sampleRate = 48000;
const captureMs = 2600;
const uiTimeout = 15000;
const fixtureColor = [32, 82, 160];
const webmName = /^[a-f0-9][a-f0-9-]{35}\.webm$/i;

class CheckFailure extends Error {}

function check(condition, reason) {
  if (!condition) throw new CheckFailure(reason);
}

function reasonFor(error) {
  const positions = (error?.stack || '').split('\n').slice(1)
    .filter(line => line.trimStart().startsWith('at ') && line.includes(__filename))
    .map(line => line.match(/:(\d+):(\d+)\)?$/)?.[0].replace(/\)$/, ''))
    .filter(Boolean).slice(0, 3);
  return failureCategory(error) + (positions.length ? ' [' + path.basename(__filename) + positions.join(', ') + ']' : '');
}

function failureCategory(error) {
  if (error instanceof CheckFailure) return error.message;
  const message = String(error?.message || '');
  if (error?.name === 'TimeoutError') return '等待界面或应用超时';
  if (error?.code === 'ENOENT') return '必要的测试文件或工具不存在';
  if (['EACCES', 'EPERM', 'EBUSY'].includes(error?.code)) return '本地文件访问被拒绝或占用';
  if (error instanceof SyntaxError) return '应用或媒体工具返回的数据格式无效';
  if (/target.*closed|execution context was destroyed/i.test(message)) return '测试窗口或进程已关闭';
  return '执行失败，原始异常已隐藏';
}

async function within(operation, milliseconds, reason) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CheckFailure(reason)), milliseconds);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function samePath(left, right) {
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  return normalize(path.resolve(left)) === normalize(path.resolve(right));
}

function isolatedEnv(directory) {
  const system = Object.fromEntries(['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'SystemDrive']
    .map(name => [name, process.env[name]]).filter(([, value]) => value !== undefined));
  return {
    ...system,
    USERPROFILE: directory,
    HOME: directory,
    APPDATA: directory,
    LOCALAPPDATA: directory,
    XDG_CONFIG_HOME: directory,
    XDG_CACHE_HOME: directory,
    XDG_DATA_HOME: directory,
    TEMP: directory,
    TMP: directory,
    TMPDIR: directory,
    PIANKE_NO_WEB: '1'
  };
}

function mediaCommand(executable, args, directory, purpose, encoding = 'utf8') {
  const result = spawnSync(executable, args, {
    cwd: directory, env: isolatedEnv(directory), encoding,
    timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error?.code === 'ETIMEDOUT') throw new CheckFailure(purpose + '超时');
  if (result.error?.code === 'ENOBUFS') throw new CheckFailure(purpose + '输出超过测试上限');
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = String(result.stderr || '');
    const category = /Invalid data|EBML header/i.test(stderr) ? '容器无效' :
      /Unknown decoder|Decoder .* not found|Error while decoding/i.test(stderr) ? '解码失败' :
      /not on whitelist/i.test(stderr) ? '协议被拦截' : '工具返回非零';
    throw new CheckFailure(purpose + '失败（' + category + '，退出码 ' + (result.status ?? '未知') + '）');
  }
  return result.stdout;
}

function mediaInfo(file) {
  return JSON.parse(mediaCommand(ffprobe(), [
    '-v', 'error', '-protocol_whitelist', 'file', '-count_frames', '-show_packets',
    '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,sample_rate,channels,width,height,nb_read_frames:packet=stream_index,pts_time,duration_time',
    '-of', 'json', path.basename(file)
  ], path.dirname(file), 'ffprobe 读取成片'));
}

async function makeTone(directory) {
  const filename = 'fixture-tone.wav';
  mediaCommand(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i',
    'sine=frequency=' + toneHz + ':sample_rate=' + sampleRate,
    '-t', '8', '-ac', '1', '-c:a', 'pcm_s16le', filename
  ], directory, 'FFmpeg 生成合成音源');
  const file = await privateFile(directory, path.join(directory, filename), /^fixture-tone\.wav$/);
  const info = mediaInfo(file);
  check(info.format?.format_name === 'wav' && info.streams?.length === 1 &&
    info.streams[0].codec_name === 'pcm_s16le' && info.streams[0].channels === 1 &&
    Number(info.streams[0].sample_rate) === sampleRate && Number(info.format.duration) === 8,
    '私有测试音源的 WAV 格式不符合要求');
  return file;
}

async function privateFile(directory, file, namePattern) {
  check(typeof file === 'string' && path.isAbsolute(file) &&
    samePath(path.dirname(file), directory) && namePattern.test(path.basename(file)),
  '产物路径不在预期的临时目录');
  const stat = await fs.lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 &&
    samePath(await fs.realpath(file), file), '产物不是临时目录中的非空普通文件');
  return file;
}

async function library(profile) {
  const file = await privateFile(profile, path.join(profile, 'library.json'), /^library\.json$/);
  const projects = JSON.parse(await fs.readFile(file, 'utf8'));
  check(Array.isArray(projects), '隔离项目库格式异常');
  return projects;
}

async function recordingFiles(profile) {
  const directory = path.join(profile, 'recordings');
  try {
    check(samePath(await fs.realpath(directory), directory), '录制目录不在隔离环境');
    return (await fs.readdir(directory)).filter(name => webmName.test(name)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function probeRecording(file, kind, progress) {
  const info = mediaInfo(file);
  const stream = info.streams?.[0];
  const streams = info.streams || [];
  if (progress) {
    progress('读取到视频流 ' + streams.filter(item => item.codec_type === 'video').length +
      ' 条、音频流 ' + streams.filter(item => item.codec_type === 'audio').length + ' 条');
  }
  check(/(?:^|,)webm(?:,|$)/.test(info.format?.format_name) &&
    streams.length === 1 && stream.codec_type === kind, 'WebM 成片包含缺失或意外的媒体流');
  const packets = (info.packets || []).filter(packet => packet.stream_index === stream.index &&
    Number.isFinite(Number(packet.pts_time)));
  check(packets.length > 0, '成片没有可读取的媒体数据包');
  const start = Math.min(...packets.map(packet => Number(packet.pts_time)));
  const end = Math.max(...packets.map(packet => Number(packet.pts_time) + (Number(packet.duration_time) || 0)));
  const declaredDuration = Number(info.format.duration);
  const duration = Number.isFinite(declaredDuration) && declaredDuration > 0 ? declaredDuration : end - start;
  if (progress) {
    progress('WebM 媒体数据 ' + packets.length + ' 包，时长 ' + duration.toFixed(2) +
      ' 秒，解码帧 ' + (Number(stream.nb_read_frames) || 0) + ' 张');
  }
  check(duration >= 1.6 && duration <= 12, '成片时长超出测试录制范围');
  if (kind === 'video') {
    check(stream.width > 0 && stream.height > 0 && Number(stream.nb_read_frames) >= 10,
      '录屏成片缺少足够的可解码画面');
    return;
  }

  // 音频流采样率是每秒的样本数。用解码后波形每秒穿过零点的次数估算音调频率。
  check(webmName.test(path.basename(file)), '音频探测只接受本次生成的文件名');
  const filter = 'amovie=' + path.basename(file) + ',aresample=' + sampleRate +
    ',asetnsamples=n=4800:p=0,astats=metadata=1:reset=1';
  const data = JSON.parse(mediaCommand(ffprobe(), [
    '-v', 'error', '-f', 'lavfi', '-i', filter, '-show_frames',
    '-show_entries', 'frame_tags=lavfi.astats.1.Zero_crossings_rate,lavfi.astats.1.RMS_level',
    '-of', 'json'
  ], path.dirname(file), 'ffprobe 测量合成音调'));
  const interior = (data.frames || []).slice(4, -3);
  const matching = interior.filter(({ tags = {} }) => {
    const hz = Number(tags['lavfi.astats.1.Zero_crossings_rate']) * sampleRate / 2;
    const rms = Number(tags['lavfi.astats.1.RMS_level']);
    return Math.abs(hz - toneHz) <= 25 && Number.isFinite(rms) && rms > -55;
  });
  check(interior.length >= 8 && matching.length >= Math.ceil(interior.length * 0.8),
    '解码音频中没有持续的 997 Hz 合成信号');
}

function checkSavedFixture(file, progress) {
  const pixels = 40 * 24;
  const bytesPerFrame = pixels * 3;
  const frames = mediaCommand(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file',
    '-i', path.basename(file), '-map', '0:v:0', '-vf', 'fps=4,scale=40:24',
    '-frames:v', '48', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', 'pipe:1'
  ], path.dirname(file), 'FFmpeg 解码录屏画面', null);
  check(frames.length % bytesPerFrame === 0, '录屏成片解码得到不完整的像素帧');
  const count = frames.length / bytesPerFrame;
  let matchingFrames = 0;
  for (let frame = 0; frame < count; frame++) {
    let matchingPixels = 0;
    const start = frame * bytesPerFrame;
    for (let i = start; i < start + bytesPerFrame; i += 3) {
      if (fixtureColor.every((channel, offset) => Math.abs(frames[i + offset] - channel) <= 24)) matchingPixels++;
    }
    if (matchingPixels >= pixels * 0.6) matchingFrames++;
  }
  progress('独立解码取样 ' + count + ' 帧，' + matchingFrames + ' 帧匹配专用窗口底色');
  check(matchingFrames >= 2 && matchingFrames >= count * 0.6, '录屏成片未持续显示专用窗口底色');
}

async function closeApp(instance) {
  const child = instance.process();
  try {
    await within(instance.close(), 12000, '应用未在时限内关闭');
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await within(exited, 6000, '测试实例清理超时');
    }
    throw error;
  }
}

async function withApp(runtime, profile, test) {
  const { electron, executable, tone } = runtime;
  const instance = await electron.launch({
    executablePath: executable, cwd: root, env: isolatedEnv(runtime.directory), timeout: 25000,
    args: [
      '--user-data-dir=' + profile,
      '--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=' + tone,
      '--mute-audio',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-pings',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND'
    ]
  });
  let failed = false;
  try {
    const isolation = await within(instance.evaluate(({ app, session }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, callback) => {
        callback({ cancel: !/^(?:file:|pianke-media:|blob:|data:|about:)/i.test(url) });
      });
      globalThis.fetch = async () => { throw new Error('Network is disabled by this test'); };
      return {
        userData: app.getPath('userData'),
        sessionData: app.getPath('sessionData'),
        profileArg: app.commandLine.getSwitchValue('user-data-dir'),
        fakeDevices: app.commandLine.hasSwitch('use-fake-device-for-media-stream'),
        fakeInput: app.commandLine.getSwitchValue('use-file-for-fake-audio-capture'),
        fakePermission: app.commandLine.hasSwitch('use-fake-ui-for-media-stream')
      };
    }), uiTimeout, '读取 Electron 隔离状态超时');
    check(isolation.profileArg && isolation.fakeInput &&
      [isolation.userData, isolation.sessionData, isolation.profileArg].every(value => samePath(value, profile)),
    'Electron 没有使用指定的隔离配置目录');
    check(isolation.fakeDevices && samePath(isolation.fakeInput, tone) && !isolation.fakePermission,
      '合成输入开关未生效，禁止请求采集设备');
    const page = await within(instance.firstWindow(), 25000, '测试应用未打开主窗口');
    page.setDefaultTimeout(uiTimeout);
    check(new URL(page.url()).protocol === 'file:' && /\/index\.html$/.test(new URL(page.url()).pathname),
      '启动窗口不是预期的本地工作区');
    await page.locator('#projects [aria-current="true"]').waitFor({ state: 'attached' });
    const lan = await within(page.evaluate(() => window.desk.lanStatus()), uiTimeout, '读取局域网状态超时');
    check(lan.enabled === false && lan.port === 0 && lan.urls.length === 0, '测试实例启用了网络服务');
    await test(instance, page);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await closeApp(instance);
    } catch (error) {
      if (!failed) throw error;
      console.error('[FAIL] 清理测试实例 · ' + reasonFor(error));
    }
  }
}

async function guardMedia(page, kind) {
  await within(page.evaluate(mode => {
    const devices = navigator.mediaDevices;
    const getUserMedia = devices.getUserMedia.bind(devices);
    const getDisplayMedia = devices.getDisplayMedia.bind(devices);
    Object.defineProperties(devices, {
      getUserMedia: {
        value: options => {
          if (mode !== 'audio' || options?.audio !== true || options.video) {
            throw new Error('Unexpected device request blocked');
          }
          return getUserMedia({ audio: true, video: false });
        }
      },
      getDisplayMedia: {
        value: async () => {
          if (mode !== 'screen') throw new Error('Unexpected screen request blocked');
          // Electron's Windows handler offers loopback. Chromium must never request it.
          const stream = await getDisplayMedia({ video: true, audio: false });
          if (stream.getAudioTracks().length) {
            stream.getTracks().forEach(track => track.stop());
            throw new Error('Unexpected display audio track blocked');
          }
          return stream;
        }
      }
    });
  }, kind), uiTimeout, '安装采集限制超时');
}

async function waitStatus(page, selector, wanted) {
  const state = await page.waitForFunction(({ selector, wanted }) => {
    const text = document.querySelector(selector)?.textContent || '';
    if (text.includes(wanted)) return 'ok';
    if (/denied|not allowed|拒绝/i.test(text)) return 'denied';
    if (/无法|失败|丢弃|不可用/.test(text)) return 'failed';
    return null;
  }, { selector, wanted }, { timeout: uiTimeout });
  const result = await within(state.jsonValue(), uiTimeout, '读取录制状态超时');
  check(result !== 'denied', '应用拒绝合成音源权限，保留了应用原有权限判断');
  check(result === 'ok', '应用界面报告录制或保存失败');
}

async function startRecording(page) {
  await page.locator('#record-start').click();
  await waitStatus(page, '#record-status', '正在录制');
}

async function checkPlayback(page, selector, click) {
  const player = page.locator(selector);
  await player.waitFor({ state: 'visible' });
  await player.evaluate(media => { media.muted = true; });
  await click(player);
  const state = await page.waitForFunction(selector => {
    const media = document.querySelector(selector);
    if (media?.error) return { error: media.error.code };
    if (media && !media.paused && media.readyState >= 2 && media.currentTime >= 0.35) return { playing: true };
    return null;
  }, selector, { timeout: uiTimeout });
  const playback = await within(state.jsonValue(), uiTimeout, '读取成片播放状态超时');
  check(playback.playing, '应用播放器解码失败（MediaError ' + (Number(playback.error) || 0) + '）');
  await player.evaluate(media => media.pause());
}

async function finishRecording(page, profile, kind, progress) {
  const previous = new Set((await library(profile)).map(project => project.id));
  progress?.('点击停止并等待应用保存成片');
  await page.locator('#record-stop').click();
  await waitStatus(page, '#record-status', '录制已保存到项目');
  progress?.('核对隔离项目和本次录屏文件');
  const added = (await library(profile)).filter(project => !previous.has(project.id));
  check(added.length === 1 && webmName.test(path.basename(added[0].mediaPath || '')) &&
    /^[a-f0-9-]{36}$/i.test(added[0].id) &&
    added[0].title === (kind === 'audio' ? '录音' : '屏幕录制'), '隔离项目库未新增预期的录制项目');
  const [project] = added;
  const file = await privateFile(path.join(profile, 'recordings'), project.mediaPath, webmName);
  progress?.('探测 WebM 的轨道、时长和帧数');
  probeRecording(file, kind, progress);
  if (kind === 'video') {
    progress('解码保存的 WebM，核验专用窗口底色');
    checkSavedFixture(file, progress);
  }
  progress?.('返回工作区并用应用播放器实播成片');
  await page.locator('#record-close').click();
  const selector = '#media[src^="pianke-media://library/' + project.id + '?v="]';
  await checkPlayback(page, selector, () => page.locator('#play-toggle').click());
}

async function openAudioRecorder(page) {
  await page.locator('#record-open').click();
  await page.locator('#record-kind').selectOption('audio');
}

async function saveAudio(page, profile) {
  await openAudioRecorder(page);
  await startRecording(page);
  await delay(captureMs);
  await finishRecording(page, profile, 'audio');
}

async function audioCase(runtime, progress) {
  const profile = path.join(runtime.directory, 'record-profile');
  let savedFiles;
  let savedProjects;
  await withApp(runtime, profile, async (_instance, page) => {
    await guardMedia(page, 'audio');
    progress('工作区开始、停止、核验并播放');
    await saveAudio(page, profile);

    progress('重新录音并播放新文件');
    await saveAudio(page, profile);
    savedFiles = await recordingFiles(profile);
    savedProjects = (await library(profile)).map(project => project.id).sort();
    check(savedFiles.length === 2, '重录未留下独立的第二个文件');

    progress('写入真实录制数据后关闭应用');
    await openAudioRecorder(page);
    await startRecording(page);
    const deadline = Date.now() + uiTimeout;
    let wrotePartial = false;
    while (Date.now() < deadline && !wrotePartial) {
      const files = await recordingFiles(profile);
      const candidate = files.find(file => !savedFiles.includes(file));
      if (candidate) {
        const stat = await fs.lstat(path.join(profile, 'recordings', candidate));
        wrotePartial = stat.isFile() && stat.size > 0;
      }
      if (!wrotePartial) await delay(100);
    }
    check(wrotePartial, '关闭前未观察到录制数据写入');
  });

  progress('重启后核验清理并通过界面再录');
  await withApp(runtime, profile, async (_instance, page) => {
    await guardMedia(page, 'audio');
    check(JSON.stringify(await recordingFiles(profile)) === JSON.stringify(savedFiles) &&
      JSON.stringify((await library(profile)).map(project => project.id).sort()) === JSON.stringify(savedProjects),
    '中断录音留下了残片或改动了已有录制项目');
    await saveAudio(page, profile);
    check((await recordingFiles(profile)).length === 3, '恢复录音未产生独立成片');
  });
}

async function checkFixtureFrame(page, selector) {
  await page.waitForFunction(({ selector, expected }) => {
    const video = document.querySelector(selector);
    if (!video || video.readyState < 2 || !video.videoWidth) return false;
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 24;
    const context = canvas.getContext('2d');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let matching = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (expected.every((channel, offset) => Math.abs(data[i + offset] - channel) <= 24)) matching++;
    }
    return matching >= 0.6 * canvas.width * canvas.height;
  }, { selector, expected: fixtureColor }, { polling: 100, timeout: uiTimeout });
}

async function screenCase(runtime, progress) {
  const fixture = path.join(runtime.directory, 'screen-source.html');
  await fs.writeFile(fixture, `<!doctype html><meta charset="utf-8"><title>Pianke synthetic capture fixture</title>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>
      html, body { margin: 0; height: 100%; background: rgb(${fixtureColor.join(',')}); }
      div { width: 84px; height: 84px; margin: 48px; background: #ffc947; animation: move 1s linear infinite alternate; }
      @keyframes move { to { transform: translateX(140px); } }
    </style><div></div>`, { flag: 'wx' });

  const profile = path.join(runtime.directory, 'screen-profile');
  await withApp(runtime, profile, async (instance, page) => {
    let failed = false;
    try {
      progress('创建专用图案窗口并锁定唯一真实录制来源');
      const fixtureId = await within(instance.evaluate(async ({ BrowserWindow, desktopCapturer }, filename) => {
        const source = new BrowserWindow({
          title: 'Pianke synthetic capture fixture', width: 420, height: 240, x: 0, y: 0,
          frame: false, show: false, alwaysOnTop: true,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
        });
        const getSources = desktopCapturer.getSources;
        globalThis.__realCaptureFixture = { source, getSources };
        source.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        source.webContents.on('will-navigate', event => event.preventDefault());
        await source.loadFile(filename);
        source.showInactive();
        const id = source.getMediaSourceId();
        if (!id.startsWith('window:')) return null;
        const fixtureSources = async options => {
          if (source.isDestroyed() || source.getMediaSourceId() !== id) return [];
          const sources = await getSources.call(desktopCapturer, {
            ...options, types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false
          });
          return sources.filter(candidate => candidate.id === id);
        };
        desktopCapturer.getSources = fixtureSources;
        return desktopCapturer.getSources === fixtureSources ? id : null;
      }, fixture), uiTimeout, '创建或锁定专用录屏窗口超时');
      check(fixtureId, '无法锁定专用窗口，采集未启动');

      progress('屏蔽设备与系统音频并通过应用选定专用窗口');
      await guardMedia(page, 'screen');
      await page.locator('#record-open').click();
      await page.locator('#record-kind').selectOption('screen');
      await page.waitForFunction(id => {
        const options = document.querySelector('#record-screen-source').options;
        return options.length === 1 && options[0].value === id;
      }, fixtureId, { timeout: uiTimeout });
      await page.locator('#record-screen-source').selectOption(fixtureId);

      progress('启动真实录屏并核对预览轨道');
      await startRecording(page);
      const tracks = await page.locator('#record-preview').evaluate(video => ({
        picture: video.srcObject?.getVideoTracks().length,
        sound: video.srcObject?.getAudioTracks().length
      }));
      check(tracks.picture === 1 && tracks.sound === 0, '预览需要恰好一条视频轨道且无音轨');
      progress('核对实时预览的专用窗口底色');
      await checkFixtureFrame(page, '#record-preview');
      await delay(captureMs);

      await finishRecording(page, profile, 'video', progress);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const cleanup = '关闭本次专用录屏窗口';
      if (!failed) progress(cleanup);
      try {
        await within(instance.evaluate(({ desktopCapturer }) => {
          const fixture = globalThis.__realCaptureFixture;
          if (!fixture) return;
          if (!fixture.source.isDestroyed()) fixture.source.destroy();
          desktopCapturer.getSources = fixture.getSources;
          delete globalThis.__realCaptureFixture;
        }), uiTimeout, cleanup + '超时');
      } catch (error) {
        if (!failed) throw error;
        console.error('[FAIL] ' + cleanup + ' · ' + reasonFor(error));
      }
    }
  });
}

async function openFlash(instance, page) {
  const opened = instance.waitForEvent('window', { timeout: uiTimeout });
  const [flash] = await Promise.all([opened, page.locator('#capture-open').click()]);
  flash.setDefaultTimeout(uiTimeout);
  await flash.waitForURL(url => url.protocol === 'file:' && /\/capture\.html$/.test(url.pathname));
  await guardMedia(flash, 'audio');
  return flash;
}

async function closeFlash(flash) {
  const closed = flash.waitForEvent('close', { timeout: uiTimeout });
  await Promise.all([closed, flash.keyboard.down('Escape').catch(error => {
    if (!flash.isClosed()) throw error;
  })]);
}

async function flashNotes(profile, projectId) {
  const project = (await library(profile)).find(item => item.id === projectId);
  check(Boolean(project), '未找到隔离环境中的闪念目标项目');
  return (project.annotations || []).filter(note => note.audioPath);
}

async function saveFlash(flash, page, profile, projectId) {
  const previous = new Set((await flashNotes(profile, projectId)).map(note => note.id));
  await flash.locator('#toggle').click();
  await waitStatus(flash, '#status', '录音中');
  await delay(captureMs);
  await flash.locator('#toggle').click();
  await waitStatus(flash, '#status', '已保存到');
  const newNotes = (await flashNotes(profile, projectId)).filter(note => !previous.has(note.id));
  check(newNotes.length === 1 && /^[a-f0-9-]{36}$/i.test(newNotes[0].id) &&
    newNotes[0].text.startsWith('闪念录音'), '目标项目未新增预期的音频笔记');
  const [note] = newNotes;
  const file = await privateFile(path.join(profile, 'captures'), note.audioPath, webmName);
  probeRecording(file, 'audio');

  const selector = '#annotations audio[src="pianke-media://captures/' + note.id + '"]';
  // The Chromium native audio control places its play button at the leading edge.
  await checkPlayback(page, selector, player => player.click({ position: { x: 20, y: 15 } }));
}

async function flashCase(runtime, progress) {
  const profile = path.join(runtime.directory, 'flash-profile');
  await withApp(runtime, profile, async (instance, page) => {
    await page.locator('#projects [data-project="demo"]').click();
    await page.locator('#tab-annotations').click();
    progress('闪念窗口开始、停止、核验并播放音频笔记');
    let flash = await openFlash(instance, page);
    await saveFlash(flash, page, profile, 'demo');

    progress('闪念窗口继续录音并播放新笔记');
    await saveFlash(flash, page, profile, 'demo');

    progress('中断闪念窗口并核验未保存残片');
    const before = (await flashNotes(profile, 'demo')).map(note => note.id);
    const folder = path.join(profile, 'captures');
    const files = (await fs.readdir(folder)).sort();
    await flash.locator('#toggle').click();
    await waitStatus(flash, '#status', '录音中');
    await delay(1100);
    await closeFlash(flash);
    check(JSON.stringify((await flashNotes(profile, 'demo')).map(note => note.id)) === JSON.stringify(before) &&
      JSON.stringify((await fs.readdir(folder)).sort()) === JSON.stringify(files), '中断闪念留下了文件或笔记');

    progress('重新打开闪念窗口、录音并播放');
    flash = await openFlash(instance, page);
    await saveFlash(flash, page, profile, 'demo');
    await closeFlash(flash);
  });
}

async function runCase(name, exercise) {
  let stage = '启动隔离应用';
  console.log('[RUN] ' + name + ' · ' + stage);
  try {
    await exercise(next => {
      stage = next;
      console.log('[RUN] ' + name + ' · ' + stage);
    });
    console.log('[PASS] ' + name);
  } catch (error) {
    console.error('[FAIL] ' + name + ' · ' + stage + ' · ' + reasonFor(error));
    process.exitCode = 1;
  }
}

async function main() {
  console.log('[RUN] 创建隔离配置和固定频率音源');
  const executable = process.env.PIANKE_TEST_EXE;
  check(executable && path.isAbsolute(executable) && (await fs.stat(executable)).isFile(),
    '必须提供指向打包测试程序的绝对 PIANKE_TEST_EXE');
  const dependency = process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  );
  const { _electron: electron } = require(dependency);
  check(Boolean(electron), '找不到 Playwright Electron 驱动');
  const tempBase = await fs.realpath(os.tmpdir());
  const created = await fs.mkdtemp(path.join(tempBase, 'pianke-real-capture-'));
  try {
    const directory = await fs.realpath(created);
    check(samePath(created, directory), '测试临时目录路径异常');
    const tone = await makeTone(directory);
    const runtime = { electron, executable, tone, directory };
    await runCase('合成音源工作区录音', progress => audioCase(runtime, progress));
    await runCase('无声专用窗口录屏', progress => screenCase(runtime, progress));
    await runCase('合成音源闪念录音', progress => flashCase(runtime, progress));
  } finally {
    check(samePath(path.dirname(created), tempBase) &&
      path.basename(created).startsWith('pianke-real-capture-'), '拒绝清理临时目录之外的内容');
    await fs.rm(created, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

main().catch(error => {
  console.error('[FAIL] 初始化或清理 · ' + reasonFor(error));
  process.exitCode = 1;
});
