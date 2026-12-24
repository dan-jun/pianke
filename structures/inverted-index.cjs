'use strict';

// 倒排索引 + BM25 + Top-K 最小堆。
//
// 和「每次查询把全部文档扫一遍打分再整体排序」相比，这里做两件事：
//   1) 建索引时把「词 → 出现过它的文档列表」存下来，查询只遍历命中的文档；
//   2) 取前 K 条用堆，避免把命中集合整体排序。
// 哈希表是手写的开放寻址表，不依赖 Map。

const heap = require('./heap.cjs');

/** FNV-1a：把词压成 32 位无符号整数，当作哈希下标。O(词长)。 */
function hash(key) {
  let value = 2166136261;
  for (let i = 0; i < key.length; i++) {
    value = Math.imul(value ^ key.charCodeAt(i), 16777619);
  }
  return value >>> 0;
}

/** 建一张初始容量 16 的开放寻址表；空位用 undefined 表示。O(1)。 */
function table() {
  return { keys: Array(16), values: Array(16), count: 0 };
}

/** 查键；没命中返回 undefined。O(1) 均摊。 */
function get(t, key) {
  let i = hash(key) & (t.keys.length - 1);
  while (t.keys[i] !== undefined) {
    if (t.keys[i] === key) return t.values[i];
    i = (i + 1) & (t.keys.length - 1);
  }
  return undefined;
}

/** 写键；装载因子超过 0.7 先扩容一倍再写。O(1) 均摊（扩容那一次 O(n)）。 */
function set(t, key, value) {
  if ((t.count + 1) / t.keys.length > 0.7) {
    const oldKeys = t.keys;
    const oldValues = t.values;
    t.keys = Array(oldKeys.length * 2);
    t.values = Array(t.keys.length);
    t.count = 0;
    for (let i = 0; i < oldKeys.length; i++) {
      if (oldKeys[i] !== undefined) set(t, oldKeys[i], oldValues[i]);
    }
  }
  let i = hash(key) & (t.keys.length - 1);
  while (t.keys[i] !== undefined && t.keys[i] !== key) {
    i = (i + 1) & (t.keys.length - 1);
  }
  if (t.keys[i] === undefined) {
    t.keys[i] = key;
    t.count++;
  }
  t.values[i] = value;
}

/**
 * 分词：ASCII 连续段按词切（转小写），中文连续段同时产出单字与双字组。
 * 单字是为了「水」这种一字查询不丢，双字组承载语义。O(文本长度)。
 */
function tokens(text) {
  const source = String(text || '').toLowerCase();
  const out = source.match(/[a-z0-9_]+/g) || [];
  for (const run of source.match(/[\u3400-\u9fff]+/g) || []) {
    for (const character of run) out.push(character);
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

/** 统计单篇文档的词频：词 -> { text, title }；只保留出现过的词。O(文档词数)。 */
function termFrequencies(doc) {
  const textTokens = tokens(doc.text);
  const titleTokens = tokens(doc.projectTitle);
  const local = table();
  for (const [list, field] of [[textTokens, 'text'], [titleTokens, 'title']]) {
    for (const token of list) {
      let counts = get(local, token);
      if (!counts) {
        counts = { text: 0, title: 0 };
        set(local, token, counts);
      }
      counts[field]++;
    }
  }
  return { local, length: Math.max(1, textTokens.length + titleTokens.length) };
}

/**
 * 构建倒排索引。O(T)，T 为全部文档的词数（含哈希扩容摊还）。
 * docs 每项需要 { id, text, projectTitle?, position? }。
 */
function build(docs) {
  const index = table();
  const lengths = [];
  let totalLength = 0;
  let postings = 0;

  docs.forEach((doc, position) => {
    const { local, length } = termFrequencies(doc);
    lengths.push(length);
    totalLength += length;
    // 把这篇文档的每个词挂到倒排表上：posting = { i: 文档下标, text: 词频, title: 词频 }
    for (let slot = 0; slot < local.keys.length; slot++) {
      if (local.keys[slot] === undefined) continue;
      const term = local.keys[slot];
      let list = get(index, term);
      if (!list) {
        list = [];
        set(index, term, list);
      }
      list.push({ i: position, ...local.values[slot] });
      postings++;
    }
  });

  return {
    /**
     * 按 BM25 取前 limit 条。只遍历含该词的文档，再用手写最小堆维护 Top-K。
     * O(P + D log K)：P 为命中文档的倒排总长，D 为候选文档数，K 为 limit。
     */
    search(query, { limit = 20, textFirst = false } = {}) {
      if (!Number.isFinite(limit) || limit <= 0) return [];
      limit = Math.floor(limit);
      if (!limit) return [];

      const seenTerms = table();
      const scores = table();
      const averageLength = totalLength / docs.length;

      for (const term of tokens(query)) {
        if (get(seenTerms, term)) continue; // 同一个词在查询里出现多次，只算一遍
        set(seenTerms, term, true);
        const list = get(index, term);
        if (!list) continue;
        const idf = Math.log(1 + (docs.length - list.length + 0.5) / (list.length + 0.5));
        for (const posting of list) {
          // BM25：k1 = 1.2、b = 0.75，分子里的 2.2 就是 (k1 + 1)。
          const normalizer = 1.2 * (0.25 + 0.75 * lengths[posting.i] / averageLength);
          const score = idf * (
            (posting.text ? posting.text * 2.2 / (posting.text + normalizer) : 0) +
            0.35 * (posting.title ? posting.title * 2.2 / (posting.title + normalizer) : 0)
          );
          const key = String(posting.i);
          let item = get(scores, key);
          if (!item) {
            item = { i: posting.i, score: 0, inText: false };
            set(scores, key, item);
          }
          item.score += score;
          if (posting.text) item.inText = true;
        }
      }

      // 排序口径：正文命中优先 → 分数高的优先 → 原顺序靠前的优先。
      const positionOf = i => (docs[i].position == null ? i : docs[i].position);
      const worst = (a, b) =>
        (textFirst ? Number(a.inText) - Number(b.inText) : 0) ||
        a.score - b.score ||
        positionOf(b.i) - positionOf(a.i) ||
        b.i - a.i;

      // 最小堆里存的是「当前最差的那条」，新元素比它好就顶掉它。
      const top = heap.createMinHeap(worst);
      for (const item of scores.values) {
        if (!item) continue;
        if (heap.size(top) < limit) heap.push(top, item);
        else if (worst(item, heap.peek(top)) > 0) heap.pushPop(top, item);
      }

      const result = [];
      while (heap.size(top)) result.push(heap.pop(top));
      result.reverse(); // 堆从小到大弹出，反转后是最好的在前
      return result.map(item => ({ id: docs[item.i].id, score: item.score }));
    },

    /** 索引规模统计：文档数 / 词条数 / posting 总数。O(1)。 */
    stats() {
      return { docs: docs.length, terms: index.count, postings };
    }
  };
}

module.exports = { build };
