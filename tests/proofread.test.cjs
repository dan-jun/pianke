'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { proofreadSubtitles, planBatches, readSuggestions, normalize } = require('../proofread.cjs');

const cues = (list) => list.map(([start, end, text], index) => ({ id: 's' + (index + 1), start, end, text }));

test('planBatches splits long subtitle lists into bounded batches', () => {
  const many = Array.from({ length: 95 }, (_, index) => ({ id: 's' + index, start: index, end: index + 1, text: '一句话' }));
  const batches = planBatches(many);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].length, 40);
  assert.equal(batches[2].length, 15);
  assert.equal(batches.flat().length, 95);
});

test('planBatches also respects the character budget', () => {
  const long = Array.from({ length: 6 }, (_, index) => ({ id: 's' + index, start: index, end: index + 1, text: '长'.repeat(3000) }));
  const batches = planBatches(long);
  assert.ok(batches.length > 1, 'Should split on characters too');
  assert.ok(batches.every(batch => batch.length >= 1));
});

test('readSuggestions keeps only the cues that really changed', () => {
  const batch = cues([[0, 1, '这是一个错别子'], [1, 2, '这句没问题'], [2, 3, ' 中文 空格 ']]);
  const items = readSuggestions(JSON.stringify({
    items: [
      { number: 1, text: '这是一个错别字' },
      { number: 2, text: '这句没问题' },
      { number: 3, text: '中文 空格' }
    ]
  }), batch);
  assert.deepEqual(items.map(item => [item.id, item.after]), [['s1', '这是一个错别字']]);
});

test('readSuggestions accepts a fenced JSON answer', () => {
  const batch = cues([[0, 1, '错子']]);
  const items = readSuggestions('```json\n{"items":[{"number":1,"text":"错字"}]}\n```', batch);
  assert.equal(items.length, 1);
  assert.equal(items[0].after, '错字');
});

test('readSuggestions rejects bad answers instead of half-applying them', () => {
  const batch = cues([[0, 1, 'a'], [1, 2, 'b']]);
  assert.throws(() => readSuggestions('不是 JSON', batch), /格式有误/);
  assert.throws(() => readSuggestions(JSON.stringify({ items: 'nope' }), batch), /缺少 items/);
  assert.throws(() => readSuggestions(JSON.stringify({ items: [{ number: 0, text: 'x' }] }), batch), /无效或重复/);
  assert.throws(() => readSuggestions(JSON.stringify({ items: [{ number: 3, text: 'x' }] }), batch), /无效或重复/);
  assert.throws(() => readSuggestions(JSON.stringify({ items: [{ number: 1, text: 'x' }, { number: 1, text: 'y' }] }), batch), /无效或重复/);
  assert.throws(() => readSuggestions(JSON.stringify({ items: [{ number: 1, text: '   ' }] }), batch), /空句子/);
});

test('readSuggestions refuses a batch where the model rewrote most of the lines', () => {
  const batch = cues([[0, 1, 'a'], [1, 2, 'b'], [2, 3, 'c']]);
  const answer = JSON.stringify({ items: [
    { number: 1, text: 'A' }, { number: 2, text: 'B' }, { number: 3, text: 'C' }
  ] });
  assert.throws(() => readSuggestions(answer, batch), /超过「只改错别字」的范围/);
  // 允许两成改动的小批次。
  assert.equal(readSuggestions(answer, batch, { maxChangedRatio: 1 }).length, 3);
});

test('normalize collapses whitespace so spacing-only edits are ignored', () => {
  assert.equal(normalize('  a  b \n c '), 'a b c');
});

test('proofreadSubtitles walks every batch and keeps the id mapping', async () => {
  const segments = cues([[0, 1, '错别子一'], [1, 2, '这句没问题'], [2, 3, '错别子二']]);
  const seen = [];
  const request = async (_url, options) => {
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    seen.push(input.task);
    const items = input.subtitles
      .filter(cue => cue.text.includes('错别子'))
      .map(cue => ({ number: cue.number, text: cue.text.replace('错别子', '错别字') }));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ items }) }) } }] });
  };
  const result = await proofreadSubtitles({ segments }, { key: 'test-key', provider: 'deepseek', request });
  assert.deepEqual(seen, ['校对字幕错别字']);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.items.map(item => [item.id, item.before, item.after]), [
    ['s1', '错别子一', '错别字一'],
    ['s3', '错别子二', '错别字二']
  ]);
});

test('proofreadSubtitles refuses an empty subtitle list', async () => {
  await assert.rejects(() => proofreadSubtitles({ segments: [] }, {}), /请先导入字幕/);
});

test('proofreading sizes JSON-escaped batches and maps changes in later batches', async () => {
  const segments = cues(Array.from({ length: 4 }, (_, i) => [i, i + 1, '错子' + '\\"\n'.repeat(1200)]));
  const batches = [];
  const result = await proofreadSubtitles({ segments }, {
    provider: 'compat', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test',
    request: async (_url, { body }) => {
      const encoded = JSON.parse(body).messages[1].content;
      const { subtitles } = JSON.parse(encoded);
      batches.push({ size: encoded.length, subtitles });
      const items = subtitles.map(({ number, text }) => ({ number, text: text.replace('错子', '错字') }));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ items }) } }] });
    }
  });
  assert.ok(batches.every(batch => batch.size <= 9000));
  assert.deepEqual(batches.map(batch => batch.subtitles.map(cue => cue.number)), [[1], [1], [1], [1]]);
  assert.deepEqual(result.items.map(item => item.id), segments.map(cue => cue.id));
  assert.equal(result.checked, segments.length);
});

test('a cue exceeding the model limit fails explicitly instead of being sampled out of proofreading', async () => {
  const segments = cues([[0, 1, '\\'.repeat(10000)], [1, 2, '正常句子']]);
  await assert.rejects(proofreadSubtitles({ segments }, {
    provider: 'compat', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test',
    request: async () => assert.fail('Oversized cue should fail before dispatch')
  }), /字幕太长/);
});

test('proofreadSubtitles reports progress after each batch', async () => {
  const segments = Array.from({ length: 41 }, (_, index) => ({ id: 's' + index, start: index, end: index + 1, text: '正常句子' }));
  const seen = [];
  const request = async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ items: [] }) }) } }]
  });
  const result = await proofreadSubtitles({ segments }, {
    key: 'test-key', provider: 'deepseek', request,
    onProgress: (done, total) => seen.push([done, total])
  });
  assert.equal(result.batches, 2, '41 句按 40 句一批应分成两批');
  assert.deepEqual(seen, [[1, 2], [2, 2]], '每批结束报一次进度');
});

test('proofreadSubtitles keeps going when the progress callback throws', async () => {
  const segments = Array.from({ length: 41 }, (_, index) => ({ id: 's' + index, start: index, end: index + 1, text: '正常句子' }));
  const request = async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ items: [] }) }) } }]
  });
  const result = await proofreadSubtitles({ segments }, {
    key: 'test-key', provider: 'deepseek', request,
    onProgress: () => { throw new Error('界面挂了'); }
  });
  assert.equal(result.batches, 2);
});
