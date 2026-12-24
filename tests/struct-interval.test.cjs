'use strict';

// 区间索引的单测：空输入/半开区间/重叠取最早/区间查询/输入不可变/随机对拍。

const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../structures/interval-index.cjs');

/** 固定种子的伪随机数（mulberry32），保证测试可复现。 */
function rng(seed) {
  return () => {
    seed |= 0;
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

test('空索引：定位返回 null，区间查询返回空数组', () => {
  const index = build([]);
  assert.equal(index.locate(0), null);
  assert.deepEqual(index.range(0, 1), []);
});

test('半开区间：[start, end) 里命中，右端点不算', () => {
  const index = build([{ start: 1, end: 2 }]);
  assert.equal(index.locate(2), null);
  assert.equal(index.locate(1).start, 1);
});

test('多条重叠时返回起点最早的那条', () => {
  const index = build([{ start: 2, end: 8 }, { start: 0, end: 5 }]);
  assert.equal(index.locate(3).start, 0);
});

test('区间查询结果按起点升序', () => {
  const index = build([{ start: 3, end: 5 }, { start: 1, end: 4 }]);
  assert.deepEqual(index.range(2, 4).map(item => item.start), [1, 3]);
});

test('空区间（a >= b）返回空数组', () => {
  assert.deepEqual(build([{ start: 0, end: 3 }]).range(2, 2), []);
});

test('构建不会改动传入的数组', () => {
  const cues = [{ start: 2, end: 3 }, { start: 1, end: 2 }];
  build(cues);
  assert.equal(cues[0].start, 2);
});

test('entries() 返回副本，改它不影响索引', () => {
  const index = build([{ start: 0, end: 1 }]);
  index.entries().pop();
  assert.equal(index.size(), 1);
});

test('随机对拍 250 组：与暴力扫描结果一致', () => {
  const random = rng(4);
  for (let round = 0; round < 250; round++) {
    const cues = Array.from({ length: 30 }, () => {
      const start = Math.floor(random() * 50);
      return { start, end: start + 1 + Math.floor(random() * 15) };
    });
    const sorted = cues.slice().sort((a, b) => a.start - b.start);
    const index = build(cues);
    const from = random() * 60;
    const to = from + random() * 10;
    assert.equal(index.locate(from), sorted.find(item => item.start <= from && from < item.end) || null);
    assert.deepEqual(
      index.range(from, to),
      sorted.filter(item => item.start < to && item.end > from)
    );
  }
});
