'use strict';

// Agent 模式：动作解析、多步执行、兜底回答。
const assert = require('node:assert/strict');
const test = require('node:test');

const { runAgent, extractAction } = require('../agent.cjs');

function scriptedGenerate(replies) {
  let index = 0;
  const calls = [];
  const fn = async input => {
    calls.push(input.prompt);
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return { text: typeof reply === 'function' ? reply(input) : reply, citations: [] };
  };
  fn.calls = calls;
  return fn;
}

const tools = [
  {
    name: 'search_subtitles',
    desc: '搜字幕',
    args: { query: '关键词' },
    run: async ({ query }) => '命中：' + query + ' 在第 3 句'
  }
];

test('extractAction 容忍围栏和前后说明', () => {
  assert.equal(extractAction('{"action":"final","args":{"answer":"好"}}').action, 'final');
  assert.equal(extractAction('```json\n{"action":"final","args":{"answer":"好"}}\n```').action, 'final');
  assert.equal(extractAction('我想想：{"action":"search_subtitles","args":{"query":"x"}} 就这样').args.query, 'x');
  assert.equal(extractAction('没有 JSON'), null);
});

test('先调工具再给最终回答，步骤可回放', async () => {
  const generate = scriptedGenerate([
    '{"thought":"先查一下","action":"search_subtitles","args":{"query":"逆矩阵"}}',
    '{"thought":"够了","action":"final","args":{"answer":"逆矩阵在第 3 句提到，见 [00:12]。"}}'
  ]);
  const result = await runAgent({ question: '逆矩阵怎么讲？', tools, settings: {}, generate });
  assert.equal(result.answer, '逆矩阵在第 3 句提到，见 [00:12]。');
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].action, 'search_subtitles');
  assert.match(result.steps[0].observation, /逆矩阵/);
  assert.equal(generate.calls.length, 2);
  assert.match(generate.calls[1], /你已经做过的步骤/);
});

test('输出不合规会带着反馈重试', async () => {
  const generate = scriptedGenerate([
    '不是 JSON',
    '{"action":"final","args":{"answer":"补上"}}'
  ]);
  const result = await runAgent({ question: 'q', tools, settings: {}, generate });
  assert.equal(result.answer, '补上');
  assert.match(generate.calls[1], /上一次输出不合规/);
});

test('步数用完还没 final 时，用观测结果兜一个回答', async () => {
  const generate = scriptedGenerate([
    '{"action":"search_subtitles","args":{"query":"A"}}',
    '{"action":"search_subtitles","args":{"query":"B"}}',
    '兜底：根据观测，A 与 B 都有提到。'
  ]);
  const result = await runAgent({ question: 'q', tools, settings: {}, generate }, { maxSteps: 2 });
  assert.match(result.answer, /兜底/);
  assert.equal(result.steps.length, 2);
});

test('工具报错会记进观测而不是炸掉', async () => {
  const broken = [{ name: 'boom', desc: '会炸', args: {}, run: async () => { throw new Error('网络断了'); } }];
  const generate = scriptedGenerate([
    '{"action":"boom","args":{}}',
    '{"action":"final","args":{"answer":"工具挂了但我回答了"}}'
  ]);
  const result = await runAgent({ question: 'q', tools: broken, settings: {}, generate });
  assert.match(result.steps[0].observation, /网络断了/);
  assert.match(result.answer, /回答了/);
});

for (const provider of ['deepseek', 'openai']) {
  test(`${provider} agent fallback sends and reads plain text through the real generator`, async () => {
    const action = '{"action":"search_subtitles","args":{"query":"关键词"}}';
    const answer = '关键词出现在第 3 句。';
    const calls = [];
    const request = async (_url, { body }) => {
      calls.push(JSON.parse(body));
      const text = calls.length === 1 ? action : answer;
      return provider === 'openai'
        ? Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })
        : Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
    };
    const result = await runAgent({ question: 'q', tools, settings: { provider, key: 'test', request } }, { maxSteps: 1 });
    assert.equal(result.answer, answer);
    assert.equal(calls.length, 2);
    if (provider === 'openai') {
      assert.equal(calls[1].text?.format, undefined);
      assert.match(calls[1].input, /命中：关键词/);
    } else {
      assert.equal(calls[0].response_format.type, 'json_object');
      assert.equal(calls[1].response_format, undefined);
      assert.doesNotMatch(calls[1].messages[0].content, /JSON/i);
      assert.match(calls[1].messages[1].content, /命中：关键词/);
    }
  });
}

test('agent recovers within its step budget and uses observations if synthesis also fails', async () => {
  const fail = () => { throw new Error('temporary model failure'); };
  const generate = scriptedGenerate([
    fail, '{"action":"search_subtitles","args":{"query":"证据"}}', fail, fail
  ]);
  const result = await runAgent({ question: 'q', tools, settings: {}, generate }, { maxSteps: 3 });
  assert.equal(generate.calls.length, 4);
  assert.match(generate.calls[1], /temporary model failure/);
  assert.match(generate.calls[3], /命中：证据/);
  assert.match(result.answer, /命中：证据/);
  assert.equal(result.steps.length, 1);
});

test('agent errors after the budget when model and tool failures yield no observations', async () => {
  const broken = [{ name: 'boom', desc: '会失败', run: async () => { throw new Error('tool failure'); } }];
  const generate = scriptedGenerate([
    () => { throw new Error('model failure'); }, '{"action":"boom"}'
  ]);
  await assert.rejects(runAgent({ question: 'q', tools: broken, settings: {}, generate }, { maxSteps: 2 }), /2 步.*tool failure/);
  assert.equal(generate.calls.length, 2);
});

test('runAgent accumulates token usage across tool steps, final answer, and fallback', async () => {
  const replies = [
    { text: '{"thought":"查","action":"search_subtitles","args":{"query":"A"}}', citations: [], usage: { input: 100, output: 20, total: 120 } },
    { text: '{"thought":"答","action":"final","args":{"answer":"完成了"}}', citations: [], usage: { input: 150, output: 30, total: 180 } }
  ];
  let idx = 0;
  const res = await runAgent({
    question: 'q',
    tools,
    settings: {},
    generate: async () => replies[idx++]
  });
  assert.equal(res.answer, '完成了');
  assert.deepEqual(res.usage, { input: 250, output: 50, total: 300 });

  // 步数耗尽走兜底时也累加兜底调用的 usage
  const fbReplies = [
    { text: '{"action":"search_subtitles","args":{"query":"B"}}', citations: [], usage: { input: 80, output: 10, total: 90 } },
    { text: '兜底回答内容', citations: [], usage: { input: 60, output: 15, total: 75 } }
  ];
  let fbIdx = 0;
  const fbRes = await runAgent({
    question: 'q',
    tools,
    settings: {},
    generate: async () => fbReplies[fbIdx++]
  }, { maxSteps: 1 });
  assert.equal(fbRes.answer, '兜底回答内容');
  assert.deepEqual(fbRes.usage, { input: 140, output: 25, total: 165 });
});
