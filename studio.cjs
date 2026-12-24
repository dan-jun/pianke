/**
 * 字幕工作室的纯逻辑：平移、查找替换、批量规则、智能分段、合并拆分、校对状态、
 * 多格式导出、烧录前预览。
 *
 * 这些函数不碰文件、不碰 Electron，输入字幕数组、输出新数组或文本，方便单测。
 * 界面（renderer.js）通过 IPC 调这里，保证预览和真正保存用的是同一套规则。
 */

const { randomUUID } = require('node:crypto');

const MAX_TIME = 3600000; // 1000 小时，和导入时的上限一致
const MIN_CUE = 0.05; // 单句最短 50 毫秒，避免拆出零长度的句子
const MAX_MATCHES = 500;

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/;
const PUNCT = /[。！？；，、,.!?;:）)】」』”"'\s…—]/;

function round(seconds) {
  return Math.round(seconds * 1000) / 1000;
}

function clampTime(seconds) {
  return Math.min(Math.max(round(seconds), 0), MAX_TIME - 0.001);
}

/** 词数：中文按字算，拉丁按词算。 */
function wordCount(text) {
  const cjk = (String(text).match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/g) || []).length;
  const latin = (String(text).replace(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/g, ' ')
    .match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
  return cjk + latin;
}

function charCount(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

function joinText(left, right) {
  const a = String(left || '').trim();
  const b = String(right || '').trim();
  if (!a) return b;
  if (!b) return a;
  // 中英混排时，两个英文词之间补空格，中文直接相连。
  return CJK.test(a.slice(-1)) || CJK.test(b[0]) ? a + b : a + ' ' + b;
}

// ---------------------------------------------------------------- 时间偏移

/**
 * 整片时间偏移。direction: 'later' 延后（字幕比声音早时用）| 'earlier' 提前。
 * 结果不会早于 00:00，也不会超过 1000 小时；被截断的句子单独报出来。
 */
function offsetSegments(segments, { seconds, direction }) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) throw new Error('请输入大于 0 的秒数。');
  if (value > 3600) throw new Error('一次最多偏移 1 小时。');
  if (direction !== 'later' && direction !== 'earlier') throw new Error('请选择字幕提前还是延后。');
  const delta = direction === 'later' ? value : -value;
  const clamped = [];
  const next = segments.map((segment, index) => {
    const start = round(segment.start + delta);
    const rawEnd = round(segment.end + delta);
    let nextStart = start;
    let nextEnd = rawEnd;
    if (nextStart < 0 || nextEnd <= 0) {
      clamped.push(index);
      nextStart = 0;
      nextEnd = Math.max(MIN_CUE, round(segment.end - segment.start));
    }
    if (nextEnd > MAX_TIME) nextEnd = MAX_TIME - 0.001;
    return { ...segment, start: clampTime(nextStart), end: clampTime(Math.max(nextEnd, nextStart + MIN_CUE)) };
  });
  const first = segments.length
    ? { before: segments[0].start, after: next[0].start }
    : null;
  return { segments: next, direction, seconds: value, clamped, first };
}

// ---------------------------------------------------------------- 查找替换

function compilePattern(query, { caseSensitive = false, regex = false } = {}) {
  const text = String(query ?? '');
  if (!text) throw new Error('先输入要查找的内容。');
  let source = text;
  if (!regex) source = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = 'g' + (caseSensitive ? '' : 'i');
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error('正则写法有误：' + error.message);
  }
}

/** 在整份字幕里找匹配，返回句子下标 + 句子内字符偏移。 */
function findMatches(segments, { query, caseSensitive = false, regex = false } = {}) {
  const pattern = compilePattern(query, { caseSensitive, regex });
  const matches = [];
  let truncated = false;
  outer: for (let index = 0; index < segments.length; index += 1) {
    const text = String(segments[index].text || '');
    pattern.lastIndex = 0;
    let hit;
    while ((hit = pattern.exec(text)) !== null) {
      if (!hit[0]) { pattern.lastIndex += 1; continue; }
      matches.push({
        index,
        offset: hit.index,
        length: hit[0].length,
        text: hit[0],
        preview: text.slice(Math.max(0, hit.index - 12), Math.min(text.length, hit.index + hit[0].length + 12))
      });
      if (matches.length >= MAX_MATCHES) { truncated = true; break outer; }
      if (!pattern.global) break;
    }
  }
  return { matches, truncated, total: matches.length };
}

/** 替换单条匹配（match 来自 findMatches）或全部。 */
function replaceMatches(segments, { query, replacement = '', caseSensitive = false, regex = false, only } = {}) {
  const { matches } = findMatches(segments, { query, caseSensitive, regex });
  const targets = only ? matches.filter(match => match.index === only.index && match.offset === only.offset) : matches;
  if (!targets.length) return { segments, count: 0 };
  const byIndex = new Map();
  for (const match of targets) {
    if (!byIndex.has(match.index)) byIndex.set(match.index, []);
    byIndex.get(match.index).push(match);
  }
  let count = 0;
  const next = segments.map((segment, index) => {
    const hits = byIndex.get(index);
    if (!hits) return segment;
    let text = String(segment.text);
    // 从后往前替换，前面的偏移才不会失效。
    for (const hit of [...hits].sort((a, b) => b.offset - a.offset)) {
      text = text.slice(0, hit.offset) + String(replacement) + text.slice(hit.offset + hit.length);
      count += 1;
    }
    return { ...segment, text };
  });
  return { segments: next, count };
}

/**
 * 批量替换规则：每条规则是「查找词（空格分隔多个同义写法）→ 替换为」。
 * 和 BibiGPT 的「替换规则，修正错别字」一样，一次配多条，按顺序套用。
 */
function applyRules(segments, rules) {
  if (!Array.isArray(rules) || !rules.length) throw new Error('先加一条替换规则。');
  let next = segments;
  let count = 0;
  const detail = [];
  for (const rule of rules) {
    const words = String(rule?.find ?? '').split(/[\s|｜,，]+/).map(word => word.trim()).filter(Boolean);
    const replacement = String(rule?.replace ?? '');
    if (!words.length) continue;
    if (words.some(word => word.length > 400)) throw new Error('规则里的词太长了。');
    let ruleHits = 0;
    next = next.map(segment => {
      let text = String(segment.text);
      for (const word of words) {
        const times = text.split(word).length - 1;
        if (!times) continue;
        ruleHits += times;
        text = text.split(word).join(replacement);
      }
      return text === segment.text ? segment : { ...segment, text };
    });
    count += ruleHits;
    detail.push({ find: words.join(' / '), replace: replacement, hits: ruleHits });
  }
  return { segments: next, count, detail };
}

// ---------------------------------------------------------------- 分段

/** 按标点把长句切块，尽量平均；返回切好的文本片段。 */
function splitTextEvenly(text, parts) {
  const source = String(text || '').trim();
  if (parts <= 1 || !source) return [source];
  const total = source.length;
  const out = [];
  let cursor = 0;
  for (let i = 0; i < parts - 1; i += 1) {
    const remaining = parts - i;
    const wanted = Math.max(1, Math.round((total - cursor) / remaining));
    const min = cursor + wanted;
    if (min >= total) break;
    // 在目标位置之后找最近的标点，最多多找 45%，找不到就硬切。
    let cut = min;
    const limit = Math.min(total, cursor + Math.ceil(wanted * 1.45));
    for (let position = min; position < limit; position += 1) {
      if (PUNCT.test(source[position])) { cut = position + 1; break; }
    }
    const piece = source.slice(cursor, cut).trim();
    if (piece) out.push(piece);
    cursor = cut;
  }
  const tail = source.slice(cursor).trim();
  if (tail) out.push(tail);
  return out;
}

function splitSegment(segment, offset) {
  const text = String(segment.text || '');
  const raw = Number(offset);
  if (!Number.isFinite(raw) || raw < 1 || raw >= text.length) throw new Error('把光标放到句子里再分割。');
  const cut = Math.round(raw);
  const before = text.slice(0, cut).trim();
  const after = text.slice(cut).trim();
  if (!before || !after) throw new Error('分割后会有空句子，换个位置再试。');
  const duration = segment.end - segment.start;
  const at = round(segment.start + duration * (before.length / (before.length + after.length)));
  const start = Math.min(Math.max(at, segment.start + MIN_CUE), segment.end - MIN_CUE);
  return [
    { ...segment, text: before, end: start },
    { ...segment, id: randomUUID(), text: after, start, marked: false, review: '' }
  ];
}

// 句末标点：中文全角、英文句点（后面跟空白或结尾）、问号感叹号省略号。
const SENTENCE_END = /[。！？!?…；;]|[.](?=\s|$)/;

function endsSentence(text) {
  const value = String(text || '').trim();
  return !value || SENTENCE_END.test(value.slice(-3));
}

/**
 * 转写会把一句话切成几段（英文常见）。按「没有句末标点就并起来」的规则合并，
 * 直到出现句末标点或超过 maxChars；时间取合并后的首尾，id 保留第一段的。
 */
function mergeToSentences(segments, { maxChars = 90 } = {}) {
  const limit = Math.min(Math.max(Number(maxChars) || 90, 20), 400);
  const list = Array.isArray(segments) ? segments.filter(segment => segment && typeof segment.text === 'string') : [];
  if (!list.length) return { segments: [], merged: 0 };
  const out = [];
  let current = null;
  let merged = 0;
  for (const segment of list) {
    if (!current) { current = { ...segment }; continue; }
    const joined = joinText(current.text, segment.text);
    const canMerge = !endsSentence(current.text) && charCount(joined) <= limit;
    if (!canMerge) { out.push(current); current = { ...segment }; continue; }
    current = {
      ...current,
      end: Math.max(current.end, segment.end),
      text: joined,
      marked: Boolean(current.marked || segment.marked),
      review: ''
    };
    merged += 1;
  }
  if (current) out.push(current);
  return { segments: out, merged };
}

function mergeNeighbours(segments, index, direction) {
  if (direction !== 'up' && direction !== 'down') throw new Error('请选择向上还是向下合并。');
  const other = direction === 'up' ? index - 1 : index + 1;
  if (other < 0 || other >= segments.length) throw new Error(direction === 'up' ? '第一句没有上一句可合并。' : '最后一句没有下一句可合并。');
  const [first, second] = direction === 'up' ? [segments[other], segments[index]] : [segments[index], segments[other]];
  const merged = {
    ...first,
    start: Math.min(first.start, second.start),
    end: Math.max(first.end, second.end),
    text: joinText(first.text, second.text),
    review: ''
  };
  const next = segments.filter((_, position) => position !== index && position !== other);
  const insertAt = Math.min(index, other);
  next.splice(insertAt, 0, merged);
  return { segments: next, mergedAt: insertAt };
}

/**
 * 智能分段：按「每段字符数 / 每段词数 / 每段时长」把过长的句子拆开，只拆不合并。
 * 返回拆前拆后的句数，界面拿来做「468 → 363」那种预览。
 */
function smartSplit(segments, { maxChars = 70, maxWords = 32, maxDuration = 8 } = {}) {
  const limits = {
    maxChars: Math.min(Math.max(Number(maxChars) || 70, 8), 400),
    maxWords: Math.min(Math.max(Number(maxWords) || 32, 4), 200),
    maxDuration: Math.min(Math.max(Number(maxDuration) || 8, 0.5), 120)
  };
  const out = [];
  for (const segment of segments) {
    const duration = segment.end - segment.start;
    const chars = charCount(segment.text);
    const words = wordCount(segment.text);
    const parts = Math.max(
      1,
      Math.ceil(chars / limits.maxChars),
      Math.ceil(words / limits.maxWords),
      Math.ceil(duration / limits.maxDuration)
    );
    if (parts <= 1) { out.push(segment); continue; }
    const pieces = splitTextEvenly(segment.text, parts);
    if (pieces.length <= 1) { out.push(segment); continue; }
    const totalChars = pieces.reduce((sum, piece) => sum + piece.length, 0) || 1;
    let cursor = segment.start;
    pieces.forEach((piece, position) => {
      const share = piece.length / totalChars;
      const isLast = position === pieces.length - 1;
      const end = isLast ? segment.end : round(Math.min(segment.end - MIN_CUE, cursor + duration * share));
      const start = round(cursor);
      out.push({
        ...segment,
        id: position === 0 ? segment.id : randomUUID(),
        start,
        end: Math.max(end, round(start + MIN_CUE)),
        text: piece,
        marked: position === 0 ? segment.marked : false,
        review: ''
      });
      cursor = end;
    });
  }
  return {
    segments: out,
    before: segments.length,
    after: out.length,
    limits,
    changed: out.length !== segments.length
  };
}

/**
 * 字幕分组：把相邻的几句并成一条，用来读起来更连贯或导出更干净。
 * 三种分法：按句数（每 N 句一条）、按间隔（相邻两句离得够近就并）、按字数（每段不超过 N 字）。
 * 按句数的范围对齐 BibiGPT 那个「字幕分组 1–20 条」的滑杆，1 条等于不并。
 * 并起来的那条沿用第一句的编号，引用不会断；只要有一句被标记过高光，整条就仍算高光。
 */
function groupSegments(segments, { mode = 'size', size = 2, maxChars = 60, gap = 0.5 } = {}) {
  if (!['size', 'gap', 'chars'].includes(mode)) throw new Error('请选择字幕分组方式。');
  const perCue = Math.min(Math.max(Math.round(Number(size) || 2), 1), 20);
  const chars = Math.min(Math.max(Math.round(Number(maxChars) || 60), 8), 500);
  const gapSeconds = Math.min(Math.max(Number(gap) || 0.5, 0), 60);
  if (!segments.length) return { segments, before: 0, after: 0, mode };
  const groups = [];
  let current = null;
  for (const segment of segments) {
    const keep = current && (
      (mode === 'size' && current.items.length < perCue) ||
      (mode === 'gap' && segment.start - current.end <= gapSeconds) ||
      (mode === 'chars' && charCount(current.text) + charCount(segment.text) <= chars)
    );
    if (keep) {
      current.items.push(segment);
      current.text = joinText(current.text, segment.text);
      current.end = Math.max(current.end, segment.end);
      current.marked = current.marked || Boolean(segment.marked);
    } else {
      current = {
        id: segment.id,
        start: segment.start,
        end: segment.end,
        text: String(segment.text),
        marked: Boolean(segment.marked),
        review: '',
        items: [segment]
      };
      groups.push(current);
    }
  }
  return {
    segments: groups.map(({ items, ...segment }) => {
      void items;
      return segment;
    }),
    before: segments.length,
    after: groups.length,
    mode,
    perCue,
    chars,
    gap: gapSeconds
  };
}

/**
 * 把一份导入的字幕和现有字幕对齐一下：有多少句落在现有时间范围内、整体偏了多少、
 * 有没有跑到原片时长之外。替换是一步到位的事，所以先把这些说清楚再让人动手。
 */
function alignReport(current, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) throw new Error('导入的字幕里没有句子。');
  const list = Array.isArray(current) ? current : [];
  const lastEnd = (segments) => segments.reduce((max, segment) => Math.max(max, Number(segment.end) || 0), 0);
  const currentEnd = lastEnd(list);
  const incomingEnd = lastEnd(incoming);
  let overlap = 0;
  let beyond = 0;
  const shifts = [];
  let cursor = 0;
  for (const cue of incoming) {
    while (cursor < list.length && list[cursor].end <= cue.start) cursor += 1;
    const hit = list[cursor] && list[cursor].start < cue.end ? list[cursor] : null;
    if (hit) {
      overlap += 1;
      shifts.push(Number(cue.start) - Number(hit.start));
    }
    // 比原片还晚 1 秒以上的句子，基本是拿错了文件或者时间轴被整体平移过。
    if (currentEnd && Number(cue.start) > currentEnd + 1) beyond += 1;
  }
  shifts.sort((a, b) => a - b);
  const medianShift = shifts.length ? round(shifts[Math.floor(shifts.length / 2)]) : 0;
  return {
    currentCount: list.length,
    incomingCount: incoming.length,
    overlap,
    beyond,
    medianShift,
    currentEnd: round(currentEnd),
    incomingEnd: round(incomingEnd),
    replacedAll: true
  };
}

/**
 * 把导入的字幕并进现有字幕。
 * - replace：整份替换（丢弃现有的）。
 * - fill：只补空缺——导入的句子只要和现有任何一句时间重叠就跳过，剩下的按时间插进去。
 * 两种都按时间排序，现有句子的编号（以及引用）不会被改动。
 */
function mergeSubtitles(current, incoming, { mode = 'replace' } = {}) {
  if (!Array.isArray(incoming) || !incoming.length) throw new Error('导入的字幕里没有句子。');
  if (mode === 'replace') {
    return {
      segments: incoming.map(segment => ({ ...segment })), mode,
      added: incoming.length, skipped: 0, skippedCues: [],
      before: (current || []).length, after: incoming.length
    };
  }
  if (mode !== 'fill') throw new Error('请选择导入方式。');
  const list = Array.isArray(current) ? current : [];
  const overlaps = cue => list.some(segment => cue.start < segment.end && cue.end > segment.start);
  const taken = new Set(list.map(segment => segment.id));
  const added = [];
  const skippedCues = [];
  let skipped = 0;
  for (const cue of incoming) {
    if (overlaps(cue)) {
      skipped += 1;
      skippedCues.push({ id: cue.id, start: cue.start, end: cue.end, text: cue.text });
      continue;
    }
    // 编号撞了就换一个，免得保存时 id 重复。
    const id = taken.has(cue.id) ? randomUUID() : cue.id;
    taken.add(id);
    added.push({ ...cue, id });
  }
  const segments = [...list, ...added].sort((a, b) => a.start - b.start);
  return { segments, mode, added: added.length, skipped, skippedCues, before: list.length, after: segments.length };
}

/**
 * 烧录用的逐句文本：译文层缺译文时退回原文，绝不让 undefined 进 SRT。
 * 返回 { segments, fallback }，fallback 是「本该有译文但只能用原文」的句数。
 */
function burnSegments(segments, { mode = 'plain', translation = null } = {}) {
  if (!['plain', 'translated', 'bilingual'].includes(mode)) throw new Error('请选择要烧录的字幕。');
  let fallback = 0;
  const rows = segments.map(segment => {
    if (mode === 'plain') return { ...segment };
    const translated = String(translation?.[segment.id] ?? '').trim();
    if (!translated) { fallback += 1; return { ...segment }; }
    return { ...segment, text: mode === 'translated' ? translated : segment.text + '\n' + translated };
  });
  return { segments: rows, fallback };
}

// ---------------------------------------------------------------- 校对状态

const REVIEW_STATES = ['ok', 'fix'];

/**
 * 校对只记「这句审过了（ok）」或「这句要改（fix）」，没记过就是待审。
 * 单独存一份 id → 状态的表，不塞进字幕本身，避免改时间/文字时把审核结论冲掉。
 */
function reviewStats(segments, review = {}) {
  let ok = 0;
  let fix = 0;
  for (const segment of segments) {
    const state = review?.[segment.id];
    if (state === 'ok') ok += 1;
    else if (state === 'fix') fix += 1;
  }
  const total = segments.length;
  return { total, ok, fix, todo: Math.max(0, total - ok - fix), done: ok + fix };
}

function setReview(review, id, state) {
  const next = { ...(review || {}) };
  if (!REVIEW_STATES.includes(state)) delete next[id];
  else next[id] = state;
  return next;
}

/** 只保留还在项目里的句子的审核记录，删句/合并后不留垃圾。 */
function pruneReview(review, segments) {
  const ids = new Set(segments.map(segment => segment.id));
  const next = {};
  for (const [id, state] of Object.entries(review || {})) {
    if (ids.has(id) && REVIEW_STATES.includes(state)) next[id] = state;
  }
  return next;
}

// ---------------------------------------------------------------- 导出

function two(value) {
  return String(value).padStart(2, '0');
}

function timeStamp(seconds, separator) {
  const total = Math.max(0, Math.round(Number(seconds) * 1000));
  const hours = Math.floor(total / 3600000);
  const minutes = Math.floor(total / 60000) % 60;
  const secs = Math.floor(total / 1000) % 60;
  return `${two(hours)}:${two(minutes)}:${two(secs)}${separator}${String(total % 1000).padStart(3, '0')}`;
}

function shortStamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) * 1000));
  return `${two(Math.floor(total / 60000))}:${two(Math.floor(total / 1000) % 60)}`;
}

function lrcStamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) * 1000));
  return `[${two(Math.floor(total / 60000))}:${two(Math.floor(total / 1000) % 60)}.${two(Math.floor((total % 1000) / 10))}]`;
}

const FORMATS = {
  srt: { label: 'SRT', hint: '通用字幕', extension: 'srt' },
  vtt: { label: 'VTT', hint: '网页 / 播放器', extension: 'vtt' },
  txt: { label: 'TXT', hint: '时间戳 + 文本', extension: 'txt' },
  lrc: { label: 'LRC', hint: '音乐播放器歌词', extension: 'lrc' },
  json: { label: 'JSON', hint: '结构化数据', extension: 'json' }
};

const LAYERS = {
  plain: '原字幕',
  translated: '译文字幕',
  bilingual: '双语'
};

/** 按语言层取一句的文本；译文缺失时返回空串，由调用方决定是跳过还是标记。 */
function layerText(segment, layer, translation) {
  const translated = String(translation?.[segment.id] ?? '').trim();
  if (layer === 'translated') return translated;
  if (layer === 'bilingual') return translated ? `${segment.text}\n${translated}` : String(segment.text);
  return String(segment.text);
}

function subtitleExport(segments, { format = 'srt', layer = 'plain', translation = null, title = '' } = {}) {
  const key = String(format);
  if (!FORMATS[key]) throw new Error('请选择要导出的字幕格式。');
  if (!Object.prototype.hasOwnProperty.call(LAYERS, layer)) throw new Error('请选择要导出的字幕语言。');
  if (layer !== 'plain' && !translation) throw new Error('这个项目还没有译文，先翻译字幕再导译文。');
  const rows = segments.map(segment => ({
    start: segment.start,
    end: segment.end,
    text: layerText(segment, layer, translation),
    translated: String(translation?.[segment.id] ?? '')
  })).filter(row => row.text.trim());
  const missing = segments.filter(segment => layer !== 'plain' &&
    !String(translation?.[segment.id] ?? '').trim()).length;

  let text = '';
  if (key === 'srt') {
    text = rows.map((row, index) => `${index + 1}\n${timeStamp(row.start, ',')} --> ${timeStamp(row.end, ',')}\n${row.text}\n`).join('\n');
  } else if (key === 'vtt') {
    text = 'WEBVTT\n\n' + rows.map(row => `${timeStamp(row.start, '.')} --> ${timeStamp(row.end, '.')}\n${row.text}\n`).join('\n');
  } else if (key === 'txt') {
    text = rows.map(row => `[${timeStamp(row.start, '.').slice(0, 8)}] ${row.text.replace(/\n/g, ' / ')}`).join('\n') + '\n';
  } else if (key === 'lrc') {
    const header = title ? `[ti:${title}]\n` : '';
    text = header + rows.map(row => `${lrcStamp(row.start)}${row.text.replace(/\n/g, ' / ')}`).join('\n') + '\n';
  } else {
    const duration = rows.length ? rows[rows.length - 1].end : 0;
    text = JSON.stringify({
      title,
      format: 'pianke-subtitles',
      version: 1,
      duration: round(duration),
      segments: rows.map((row, index) => ({
        index: index + 1,
        start: round(row.start),
        end: round(row.end),
        text: row.text.split('\n')[0],
        ...(translation ? { translation: row.translated } : {})
      }))
    }, null, 2) + '\n';
  }
  return { text, extension: FORMATS[key].extension, label: FORMATS[key].label, missing, count: rows.length };
}

/**
 * 烧录前预览：真正会被画进视频的每一句，以及缺译文的句子。
 * 画面里长句会被折行，这里顺便给出折行后的大致行数，方便提前发现「一行太长」。
 */
function burnPreview(segments, { layer = 'plain', translation = null, maxCharsPerLine = 24 } = {}) {
  if (!Object.prototype.hasOwnProperty.call(LAYERS, layer)) throw new Error('请选择要烧录的字幕。');
  if (layer !== 'plain' && !translation) throw new Error('这个项目还没有译文，先翻译字幕再烧录译文。');
  const rows = segments.map((segment, index) => {
    const text = layerText(segment, layer, translation).trim();
    const translated = String(translation?.[segment.id] ?? '').trim();
    const lines = text ? text.split('\n').flatMap(line => {
      const width = Math.max(1, Math.round(maxCharsPerLine));
      return line.length > width ? line.match(new RegExp(`.{1,${width}}`, 'g')) : [line];
    }) : [];
    return {
      index: index + 1,
      id: segment.id,
      start: segment.start,
      end: segment.end,
      text,
      missing: layer !== 'plain' && !translated,
      lines,
      width: Math.max(0, ...lines.map(line => line.length))
    };
  });
  const skipped = rows.filter(row => !row.text);
  const missing = rows.filter(row => row.missing);
  const tooLong = rows.filter(row => row.lines.length > 2);
  return {
    layer,
    rows,
    total: rows.length,
    burnable: rows.length - skipped.length,
    missing: missing.map(row => row.index),
    skipped: skipped.map(row => row.index),
    tooLong: tooLong.map(row => row.index)
  };
}

/**
 * 字幕与译文质量体检：检查时间重叠、过短/过长时长、单行超宽、缺译文以及术语表一致性。
 */
function parseGlossary(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map(item => ({
        source: String(item?.source || '').trim(),
        target: String(item?.target || '').trim()
      }))
      .filter(item => item.source && item.target);
  }
  const text = String(raw || '').trim();
  if (!text) return [];
  const list = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(.+?)\s*(?:->|=>|→|=|:|：)\s*(.+)$/.exec(trimmed);
    if (!match) continue;
    const source = match[1].trim();
    const target = match[2].trim();
    if (source && target) list.push({ source, target });
  }
  return list;
}

function lintSubtitles(segments, {
  translation = null,
  glossary = [],
  maxCjkChars = 42,
  maxLatinChars = 84,
  minDuration = 0.4,
  maxDuration = 12
} = {}) {
  const cues = Array.isArray(segments) ? segments : [];
  const terms = parseGlossary(glossary);
  const hasTranslation = Boolean(translation && typeof translation === 'object' && Object.keys(translation).length);
  const issues = [];
  const counts = {
    total: 0,
    overlap: 0,
    duration: 0,
    length: 0,
    missingTranslation: 0,
    glossary: 0
  };
  const push = (index, seg, kind, severity, message) => {
    issues.push({
      index,
      cueNumber: index + 1,
      id: seg.id,
      start: seg.start,
      kind,
      severity,
      message
    });
    counts.total += 1;
    if (kind === 'overlap') counts.overlap += 1;
    else if (kind === 'duration_short' || kind === 'duration_long') counts.duration += 1;
    else if (kind === 'line_too_long') counts.length += 1;
    else if (kind === 'missing_translation') counts.missingTranslation += 1;
    else if (kind === 'glossary_mismatch') counts.glossary += 1;
  };

  for (let i = 0; i < cues.length; i += 1) {
    const seg = cues[i];
    if (!seg) continue;
    const dur = Number(seg.end) - Number(seg.start);
    if (i > 0 && Number.isFinite(cues[i - 1]?.end) && Number.isFinite(seg.start) && seg.start < cues[i - 1].end - 0.05) {
      push(i, seg, 'overlap', 'error', `与上一句时间重叠（重叠 ${(cues[i - 1].end - seg.start).toFixed(2)}s）`);
    }
    if (Number.isFinite(dur) && dur < minDuration) {
      push(i, seg, 'duration_short', 'warn', `时长过短（${dur.toFixed(2)}s < ${minDuration}s）`);
    } else if (Number.isFinite(dur) && dur > maxDuration) {
      push(i, seg, 'duration_long', 'warn', `时长过长（${dur.toFixed(1)}s > ${maxDuration}s），建议拆分`);
    }

    const rawText = String(seg.text || '').trim();
    const lines = rawText.split(/\r?\n/);
    const cjkCount = (rawText.match(/[\u3400-\u9fff]/g) || []).length;
    const isMostlyCjk = cjkCount * 2 >= rawText.length;
    const limit = isMostlyCjk ? maxCjkChars : maxLatinChars;
    const maxLineLen = Math.max(0, ...lines.map(l => l.trim().length));
    if (lines.length > 2 || maxLineLen > limit) {
      push(i, seg, 'line_too_long', 'warn', lines.length > 2 ? `超过 2 行（${lines.length} 行）` : `单行偏长（${maxLineLen} 字符 > ${limit}）`);
    }

    if (hasTranslation) {
      const translated = String(translation[seg.id] ?? '').trim();
      if (!translated) {
        push(i, seg, 'missing_translation', 'error', '缺少译文');
      } else if (terms.length) {
        const srcLower = rawText.toLowerCase();
        const tgtLower = translated.toLowerCase();
        for (const term of terms) {
          if (srcLower.includes(term.source.toLowerCase()) && !tgtLower.includes(term.target.toLowerCase())) {
            push(i, seg, 'glossary_mismatch', 'warn', `术语不一致：原文含「${term.source}」，译文未使用「${term.target}」`);
          }
        }
      }
    }
  }

  return { issues, counts, checked: cues.length, glossaryCount: terms.length };
}

module.exports = {
  mergeToSentences,
  FORMATS,
  LAYERS,
  REVIEW_STATES,
  MAX_TIME,
  wordCount,
  charCount,
  joinText,
  offsetSegments,
  findMatches,
  replaceMatches,
  applyRules,
  splitTextEvenly,
  splitSegment,
  mergeNeighbours,
  smartSplit,
  groupSegments,
  reviewStats,
  alignReport,
  mergeSubtitles,
  burnSegments,
  setReview,
  pruneReview,
  subtitleExport,
  burnPreview,
  parseGlossary,
  lintSubtitles,
  layerText,
  timeStamp
};
