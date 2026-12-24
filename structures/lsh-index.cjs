'use strict';

/**
 * Signed Random Projection (SimHash / Hyperplane LSH) + Feature Hashing
 * - 特征哈希将文本 / 多模态标签映射到 L2 归一化向量 v ∈ R^dim
 * - 使用稀疏随机超平面 (Achlioptas / Charikar SimHash) 生成 L 张 b-bit 哈希表
 * - 支持多表精确桶查询与 1-bit Multi-Probe 回退，避免 O(N) 线性向量扫描
 */

const DEFAULT_DIM = 64;
const DEFAULT_TABLES = 8;
const DEFAULT_BITS = 14;

function fnv1a(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 提取文本与多模态特征词条（ASCII 词 + 前缀、中文单字/双字/三字、多模态标记）。
 */
function extractFeatures(doc) {
  const feats = [];
  const addText = (raw, weight) => {
    const s = String(raw || '').toLowerCase();
    if (!s) return;
    for (const m of s.matchAll(/[a-z0-9_]+/g)) {
      const w = m[0];
      feats.push([w, weight]);
      if (w.length >= 5) feats.push(['p:' + w.slice(0, 4), weight * 0.55]);
    }
    for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
      for (let i = 0; i < run.length; i += 1) {
        feats.push([run[i], weight * 0.45]);
        if (i + 1 < run.length) feats.push([run.slice(i, i + 2), weight]);
        if (i + 2 < run.length) feats.push([run.slice(i, i + 3), weight * 0.75]);
      }
    }
  };

  if (typeof doc === 'string') {
    addText(doc, 1.0);
    return feats;
  }

  addText(doc?.text, 1.0);
  if (doc?.ocrText) addText(doc.ocrText, 0.95);
  if (doc?.visualText) addText(doc.visualText, 0.9);
  if (doc?.visualTags) {
    const tags = Array.isArray(doc.visualTags) ? doc.visualTags.join(' ') : doc.visualTags;
    addText(tags, 0.85);
  }
  if (doc?.projectTitle) addText(doc.projectTitle, 0.4);
  if (doc?.modality) feats.push(['modal:' + String(doc.modality).toLowerCase(), 0.35]);
  return feats;
}

/**
 * 将文档或查询映射为 L2 归一化的定长语义特征向量。
 * 若 doc.vector 已提供数值数组，则直接归一化复用。
 */
function embedText(doc, { dim = DEFAULT_DIM } = {}) {
  const vec = new Float32Array(dim);
  if (doc && (Array.isArray(doc.vector) || ArrayBuffer.isView(doc.vector)) && doc.vector.length === dim) {
    let norm = 0;
    for (let i = 0; i < dim; i += 1) {
      const v = Number(doc.vector[i]) || 0;
      vec[i] = v;
      norm += v * v;
    }
    if (norm > 0) {
      const inv = 1 / Math.sqrt(norm);
      for (let i = 0; i < dim; i += 1) vec[i] *= inv;
    }
    return vec;
  }

  const feats = extractFeatures(doc);
  if (!feats.length) return vec;
  const counts = new Map();
  for (let i = 0; i < feats.length; i += 1) {
    const [term, w] = feats[i];
    counts.set(term, (counts.get(term) || 0) + w);
  }
  const mask = dim - 1;
  const isPow2 = (dim & mask) === 0;
  for (const [term, tf] of counts.entries()) {
    const h1 = fnv1a(term, 2166136261);
    const h2 = fnv1a(term, 0x9e3779b9);
    const idx = isPow2 ? (h1 & mask) : (h1 % dim);
    const sign = (h2 & 1) ? 1 : -1;
    vec[idx] += sign * (1 + Math.log(1 + tf));
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) norm += vec[i] * vec[i];
  if (norm > 0) {
    const inv = 1 / Math.sqrt(norm);
    for (let i = 0; i < dim; i += 1) vec[i] *= inv;
  }
  return vec;
}

function cosineSimilarity(a, b) {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) dot += a[i] * b[i];
  return dot;
}

function isZeroVector(v) {
  for (let i = 0; i < v.length; i += 1) if (v[i] !== 0) return false;
  return true;
}

/**
 * 构建多表 SimHash LSH 索引：O(N * tables * bits * projK)。
 */
function build(docs, {
  dim = DEFAULT_DIM,
  tables = DEFAULT_TABLES,
  bits = DEFAULT_BITS,
  projK = 8,
  seed = 20261214
} = {}) {
  const safeBits = Math.max(1, Math.min(30, Math.floor(Number(bits) || DEFAULT_BITS)));
  const safeTables = Math.max(1, Math.floor(Number(tables) || DEFAULT_TABLES));
  const list = Array.isArray(docs) ? docs : [];
  const rand = createRng(seed);
  const effectiveProjK = Math.max(2, Math.min(dim, projK));

  // 每个超平面采样 effectiveProjK 个坐标和符号 (±1)
  const totalPlanes = safeTables * safeBits;
  const planeIdx = new Uint16Array(totalPlanes * effectiveProjK);
  const planeSign = new Int8Array(totalPlanes * effectiveProjK);
  for (let p = 0; p < totalPlanes; p += 1) {
    const base = p * effectiveProjK;
    for (let k = 0; k < effectiveProjK; k += 1) {
      planeIdx[base + k] = Math.floor(rand() * dim);
      planeSign[base + k] = rand() < 0.5 ? 1 : -1;
    }
  }

  const vectors = new Array(list.length);
  const buckets = Array.from({ length: safeTables }, () => new Map());

  function signatureFor(vec, tableIdx) {
    let sig = 0;
    const planeBase = tableIdx * safeBits;
    for (let b = 0; b < safeBits; b += 1) {
      const base = (planeBase + b) * effectiveProjK;
      let dot = 0;
      for (let k = 0; k < effectiveProjK; k += 1) {
        dot += vec[planeIdx[base + k]] * planeSign[base + k];
      }
      if (dot >= 0) sig |= (1 << b);
    }
    return sig >>> 0;
  }

  for (let i = 0; i < list.length; i += 1) {
    const vec = embedText(list[i], { dim });
    vectors[i] = vec;
    if (isZeroVector(vec)) continue;
    for (let t = 0; t < safeTables; t += 1) {
      const sig = signatureFor(vec, t);
      let bucket = buckets[t].get(sig);
      if (!bucket) {
        bucket = [];
        buckets[t].set(sig, bucket);
      }
      bucket.push(i);
    }
  }

  return {
    dim,
    tables: safeTables,
    bits: safeBits,
    size() {
      return list.length;
    },
    vectorAt(i) {
      return vectors[i];
    },
    /**
     * LSH 近似最近邻检索：只对桶碰撞候选计算精确余弦相似度。
     * @returns {{ hits: Array<{ id, index, score }>, candidatesEvaluated: number }}
     */
    query(queryInput, { topK = 30, probeFlip = 1, minCandidates = 0, allowedIndices = null, filterFn = null } = {}) {
      if (!list.length || topK <= 0) return { hits: [], candidatesEvaluated: 0 };
      const qVec = (ArrayBuffer.isView(queryInput) && queryInput.length === dim)
        ? queryInput
        : embedText(queryInput, { dim });
      if (isZeroVector(qVec)) return { hits: [], candidatesEvaluated: 0 };

      const targetMin = Math.max(minCandidates, topK * 2);
      const seen = new Set();
      const candidates = [];

      const collectBucket = (t, sig) => {
        const bucket = buckets[t].get(sig);
        if (!bucket) return;
        for (let j = 0; j < bucket.length; j += 1) {
          const idx = bucket[j];
          if (seen.has(idx)) continue;
          seen.add(idx);
          if (allowedIndices && !allowedIndices.has(idx)) continue;
          if (filterFn && !filterFn(list[idx], idx)) continue;
          candidates.push(idx);
        }
      };

      const sigs = new Uint32Array(safeTables);
      for (let t = 0; t < safeTables; t += 1) {
        sigs[t] = signatureFor(qVec, t);
        collectBucket(t, sigs[t]);
      }

      // 若精确桶候选过少，执行 1-bit Multi-Probe 扩展
      if (probeFlip >= 1 && candidates.length < targetMin) {
        for (let b = 0; b < safeBits && candidates.length < targetMin; b += 1) {
          const mask = 1 << b;
          for (let t = 0; t < safeTables; t += 1) {
            collectBucket(t, (sigs[t] ^ mask) >>> 0);
          }
        }
      }

      const scored = [];
      for (let i = 0; i < candidates.length; i += 1) {
        const idx = candidates[i];
        const sim = cosineSimilarity(qVec, vectors[idx]);
        if (sim > 0) scored.push({ id: list[idx]?.id ?? idx, index: idx, score: sim });
      }
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      return {
        hits: scored.slice(0, topK),
        candidatesEvaluated: candidates.length
      };
    }
  };
}

module.exports = { build, embedText, cosineSimilarity, extractFeatures, DEFAULT_DIM, DEFAULT_TABLES, DEFAULT_BITS };
