'use strict';

// 二叉堆的单测：空堆/单元素/稳定性/建堆/清空/自定义比较器/随机对拍。

const test = require('node:test');
const assert = require('node:assert/strict');
const heap = require('../structures/heap.cjs');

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

test('空堆 pop 返回 undefined 而不是抛错', () => {
  assert.equal(heap.pop(heap.createMinHeap()), undefined);
});

test('单个元素入堆再弹出', () => {
  const h = heap.createMinHeap();
  heap.push(h, 3);
  assert.equal(heap.pop(h), 3);
});

test('优先级相同时保持入堆顺序（稳定）', () => {
  const h = heap.createMinHeap((a, b) => a.p - b.p);
  heap.push(h, { p: 1, id: 1 });
  heap.push(h, { p: 1, id: 2 });
  assert.equal(heap.pop(h).id, 1);
  assert.equal(heap.pop(h).id, 2);
});

test('heapify 一次建堆，堆顶是最小值', () => {
  const h = heap.heapify([3, 1, 2]);
  assert.equal(heap.peek(h), 1);
});

test('clear 之后元素数为 0', () => {
  const h = heap.heapify([1, 2]);
  heap.clear(h);
  assert.equal(heap.size(h), 0);
});

test('pushPop 入堆后立刻弹出最小值', () => {
  const h = heap.heapify([2, 3]);
  assert.equal(heap.pushPop(h, 1), 1);
  assert.equal(heap.peek(h), 2);
});

test('自定义比较器可以当大顶堆用', () => {
  const h = heap.heapify([1, 3, 2], (a, b) => b - a);
  assert.equal(heap.pop(h), 3);
});

test('随机对拍 250 组：弹出顺序与原生 sort 一致', () => {
  const random = rng(10);
  for (let round = 0; round < 250; round++) {
    const values = Array.from({ length: 50 }, () => Math.floor(random() * 20));
    const h = heap.heapify(values);
    const sorted = values.slice().sort((a, b) => a - b);
    const popped = values.map(() => heap.pop(h));
    assert.deepEqual(sorted, popped);
  }
});
