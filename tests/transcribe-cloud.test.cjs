'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  preprocessAudio,
  mergeChunkSegments,
  resolveAsrEndpoint,
  transcribeCloud
} = require('../transcribe.cjs');
const { ffmpeg } = require('../media-tools.cjs');

test('resolveAsrEndpoint supports deepseek default, custom baseUrl, and explicit endpoint', () => {
  assert.equal(resolveAsrEndpoint({}), 'https://api.deepseek.com/v1/tools/asr');
  assert.equal(resolveAsrEndpoint({ baseUrl: 'https://api.deepseek.com/v1' }), 'https://api.deepseek.com/v1/tools/asr');
  assert.equal(resolveAsrEndpoint({ baseUrl: 'https://proxy.example.com/v1' }), 'https://proxy.example.com/v1/audio/transcriptions');
  assert.equal(resolveAsrEndpoint({ endpoint: 'https://custom.local/asr' }), 'https://custom.local/asr');
});

test('mergeChunkSegments shifts offsets and drops invalid cues', () => {
  const merged = mergeChunkSegments([
    {
      offsetSeconds: 0,
      segments: [
        { start: 0.5, end: 2.0, text: ' 第一句 ' },
        { start: 2.0, end: 1.0, text: '无效' },
        { start: 3.0, end: 4.0, text: '   ' }
      ]
    },
    {
      offsetSeconds: 110,
      segments: [
        { start: 1.25, end: 3.5, text: '第二分片' }
      ]
    }
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, '第一句');
  assert.equal(merged[0].start, 0.5);
  assert.equal(merged[1].text, '第二分片');
  assert.equal(merged[1].start, 111.25);
  assert.equal(merged[1].end, 113.5);
});

test('preprocessAudio converts media to 16kHz mono mp3', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-pre-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'tone.wav');
  const output = path.join(dir, 'out.mp3');
  const made = spawnSync(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-ac', '2', '-ar', '44100', '-y', input
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);

  const result = await preprocessAudio(input, output);
  const stat = await fs.stat(result);
  assert.ok(stat.size > 100);
});

test('transcribeCloud splits, retries transient 500s, reports progress, and merges timeline', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cloud-asr-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, 'lesson.mp4');
  const c0 = path.join(dir, 'c0.mp3');
  const c1 = path.join(dir, 'c1.mp3');
  await fs.writeFile(media, 'fake-video');
  await fs.writeFile(c0, 'fake-mp3-0');
  await fs.writeFile(c1, 'fake-mp3-1');

  await assert.rejects(transcribeCloud(media, { key: '' }), /先配置 API 密钥/);

  let calls = 0;
  let failedC0Once = false;
  const progress = [];
  const cues = await transcribeCloud(media, {
    key: 'sk-test',
    concurrency: 2,
    splitFn: async () => [
      { file: c0, index: 0, offsetSeconds: 0, duration: 10 },
      { file: c1, index: 1, offsetSeconds: 10, duration: 10 }
    ],
    fetchImpl: async (_url, init) => {
      calls += 1;
      const file = init?.body?.get?.('file');
      const name = file?.name || '';
      if (name === 'c0.mp3' && !failedC0Once) {
        failedC0Once = true;
        return new Response('temporary error', { status: 500 });
      }
      if (name === 'c1.mp3') {
        return new Response(JSON.stringify({ segments: [{ start: 1, end: 3, text: '第二段' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [{ start: 0.5, end: 2.5, text: '第一段' }] }), { status: 200 });
    },
    onProgress: info => progress.push(info)
  });

  assert.equal(calls, 3);
  assert.equal(progress.length, 2);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, '第一段');
  assert.equal(cues[1].text, '第二段');
});

test('a malformed nonempty cloud chunk fails with its interval even when other chunks succeeded', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-asr-malformed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = path.join(dir, 'first.mp3');
  const second = path.join(dir, 'second.mp3');
  await Promise.all([fs.writeFile(media, 'first'), fs.writeFile(second, 'second')]);
  const chunks = [{ file: media, offsetSeconds: 0, duration: 10 }, { file: second, offsetSeconds: 10, duration: 7.5 }];
  const options = {
    key: 'test', concurrency: 1, splitFn: async () => chunks,
    fetchImpl: async (_url, { body }) => Response.json(body.get('file').name === 'first.mp3'
      ? { segments: [{ start: 0, end: 2, text: '正常' }] }
      : { segments: [{ start: 0, end: 2, text: '正常' }, { start: null, end: 4, text: '时间无效' }] })
  };
  await assert.rejects(transcribeCloud(media, options), /分片 2（10–17\.5 秒）失败.*时间无效/);
  const transcribeWithSecondChunk = payload => transcribeCloud(media, {
    ...options, fetchImpl: async (_url, { body }) => Response.json(body.get('file').name === 'first.mp3'
      ? { segments: [{ start: 1, end: 2, text: '正常' }] } : payload)
  });
  for (const payload of [{ text: '有语音' }, { text: '有语音', segments: [] }]) {
    await assert.rejects(transcribeWithSecondChunk(payload), /分片 2（10–17\.5 秒）失败.*不完整.*时间戳/);
  }
  for (const payload of [{ text: '' }, { text: '  ', segments: [] }, { segments: [] }]) {
    const result = await transcribeWithSecondChunk(payload);
    assert.deepEqual(result.map(cue => [cue.start, cue.end, cue.text]), [[1, 2, '正常']]);
  }
});
