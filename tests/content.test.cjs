const assert = require('node:assert/strict');
const test = require('node:test');
const { decodeSubtitles, parseSubtitles, subtitleText, markdown, generate, fitSegments, summaryInstruction, onUsage } = require('../content.cjs');

test('decodes Chinese subtitle files from Windows without replacing characters', () => {
  assert.equal(decodeSubtitles(Buffer.from('\uFEFF中文', 'utf16le')), '中文');
  assert.equal(decodeSubtitles(Buffer.from('feff4e2d6587', 'hex')), '中文');
  assert.equal(decodeSubtitles(Buffer.from('d6d0cec4', 'hex')), '中文');
  assert.equal(decodeSubtitles(Buffer.from('中文', 'utf8')), '中文');
});

test('preserves multiline timestamped subtitles through VTT and SRT', () => {
  const cues = parseSubtitles('\uFEFFWEBVTT\r\n\r\nNOTE ignored\r\n\r\nsubtitle-a\r\n00:08.000 --> 00:11.100 line:80%\r\n第一行\r\n第二行');
  assert.equal(cues.length, 1);
  assert.deepEqual(parseSubtitles(subtitleText(cues)).map(({start,end,text}) => [start,end,text]), [[8, 11.1, '第一行\n第二行']]);
  assert.throws(() => parseSubtitles('00:12.000 --> 00:08.000\n文字'), /没有找到/);
  const edited = { ...cues[0], text: '第一行\n \n第二行' };
  assert.equal(parseSubtitles(subtitleText([edited]))[0].text, '第一行\n第二行');
});

test('sends subtitle evidence and maps only valid citations to existing timestamps', async () => {
  const subtitles = parseSubtitles('1\n00:00:08,000 --> 00:00:11,100\n浇水前检查土壤');
  const input = { segments: subtitles, prompt: '按主题整理', question: '什么时候浇水？' };
  await assert.rejects(generate(input), /DEEPSEEK_API_KEY/);
  const result = await generate(input, {
    provider: 'openai', key: 'TEST_KEY', model: 'custom-model',
    request: async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(options.headers.Authorization, 'Bearer TEST_KEY');
      const payload = JSON.parse(options.body);
      assert.equal(payload.store, false);
      assert.equal(payload.model, 'custom-model');
      assert.equal(payload.text.format.type, 'json_schema');
      const data = JSON.parse(payload.input);
      assert.deepEqual(data.subtitles, [{number: 1, start: 8, end: 11.1, text: '浇水前检查土壤'}]);
      assert.equal(data.prompt, input.prompt);
      assert.equal(data.task, input.question);
      return Response.json({ status: 'completed', output: [
        {type: 'message', content: [{type: 'output_text', text: '{"text":"先检查土壤","citations":[1,1,0,2]}'}]}
      ] });
    }
  });
  assert.deepEqual(result, {text: '先检查土壤', citations: [subtitles[0].id]});
  const exported = markdown({ title: '测试', notes: result, segments: subtitles, answers: [] });
  assert.match(exported, /\[00:00:08\] 浇水前检查土壤/);
});


test('keeps every subtitle when the request fits and samples evenly when it does not', () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: 'id' + index, start: index, end: index + 1, text: '字'.repeat(50) }));
  const whole = fitSegments(rows, { maxChars: 10_000_000 });
  assert.equal(whole.dropped, 0);
  assert.equal(whole.subtitles.length, 100);
  assert.equal(whole.subtitles[0].id, 'id0');

  const sampled = fitSegments(rows, { maxChars: 4000 });
  assert.ok(sampled.dropped > 0, 'Expected thinning over the budget');
  assert.ok(sampled.subtitles.length < 100);
  assert.equal(sampled.subtitles[0].id, 'id0');
  assert.equal(sampled.kept, sampled.subtitles.length);
  const indexes = sampled.subtitles.map(row => Number(row.id.slice(2)));
  assert.deepEqual(indexes, [...indexes].sort((left, right) => left - right), 'Order must be preserved');
  assert.ok(indexes[1] > indexes[0], 'Sampling must skip rows rather than truncate');
});

test('a long transcript is sampled instead of rejected', async () => {
  const segments = Array.from({ length: 3000 }, (_, index) => ({ id: 's' + index, start: index, end: index + 1, text: '这是一句比较长的字幕内容'.repeat(20) }));
  let sent;
  const output = await generate({ segments, prompt: '整理' }, {
    key: 'k',
    request: async (url, options) => {
      sent = JSON.parse(JSON.parse(options.body).messages[1].content);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"text":"结论","citations":[2]}' } }] });
    }
  });
  assert.ok(sent.subtitles.length < segments.length, 'The request must be thinned');
  assert.ok(sent.subtitles.length > 100, 'Thinning must keep a usable amount of evidence');
  assert.match(sent.prompt, /抽样/, 'The model must be told the transcript was sampled');
  assert.ok(sent.subtitles[1].start > 1, 'The second sent cue must have skipped an original cue');
  assert.equal(output.citations[0], segments[sent.subtitles[1].start].id, 'Citations point at the kept rows');
});

test('structured generators resolve sampled citations from the transmitted numbering', async t => {
  const { generateArticle } = require('../article.cjs');
  const { generateDeepNote } = require('../deep-note.cjs');
  const { generateChapters, generateFlashcards, generateMindMap } = require('../learning.cjs');
  const segments = Array.from({ length: 100 }, (_, index) => ({ id: 'cue-' + index, start: index, end: index + 1, text: '证据'.repeat(200) }));
  const note = { title: '主题', text: '内容', citations: [2] };
  const cases = [
    ['article', generateArticle, { article: note }, result => result.article.citations],
    ['deep note', generateDeepNote, { deepNote: { sections: [note] } }, result => result.deepNote.sections[0].citations],
    ['chapters', generateChapters, { chapters: [{ ...note, summary: '概述' }] }, result => result.chapters[0].citations],
    ['flashcards', generateFlashcards, { flashcards: [{ question: '问', answer: '答', citations: [2] }] }, result => result.flashcards[0].citations],
    ['flat mind map', generateMindMap, { lines: ['机制|有效判断|2'] }, result => result.mindMap.children[0].children[0].citations],
    ['nested mind map', generateMindMap, { mindMap: { title: '主题', citations: [2], children: [] } }, result => result.mindMap.citations]
  ];
  for (const [name, generateStructured, body, citations] of cases) {
    await t.test(name, async () => {
      let sent;
      const result = await generateStructured({ segments }, {
        provider: 'compat', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test',
        request: async (_url, { body: requestBody }) => {
          sent = JSON.parse(JSON.parse(requestBody).messages[1].content).subtitles;
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify(body) }) } }] });
        }
      });
      assert.equal(sent[1].number, 2);
      assert.ok(sent[1].start > 1);
      assert.deepEqual(citations(result), [segments[sent[1].start].id]);
    });
  }
});

test('outer JSON envelope tolerates fences and prose, preferring expected keys', async () => {
  const segments = [{ start: 0, end: 2, text: '资料', id: 'a' }];
  const text = '结果里包含 } 和一个 "引号"';
  const envelope = JSON.stringify({ text, citations: [1] });
  const run = (content, finish_reason = 'stop') => generate({ segments }, {
    key: 'test',
    request: async () => Response.json({ choices: [{ finish_reason, message: { content } }] })
  });
  const expected = { text, citations: ['a'] };
  assert.deepEqual(await run(envelope), expected);
  assert.deepEqual(await run('说明\n```json\n{"example":true}\n```\n```JSON\n' + envelope + '\n```\n结束'), expected);
  assert.deepEqual(await run('示例 {"text":"示例"} 实际结果 ' + envelope + ' 结束'), expected);
  await assert.rejects(run('   '), /未返回完整/);
  await assert.rejects(run('```json\n\n```'), /未返回完整/);
  await assert.rejects(run(envelope, 'length'), /未返回完整/);
  await assert.rejects(run('{"text":"只有正文"}'), /未返回可用/);
});

test('Responses requests the article schema and does not recover invalid direct citations from a legacy wrapper', async () => {
  const { generateArticle } = require('../article.cjs');
  const segments = [{ start: 0, end: 2, text: '资料', id: 'a' }];
  const article = { title: '标题', text: '正文', citations: [1] };
  const text = JSON.stringify({ article });
  const calls = [];
  const options = answer => ({ provider: 'openai', key: 'test', request: async (_url, { body }) => {
    calls.push(JSON.parse(body));
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }] });
  } });
  assert.deepEqual(await generateArticle({ segments }, options(text)), { article: { ...article, citations: ['a'] } });
  const { schema, strict } = calls[0].text.format;
  assert.equal(strict, true);
  assert.deepEqual(schema.required, ['article']);
  assert.deepEqual(schema.properties.article.required, ['title', 'text', 'citations']);
  assert.equal(schema.properties.article.properties.citations.items.type, 'integer');
  await assert.rejects(generateArticle({ segments }, options(JSON.stringify({
    text, article: { ...article, citations: [1, 2] }
  }))), /无效的字幕引用.*1 到 1/);
  const reportsFormatWithoutRawText = error => {
    assert.match(error.message, /格式有误.*article.*重试/);
    assert.doesNotMatch(error.message, /不可公开/);
    return true;
  };
  await assert.rejects(generateArticle({ segments }, options('不可公开的原始响应')), reportsFormatWithoutRawText);
  assert.equal(calls.length, 3);
  await assert.rejects(generateArticle({ segments }, {
    provider: 'openai', key: 'test', request: async () => new Response('不可公开的接口响应')
  }), reportsFormatWithoutRawText);
});

test('summary knobs become explicit constraints', () => {
  assert.equal(summaryInstruction({}), '');
  assert.match(summaryInstruction({ sentenceCount: 3 }), /不超过 3 条/);
  assert.match(summaryInstruction({ detailLevel: 'long' }), /每条要点写详细/);
  assert.match(summaryInstruction({ outlineLevel: 2 }), /两级大纲/);
  assert.match(summaryInstruction({ showEmoji: true }), /emoji/);
  assert.match(summaryInstruction({ language: '日本語' }), /"日本語"/);
  assert.equal(summaryInstruction({ outlineLevel: 1 }), '');
  assert.equal(summaryInstruction({ language: '' }), '', 'An empty language simply means no constraint');
  for (const bad of [{ sentenceCount: 2 }, { sentenceCount: 16 }, { sentenceCount: 5.5 }, { detailLevel: 'huge' }, { outlineLevel: 3 }, { language: 'x'.repeat(41) }]) {
    assert.throws(() => summaryInstruction(bad));
  }
  assert.throws(() => summaryInstruction([1]), /总结参数无效/);
});

test('the knobs reach the model without changing the citation mapping', async () => {
  const segments = parseSubtitles('1\n00:00:08,000 --> 00:00:11,100\n证据');
  let sent;
  const output = await generate({ segments, prompt: '按时间整理', summary: { sentenceCount: 3, showEmoji: true } }, {
    key: 'k',
    request: async (url, options) => {
      sent = JSON.parse(JSON.parse(options.body).messages[1].content);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"text":"x","citations":[1]}' } }] });
    }
  });
  assert.match(sent.prompt, /^按时间整理/);
  assert.match(sent.prompt, /不超过 3 条/);
  assert.match(sent.prompt, /emoji/);
  assert.deepEqual(output.citations, [segments[0].id]);
});

test('DeepSeek JSON requests use selected model and map citations safely', async () => {
  const segments = parseSubtitles('1\n00:00:08,000 --> 00:00:11,100\n证据');
  const output = await generate({segments}, {key:'secret', request: async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer secret');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.response_format.type, 'json_object');
    assert.match(body.messages[0].content, /JSON/);
    assert.equal(JSON.parse(body.messages[1].content).subtitles[0].number, 1);
    return Response.json({choices:[{finish_reason:'stop', message:{content:'{"text":"结论","citations":[1,1,2]}'}}]});
  }});
  assert.deepEqual(output, {text:'结论', citations:[segments[0].id]});
  await assert.rejects(generate({segments}, {key:'secret', request: async () => new Response('', {status:401})}), /DeepSeek 密钥/);
  await assert.rejects(generate({segments}, {key:'secret', request: async () => Response.json({choices:[{finish_reason:'length',message:{content:'{}'}}]})}), /未返回完整/);
});

test('keeps deepseek reasoner chain of thought separately from the answer', async () => {
  const subtitles = parseSubtitles('1\n00:00:08,000 --> 00:00:11,100\n浇水前检查土壤');
  const input = { segments: subtitles, prompt: '按主题整理' };
  const withReasoning = await generate(input, {
    provider: 'deepseek', key: 'K',
    request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ text: '先看土壤', citations: [1] }),
      reasoning_content: '  先判断植物类型，再看表土湿度。  '
    } }] })
  });
  assert.equal(withReasoning.text, '先看土壤');
  assert.equal(withReasoning.reasoning, '先判断植物类型，再看表土湿度。');
  const withoutReasoning = await generate(input, {
    provider: 'deepseek', key: 'K',
    request: async () => Response.json({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ text: '先看土壤', citations: [1] })
    } }] })
  });
  assert.equal('reasoning' in withoutReasoning, false, 'No reasoning key when the model omits it');
});

test('兼容接口用自定义地址走 Chat Completions', async () => {
  const subtitles = parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\n测试一句');
  const result = await generate({ segments: subtitles, prompt: '按主题整理' }, {
    provider: 'compat', key: 'K', model: 'glm-4-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
    request: async (url, options) => {
      assert.equal(url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer K');
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'glm-4-flash');
      assert.equal(payload.messages[0].role, 'system');
      assert.equal(payload.response_format.type, 'json_object');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"text":"整理好了","citations":[1]}' } }] });
    }
  });
  assert.equal(result.text, '整理好了');
  assert.deepEqual(result.citations, [subtitles[0].id]);
});

test('兼容接口没填地址时给出可读错误', async () => {
  const subtitles = parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\n测试');
  await assert.rejects(generate({ segments: subtitles, prompt: 'x' }, { provider: 'compat', key: 'K', model: 'm' }), /填地址/);
});

test('流式总结（SSE）实时回调 reasoning_content 与内联 <think> 思考链，并解析最终 JSON', async () => {
  const { splitLongParagraphs } = require('../content.cjs');
  const subtitles = parseSubtitles('1\n00:00:01,000 --> 00:00:02,000\n强化学习通过奖励更新策略');
  const events = [];
  const sseChunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先梳理定义，"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"再对比公式。"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{"content":"<think>补充校验：</think>{\\"text\\":\\"核心公式 $q_\\\\\\\\pi(s, a) = r + \\\\\\\\gamma v(s\')$。\\",\\"citations\\":[1]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":20,"total_tokens":30}}\n\n',
    'data: [DONE]\n\n'
  ];
  const stream = new ReadableStream({
    start(controller) {
      for (const c of sseChunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    }
  });
  const result = await generate({ segments: subtitles, prompt: '总结' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    onStream: info => events.push(info),
    request: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  });
  assert.ok(events.length >= 2, '应多次触发实时流式回调');
  assert.match(result.reasoning, /先梳理定义，再对比公式。/);
  assert.match(result.text, /\$q_\\pi\(s, a\)/);
  assert.deepEqual(result.citations, [subtitles[0].id]);
  assert.deepEqual(result.usage, { input: 10, output: 20, total: 30 });

  // 确认 splitLongParagraphs 不再切断带逗号/冒号的公式或表格
  const longMathPara = '前面是一段解释背景的长句子，包含很多铺垫说明，后面紧跟公式 $q_\\pi(s, a\') = \\mathbb{E}[r + \\gamma q(s\', a\'): a\' \\in A]$ 用于证明最优性。' + '补充一句详细推导说明，确保超过拆段字数阈值。'.repeat(3);
  const splitOut = splitLongParagraphs(longMathPara);
  assert.match(splitOut, /\$q_\\pi\(s, a'\) = \\mathbb\{E\}\[r \+ \\gamma q\(s', a'\): a' \\in A\]\$/);
});

test('本地 Qwen4 直出 Markdown 流式路径：省掉 json_object、压缩字幕、中文思考控制并从时间戳反查引用', async t => {
  const subtitles = parseSubtitles('1\n00:00:04,000 --> 00:00:07,000\nTD 算法只评估给定策略\n\n2\n00:01:47,000 --> 00:01:51,000\n策略改进需要动作值');
  const seenBodies = [];
  const events = [];
  const recorded = [];
  const usage = { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 };
  onUsage(entry => recorded.push(entry));
  t.after(() => onUsage(null));
  const sseBody = (usageChunk = null) => new ReadableStream({
    start(controller) {
      const chunks = [
        'data: {"choices":[{"delta":{"reasoning_content":"用中文快速归纳核心结论。"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"content":"【速览】\\n视频主题：TD 与动作值\\n- 要点一 [00:04]\\n- 要点二 [01:47]"},"finish_reason":"stop"}]}\n\n',
        `data: ${JSON.stringify({ choices: [], usage: usageChunk })}\n\n`,
        'data: [DONE]\n\n'
      ];
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    }
  });
  const lowResult = await generate({ segments: subtitles, prompt: '总结', thinkingEffort: 'low' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    onStream: info => events.push(info),
    request: async (_url, opts) => {
      seenBodies.push(JSON.parse(opts.body));
      return new Response(sseBody(usage), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  assert.equal('response_format' in seenBodies[0], false, '本地直出 Markdown 应省略 GBNF response_format');
  assert.equal(seenBodies[0].stream, true);
  assert.deepEqual(seenBodies[0].stream_options, { include_usage: true });
  assert.deepEqual(seenBodies[0].chat_template_kwargs, { enable_thinking: true, reasoning_effort: 'low' });
  assert.match(seenBodies[0].messages[0].content, /简体中文/);
  assert.match(seenBodies[0].messages[1].content, /1 \[00:00:04\] TD 算法只评估给定策略/);
  assert.ok(events.some(e => e.content && e.content.includes('【速览】')), '流式回调应包含实时正文 content');
  assert.match(lowResult.text, /^【速览】/);
  assert.match(lowResult.reasoning, /用中文快速归纳核心结论/);
  assert.deepEqual(lowResult.citations, [subtitles[0].id, subtitles[1].id]);
  assert.deepEqual(lowResult.usage, { input: 100, output: 24, total: 124 });

  const offResult = await generate({ segments: subtitles, prompt: '总结', thinkingEffort: 'off' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    onStream: () => {},
    request: async (_url, opts) => {
      seenBodies.push(JSON.parse(opts.body));
      return new Response(sseBody(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  assert.deepEqual(seenBodies[1].chat_template_kwargs, { enable_thinking: false });
  assert.equal(Object.hasOwn(offResult, 'usage'), false);
  assert.deepEqual(recorded.map(({ at, ...entry }) => entry), [
    { provider: 'compat', model: 'qwen4', ...lowResult.usage }
  ]);
});

test('兼容接口的远端流式和本机非流式请求仍能读取用量', async () => {
  const input = { segments: [{ id: 's1', start: 0, end: 2, text: '字幕' }] };
  const content = JSON.stringify({ text: '正文', citations: [1] });
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const expected = { text: '正文', citations: ['s1'], usage: { input: 10, output: 5, total: 15 } };
  const calls = [];
  const remote = await generate(input, {
    provider: 'compat', baseUrl: 'https://example.invalid/v1', model: 'mock', key: 'test',
    onStream: () => {},
    request: async (_url, { body }) => {
      calls.push(JSON.parse(body));
      const delta = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
      const last = JSON.stringify({ choices: [], usage });
      return new Response(`data: ${delta}\n\ndata: ${last}`, { headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  const local = await generate(input, {
    provider: 'compat', baseUrl: 'http://127.0.0.1:8080/v1', model: 'mock',
    request: async (_url, { body }) => {
      calls.push(JSON.parse(body));
      return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage });
    }
  });
  assert.equal(calls[0].stream, true);
  assert.equal(Object.hasOwn(calls[1], 'stream'), false);
  assert.ok(calls.every(body => !Object.hasOwn(body, 'stream_options')));
  assert.deepEqual(remote, expected);
  assert.deepEqual(local, expected);
});


test('local compat non-stream sends enable_thinking off, low temperature, json_schema, and qa recovers timestamp citations', async () => {
  const segments = [
    { id: 's1', start: 8, end: 11, text: '先检查土壤湿度' },
    { id: 's2', start: 20, end: 24, text: '放在明亮散射光处' }
  ];
  const seen = [];
  const qaResult = await generate({ segments, question: '何时浇水？', qa: true }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      seen.push(JSON.parse(body));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '应先检查土壤 [00:08]。' }) } }] });
    }
  });
  assert.deepEqual(seen[0].chat_template_kwargs, { enable_thinking: false });
  assert.equal(seen[0].temperature, 0.2);
  assert.equal(seen[0].response_format.type, 'json_schema');
  assert.doesNotMatch(seen[0].messages[0].content, /【速览】/);
  assert.deepEqual(qaResult.citations, ['s1']);

  const { jsonObjectSchema, citationSchema } = require('../content.cjs');
  const schema = jsonObjectSchema({ article: jsonObjectSchema({ title: { type: 'string' }, text: { type: 'string' }, citations: citationSchema }) });
  await generate({ segments, structured: true, structuredKey: 'article', structuredSchema: schema }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      seen.push(JSON.parse(body));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ article: { title: 't', text: 'b', citations: [1] } }) } }] });
    }
  });
  assert.equal(seen[1].response_format.type, 'json_schema');
  assert.deepEqual(seen[1].response_format.json_schema.schema, schema);
  assert.deepEqual(seen[1].chat_template_kwargs, { enable_thinking: false });
  assert.equal(seen[1].temperature, 0.2);
});


test('local compat plain JSON (agent) keeps json_object rather than notes_with_sources schema', async () => {
  let seen;
  const result = await generate({ prompt: 'agent step', plain: true }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      seen = JSON.parse(body);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ thought: 't', action: 'final', args: { answer: 'ok' } }) } }] });
    }
  });
  assert.deepEqual(seen.response_format, { type: 'json_object' });
  assert.deepEqual(seen.chat_template_kwargs, { enable_thinking: false });
  assert.equal(JSON.parse(result.text).action, 'final');
});


test('local compat qa mode does not fall back to directMarkdown even when onStream is provided', async () => {
  const segments = [{ id: 's1', start: 8, end: 11, text: '先检查土壤湿度' }];
  let seen;
  const result = await generate({ segments, question: '何时浇水？', qa: true }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    onStream: () => {},
    request: async (_url, { body }) => {
      seen = JSON.parse(body);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '先检查土壤 [00:08]。', citations: [] }) } }] });
    }
  });
  assert.equal(seen.response_format.type, 'json_schema');
  assert.doesNotMatch(seen.messages[0].content, /【速览】/);
  assert.deepEqual(result.citations, ['s1']);
});

test('parseModelJson repairs unescaped LaTeX backslashes in JSON strings and falls back on plain prose Q&A', async () => {
  const { parseModelJson } = require('../content.cjs');
  const brokenLatexJson = '{"text":"符号 $\\\\sigma$ 和 $\\alpha$ 与 $\\int f(x)dx$ 表示标准差与积分 [00:08]。","citations":[1]}';
  const parsed = parseModelJson(brokenLatexJson, ['text', 'citations']);
  assert.ok(parsed && typeof parsed.text === 'string');
  assert.match(parsed.text, /\\sigma/);
  assert.match(parsed.text, /\\alpha/);
  assert.match(parsed.text, /\\int/);
  assert.deepEqual(parsed.citations, [1]);

  const segments = [{ id: 's1', start: 8, end: 11, text: '蒙特卡洛方法介绍' }];
  const qaProse = await generate({ segments, question: '讲解符号', qa: true }, {
    provider: 'deepseek',
    key: 'test-key',
    request: async () => Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '公式中的 $N$ 表示样本数量 [00:08]。' } }]
    })
  });
  assert.match(qaProse.text, /样本数量/);
  assert.deepEqual(qaProse.citations, ['s1']);
});