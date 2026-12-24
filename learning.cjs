const content = require('./content.cjs');
const { jsonObjectSchema, citationSchema } = content;
const DIFFICULTIES = ['简单', '中等', '困难'];
const stringSchema = { type: 'string' };
const mindMapNodeRef = { $ref: '#/$defs/node' };
const flatMindMapSchema = jsonObjectSchema({ title: stringSchema, lines: { type: 'array', items: stringSchema } });

const specs = {
  chapters: {
    prompt: '将字幕整理为按时间顺序排列的章节。返回 JSON 对象，如 {"chapters":[{"title":"章节标题","summary":"章节摘要","citations":[1]}]}。',
    root: 'chapters',
    schema: jsonObjectSchema({ chapters: { type: 'array', items: jsonObjectSchema({
      title: stringSchema, summary: stringSchema, citations: citationSchema
    }) } })
  },
  mindMap: {
    // 导图是嵌套 JSON，节点一多就容易顶到 8K 输出上限被截断（实测 7713 token），
    // 所以规模要限死。结构要求来自实测：只说「层次清晰」时，模型会把字幕按
    // 讲述顺序原样改成树（基本概念→命名比喻→演示），过程流水账和「因此得名」
    // 这种零信息节点占满了分支，真正的知识点（复杂度/稳定性/优化）一个没有。
    prompt: '根据字幕生成课程思维导图。目标是把「视频讲了什么」提炼成「学完能掌握什么」，'
      + '不是把字幕按顺序改成一棵树。返回 JSON 对象，顶层字段为 mindMap，每个节点含 title、citations 和同结构的 children，没有子节点时 children 为空数组。\n'
      + '【结构】\n'
      + '1. 中心主题：一句话概括本片的知识主题。\n'
      + '2. 一级分支必须是从字幕里提炼出的**知识维度**，例如：核心定义 / 工作原理 / 时间复杂度 / 空间复杂度 / 优化技巧 / 常见错误 / 与其他方案的对比 / 适用场景。'
      + '一般 3–5 个；字幕没讲的维度直接省略，绝不硬凑。\n'
      + '3. **禁止按讲述顺序分**。反例（不要这样）：一级分支写成「基本概念」「命名与比喻」「长度10排序演示」。\n'
      + '【节点】\n'
      + '4. 每个节点是一个能独立读懂的知识点，15 字以内，用名词短语或短判断句。\n'
      + '5. **禁止过程流水账**：「第一趟…第二趟…」「直到排序完成」这类播放进度不要单独成节点。\n'
      + '6. **禁止零信息量节点**：「因此得名」「如水泡上升」「简单排序算法」这类没有新知识的短句，合并进上级，不要单独展开。\n'
      + '7. 每层最多 6 个节点，总共不超过 30 个。\n'
      + '【引用】每个节点至少引用一个真实字幕编号（从 1 开始），只能依据字幕，不要编造。\n'
      + '【示例】照这个粒度和命名方式写（示例里的 citations 只表示"要带编号"，实际必须用真实字幕编号）：\n'
      + '{"mindMap":{"title":"冒泡排序的原理与代价","citations":[1],"children":['
      + '{"title":"核心定义","citations":[2],"children":[{"title":"相邻比较，逆序交换","citations":[3],"children":[]}]},'
      + '{"title":"时间复杂度","citations":[4],"children":[{"title":"最坏 O(n²)","citations":[5],"children":[]},{"title":"最好 O(n) 需提前退出","citations":[6],"children":[]}]},'
      + '{"title":"优化技巧","citations":[7],"children":[{"title":"标志位检测无交换即结束","citations":[8],"children":[]}]},'
      + '{"title":"适用场景","citations":[9],"children":[{"title":"教学与小规模数据","citations":[10],"children":[]}]}'
      + ']}}',
    root: 'mindMap',
    schema: { ...jsonObjectSchema({ mindMap: mindMapNodeRef }), $defs: { node: jsonObjectSchema({
      title: stringSchema, citations: citationSchema, children: { type: 'array', items: mindMapNodeRef }
    }) } },
    // 这个主题最适合「先读笔记」：笔记已经提炼过，导图照它组织就不会是流水账
    useNotes: true
  },
  flashcards: {
    prompt: '根据字幕制作有助于主动回忆的学习卡，并为每张卡标注难度（简单、中等或困难）。返回 JSON 对象，如 {"flashcards":[{"question":"问题","answer":"答案","difficulty":"中等","citations":[1]}]}。',
    root: 'flashcards',
    schema: jsonObjectSchema({ flashcards: { type: 'array', items: jsonObjectSchema({
      question: stringSchema, answer: stringSchema, difficulty: { type: 'string', enum: DIFFICULTIES }, citations: citationSchema
    }) } })
  }
};

function parseResponse(text, key) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('学习内容为空，请重新生成。');
  const parsed = content.parseModelJson(raw, [key]);
  if (parsed && Object.hasOwn(parsed, key)) return parsed;
  // 开了头没收尾：花括号不配平基本就是撞到 max_tokens 上限被截断了，
  // 别再让人以为是自己操作错了。比「首尾大括号」那种判断稳，因为嵌套结构里
  // 截断点前面往往已经有好几个 }。
  const opens = (raw.match(/\{/g) || []).length;
  const closes = (raw.match(/\}/g) || []).length;
  if (opens > closes) {
    throw new Error('学习内容的 JSON 可能被截断。可以换成「章节」生成，或用更短的视频再试。');
  }
  throw new Error(`学习内容格式有误，缺少可读取的 ${key} 字段。请缩短字幕后重试。`);
}

function citationsFor(value, segments) {
  return content.structuredCitationIds(value, segments, '学习内容');
}

// Difficulty is optional from the model: anything unknown falls back to 中等 so
// an older prompt cannot break the export.
function normalizeDifficulty(value) {
  if (typeof value === 'number') return DIFFICULTIES[Math.min(2, Math.max(0, Math.round(value) - 1))];
  const text = typeof value === 'string' ? value.trim() : '';
  if (DIFFICULTIES.includes(text)) return text;
  if (/easy/i.test(text)) return '简单';
  if (/hard|difficult/i.test(text)) return '困难';
  return '中等';
}

function requiredText(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('学习内容缺少必要文字，请重新生成。');
  return value.trim();
}

function normalizeNode(node, segments, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 12 || !Array.isArray(node.children)) {
    throw new Error('思维导图结构有误，请重新生成。');
  }
  return { title: requiredText(node.title), citations: citationsFor(node.citations, segments),
    children: node.children.map(child => normalizeNode(child, segments, depth + 1)) };
}

async function generateLearning(type, { segments, notes }, options = {}, extra = '') {
  const spec = specs[type];
  if (!spec) throw new Error('不支持这种学习内容。');
  if (!Array.isArray(segments) || !segments.length) throw new Error('请先导入字幕，模型将根据字幕生成结果。');
  if (segments.some(segment => !segment || typeof segment.id !== 'string' || !segment.id)) throw new Error('字幕数据不完整，请重新导入字幕。');
  // 这个项目已经生成过笔记时，把笔记也喂给导图：
  // 笔记是模型提炼过一遍的成果，结构比原始字幕干净得多。只用字幕时，
  // 模型会顺着「第一句讲了什么」排下去，出来就是按讲述顺序的流水账。
  const trimmedNotes = typeof notes === 'string' ? notes.trim() : '';
  const reference = spec.useNotes && trimmedNotes
    ? '\n【这个项目已有总结笔记，先读它，按它已经提炼好的知识组织导图；如果没有笔记就只看字幕】\n'
      + trimmedNotes.slice(0, 6000)
      + '\n【注意：笔记里的 [mm:ss] 只是时间，回答里的 citations 必须用下面字幕数据的编号（从 1 开始），不要用时间戳或笔记里的其它数字】\n'
    : '';
  const { text, subtitleRows } = await content.generate({
    segments, prompt: spec.prompt + reference + extra + ' 每个条目必须引用至少一个实际支持该条目的字幕编号，示例编号仅用于说明格式。只能依据字幕，不要编造。',
    question: '生成学习内容', structured: true, structuredKey: spec.root, structuredSchema: spec.schema
  }, options);
  const parsed = parseResponse(text, spec.root);
  const value = parsed?.[spec.root];
  if (type === 'mindMap') return { mindMap: normalizeNode(value, subtitleRows) };
  if (!Array.isArray(value) || !value.length) throw new Error(`学习内容为空或结构有误，${spec.root} 至少需要一个条目。请缩短字幕后重试。`);
  if (type === 'chapters') return { chapters: value.map(item => ({ title: requiredText(item?.title), summary: requiredText(item?.summary), citations: citationsFor(item?.citations, subtitleRows) })) };
  return { flashcards: value.map(item => ({
    question: requiredText(item?.question), answer: requiredText(item?.answer),
    difficulty: normalizeDifficulty(item?.difficulty), citations: citationsFor(item?.citations, subtitleRows)
  })) };
}

// ===== 导图质量检查 =====
// 起因（2026-11-30 实测用户真实输出）：提示词只说「层次清晰」时，模型会把字幕按
// 讲述顺序原样改成树 —— 一级分支是「基本概念 / 命名与比喻 / 长度10演示」，
// 里面塞满「第一趟…第二趟…」「因此得名冒泡排序」「如水泡逐渐上升」这类
// 播放进度和零信息句子，而复杂度、稳定性、优化这些真正的知识点一个没有。
// 提示词已经改了，但模型仍可能跑偏，所以在落盘前再拦一道。
const ORDERED_TITLE = /第[一二三四五六七八九十\d]+[趟轮步]|然后|接着|最后|首先|其次|再次|^总结$|^介绍$|^演示/;
const EMPTY_TITLE = /^因此|^所以|^这就|^得名|^如水|^像水|^比如|^例如|^综上|到.*完成$|^排序完成$|^结束$/;

function mindMapIssues(root) {
  const issues = [];
  if (!root || typeof root !== 'object') return ['导图是空的'];
  const branches = Array.isArray(root.children) ? root.children : [];
  if (!branches.length) issues.push('只有一个中心主题，没有任何分支');
  else if (branches.length < 2) issues.push('一级分支只有 ' + branches.length + ' 个，看不出结构');
  else if (branches.length > 7) issues.push('一级分支有 ' + branches.length + ' 个，太碎');
  // 过程流水账和零信息句子要全树扫：实测它们更多出现在二级节点
  // （「第一趟确定最大值」「因此得名冒泡排序」都在第二层）。
  const ordered = [];
  const empty = [];
  const walk = node => {
    const title = String(node.title || '');
    if (ORDERED_TITLE.test(title)) ordered.push(title);
    if (EMPTY_TITLE.test(title)) empty.push(title);
    (node.children || []).forEach(walk);
  };
  walk(root);
  if (ordered.length) issues.push('有 ' + ordered.length + ' 个过程流水账节点：' + ordered.slice(0, 3).join('、'));
  if (empty.length >= 2) issues.push('有 ' + empty.length + ' 个零信息节点：' + empty.slice(0, 3).join('、'));
  // 全是叶子的一级分支（没有下一层）说明没展开，也提示一下
  const flat = branches.filter(branch => !(branch.children || []).length);
  if (branches.length >= 3 && flat.length === branches.length) issues.push('所有分支都没有下一层，只有一层皮');
  // 缺「洞察」= 只是在罗列，没有提炼出规律——这是「理解」和「抄一遍」的分界线。
  // 只对新的理解框架生效；老数据（核心定义/命名与比喻）没有这个维度，也就顺带提醒该重新生成了。
  if (!branches.some(branch => String(branch.title || '') === '洞察')) {
    issues.push('缺少「洞察」：没提炼出关键规律，这只是罗列不是理解');
  }
  return issues;
}

// 先按标准提示词生成；不合格就带着具体毛病再要一次。
// 只在「毛病明显」时才重试，且最多一次——重试也是烧用户的 token。
async function generateMindMapChecked(input, options) {
  const first = await generateLearning('mindMap', input, options);
  const issues = mindMapIssues(first.mindMap);
  if (!issues.length) return first;
  const feedback = '\n【上一版生成的问题，这一版必须避免】' + issues.join('；') + '。';
  try {
    const second = await generateLearning('mindMap', input, options, feedback);
    // 第二版毛病更少才用它，否则退回第一版
    return mindMapIssues(second.mindMap).length < issues.length ? second : first;
  } catch {
    return first;
  }
}

// ===== 扁平列表 + 程序组树 =====
// 为什么不再让模型直接输出嵌套树：用户实测的真实输出证明它会顺着字幕的讲述顺序
// 排（基本概念→命名与比喻→演示），而且塞满「第一趟…」「因此得名」这类过程描述。
// 换成「模型只提炼知识点、程序按固定骨架组树」之后，**结构不再由模型决定**：
// 一级分支必然是这几个知识维度，流水账没有位置可放。
const MIND_DIMENSIONS = ['问题', '机制', '洞察', '代价', '边界'];

function mindFlatPrompt() {
  return '从字幕里提炼知识点。**只提炼判断，不要组织成树**——树由程序按维度搭。目标不是复述视频讲了什么，而是让人看完这张图就理解了这块知识。\n'
    + '输出 JSON 对象，如 {"title":"一句话说出这块知识的核心","lines":["机制|示例判断|1"]}。每行末尾使用实际支持该判断的字幕编号，示例编号仅用于说明格式。\n'
    + '维度只能从这五个里选（原样使用，某个维度没内容就整行不写）：' + MIND_DIMENSIONS.join(' / ') + '。\n'
    + '每个维度是什么：\n'
    + '- 问题：这块知识要解决什么、为什么需要它\n'
    + '- 机制：靠什么原理做到（可以多条）\n'
    + '- 洞察：理解它的关键规律——过程中必然发生什么、为什么这样做是对的\n'
    + '- 代价：要花多少（比较/交换次数、时间、空间；能算出量级就把量级写出来）\n'
    + '- 边界：什么时候不管用、怎么改进、该换成什么\n'
    + '【硬要求】\n'
    + '1. 每条必须是一句**能独立成立的判断**（如「第 k 趟后末尾 k 个已就位」），不是名词标签（「基本概念」「演示过程」）。\n'
    + '2. **禁止复述视频结构**：不要写「第一趟…」「第二趟…」「开头介绍…」这类播放进度。\n'
    + '3. 视频只演示了过程、没讲规律时，**你要从过程里推出来**（例如演示了逐趟比较、每趟比上一趟少比一个，就该推出总比较次数 n(n-1)/2）。\n'
    + '4. 推不出来的（字幕里确实没有依据）就留空，**不要编**。\n'
    + '5. 每条 25 字以内。\n'
    + '示例（冒泡排序；注意每条都是判断句，且洞察/代价是视频没明说但能从演示推出来的）：\n'
    + '{"title":"冒泡排序：靠相邻交换把最大值顶到末尾","lines":['
    + '"问题|把 n 个数排序，不占额外空间|1,2",'
    + '"机制|反复比较相邻两个，逆序就交换|3,4",'
    + '"洞察|第 k 趟后末尾 k 个元素已就位|21,32",'
    + '"代价|每趟比较 n-k 次，总次数 n(n-1)/2 即 O(n²)|12,22",'
    + '"边界|一趟没交换即已有序，可提前结束|67,70"]}';
}

function buildMindMapFromFlat(parsed, segments) {
  const lines = Array.isArray(parsed?.lines) ? parsed.lines : [];
  const groups = new Map();
  for (const line of lines) {
    const parts = String(line || '').split('|');
    const dimension = parts[0].trim();
    const point = parts[1]?.trim();
    if (!MIND_DIMENSIONS.includes(dimension) || !point) continue;
    const numbers = parts.slice(2).join('|').trim().split(/[,，、\s]+/).map(Number);
    const citations = citationsFor(numbers, segments);
    if (!groups.has(dimension)) groups.set(dimension, []);
    groups.get(dimension).push({ title: point.slice(0, 40), citations, children: [] });
  }
  // 按固定顺序出分支：位置稳定，用户每次看到的维度顺序一致
  const children = MIND_DIMENSIONS.filter(dimension => groups.has(dimension)).map(dimension => {
    const points = groups.get(dimension).slice(0, 6);
    return {
      title: dimension,
      citations: [...new Set(points.flatMap(point => point.citations))],
      children: points
    };
  });
  if (!children.length) return null;
  const title = typeof parsed?.title === 'string' && parsed.title.trim()
    ? parsed.title.trim().slice(0, 60)
    : '思维导图';
  return { mindMap: { title, citations: [...new Set(children.flatMap(branch => branch.citations))], children } };
}

async function generateMindMapFlat(input, options) {
  const { segments, notes } = input;
  const trimmedNotes = typeof notes === 'string' ? notes.trim() : '';
  const reference = trimmedNotes
    ? '\n【这个项目已有总结笔记，提炼知识点时先看它】\n' + trimmedNotes.slice(0, 6000)
      + '\n【注意：笔记里的 [mm:ss] 只是时间，lines 里的字幕编号必须用下面字幕数据的编号（从 1 开始），不要用时间戳或笔记里的其它数字】\n'
    : '';
  const result = await content.generate({
    segments,
    prompt: mindFlatPrompt() + reference,
    question: '提炼知识点',
    structured: true,
    structuredKey: 'lines',
    structuredSchema: flatMindMapSchema
  }, options);
  return buildMindMapFromFlat(parseResponse(result.text, 'lines'), result.subtitleRows);
}

// 主路径走扁平组树；模型没按格式给（比如 lines 解析不出）就退回嵌套 JSON 那条老路，
// 至少不会因为一次格式跑偏就整个失败。
async function generateMindMapDispatch(input, options) {
  try {
    const flat = await generateMindMapFlat(input, options);
    if (flat) return flat;
  } catch (error) {
    if (error.code === 'INVALID_SUBTITLE_CITATIONS') throw error;
  }
  return generateMindMapChecked(input, options);
}

const generateChapters = (input, options) => generateLearning('chapters', input, options);
const generateMindMap = (input, options) => generateMindMapDispatch(input, options);
const generateFlashcards = (input, options) => generateLearning('flashcards', input, options);

module.exports = {
  generateChapters, generateMindMap, generateFlashcards, normalizeDifficulty, DIFFICULTIES,
  mindMapIssues, buildMindMapFromFlat, MIND_DIMENSIONS
};
