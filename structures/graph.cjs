'use strict';

// 邻接表图：每个节点存一个出边数组（有向）和一份「弱邻居」数组（无向视角）。
// 节点索引用一张手写的开放寻址哈希表从 id 映射到下标，不依赖 Map。

/** FNV-1a：字符串化后的节点 id 压成 32 位无符号整数。O(词长)。 */
function hash(key) {
  let value = 2166136261;
  for (let i = 0; i < key.length; i++) {
    value = Math.imul(value ^ key.charCodeAt(i), 16777619);
  }
  return value >>> 0;
}

/** 建一张初始容量 16 的开放寻址表。O(1)。 */
function table() {
  return { keys: Array(16), values: Array(16), count: 0 };
}

/** 查下标；没命中返回 undefined。O(1) 均摊。 */
function lookup(t, key) {
  let i = hash(key) & (t.keys.length - 1);
  while (t.keys[i] !== undefined) {
    if (t.keys[i] === key) return t.values[i];
    i = (i + 1) & (t.keys.length - 1);
  }
  return undefined;
}

/** 写下标；装载因子超过 0.7 先扩容一倍。O(1) 均摊。 */
function put(t, key, value) {
  if ((t.count + 1) / t.keys.length > 0.7) {
    const oldKeys = t.keys;
    const oldValues = t.values;
    t.keys = Array(oldKeys.length * 2);
    t.values = Array(t.keys.length);
    t.count = 0;
    for (let i = 0; i < oldKeys.length; i++) {
      if (oldKeys[i] !== undefined) put(t, oldKeys[i], oldValues[i]);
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

/** 创建图；directed 为真时只记出边。O(1)。节点 id 支持字符串、数字、布尔。 */
function createGraph({ directed = false } = {}) {
  const index = table();   // id -> 下标
  const list = [];         // 下标 -> { id, out: [下标], weak: [下标], seen: 表(防重复边) }
  let edges = 0;

  /** 把 id 规范化成哈希键：加类型前缀，避免 1 和 '1' 撞在一起。O(长度)。 */
  function key(id) {
    if (!['string', 'number', 'boolean'].includes(typeof id)) throw new TypeError('unsupported node id');
    return typeof id + ':' + String(id);
  }

  function indexOf(id) {
    return lookup(index, key(id));
  }

  /** 加节点（已存在就复用）。均摊 O(1)。 */
  function addNode(id) {
    const k = key(id);
    let i = lookup(index, k);
    if (i === undefined) {
      i = list.length;
      put(index, k, i);
      list.push({ id, out: [], incoming: [], weak: [], seen: table() });
    }
    return i;
  }

  /** 加边；重复边和反向重复边都不重复计数。均摊 O(1)。 */
  function addEdge(a, b) {
    const x = addNode(a);
    const y = addNode(b);
    if (lookup(list[x].seen, String(y))) return false; // 这条边已经有了
    put(list[x].seen, String(y), true);
    list[x].out.push(y);
    list[y].incoming.push(x);
    list[x].weak.push(y);
    if (x !== y) list[y].weak.push(x);
    if (!directed && x !== y) {
      put(list[y].seen, String(x), true);
      list[y].out.push(x);
      list[x].incoming.push(y);
    }
    edges++;
    return true;
  }

  /** 从起点做一次 BFS；weak 为真时走弱邻居（无向视角）。O(V + E)。 */
  function traverse(start, weak, seen) {
    const queue = [start];
    seen[start] = true;
    const result = [];
    // 数组 + 头指针当队列，不用 shift（shift 是 O(n)）。
    for (let head = 0; head < queue.length; head++) {
      const v = queue[head];
      result.push(list[v].id);
      for (const next of weak ? list[v].weak : list[v].out) {
        if (!seen[next]) {
          seen[next] = true;
          queue.push(next);
        }
      }
    }
    return result;
  }

  return {
    addNode,
    addEdge,

    /** 出边邻居 id 列表。O(degree)。 */
    neighbors(id) {
      const i = indexOf(id);
      return i === undefined ? [] : list[i].out.map(j => list[j].id);
    },

    /** 出度。O(1)。 */
    degree(id) {
      const i = indexOf(id);
      return i === undefined ? 0 : list[i].out.length;
    },

    /** 入边邻居 id 列表。O(inDegree)。 */
    inNeighbors(id) {
      const i = indexOf(id);
      return i === undefined ? [] : list[i].incoming.map(j => list[j].id);
    },

    /** 入度。O(1)。 */
    inDegree(id) {
      const i = indexOf(id);
      return i === undefined ? 0 : list[i].incoming.length;
    },

    /** 是否有边 a -> b。O(1) 均摊。 */
    hasEdge(a, b) {
      const x = indexOf(a);
      const y = indexOf(b);
      if (x === undefined || y === undefined) return false;
      return Boolean(lookup(list[x].seen, String(y)));
    },

    /** Kahn 拓扑排序：O(V + E)。 */
    topologicalSort() {
      const n = list.length;
      const inDeg = new Int32Array(n);
      const queue = [];
      for (let i = 0; i < n; i += 1) {
        inDeg[i] = list[i].incoming.length;
        if (inDeg[i] === 0) queue.push(i);
      }
      const order = [];
      for (let head = 0; head < queue.length; head += 1) {
        const v = queue[head];
        order.push(list[v].id);
        for (const next of list[v].out) {
          inDeg[next] -= 1;
          if (inDeg[next] === 0) queue.push(next);
        }
      }
      const hasCycle = order.length !== n;
      const remaining = [];
      if (hasCycle) {
        for (let i = 0; i < n; i += 1) {
          if (inDeg[i] > 0) remaining.push(list[i].id);
        }
      }
      return { order, hasCycle, remaining };
    },

    /** 从一组起点出发，按拓扑顺序返回所有受影响的下游节点：O(V + E)。 */
    reachableFrom(startIds, { topological = true } = {}) {
      const starts = Array.isArray(startIds) ? startIds : [startIds];
      const visited = new Uint8Array(list.length);
      const queue = [];
      for (const id of starts) {
        const idx = indexOf(id);
        if (idx !== undefined && !visited[idx]) {
          visited[idx] = 1;
          queue.push(idx);
        }
      }
      for (let head = 0; head < queue.length; head += 1) {
        const v = queue[head];
        for (const next of list[v].out) {
          if (!visited[next]) {
            visited[next] = 1;
            queue.push(next);
          }
        }
      }
      if (!topological) return queue.map(idx => list[idx].id);

      const inDeg = new Int32Array(list.length);
      for (const v of queue) {
        for (const next of list[v].out) {
          if (visited[next]) inDeg[next] += 1;
        }
      }
      const topoQueue = [];
      for (const v of queue) {
        if (inDeg[v] === 0) topoQueue.push(v);
      }
      const order = [];
      for (let head = 0; head < topoQueue.length; head += 1) {
        const v = topoQueue[head];
        order.push(list[v].id);
        for (const next of list[v].out) {
          if (visited[next]) {
            inDeg[next] -= 1;
            if (inDeg[next] === 0) topoQueue.push(next);
          }
        }
      }
      return order;
    },

    /** 全部节点 id，按加入顺序。O(V)。 */
    nodes() {
      return list.map(node => node.id);
    },

    /** 边数（去重后）。O(1)。 */
    edgeCount() {
      return edges;
    },

    /** 从某点出发的 BFS 顺序；点不存在返回空数组。O(V + E)。 */
    bfs(id) {
      const i = indexOf(id);
      return i === undefined ? [] : traverse(i, false, []);
    },

    /** 弱连通分量（有向图按无向处理）。O(V + E)。 */
    components() {
      const seen = [];
      const result = [];
      for (let i = 0; i < list.length; i++) {
        if (!seen[i]) result.push(traverse(i, true, seen));
      }
      return result;
    }
  };
}

module.exports = { createGraph };
