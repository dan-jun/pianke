'use strict';

const intervalIndex = require('./interval-index.cjs');
const invertedIndex = require('./inverted-index.cjs');
const lshIndex = require('./lsh-index.cjs');
const heap = require('./heap.cjs');

function normalizeModalities(modalities) {
  if (!modalities) return null;
  const list = Array.isArray(modalities) ? modalities : [modalities];
  const set = new Set(list.map(m => String(m || '').trim().toLowerCase()).filter(Boolean));
  return set.size ? set : null;
}

function temporalOverlapScore(doc, winStart, winEnd) {
  const s = doc._ivStart;
  const e = doc._ivEnd;
  const inter = Math.max(0, Math.min(e, winEnd) - Math.max(s, winStart));
  if (inter <= 0) return 0;
  const union = Math.max(e, winEnd) - Math.min(s, winStart);
  return union > 0 ? inter / union : 1;
}

function combinedTextFor(item) {
  const parts = [];
  if (item.text) parts.push(String(item.text));
  if (item.ocrText) parts.push(String(item.ocrText));
  if (item.visualText) parts.push(String(item.visualText));
  if (item.visualTags) {
    parts.push(Array.isArray(item.visualTags) ? item.visualTags.join(' ') : String(item.visualTags));
  }
  return parts.join(' ').trim();
}

function lexicalScoreForDoc(docTextLower, titleTextLower, queryTerms) {
  if (!queryTerms.length) return { score: 0, inText: false };
  let hits = 0;
  let titleHits = 0;
  for (let i = 0; i < queryTerms.length; i += 1) {
    const t = queryTerms[i];
    if (docTextLower.includes(t)) hits += 1;
    else if (titleTextLower.includes(t)) titleHits += 1;
  }
  const score = (hits + 0.35 * titleHits) / queryTerms.length;
  return { score, inText: hits > 0 };
}

/**
 * 构建联合时空与跨模态检索索引：
 * - Interval Tree (Edelsbrunner): O(log N + k) 时间窗口检索
 * - Inverted Index + BM25: 词法检索
 * - SimHash LSH: O(L + B) 跨模态语义向量近似最近邻检索
 */
function build(items, {
  dim = lshIndex.DEFAULT_DIM,
  tables = lshIndex.DEFAULT_TABLES,
  bits = lshIndex.DEFAULT_BITS,
  lazyLsh = false,
  tokensFn = null
} = {}) {
  const raw = Array.isArray(items) ? items : [];
  const docs = raw.map((item, idx) => {
    const start = Number.isFinite(item?.start) ? item.start : 0;
    const rawEnd = Number.isFinite(item?.end) && item.end > start ? item.end : start + 1;
    const fullText = combinedTextFor(item || {});
    return {
      ...item,
      id: item?.id ?? idx,
      docIndex: idx,
      position: item?.position ?? idx,
      modality: String(item?.modality || 'subtitle').toLowerCase(),
      start,
      end: rawEnd,
      _ivStart: start,
      _ivEnd: rawEnd,
      _searchableText: fullText,
      _searchableTextLower: fullText.toLowerCase(),
      _titleLower: String(item?.projectTitle || '').toLowerCase()
    };
  });

  const intervalTree = intervalIndex.build(docs.map(doc => ({
    start: doc._ivStart,
    end: doc._ivEnd,
    docIndex: doc.docIndex,
    doc
  })));

  const invertedDocs = docs.map(doc => ({
    id: doc.docIndex,
    text: doc._searchableText,
    projectTitle: doc.projectTitle || '',
    position: doc.position
  }));
  const inverted = invertedIndex.build(invertedDocs);

  let lsh = lazyLsh ? null : lshIndex.build(docs, { dim, tables, bits });
  const ensureLsh = () => {
    if (!lsh) lsh = lshIndex.build(docs, { dim, tables, bits });
    return lsh;
  };

  const defaultTokens = text => {
    const s = String(text || '').toLowerCase();
    const out = s.match(/[a-z0-9_]+/g) || [];
    for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
      for (const ch of run) out.push(ch);
      for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2));
    }
    return [...new Set(out)];
  };
  const tokenize = tokensFn || defaultTokens;

  return {
    docs,
    intervalTree,
    inverted,
    get lsh() {
      return ensureLsh();
    },

    size() {
      return docs.length;
    },

    /** 严格 O(log N + k) 时间窗口查询。 */
    queryTimeWindow(start, end, { modalities = null, projectId = undefined } = {}) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return [];
      const modalSet = normalizeModalities(modalities);
      const rawHits = intervalTree.range(start, end);
      if (!modalSet && projectId === undefined) return rawHits.map(h => h.doc);
      const filtered = [];
      for (let i = 0; i < rawHits.length; i += 1) {
        const d = rawHits[i].doc;
        if (projectId !== undefined && d.projectId !== projectId) continue;
        if (modalSet && !modalSet.has(d.modality)) continue;
        filtered.push(d);
      }
      return filtered;
    },

    /**
     * 联合时空 + 跨模态语义查询。
     * 自适应执行计划：
     * 1. 若指定时间窗口，用 Interval Tree O(log N + k_t) 拿窗口候选；
     * 2. k_t <= 256 或纯时间检索时直接评分返回 O(log N + k_t)；
     * 3. 否则融合倒排 BM25 与 SimHash LSH 语义候选，并用时间/模态/项目条件过滤。
     */
    search({
      query = '',
      queryVector = null,
      timeWindow = null,
      projectId = undefined,
      modalities = null,
      limit = 20,
      mode = 'hybrid',
      textFirst = true,
      weights = { bm25: 0.5, semantic: 0.35, temporal: 0.15 }
    } = {}) {
      const count = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
      if (!docs.length) return [];

      const qText = String(query || '').trim();
      const qTerms = tokenize(qText);
      const hasWindow = Array.isArray(timeWindow) && timeWindow.length === 2 &&
        Number.isFinite(timeWindow[0]) && Number.isFinite(timeWindow[1]) && timeWindow[0] < timeWindow[1];
      const winStart = hasWindow ? timeWindow[0] : -Infinity;
      const winEnd = hasWindow ? timeWindow[1] : Infinity;
      const modalSet = normalizeModalities(modalities);

      const matchesFilter = d => {
        if (projectId !== undefined && d.projectId !== projectId) return false;
        if (modalSet && !modalSet.has(d.modality)) return false;
        if (hasWindow && !(d._ivStart < winEnd && d._ivEnd > winStart)) return false;
        return true;
      };

      const wBm25 = Number.isFinite(weights?.bm25) ? weights.bm25 : 0.5;
      const wSem = Number.isFinite(weights?.semantic) ? weights.semantic : 0.35;
      const wTemp = Number.isFinite(weights?.temporal) ? weights.temporal : 0.15;

      // 路径 1：时间窗口存在，先走 O(log N + k_t) Interval Tree
      let windowDocs = null;
      if (hasWindow) {
        windowDocs = intervalTree.range(winStart, winEnd);
        if (!windowDocs.length) {
          return [];
        }
      }

      // 若没有查询词也没有查询向量，按时间窗口或过滤条件直接返回前 K
      if (!qTerms.length && !queryVector) {
        if (!hasWindow) return [];
        const candidates = [];
        for (let i = 0; i < windowDocs.length; i += 1) {
          const d = windowDocs[i].doc;
          if (!matchesFilter(d)) continue;
          const tScore = temporalOverlapScore(d, winStart, winEnd);
          candidates.push({ doc: d, score: tScore, bm25: 0, semantic: 0, temporal: tScore, inText: true });
        }
        candidates.sort((a, b) => b.score - a.score || a.doc.start - b.doc.start || a.doc.docIndex - b.doc.docIndex);
        return candidates.slice(0, count);
      }

      // 路径 2：时间窗口候选集适中（k_t <= 1024），直接对窗口内候选做局部检索与语义精排 -> O(log N + k_t)
      if (hasWindow && windowDocs.length <= 1024 && mode !== 'bm25-only') {
        const lshIdx = (mode === 'bm25') ? null : ensureLsh();
        const qVec = lshIdx
          ? (queryVector ? lshIndex.embedText({ vector: queryVector }, { dim: lshIdx.dim }) : lshIndex.embedText(qText, { dim: lshIdx.dim }))
          : null;
        const effectiveTextFirst = textFirst && mode !== 'semantic';
        const scored = [];
        for (let i = 0; i < windowDocs.length; i += 1) {
          const d = windowDocs[i].doc;
          if (!matchesFilter(d)) continue;
          const lex = mode === 'semantic' ? { score: 0, inText: true } : lexicalScoreForDoc(d._searchableTextLower, d._titleLower, qTerms);
          const sem = qVec ? Math.max(0, lshIndex.cosineSimilarity(qVec, lshIdx.vectorAt(d.docIndex))) : 0;
          const tScore = temporalOverlapScore(d, winStart, winEnd);
          if (mode === 'semantic') {
            if (sem <= 0.05) continue;
            scored.push({ doc: d, score: sem + wTemp * tScore, bm25: 0, semantic: sem, temporal: tScore, inText: true });
          } else if (mode === 'bm25') {
            if (lex.score <= 0) continue;
            scored.push({ doc: d, score: lex.score + wTemp * tScore, bm25: lex.score, semantic: 0, temporal: tScore, inText: lex.inText });
          } else {
            if (lex.score <= 0 && sem <= 0.05) continue;
            const total = wBm25 * lex.score + wSem * sem + wTemp * tScore;
            scored.push({ doc: d, score: total, bm25: lex.score, semantic: sem, temporal: tScore, inText: lex.inText });
          }
        }
        scored.sort((a, b) =>
          (effectiveTextFirst ? Number(b.inText) - Number(a.inText) : 0) ||
          b.score - a.score ||
          a.doc.position - b.doc.position ||
          a.doc.docIndex - b.doc.docIndex
        );
        return scored.slice(0, count);
      }

      // 路径 3：全局或超大窗口，BM25 倒排 + SimHash LSH 混合检索（过滤条件在检索阶段生效，避免 post-filter 饿死）
      const hasRestrictiveFilter = hasWindow || projectId !== undefined || Boolean(modalSet);
      const candidatePoolSize = Math.min(docs.length, Math.max(count * 4, 60));
      const allowedSet = hasWindow ? new Set(windowDocs.map(w => w.docIndex)) : null;

      const byIdx = new Map();
      if (qText && mode !== 'semantic') {
        const bm25Hits = inverted.search(qText, {
          limit: hasRestrictiveFilter ? docs.length : candidatePoolSize,
          textFirst
        });
        let maxBm25 = 0;
        const filteredBm25 = [];
        for (let i = 0; i < bm25Hits.length; i += 1) {
          const hit = bm25Hits[i];
          const d = docs[hit.id];
          if (!matchesFilter(d)) continue;
          if (hit.score > maxBm25) maxBm25 = hit.score;
          filteredBm25.push({ d, rawBm25: hit.score });
          if (filteredBm25.length >= candidatePoolSize) break;
        }
        maxBm25 = Math.max(1e-9, maxBm25 || 1);
        for (let i = 0; i < filteredBm25.length; i += 1) {
          const { d, rawBm25 } = filteredBm25[i];
          const normBm25 = rawBm25 / maxBm25;
          const inText = qTerms.length ? qTerms.some(t => d._searchableTextLower.includes(t)) : false;
          byIdx.set(d.docIndex, { doc: d, bm25: normBm25, rawBm25, semantic: 0, inText });
        }
      }

      if (mode !== 'bm25' && mode !== 'bm25-only' && (qText || queryVector)) {
        const lshIdx = ensureLsh();
        const lshRes = lshIdx.query(queryVector ? { vector: queryVector } : qText, {
          topK: candidatePoolSize,
          probeFlip: 1,
          allowedIndices: allowedSet,
          filterFn: (projectId !== undefined || modalSet) ? d => matchesFilter(d) : null
        });
        for (let i = 0; i < lshRes.hits.length; i += 1) {
          const hit = lshRes.hits[i];
          const d = docs[hit.index];
          if (!matchesFilter(d)) continue;
          let entry = byIdx.get(d.docIndex);
          if (!entry) {
            const inText = (mode !== 'semantic' && qTerms.length) ? qTerms.some(t => d._searchableTextLower.includes(t)) : true;
            entry = { doc: d, bm25: 0, rawBm25: 0, semantic: hit.score, inText };
            byIdx.set(d.docIndex, entry);
          } else {
            entry.semantic = Math.max(entry.semantic, hit.score);
          }
        }
      }

      const effectiveTextFirst = textFirst && mode !== 'semantic';
      const worst = (a, b) =>
        (effectiveTextFirst ? Number(a.inText) - Number(b.inText) : 0) ||
        a.score - b.score ||
        b.doc.position - a.doc.position ||
        b.doc.docIndex - a.doc.docIndex;

      const top = heap.createMinHeap(worst);
      for (const entry of byIdx.values()) {
        const tScore = hasWindow ? temporalOverlapScore(entry.doc, winStart, winEnd) : 0;
        const total = mode === 'semantic'
          ? entry.semantic + (hasWindow ? wTemp * tScore : 0)
          : wBm25 * entry.bm25 + wSem * entry.semantic + (hasWindow ? wTemp * tScore : 0);
        const candidate = {
          doc: entry.doc,
          score: total,
          bm25: entry.bm25,
          semantic: entry.semantic,
          temporal: tScore,
          inText: entry.inText
        };
        if (heap.size(top) < count) heap.push(top, candidate);
        else if (worst(candidate, heap.peek(top)) > 0) heap.pushPop(top, candidate);
      }

      const out = [];
      while (heap.size(top)) out.push(heap.pop(top));
      out.reverse();
      return out;
    }
  };
}

module.exports = { build, temporalOverlapScore, combinedTextFor };
