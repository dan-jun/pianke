const assert = require('node:assert/strict');
const test = require('node:test');
const { generateDeepNote } = require('../deep-note.cjs');
const segments = [{ id: 'a', start: 0, end: 2, text: '第一段' }, { id: 'b', start: 2, end: 4, text: '第二段' }];

function options(output) {
  return { provider: 'deepseek', model: 'selected-model', key: 'test', request: async (_url, request) => {
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, 'selected-model');
    const input = JSON.parse(payload.messages[1].content);
    assert.deepEqual(input.subtitles.map(item => item.text), ['第一段', '第二段']);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: output, citations: [1] }) } }] });
  } };
}

test('generates sections grounded in the complete subtitles with selected model', async () => {
  const output = JSON.stringify({ deepNote: { sections: [{ title: ' 机制 ', text: ' 解释 ', citations: [2, 1, 2] }] } });
  assert.deepEqual(await generateDeepNote({ segments }, options(output)), { deepNote: { sections: [{ title: '机制', text: '解释', citations: ['b', 'a'] }] } });
});

test('accepts a direct structured response without outer citation metadata', async () => {
  const deepNote = { sections: [{ title: '主题', text: '解释', citations: [1] }] };
  const request = async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ deepNote }) } }] });
  const result = await generateDeepNote({ segments }, { provider: 'deepseek', key: 'test', request });
  assert.equal(result.deepNote.sections[0].citations[0], 'a');
});

test('requests a top-level deepNote and prefers it over an older text wrapper', async () => {
  const deepNote = { sections: [{ title: '主题', text: '解释', citations: [2] }] };
  const wrapped = JSON.stringify({ text: '旧包装里的正文', citations: [1] });
  const direct = JSON.stringify({ deepNote, text: '说明' });
  let calls = 0;
  let prompt;
  const result = await generateDeepNote({ segments }, {
    key: 'test', request: async (_url, { body }) => {
      calls += 1;
      const { messages } = JSON.parse(body);
      ({ prompt } = JSON.parse(messages[1].content));
      const matches = /deepNote/.test(messages[0].content) && !/非空字符串 text/.test(messages[0].content) &&
        !/序列化为字符串/.test(prompt);
      const answer = matches ? [wrapped, '```json', direct, '```'].join('\n') : wrapped;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: answer } }] });
    }
  });
  assert.deepEqual(result.deepNote.sections[0].citations, ['b']);
  assert.match(prompt, /首次实质使用专业术语前先介绍该术语知识点.*通俗含义、例子、首次出现位置和用户自评列/);
  assert.equal(calls, 1);
});

test('rejects invalid citations and malformed results', async () => {
  for (const citations of [[], [0], [3], ['1'], [1, 3], [1.5]]) {
    const output = JSON.stringify({ deepNote: { sections: [{ title: '标题', text: '内容', citations }] } });
    await assert.rejects(generateDeepNote({ segments }, options(output)), /无效的字幕引用/);
  }
  await assert.rejects(generateDeepNote({ segments }, options('bad json')), /格式有误/);
  await assert.rejects(generateDeepNote({ segments }, options('{"deepNote":{"sections":[]}}')), /结构有误/);
  await assert.rejects(generateDeepNote({ segments }, { key: '' }), /配置 API 密钥/);
});
