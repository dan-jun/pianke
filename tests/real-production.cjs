'use strict';

// Run directly with Node. The only online input is the two synthetic lines below.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createProduction } = require('../production.cjs');

const exec = promisify(execFile);
const sample = [
  { id: 'demo-pot-1', text: '窗台上放着一盆薄荷。', title: '窗台上的薄荷', narration: '薄荷盆栽放在窗台左边。' },
  { id: 'demo-pot-2', text: '桌上放着一盆罗勒。', title: '浇水后的罗勒', narration: '罗勒盆栽浇水后托盘没有积水。' }
];
const edgeVoice = 'zh-CN-XiaoxiaoNeural';
const offlineVoice = 'Microsoft Huihui Desktop';
const tempPrefix = 'pianke-real-production-';
const requestTimeout = 15_000;
const renderTimeout = 120_000;
const pollInterval = 250;

function progress(message) {
  console.log(`[real-production] ${message}`);
}

function short(message) {
  return String(message || '').trim().replace(/\s+/g, ' ').slice(-650);
}

function timed(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${ms / 1000} 秒`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function pollJob(client, initial, ms) {
  const start = Date.now();
  let nextReport = 10_000;
  let job = initial;
  while (job.status === 'running') {
    const remaining = ms - (Date.now() - start);
    if (remaining <= 0) break;
    await delay(Math.min(pollInterval, remaining));
    job = await timed(client.job(initial.id), requestTimeout, `查询 ${initial.action}`);
    const elapsed = Date.now() - start;
    if (job.status === 'running' && elapsed >= nextReport) {
      progress(`${job.action} 运行中（${Math.floor(elapsed / 1000)} 秒）`);
      nextReport = elapsed + 10_000;
    }
  }
  return job;
}

function requireDone(job) {
  const diagnostic = short(job.logs.join(' '));
  assert.equal(job.status, 'done', `${job.action} ${job.status}（退出码 ${job.returncode}）${diagnostic ? ` ${diagnostic}` : ''}`);
  assert.equal(job.returncode, 0);
}

async function command(file, args, cwd, label, timeout = 20_000) {
  try {
    return (await exec(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 1024 * 1024 })).stdout;
  } catch (error) {
    const diagnostic = short(error.stderr || error.code || error.message);
    throw new Error(`${label} ${error.killed ? '超时' : '失败'}（${diagnostic}）`);
  }
}

function readJson(file) {
  return fs.readFile(file, 'utf8').then(JSON.parse);
}

function pageStem(index) {
  return `p${String(index + 1).padStart(3, '0')}`;
}

async function probe(file, ffprobe, cwd) {
  const raw = await command(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,duration,width,height,channels',
    '-of', 'json', file
  ], cwd, `ffprobe ${path.basename(file)}`);
  const result = JSON.parse(raw);
  result.duration = Number(result.format?.duration);
  assert.ok(Number.isFinite(result.duration) && result.duration > 0, `${path.basename(file)} 缺少有效时长`);
  return result;
}

async function audioCacheReady(build, pages) {
  const ready = await Promise.all(pages.map(async (_, index) => {
    const stem = path.join(build, 'audio', pageStem(index));
    try {
      const [audio, marks, hash] = await Promise.all([
        fs.stat(`${stem}.mp3`), fs.stat(`${stem}.words.txt`), fs.readFile(`${stem}.hash`, 'utf8')
      ]);
      return audio.isFile() && audio.size > 2000 && marks.isFile() && /^[a-f0-9]{40}$/.test(hash.trim());
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }));
  return ready.every(Boolean);
}

async function seedOfflineVoice(build, pages, tools) {
  assert.equal(process.platform, 'win32', 'Windows 系统中文语音回退仅在 Windows 上可用');
  const audioDir = path.join(build, 'audio');
  await fs.mkdir(audioDir, { recursive: true });
  const input = pages.map((page, index) => ({ stem: pageStem(index), text: page.narration }));
  await fs.writeFile(path.join(audioDir, 'offline-input.json'), JSON.stringify(input), 'utf8');

  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Speech
    $folder = (Get-Location).ProviderPath
    $rows = [IO.File]::ReadAllText((Join-Path $folder 'offline-input.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
      $speaker.SelectVoice('${offlineVoice}')
      if ($speaker.Voice.Name -ne '${offlineVoice}' -or $speaker.Voice.Culture.Name -ne 'zh-CN') {
        throw 'Requested zh-CN System.Speech voice is unavailable'
      }
      foreach ($page in $rows) {
        $speaker.SetOutputToWaveFile((Join-Path $folder ($page.stem + '.wav')))
        $speaker.Speak([string] $page.text)
        $speaker.SetOutputToNull()
      }
      Write-Output $speaker.Voice.Name
    } finally {
      $speaker.Dispose()
    }
  `;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const actualVoice = await command(tools.powershell, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded
  ], audioDir, 'Windows System.Speech', 40_000);
  assert.equal(actualVoice.trim(), offlineVoice);

  const hashes = [];
  for (const page of input) {
    const stem = path.join(audioDir, page.stem);
    const mp3 = `${stem}.mp3`;
    await command(tools.ffmpeg, [
      '-nostdin', '-v', 'error', '-y', '-i', `${stem}.wav`, '-c:a', 'libmp3lame', '-b:a', '96k', mp3
    ], audioDir, `转换 ${page.stem} 配音`);
    const result = await probe(mp3, tools.ffprobe, audioDir);
    assert.ok(result.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'mp3'));
    assert.ok((await fs.stat(mp3)).size > 2000, `${page.stem} 配音太短，制作工具不会使用缓存`);
    // Each page has one short sentence. Its measured duration is the subtitle timing bound.
    await fs.writeFile(`${stem}.words.txt`, `0.000\t${result.duration.toFixed(3)}\t${page.text}\n`, 'utf8');
    // The renderer seeds its own cache hash. Discard any hash left by the online attempt.
    await fs.rm(`${stem}.hash`, { force: true });
    hashes.push(await digest(mp3));
  }
  return hashes;
}

function digest(file) {
  return fs.readFile(file).then(bytes => createHash('sha256').update(bytes).digest('hex'));
}

async function checkExport(build, pages, tools, root, offlineHashes) {
  const source = path.join(build, 'final_hardsub.mp4');
  const exported = path.join(root, 'pot-demo.mp4');
  await fs.copyFile(source, exported);
  const [sourceHash, exportHash, media, report, subtitles] = await Promise.all([
    digest(source), digest(exported), probe(exported, tools.ffprobe, root),
    readJson(path.join(build, 'build-report.json')), fs.readFile(path.join(build, 'subs.srt'), 'utf8')
  ]);
  assert.equal(exportHash, sourceHash, '导出文件内容必须与渲染产物相同');
  const video = media.streams.find(stream => stream.codec_type === 'video');
  const audio = media.streams.find(stream => stream.codec_type === 'audio');
  assert.ok(video && video.codec_name === 'h264' && video.width > 0 && video.height > 0, '导出缺少有效 H.264 画面');
  assert.ok(audio && audio.codec_name === 'aac' && audio.channels > 0, '导出缺少有效 AAC 音轨');
  for (const stream of [video, audio]) {
    assert.ok(Math.abs(Number(stream.duration) - media.duration) <= 0.3, `${stream.codec_type} 轨时长偏差超过 0.3 秒`);
  }
  assert.equal(report.pages, pages.length);
  assert.equal(report.segments.length, pages.length);
  assert.ok(report.segments.every(segment => segment.ok) && report.drift <= 0.3, '渲染报告的分段或拼接时长超限');
  assert.ok(Math.abs(report.actual_total - media.duration) <= 0.3, '导出时长与渲染报告的总时长相差超过 0.3 秒');
  const audioHashes = [];
  const slideHashes = [];
  for (const [index, page] of pages.entries()) {
    const stem = pageStem(index);
    const mp3 = path.join(build, 'audio', `${stem}.mp3`);
    const spoken = await probe(mp3, tools.ffprobe, root);
    assert.ok(spoken.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'mp3'));
    assert.ok(Math.abs(report.audio_durations[index] - spoken.duration) <= 0.02, `${stem} 音频时长与报告不一致`);
    assert.ok(subtitles.includes(page.narration), `导出字幕缺少 ${stem} 的编辑后旁白`);
    audioHashes.push(await digest(mp3));
    slideHashes.push(await digest(path.join(build, 'slides', `${stem}.png`)));
  }
  assert.equal(new Set(audioHashes).size, pages.length, '每场旁白应有独立音频');
  assert.equal(new Set(slideHashes).size, pages.length, '每场应有独立画面');
  if (offlineHashes) assert.deepEqual(audioHashes, offlineHashes, '重试渲染必须使用刚生成的 Windows 配音缓存');
  const voice = offlineHashes ? `Windows System.Speech ${offlineVoice}` : `在线 Microsoft Edge ${edgeVoice}`;
  progress(`导出通过（${media.duration.toFixed(2)} 秒，${video.width}×${video.height} H.264 / AAC，${pages.length} 场，配音 ${voice}）`);
}

function installIsolatedEnvironment(root, tools) {
  const hostVariables = ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'PATH'];
  const env = Object.fromEntries(hostVariables.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  const toolDirs = [tools.ffmpeg, tools.ffprobe].filter(path.isAbsolute).map(file => path.dirname(file));
  env.PATH = [...new Set([...toolDirs, env.PATH].filter(Boolean))].join(path.delimiter);
  Object.assign(env, {
    USERPROFILE: root,
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    TMP: path.join(root, 'tmp'),
    TEMP: path.join(root, 'tmp'),
    TMPDIR: path.join(root, 'tmp'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    MPLCONFIGDIR: path.join(root, 'matplotlib'),
    PYTHONNOUSERSITE: '1',
    PYTHONUTF8: '1',
    FFMPEG: tools.ffmpeg,
    FFPROBE: tools.ffprobe,
    TTS_PROVIDER: 'edge',
    TTS_VOICE: edgeVoice,
    TTS_SPACING: '5',
    VF_H: '720'
  });
  process.env = env;
  return Promise.all([env.APPDATA, env.LOCALAPPDATA, env.TEMP].map(dir => fs.mkdir(dir)));
}

async function run() {
  const originalEnv = process.env;
  const originalCwd = process.cwd();
  const local = process.env.LOCALAPPDATA;
  const selectedPython = process.env.PIANKE_PYTHON?.trim();
  const python = selectedPython || (local && path.join(local, 'Pianke', 'production-python', 'Scripts', 'python.exe'));
  assert.ok(python, '设置 PIANKE_PYTHON 或使用 Windows 的 Pianke 制作虚拟环境');
  const onlineTimeout = Number(process.env.PIANKE_PRODUCTION_ONLINE_TIMEOUT_MS || 60_000);
  assert.ok(Number.isInteger(onlineTimeout) && onlineTimeout >= 10_000 && onlineTimeout <= 300_000,
    'PIANKE_PRODUCTION_ONLINE_TIMEOUT_MS 必须在 10000 至 300000 之间');
  const tools = {
    ffmpeg: process.env.PIANKE_FFMPEG?.trim() || 'ffmpeg',
    ffprobe: process.env.PIANKE_FFPROBE?.trim() || 'ffprobe',
    powershell: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  };
  const temp = await fs.realpath(os.tmpdir());
  const root = path.resolve(await fs.mkdtemp(path.join(temp, tempPrefix)));
  assert.equal(path.dirname(root), path.resolve(temp));
  assert.ok(path.basename(root).startsWith(tempPrefix));

  let client;
  let activeJob;
  async function start(project, action) {
    activeJob = await timed(client.start(project, action), requestTimeout, `启动 ${action}`);
    return activeJob;
  }

  async function wait(ms) {
    const result = await pollJob(client, activeJob, ms);
    if (result.status !== 'running') activeJob = null;
    return result;
  }

  async function cancel() {
    const accepted = await timed(client.cancel(activeJob.id), requestTimeout, '取消制作任务');
    const result = await wait(requestTimeout);
    assert.notEqual(result.status, 'running', '取消后仍在运行');
    if (accepted) {
      assert.equal(result.status, 'cancelled');
      assert.equal(result.cancelRequested, true);
    }
    return { accepted, result };
  }

  try {
    await installIsolatedEnvironment(root, tools);
    process.chdir(root);
    client = createProduction(root, { python });
    const modes = await timed(client.modes(), requestTimeout, '启动制作服务');
    assert.ok(modes.modes.some(mode => mode.id === 'remix'));
    assert.ok(modes.dependencies.ready, `缺少制作依赖 ${modes.dependencies.missing.join(', ')}`);
    assert.deepEqual(await timed(client.list(), requestTimeout, '检查临时库'), []);

    progress('创建盆栽制作稿并编辑两场中文旁白');
    const draft = await timed(client.create({
      mode: 'remix', title: '窗台盆栽演示', segments: sample.map(({ id, text }) => ({ id, text }))
    }), requestTimeout, '创建草稿');
    assert.deepEqual(draft.spec.pages.map(page => page.narration), sample.map(page => page.text));
    assert.deepEqual(draft.spec.pages.map(page => page.citations), sample.map(page => [page.id]));
    const edits = draft.spec.pages.map((page, index) => ({
      ...page, title: sample[index].title, narration: sample[index].narration, items: [sample[index].narration]
    }));
    const saved = await timed(client.save(draft.id, { ...draft.spec, pages: edits }), requestTimeout, '保存旁白');
    const version = await timed(client.clone(saved.id), requestTimeout, '创建脚本版本');
    assert.notEqual(version.id, saved.id);
    assert.equal(version.spec.topic, version.id);
    assert.equal(version.hasStoryboard, false);
    assert.deepEqual(version.spec.pages, edits);
    for (const id of [saved.id, version.id]) {
      const reopened = await timed(client.read(id), requestTimeout, '重新读取脚本版本');
      assert.deepEqual(reopened.spec.pages, edits);
    }
    const listed = await timed(client.list(), requestTimeout, '读取版本列表');
    assert.deepEqual(new Set(listed.map(project => project.id)), new Set([saved.id, version.id]));
    assert.match(version.id, /^[a-z0-9-]+$/);

    progress('生成分镜并核对生成文件');
    await start(version.id, 'generate');
    requireDone(await wait(requestTimeout));
    const generated = await timed(client.read(version.id), requestTimeout, '读取生成版本');
    assert.equal(generated.hasStoryboard, true);
    const project = path.join(root, 'production', 'projects', version.id);
    const build = path.join(project, 'build');
    const storyboard = await readJson(path.join(project, 'storyboard.json'));
    assert.equal(storyboard.topic, version.id);
    const pages = storyboard.parts.flatMap(part => part.pages);
    assert.deepEqual(pages.map(({ id, title, narration, visual }) => ({ id, title, narration, items: visual.items })),
      edits.map(({ id, title, narration, items }) => ({ id, title, narration, items })));
    const scene = await fs.readFile(path.join(root, 'production', 'runtime', 'production', 'scenes', `gen_${version.id}.py`), 'utf8');
    assert.match(scene, /^class P01\(/m);
    assert.match(scene, /^class P02\(/m);
    await assert.rejects(timed(client.start(version.id, 'generate'), requestTimeout, '重复生成检查'), /避免覆盖/);

    progress('启动真实渲染并立即取消');
    assert.equal((await start(version.id, 'render')).status, 'running');
    const cancelled = await cancel();
    assert.equal(cancelled.accepted, true, '渲染取消请求没有被接收');
    assert.equal((await timed(client.read(version.id), requestTimeout, '检查取消后状态')).hasVideo, false);
    progress('取消已确认，当前版本可以重试');

    progress(`尝试在线配音 ${edgeVoice} 并渲染（限 ${onlineTimeout / 1000} 秒）`);
    let offlineHashes;
    await start(version.id, 'render');
    let rendered = await wait(onlineTimeout);
    let onlineFailure;
    if (rendered.status === 'running') {
      if (await audioCacheReady(build, pages)) {
        progress('在线配音已生成，继续等待编码完成');
        rendered = await wait(renderTimeout);
      } else {
        const stopped = await cancel();
        rendered = stopped.result;
        if (rendered.status === 'cancelled') onlineFailure = `在线配音阶段超过 ${onlineTimeout / 1000} 秒，已取消任务`;
      }
    }
    if (rendered.status === 'failed' && /TTS failed after \d+ attempts/i.test(rendered.logs.join(' '))) {
      onlineFailure = short(rendered.logs.join(' '));
    }
    if (onlineFailure) {
      progress(`在线配音未完成（${onlineFailure}）`);
      offlineHashes = await seedOfflineVoice(build, pages, tools);
      progress(`使用 Windows System.Speech ${offlineVoice} 的两段配音缓存重新渲染（字幕使用整句时长）`);
      await start(version.id, 'render');
      rendered = await wait(renderTimeout);
    }
    requireDone(rendered);
    const complete = await timed(client.read(version.id), requestTimeout, '读取成片状态');
    assert.equal(complete.stage, 'rendered');
    assert.equal(complete.hasVideo, true);
    assert.equal((await timed(client.read(saved.id), requestTimeout, '检查原脚本版本')).hasStoryboard, false);
    await checkExport(build, pages, tools, root, offlineHashes);
  } finally {
    try {
      if (client) {
        try {
          if (activeJob) await cancel();
        } finally {
          client.close();
          await timed((async () => {
            while (!client.isClosed()) await delay(50, undefined, { ref: false });
          })(), requestTimeout, '关闭制作服务');
        }
      }
    } finally {
      process.chdir(originalCwd);
      process.env = originalEnv;
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      progress('已清理临时制作库及导出样片');
    }
  }
}

run().catch(error => {
  console.error(`[real-production] 失败 ${short(error.message)}`);
  process.exitCode = 1;
});
