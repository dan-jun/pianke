'use strict';

// AI 校对：让模型只做「错别字 / 同音误写 / 明显识别错误」这一件事，
// 不许动时间、断句和语气；改完只返回真正变了的句子，由人来决定采不采纳。
// 这里只做分批与结果校验，真正发请求交给 content.generate（同一套密钥与模型设置）。

const content = require('./content.cjs');
const { mapPool, defaultConcurrency } = require('./async-pool.cjs');

const MAX_BATCH_CUES = 40;
const MAX_BATCH_CHARS = 9000;
const MAX_TEXT = 20000;
const TASK = '校对字幕错别字';

const INSTRUCTION = [
  '只校对下面的字幕文字：改正错别字、同音误写、明显的语音识别错误（比如人名、术语写错），以及漏字、多字。',
  '不要改动时间，不要合并或拆分句子，不要改写语气和句式，不要润色，不要补全没说过的内容。看不清的地方保持原样。',
  '只返回真正改动过的句子，没改的不要返回。',
  '返回 JSON 对象 {"items":[{"number":编号,"text":"改好的整句"}]}，编号是每句前面的数字。',
  '把这个 JSON 对象序列化为字符串，放入外层响应的 text 字段。'
].join('');

function normalize(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 按句数和字符数把字幕切批，避免一次塞太多。 */
function planBatches(segments) {
  const batches = [];
  let current = [];
  for (const segment of segments) {
    if (current.length && (current.length >= MAX_BATCH_CUES ||
      content.encodeSubtitleInput(INSTRUCTION, TASK, [...current, segment]).length > MAX_BATCH_CHARS)) {
      batches.push(current);
      current = [];
    }
    current.push(segment);
  }
  if (current.length) batches.push(current);
  return batches;
}

/** 校验模型返回的一批改动：编号合法、不重复、不空、不整句改光。 */
function readSuggestions(answer, batch, { maxChangedRatio = 0.6 } = {}) {
  const parsed = content.parseModelJson(answer, ['items']);
  if (!parsed) throw new Error('校对结果格式有误，请重新校对。');
  if (!Array.isArray(parsed?.items)) throw new Error('校对结果缺少 items，请重新校对。');
  const seen = new Set();
  const items = [];
  for (const item of parsed.items) {
    const number = item?.number;
    if (!Number.isInteger(number) || number < 1 || number > batch.length || seen.has(number)) {
      throw new Error('校对结果包含无效或重复的句子编号，请重新校对。');
    }
    seen.add(number);
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text || text.length > MAX_TEXT) throw new Error('校对结果里有空句子或过长句子，请重新校对。');
    const segment = batch[number - 1];
    // 只差空格的不算改动，别让人白点一次「采纳」。
    if (normalize(text) === normalize(segment.text)) continue;
    items.push({ id: segment.id, index: number, before: segment.text, after: text });
  }
  if (batch.length && items.length > Math.ceil(batch.length * maxChangedRatio)) {
    throw new Error('模型这一批改了 ' + items.length + '/' + batch.length + ' 句，超过「只改错别字」的范围，请换个批次或重试。');
  }
  return items;
}

/**
 * 校对整份字幕。options 直接透传给 content.generate（密钥、服务商、模型、request）。
 * 返回 { items: [{id, before, after}], batches, changed }；没改动的句子不会出现在 items 里。
 */
async function proofreadSubtitles({ segments }, options = {}) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('请先导入字幕再校对。');
  const batches = planBatches(segments);
  // onProgress 只用来报进度，不参与模型调用参数。
  const { onProgress, concurrency, ...modelOptions } = options || {};
  const report = typeof onProgress === 'function' ? onProgress : null;
  let done = 0;
  const perBatch = await mapPool(batches, defaultConcurrency({ ...modelOptions, concurrency }, 3), async (batch) => {
    const result = await content.generate({
      segments: batch,
      prompt: INSTRUCTION,
      question: TASK,
      structured: true,
      structuredKey: 'items',
      requireAllSegments: true
    }, modelOptions);
    const suggestions = readSuggestions(result.text, result.subtitleRows, options);
    done += 1;
    if (report) { try { report(done, batches.length); } catch { /* 进度报不出去不影响校对 */ } }
    return suggestions;
  });
  const items = perBatch.flat();
  return { items, batches: batches.length, changed: items.length, checked: segments.length };
}

module.exports = { proofreadSubtitles, planBatches, readSuggestions, normalize, INSTRUCTION, MAX_BATCH_CUES };
