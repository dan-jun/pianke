'use strict';

// 说话人解析与分组：只认字幕里自带的标记（A: / 主持人： / [说话人]）。
const assert = require('node:assert/strict');
const test = require('node:test');

const { parseSpeaker, groupBySpeaker } = require('../speakers.cjs');

test('parseSpeaker 认英文标签、中文标签和方括号标签', () => {
  assert.deepEqual(parseSpeaker('A: 这是第一句'), { speaker: 'A', text: '这是第一句' });
  assert.deepEqual(parseSpeaker('主持人：欢迎来到本期节目'), { speaker: '主持人', text: '欢迎来到本期节目' });
  assert.deepEqual(parseSpeaker('[嘉宾] 我先说两句'), { speaker: '嘉宾', text: '我先说两句' });
});

test('parseSpeaker 不把网址当成说话人', () => {
  assert.deepEqual(parseSpeaker('https://example.com/a'), { speaker: '', text: 'https://example.com/a' });
  assert.deepEqual(parseSpeaker('没有标记的一句话'), { speaker: '', text: '没有标记的一句话' });
});

test('groupBySpeaker 把相邻同一说话人合并成一轮', () => {
  const segments = [
    { id: 's1', start: 0, end: 2, text: 'A: 大家好' },
    { id: 's2', start: 2, end: 4, text: 'A: 今天讲线性代数' },
    { id: 's3', start: 4, end: 6, text: 'B: 我想问个问题' },
    { id: 's4', start: 6, end: 8, text: '没有前缀的一句' }
  ];
  const result = groupBySpeaker(segments);
  assert.equal(result.hasLabels, true);
  assert.equal(result.labelled, 3);
  assert.equal(result.turns.length, 2);
  assert.equal(result.turns[0].speaker, 'A');
  assert.equal(result.turns[0].cues.length, 2);
  assert.equal(result.turns[0].cues[0].text, '大家好');
  assert.equal(result.turns[1].speaker, 'B');
  assert.equal(result.turns[1].cues.length, 2, '没有前缀的句子挂在前一轮');
});

test('groupBySpeaker 没有标记时如实报告', () => {
  const result = groupBySpeaker([
    { id: 's1', start: 0, end: 2, text: '第一句' },
    { id: 's2', start: 2, end: 4, text: '第二句' }
  ]);
  assert.equal(result.hasLabels, false);
  assert.equal(result.labelled, 0);
  assert.equal(result.turns.length, 1);
  assert.equal(result.turns[0].speaker, '');
});
