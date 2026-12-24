'use strict';

// 并查集的单测：空集/单元素/越界/合并/连通性/聚类阈值/随机对拍。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnionFind, clusterByTexts } = require('../structures/union-find.cjs');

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

test('0 个元素没有分组', () => {
  assert.deepEqual(createUnionFind(0).groups(), []);
});

test('传数组时用它的长度', () => {
  assert.deepEqual(createUnionFind([1]).groups(), [[0]]);
});

test('下标越界抛 RangeError', () => {
  assert.throws(() => createUnionFind(1).find(1), RangeError);
});

test('重复合并返回 false，组数递减', () => {
  const uf = createUnionFind(3);
  assert.equal(uf.union(0, 1), true);
  assert.equal(uf.union(1, 0), false);
  assert.equal(uf.count(), 2);
});

test('connected 反映合并结果', () => {
  const uf = createUnionFind(2);
  assert.equal(uf.connected(0, 1), false);
  uf.union(0, 1);
  assert.equal(uf.connected(0, 1), true);
});

test('阈值为 0 时全部并成一组', () => {
  assert.deepEqual(clusterByTexts(['abc', 'xyz'], 0), [[0, 1]]);
});

test('阈值为 1 时只并完全相同的文本', () => {
  assert.deepEqual(clusterByTexts(['abc', 'abc', 'xyz'], 1), [[0, 1], [2]]);
});

test('随机对拍 250 组：与「数组标记重扫」的分组结果一致', () => {
  const random = rng(20);
  for (let round = 0; round < 250; round++) {
    const size = 20;
    const uf = createUnionFind(size);
    const labels = Array.from({ length: size }, (_, i) => i);

    for (let step = 0; step < 30; step++) {
      const a = Math.floor(random() * size);
      const b = Math.floor(random() * size);
      const from = labels[b];
      const to = labels[a];
      uf.union(a, b);
      for (let i = 0; i < size; i++) if (labels[i] === from) labels[i] = to;
    }

    for (let a = 0; a < size; a++) {
      for (let b = 0; b < size; b++) {
        assert.equal(uf.connected(a, b), labels[a] === labels[b]);
      }
    }
  }
});
