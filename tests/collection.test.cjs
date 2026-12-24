const assert = require('node:assert/strict');
const test = require('node:test');
const { askCollection } = require('../collection.cjs');

test('maps unique model citation numbers to their original projects without mutation', async () => {
  const projects = [
    { id: 'a', title: '甲', segments: [{ id: 'same', start: 1, end: 2, text: '第一条' }] },
    { id: 'b', title: '乙', segments: [{ id: 'same', start: 5, end: 6, text: '第二条' }] }
  ];
  const before = structuredClone(projects);
  const result = await askCollection({ projects, question: '比较？' }, { key: 'test', request: async (_url, options) => {
    const payload = JSON.parse(options.body);
    const data = JSON.parse(payload.messages[1].content);
    assert.deepEqual(data.subtitles.map(s => s.number), [1, 2]);
    assert.match(data.subtitles[0].text, /甲.*第一条/);
    assert.match(data.subtitles[1].text, /乙.*第二条/);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '回答', citations: [2, 1, 2, 0, 3, '1'] }) } }] });
  } });
  assert.deepEqual(result, { text: '回答', citations: [
    { projectId: 'b', segmentId: 'same', time: 5 }, { projectId: 'a', segmentId: 'same', time: 1 }
  ] });
  assert.deepEqual(projects, before);
});

test('rejects empty input and excessive subtitle content before any request', async () => {
  await assert.rejects(askCollection({ projects: [], question: '问题' }), /选择/);
  await assert.rejects(askCollection({ projects: [{ id: 'a', segments: [] }], question: ' ' }), /问题/);
  await assert.rejects(askCollection({ projects: [{ id: 'a', segments: [] }], question: '问题' }), /没有字幕/);
  await assert.rejects(askCollection({ projects: [{ id: 'a', segments: [{ id: 's', start: 0, end: 1, text: '长'.repeat(550001) }] }], question: '问题' },
    { key: 'test', request: async () => { throw new Error('should not request'); } }), /字幕太长/);
});

test('retries once on format failure and recovers timestamp citations when citations array is omitted', async () => {
  const projects = [
    { id: 'a', title: '甲', segments: [{ id: 'sa', start: 5, end: 8, text: '表土干了再浇水' }] },
    { id: 'b', title: '乙', segments: [{ id: 'sb', start: 15, end: 18, text: '浇水前检查土壤' }] }
  ];
  let calls = 0;
  const result = await askCollection({ projects, question: '浇水前看什么？' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      calls += 1;
      const payload = JSON.parse(body);
      assert.doesNotMatch(payload.messages[0].content, /【速览】/);
      if (calls === 1) {
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'not valid json' } }] });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '甲看表土 [00:05]，乙查土壤 [00:15]。' }) } }] });
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.citations, [
    { projectId: 'a', segmentId: 'sa', time: 5 },
    { projectId: 'b', segmentId: 'sb', time: 15 }
  ]);
});

test('supplements partial citations from timestamps and retries once if multi-project coverage is still incomplete', async () => {
  const projects = [
    { id: 'a', title: '甲', segments: [{ id: 'sa', start: 5, end: 8, text: '表土干了再浇水' }] },
    { id: 'b', title: '乙', segments: [{ id: 'sb', start: 15, end: 18, text: '浇水前检查土壤' }] }
  ];
  let supplementCalls = 0;
  const supplemented = await askCollection({ projects, question: '浇水前看什么？' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async () => {
      supplementCalls += 1;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '甲看表土 [00:05]，乙查土壤 [00:15]。', citations: [1] }) } }] });
    }
  });
  assert.equal(supplementCalls, 1);
  assert.deepEqual(supplemented.citations, [
    { projectId: 'a', segmentId: 'sa', time: 5 },
    { projectId: 'b', segmentId: 'sb', time: 15 }
  ]);

  let retryCalls = 0;
  const retried = await askCollection({ projects, question: '浇水前看什么？' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async () => {
      retryCalls += 1;
      const citations = retryCalls === 1 ? [1] : [1, 2];
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '两个项目都有建议。', citations }) } }] });
    }
  });
  assert.equal(retryCalls, 2);
  assert.deepEqual(retried.citations, [
    { projectId: 'a', segmentId: 'sa', time: 5 },
    { projectId: 'b', segmentId: 'sb', time: 15 }
  ]);
});
