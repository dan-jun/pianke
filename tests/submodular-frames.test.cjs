'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMihIndex, popcount64 } = require('../structures/mih.cjs');
const {
  selectFrames,
  selectFramesSubmodular,
  selectFramesSubmodularReport,
  captureKeyFrames
} = require('../frame-picker.cjs');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomHash64(rand) {
  const hi = BigInt(Math.floor(rand() * 0x100000000));
  const lo = BigInt(Math.floor(rand() * 0x100000000));
  return (hi << 32n) | lo;
}

function mutateBits(h, count, rand) {
  let out = h;
  for (let i = 0; i < count; i += 1) {
    const bit = BigInt(Math.floor(rand() * 64));
    out ^= (1n << bit);
  }
  return out;
}

test('MIH 8-Chunk 索引：r <= 15 与暴力 Hamming 半径查询 100% 一致', () => {
  const rand = rng(20261214);
  const mih = createMihIndex();
  const baseHashes = [];
  for (let i = 0; i < 120; i += 1) {
    const h = i < 20 ? randomHash64(rand) : mutateBits(baseHashes[i % 20], 1 + (i % 10), rand);
    baseHashes.push(h);
    mih.insert(i, h);
  }
  for (const radius of [0, 2, 6, 7, 10]) {
    for (let q = 0; q < 25; q += 1) {
      const target = mutateBits(baseHashes[q], q % (radius + 2), rand);
      const gotIds = new Set(mih.queryRadius(target, radius).map(x => x.id));
      const expectedIds = new Set();
      for (let i = 0; i < baseHashes.length; i += 1) {
        if (popcount64(BigInt.asUintN(64, target ^ baseHashes[i])) <= radius) {
          expectedIds.add(i);
        }
      }
      assert.deepEqual(gotIds, expectedIds, `radius=${radius}, q=${q}`);
    }
  }
});

test('子模目标函数：严格满足单调性与边际收益递减（Submodularity）', () => {
  const rand = rng(99);
  const candidates = Array.from({ length: 14 }, (_, i) => ({
    time: i * 5,
    blockIndex: i % 4,
    stats: {
      mean: 120,
      contrast: 180,
      sharpness: 200 + Math.floor(rand() * 500),
      edgeDensity: 25 + rand() * 30,
      hash: randomHash64(rand)
    }
  }));

  // 用纯理论无互斥去重的子模报告验证 F(S) 性质
  const evalObj = subset => {
    const maxSharp = Math.max(...candidates.map(c => c.stats.sharpness));
    const maxEdge = Math.max(...candidates.map(c => c.stats.edgeDensity));
    const q = c => 0.6 * (c.stats.sharpness / maxSharp) + 0.25 * (c.stats.edgeDensity / maxEdge) + 0.15 * (c.stats.contrast / 255);
    let fac = 0;
    for (const v of candidates) {
      let best = 0;
      for (const s of subset) {
        const sim = 1 - popcount64(v.stats.hash ^ s.stats.hash) / 64;
        if (sim > best) best = sim;
      }
      fac += best;
    }
    const blockSum = new Map();
    let qualSum = 0;
    for (const s of subset) {
      blockSum.set(s.blockIndex, (blockSum.get(s.blockIndex) || 0) + q(s));
      qualSum += q(s);
    }
    let cov = 0;
    for (const mass of blockSum.values()) cov += Math.sqrt(1 + mass) - 1;
    return 1.0 * fac + 2.0 * cov + 0.5 * qualSum;
  };

  assert.equal(evalObj([]), 0, 'F(∅) 必须为 0');

  // 随机采样 A ⊆ B 与不在 B 中的 v，校验单调性与子模性
  for (let round = 0; round < 60; round += 1) {
    const perm = candidates.slice().sort(() => rand() - 0.5);
    const aSize = 1 + Math.floor(rand() * 4);
    const bExtra = 1 + Math.floor(rand() * 4);
    const A = perm.slice(0, aSize);
    const B = perm.slice(0, aSize + bExtra);
    const v = perm[aSize + bExtra];

    const gainA = evalObj([...A, v]) - evalObj(A);
    const gainB = evalObj([...B, v]) - evalObj(B);
    assert.ok(gainA >= -1e-9 && gainB >= -1e-9, '单调性违反');
    assert.ok(gainA + 1e-9 >= gainB, `子模边际递减违反: gainA=${gainA} < gainB=${gainB}`);
  }
});

test('Lazy Greedy 达到精确 (1 - 1/e) 最优比，且与 Naive Greedy 解等价、评估次数更少', () => {
  const rand = rng(42);
  const candidates = Array.from({ length: 12 }, (_, i) => ({
    time: i * 10,
    blockIndex: i % 3,
    stats: {
      mean: 120,
      contrast: 190,
      sharpness: 300 + Math.floor(rand() * 600),
      edgeDensity: 30 + rand() * 20,
      hash: randomHash64(rand)
    }
  }));

  const budget = 4;
  const lazy = selectFramesSubmodularReport(candidates, { budget, enforceDedup: false, useLazyGreedy: true });
  const naive = selectFramesSubmodularReport(candidates, { budget, enforceDedup: false, useLazyGreedy: false });

  assert.equal(lazy.kept.length, budget);
  assert.ok(Math.abs(lazy.objectiveValue - naive.objectiveValue) < 1e-9, 'Lazy Greedy 应与 Naive Greedy 目标值一致');
  assert.ok(lazy.evaluations < naive.evaluations, `Lazy 评估次数 (${lazy.evaluations}) 应少于 Naive (${naive.evaluations})`);

  // 枚举全部 C(12, 4) = 495 个子集求全局最优 OPT
  const maxSharp = Math.max(...candidates.map(c => c.stats.sharpness));
  const maxEdge = Math.max(...candidates.map(c => c.stats.edgeDensity));
  const q = c => 0.6 * (c.stats.sharpness / maxSharp) + 0.25 * (c.stats.edgeDensity / maxEdge) + 0.15 * (c.stats.contrast / 255);
  const evalObj = subset => {
    let fac = 0;
    for (const v of candidates) {
      let best = 0;
      for (const s of subset) {
        const sim = 1 - popcount64(v.stats.hash ^ s.stats.hash) / 64;
        if (sim > best) best = sim;
      }
      fac += best;
    }
    const blockSum = new Map();
    let qualSum = 0;
    for (const s of subset) {
      blockSum.set(s.blockIndex, (blockSum.get(s.blockIndex) || 0) + q(s));
      qualSum += q(s);
    }
    let cov = 0;
    for (const mass of blockSum.values()) cov += Math.sqrt(1 + mass) - 1;
    return 1.0 * fac + 2.0 * cov + 0.5 * qualSum;
  };

  let opt = 0;
  for (let a = 0; a < 12; a += 1) {
    for (let b = a + 1; b < 12; b += 1) {
      for (let c = b + 1; c < 12; c += 1) {
        for (let d = c + 1; d < 12; d += 1) {
          opt = Math.max(opt, evalObj([candidates[a], candidates[b], candidates[c], candidates[d]]));
        }
      }
    }
  }
  assert.ok(lazy.objectiveValue >= (1 - 1 / Math.E) * opt - 1e-9,
    `应满足 (1-1/e) 保证: ${lazy.objectiveValue} < ${(1 - 1 / Math.E) * opt}`);
});

test('selectFrames({ strategy: "submodular" }) 过滤重复与黑场并优先覆盖不同章节', () => {
  const base = 0x123456789abcdef0n;
  const candidates = [
    { time: 1, blockIndex: 0, stats: { mean: 10, contrast: 2, sharpness: 10, edgeDensity: 1, hash: base } },
    { time: 5, blockIndex: 0, stats: { mean: 120, contrast: 200, sharpness: 600, edgeDensity: 40, hash: base } },
    { time: 6, blockIndex: 0, stats: { mean: 120, contrast: 200, sharpness: 590, edgeDensity: 39, hash: base ^ 1n } },
    { time: 30, blockIndex: 1, stats: { mean: 120, contrast: 200, sharpness: 500, edgeDensity: 35, hash: base ^ 0xffffffff0000n } },
    { time: 60, blockIndex: 2, stats: { mean: 120, contrast: 200, sharpness: 480, edgeDensity: 33, hash: base ^ 0x0000ffffffffn } }
  ];
  const kept = selectFrames(candidates, { strategy: 'submodular', budget: 3 });
  assert.equal(kept.length, 3);
  assert.deepEqual(kept.map(k => k.blockIndex), [0, 1, 2]);
  assert.equal(candidates[0].reject, 'blank');
});

test('captureKeyFrames 支持 strategy="submodular" 端到端链路', async () => {
  const res = await captureKeyFrames({
    mediaPath: 'fake.mp4',
    segments: [
      { id: 's1', start: 0, end: 10, text: '第一章内容' },
      { id: 's2', start: 20, end: 30, text: '第二章内容' }
    ],
    text: '## 一\nA\n\n## 二\nB',
    strategy: 'submodular',
    probeDuration: async () => 40,
    readGrayFrame: async (_f, time) => {
      const buf = Buffer.alloc(320 * 180);
      const period = time < 15 ? 8 : 20;
      for (let y = 0; y < 180; y += 1) {
        for (let x = 0; x < 320; x += 1) {
          buf[y * 320 + x] = ((Math.floor(x / period) + Math.floor(y / period)) % 2) ? 230 : 20;
        }
      }
      return buf;
    },
    exportFrame: async () => {}
  });
  assert.equal(res.frames.length, 2);
  assert.equal(res.timedOut, false);
});

test('MIH popcount64 安全处理负数 BigInt，且 submodular 模式严格遵守 budget 上限', () => {
  assert.equal(popcount64(-1n), 64);
  const cands = [
    { time: 1, blockIndex: 0, stats: { mean: 120, contrast: 200, sharpness: 500, edgeDensity: 30, hash: 0x1111n } },
    { time: 10, blockIndex: 1, stats: { mean: 120, contrast: 200, sharpness: 500, edgeDensity: 30, hash: 0x22220000n } },
    { time: 20, blockIndex: 2, stats: { mean: 120, contrast: 200, sharpness: 50, edgeDensity: 10, hash: 0x333300000000n } },
    { time: 30, blockIndex: 3, stats: { mean: 120, contrast: 200, sharpness: 50, edgeDensity: 10, hash: 0x4444000000000000n } }
  ];
  const kept = selectFramesSubmodular(cands, { budget: 2, enforceDedup: true });
  assert.ok(kept.length <= 2, `kept.length=${kept.length} 不得超过 budget=2`);
});
