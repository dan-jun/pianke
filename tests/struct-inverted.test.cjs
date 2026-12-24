'use strict';

// 倒排索引的单测：空输入/大小写/中文单字与双字组/标题命中/同分排序/limit/随机对拍。

const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../structures/inverted-index.cjs');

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

test('空索引搜不到东西', () => {
  assert.deepEqual(build([]).search('a'), []);
});

test('单文档命中', () => {
  assert.equal(build([{ id: 1, text: 'hello' }]).search('hello')[0].id, 1);
});

test('查询不区分大小写', () => {
  assert.equal(build([{ id: 1, text: 'Hello' }]).search('HELLO').length, 1);
});

test('中文同时产出单字与双字组：两个字=3 个词条', () => {
  const index = build([{ id: 1, text: '字幕' }]);
  assert.equal(index.stats().terms, 3);
  assert.equal(index.search('字幕').length, 1);
});

test('标题命中也能搜到', () => {
  assert.equal(build([{ id: 1, text: '', projectTitle: 'x' }]).search('x').length, 1);
});

test('同分时按 position 升序', () => {
  const index = build([{ id: 1, text: 'a', position: 4 }, { id: 2, text: 'a', position: 1 }]);
  assert.deepEqual(index.search('a').map(item => item.id), [2, 1]);
});

test('limit 限制返回条数', () => {
  const index = build([{ id: 1, text: 'a' }, { id: 2, text: 'a' }]);
  assert.equal(index.search('a', { limit: 1 }).length, 1);
});

test('随机对拍 250 组：与暴力 BM25 的分数和顺序一致', () => {
  const random = rng(40);
  const words = ['aa', 'bb', 'cc'];
  for (let round = 0; round < 250; round++) {
    const docs = Array.from({ length: 20 }, (_, id) => ({
      id,
      text: Array.from({ length: 4 }, () => words[Math.floor(random() * 3)]).join(' ')
    }));
    const index = build(docs);
    const term = words[Math.floor(random() * 3)];

    // 暴力算：每篇文档的词频 f，文档长度都相同（4 个词），所以 norm 恒为 1.2。
    const documentFrequency = docs.filter(doc => doc.text.split(' ').includes(term)).length;
    const expected = docs
      .map(doc => {
        const frequency = doc.text.split(' ').filter(word => word === term).length;
        const idf = Math.log(1 + (docs.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
        return { id: doc.id, score: idf * frequency * 2.2 / (frequency + 1.2) };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.id - b.id);

    const actual = index.search(term);
    assert.deepEqual(actual.map(item => item.id), expected.map(item => item.id));
    actual.forEach((item, i) => assert.ok(Math.abs(item.score - expected[i].score) < 1e-12));
  }
});
