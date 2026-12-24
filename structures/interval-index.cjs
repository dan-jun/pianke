'use strict';

/**
 * Centered Interval Tree (Edelsbrunner):
 * - 构建时间：O(n log n)，树深严格 <= floor(log2 n) + 1
 * - locate(t) 点刺查询：O(log n + k)，k 为包含 t 的区间数
 * - range(a, b) 区间相交查询：O(log n + k log k)，k 为命中区间数（结果按起点升序）
 */
function buildNode(items) {
  if (!items.length) return null;
  const mid = items.length >> 1;
  const center = items[mid].cue.start;

  const leftItems = [];
  const rightItems = [];
  const byStart = [];
  let minStart = Infinity;
  let maxEnd = -Infinity;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const { start, end } = item.cue;
    if (start < minStart) minStart = start;
    if (end > maxEnd) maxEnd = end;
    if (end <= center) leftItems.push(item);
    else if (start > center) rightItems.push(item);
    else byStart.push(item);
  }

  const byEnd = byStart.slice().sort((a, b) => b.cue.end - a.cue.end || a.order - b.order);

  return {
    center,
    minStart,
    maxEnd,
    byStart,
    byEnd,
    left: buildNode(leftItems),
    right: buildNode(rightItems)
  };
}

/** 构建区间索引：O(n log n)。 */
function build(cues) {
  const validRaw = [];
  for (let idx = 0; idx < (cues || []).length; idx += 1) {
    const cue = cues[idx];
    if (cue && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.start < cue.end) {
      validRaw.push({ cue, idx });
    }
  }
  validRaw.sort((a, b) => a.cue.start - b.cue.start || a.idx - b.idx);
  const entries = validRaw.map(item => item.cue);
  const valid = entries.map((cue, order) => ({ cue, order }));

  const root = buildNode(valid);

  return {
    /** 查找起点最早的匹配区间：O(log n + k)，k 为包含 t 的区间数。 */
    locate(t) {
      if (!Number.isFinite(t) || !root) return null;
      let node = root;
      let best = null;
      while (node) {
        if (t < node.minStart || t >= node.maxEnd) break;
        if (t < node.center) {
          if (node.byStart.length) {
            const first = node.byStart[0];
            if (first.cue.start <= t && (!best || first.order < best.order)) {
              best = first;
            }
          }
          node = node.left;
        } else {
          const list = node.byEnd;
          for (let i = 0; i < list.length && list[i].cue.end > t; i += 1) {
            const item = list[i];
            if (!best || item.order < best.order) best = item;
          }
          node = node.right;
        }
      }
      return best ? best.cue : null;
    },

    /** 查询相交区间：O(log n + k log k)，k 为命中区间数。 */
    range(a, b) {
      if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b || !root) return [];
      const hits = [];
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (!node || node.maxEnd <= a || node.minStart >= b) continue;
        if (b <= node.center) {
          const list = node.byStart;
          for (let i = 0; i < list.length && list[i].cue.start < b; i += 1) {
            hits.push(list[i]);
          }
          if (node.left) stack.push(node.left);
        } else if (a >= node.center) {
          const list = node.byEnd;
          for (let i = 0; i < list.length && list[i].cue.end > a; i += 1) {
            hits.push(list[i]);
          }
          if (node.right) stack.push(node.right);
        } else {
          const list = node.byStart;
          for (let i = 0; i < list.length; i += 1) hits.push(list[i]);
          if (node.left) stack.push(node.left);
          if (node.right) stack.push(node.right);
        }
      }
      if (hits.length > 1) hits.sort((x, y) => x.order - y.order);
      return hits.map(item => item.cue);
    },

    /** 查询与点 t 重叠的所有区间（按起点升序）：O(log n + k log k)。 */
    stab(t) {
      if (!Number.isFinite(t) || !root) return [];
      const hits = [];
      let node = root;
      while (node) {
        if (t < node.minStart || t >= node.maxEnd) break;
        if (t < node.center) {
          const list = node.byStart;
          for (let i = 0; i < list.length && list[i].cue.start <= t; i += 1) {
            hits.push(list[i]);
          }
          node = node.left;
        } else {
          const list = node.byEnd;
          for (let i = 0; i < list.length && list[i].cue.end > t; i += 1) {
            hits.push(list[i]);
          }
          node = node.right;
        }
      }
      if (hits.length > 1) hits.sort((x, y) => x.order - y.order);
      return hits.map(item => item.cue);
    },

    /** 返回区间数量：O(1)。 */
    size() {
      return entries.length;
    },

    /** 返回排序后的区间副本：O(n)。 */
    entries() {
      return entries.slice();
    }
  };
}

module.exports = { build };
