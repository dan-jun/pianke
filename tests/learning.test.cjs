const assert = require('node:assert/strict');
const test = require('node:test');
const { generateChapters, generateMindMap, generateFlashcards } = require('../learning.cjs');
const segments = [{ id: 'a', start: 0, end: 2, text: '第一段' }, { id: 'b', start: 2, end: 4, text: '第二段' }];

function options(output) {
  return { provider: 'openai', key: 'test', request: async (_url, request) => {
    const payload = JSON.parse(request.body);
    const input = JSON.parse(payload.input);
    assert.equal(input.subtitles.length, 2);
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ text: output, citations: [1, 2] }) }] }] });
  } };
}

test('generates grounded chapters and maps references to subtitle IDs', async () => {
  const result = await generateChapters({ segments }, options(JSON.stringify({ chapters: [{ title: ' 一 ', summary: '摘要', citations: [2, 1, 2] }] })));
  assert.deepEqual(result, { chapters: [{ title: '一', summary: '摘要', citations: ['b', 'a'] }] });
});

test('flat mind map rejects a mixed invalid reference without another request', async () => {
  let calls = 0;
  const result = generateMindMap({ segments }, {
    key: 'test', request: async () => {
      calls += 1;
      const content = JSON.stringify({ title: '主题', lines: ['机制|有效判断|1,1.5'] });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
  });
  await assert.rejects(result, /无效的字幕引用.*1 到 2/);
  assert.equal(calls, 1);
});

test('generates recursive mind map and flashcards', async () => {
  const node = { title: '主题', citations: [1], children: [{ title: '分支', citations: [2], children: [] }] };
  assert.deepEqual(await generateMindMap({ segments }, options('```json\n' + JSON.stringify({ mindMap: node }) + '\n```')), { mindMap: { title: '主题', citations: ['a'], children: [{ title: '分支', citations: ['b'], children: [] }] } });
  assert.deepEqual(await generateFlashcards({ segments }, options(JSON.stringify({ flashcards: [{ question: '问题？', answer: '答案', citations: [1] }] }))),
    { flashcards: [{ question: '问题？', answer: '答案', difficulty: '中等', citations: ['a'] }] });
  const labelled = await generateFlashcards({ segments }, options(JSON.stringify({ flashcards: [
    { question: '一', answer: '答', difficulty: '困难', citations: [1] },
    { question: '二', answer: '答', difficulty: 'easy', citations: [2] },
    { question: '三', answer: '答', difficulty: 3, citations: [1] },
    { question: '四', answer: '答', difficulty: '未知值', citations: [2] }
  ] })));
  assert.deepEqual(labelled.flashcards.map(card => card.difficulty), ['困难', '简单', '困难', '中等']);
});

test('rejects malformed structure, invented references, and oversized input clearly', async () => {
  await assert.rejects(generateChapters({ segments }, options('not json')), /格式有误/);
  await assert.rejects(generateFlashcards({ segments }, options(JSON.stringify({ flashcards: [{ question: '问', answer: '答', citations: [3] }] }))), /无效的字幕引用/);
  await assert.rejects(generateMindMap({ segments }, options(JSON.stringify({ mindMap: { title: '主题', citations: [1] } }))), /结构有误/);
  await assert.rejects(generateChapters({ segments: [{ ...segments[0], text: '大'.repeat(550001) }] }, { key: 'test' }), /字幕太长/);
});

// 模型不会只吐一段干净 JSON：包 ```json 围栏、前后说两句话、围栏带空格都常见。
// 以前只要有一点变形就整份作废（实测 7713 token 的导图直接判「格式有误」）。
test('思维导图容忍围栏与前后说明文字', async () => {
  const tree = { mindMap: { title: '主题', citations: [1], children: [{ title: '子节点', citations: [2], children: [] }] } };
  const body = JSON.stringify(tree);
  const cases = [
    body,                                                   // 干净 JSON
    '```json\n' + body + '\n```',                           // 标准围栏
    '```\n' + body + '\n```',                               // 不带语言标记
    '好的，下面是导图：\n```json\n' + body + '\n```\n希望有帮助。', // 前后有人话
    '这是我的回答：' + body,                                  // 只有前缀
    body + '\n\n以上。'                                       // 只有后缀
  ];
  for (const output of cases) {
    const result = await generateMindMap({ segments }, options(output));
    assert.equal(result.mindMap.title, '主题', '解析失败：' + output.slice(0, 30));
    assert.equal(result.mindMap.children[0].title, '子节点');
    assert.deepEqual(result.mindMap.citations, ['a']);
  }
});

test('花括号不配平的输出报「被截断」，不是「格式有误」', async () => {
  // 嵌套结构在 max_tokens 处被砍断：} 永远少一个
  const truncated = '{"mindMap":{"title":"主题","citations":[1],"children":[{"title":"子","citations":[2],"children":[]}';
  await assert.rejects(generateMindMap({ segments }, options(truncated)), /被截断|太长/);
});

// ===== 导图质量校验（2026-11-30）=====
// 夹具直接取自用户真实生成的那个导图：一级分支按讲述顺序分、
// 二级里全是「第一趟…」「因此得名」「如水泡上升」。
const { mindMapIssues } = require('../learning.cjs');

function node(title, children = []) { return { title, citations: [1], children }; }

const BAD_MAP = node('冒泡排序', [
  node('基本概念', [
    node('简单排序算法'), node('重复比较相邻元素'), node('直到排序完成')
  ]),
  node('命名与比喻', [
    node('如水泡逐渐上升'), node('因此得名冒泡排序')
  ]),
  node('长度10排序演示', [
    node('第一趟确定最大值'), node('第二趟确定次大值'), node('排序完成')
  ])
]);

const GOOD_MAP = node('冒泡排序：靠相邻交换把最大值顶到末尾', [
  node('问题', [node('把 n 个数排序，不占额外空间')]),
  node('机制', [node('反复比较相邻两个，逆序就交换')]),
  node('洞察', [node('第 k 趟后末尾 k 个元素已就位')]),
  node('代价', [node('总比较次数 n(n-1)/2 即 O(n²)')]),
  node('边界', [node('一趟没交换即已有序，可提前结束')])
]);

function sequenceOptions(outputs) {
  let call = 0;
  return { provider: 'openai', key: 'test', request: async () => {
    const output = outputs[Math.min(call, outputs.length - 1)];
    call += 1;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ text: output, citations: [1, 2] }) }] }] });
  } };
}

test('质量校验能抓出用户那版真导图的问题', () => {
  const issues = mindMapIssues(BAD_MAP);
  assert.ok(issues.length >= 2, '至少该报两类问题，实际：' + JSON.stringify(issues));
  const text = issues.join('|');
  assert.match(text, /过程流水账/, '要抓出「第一趟…」这类播放进度');
  assert.match(text, /零信息节点/, '要抓出「因此得名」「如水泡」这类空话');
});

test('好的导图不该被误报', () => {
  assert.deepEqual(mindMapIssues(GOOD_MAP), []);
});

test('一层皮（所有分支都没展开）也会被提示', () => {
  const flat = node('主题', [node('甲'), node('乙'), node('丙')]);
  assert.match(mindMapIssues(flat).join('|'), /只有一层皮/);
});

test('不合格时带着问题重试一次，第二版更好就用第二版', async () => {
  const options = sequenceOptions([
    JSON.stringify({ mindMap: BAD_MAP }),
    JSON.stringify({ mindMap: GOOD_MAP })
  ]);
  const result = await generateMindMap({ segments }, options);
  assert.match(result.mindMap.title, /冒泡排序：靠相邻交换把最大值顶到末尾/, '应该采用第二版');
});

test('第二版更差时退回第一版，不会越改越烂', async () => {
  const worse = node('主题', [node('第一趟'), node('第二趟')]);
  const options = sequenceOptions([
    JSON.stringify({ title: 'x', lines: [] }),   // 扁平路径给不出东西 → 落到 JSON
    JSON.stringify({ mindMap: GOOD_MAP }),            // JSON 第一版就合格
    JSON.stringify({ mindMap: worse })
  ]);
  // 第一版就合格 → 根本不该重试，直接返回
  const result = await generateMindMap({ segments }, options);
  assert.equal(result.mindMap.title, '冒泡排序：靠相邻交换把最大值顶到末尾');
});

// 2026-11-30：导图会先读项目已有的笔记。笔记是提炼过一遍的成果，
// 只啃原始字幕时模型会顺着「第一句讲了什么」排下去，出来就是流水账。
function captureOptions(map) {
  const captured = { prompts: [] };
  captured.options = {
    provider: 'openai', key: 'test',
    request: async (_url, request) => {
      const input = JSON.parse(JSON.parse(request.body).input);
      captured.prompts.push(input.prompt);
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text',
        text: JSON.stringify({ text: JSON.stringify({ mindMap: map }), citations: [1, 2] }) }] }] });
    }
  };
  return captured;
}

test('有笔记时会把笔记喂给导图，并提醒 citations 用字幕编号', async () => {
  const captured = captureOptions(GOOD_MAP);
  await generateMindMap({ segments, notes: '笔记正文：冒泡排序的时间复杂度是 O(n²)' }, captured.options);
  const prompt = captured.prompts[0] || '';
  assert.match(prompt, /已有总结笔记/, '应提示先读笔记');
  assert.match(prompt, /冒泡排序的时间复杂度是 O\(n²\)/, '笔记正文要真的进去');
  assert.match(prompt, /不要用时间戳/, '要提醒别把笔记里的 [mm:ss] 当引用编号');
});

test('没有笔记时不拼笔记段，提示词不白白变长', async () => {
  const captured = captureOptions(GOOD_MAP);
  await generateMindMap({ segments, notes: '' }, captured.options);
  assert.doesNotMatch(captured.prompts[0] || '', /已有总结笔记/);
  await generateMindMap({ segments }, captureOptions(GOOD_MAP).options);
});

test('笔记过长会截断，不能把一次请求撑爆', async () => {
  const captured = captureOptions(GOOD_MAP);
  await generateMindMap({ segments, notes: '长'.repeat(20000) }, captured.options);
  const prompt = captured.prompts[0] || '';
  assert.ok(prompt.length < 20000, '笔记应被截到 6000 字以内，实际 prompt 长度 ' + prompt.length);
});

// ===== 扁平列表 + 程序组树（2026-11-30 最后一招）=====
// 用户实测证明让模型直接出树会被讲述顺序带跑。改成程序组树后，一级分支
// 只可能是 MIND_DIMENSIONS 里的维度，流水账没有位置可放。
const { buildMindMapFromFlat, MIND_DIMENSIONS } = require('../learning.cjs');

test('扁平列表按固定骨架组树，无效维度被过滤', () => {
  const flat = {
    title: '冒泡排序：靠相邻交换把最大值顶到末尾',
    lines: [
      '代价|最坏 O(n²)|2',        // 故意乱序
      '问题|相邻比较，逆序交换|1',
      '不存在的维度|随便写|1',            // 该被过滤
      '边界|标志位提前退出|1,2',
      '问题|稳定排序|2'
    ]
  };
  const result = buildMindMapFromFlat(flat, segments);
  assert.ok(result, '应该组出树');
  const map = result.mindMap;
  assert.equal(map.title, '冒泡排序：靠相邻交换把最大值顶到末尾');
  // 顺序按固定骨架，不按模型给的顺序
  assert.deepEqual(map.children.map(c => c.title), ['问题', '代价', '边界']);
  // 同一个维度下的多条知识点收进同一支
  assert.equal(map.children[0].children.length, 2);
  assert.deepEqual(map.children[0].children.map(c => c.title), ['相邻比较，逆序交换', '稳定排序']);
  // citations 被映射成真实字幕 id
  assert.deepEqual(map.children[0].citations.sort(), ['a', 'b']);
  // 每个叶子都带引用
  for (const branch of map.children) {
    for (const leaf of branch.children) assert.ok(leaf.citations.length > 0);
  }
});

test('扁平列表一条有效的都没有时返回 null（交给备用路径）', () => {
  assert.equal(buildMindMapFromFlat({ title: 'x', lines: ['乱写', '问题|', '|没有维度|1'] }, segments), null);
  assert.equal(buildMindMapFromFlat({ title: 'x' }, segments), null);
  assert.equal(buildMindMapFromFlat(null, segments), null);
});

test('扁平列表缺标题时用兜底标题，不会产生空标题节点', () => {
  const result = buildMindMapFromFlat({ lines: ['问题|相邻比较|1'] }, segments);
  assert.equal(result.mindMap.title, '思维导图');
});

test('generateMindMap 优先走扁平组树这条路', async () => {
  const prompts = [];
  const options = {
    provider: 'openai', key: 'test',
    request: async (_url, request) => {
      const input = JSON.parse(JSON.parse(request.body).input);
      prompts.push(input.prompt);
      const text = JSON.stringify({
        title: '冒泡排序',
        lines: ['问题|相邻比较，逆序交换|1', '代价|最坏 O(n²)|2']
      });
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ text, citations: [1] }) }] }] });
    }
  };
  const result = await generateMindMap({ segments }, options);
  assert.match(prompts[0], /只提炼判断，不要组织成树/, '第一次调用该是扁平提炼');
  assert.deepEqual(result.mindMap.children.map(c => c.title), ['问题', '代价']);
  assert.equal(prompts.length, 1, '一次就成，不该再走备用路径');
});

test('扁平格式跑偏时退回嵌套 JSON 那条路，不会整个失败', async () => {
  const prompts = [];
  const options = {
    provider: 'openai', key: 'test',
    request: async (_url, request) => {
      const input = JSON.parse(JSON.parse(request.body).input);
      prompts.push(input.prompt);
      const isFlat = input.prompt.includes('只提炼，不要组织成树');
      const text = isFlat
        ? JSON.stringify({ title: 'x', lines: [] })          // 扁平这条路啥也没给
        : JSON.stringify({ mindMap: GOOD_MAP });              // 备用路径给一棵好树
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ text, citations: [1, 2] }) }] }] });
    }
  };
  const result = await generateMindMap({ segments }, options);
  assert.equal(prompts.length, 2, '应该试了两次');
  assert.equal(result.mindMap.title, '冒泡排序：靠相邻交换把最大值顶到末尾', '用备用路径的结果');
});
