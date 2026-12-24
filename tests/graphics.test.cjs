'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { blocksFor, renderInfographic, renderChart, clock } = require('../graphics.cjs');

const project = {
  title: '如何照顾<盆栽>',
  segments: [
    { id: 'a', start: 0, end: 10, text: '第一段' },
    { id: 'b', start: 10, end: 20, text: '第二段' },
    { id: 'c', start: 20, end: 30, text: '第三段' }
  ],
  notes: { text: '要点一\n要点二', citations: ['a'] },
  learning: { chapters: [
    { title: '光照', summary: '明亮但避免暴晒', citations: ['a'] },
    { title: '浇水 & 土壤', summary: '先看表土', citations: ['b', 'c'] }
  ] }
};

test('clock prints minutes and hours', () => {
  assert.equal(clock(0), '00:00');
  assert.equal(clock(75), '01:15');
  assert.equal(clock(3725), '01:02:05');
});

test('chapters become blocks with times derived from citations', () => {
  const blocks = blocksFor(project);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks.map(block => [block.title, block.start, block.end]), [
    ['光照', 0, 10],
    ['浇水 & 土壤', 10, 30]
  ]);
});

test('without chapters the timeline is split into even spans', () => {
  const blocks = blocksFor({ segments: project.segments });
  assert.ok(blocks.length >= 1 && blocks.length <= 8);
  assert.equal(blocks[0].start, 0);
  assert.ok(blocks.at(-1).end > 0);
  assert.deepEqual(blocksFor({ segments: [] }), []);
});

test('the long image escapes html and carries notes plus cards', () => {
  const html = renderInfographic(project);
  assert.match(html, /<!doctype html>/);
  assert.match(html, /如何照顾&lt;盆栽&gt;/);
  assert.doesNotMatch(html, /<盆栽>/);
  assert.match(html, /要点一/);
  assert.match(html, /光照/);
  assert.match(html, /由片刻生成/);
  assert.match(html, /3 条字幕/);
});

test('the long image refuses an empty project', () => {
  assert.throws(() => renderInfographic({ title: 'x', segments: [] }), /还没有笔记或字幕/);
});

test('the chart is a valid svg with one bar per block and axis ticks', () => {
  const svg = renderChart(project);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /章节时间轴/);
  assert.equal((svg.match(/<rect /g) || []).length, 3, 'background plus one bar per block');
  assert.match(svg, /fill="#f9a8d4"/);
  assert.match(svg, /00:10/);
  assert.match(svg, /stroke-dasharray="3 3"/);
});

test('the chart refuses a project without subtitles', () => {
  assert.throws(() => renderChart({ title: 'x', segments: [] }), /还没有字幕/);
});
