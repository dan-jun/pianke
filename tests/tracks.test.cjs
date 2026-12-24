'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizeLangCode,
  migrateProjectTranslations,
  upsertTranslationTrack,
  setActiveTranslationTrack,
  removeTranslationTrack,
  listTranslationTracks,
  resolveTranslationItems,
  alignImportedTrack,
  upsertCustomSummary,
  removeCustomSummary
} = require('../tracks.cjs');
const { composeDocument, blockOptions } = require('../compose.cjs');

test('normalizeLangCode maps common language labels consistently', () => {
  assert.equal(normalizeLangCode('简体中文'), 'zh');
  assert.equal(normalizeLangCode('English'), 'en');
  assert.equal(normalizeLangCode('日本語'), 'ja');
  assert.equal(normalizeLangCode('繁體中文'), 'zh-TW');
});

test('migrateProjectTranslations preserves legacy translation and enables multi-track switching', () => {
  const legacy = {
    id: 'p1',
    segments: [{ id: 's1', start: 0, end: 2, text: 'Hello' }],
    translation: { language: '中文', items: { s1: '你好' } }
  };
  const migrated = migrateProjectTranslations(legacy);
  assert.equal(migrated.activeTranslationLang, 'zh');
  assert.equal(migrated.translations.zh.items.s1, '你好');
  assert.equal(migrated.translation.items.s1, '你好');

  const withJa = upsertTranslationTrack(migrated, { label: '日本語', items: { s1: 'こんにちは' } });
  assert.equal(withJa.activeTranslationLang, 'ja');
  assert.equal(withJa.translation.language, '日本語');
  assert.equal(listTranslationTracks(withJa).length, 2);
  assert.equal(resolveTranslationItems(withJa, 'zh').s1, '你好');
  assert.equal(resolveTranslationItems(withJa, 'ja').s1, 'こんにちは');

  const switched = setActiveTranslationTrack(withJa, 'zh');
  assert.equal(switched.activeTranslationLang, 'zh');
  assert.equal(switched.translation.items.s1, '你好');

  const removed = removeTranslationTrack(switched, 'zh');
  assert.equal(removed.activeTranslationLang, 'ja');
  assert.equal(listTranslationTracks(removed).length, 1);
});

test('alignImportedTrack aligns external cues by time overlap and nearest fallback', () => {
  const base = [
    { id: 'c1', start: 0, end: 3, text: 'First' },
    { id: 'c2', start: 4, end: 7, text: 'Second' }
  ];
  const incoming = [
    { start: 0.2, end: 2.8, text: '第一句' },
    { start: 4.5, end: 6.9, text: '第二句' }
  ];
  const aligned = alignImportedTrack(base, incoming);
  assert.equal(aligned.matched, 2);
  assert.deepEqual(aligned.items, { c1: '第一句', c2: '第二句' });
});

test('customSummaries CRUD and composeDocument integration', () => {
  let project = {
    id: 'p2',
    title: '线性代数第3课',
    segments: [{ id: 's1', start: 1, end: 4, text: 'Matrix multiplication' }],
    translations: { zh: { lang: 'zh', label: '中文', source: 'translation', items: { s1: '矩阵乘法' } } },
    activeTranslationLang: 'zh',
    notes: { text: '主总结', citations: ['s1'] }
  };
  project = upsertCustomSummary(project, { id: 'cs1', title: '面试题版', prompt: '出面试题', text: 'Q1: 矩阵乘法复杂度？', citations: ['s1'] });
  project = upsertCustomSummary(project, { id: 'cs2', title: '大纲版', prompt: '列大纲', text: '- 矩阵定义', citations: [] });
  assert.equal(project.customSummaries.length, 2);
  assert.equal(project.activeCustomSummaryId, 'cs2');

  const composed = composeDocument(project, {
    blocks: blockOptions({ summary: true, customSummaries: true, transcript: true }),
    customSummaryIds: ['cs1'],
    trackLang: 'zh'
  });
  assert.match(composed.markdown, /## 自定义总结/);
  assert.match(composed.markdown, /面试题版/);
  assert.doesNotMatch(composed.markdown, /大纲版/);
  assert.match(composed.markdown, /矩阵乘法/);

  const afterDel = removeCustomSummary(project, 'cs2');
  assert.equal(afterDel.customSummaries.length, 1);
  assert.equal(afterDel.activeCustomSummaryId, 'cs1');
});
