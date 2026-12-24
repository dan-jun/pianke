const assert = require('node:assert/strict');
const test = require('node:test');
const { translateSubtitles } = require('../translation.cjs');

const segments = count => Array.from({ length: count }, (_, i) => ({ id: `cue-${i}`, start: i, end: i + 1, text: `原文 ${i}` }));
function requestFor(provider, makeTranslations) {
  return async (url, options) => {
    assert.match(url, provider === 'deepseek' ? /api\.deepseek\.com/ : /api\.openai\.com/);
    const body = JSON.parse(options.body);
    const input = JSON.parse(provider === 'deepseek' ? body.messages[1].content : body.input);
    const translated = makeTranslations(input.subtitles);
    const answer = JSON.stringify({ text: JSON.stringify({ translations: translated }), citations: [] });
    return Response.json(provider === 'deepseek'
      ? { choices: [{ finish_reason: 'stop', message: { content: answer } }] }
      : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }] });
  };
}

for (const provider of ['deepseek', 'openai']) {
  test(`${provider} translates batches without modifying originals`, async () => {
    const cues = segments(43);
    const original = structuredClone(cues);
    const counts = [];
    const output = await translateSubtitles({ segments: cues, targetLanguage: 'English' }, {
      provider, key: 'test', request: requestFor(provider, batch => {
        counts.push(batch.length);
        return batch.map(item => ({ number: item.number, text: `translated ${item.text}` })).reverse();
      })
    });
    assert.deepEqual(counts, [40, 3]);
    assert.deepEqual(cues, original);
    assert.deepEqual(Object.keys(output.translations), cues.map(cue => cue.id));
    cues.forEach(cue => assert.equal(output.translations[cue.id], `translated ${cue.text}`));
  });
}

test('rejects missing, duplicate, invalid numbers and blank translations', async () => {
  const cases = [
    [{ number: 1, text: 'one' }],
    [{ number: 1, text: 'one' }, { number: 1, text: 'again' }],
    [{ number: 1, text: 'one' }, { number: 3, text: 'three' }],
    [{ number: 1, text: 'one' }, { number: '2', text: 'two' }],
    [{ number: 1, text: 'one' }, { number: 2, text: ' ' }]
  ];
  for (const translations of cases) {
    await assert.rejects(translateSubtitles({ segments: segments(2), targetLanguage: 'English' },
      { key: 'test', request: requestFor('deepseek', () => translations) }), /翻译结果/);
  }
});

test('later batch failure rejects the entire operation', async () => {
  let calls = 0;
  await assert.rejects(translateSubtitles({ segments: segments(41), targetLanguage: 'English' }, {
    key: 'test', request: requestFor('deepseek', batch => ++calls === 1
      ? batch.map(item => ({ number: item.number, text: 'ok' })) : [])
  }), /翻译结果/);
  assert.equal(calls, 2);
});

test('validates source and limits encoded batch length', async () => {
  const duplicate = segments(2);
  duplicate[1].id = duplicate[0].id;
  await assert.rejects(translateSubtitles({ segments: duplicate, targetLanguage: 'English' }), /编号重复/);
  await assert.rejects(translateSubtitles({ segments: [{ ...segments(1)[0], text: 'x'.repeat(12001) }], targetLanguage: 'English' }), /过长/);
  const cues = segments(2).map(cue => ({ ...cue, text: 'x'.repeat(7000) }));
  let calls = 0;
  await translateSubtitles({ segments: cues, targetLanguage: 'English' }, { key: 'test', request: requestFor('deepseek', batch => {
    calls++;
    return batch.map(item => ({ number: item.number, text: 'ok' }));
  }) });
  assert.equal(calls, 2);
});

test('extractTranslations 容忍围栏、前后说明、裸数组与未转义 LaTeX 反斜杠', () => {
  const { extractTranslations } = require('../translation.cjs');
  assert.deepEqual(extractTranslations('{"translations":[{"number":1,"text":"a"}]}').translations, [{ number: 1, text: 'a' }]);
  assert.deepEqual(extractTranslations('```json\n[{"number":1,"text":"b"}]\n```').translations, [{ number: 1, text: 'b' }]);
  assert.deepEqual(extractTranslations('结果如下：\n{"translations":[{"number":1,"text":"c"}]}\n以上。').translations, [{ number: 1, text: 'c' }]);
  assert.deepEqual(extractTranslations('{"items":[{"number":1,"text":"d"}]}').translations, [{ number: 1, text: 'd' }]);
  assert.deepEqual(
    extractTranslations('<think>思考中</think>\n```json\n{"translations":[{"number":1,"text":"公式 $\\alpha + \\sigma$"}]}\n```').translations,
    [{ number: 1, text: '公式 $\\alpha + \\sigma$' }]
  );
  assert.deepEqual(
    extractTranslations('说明：\n[{"number":1,"text":"方程 $\\sigma + \\alpha$"}]\n结束').translations,
    [{ number: 1, text: '方程 $\\sigma + \\alpha$' }]
  );
  assert.equal(extractTranslations('抱歉我不能'), null);
});
