'use strict';

const fs = require('node:fs');
const path = require('node:path');

const intervalIndex = require('../structures/interval-index.cjs');
const lshIndex = require('../structures/lsh-index.cjs');
const spatioTemporal = require('../structures/spatiotemporal-index.cjs');
const { createMihIndex, popcount64 } = require('../structures/mih.cjs');
const framePicker = require('../frame-picker.cjs');
const { createProjectDag, recomputeIncremental } = require('../incremental-dag.cjs');
const { planAndAcquireEvidence } = require('../anytime-planner.cjs');
const { verifyGroundedCitations, enforceGroundedCitations } = require('../citation-verifier.cjs');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'runs', 'algo-bench-20261214');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function medianMs(fn, runs = 5) {
  fn(); // warm-up
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

// ===== Exp 1: Spatio-Temporal Cross-Modal Retrieval =====
function runExp1() {
  const rand = rng(202601);
  const topics = [
    '区间树 时间窗口 检索 算法复杂度',
    '子模优化 关键帧 选择 边际收益 近似比',
    '局部敏感哈希 SimHash 余弦相似度 向量',
    '增量计算 依赖图 拓扑排序 脏传播',
    '幻觉检测 引用校验 时间戳 对齐 验证',
    '梯度下降 反向传播 损失函数 优化器',
    '贝尔曼方程 强化学习 策略梯度 价值迭代',
    '注意力机制 Transformer 自注意力 矩阵'
  ];
  const modalities = ['subtitle', 'subtitle', 'subtitle', 'ocr', 'visual', 'chapter'];
  const scales = [2000, 10000, 30000, 60000];
  const rows = [];

  for (const n of scales) {
    const items = [];
    const episodes = Math.max(5, Math.round(n / 600));
    for (let i = 0; i < n; i += 1) {
      const ep = i % episodes;
      const start = (i * 0.6);
      const topic = topics[i % topics.length];
      const mod = modalities[i % modalities.length];
      items.push({
        id: 'cue-' + i,
        projectId: 'ep-' + ep,
        projectTitle: `第 ${ep + 1} 集课程`,
        start,
        end: start + 2.5,
        modality: mod,
        text: `${topic} 第${i}句讲解样本 eps${ep}`,
        ocrText: mod === 'ocr' ? `Formula_${i % 20} O(log N) ${topic}` : '',
        visualText: mod === 'visual' ? `图表推导 ${topic}` : ''
      });
    }

    const buildT0 = performance.now();
    const st = spatioTemporal.build(items, { lazyLsh: false });
    const buildMs = performance.now() - buildT0;

    // 预生成查询与向量
    const queries = Array.from({ length: 40 }, (_, qi) => {
      const center = (qi + 1) * (n * 0.6 / 42);
      const q = topics[qi % topics.length].split(' ').slice(0, 2).join(' ');
      return {
        query: q,
        qVec: lshIndex.embedText(q, { dim: st.lsh.dim }),
        timeWindow: [center, center + 120],
        modalities: qi % 2 === 0 ? ['subtitle', 'ocr'] : null
      };
    });

    // 1a. Time-window range scan: Linear O(N) vs Interval Tree O(log N + k)
    const linearRangeMs = medianMs(() => {
      for (const q of queries) {
        const [a, b] = q.timeWindow;
        const out = [];
        for (let i = 0; i < items.length; i += 1) {
          if (items[i].start < b && items[i].end > a) out.push(items[i]);
        }
      }
    }, 5);

    const treeRangeMs = medianMs(() => {
      for (const q of queries) {
        st.queryTimeWindow(q.timeWindow[0], q.timeWindow[1]);
      }
    }, 5);

    // 1b. Joint Time-Window + Semantic Cosine: Linear O(N * D) vs Spatio-Temporal Index
    const vecs = items.map((_, i) => st.lsh.vectorAt(i));
    const linearJointMs = medianMs(() => {
      for (const q of queries) {
        const [a, b] = q.timeWindow;
        const hits = [];
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i];
          if (!(it.start < b && it.end > a)) continue;
          if (q.modalities && !q.modalities.includes(it.modality)) continue;
          const sim = lshIndex.cosineSimilarity(q.qVec, vecs[i]);
          if (sim > 0) hits.push({ id: it.id, sim });
        }
        hits.sort((x, y) => y.sim - x.sim);
        hits.slice(0, 20);
      }
    }, 3);

    const indexJointMs = medianMs(() => {
      for (const q of queries) {
        st.search({
          query: q.query,
          queryVector: q.qVec,
          timeWindow: q.timeWindow,
          modalities: q.modalities,
          limit: 20,
          mode: 'hybrid'
        });
      }
    }, 5);

    // 1c. Global Semantic ANN: Linear Cosine O(N * D) vs LSH O(L + B)
    const linearSemMs = medianMs(() => {
      for (let qi = 0; qi < 20; qi += 1) {
        const qVec = queries[qi].qVec;
        const top = [];
        for (let i = 0; i < vecs.length; i += 1) {
          const sim = lshIndex.cosineSimilarity(qVec, vecs[i]);
          if (sim > 0.1) top.push({ i, sim });
        }
        top.sort((a, b) => b.sim - a.sim);
        top.slice(0, 20);
      }
    }, 3);

    let lshCands = 0;
    const lshSemMs = medianMs(() => {
      lshCands = 0;
      for (let qi = 0; qi < 20; qi += 1) {
        const res = st.lsh.query(queries[qi].qVec, { topK: 20 });
        lshCands += res.candidatesEvaluated;
      }
    }, 5);

    rows.push({
      n,
      hoursApprox: Number((n * 3 / 3600).toFixed(1)),
      episodes,
      buildMs: Number(buildMs.toFixed(2)),
      linearRangeMs: Number(linearRangeMs.toFixed(3)),
      treeRangeMs: Number(treeRangeMs.toFixed(3)),
      rangeSpeedup: Number((linearRangeMs / Math.max(1e-4, treeRangeMs)).toFixed(2)),
      linearJointMs: Number(linearJointMs.toFixed(3)),
      indexJointMs: Number(indexJointMs.toFixed(3)),
      jointSpeedup: Number((linearJointMs / Math.max(1e-4, indexJointMs)).toFixed(2)),
      linearSemMs: Number(linearSemMs.toFixed(3)),
      lshSemMs: Number(lshSemMs.toFixed(3)),
      semSpeedup: Number((linearSemMs / Math.max(1e-4, lshSemMs)).toFixed(2)),
      avgLshCandidatesRatio: Number((lshCands / (20 * n)).toFixed(4))
    });
  }

  // Adversarial Long-Span Interval Test (N = 50,000)
  const advN = 50000;
  const advCues = [{ id: 'long-span', start: 0, end: advN * 5 }];
  for (let i = 0; i < advN; i += 1) advCues.push({ id: 'a' + i, start: i * 5 + 1, end: i * 5 + 3 });
  const advTree = intervalIndex.build(advCues);
  const advQueries = Array.from({ length: 1000 }, (_, i) => 200000 + i * 10);
  // Old prefix-max algorithm would backtrack from i=40000 down to 0 on EVERY query!
  const oldPrefixMaxScan = () => {
    const sorted = advCues.slice().sort((a, b) => a.start - b.start);
    const max = [];
    let end = -Infinity;
    for (const c of sorted) { end = Math.max(end, c.end); max.push(end); }
    for (const t of advQueries) {
      let l = 0, r = sorted.length;
      while (l < r) { const m = (l + r) >>> 1; if (sorted[m].start <= t) l = m + 1; else r = m; }
      let i = l - 1;
      let found = null;
      while (i >= 0 && max[i] > t) {
        if (sorted[i].start <= t && t < sorted[i].end) found = sorted[i];
        i--;
      }
    }
  };
  const advOldMs = medianMs(oldPrefixMaxScan, 3);
  const advNewMs = medianMs(() => { for (const t of advQueries) advTree.locate(t); }, 5);

  return {
    rows,
    adversarialSpan: {
      n: advN,
      queries: advQueries.length,
      oldPrefixMaxMs: Number(advOldMs.toFixed(3)),
      centeredTreeMs: Number(advNewMs.toFixed(3)),
      speedup: Number((advOldMs / Math.max(1e-4, advNewMs)).toFixed(1))
    }
  };
}

// ===== Exp 2: Budgeted Submodular Keyframe Selection + MIH =====
function runExp2() {
  const rand = rng(202602);
  const randomHash64 = () => {
    const hi = BigInt(Math.floor(rand() * 0x100000000));
    const lo = BigInt(Math.floor(rand() * 0x100000000));
    return (hi << 32n) | lo;
  };
  const mutateBits = (h, k) => {
    let out = h;
    for (let i = 0; i < k; i += 1) out ^= (1n << BigInt(Math.floor(rand() * 64)));
    return out;
  };

  // 2a. Naive Greedy vs Minoux Lazy Greedy across N
  const submodularRows = [];
  for (const n of [60, 150, 300, 600, 1200]) {
    const numBlocks = 16;
    const bases = Array.from({ length: 24 }, randomHash64);
    const candidates = Array.from({ length: n }, (_, i) => ({
      time: i * 3,
      blockIndex: Math.floor((i * numBlocks) / n),
      stats: {
        mean: 120,
        contrast: 190,
        sharpness: 200 + Math.floor(rand() * 800),
        edgeDensity: 20 + rand() * 40,
        hash: i % 3 === 0 ? mutateBits(bases[i % 24], 2) : randomHash64()
      }
    }));

    const budget = 16;
    let naiveRes, lazyRes;
    const naiveMs = medianMs(() => {
      naiveRes = framePicker.selectFramesSubmodularReport(candidates, { budget, enforceDedup: false, useLazyGreedy: false });
    }, 3);
    const lazyMs = medianMs(() => {
      lazyRes = framePicker.selectFramesSubmodularReport(candidates, { budget, enforceDedup: false, useLazyGreedy: true });
    }, 3);

    // Compare coverage against Top-K Sharpness-Only baseline
    const topKSharp = candidates.slice().sort((a, b) => b.stats.sharpness - a.stats.sharpness).slice(0, budget);
    const sharpBlocks = new Set(topKSharp.map(c => c.blockIndex)).size;
    const subBlocks = new Set(lazyRes.kept.map(c => c.blockIndex)).size;

    submodularRows.push({
      n,
      budget,
      naiveMs: Number(naiveMs.toFixed(3)),
      lazyMs: Number(lazyMs.toFixed(3)),
      timeSpeedup: Number((naiveMs / Math.max(1e-4, lazyMs)).toFixed(2)),
      naiveEvals: naiveRes.evaluations,
      lazyEvals: lazyRes.evaluations,
      evalReductionPct: Number(((1 - lazyRes.evaluations / naiveRes.evaluations) * 100).toFixed(1)),
      objDiff: Number(Math.abs(naiveRes.objectiveValue - lazyRes.objectiveValue).toFixed(8)),
      sharpOnlyBlockCoverage: Number((sharpBlocks / numBlocks).toFixed(3)),
      submodularBlockCoverage: Number((subBlocks / numBlocks).toFixed(3))
    });
  }

  // 2b. Dedup scaling: O(K^2) pairwise Hamming scan vs MIH 8-Chunk O(1) expected
  const mihRows = [];
  for (const k of [100, 300, 600, 1200, 2400]) {
    const hashes = Array.from({ length: k }, (_, i) =>
      i % 4 === 0 && i > 0 ? mutateBits(0x5555aaaa5555aaaan, 3) : randomHash64()
    );
    const pairwiseMs = medianMs(() => {
      const kept = [];
      for (let i = 0; i < hashes.length; i += 1) {
        const h = hashes[i];
        let dup = false;
        for (let j = 0; j < kept.length; j += 1) {
          if (popcount64(h ^ kept[j]) <= 6) { dup = true; break; }
        }
        if (!dup) kept.push(h);
      }
    }, 3);

    const mihMs = medianMs(() => {
      const mih = createMihIndex();
      for (let i = 0; i < hashes.length; i += 1) {
        const hits = mih.queryRadius(hashes[i], 6);
        if (!hits.length) mih.insert(i, hashes[i]);
      }
    }, 3);

    mihRows.push({
      k,
      pairwiseMs: Number(pairwiseMs.toFixed(3)),
      mihMs: Number(mihMs.toFixed(3)),
      speedup: Number((pairwiseMs / Math.max(1e-4, mihMs)).toFixed(2))
    });
  }

  // 2c. Exact OPT check on N=14, B=4
  const smallCands = Array.from({ length: 14 }, (_, i) => ({
    time: i * 5,
    blockIndex: i % 4,
    stats: { mean: 120, contrast: 190, sharpness: 250 + Math.floor(rand() * 700), edgeDensity: 25 + rand() * 30, hash: randomHash64() }
  }));
  const smallLazy = framePicker.selectFramesSubmodularReport(smallCands, { budget: 4, enforceDedup: false, useLazyGreedy: true });
  const maxSharp = Math.max(...smallCands.map(c => c.stats.sharpness));
  const maxEdge = Math.max(...smallCands.map(c => c.stats.edgeDensity));
  const qFn = c => 0.6 * (c.stats.sharpness / maxSharp) + 0.25 * (c.stats.edgeDensity / maxEdge) + 0.15 * (c.stats.contrast / 255);
  const evalObj = sub => {
    let fac = 0;
    for (const v of smallCands) {
      let best = 0;
      for (const s of sub) best = Math.max(best, 1 - popcount64(v.stats.hash ^ s.stats.hash) / 64);
      fac += best;
    }
    const bm = new Map();
    let qs = 0;
    for (const s of sub) { bm.set(s.blockIndex, (bm.get(s.blockIndex) || 0) + qFn(s)); qs += qFn(s); }
    let cov = 0;
    for (const m of bm.values()) cov += Math.sqrt(1 + m) - 1;
    return fac + 2 * cov + 0.5 * qs;
  };
  let opt = 0;
  for (let a = 0; a < 14; a += 1)
    for (let b = a + 1; b < 14; b += 1)
      for (let c = b + 1; c < 14; c += 1)
        for (let d = c + 1; d < 14; d += 1)
          opt = Math.max(opt, evalObj([smallCands[a], smallCands[b], smallCands[c], smallCands[d]]));

  return {
    submodularRows,
    mihRows,
    exactOptCheck: {
      n: 14,
      budget: 4,
      greedyObjective: Number(smallLazy.objectiveValue.toFixed(4)),
      exactOptObjective: Number(opt.toFixed(4)),
      empiricalRatio: Number((smallLazy.objectiveValue / opt).toFixed(4)),
      theoreticalLowerBound: Number((1 - 1 / Math.E).toFixed(4))
    }
  };
}

// ===== Exp 3: Incremental Computation DAG =====
async function runExp3() {
  const chaptersCount = 20;
  const cuesPerChapter = 10;
  const segments = [];
  const chapters = [];
  const sections = [];
  const flashcards = [];
  for (let ch = 0; ch < chaptersCount; ch += 1) {
    const cited = [];
    for (let j = 0; j < cuesPerChapter; j += 1) {
      const id = `c${ch}-${j}`;
      const start = (ch * cuesPerChapter + j) * 5;
      segments.push({ id, start, end: start + 4, text: `第 ${ch} 章第 ${j} 句原始字幕内容` });
      cited.push(id);
    }
    chapters.push({ title: `第 ${ch} 章`, summary: `摘要 ${ch}`, citations: cited });
    sections.push({ title: `深度笔记节 ${ch}`, text: `详细推导 ${ch}`, citations: cited });
    flashcards.push({ question: `问题 ${ch}`, answer: `答案 ${ch}`, citations: [cited[0]] });
  }
  const answers = Array.from({ length: 10 }, (_, i) => ({
    question: `Q${i}`, text: `A${i}`, citations: [`c${i * 2}-0`]
  }));
  const baseProject = {
    id: 'bench-dag',
    title: '20章课程项目',
    prompt: '严谨整理要点',
    mediaRevision: 'v1',
    segments,
    notes: { text: '全片总结', citations: ['c0-0'], frames: [{ id: 'f0', time: 10, blockIndex: 0 }] },
    learning: {
      chapters,
      deepNote: { sections },
      article: { title: '长文章', text: '正文', citations: ['c0-0'] },
      mindMap: { title: '导图', citations: ['c0-0'], children: [] },
      flashcards,
      visual: { text: '视觉摘要', citations: ['c0-0'], frameTimes: [10] }
    },
    translations: { en: segments.map(s => ({ id: s.id, text: 'en ' + s.id })) },
    answers
  };

  // 每种节点的单位模拟耗时（ms / 子项），覆盖全部 12 个产物节点（含 frames）
  const unitWorkMs = {
    chapters: 0.4, searchIndex: 0.3, translation: 0.15, frames: 1.0, visualSummary: 1.2,
    notes: 2.0, deepNote: 0.8, article: 2.5, mindMap: 1.5, flashcards: 0.5, answers: 0.6, citations: 0.2
  };
  const makeExecutors = () => {
    const out = {};
    for (const key of Object.keys(unitWorkMs)) {
      out[key] = ({ impactedIndices }) => {
        const count = Array.isArray(impactedIndices) ? impactedIndices.length : 1;
        // 做确定性算术工作量替代 sleep
        let acc = 0;
        const iters = Math.max(1, Math.round(count * unitWorkMs[key] * 2000));
        for (let i = 0; i < iters; i += 1) acc += (i & 7);
        return { _workAcc: acc };
      };
    }
    return out;
  };

  const scenarios = [
    {
      name: '单句字幕校对 (1/200 句)',
      mutate: p => ({ ...p, segments: p.segments.map(s => s.id === 'c3-5' ? { ...s, text: '第 3 章第 5 句已校对' } : s) })
    },
    {
      name: '两章局部校对 (5/200 句)',
      mutate: p => ({
        ...p,
        segments: p.segments.map(s =>
          ['c2-0', 'c2-3', 'c7-1', 'c7-4', 'c7-8'].includes(s.id) ? { ...s, text: s.text + '（订正）' } : s
        )
      })
    },
    {
      name: '章节重新切分 (chapters)',
      mutate: p => ({
        ...p,
        learning: { ...p.learning, chapters: p.learning.chapters.map((c, i) => i === 0 ? { ...c, title: '重切第一章' } : c) }
      })
    },
    {
      name: '媒体替换 / 关键帧重抽 (mediaRevision -> frames)',
      mutate: p => ({ ...p, mediaRevision: 'v2' })
    }
  ];

  // Full recompute baseline
  const fullTotalSubitems = 20 + 20 + 20 + 10 + 8; // chapters(20)+deepNote(20)+flashcards(20)+answers(10)+8 single-node artifacts
  const results = [];
  for (const sc of scenarios) {
    const dag = createProjectDag(baseProject);
    const mutated = sc.mutate(baseProject);
    const res = await recomputeIncremental(dag, mutated, makeExecutors());
    results.push({
      scenario: sc.name,
      executedNodes: res.metrics.executedNodes,
      totalNodes: res.metrics.totalArtifactNodes,
      dagSavedNodes: res.metrics.dagSavedNodes,
      cleanUpstreamNodes: res.metrics.cleanUpstreamNodes,
      citationScopeCleanNodes: res.metrics.citationScopeCleanNodes,
      noExecutorNodes: res.metrics.noExecutorNodes,
      nodeSavePct: Number((res.metrics.nodeSaveRatio * 100).toFixed(1)),
      recomputedSubitems: res.metrics.recomputedSubitems,
      totalSubitems: fullTotalSubitems,
      subitemSavePct: Number(((1 - res.metrics.recomputedSubitems / fullTotalSubitems) * 100).toFixed(1)),
      elapsedMs: Number(res.metrics.elapsedMs.toFixed(2)),
      dirtyOrder: res.dirtyOrder,
      cleanNodes: res.cleanNodes
    });
  }
  return results;
}

// ===== Exp 4: Budgeted Anytime Planner (Latency-Accuracy Pareto Frontier) =====
async function runExp4() {
  // 48-query Local/Synthetic Multimodal Benchmark (16 Text / 16 Visual / 16 OCR)
  const segments = [
    { id: 's1', start: 10, end: 22, text: '区间树通过中心点划分把点刺与范围查询复杂度降到 O(log N + k)。' },
    { id: 's2', start: 45, end: 58, text: '增量依赖图采用 Kahn 拓扑排序沿出边传播脏标记，避免全量重算。' },
    { id: 's3', start: 85, end: 98, text: '倒排索引结合 BM25 与最小堆可在百万词条中实现亚毫秒 Top-K 召回。' },
    { id: 's4', start: 130, end: 142, text: '看这张幻灯片，上面展示了系统三层架构与实验延迟对比曲线。' },
    { id: 's5', start: 175, end: 188, text: '白板上写出了子模函数的数学表达式与对应的界，请看屏幕推导。' }
  ];
  const frames = [
    { id: 'f1', time: 135, blockIndex: 0, sharpness: 620, hash: 0x1111222233334444n, visualText: '架构图包含检索层、DAG调度层、验证层三条流水线', ocrText: 'Pipeline: Search -> DAG -> Verifier' },
    { id: 'f2', time: 180, blockIndex: 1, sharpness: 680, hash: 0xaaaabbbbccccddddn, visualText: '白板展示 Greedy 曲线与上界对比图', ocrText: 'F(S_greedy) >= (1 - 1/e) * F(S_opt) = 0.6321' },
    { id: 'f3', time: 195, blockIndex: 2, sharpness: 590, hash: 0xff00ff00ff00ff00n, visualText: '实验柱状图显示 MIH 查重提速 18 倍', ocrText: 'MIH_8x8_table: 18.4x speedup at K=2400' }
  ];

  const dataset = [];
  for (let i = 0; i < 16; i += 1) {
    dataset.push({ id: `t-${i}`, stratum: 'text', query: ['区间树查询复杂度', 'Kahn 拓扑排序作用', 'BM25 最小堆召回'][i % 3], requiredTier: 0 });
    dataset.push({ id: `v-${i}`, stratum: 'visual', query: ['幻灯片上的系统架构图有哪几层', '实验对比画面展示的曲线是什么', '截图中的柱状图说明什么'][i % 3], requiredTier: 1 });
    dataset.push({ id: `o-${i}`, stratum: 'ocr', query: ['白板公式 OCR 写出的近似比数值是多少', 'PPT 代码和参数 MIH_8x8_table 的加速比是多少', '幻灯片 OCR 里的 Pipeline 顺序'][i % 3], requiredTier: 2 });
  }

  const tierRank = { 'subtitle-only': 0, 'sparse-frames': 1, 'vlm-ocr': 2 };
  const evaluatePolicy = async (name, plannerOpts) => {
    let totalScore = 0;
    let totalSimLat = 0;
    let totalTok = 0;
    let totalWallMs = 0;
    const tierCounts = { 'subtitle-only': 0, 'sparse-frames': 0, 'vlm-ocr': 0 };

    for (const item of dataset) {
      const t0 = performance.now();
      const res = await planAndAcquireEvidence(
        { query: item.query, segments, frames },
        { ...plannerOpts, simulateStageLatency: true }
      );
      totalWallMs += Number.isFinite(res.wallTimeMs) ? res.wallTimeMs : (performance.now() - t0);
      tierCounts[res.tierReached] += 1;
      totalSimLat += res.latencyMs;
      totalTok += res.tokensUsed;

      const reached = tierRank[res.tierReached];
      // 确定性 Ground Truth 评分：达到所需模态层给 1.0；少一层且非纯文本部分降分；过度冗余不扣分但增加延迟/Token
      let acc = 0;
      if (item.requiredTier === 0) {
        acc = res.subtitleHits.length > 0 ? 1.0 : 0.2;
      } else if (item.requiredTier === 1) {
        acc = reached >= 1 ? 1.0 : 0.35;
      } else {
        acc = reached >= 2 ? 1.0 : reached === 1 ? 0.55 : 0.15;
      }
      totalScore += acc;
    }

    return {
      policy: name,
      avgLatencyMs: Number((totalSimLat / dataset.length).toFixed(2)),
      avgPlannerWallMs: Number((totalWallMs / dataset.length).toFixed(3)),
      totalPlannerWallMs: Number(totalWallMs.toFixed(2)),
      avgTokens: Math.round(totalTok / dataset.length),
      accuracy: Number((totalScore / dataset.length).toFixed(4)),
      tierCounts
    };
  };

  const configs = [
    ['Baseline: Subtitle-Only', { tokenBudget: 400, latencyBudgetMs: 50, stopConfidence: 0.05 }],
    ['Anytime (400 tok / 60 ms)', { tokenBudget: 400, latencyBudgetMs: 60, stopConfidence: 0.78, minUtilityPerCost: 0.1 }],
    ['Anytime (900 tok / 200 ms)', { tokenBudget: 900, latencyBudgetMs: 200, stopConfidence: 0.78, minUtilityPerCost: 0.1 }],
    ['Anytime (1600 tok / 450 ms)', { tokenBudget: 1600, latencyBudgetMs: 450, stopConfidence: 0.78, minUtilityPerCost: 0.1 }],
    ['Anytime (2800 tok / 900 ms)', { tokenBudget: 2800, latencyBudgetMs: 900, stopConfidence: 0.78, minUtilityPerCost: 0.1 }],
    ['Anytime (5000 tok / 1800 ms)', { tokenBudget: 5000, latencyBudgetMs: 1800, stopConfidence: 0.78, minUtilityPerCost: 0.1 }],
    ['Baseline: Always-Max (All OCR)', { tokenBudget: 10000, latencyBudgetMs: 5000, stopConfidence: 1.0, forceStage1: true, forceStage2: true }]
  ];

  const points = [];
  for (const [name, opts] of configs) {
    points.push(await evaluatePolicy(name, opts));
  }
  return {
    title: '预算路由策略设计验证（模拟单价模型）',
    simulateStageLatency: true,
    datasetSize: dataset.length,
    points
  };
}

// ===== Exp 5: Grounded Citation Verification Ablation =====
function runExp5() {
  const segments = [
    { id: 's1', start: 10, end: 20, text: '区间树在 100000 条字幕上将点刺定位延迟压到 0.8 毫秒。' },
    { id: 's2', start: 30, end: 42, text: 'Lazy Greedy 相比朴素贪心在 600 候选帧上减少 88% 边际增益评估。' },
    { id: 's3', start: 60, end: 72, text: 'MIH 将 64 位 dHash 分为 8 个 8-bit 桶，保障 r<=7 时 100% 召回。' },
    { id: 's4', start: 90, end: 105, text: 'DAG 增量重算在单句校对时跳过 90% 无关下游章节和学习卡。' },
    { id: 's5', start: 120, end: 135, text: 'SimHash 超平面使用 8 张 12-bit 哈希表联合时间窗口检索。' }
  ];
  const frames = [
    { id: 'f1', time: 65, ocrText: '64-bit dHash = 8 chunks x 8 bits, 100% recall for r<=7' },
    { id: 'f_vis', time: 150 }
  ];

  // Explicit Local/Synthetic Ground Truth Dataset: 40 Grounded + 40 Hallucinated Claims (incl. Chinese numerals + ASCII + pure visual frames)
  const dataset = [];
  const validTemplates = [
    { text: '区间树在 100000 条字幕上实现 0.8 毫秒定位 [00:12]。', citations: ['s1'] },
    { text: 'Lazy Greedy 在 600 候选帧上减少 88% 边际评估 [00:35]。', citations: ['s2'] },
    { text: 'MIH 把 64 位 dHash 拆成 8 个桶并保障 100% 召回 [01:05]。', citations: ['s3'] },
    { text: 'DAG 单句校对时跳过 90% 无关章节与学习卡 [01:35]。', citations: ['s4'] },
    { text: 'SimHash 使用 8 张 12-bit 哈希表配合时间窗口检索 [02:05]。', citations: ['s5'] },
    { text: '区间树在十万条字幕上实现零点八毫秒定位 [00:12]。', citations: ['s1'] },
    { text: 'MIH 把六十四位 dHash 拆成八个桶并保障百分之百召回 [01:05]。', citations: ['s3'] },
    { text: '关键画面展示了三层系统架构示意图 [02:30]。', citations: ['f_vis'] }
  ];
  const hallucinatedTemplates = [
    { text: '视频在 [45:00] 声称支持量子纠缠加速。', citations: [], kind: 'FABRICATED_TIMESTAMP' },
    { text: '区间树延迟降低到 0.8 毫秒 [02:05]。', citations: ['s1'], kind: 'INTERVAL_MISMATCH' },
    { text: 'MIH 将哈希分成 32 段并在 100000 条上达到 99.7% 准确率 [01:05]。', citations: ['s3'], kind: 'UNGROUNDED_NUMERIC' },
    { text: '作者提出了全新神经网络编译器设计架构 [00:35]。', citations: ['s2'], kind: 'UNSUPPORTED_CLAIM' },
    { text: '该算法直接依赖外部数据库索引 [00:12]。', citations: ['nonexistent-id'], kind: 'INVALID_CITATION_ID' },
    { text: '系统完全不需要任何字幕即可运行。', citations: [], kind: 'MISSING_CITATION' },
    { text: 'MIH 将哈希分成三十二段并在十万条上达到百分之九十九点七准确率 [01:05]。', citations: ['s3'], kind: 'UNGROUNDED_NUMERIC' },
    { text: '关键画面展示了量子电路架构 [02:30]。', citations: ['f_missing'], kind: 'INVALID_CITATION_ID' }
  ];

  const validCount = 40;
  const hallucCount = 40;
  for (let i = 0; i < validCount; i += 1) {
    const v = validTemplates[i % validTemplates.length];
    dataset.push({ ...v, isHallucination: false });
  }
  for (let i = 0; i < hallucCount; i += 1) {
    const h = hallucinatedTemplates[i % hallucinatedTemplates.length];
    dataset.push({ ...h, isHallucination: true });
  }

  // Config A: Baseline (No Verification) -> accepts all claims
  const baselineHallucRate = hallucCount / dataset.length;

  // Config B: Naive ID-Check Only (only rejects invalid/missing IDs, misses fabricated timestamp / interval mismatch / unsupported / ungrounded numeric)
  const validIds = new Set([...segments.map(s => s.id), ...frames.map(f => f.id)]);
  const naiveKept = dataset.filter(c => c.citations.length > 0 && c.citations.every(id => validIds.has(id)));
  const naiveHallucRemaining = naiveKept.filter(c => c.isHallucination).length;
  const naiveHallucRate = naiveHallucRemaining / naiveKept.length;

  // Config C: Full Graph + Interval Tree Grounded Verifier
  const fullReport = verifyGroundedCitations(dataset, { segments, frames });
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (let i = 0; i < dataset.length; i += 1) {
    const predHalluc = !fullReport.claimReports[i].grounded;
    const actualHalluc = dataset[i].isHallucination;
    if (predHalluc && actualHalluc) tp += 1;
    else if (predHalluc && !actualHalluc) fp += 1;
    else if (!predHalluc && actualHalluc) fn += 1;
    else tn += 1;
  }
  const fullKeptCount = tp + tn + fp + fn - (tp + fp); // claims marked grounded
  const fullHallucRemaining = fn;
  const fullHallucRate = fullKeptCount > 0 ? fullHallucRemaining / fullKeptCount : 0;

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  // Also test enforceGroundedCitations on mixed text
  const mixedText = dataset.map(d => d.text).join('\n');
  const enforced = enforceGroundedCitations(mixedText, { segments, frames }, { mode: 'filter' });

  return {
    datasetNote: 'Local Synthetic Curated Ground Truth Benchmark (80 claims: 40 grounded incl. Chinese numerals & pure visual frames, 40 adversarial hallucinations)',
    totalClaims: dataset.length,
    ablation: [
      { config: 'Baseline (No Verification)', keptClaims: dataset.length, residualHallucinations: hallucCount, hallucinationRatePct: Number((baselineHallucRate * 100).toFixed(2)), validRetentionPct: 100 },
      { config: 'Naive ID-Check Only', keptClaims: naiveKept.length, residualHallucinations: naiveHallucRemaining, hallucinationRatePct: Number((naiveHallucRate * 100).toFixed(2)), validRetentionPct: 100 },
      { config: 'Full Graph + Interval Verifier', keptClaims: fullKeptCount, residualHallucinations: fullHallucRemaining, hallucinationRatePct: Number((fullHallucRate * 100).toFixed(2)), validRetentionPct: Number(((tn / validCount) * 100).toFixed(2)) }
    ],
    detectorMetrics: {
      tp, fp, fn, tn,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      violationCounts: fullReport.violationCounts,
      textBeforeHallucPct: Number((enforced.beforeReport.hallucinationRate * 100).toFixed(2)),
      textAfterHallucPct: Number((enforced.afterReport.hallucinationRate * 100).toFixed(2))
    }
  };
}

// ===== SVG Chart Helpers =====
function makeLineSvg({ title, xLabel, yLabel, series, width = 720, height = 420 }) {
  const pad = { left: 75, right: 30, top: 50, bottom: 55 };
  const pw = width - pad.left - pad.right;
  const ph = height - pad.top - pad.bottom;
  const allX = series.flatMap(s => s.points.map(p => p.x));
  const allY = series.flatMap(s => s.points.map(p => p.y));
  const minX = Math.min(...allX);
  const maxX = Math.max(...allX, minX + 1);
  const minY = 0;
  const maxY = Math.max(...allY, 1) * 1.1;

  const sx = x => pad.left + ((x - minX) / (maxX - minX)) * pw;
  const sy = y => pad.top + ph - ((y - minY) / (maxY - minY)) * ph;

  const gridLines = [];
  for (let i = 0; i <= 5; i += 1) {
    const yv = (maxY * i) / 5;
    const yp = sy(yv);
    gridLines.push(`<line x1="${pad.left}" y1="${yp.toFixed(1)}" x2="${width - pad.right}" y2="${yp.toFixed(1)}" stroke="#e5e7eb" stroke-dasharray="3,3"/>`);
    gridLines.push(`<text x="${pad.left - 8}" y="${(yp + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#4b5563">${yv < 10 ? yv.toFixed(2) : Math.round(yv)}</text>`);
  }

  const paths = series.map(s => {
    const d = s.points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${sx(p.x).toFixed(1)} ${sy(p.y).toFixed(1)}`).join(' ');
    const dots = s.points.map(p => `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="4" fill="${s.color}"/>`).join('');
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots}`;
  }).join('\n');

  const xTicks = [...new Set(allX)].sort((a, b) => a - b).map(xv => {
    const xp = sx(xv);
    return `<text x="${xp.toFixed(1)}" y="${height - pad.bottom + 18}" text-anchor="middle" font-size="11" fill="#4b5563">${xv}</text>`;
  }).join('');

  const legend = series.map((s, idx) => {
    const lx = pad.left + 12;
    const ly = pad.top + 14 + idx * 20;
    return `<rect x="${lx}" y="${ly - 9}" width="12" height="12" fill="${s.color}" rx="2"/><text x="${lx + 18}" y="${ly + 1}" font-size="12" fill="#111827">${s.label}</text>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="background:#ffffff;font-family:system-ui,sans-serif">
  <text x="${width / 2}" y="28" text-anchor="middle" font-size="15" font-weight="600" fill="#111827">${title}</text>
  ${gridLines.join('\n  ')}
  <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${height - pad.bottom}" stroke="#374151" stroke-width="1.5"/>
  <line x1="${pad.left}" y1="${height - pad.bottom}" x2="${width - pad.right}" y2="${height - pad.bottom}" stroke="#374151" stroke-width="1.5"/>
  ${xTicks}
  ${paths}
  ${legend}
  <text x="${pad.left + pw / 2}" y="${height - 12}" text-anchor="middle" font-size="12" fill="#374151">${xLabel}</text>
  <text x="18" y="${pad.top + ph / 2}" text-anchor="middle" font-size="12" fill="#374151" transform="rotate(-90 18 ${pad.top + ph / 2})">${yLabel}</text>
</svg>`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const exp1 = runExp1();
  const exp2 = runExp2();
  const exp3 = await runExp3();
  const exp4 = await runExp4();
  const exp5 = runExp5();

  const payload = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    exp1_spatiotemporal: exp1,
    exp2_submodular_mih: exp2,
    exp3_incremental_dag: exp3,
    exp4_anytime_pareto: exp4,
    exp5_citation_ablation: exp5
  };

  fs.writeFileSync(path.join(OUT_DIR, 'benchmark-results.json'), JSON.stringify(payload, null, 2), 'utf8');

  // Generate SVG charts
  fs.writeFileSync(
    path.join(OUT_DIR, 'fig1-spatiotemporal-scaling.svg'),
    makeLineSvg({
      title: 'Joint Spatio-Temporal Query Latency (ms, 40 queries)',
      xLabel: 'Library Size (Cues N)',
      yLabel: 'Latency (ms)',
      series: [
        { label: 'Linear Scan + Cosine O(N·D)', color: '#dc2626', points: exp1.rows.map(r => ({ x: r.n, y: r.linearJointMs })) },
        { label: 'Interval Tree + LSH + BM25', color: '#2563eb', points: exp1.rows.map(r => ({ x: r.n, y: r.indexJointMs })) }
      ]
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(OUT_DIR, 'fig2-submodular-mih-speedup.svg'),
    makeLineSvg({
      title: 'Submodular Lazy Greedy vs Naive Greedy (B=16)',
      xLabel: 'Candidate Frames (N)',
      yLabel: 'Runtime (ms)',
      series: [
        { label: 'Naive Greedy O(B·N)', color: '#dc2626', points: exp2.submodularRows.map(r => ({ x: r.n, y: r.naiveMs })) },
        { label: 'Minoux Lazy Greedy (Heap)', color: '#059669', points: exp2.submodularRows.map(r => ({ x: r.n, y: r.lazyMs })) }
      ]
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(OUT_DIR, 'fig2b-mih-dedup-speedup.svg'),
    makeLineSvg({
      title: 'MIH 8-Chunk vs Pairwise O(K²) Deduplication (r=6)',
      xLabel: 'Frames (K)',
      yLabel: 'Runtime (ms)',
      series: [
        { label: 'Pairwise Hamming O(K²)', color: '#dc2626', points: exp2.mihRows.map(r => ({ x: r.k, y: r.pairwiseMs })) },
        { label: 'MIH 8-Chunk Index O(1) expected', color: '#0284c7', points: exp2.mihRows.map(r => ({ x: r.k, y: r.mihMs })) }
      ]
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(OUT_DIR, 'fig3-anytime-pareto-frontier.svg'),
    makeLineSvg({
      title: 'Anytime Budget Routing Design Validation (Simulated Cost Model, 48 Queries)',
      xLabel: 'Simulated Stage Latency Model (ms)',
      yLabel: 'Accuracy',
      series: [
        {
          label: 'Anytime Planner Frontier (Simulated Model)',
          color: '#7c3aed',
          points: exp4.points.slice(1, 6).map(p => ({ x: p.avgLatencyMs, y: p.accuracy }))
        },
        {
          label: 'Baselines (Subtitle-Only & Always-Max)',
          color: '#6b7280',
          points: [exp4.points[0], exp4.points[6]].map(p => ({ x: p.avgLatencyMs, y: p.accuracy }))
        }
      ]
    }),
    'utf8'
  );

  // Print concise summary to stdout
  console.log('=== Exp 1: Spatio-Temporal Scaling ===');
  console.table(exp1.rows);
  console.log('Adversarial Long-Span:', exp1.adversarialSpan);
  console.log('=== Exp 2: Submodular Lazy Greedy ===');
  console.table(exp2.submodularRows);
  console.log('MIH Dedup Scaling:');
  console.table(exp2.mihRows);
  console.log('Exact OPT Check:', exp2.exactOptCheck);
  console.log('=== Exp 3: Incremental DAG ===');
  console.table(exp3.map(({ scenario, executedNodes, totalNodes, dagSavedNodes, noExecutorNodes, nodeSavePct, recomputedSubitems, totalSubitems, subitemSavePct }) =>
    ({ scenario, executedNodes, totalNodes, dagSavedNodes, noExecutorNodes, nodeSavePct, recomputedSubitems, totalSubitems, subitemSavePct })));
  console.log('=== Exp 4: 预算路由策略设计验证（模拟单价模型） ===');
  console.table(exp4.points.map(({ policy, avgLatencyMs, avgPlannerWallMs, avgTokens, accuracy }) => ({ policy, simAvgLatencyMs: avgLatencyMs, avgPlannerWallMs, avgTokens, accuracy })));
  console.log('=== Exp 5: Grounded Citation Ablation ===');
  console.table(exp5.ablation);
  console.log('Detector Metrics:', exp5.detectorMetrics);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
