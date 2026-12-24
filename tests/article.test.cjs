const assert = require('node:assert/strict');
const test = require('node:test');
const { generateArticle } = require('../article.cjs');
const segments = [{ id: 'a', start: 0, end: 2, text: '第一段' }, { id: 'b', start: 2, end: 4, text: '第二段' }];

function options(provider, output) {
  return { provider, key: 'test', model: 'selected-model', request: async (url, request) => {
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, 'selected-model');
    const input = JSON.parse(provider === 'deepseek' ? payload.messages[1].content : payload.input);
    assert.deepEqual(input.subtitles.map(item => item.text), ['第一段', '第二段']);
    assert.match(input.prompt, /写给初学者/);
    const answer = JSON.stringify({ text: output, citations: [] });
    if (provider === 'deepseek') {
      assert.match(url, /deepseek/);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: answer } }] });
    }
    assert.match(url, /openai/);
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }] });
  } };
}

for (const provider of ['deepseek', 'openai']) test(`${provider}: uses complete subtitles and maps citations to IDs without mutation`, async () => {
  const before = structuredClone(segments);
  const output = JSON.stringify({ article: { title: ' 标题 ', text: ' 正文 ', citations: [2, 1, 2] } });
  assert.deepEqual(await generateArticle({ segments, prompt: '写给初学者' }, options(provider, output)),
    { article: { title: '标题', text: '正文', citations: ['b', 'a'] } });
  assert.deepEqual(segments, before);
});

test('accepts a fenced legacy object wrapper and keeps terminology requirements', async () => {
  const requestBodies = [];
  const article = { title: '标题', text: '教学正文', citations: [2] };
  const result = await generateArticle({ segments }, {
    key: 'test', request: async (_url, { body }) => {
      requestBodies.push(JSON.parse(body));
      const content = '```json\n' + JSON.stringify({ text: { article } }) + '\n```';
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
  });
  assert.deepEqual(result.article, { ...article, citations: ['b'] });
  const { prompt } = JSON.parse(requestBodies[0].messages[1].content);
  assert.match(prompt, /首次实质使用专业术语前先介绍该术语知识点.*通俗含义、例子、首次出现位置和用户自评列/);
  assert.doesNotMatch(prompt, /序列化为字符串/);
});

test('rejects invalid model output and invalid subtitle citations', async () => {
  const opts = output => options('deepseek', output);
  for (const citations of [[], [0], [3], ['1'], [1, 3]]) {
    await assert.rejects(generateArticle({ segments, prompt: '写给初学者' }, opts(JSON.stringify({ article: { title: '标题', text: '正文', citations } }))), /无效的字幕引用/);
  }
  await assert.rejects(generateArticle({ segments, prompt: '写给初学者' }, opts('bad json')), /格式有误/);
  await assert.rejects(generateArticle({ segments, prompt: '写给初学者' }, opts('{"article":{"title":"","text":"正文","citations":[1]}}')), /缺少标题或正文/);
  await assert.rejects(generateArticle({ segments: [] }), /导入字幕/);
  await assert.rejects(generateArticle({ segments: [segments[0], segments[0]] }), /编号重复/);
  await assert.rejects(generateArticle({ segments }, { key: '' }), /配置 API 密钥/);
  await assert.rejects(generateArticle({ segments }, { key: 'test', request: async () => new Response('', { status: 429 }) }), /请求受限/);
});

test('local compat retries once on omitted citations or transient format failure', async () => {
  let calls = 0;
  const result = await generateArticle({ segments, prompt: '整理要点' }, {
    provider: 'compat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen4',
    request: async (_url, { body }) => {
      calls += 1;
      const payload = JSON.parse(body);
      assert.deepEqual(payload.chat_template_kwargs, { enable_thinking: false });
      assert.equal(payload.response_format.type, 'json_schema');
      if (calls === 1) {
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ article: { title: '标题', text: '正文', citations: [] } }) } }] });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ article: { title: '标题', text: '正文', citations: [1, 2] } }) } }] });
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { article: { title: '标题', text: '正文', citations: ['a', 'b'] } });
});
