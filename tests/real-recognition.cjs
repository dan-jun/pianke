'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

// Run all four cases with node tests/real-recognition.cjs, or pass case names to rerun them.
const exec = promisify(execFile);
const windows = process.platform === 'win32';
const demo = path.join(__dirname, '..', 'demo', 'demo.mp4');
const baseUrl = 'http://127.0.0.1:8080/v1';
const speech = '种花时要注意光照。给盆栽浇水之前，先检查土壤是否干燥。平时还要定期检查叶片，及时清理枯叶。';

function report(name, data) {
  console.log(`[${name}] ${typeof data === 'string' ? data : JSON.stringify(data)}`);
}

async function runTool(command, args, timeout, options = {}) {
  try {
    return await exec(command, args, { windowsHide: true, timeout, ...options });
  } catch (error) {
    const detail = error.killed ? `超时（${timeout / 1000} 秒）` : error.stderr?.trim() || error.code || error.message;
    throw new Error(`${path.basename(command)} 执行失败：${detail}`);
  }
}

async function isFile(file) {
  const stat = await fs.stat(file).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  });
  return Boolean(stat?.isFile() && stat.size);
}

async function cachedModel(homes) {
  const roots = homes.flatMap(home => [
    path.join(home, 'pianke-models', 'hub'),
    path.join(home, '.dsh', 'bili-duty', '.hf-cache', 'hub'),
    path.join(home, '.cache', 'huggingface', 'hub')
  ]);
  for (const size of ['small', 'base', 'tiny', 'medium', 'large-v3']) {
    for (const root of roots) {
      const model = path.join(root, `models--Systran--faster-whisper-${size}`);
      const snapshots = path.join(model, 'snapshots');
      const revisions = await fs.readdir(snapshots).catch(error => {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) return [];
        throw error;
      });
      for (const directory of [model, ...revisions.sort().reverse().map(revision => path.join(snapshots, revision))]) {
        const required = ['model.bin', 'config.json', 'tokenizer.json'];
        if ((await Promise.all(required.map(file => isFile(path.join(directory, file))))).every(Boolean)) {
          return { size, directory };
        }
      }
    }
  }
  throw new Error('未找到可用的 faster-whisper 模型缓存，请准备公开的 small 或 base 模型。');
}

const pythonArgs = ['-I', '-B', '-X', 'utf8'];

async function availablePython(homes) {
  const installed = homes.map(home => path.join(home, '.dsh', 'bili-duty', '.venv-asr', 'Scripts', 'python.exe'));
  const failures = [];
  for (const executable of [...installed, 'python.exe']) {
    if (path.isAbsolute(executable) && !await isFile(executable)) continue;
    try {
      await runTool(executable, [...pythonArgs, '-c', 'import faster_whisper'], 25_000);
      return executable;
    } catch (error) {
      failures.push(error.message);
    }
  }
  throw new Error(`需要安装了 faster-whisper 的现有 Python。${failures.join(' | ')}`);
}

async function synthesizeSpeech(wav) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN')
  $voice = $synth.GetInstalledVoices($culture) | Where-Object {
    $_.Enabled -and $_.VoiceInfo.Name -like '*Huihui*'
  } | Select-Object -First 1
  if (-not $voice) { throw 'Microsoft Huihui (zh-CN) SAPI voice is unavailable' }
  $synth.SelectVoice($voice.VoiceInfo.Name)
  $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
    16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)
  $synth.SetOutputToWaveFile($env:PIANKE_TEST_WAV, $format)
  $synth.Speak('${speech}')
} finally {
  $synth.Dispose()
}
`;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  await runTool(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], 30_000, {
    env: { ...process.env, PIANKE_TEST_WAV: wav }
  });
}

async function wavDuration(file) {
  const bytes = await fs.readFile(file);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', 'SAPI 应生成 RIFF WAV');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE', 'SAPI 应生成 RIFF WAV');
  let bytesPerSecond;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    assert.ok(start + length <= bytes.length, 'WAV 数据块不完整');
    if (type === 'fmt ' && length >= 16) bytesPerSecond = bytes.readUInt32LE(start + 8);
    if (type === 'data') {
      assert.ok(bytesPerSecond > 0 && length > 0, 'WAV 缺少有效的音频数据');
      return length / bytesPerSecond;
    }
    offset = start + length + (length % 2);
  }
  assert.fail('WAV 缺少 data 数据块');
}

function semanticText(text) {
  return text.normalize('NFKC').replace(/[^\p{Letter}\p{Number}]/gu, '');
}

function assertCueTimes(cues, duration) {
  assert.ok(cues.length > 0, '应返回至少一条带时间的结果');
  let previous = 0;
  for (const { start, end } of cues) {
    assert.ok(Number.isFinite(start) && Number.isFinite(end) && start >= previous && end > start && end <= duration,
      `时间段 ${start}–${end} 秒应按起点排序并落在 0–${duration} 秒内`);
    previous = start;
  }
}

async function checkTranscribe(name, actualHome) {
  assert.ok(windows, '转写用例需要 Windows System.Speech 和 Huihui');
  const homes = [...new Set([path.resolve(__dirname, '..', '..'), actualHome])];
  const wav = path.resolve('huihui.wav');
  report(name, '使用 Windows SAPI Huihui 合成种花讲解');
  await synthesizeSpeech(wav);
  const duration = await wavDuration(wav);
  const model = await cachedModel(homes);
  const python = await availablePython(homes);
  const { transcribe } = require('../transcribe.cjs');
  report(name, { phase: '本地转写', model: model.size, audioSeconds: duration });
  const cues = await transcribe(wav, {
    python,
    pythonArgs,
    env: { PIANKE_WHISPER_MODEL: model.directory },
    onProgress: progress => report(name, { phase: '转写进度', ...progress })
  });
  report(name, { segments: cues.map(({ start, end, text }) => ({ start, end, text })) });
  const text = semanticText(cues.map(cue => cue.text).join(''));
  assert.match(text, /[浇澆]水/, '转写应提到浇水');
  assert.match(text, /土壤|盆土/, '转写应提到土壤');
  assert.match(text, /光照|[叶葉]片|枯[叶葉]/, '转写还应提到光照或叶片养护');
  assertCueTimes(cues, duration + 0.5);
  assert.ok(cues[0].start <= 2 && cues.at(-1).end >= duration / 2, '时间段应覆盖合成讲解的主要部分');
}

function localRequest(url, options) {
  assert.equal(new URL(url).origin, new URL(baseUrl).origin, '图像识别请求应发送到本机');
  return fetch(url, { ...options, redirect: 'error' });
}

async function visionOptions(name) {
  report(name, `读取 ${baseUrl}/models`);
  const response = await localRequest(`${baseUrl}/models`, { signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, `本地 /models 返回 HTTP ${response.status}`);
  const body = await response.json();
  assert.ok(Array.isArray(body.data), '本地 /models 应返回模型列表');
  const models = body.data.filter(entry => typeof entry?.id === 'string' && entry.id.trim());
  const model = models.find(entry => entry.capabilities?.includes?.('multimodal')) ||
    models.find(entry => /vision|llava|minicpm|[-_.\/]vl(?:\b|\d)/i.test(entry.id)) || models[0];
  assert.ok(model, '本地 /models 未提供可用的模型 ID');
  report(name, { model: model.id });
  return { provider: 'compat', baseUrl, model: model.id, request: localRequest };
}

async function checkOcr(name) {
  const { extractHardSubtitles } = require('../ocr.cjs');
  const options = await visionOptions(name);
  const region = { x: 0.05, y: 0.32, width: 0.65, height: 0.30 };
  const interval = 5;
  const duration = 20;
  report(name, { phase: '裁剪并识别画面文字', region, interval, duration });
  const result = await extractHardSubtitles(demo, { ...options, region, interval, duration });
  report(name, result);
  assert.equal(result.failedFrames, 0, '所有采样画面都应成功请求模型');
  assertCueTimes(result.segments, duration + interval);
  assert.ok(result.segments.some(({ text }) => /[浇澆]水(?:之)?前[检檢]查土壤/.test(semanticText(text))),
    '裁剪区域应识别到标题「浇水前检查土壤」');
}

async function screenshot(name, time) {
  const { ffmpeg } = require('../media-tools.cjs');
  const imagePath = path.resolve(`frame-${time}s.jpg`);
  report(name, { phase: '截图', time, scale: '768:-2' });
  await runTool(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', String(time), '-i', demo,
    '-frames:v', '1', '-vf', 'scale=768:-2', '-q:v', '2', imagePath
  ], 25_000);
  assert.ok(await isFile(imagePath), `FFmpeg 应生成 ${time} 秒的截图`);
  return imagePath;
}

async function checkFrame(name) {
  const { askFrame } = require('../vision.cjs');
  const options = await visionOptions(name);
  const time = 15;
  const imagePath = await screenshot(name, time);
  report(name, '调用单图问答');
  const result = await askFrame({ imagePath, time, question: '这张图上的标题给出了什么养护建议？' }, options);
  report(name, result);
  const text = semanticText(result.text);
  assert.match(text, /[浇澆]水/, '单图答复应提到浇水');
  assert.match(text, /土壤|盆土|泥土/, '单图答复应提到土壤');
  assert.match(text, /[浇澆]水.{0,8}(?:前|先).{0,14}(?:[检檢]查|查看|[确確][认認]|察看|[观觀]察)|(?:先|[检檢]查|查看).{0,24}(?:再|後|后|才).{0,10}[浇澆]水/,
    '单图答复应表达先检查土壤，再浇水');
  assert.deepEqual(result.citations, []);
}

async function checkSummary(name) {
  const { summarizeFrames } = require('../video-vision.cjs');
  const options = await visionOptions(name);
  const frames = [];
  for (const time of [10, 22]) {
    frames.push({ time, path: await screenshot(name, time) });
  }
  report(name, '调用多图概括');
  const result = await summarizeFrames({ frames, prompt: '按出现顺序概括两张画面各自给出的养护建议。' }, options);
  report(name, result);
  const text = semanticText(result.text);
  assert.match(text, /光照|日照|[阳陽]光|日[曬晒]|光[线線]|明亮/, '多图概括应涵盖光照建议');
  assert.match(text, /(?:定期|每[个個]?月|定[时時]|固定).{0,12}(?:[检檢]查|查看|[观觀]察|[检檢][视視]|看看).{0,12}[叶葉](?:片|子)|[叶葉](?:片|子).{0,12}(?:定期|每[个個]?月|定[时時]).{0,12}(?:[检檢]查|查看|[观觀]察|[检檢][视視]|看看)/,
    '多图概括应涵盖定期检查叶片');
  assert.deepEqual(result.citations, []);
}

const cases = new Map([
  ['transcribe', { run: checkTranscribe, timeout: 240_000 }],
  ['ocr', { run: checkOcr, timeout: 510_000 }],
  ['vision', { run: checkFrame, timeout: 160_000 }],
  ['video-vision', { run: checkSummary, timeout: 190_000 }]
]);

function isolatedEnvironment(directory) {
  const systemKeys = ['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT'];
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.includes(key.toUpperCase())));
  return {
    ...system,
    HOME: directory,
    USERPROFILE: directory,
    APPDATA: directory,
    LOCALAPPDATA: directory,
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
    HF_HOME: path.join(directory, 'huggingface'),
    HF_HUB_OFFLINE: '1',
    HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    HF_HUB_DISABLE_TELEMETRY: '1'
  };
}

async function stopProcessTree(child) {
  if (windows) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await runTool(taskkill, ['/PID', String(child.pid), '/T', '/F'], 10_000);
  } else {
    process.kill(-child.pid, 'SIGKILL');
  }
}

async function runCase(name) {
  const { timeout } = cases.get(name);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `pianke-recognition-${name}-`));
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [__filename, '--worker', name, os.homedir()], {
        cwd: directory,
        env: isolatedEnvironment(directory),
        stdio: ['ignore', 'inherit', 'inherit'],
        detached: !windows,
        windowsHide: true
      });
      let terminating;
      const timer = setTimeout(() => {
        report(name, `超过 ${timeout / 1000} 秒，结束本用例进程`);
        terminating = stopProcessTree(child).catch(error => {
          if (child.exitCode === null && child.signalCode === null) {
            report(name, `进程树清理失败：${error.message}`);
            child.kill('SIGKILL');
          }
        });
      }, timeout);
      child.once('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', async (code, signal) => {
        clearTimeout(timer);
        if (terminating) {
          await terminating;
          reject(new Error(`用例超时（${timeout / 1000} 秒）`));
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(`用例退出 ${signal || code}`));
        }
      });
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

async function main(args) {
  if (args[0] === '--worker') {
    const [, name, actualHome] = args;
    try {
      await cases.get(name).run(name, actualHome);
    } catch (error) {
      report(name, `失败原因：${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  const usage = `用法：node tests/real-recognition.cjs [${[...cases.keys()].join(' | ')}]…`;
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    return;
  }
  const selected = args.length ? [...new Set(args)] : [...cases.keys()];
  if (selected.some(name => !cases.has(name))) throw new Error(usage);
  const results = [];
  for (const name of selected) {
    const started = Date.now();
    report(name, { status: 'RUN', timeoutSeconds: cases.get(name).timeout / 1000 });
    let status = 'PASS';
    try {
      await runCase(name);
    } catch (error) {
      status = 'FAIL';
      report(name, error.message);
    }
    const result = { name, status, elapsedSeconds: (Date.now() - started) / 1000 };
    results.push(result);
    report(name, result);
  }
  report('summary', results);
  if (results.some(result => result.status === 'FAIL')) process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
