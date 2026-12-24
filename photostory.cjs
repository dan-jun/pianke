'use strict';

const content = require('./content.cjs');

// A photo story is a written script spread across the photos: the model splits
// the user's text into one line per photo, then the renderer lays them out.
async function splitNarration({ text, count } = {}, options = {}) {
  const source = typeof text === 'string' ? text.trim() : '';
  const total = Number(count);
  if (!Number.isInteger(total) || total < 1 || total > 30) throw new Error('照片数量需在 1 到 30 张之间。');
  if (source.length < 20) throw new Error('讲稿太短，至少 20 个字。');
  if (source.length > 20000) throw new Error('讲稿太长，最多 20000 字。');
  const segments = source.split(/\n{2,}/).map(part => part.trim()).filter(Boolean)
    .map((part, index) => ({ id: 'p' + (index + 1), start: index, end: index + 1, text: part }));
  const prompt = `把这段文字平均分配到 ${total} 张照片上，每张照片配一句 25 到 60 字的口播旁白，` +
    '保持原文顺序与信息，不要编造，第一人称讲述。' +
    `返回 JSON 对象 {"cards":[{"index":1,"text":"旁白"}]}，index 从 1 到 ${total}，共 ${total} 条，` +
    '将该对象序列化为字符串放入外层响应的 text 字段。';
  return content.generate({ segments, prompt, question: '把文字分配到照片上', structured: true }, options)
    .then(result => {
      const parsed = content.parseModelJson(result?.text, ['cards']);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('旁白格式有误，请重新生成。');
      }
      const cards = Array.isArray(parsed.cards) ? parsed.cards : [];
      if (cards.length !== total) throw new Error(`旁白条数与照片不符（需要 ${total} 条，得到 ${cards.length} 条）。`);
      return cards.map((card, index) => {
        const text = typeof card?.text === 'string' ? card.text.trim() : '';
        if (!text) throw new Error('第 ' + (index + 1) + ' 张照片缺少旁白。');
        return { index: index + 1, text };
      });
    });
}

// Rough reading time: Chinese speech is about 4.5 characters per second.
function secondsFor(text) {
  return Math.max(2.5, Math.min(30, Math.round(String(text).length / 4.5 * 10) / 10));
}

module.exports = { splitNarration, secondsFor };
