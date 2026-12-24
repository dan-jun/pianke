'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { subtitleCoverage } = require('../quality.cjs');

const cue = (start, end) => ({ start, end, text: 'x' });

test('a fully covered timeline has no warning', () => {
  const result = subtitleCoverage([cue(0, 30), cue(30, 100)], 100);
  assert.equal(result.warning, '');
  assert.equal(Math.round(result.coverage * 100), 100);
  assert.equal(result.missingTail, 0);
});

test('a missing tail longer than a minute is reported', () => {
  const result = subtitleCoverage([cue(0, 30), cue(30, 60)], 200);
  assert.match(result.warning, /字幕可能不完整/);
  assert.match(result.warning, /结尾差 140 秒/);
  assert.ok(result.coverage < 0.4);
});

test('sparse coverage is reported even when the tail is fine', () => {
  const result = subtitleCoverage([cue(0, 30), cue(90, 100)], 100);
  assert.match(result.warning, /覆盖 40%/);
  assert.doesNotMatch(result.warning, /结尾差/);
  assert.equal(result.missingTail, 0);
});

test('short videos tolerate a 60 second tail rule correctly', () => {
  assert.equal(subtitleCoverage([cue(0, 9)], 10).warning, '');
  assert.match(subtitleCoverage([cue(0, 9)], 80).warning, /结尾差 71 秒/);
});

test('empty, invalid and unknown durations are handled without throwing', () => {
  assert.deepEqual(subtitleCoverage([], 100), { ok: false, warning: '', coverage: null, missingTail: null, reason: '没有字幕' });
  const unknown = subtitleCoverage([cue(0, 5)], 0);
  assert.equal(unknown.ok, true);
  assert.equal(unknown.warning, '');
  assert.equal(unknown.coverage, null);
  const messy = subtitleCoverage([null, { start: 'x' }, cue(10, 20)], 20);
  assert.equal(messy.ok, true);
  assert.match(messy.warning, /覆盖 50%/, 'Malformed cues are skipped, not fatal');
  assert.equal(Math.round(messy.coverage * 100), 50);
});
