'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { splitNarration, secondsFor } = require('../photostory.cjs');

function options(content) {
  return { provider: 'deepseek', key: 'k', request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }) };
}

test('reading time is bounded and proportional', () => {
  assert.equal(secondsFor('短'), 2.5);
  assert.equal(secondsFor('一'.repeat(45)), 10);
  assert.equal(secondsFor('一'.repeat(400)), 30);
});

test('narration must cover every photo', async () => {
  const cards = await splitNarration({ text: '第一段内容足够长，讲了出发前的准备。\n\n第二段内容足够长，讲了路上的见闻。', count: 2 },
    options(JSON.stringify({ cards: [{ index: 1, text: '出发前的准备' }, { index: 2, text: '路上的见闻' }] })));
  assert.deepEqual(cards.map(card => card.text), ['出发前的准备', '路上的见闻']);
  await assert.rejects(splitNarration({ text: '这是足够长的一段文字内容，用来测试照片旁白的分配逻辑是否健壮。', count: 2 }, options(JSON.stringify({ cards: [{ index: 1, text: '只有一条' }] }))), /条数与照片不符/);
  await assert.rejects(splitNarration({ text: '这是足够长的一段文字内容，用来测试照片旁白的分配逻辑是否健壮。', count: 1 }, options('not json')), /格式有误/);
  await assert.rejects(splitNarration({ text: '短', count: 1 }, options('{}')), /讲稿太短/);
  await assert.rejects(splitNarration({ text: '这是足够长的一段文字内容，用来测试照片旁白的分配逻辑是否健壮。', count: 0 }, options('{}')), /照片数量/);
});

test('narration tolerates thinking blocks, leading prose and unescaped LaTeX backslashes', async () => {
  const raw = '<think>拆分思考</think>\n以下是旁白：\n```json\n{"cards":[{"index":1,"text":"这里展示了公式 $\\alpha + \\sigma$ 与梯度下降"},{"index":2,"text":"再看积分 $\\int_0^1 x dx$ 的几何含义"}]}\n```';
  const cards = await splitNarration(
    { text: '第一段讲解公式推导与方差变化规律。\n\n第二段讲解积分面积与几何直觉。', count: 2 },
    options(raw)
  );
  assert.equal(cards.length, 2);
  assert.match(cards[0].text, /\\alpha/);
  assert.match(cards[1].text, /\\int_0\^1/);
});
