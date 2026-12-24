'use strict';

// 邻接表图的单测：空图/单点/自环/重复边/有向图的弱连通/不存在的点/度数/随机对拍。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGraph } = require('../structures/graph.cjs');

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

test('空图没有连通分量', () => {
  assert.deepEqual(createGraph().components(), []);
});

test('孤立的单点自成一分量', () => {
  const graph = createGraph();
  graph.addNode('x');
  assert.deepEqual(graph.bfs('x'), ['x']);
});

test('自环只算一条边，邻居是自己', () => {
  const graph = createGraph();
  graph.addEdge(1, 1);
  assert.equal(graph.edgeCount(), 1);
  assert.deepEqual(graph.neighbors(1), [1]);
});

test('反向重复边不重复计数', () => {
  const graph = createGraph();
  graph.addEdge(1, 2);
  graph.addEdge(2, 1);
  assert.equal(graph.edgeCount(), 1);
});

test('有向图按弱连通分量分组，BFS 只走顺边', () => {
  const graph = createGraph({ directed: true });
  graph.addEdge(2, 1);
  assert.deepEqual(graph.components(), [[2, 1]]);
  assert.deepEqual(graph.bfs(1), [1]);
});

test('从不存在/没加过的点出发 BFS 返回空数组', () => {
  assert.deepEqual(createGraph().bfs('missing'), []);
});

test('degree 是出度', () => {
  const graph = createGraph();
  graph.addEdge('a', 'b');
  assert.equal(graph.degree('a'), 1);
});

test('随机对拍 250 组：BFS 顺序与手写邻接表一致', () => {
  const random = rng(30);
  for (let round = 0; round < 250; round++) {
    const graph = createGraph();
    const adjacency = Array.from({ length: 12 }, () => []);
    for (let i = 0; i < 12; i++) graph.addNode(i);
    for (let i = 0; i < 30; i++) {
      const a = Math.floor(random() * 12);
      const b = Math.floor(random() * 12);
      graph.addEdge(a, b);
      if (!adjacency[a].includes(b)) adjacency[a].push(b);
      if (!adjacency[b].includes(a)) adjacency[b].push(a);
    }

    // 手写一遍 BFS 当对照。
    const queue = [0];
    const seen = new Set(queue);
    for (let head = 0; head < queue.length; head++) {
      for (const next of adjacency[queue[head]]) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    assert.deepEqual(graph.bfs(0), queue);
  }
});
