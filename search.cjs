'use strict';

// Spatio-temporal & cross-modal retrieval over subtitle, OCR, and visual cues:
//   - Centered Interval Tree (structures/interval-index.cjs): O(log N + k) time-window queries
//   - Inverted Index + BM25 + Min-Heap Top-K (structures/inverted-index.cjs): lexical retrieval
//   - SimHash Hyperplane LSH (structures/lsh-index.cjs): cross-modal semantic vector ANN

const spatioTemporalIndex = require('./structures/spatiotemporal-index.cjs');

function tokensOf(text) {
  const raw = String(text || '').toLowerCase();
  const tokens = [];
  for (const match of raw.matchAll(/[a-z0-9_]+/g)) tokens.push(match[0]);
  for (const run of raw.match(/[\u3400-\u9fff]+/g) || []) {
    // Unigrams keep single-character queries working; bigrams carry the meaning.
    for (const character of run) tokens.push(character);
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2));
  }
  return tokens;
}

function buildIndex(items, options = {}) {
  const docs = (items || []).map((item, position) => ({ ...item, position }));
  const spatioTemporal = spatioTemporalIndex.build(
    docs,
    {
      lazyLsh: options.eagerLsh !== true,
      tokensFn: text => [...new Set(tokensOf(text))]
    }
  );
  return { docs, inverted: spatioTemporal.inverted, spatioTemporal };
}

function snippetFor(text, terms) {
  const haystack = String(text || '');
  let at = -1;
  for (const term of terms) {
    const found = haystack.toLowerCase().indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return haystack.slice(0, 60);
  const from = Math.max(0, at - 24);
  const to = Math.min(haystack.length, at + 48);
  return (from > 0 ? '…' : '') + haystack.slice(from, to) + (to < haystack.length ? '…' : '');
}

function holdsTerm(text, terms) {
  const haystack = String(text || '').toLowerCase();
  return terms.some(term => haystack.includes(term));
}

function formatHit(doc, rawScore, terms, extra = {}) {
  const text = doc.text || doc.ocrText || doc.visualText || '';
  return {
    id: doc.id,
    projectId: doc.projectId,
    projectTitle: doc.projectTitle,
    start: doc.start,
    ...(Number.isFinite(doc.end) ? { end: doc.end } : {}),
    ...(doc.modality ? { modality: doc.modality } : {}),
    text: doc.text,
    score: Number(rawScore.toFixed(4)),
    // 只命中项目名的句子要说明「为什么算命中」，否则片段里看不到关键词，像是搜错了。
    snippet: (!terms.length || holdsTerm(text, terms))
      ? snippetFor(text, terms)
      : `项目「${doc.projectTitle || '未命名'}」· ${snippetFor(text, [])}`,
    ...extra
  };
}

function search(index, query, {
  limit = 20,
  timeWindow = null,
  modalities = null,
  mode = 'bm25',
  queryVector = null,
  projectId = undefined
} = {}) {
  const terms = [...new Set(tokensOf(query))];
  const hasWindow = Array.isArray(timeWindow) && timeWindow.length === 2 &&
    Number.isFinite(timeWindow[0]) && Number.isFinite(timeWindow[1]) && timeWindow[0] < timeWindow[1];
  const hasAdvanced = hasWindow || Boolean(modalities) || Boolean(queryVector) ||
    projectId !== undefined || (mode && mode !== 'bm25');

  if (!index?.docs?.length) return [];
  if (!hasAdvanced) {
    if (!terms.length) return [];
    const count = Math.max(1, Math.min(100, limit));
    return index.inverted.search(query, { limit: count, textFirst: true }).map(hit => {
      const doc = index.docs[hit.id];
      return formatHit(doc, hit.score, terms);
    });
  }

  if (!terms.length && !queryVector && !hasWindow) return [];
  const count = Math.max(1, Math.min(100, limit));
  const st = index.spatioTemporal || spatioTemporalIndex.build(index.docs);
  const hits = st.search({
    query,
    queryVector,
    timeWindow: hasWindow ? timeWindow : null,
    projectId,
    modalities,
    limit: count,
    mode: mode === 'bm25' && (hasWindow || queryVector) ? 'hybrid' : mode,
    textFirst: true
  });
  return hits.map(hit => {
    const doc = index.docs[hit.doc.docIndex] || hit.doc;
    return formatHit(doc, hit.score, terms, {
      bm25: Number(hit.bm25.toFixed(4)),
      semantic: Number(hit.semantic.toFixed(4)),
      temporal: Number(hit.temporal.toFixed(4))
    });
  });
}

function searchJoint(index, options = {}) {
  return search(index, options.query || '', { mode: 'hybrid', ...options });
}

function queryTimeWindow(index, start, end, options = {}) {
  if (!index?.docs?.length) return [];
  const st = index.spatioTemporal;
  if (st) return st.queryTimeWindow(start, end, options);
  return index.docs.filter(d => d.start < end && (d.end ?? d.start + 1) > start);
}

/**
 * 可选本地 Embedding 接口调用（兼容 Ollama / llama.cpp / OpenAI `/embeddings`）。
 * 失败或未配置时返回 null，调用方无缝回退到纯离线的 BM25 + SimHash LSH 检索。
 */
async function fetchLocalEmbedding(text, { baseUrl = '', model = '', key = '', fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const cleanText = String(text || '').trim();
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (!cleanText || !cleanBase || !model || typeof fetchImpl !== 'function') return null;
  const endpoint = /\/embeddings$/i.test(cleanBase) ? cleanBase : cleanBase + '/embeddings';
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: key ? { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model, input: cleanText.slice(0, 4000) })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const vec = data?.data?.[0]?.embedding || data?.embedding;
    return Array.isArray(vec) && vec.length >= 8 && vec.every(n => Number.isFinite(n)) ? vec : null;
  } catch {
    return null;
  }
}

module.exports = { tokensOf, buildIndex, search, searchJoint, queryTimeWindow, snippetFor, fetchLocalEmbedding };
