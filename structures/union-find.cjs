'use strict';

// 并查集：路径压缩（迭代写法，避免深递归）+ 按秩合并。
// 另外带一个近重复聚类入口：文本两两算双字组 Jaccard，超过阈值就合并。

/** 创建并查集：传元素个数或一个数组（用它的长度）。O(n)。 */
function createUnionFind(input) {
  const size = Array.isArray(input) ? input.length : input;
  if (!Number.isInteger(size) || size < 0) throw new RangeError('invalid size');

  const parent = Array.from({ length: size }, (_, i) => i);
  const rank = Array(size).fill(0);
  let components = size;

  /** 查根；顺手把路径上的节点全指到根上（两步循环，不用递归）。均摊 O(α(n))。 */
  function find(x) {
    if (!Number.isInteger(x) || x < 0 || x >= size) throw new RangeError('invalid index');
    let root = x;
    while (parent[root] !== root) root = parent[root];
    // 第二趟：把路径上每个节点直接挂到根上。
    while (parent[x] !== x) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  }

  /** 合并两组；已经同组返回 false。均摊 O(α(n))。 */
  function union(a, b) {
    a = find(a);
    b = find(b);
    if (a === b) return false;
    // 按秩合并：矮的挂到高的下面，树高才不涨。
    if (rank[a] < rank[b]) {
      const temp = a;
      a = b;
      b = temp;
    }
    parent[b] = a;
    if (rank[a] === rank[b]) rank[a]++;
    components--;
    return true;
  }

  return {
    find,
    union,

    /** 两点是否同组。均摊 O(α(n))。 */
    connected(a, b) {
      return find(a) === find(b);
    },

    /** 还剩几组。O(1)。 */
    count() {
      return components;
    },

    /** 所有分组，组内下标升序、组间按最小下标升序。O(n α(n))。 */
    groups() {
      const byRoot = Array(size);
      const result = [];
      for (let i = 0; i < size; i++) {
        const root = find(i);
        if (!byRoot[root]) {
          byRoot[root] = [];
          result.push(byRoot[root]);
        }
        byRoot[root].push(i);
      }
      return result;
    }
  };
}

/**
 * 近重复文本聚类：两两算双字组 Jaccard，>= threshold 就并起来。
 * O(n²·L)：n 是文本条数，L 是平均长度——只适合几百上千条的量级，
 * 真要做大库得先上 MinHash/LSH 分桶。
 */
function clusterByTexts(texts, threshold) {
  if (!(threshold >= 0 && threshold <= 1)) throw new RangeError('invalid threshold');

  // 每条文本先切成双字组集合（用 Object.create(null) 当集合，不碰 Map/Set）。
  const grams = texts.map(text => {
    const source = String(text);
    const set = Object.create(null);
    for (let i = 0; i + 1 < source.length; i++) set[source.slice(i, i + 2)] = true;
    return Object.keys(set);
  });

  const uf = createUnionFind(texts.length);
  for (let i = 0; i < texts.length; i++) {
    for (let j = 0; j < i; j++) {
      const seen = Object.create(null);
      for (const gram of grams[i]) seen[gram] = true;
      let common = 0;
      for (const gram of grams[j]) if (seen[gram]) common++;
      const total = grams[i].length + grams[j].length - common;
      const similarity = total ? common / total : 1;
      if (similarity >= threshold) uf.union(i, j);
    }
  }
  return uf.groups();
}

module.exports = { createUnionFind, clusterByTexts };
