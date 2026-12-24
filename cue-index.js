(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PiankeCueIndex = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  // 保留原始顺序以匹配线性查找遇到重叠时的结果。
  function build(cues) {
    try {
      if (!Array.isArray(cues) || cues.some(c => !c || !Number.isFinite(c.start) || !Number.isFinite(c.end))) return null;
      const entries = cues.map((cue, i) => ({ cue, i })).sort((a, b) => a.cue.start - b.cue.start || a.i - b.i);
      const max = []; let end = -Infinity; let disjoint = true;
      for (const e of entries) { if (e.cue.start < end || e.cue.end <= e.cue.start) disjoint = false; end = Math.max(end, e.cue.end); max.push(end); }
      return {
        locate(t) {
          if (!Number.isFinite(t)) return null;
          let l = 0, r = entries.length;
          while (l < r) { const m = (l + r) >>> 1; if (entries[m].cue.start <= t) l = m + 1; else r = m; }
          if (disjoint) { const e = entries[l - 1]; return e && e.cue.start <= t && t < e.cue.end ? e.cue : null; }
          let best = null;
          for (let i = l - 1; i >= 0 && max[i] > t; i--) { const e = entries[i]; if (t < e.cue.end && (!best || e.i < best.i)) best = e; }
          return best ? best.cue : null;
        },
        size() { return entries.length; }
      };
    } catch (_) { return null; }
  }
  return { build };
});
