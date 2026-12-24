const content = require('./content.cjs');
const { mapPool, defaultConcurrency } = require('./async-pool.cjs');

const MAX_BATCH_CUES = 40;
const MAX_BATCH_CHARS = 12000;

// 从模型输出里抠出 translations 数组：复用 content.parseModelJson（含思维链剥离与 LaTeX 非法转义修复），
// 同时容忍 ```json 围栏、前后说明文字以及裸 JSON 数组。
function normalizeTranslationsEnvelope(parsed) {
  if (Array.isArray(parsed)) return { translations: parsed };
  if (Array.isArray(parsed && parsed.translations)) return parsed;
  if (Array.isArray(parsed && parsed.items)) return { translations: parsed.items };
  return null;
}

function tryParseJsonWithRepair(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(content.repairInvalidJsonEscapes(raw));
    } catch {
      return null;
    }
  }
}

function extractTranslations(text) {
  const source = String(text || "").trim();
  if (!source) return null;
  const fromModelJson = normalizeTranslationsEnvelope(content.parseModelJson(source, ['translations'], 'items'));
  if (fromModelJson) return fromModelJson;

  // 兜底：若模型输出在说明文字后直接附带裸 JSON 数组 [...]（含未转义 LaTeX），扫描平衡方括号再解析。
  const cleaned = source.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '[') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (depth > 0 && ch === '"') {
      quoted = true;
    } else if (depth > 0 && ch === ']') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed = normalizeTranslationsEnvelope(tryParseJsonWithRepair(cleaned.slice(start, i + 1)));
        if (parsed) return parsed;
        start = -1;
      }
    }
  }
  return null;
}

function normalizeGlossary(glossary) {
  if (!Array.isArray(glossary)) return [];
  return glossary
    .map(item => ({
      source: String(item?.source || '').trim().slice(0, 80),
      target: String(item?.target || '').trim().slice(0, 80)
    }))
    .filter(item => item.source && item.target)
    .slice(0, 60);
}

async function translateSubtitles(
  { segments, targetLanguage, glossary = [], existingTranslations = null, signal = null, onBatchComplete = null },
  options = {}
) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('请先导入字幕。');
  if (typeof targetLanguage !== 'string' || !targetLanguage.trim() || targetLanguage.length > 100) throw new Error('请选择有效的翻译语言。');
  const ids = new Set();
  for (const segment of segments) {
    if (!segment || typeof segment.id !== 'string' || !segment.id.trim() || ids.has(segment.id) ||
        typeof segment.text !== 'string' || !segment.text.trim() || !Number.isFinite(segment.start) ||
        !Number.isFinite(segment.end) || segment.start < 0 || segment.end <= segment.start) {
      throw new Error('字幕数据不完整或编号重复，请重新导入字幕。');
    }
    ids.add(segment.id);
  }

  // 支持断点续译：已有有效译文的句子直接保留，只翻译剩余未译句子。
  const mergedTranslations = {};
  const pendingSegments = [];
  for (const segment of segments) {
    const existing = existingTranslations && typeof existingTranslations[segment.id] === 'string'
      ? existingTranslations[segment.id].trim()
      : '';
    if (existing) {
      mergedTranslations[segment.id] = existing;
    } else {
      pendingSegments.push(segment);
    }
  }
  if (!pendingSegments.length) {
    return { translations: mergedTranslations, resumed: true, paused: false, completedCount: segments.length, totalCount: segments.length };
  }

  const batches = [];
  let batch = [];
  let size = 0;
  for (const segment of pendingSegments) {
    // Count the encoded input, including escaping and metadata, to bound each request.
    const cost = JSON.stringify({ number: 999, start: segment.start, end: segment.end, text: segment.text }).length + 1;
    if (cost > MAX_BATCH_CHARS) throw new Error('单条字幕过长，无法翻译。');
    if (batch.length && (batch.length >= MAX_BATCH_CUES || size + cost > MAX_BATCH_CHARS)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(segment);
    size += cost;
  }
  if (batch.length) batches.push(batch);

  const terms = normalizeGlossary(glossary);
  const glossaryNote = terms.length
    ? '\n术语表（必须严格统一译法）：' + terms.map(t => `${t.source} => ${t.target}`).join('；') + '。'
    : '';
  const prompt = `将每条字幕翻译成 ${JSON.stringify(targetLanguage.trim())}。保留每条字幕对应关系，不合并、不遗漏。` +
    glossaryNote +
    '返回 JSON 对象 {"translations":[{"number":字幕编号,"text":"译文"}]}，编号从 1 开始，必须每个编号恰好出现一次。' +
    '将该 JSON 对象序列化为字符串，放入外层响应的 text 字段。';
  const retryPrompt = '把每条字幕翻译成 ' + JSON.stringify(targetLanguage.trim()) +
    '，保持条目数与顺序。' + glossaryNote + '只输出 JSON 数组，每项形如 {"number":1,"text":"译文"}，不要任何解释。';

  let paused = false;
  let completedBatches = 0;
  const concurrency = signal ? 1 : defaultConcurrency(options, 3);
  await mapPool(batches, concurrency, async (current) => {
    if (signal?.aborted) {
      paused = true;
      return;
    }
    const result = await content.generate({ segments: current, prompt, question: '逐条翻译字幕', structured: true }, options);
    let parsed = extractTranslations(result.text);
    if (!parsed) {
      // 重试一次：提示词压到最短，只求一个 JSON 数组。
      const retry = await content.generate({ segments: current, prompt: retryPrompt, question: '逐条翻译字幕', structured: true }, options);
      parsed = extractTranslations(retry.text);
    }
    if (!parsed) throw new Error('翻译结果格式有误，请重新生成。');
    if (!Array.isArray(parsed?.translations) || parsed.translations.length !== current.length) {
      throw new Error('翻译结果缺少字幕或包含多余编号，请重新生成。');
    }
    const translated = new Map();
    for (const item of parsed.translations) {
      if (!Number.isInteger(item?.number) || item.number < 1 || item.number > current.length ||
          translated.has(item.number) || typeof item.text !== 'string' || !item.text.trim()) {
        throw new Error('翻译结果包含重复或无效编号，或缺少译文，请重新生成。');
      }
      translated.set(item.number, item.text.trim());
    }
    for (let index = 0; index < current.length; index += 1) {
      mergedTranslations[current[index].id] = translated.get(index + 1);
    }
    completedBatches += 1;
    if (typeof onBatchComplete === 'function') {
      try { onBatchComplete({ ...mergedTranslations }, completedBatches, batches.length); } catch { /* ignore */ }
    }
  });
  return {
    translations: mergedTranslations,
    paused,
    resumed: Object.keys(existingTranslations || {}).length > 0,
    completedCount: Object.keys(mergedTranslations).length,
    totalCount: segments.length
  };
}

module.exports = { translateSubtitles, extractTranslations, normalizeGlossary };
