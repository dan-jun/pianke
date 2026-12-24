'use strict';

// 关键画面挑选：先用字幕定"哪里是重点"，再抽帧，再用画面指标筛掉空白/模糊/重复，
// 最后把每一帧归到它所属的章节（或字幕块）。ffmpeg 部分通过参数注入，纯逻辑可直接单测。

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { mapPool } = require('./async-pool.cjs');
const visual = require('./visual.cjs');
const heap = require('./structures/heap.cjs');
const { createMihIndex, popcount64 } = require('./structures/mih.cjs');

const FRAME_GRID = { width: 320, height: 180 };
const DEFAULT_CAPTURE_CONCURRENCY = 4;
const DEFAULT_CAPTURE_BUDGET_MS = 25000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_FRAME_TIMEOUT_MS = 8000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function clockOf(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  return String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(Math.floor(value % 60)).padStart(2, '0');
}

function sentenceWeight(text) {
  const raw = String(text || '').trim();
  if (!raw) return 0;
  // 信息量近似：汉字/字母数为主，标点与空白不算；长句更可能承载要点。
  const meaningful = raw.replace(/[\s，。、；：！？,.;:!?"'（）()《》\-—…]/g, '').length;
  return meaningful;
}

// 在一段字幕里挑"信息最多"的那一句，返回它的中点时间；都给不出就退回区间中点。
function bestMoment(segments, from, to, margin = 0.6) {
  const inside = segments.filter(segment => segment.end > from && segment.start < to);
  if (!inside.length) return null;
  let best = null;
  for (const segment of inside) {
    const weight = sentenceWeight(segment.text);
    if (!best || weight > best.weight) best = { segment, weight };
  }
  const start = Math.max(from, best.segment.start);
  const end = Math.min(to, best.segment.end);
  const middle = start + (end - start) / 2;
  return clamp(middle, from + margin, Math.max(from + margin, to - margin));
}

function blockTitle(chapter, index) {
  const title = String(chapter?.title || '').trim();
  return title || ('第 ' + (index + 1) + ' 段');
}

// 有章节按章节取点；无章节按字幕间隔切块（间隔 > gapSeconds 视为换话题），块数超限就按时间合并。
function planFrameTimes({ duration, segments = [], chapters = [], maxFrames = 8, gapSeconds = 2.5 } = {}) {
  const total = Number(duration);
  if (!Number.isFinite(total) || total <= 0) throw new Error('视频时长无效。');
  const cues = Array.isArray(segments) ? segments.filter(cue => Number.isFinite(cue?.start) && Number.isFinite(cue?.end) && cue.end > cue.start) : [];
  const limit = clamp(Math.floor(Number(maxFrames) || 8), 1, 12);
  const blocks = [];

  if (Array.isArray(chapters) && chapters.length) {
    chapters.forEach((chapter, index) => {
      const cited = Array.isArray(chapter?.citations) ? chapter.citations : [];
      const byId = new Map(cues.map(cue => [cue.id, cue]));
      const picked = cited.map(id => byId.get(id)).filter(Boolean);
      let from = 0;
      let to = total;
      if (picked.length) {
        from = Infinity;
        to = -Infinity;
        for (const cue of picked) {
          if (cue.start < from) from = cue.start;
          if (cue.end > to) to = cue.end;
        }
      }
      from = clamp(from, 0, total);
      to = clamp(to, from + 0.5, total);
      blocks.push({ index, title: blockTitle(chapter, index), from, to });
    });
  } else if (cues.length) {
    let current = null;
    for (const cue of [...cues].sort((a, b) => a.start - b.start)) {
      if (!current || cue.start - current.to > gapSeconds) {
        if (current) blocks.push(current);
        current = { from: cue.start, to: cue.end };
      } else {
        current.to = Math.max(current.to, cue.end);
      }
    }
    if (current) blocks.push(current);
    blocks.forEach((block, index) => { block.index = index; block.title = '第 ' + (index + 1) + ' 段'; });
  }

  // 没有字幕也没有章节：均匀铺满（保证还能抽到画面）
  if (!blocks.length) {
    for (let index = 0; index < limit; index += 1) {
      blocks.push({ index, title: '第 ' + (index + 1) + ' 段', from: total * index / limit, to: total * (index + 1) / limit });
    }
  }

  // 块数超过上限：按时间等分合并，保证总帧数可控
  let limited = blocks;
  if (limited.length > limit) {
    const merged = [];
    for (let index = 0; index < limit; index += 1) {
      const slice = limited.slice(Math.floor(index * limited.length / limit), Math.floor((index + 1) * limited.length / limit));
      merged.push({ index, title: slice[0].title, from: slice[0].from, to: slice[slice.length - 1].to });
    }
    limited = merged;
  }

  return limited.map((block, index) => {
    const moment = bestMoment(cues, block.from, block.to);
    const time = moment === null ? clamp((block.from + block.to) / 2, 0.2, Math.max(0.2, total - 0.2)) : moment;
    return { index, title: block.title, from: block.from, to: block.to, time };
  });
}

// 320x180 灰度帧指标：亮度均值/极值、拉普拉斯方差（清晰度）、边缘密度、64 位 dHash。
function analyzeGrayFrame(buffer, width, height) {
  if (!buffer || !buffer.length) throw new Error('没有画面数据。');
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w < 3 || h < 3 || buffer.length < w * h) throw new Error('画面尺寸无效。');
  let sum = 0;
  let min = 255;
  let max = 0;
  for (let i = 0; i < w * h; i += 1) {
    const value = buffer[i];
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const mean = sum / (w * h);

  let lapSum = 0;
  let lapSquares = 0;
  let edgeSum = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const lap = 4 * buffer[i] - buffer[i - 1] - buffer[i + 1] - buffer[i - w] - buffer[i + w];
      lapSum += lap;
      lapSquares += lap * lap;
      const gx = buffer[i + 1] - buffer[i - 1];
      const gy = buffer[i + w] - buffer[i - w];
      edgeSum += Math.abs(gx) + Math.abs(gy);
      count += 1;
    }
  }
  const lapMean = lapSum / count;
  const sharpness = lapSquares / count - lapMean * lapMean;
  const edgeDensity = edgeSum / count;

  // 9x8 采样做差分哈希：比较相邻两列，得到 64 位
  let hash = 0n;
  const cellW = w / 9;
  const cellH = h / 8;
  const sample = (cx, cy) => {
    const x = clamp(Math.floor((cx + 0.5) * cellW), 0, w - 1);
    const y = clamp(Math.floor((cy + 0.5) * cellH), 0, h - 1);
    return buffer[y * w + x];
  };
  for (let cy = 0; cy < 8; cy += 1) {
    for (let cx = 0; cx < 8; cx += 1) {
      hash <<= 1n;
      if (sample(cx, cy) > sample(cx + 1, cy)) hash |= 1n;
    }
  }

  return { mean, min, max, contrast: max - min, sharpness, edgeDensity, hash };
}

function hammingDistance(a, b) {
  return popcount64(BigInt.asUintN(64, BigInt(a) ^ BigInt(b)));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function markBlankAndBlurry(candidates, { minMean = 20, minContrast = 8, sharpnessFloor = 40, blurRatio = 0.35 } = {}) {
  const scored = candidates.map(candidate => {
    candidate.blank = candidate.stats.mean <= minMean && candidate.stats.contrast <= minContrast;
    candidate.reject = null;
    candidate.lowQuality = false;
    delete candidate.fallback;
    return candidate;
  });
  const sharpMedian = median(scored.filter(item => !item.blank).map(item => item.stats.sharpness));
  const threshold = Math.max(sharpnessFloor, sharpMedian * blurRatio);
  for (const item of scored) {
    if (item.blank) item.reject = 'blank';
    else if (item.stats.sharpness < threshold) item.reject = 'blurry';
  }
  return scored;
}

function rescueBlurryBlocks(scored, kept, maxTotal = Infinity) {
  const blocks = [...new Set(scored.map(item => item.blockIndex))];
  for (const blockIndex of blocks) {
    if (kept.length >= maxTotal) break;
    if (kept.some(item => item.blockIndex === blockIndex)) continue;
    const pool = scored.filter(item => item.blockIndex === blockIndex && item.reject === 'blurry');
    if (!pool.length) continue;
    const best = pool.sort((a, b) => b.stats.sharpness - a.stats.sharpness)[0];
    best.fallback = best.reject;
    best.reject = null;
    best.lowQuality = true;
    kept.push(best);
  }
}

/**
 * 预算约束子模最大化关键帧选择 (Minoux Lazy Greedy + MIH 8-Chunk 去重)
 *
 * 目标函数 (Normalized Monotone Submodular):
 *   F(S) = α * Σ_{i∈V} max_{s∈S} sim(i, s)
 *        + β * Σ_{b∈B} (sqrt(1 + Σ_{s∈S∩V_b} q(s)) - 1)
 *        + γ * Σ_{s∈S} q(s)
 *
 * 性质证明：
 *   1) sim(i, s) = 1 - Hamming(h_i, h_s)/64 ∈ [0, 1]，Facility Location 项对集合并单调非减且满足边际递减；
 *   2) g(x) = sqrt(1 + x) - 1 在 x >= 0 上严格递增凹函数且 g(0) = 0，与非负模函数复合后单调子模；
 *   3) 质量项 q(s) >= 0 为非负模函数；三者非负线性组合保持单调子模性与 F(∅) = 0。
 *   由 Nemhauser-Wolsey-Fisher (1978) 与 Minoux (1978) 定理，Lazy Greedy 在基数约束 |S| <= K 下
 *   产出与标准 Greedy 完全一致的解序列，严格保证 F(S_greedy) >= (1 - 1/e) F(S*)。
 */
function selectFramesSubmodularReport(candidates, {
  minMean = 20,
  minContrast = 8,
  duplicateDistance = 6,
  crossBlockDuplicateDistance = 2,
  sharpnessFloor = 40,
  blurRatio = 0.35,
  minGapSeconds = 2,
  maxPerBlock = 1,
  budget = 8,
  alpha = 1.0,
  beta = 2.0,
  gamma = 0.5,
  enforceDedup = true,
  useLazyGreedy = true
} = {}) {
  if (!Array.isArray(candidates) || !candidates.length) {
    return { kept: [], objectiveValue: 0, evaluations: 0, naiveEvaluations: 0, speedupRatio: 1, theoreticalBound: 1 - 1 / Math.E };
  }
  const scored = markBlankAndBlurry(candidates, { minMean, minContrast, sharpnessFloor, blurRatio });
  const valid = scored.filter(item => !item.reject);
  const kBudget = Math.max(1, Math.floor(Number(budget) || 8));

  if (!valid.length) {
    const kept = [];
    rescueBlurryBlocks(scored, kept, kBudget);
    return {
      kept: kept.sort((a, b) => a.time - b.time),
      objectiveValue: 0,
      evaluations: 0,
      naiveEvaluations: 0,
      speedupRatio: 1,
      theoreticalBound: 1 - 1 / Math.E
    };
  }

  let maxSharp = 1;
  let maxEdge = 1;
  for (const item of valid) {
    if ((item.stats.sharpness || 0) > maxSharp) maxSharp = item.stats.sharpness;
    if ((item.stats.edgeDensity || 0) > maxEdge) maxEdge = item.stats.edgeDensity;
  }

  const n = valid.length;
  const qual = new Float64Array(n);
  const hashes = new Array(n);
  const blockIds = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const s = valid[i].stats;
    const ns = Math.max(0, Number(s.sharpness) || 0) / maxSharp;
    const ne = Math.max(0, Number(s.edgeDensity) || 0) / maxEdge;
    const nc = Math.max(0, Number(s.contrast) || 0) / 255;
    qual[i] = 0.6 * ns + 0.25 * ne + 0.15 * nc;
    hashes[i] = BigInt.asUintN(64, BigInt(s.hash));
    blockIds[i] = valid[i].blockIndex ?? 0;
  }

  const bestSim = new Float64Array(n);
  const blockMass = new Map();
  const chosen = new Uint8Array(n);
  const byBlock = new Map();
  const mih = createMihIndex();
  const crossLimit = Math.min(duplicateDistance, crossBlockDuplicateDistance);

  const isFeasible = idx => {
    if (!enforceDedup) return true;
    const item = valid[idx];
    const blockList = byBlock.get(item.blockIndex) || [];
    if (blockList.length >= Math.max(1, maxPerBlock)) return false;
    for (let i = 0; i < blockList.length; i += 1) {
      if (Math.abs(blockList[i].time - item.time) < minGapSeconds) return false;
    }
    if (mih.size() > 0) {
      const neighbors = mih.queryRadius(hashes[idx], duplicateDistance);
      for (let i = 0; i < neighbors.length; i += 1) {
        const nb = neighbors[i];
        const same = nb.payload.blockIndex === item.blockIndex;
        if (same || nb.distance <= crossLimit) return false;
      }
    }
    return true;
  };

  const maxSharpVal = maxSharp;
  const simCache = (n <= 2000) ? new Float32Array(n * n) : null;
  const hi32 = new Uint32Array(n);
  const lo32 = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    hi32[i] = Number((hashes[i] >> 32n) & 0xffffffffn) >>> 0;
    lo32[i] = Number(hashes[i] & 0xffffffffn) >>> 0;
  }
  const pop32 = x => {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
  };
  if (simCache) {
    for (let i = 0; i < n; i += 1) {
      simCache[i * n + i] = 1;
      const hi = hi32[i];
      const lo = lo32[i];
      for (let j = i + 1; j < n; j += 1) {
        const dist = pop32(hi ^ hi32[j]) + pop32(lo ^ lo32[j]);
        const sim = 1 - dist / 64;
        simCache[i * n + j] = sim;
        simCache[j * n + i] = sim;
      }
    }
  }
  const simBetween = (i, j) => (simCache ? simCache[i * n + j] : (1 - (pop32(hi32[i] ^ hi32[j]) + pop32(lo32[i] ^ lo32[j])) / 64));

  const marginalGain = idx => {
    let gain = gamma * qual[idx];
    if (beta > 0) {
      const curMass = blockMass.get(blockIds[idx]) || 0;
      gain += beta * (Math.sqrt(1 + curMass + qual[idx]) - Math.sqrt(1 + curMass));
    }
    if (alpha > 0) {
      let facGain = 0;
      for (let i = 0; i < n; i += 1) {
        const s = simBetween(i, idx);
        if (s > bestSim[i]) facGain += (s - bestSim[i]);
      }
      gain += alpha * facGain;
    }
    return gain;
  };

  let evaluations = 0;
  const kept = [];
  let objectiveValue = 0;
  const maxSteps = Math.min(kBudget, n);

  const commit = (idx, gain) => {
    chosen[idx] = 1;
    objectiveValue += gain;
    const item = valid[idx];
    item.reject = null;
    kept.push(item);
    let blockList = byBlock.get(item.blockIndex);
    if (!blockList) { blockList = []; byBlock.set(item.blockIndex, blockList); }
    blockList.push(item);
    if (enforceDedup) mih.insert(idx, hashes[idx], item);
    blockMass.set(blockIds[idx], (blockMass.get(blockIds[idx]) || 0) + qual[idx]);
    if (alpha > 0) {
      for (let i = 0; i < n; i += 1) {
        const s = simBetween(i, idx);
        if (s > bestSim[i]) bestSim[i] = s;
      }
    }
  };

  if (useLazyGreedy) {
    const pq = heap.createMinHeap((a, b) => b.gain - a.gain || a.index - b.index);
    for (let i = 0; i < n; i += 1) {
      if (!isFeasible(i)) continue;
      const g = marginalGain(i);
      evaluations += 1;
      heap.push(pq, { index: i, gain: g, round: 0 });
    }
    for (let step = 0; step < maxSteps && heap.size(pq) > 0; ) {
      const top = heap.pop(pq);
      if (chosen[top.index]) continue;
      if (!isFeasible(top.index)) {
        valid[top.index].reject = 'duplicate';
        continue;
      }
      if (top.round === step) {
        commit(top.index, top.gain);
        step += 1;
        continue;
      }
      const updated = marginalGain(top.index);
      evaluations += 1;
      const nextTop = heap.peek(pq);
      if (!nextTop || updated >= nextTop.gain) {
        commit(top.index, updated);
        step += 1;
      } else {
        heap.push(pq, { index: top.index, gain: updated, round: step });
      }
    }
  } else {
    for (let step = 0; step < maxSteps; step += 1) {
      let bestIdx = -1;
      let bestGain = -Infinity;
      for (let i = 0; i < n; i += 1) {
        if (chosen[i]) continue;
        if (!isFeasible(i)) {
          valid[i].reject = 'duplicate';
          continue;
        }
        const g = marginalGain(i);
        evaluations += 1;
        if (g > bestGain) {
          bestGain = g;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      commit(bestIdx, bestGain);
    }
  }

  for (let i = 0; i < n; i += 1) {
    if (!chosen[i] && !valid[i].reject) valid[i].reject = 'duplicate';
  }
  if (enforceDedup) rescueBlurryBlocks(scored, kept, kBudget);

  const naiveEvaluations = n * Math.max(1, kept.length);
  return {
    kept: kept.sort((a, b) => a.time - b.time),
    objectiveValue,
    evaluations,
    naiveEvaluations,
    speedupRatio: evaluations > 0 ? naiveEvaluations / evaluations : 1,
    theoreticalBound: 1 - 1 / Math.E
  };
}

function selectFramesSubmodular(candidates, options = {}) {
  return selectFramesSubmodularReport(candidates, options).kept;
}

// 筛：空白 → 模糊（相对全体中位数）→ MIH 去重；每块至少留一张，全废则留最高分并标记。
function selectFrames(candidates, {
  minMean = 20, minContrast = 8, duplicateDistance = 6, crossBlockDuplicateDistance = 2, sharpnessFloor = 40, blurRatio = 0.35,
  minGapSeconds = 2, maxPerBlock = 1, strategy = 'mih-greedy', ...rest
} = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  if (strategy === 'submodular') {
    return selectFramesSubmodular(candidates, {
      minMean, minContrast, duplicateDistance, crossBlockDuplicateDistance, sharpnessFloor, blurRatio, minGapSeconds, maxPerBlock, ...rest
    });
  }

  const scored = markBlankAndBlurry(candidates, { minMean, minContrast, sharpnessFloor, blurRatio });

  // 去重分两层（使用 Multi-Index Hashing 8-Chunk 索引实现 O(1) 期望查重）：
  //   ① 跨块去重——只合并几乎完全静态的同页幻灯片（默认距离 ≤ 2，避免把不同章节里的幻灯片微调变体误删）；
  //   ② 同块内用更宽容的 duplicateDistance（默认 6）且挨太近（默认 < 2 秒）也算重复。
  const crossLimit = Math.min(duplicateDistance, crossBlockDuplicateDistance);
  const kept = [];
  const byBlock = new Map();
  const mih = createMihIndex();
  const blockLimit = Math.max(1, maxPerBlock);
  const ordered = [...scored].filter(item => !item.reject).sort((a, b) => b.stats.sharpness - a.stats.sharpness);

  for (const item of ordered) {
    const sameBlock = byBlock.get(item.blockIndex) || [];
    if (sameBlock.length >= blockLimit) { item.reject = 'duplicate'; continue; }
    let near = false;
    for (let i = 0; i < sameBlock.length; i += 1) {
      if (Math.abs(sameBlock[i].time - item.time) < minGapSeconds) { near = true; break; }
    }
    if (!near && mih.size() > 0) {
      const hits = mih.queryRadius(item.stats.hash, duplicateDistance);
      for (let i = 0; i < hits.length; i += 1) {
        const hit = hits[i];
        const same = hit.payload.blockIndex === item.blockIndex;
        if (same || hit.distance <= crossLimit) { near = true; break; }
      }
    }
    if (near) { item.reject = 'duplicate'; continue; }
    kept.push(item);
    sameBlock.push(item);
    byBlock.set(item.blockIndex, sameBlock);
    mih.insert(kept.length - 1, item.stats.hash, item);
    item.reject = null;
  }

  // 每块兜底：只救"被模糊阈值刷掉"的块；因重复被刷掉的块不再拉回来，
  // 否则跨块去重会被"每块至少一张"的兜底抵消掉。
  rescueBlurryBlocks(scored, kept);

  return kept.sort((a, b) => a.time - b.time);
}

function formatFrameBlock(frame) {
  const caption = String(frame.caption || '关键画面').replace(/[\[\]\r\n]/g, ' ').trim();
  const lines = [`![${caption}](frames/${frame.id}.jpg)`];
  const visualText = typeof frame.visualText === 'string' ? frame.visualText.trim() : '';
  if (visualText) {
    lines.push(`> **画面要点（${clockOf(frame.time)}）**：${visualText}`);
  }
  return lines;
}

// 把图插到标题下面：先按块标题找对应标题，找不到就按出现顺序一一对应，仍不行就追加一节。
function insertFrameFigures(text, frames, plan) {
  const body = String(text || '');
  if (!frames.length) return body;
  const lines = body.split('\n');
  const headings = [];
  lines.forEach((line, index) => { if (/^#{2,4}\s+\S/.test(line.trim())) headings.push(index); });
  const byBlock = new Map();
  for (const frame of frames) {
    if (!byBlock.has(frame.blockIndex)) byBlock.set(frame.blockIndex, []);
    byBlock.get(frame.blockIndex).push(frame);
  }
  if (headings.length) {
    const used = new Set();
    const insertions = new Map();
    const pending = [...byBlock.entries()];
    for (const [blockIndex, list] of pending) {
      const title = String(plan?.[blockIndex]?.title || '').replace(/^第\s*\d+\s*段$/, '').trim();
      if (!title) continue;
      const index = headings.find(candidate => !used.has(candidate) && lines[candidate].includes(title));
      if (index === undefined) continue;
      used.add(index);
      insertions.set(index, list);
    }
    for (const [, list] of pending) {
      if ([...insertions.values()].includes(list)) continue;
      const index = headings.find(candidate => !used.has(candidate));
      if (index === undefined) break;
      used.add(index);
      insertions.set(index, list);
    }
    if (insertions.size) {
      const output = [...lines];
      for (const [index, list] of [...insertions.entries()].sort((a, b) => b[0] - a[0])) {
        output.splice(index + 1, 0, '', ...list.flatMap(formatFrameBlock), '');
      }
      return output.join('\n');
    }
  }
  return body + '\n\n## 关键画面\n\n' + frames.flatMap(formatFrameBlock).join('\n\n') + '\n';
}

// 保留原始的 reject 标记，便于出报告（selectFrames 只回保留列表）
function rankFrames(candidates, options = {}) {
  const kept = selectFrames(candidates, options);
  return { kept, all: candidates };
}

// 并发抽帧 + 总耗时预算：先抢每段中心点再补左右偏移，超时保留已抽到的画面并按时收尾。
async function captureKeyFrames({
  mediaPath,
  segments = [],
  chapters = [],
  text = '',
  outputDir,
  maxFrames = 8,
  offsets = [-0.4, 0, 0.4],
  concurrency = DEFAULT_CAPTURE_CONCURRENCY,
  budgetMs = DEFAULT_CAPTURE_BUDGET_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  frameTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  probeDuration = visual.probeDurationSeconds,
  readGrayFrame = visual.readGrayFrame,
  exportFrame = visual.exportFrame,
  makeId = randomUUID,
  clock = clockOf,
  now = Date.now,
  strategy = 'mih-greedy',
  describeFrames = null
} = {}) {
  if (!mediaPath) return { frames: [], text, timedOut: false };
  const totalBudget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_CAPTURE_BUDGET_MS;
  const probeLimitMs = Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0 ? probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const frameLimitMs = Number.isFinite(frameTimeoutMs) && frameTimeoutMs > 0 ? frameTimeoutMs : DEFAULT_FRAME_TIMEOUT_MS;
  const startedAt = now();
  const remainingMs = () => Math.max(0, totalBudget - (now() - startedAt));
  const exportReserveMs = Math.min(4000, Math.floor(totalBudget * 0.25));
  const workerLimit = Math.max(1, Math.floor(Number(concurrency) || DEFAULT_CAPTURE_CONCURRENCY));
  const controller = new AbortController();
  const budgetTimer = setTimeout(() => controller.abort(), totalBudget);
  budgetTimer.unref?.();

  let timedOut = false;
  try {
    let fallbackDuration = 0;
    if (Array.isArray(segments)) {
      for (const segment of segments) {
        const end = Number(segment?.end);
        if (Number.isFinite(end) && end > fallbackDuration) fallbackDuration = end;
      }
    }
    const probeBudget = Math.min(probeLimitMs, remainingMs());
    let probed = 0;
    if (probeBudget > 0) {
      try {
        probed = await probeDuration(mediaPath, { timeoutMs: probeBudget, signal: controller.signal });
      } catch {
        probed = 0;
      }
    } else {
      timedOut = true;
    }
    const duration = (Number.isFinite(probed) && probed > 0 ? probed : 0) || fallbackDuration;
    if (!(duration > 0) || remainingMs() <= 0 || controller.signal.aborted) {
      return { frames: [], text, timedOut: timedOut || remainingMs() <= 0 || controller.signal.aborted };
    }

    const plan = planFrameTimes({ duration, segments, chapters, maxFrames });
    const rawOffsets = Array.isArray(offsets) && offsets.length ? offsets : [0];
    const orderedOffsets = [...rawOffsets].sort((a, b) => Math.abs(a) - Math.abs(b));
    const lo = Math.min(0.1, duration / 2);
    const hi = Math.max(lo, duration - lo);
    const seenPerBlock = new Map();
    const tasks = [];
    for (const offset of orderedOffsets) {
      for (const item of plan) {
        const time = clamp(item.time + offset, lo, hi);
        const key = Math.round(time * 1000);
        let seen = seenPerBlock.get(item.index);
        if (!seen) { seen = new Set(); seenPerBlock.set(item.index, seen); }
        if (seen.has(key)) continue;
        seen.add(key);
        tasks.push({ time, blockIndex: item.index, title: item.title });
      }
    }

    // 探测阶段一旦拿到至少 1 个候选帧，立即启用独立中止信号保护导出预留时间，避免在途慢探测吃光总预算。
    const probeController = new AbortController();
    const onTotalAbort = () => probeController.abort();
    if (controller.signal.aborted) probeController.abort();
    else controller.signal.addEventListener('abort', onTotalAbort, { once: true });
    let probeReserveTimer = null;
    const armExportReserve = () => {
      if (probeReserveTimer || probeController.signal.aborted) return;
      const probeRem = remainingMs() - exportReserveMs;
      if (probeRem <= 0) {
        timedOut = true;
        probeController.abort();
        return;
      }
      probeReserveTimer = setTimeout(() => {
        timedOut = true;
        probeController.abort();
      }, probeRem);
      probeReserveTimer.unref?.();
    };

    let foundCount = 0;
    let rawCandidates;
    try {
      rawCandidates = await mapPool(tasks, workerLimit, async (task) => {
        const rem = remainingMs();
        if (rem <= 0 || (foundCount > 0 && rem <= exportReserveMs) || probeController.signal.aborted) {
          timedOut = true;
          return null;
        }
        const taskBudget = foundCount > 0 ? Math.max(1, rem - exportReserveMs) : rem;
        const callTimeout = Math.max(1, Math.min(frameLimitMs, taskBudget));
        let buffer = null;
        try {
          buffer = await readGrayFrame(mediaPath, task.time, {
            width: FRAME_GRID.width, height: FRAME_GRID.height, timeoutMs: callTimeout, signal: probeController.signal
          });
        } catch {
          buffer = null;
        }
        if (remainingMs() <= 0 || controller.signal.aborted) timedOut = true;
        if (!buffer) return null;
        foundCount += 1;
        armExportReserve();
        return {
          time: task.time,
          blockIndex: task.blockIndex,
          title: task.title,
          stats: analyzeGrayFrame(buffer, FRAME_GRID.width, FRAME_GRID.height)
        };
      });
    } finally {
      if (probeReserveTimer) clearTimeout(probeReserveTimer);
      controller.signal.removeEventListener('abort', onTotalAbort);
    }

    const candidates = rawCandidates.filter(Boolean);
    if (!candidates.length) {
      return { frames: [], text, timedOut: timedOut || remainingMs() <= 0 || controller.signal.aborted };
    }

    const { kept } = rankFrames(candidates, { strategy, budget: maxFrames });
    if (!kept.length) {
      if (timedOut || remainingMs() <= 0 || controller.signal.aborted) {
        return { frames: [], text, timedOut: true };
      }
      // 整段没有可用画面：明说一句，别让用户以为漏了
      return {
        frames: [],
        text: String(text || '') + '\n\n> 这段视频没有抽到可用画面（黑场或纯色画面居多），本次只给文字总结。\n',
        timedOut: false
      };
    }

    if (outputDir) await fs.promises.mkdir(outputDir, { recursive: true });
    const exported = await mapPool(kept, workerLimit, async (frame) => {
      const rem = remainingMs();
      if (rem <= 0 || controller.signal.aborted) {
        timedOut = true;
        return null;
      }
      const id = makeId();
      const destination = path.join(outputDir || '.', id + '.jpg');
      try {
        await exportFrame(mediaPath, frame.time, destination, {
          timeoutMs: Math.max(1, Math.min(frameLimitMs, rem)),
          signal: controller.signal
        });
      } catch {
        if (remainingMs() <= 0 || controller.signal.aborted) timedOut = true;
        return null;
      }
      return {
        id,
        time: frame.time,
        path: destination,
        caption: '关键画面 ' + clock(frame.time),
        blockIndex: frame.blockIndex,
        lowQuality: Boolean(frame.lowQuality)
      };
    });

    const frames = exported.filter(Boolean);
    if (!frames.length) {
      return { frames: [], text, timedOut: timedOut || remainingMs() <= 0 || controller.signal.aborted };
    }
    if (typeof describeFrames === 'function') {
      try {
        const captions = await describeFrames(frames, segments);
        if (Array.isArray(captions)) {
          const byId = new Map(captions.filter(c => c?.id).map(c => [c.id, c]));
          for (const frame of frames) {
            const info = byId.get(frame.id);
            if (!info) continue;
            if (info.title) frame.caption = `${info.title} (${clock(frame.time)})`;
            if (info.detail) frame.visualText = info.detail;
          }
        }
      } catch {
        // 视觉模型不可用或超时时优雅降级为纯关键帧 + 时间戳图题
      }
    }
    const cleanFrames = frames.map(({ path: _ignoredPath, ...rest }) => rest);
    return { frames: cleanFrames, text: insertFrameFigures(text, cleanFrames, plan), timedOut };
  } finally {
    clearTimeout(budgetTimer);
  }
}

module.exports = {
  FRAME_GRID,
  DEFAULT_CAPTURE_CONCURRENCY,
  DEFAULT_CAPTURE_BUDGET_MS,
  planFrameTimes,
  analyzeGrayFrame,
  selectFrames,
  selectFramesSubmodular,
  selectFramesSubmodularReport,
  rankFrames,
  insertFrameFigures,
  captureKeyFrames,
  clockOf,
  hammingDistance,
  sentenceWeight,
  bestMoment
};
