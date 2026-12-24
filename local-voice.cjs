'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Match the PCM format used by the Windows desktop voice in the production renderer.
const SAMPLE_RATE = 22050;
const TIMEOUT_MS = 30 * 60 * 1000;

// Only this fixed program goes on the command line. The script reads UTF-8
// JSON from its private working directory and speaks each turn as plain text.
const SPEECH_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    Add-Type -AssemblyName System.Speech
    $speaker = [System.Speech.Synthesis.SpeechSynthesizer]::new()
} catch {
    [Console]::Error.WriteLine('SPEECH_UNAVAILABLE')
    exit 1
}
$failure = 'SPEECH_VOICE_FAILED'
try {
    $voices = @($speaker.GetInstalledVoices() | Where-Object {
        $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq 'zh'
    } | Sort-Object @{Expression = { if ($_.VoiceInfo.Culture.Name -eq 'zh-CN') { 0 } else { 1 } }}, @{Expression = { $_.VoiceInfo.Name }})
    if ($voices.Count -eq 0) {
        [Console]::Error.WriteLine('NO_CHINESE_VOICE')
        exit 1
    }

    $failure = 'SPEECH_INPUT_FAILED'
    $folder = (Get-Location).ProviderPath
    $utf8 = [System.Text.UTF8Encoding]::new($false, $true)
    $turns = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText((Join-Path $folder 'turns.json'), $utf8))
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(${SAMPLE_RATE}, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $index = 0
    foreach ($turn in $turns) {
        $failure = 'SPEECH_VOICE_FAILED'
        $isB = $turn.speaker -eq 'B'
        $voiceIndex = if ($isB -and $voices.Count -gt 1) { 1 } else { 0 }
        $speaker.SelectVoice($voices[$voiceIndex].VoiceInfo.Name)
        $speaker.Rate = if ($isB -and $voices.Count -eq 1) { -2 } else { 0 }
        $failure = 'SPEECH_OUTPUT_FAILED'
        $speaker.SetOutputToWaveFile((Join-Path $folder "$index.wav"), $format)
        $failure = 'SPEECH_FAILED'
        $speaker.Speak([string]$turn.text)
        $failure = 'SPEECH_OUTPUT_FAILED'
        $speaker.SetOutputToNull()
        $index++
    }
    if ($voices.Count -eq 1) { [Console]::WriteLine('ONE_CHINESE_VOICE') }
    else { [Console]::WriteLine('MULTIPLE_CHINESE_VOICES') }
} catch {
    [Console]::Error.WriteLine($failure)
    exit 1
} finally {
    $speaker.Dispose()
}
`;
const SPEECH_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(SPEECH_SCRIPT, 'utf16le').toString('base64')];
const SPEECH_ERRORS = {
  SPEECH_VOICE_FAILED: 'Windows 系统语音无法枚举或选用中文音色。',
  SPEECH_INPUT_FAILED: 'Windows 离线语音无法读取讲稿。',
  SPEECH_OUTPUT_FAILED: 'Windows 离线语音无法写入 WAV 音频。'
};

function throwIfVoiceCancelled(signal) {
  if (signal?.aborted) throw new Error('语音合成已取消。');
}

function runSpeech(directory, signal, spawnProcess) {
  const executable = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, SPEECH_ARGS, { cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let stopped;
    let launchFailed = false;
    const stop = message => {
      if (stopped) return;
      stopped = message;
      child.kill();
    };
    const abort = () => stop('语音合成已取消。');
    const timer = setTimeout(() => stop('Windows 离线语音合成超时。'), TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-512); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-512); });
    child.once('error', () => { launchFailed = true; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (stopped) return reject(new Error(stopped));
      if (launchFailed || stderr.includes('SPEECH_UNAVAILABLE')) return reject(new Error('无法启动 Windows 系统语音。'));
      if (stderr.includes('NO_CHINESE_VOICE')) return reject(new Error('Windows 系统语音未找到可用的中文音色。请在 Windows 语音设置中添加中文语音。'));
      const failure = Object.keys(SPEECH_ERRORS).find(code => stderr.includes(code));
      if (failure) return reject(new Error(SPEECH_ERRORS[failure]));
      if (code !== 0 || !['ONE_CHINESE_VOICE', 'MULTIPLE_CHINESE_VOICES'].includes(stdout.trim())) {
        return reject(new Error('Windows 离线语音合成失败。'));
      }
      resolve(stdout.trim() === 'ONE_CHINESE_VOICE');
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function waveDuration(file) {
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const { size } = await handle.stat();
    const invalid = () => new Error('Windows 离线语音生成的 WAV 音频无效。');
    if (bytesRead < 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') throw invalid();
    let sampleRate = 0;
    for (let offset = 12; offset + 8 <= bytesRead;) {
      const type = header.toString('ascii', offset, offset + 4);
      const length = header.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (type === 'fmt ' && length >= 16 && start + 16 <= bytesRead) {
        const rate = header.readUInt32LE(start + 4);
        const pcmMono = header.readUInt16LE(start) === 1 && header.readUInt16LE(start + 2) === 1 &&
          header.readUInt16LE(start + 12) === 2 && header.readUInt16LE(start + 14) === 16 &&
          header.readUInt32LE(start + 8) === rate * 2;
        sampleRate = pcmMono ? rate : 0;
      }
      if (type === 'data' && sampleRate && length > 0 && length % 2 === 0 && start + length <= size) {
        return length / (sampleRate * 2);
      }
      offset = start + length + (length % 2);
    }
    throw invalid();
  } finally {
    await handle.close();
  }
}

async function synthesizeWindowsVoice(turns, directory, { signal, spawnProcess = spawn, platform = process.platform } = {}) {
  throwIfVoiceCancelled(signal);
  if (platform !== 'win32') throw new Error('Windows 离线语音仅在 Windows 上可用。');
  await fs.writeFile(path.join(directory, 'turns.json'), JSON.stringify(turns), 'utf8');
  throwIfVoiceCancelled(signal);
  const sharedVoice = await runSpeech(directory, signal, spawnProcess);
  throwIfVoiceCancelled(signal);
  const files = turns.map((_, index) => path.join(directory, index + '.wav'));
  const turnDurations = [];
  for (const file of files) {
    throwIfVoiceCancelled(signal);
    turnDurations.push(await waveDuration(file));
  }
  return { files, sharedVoice, turnDurations };
}

function splitLocalNarration(text, count) {
  const source = typeof text === 'string' ? text.trim() : '';
  if (source.length < 20) throw new Error('讲稿太短，至少 20 个字。');
  if (source.length > 20000) throw new Error('讲稿太长，最多 20000 字。');
  const units = [];
  for (const char of source.replace(/\s+/gu, ' ')) {
    if (char === ' ') units[units.length - 1] += char;
    else units.push(char);
  }
  if (units.length < count) throw new Error('请增加讲稿内容，保证每张照片都有旁白。');
  const cards = [];
  let start = 0;
  for (let index = 0; index < count; index++) {
    const remaining = count - index;
    const average = Math.round((units.length - start) / remaining);
    const preferred = Math.min(start + average, units.length - remaining + 1);
    let end = preferred;
    if (remaining > 1) {
      const radius = Math.floor(average / 4);
      const lower = Math.max(start + 1, preferred - radius);
      const upper = Math.min(preferred + radius, units.length - remaining + 1);
      for (let candidate = lower; candidate <= upper; candidate++) {
        if (/[。！？；、，.!?;, ]$/u.test(units[candidate - 1]) &&
            (end === preferred || Math.abs(candidate - preferred) < Math.abs(end - preferred))) {
          end = candidate;
          if (end === preferred) break;
        }
      }
    }
    cards.push({ index: index + 1, text: units.slice(start, end).join('').trim() });
    start = end;
  }
  return cards;
}

module.exports = { synthesizeWindowsVoice, splitLocalNarration, throwIfVoiceCancelled };
