'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractHardSubtitles, mergeRecognized, normalizeRegion, sampleFrames, recognizeFrame, recognizeSamples } = require('../ocr.cjs');
const { createAiHandlers } = require('../ipc/ai-ipc.cjs');
const { ffmpeg, ffprobe } = require('../media-tools.cjs');

const demo = path.join(__dirname, '..', 'demo', 'demo.mp4');
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

function probe(file) {
  const result = spawnSync(ffprobe(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || 'ffprobe failed');
  return JSON.parse(result.stdout).streams[0];
}

function model(text) {
  return { key: 'test', request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text }) } }] }) };
}

test('region defaults to the bottom strip and rejects impossible boxes', () => {
  assert.deepEqual(normalizeRegion(), { x: 0, y: 0.7, width: 1, height: 0.3 });
  assert.deepEqual(normalizeRegion({ x: 0.1, y: 0.2, width: 0.5, height: 0.3 }), { x: 0.1, y: 0.2, width: 0.5, height: 0.3 });
  for (const bad of [{ x: -0.1 }, { y: 1.1 }, { width: 0 }, { height: 0 }, { x: 0.8, width: 0.5 }, { y: 0.9, height: 0.5 }, { width: '1' }]) {
    assert.throws(() => normalizeRegion(bad));
  }
});

test('consecutive identical text becomes one cue and a blank sample ends it', () => {
  const samples = [0, 2, 4, 6, 8, 10].map(time => ({ time }));
  assert.deepEqual(mergeRecognized(samples, ['甲', ' 甲 ', '', '乙', '乙', '乙'], 2), [
    { start: 0, end: 4, text: '甲' },
    { start: 6, end: 12, text: '乙' }
  ]);
  assert.deepEqual(mergeRecognized([{ time: 3 }], ['只有一条'], 2), [{ start: 3, end: 5, text: '只有一条' }]);
  assert.deepEqual(mergeRecognized(samples, ['', '', '', '', '', ''], 2), []);
  assert.throws(() => mergeRecognized(samples, ['甲'], 2), /数量不一致/);
});

test('recognition sends the crop as an image and reads the text back', async () => {
  let captured;
  const options = { key: 'secret', request: async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '  第一行\n\n第二行  ' } ) } }] });
  } };
  assert.equal(await recognizeFrame(png, options), '第一行\n第二行');
  assert.equal(captured.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(captured.body.messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'), true);
  assert.equal(captured.body.response_format.type, 'json_object');
  await assert.rejects(recognizeFrame(png, { key: '' }), /API 密钥/);
  await assert.rejects(recognizeFrame(png, { key: 'k', provider: 'openai' }), /DeepSeek/);
  await assert.rejects(recognizeFrame(Buffer.from('not an image'), { key: 'k' }), /JPEG 或 PNG/);
  await assert.rejects(recognizeFrame(png, { key: 'k', request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{oops' } }] }) }), /格式有误/);
  await assert.rejects(recognizeFrame(png, { key: 'k', request: async () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] }) }), /完整结果/);
  await assert.rejects(recognizeFrame(png, { key: 'k', request: async () => new Response('', { status: 401 }) }), /未通过验证/);
});

test('sampling crops the chosen strip from the real video', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = probe(demo);
  const samples = await sampleFrames(demo, { region: { x: 0, y: 0.75, width: 1, height: 0.25 }, interval: 5, duration: 30, directory: dir });
  assert.ok(samples.length >= 5, 'Expected several samples, got ' + samples.length);
  assert.equal(samples[0].time, 0);
  assert.equal(samples[1].time, 5);
  const frame = probe(samples[0].path);
  assert.equal(frame.width, video.width);
  assert.ok(Math.abs(frame.height - Math.round(video.height * 0.25)) <= 2, frame.height + ' vs ' + video.height);
  await assert.rejects(sampleFrames(demo, { interval: 0.1, duration: 30, directory: dir }), /0.5 到 600/);
  await assert.rejects(sampleFrames(demo, { interval: 1, duration: 30, directory: dir, region: { width: 2 } }), /0 到 1/);
  await assert.rejects(sampleFrames(demo, { interval: 2, duration: 0, directory: dir }), /时长/);
});

test('extracts one cue when every sampled frame carries the same text', async t => {
  let calls = 0;
  const result = await extractHardSubtitles(demo, {
    interval: 5, duration: 20, region: { x: 0, y: 0, width: 1, height: 1 }, key: 'test',
    request: async () => {
      calls += 1;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '同一句字幕' }) } }] });
    }
  });
  assert.ok(result.frames >= 4);
  assert.ok(result.uniqueFrames >= 1 && result.uniqueFrames <= result.frames, 'Deduplication must not invent frames');
  assert.equal(calls, result.uniqueFrames, 'Each distinct frame is recognised exactly once');
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[0].text, '同一句字幕');
  assert.equal(result.segments[0].end, 20);
  await assert.rejects(extractHardSubtitles(demo, { interval: 5, duration: 20, ...model('') }), /没有在选定的区域里识别到文字/);
  await assert.rejects(extractHardSubtitles(demo, { interval: 5, duration: 20, ...model('x'), key: 'k', provider: 'openai' }), /DeepSeek/);
});

test('sampling bounds real ffmpeg output by duration and truncates excess entries with a warning', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-sampling-limit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const options = { interval: 5, duration: 6, directory };
  const samples = await sampleFrames(demo, options);
  assert.deepEqual(samples.map(sample => sample.time), [0, 5]);
  assert.equal((await fs.readdir(directory)).length, samples.length);
  const translated = await recognizeSamples(samples, options.interval, { ...model('示例译文'), translate: true });
  assert.deepEqual(translated.segments, [{ start: 0, end: 6, text: '示例译文' }]);
  const short = await sampleFrames(demo, { ...options, duration: 1, directory: path.join(directory, 'short') });
  assert.deepEqual(short.map(sample => sample.time), [0], 'A clip shorter than the sampling interval keeps its first frame');

  await Promise.all(['f9997.png', 'f9998.png', 'f9999.png'].map(name => fs.writeFile(path.join(directory, name), png)));
  const warnings = [];
  const warn = console.warn;
  console.warn = message => warnings.push(message);
  try {
    assert.equal((await sampleFrames(demo, options)).length, 2);
  } finally {
    console.warn = warn;
  }
  assert.match(warnings[0], /截取至上限 2 张/);
});

test('cropped demo sample matches the frame independently sought at 15 seconds', { timeout: 60_000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-ocr-timing-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const samples = await sampleFrames(demo, {
    region: { x: 0.05, y: 0.32, width: 0.65, height: 0.30 },
    interval: 5, duration: 20, directory
  });
  assert.deepEqual(samples.map(({ time, end }) => [time, end]), [[0, 5], [5, 10], [10, 15], [15, 20]]);
  const expected = spawnSync(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', '15', '-i', demo,
    '-frames:v', '1', '-vf', 'crop=iw*0.65:ih*0.3:iw*0.05:ih*0.32', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'
  ], { maxBuffer: 8 * 1024 * 1024, timeout: 25_000, windowsHide: true });
  assert.equal(expected.status, 0, 'Independent FFmpeg seek should succeed');
  assert.ok(expected.stdout.length > 0, 'Independent FFmpeg seek should produce a PNG');
  assert.ok((await fs.readFile(samples[3].path)).equals(expected.stdout), '15 s sample should contain the exact sought crop');
});

test('OCR accepts a wrapped empty text field, rejects invalid fields, and preserves the length error', async () => {
  const run = (content, finish_reason = 'stop') => recognizeFrame(png, {
    key: 'test', request: async () => Response.json({ choices: [{ finish_reason, message: { content } }] })
  });
  const empty = '示例 {"example":true}\n```JSON\n{"text":""}\n```\n完成';
  assert.equal(await run(empty), '');
  assert.equal(await run('说明 {"other":2} 实际 {"text":"译文"} 结束'), '译文');
  await assert.rejects(run('说明 {"text":null}'), /缺少文字字段/);
  await assert.rejects(run(empty, 'length'), /输出长度上限/);
});

test('partial OCR counts every sample affected by a failed recognition, including duplicates', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-ocr-partial-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const samples = [];
  for (const [index, variant] of [0, 1, 1, 2].entries()) {
    const file = path.join(directory, `sample-${index}.png`);
    await fs.writeFile(file, Buffer.concat([png, Buffer.from([variant])]));
    samples.push({ path: file, time: index * 5 });
  }
  const warnings = t.mock.method(console, 'warn', () => {});
  let calls = 0;
  const result = await recognizeSamples(samples, 5, {
    key: 'test', concurrency: 1, request: async () => {
      calls += 1;
      if (calls === 1) return model('第一句').request();
      if (calls === 2) return new Response('', { status: 500 });
      return model('').request();
    }
  });
  assert.deepEqual(result, {
    segments: [{ start: 0, end: 5, text: '第一句' }],
    frames: 4, uniqueFrames: 3, failedFrames: 2
  });
  assert.equal(warnings.mock.callCount(), 1);
  const [message] = warnings.mock.calls[0].arguments;
  assert.match(message, /2\/4 张失败/);
  assert.match(message, /5 秒.*500.*10 秒.*500/);
});

test('all failed translations preserve existing vision subtitles while genuine empty results are successful', async () => {
  const project = { id: 'project', mediaPath: demo, visionSubs: [{ start: 0, end: 5, text: '旧译文' }] };
  const jobs = new Set();
  const updates = [];
  let fail = true;
  const { translateVision } = createAiHandlers({
    jobs, findProject: () => project, put: update => updates.push(update),
    visionModelSettings: () => ({
      key: 'test', request: async () => fail ? new Response('', { status: 401 }) : model('').request()
    })
  });
  const input = { interval: 5, duration: 6 };
  await assert.rejects(translateVision(project.id, input), /全部.*识别失败.*密钥/);
  assert.equal(updates.length, 0);
  assert.equal(project.visionSubs[0].text, '旧译文');
  assert.equal(jobs.size, 0);

  fail = false;
  const result = await translateVision(project.id, input);
  assert.deepEqual(result.segments, []);
  assert.equal(result.failedFrames, 0);
  assert.deepEqual(updates[0].visionSubs, []);
});

test('renderer reports failed frames and only reports saving when translations are persisted', async () => {
  const renderer = await fs.readFile(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const load = renderer.slice(renderer.indexOf('async function loadVisionSubtitles'), renderer.indexOf('function renderTime'));
  const visionCache = new Map([['project', [{ text: '旧译文' }]]]);
  const savedSegments = [{ text: '新译文' }];
  const results = [
    { segments: [], failedFrames: 2, uniqueFrames: 4 },
    { segments: [], failedFrames: 0, uniqueFrames: 4 },
    { segments: savedSegments, failedFrames: 1, uniqueFrames: 4 }
  ];
  const toasts = [];
  let calls = 0;
  const context = vm.createContext({
    selected: () => ({ id: 'project', media: 'test' }), visionCache, media: { duration: 10 },
    window: { desk: { translateVision: async () => results[calls++] } },
    $: () => null, toast: message => toasts.push(message), renderVisionLine: () => {}
  });
  const loadVisionSubtitles = vm.runInContext(load + '\nloadVisionSubtitles', context);
  await loadVisionSubtitles(true);
  assert.deepEqual(visionCache.get('project'), [{ text: '旧译文' }]);
  assert.match(toasts.at(-1), /2 张画面识别失败/);
  assert.doesNotMatch(toasts.at(-1), /保存/);
  visionCache.clear();
  await loadVisionSubtitles();
  await loadVisionSubtitles();
  assert.deepEqual(visionCache.get('project'), []);
  assert.equal(calls, 2);
  assert.match(toasts.at(-1), /已翻译并保存/);
  assert.match(toasts.at(-1), /0 张画面识别失败/);

  await loadVisionSubtitles(true);
  assert.deepEqual(visionCache.get('project'), savedSegments);
  assert.match(toasts.at(-1), /已翻译并保存/);
  assert.match(toasts.at(-1), /1 张画面识别失败/);
});

test('translation releases the project lock before deferred cleanup finishes and on directory creation failure', async t => {
  const project = { id: 'project', mediaPath: demo };
  const jobs = new Set();
  const { translateVision } = createAiHandlers({
    jobs, findProject: () => project, put: () => {}, visionModelSettings: () => model('')
  });
  const input = { interval: 5, duration: 6 };
  const create = fs.mkdtemp;
  const remove = fs.rm;
  let directory;
  t.after(async () => { if (directory) await remove(directory, { recursive: true, force: true }); });
  try {
    fs.mkdtemp = async () => { throw new Error('create failed'); };
    await assert.rejects(translateVision(project.id, input), /create failed/);
    assert.equal(jobs.size, 0);

    fs.mkdtemp = async prefix => (directory = await create(prefix));
    let signalCleanupStarted;
    let rejectCleanup;
    const cleanupStarted = new Promise(resolve => { signalCleanupStarted = resolve; });
    fs.rm = () => new Promise((_resolve, reject) => {
      rejectCleanup = reject;
      signalCleanupStarted();
    });
    const translation = translateVision(project.id, input);
    try {
      await Promise.race([cleanupStarted, translation]);
      assert.equal(jobs.has(project.id), false);
    } finally {
      rejectCleanup?.(new Error('cleanup failed'));
      await assert.rejects(translation, /cleanup failed/);
    }
    assert.equal(jobs.size, 0);
  } finally {
    fs.mkdtemp = create;
    fs.rm = remove;
  }
});

test('loopback OCR and translation disable thinking and preserve text and image content', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const text = '检查  土壤\nσ²  =  1\n' + '甲'.repeat(420);
  const requests = [];
  const options = {
    provider: 'compat', baseUrl: 'http://127.0.0.1:18080/v1', visionModel: 'test-vision',
    request: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return model(text).request();
    }
  };
  assert.equal(await recognizeFrame(png, options), text);
  assert.equal(await recognizeFrame(png, { ...options, translate: true }), text);
  assert.equal(await recognizeFrame(png, { ...options, baseUrl: 'https://visual.example.invalid/v1', key: 'test' }), text);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [360_000, 360_000, 120_000]);
  for (const { url, init, body } of requests.slice(0, 2)) {
    assert.equal(url, 'http://127.0.0.1:18080/v1/chat/completions');
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.model, 'test-vision');
    assert.equal(body.messages[1].content[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);
  }
  assert.match(requests[0].body.messages[0].content, /逐字抄录/);
  assert.match(requests[1].body.messages[0].content, /翻译成简体中文.*公式和符号/);
  assert.equal(requests[2].body.chat_template_kwargs, undefined);
  assert.equal(requests[2].init.redirect, undefined);
});

test('OCR reports an abort during the response body as a timeout', async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const request = async () => ({
    ok: true,
    async json() {
      controller.abort(new DOMException('timeout', 'TimeoutError'));
      throw new DOMException('aborted', 'AbortError');
    }
  });
  await assert.rejects(recognizeFrame(png, { ...model(''), request }), /模型请求超时/);
});
