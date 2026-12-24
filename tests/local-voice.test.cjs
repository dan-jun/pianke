'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { splitLocalNarration } = require('../local-voice.cjs');
const { synthesizePodcast } = require('../podcast.cjs');

const turns = [
  { speaker: 'A', text: '第一位：中文，带引号 “引号” 和 $() ;\n换行。' },
  { speaker: 'B', text: '第二位：这段文字只作为数据。' }
];

function wave(samples) {
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(i % 7 ? 500 : -500, 44 + i * 2);
  return data;
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-voice-unit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, destination: path.join(directory, '讲解 与旁白.wav') };
}

function simulateSpeech(t, work) {
  let task;
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 1); return true; };
    task = Promise.resolve().then(() => work({ child, executable, args, options })).catch(error => {
      child.emit('close', 1);
      throw error;
    });
    task.catch(() => {});
    return child;
  };
  t.after(() => task);
  return spawnProcess;
}

function localOptions(spawnProcess, signal) {
  return {
    signal,
    windowsOptions: { platform: 'win32', spawnProcess },
    socketFactory() { assert.fail('Windows voice must never open a DeepSeek socket'); }
  };
}

test('Windows voice sends exact UTF-8 turns as data and assembles a WAV with per-turn durations', async t => {
  const { directory, destination } = await fixture(t);
  await fs.writeFile(destination, 'old audio');
  const spawnProcess = simulateSpeech(t, async ({ child, executable, args, options }) => {
    assert.equal(path.basename(executable), 'powershell.exe');
    assert.equal(options.windowsHide, true);
    assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /System\.Speech\.Synthesis\.SpeechSynthesizer/);
    assert.match(script, /TwoLetterISOLanguageName -eq 'zh'/);
    assert.match(script, /\$speaker\.Rate = if \(\$isB -and \$voices\.Count -eq 1\) \{ -2 \}/);
    assert.match(script, /\$speaker\.Speak\(\[string\]\$turn\.text\)/);
    const json = await fs.readFile(path.join(options.cwd, 'turns.json'), 'utf8');
    assert.deepEqual(JSON.parse(json), turns);
    assert.ok(!script.includes(turns[0].text));
    assert.equal(await fs.readFile(destination, 'utf8'), 'old audio');
    await fs.writeFile(path.join(options.cwd, '0.wav'), wave(2400));
    await fs.writeFile(path.join(options.cwd, '1.wav'), wave(4800));
    child.stdout.write('ONE_CHINESE_VOICE\r\n');
    child.emit('close', 0);
  });
  const result = await synthesizePodcast({ turns, destination, voice: 'windows' }, localOptions(spawnProcess));
  assert.deepEqual(result, { path: destination, sharedVoice: true, turnDurations: [0.1, 0.2] });
  const output = await fs.readFile(destination);
  assert.equal(output.toString('ascii', 0, 4), 'RIFF');
  assert.equal(output.toString('ascii', 8, 12), 'WAVE');
  assert.ok(output.length >= 14444);
  assert.deepEqual(await fs.readdir(directory), [path.basename(destination)]);
});

test('Windows voice can export one narration turn without reporting a shared voice in a multi-voice system', async t => {
  const { destination } = await fixture(t);
  const spawnProcess = simulateSpeech(t, async ({ child, options }) => {
    await fs.writeFile(path.join(options.cwd, '0.wav'), wave(2400));
    child.stdout.write('MULTIPLE_CHINESE_VOICES\n');
    child.emit('close', 0);
  });
  const result = await synthesizePodcast({ turns: [turns[0]], destination, voice: 'windows' }, localOptions(spawnProcess));
  assert.deepEqual(result, { path: destination, sharedVoice: false, turnDurations: [0.1] });
});

test('local failure, invalid speech output and local cancellation preserve existing audio', async t => {
  const { directory, destination } = await fixture(t);
  await fs.writeFile(destination, 'old audio');
  const input = { turns, destination, voice: 'windows' };
  const unavailable = simulateSpeech(t, ({ child }) => {
    child.stderr.write('NO_CHINESE_VOICE\r\n');
    child.emit('close', 1);
  });
  await assert.rejects(synthesizePodcast(input, localOptions(unavailable)), /未找到可用的中文音色/);
  const truncated = simulateSpeech(t, async ({ child, options }) => {
    await fs.writeFile(path.join(options.cwd, '0.wav'), wave(2400).subarray(0, 50));
    await fs.writeFile(path.join(options.cwd, '1.wav'), wave(2400));
    child.stdout.write('MULTIPLE_CHINESE_VOICES\n');
    child.emit('close', 0);
  });
  await assert.rejects(synthesizePodcast(input, localOptions(truncated)), /WAV 音频无效/);
  const controller = new AbortController();
  let killed = false;
  const slow = simulateSpeech(t, async ({ child, options }) => {
    await fs.writeFile(path.join(options.cwd, '0.wav'), 'partial');
    child.kill = () => {
      killed = true;
      setImmediate(() => child.emit('close', 1));
      return true;
    };
    controller.abort();
  });
  await assert.rejects(synthesizePodcast(input, localOptions(slow, controller.signal)), /已取消/);
  assert.equal(killed, true);
  assert.equal(await fs.readFile(destination, 'utf8'), 'old audio');
  assert.deepEqual(await fs.readdir(directory), [path.basename(destination)]);
});

test('unsupported or canceled requests do not start either voice service', async t => {
  const { directory, destination } = await fixture(t);
  const input = { turns, destination };
  const fail = () => assert.fail('No voice service should start');
  await assert.rejects(synthesizePodcast({ ...input, voice: 'unsupported' }, localOptions(fail)), /不支持/);
  await assert.rejects(synthesizePodcast({ ...input, voice: 'windows' }, {
    ...localOptions(fail), windowsOptions: { platform: 'linux', spawnProcess: fail }
  }), /仅在 Windows 上可用/);
  await assert.rejects(synthesizePodcast({ ...input, voice: 'windows', destination: path.join(directory, 'narration.mp3') },
    localOptions(fail)), /WAV 输出路径/);
  await assert.rejects(synthesizePodcast({ ...input, voice: 'windows' }, localOptions(fail, AbortSignal.abort())), /已取消/);
  await assert.rejects(synthesizePodcast(input, localOptions(fail)), /DeepSeek 密钥/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('local photo narration preserves Chinese text and allocates one card per photo', () => {
  const text = '镜头从一片荷叶开始。\r\n\r\n我们经过浅浅的水面，看见一只翠鸟。最后，晚霞染红了整个湖面和远处的山。';
  const cards = splitLocalNarration(text, 3);
  assert.deepEqual(cards.map(card => card.index), [1, 2, 3]);
  assert.ok(cards.every(card => card.text.length > 0));
  assert.equal(cards.map(card => card.text).join('').replace(/\s/gu, ''), text.replace(/\s/gu, ''));
  assert.throws(() => splitLocalNarration(text, 100), /每张照片都有旁白/);
  assert.throws(() => splitLocalNarration('太短了', 2), /讲稿太短/);
});
