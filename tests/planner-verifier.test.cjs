'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planAndAcquireEvidence } = require('../anytime-planner.cjs');
const { verifyGroundedCitations, enforceGroundedCitations } = require('../citation-verifier.cjs');
const { runAgent } = require('../agent.cjs');

const sampleSegments = [
  { id: 's1', start: 5, end: 14, text: '区间树单次范围查询复杂度为 O(log N + k)，避免全表线性扫描。' },
  { id: 's2', start: 40, end: 52, text: 'Lazy Greedy 在单调子模最大化下保证 (1 - 1/e) 的近似比，约 63.2%。' },
  { id: 's3', start: 90, end: 102, text: 'Multi-Index Hashing 把 64 位哈希拆成 8 段实现常数级近邻查重。' }
];

const sampleFrames = [
  { id: 'f1', time: 45, blockIndex: 1, sharpness: 500, hash: 0x1111n, ocrText: 'F(S_greedy) >= (1 - 1/e) * F(S*)' },
  { id: 'f2', time: 95, blockIndex: 2, sharpness: 520, hash: 0x222200002222n, ocrText: '8 chunks x 8 bits = 64 bits MIH table' }
];

test('Anytime Planner：纯字幕高置信度低预算时在 Stage 0 提前停止', async () => {
  const res = await planAndAcquireEvidence(
    { query: '区间树范围查询复杂度是多少？', segments: sampleSegments, frames: sampleFrames },
    { tokenBudget: 500, latencyBudgetMs: 100, stopConfidence: 0.55, simulateStageLatency: true }
  );
  assert.equal(res.tierReached, 'subtitle-only');
  assert.ok(res.tokensUsed <= 500);
  assert.equal(res.trace.length >= 1, true);
  assert.ok(res.subtitleHits.length >= 1);
});

test('Anytime Planner：视觉/OCR 意图且预算充足时升级到 Stage 2 VLM-OCR，预算受限时随时降级', async () => {
  const highBudget = await planAndAcquireEvidence(
    { query: '请看幻灯片公式 OCR 里的近似比和 MIH 表结构', segments: sampleSegments, frames: sampleFrames },
    { tokenBudget: 6000, latencyBudgetMs: 5000, stopConfidence: 0.90, minUtilityPerCost: 0.1, simulateStageLatency: true }
  );
  assert.equal(highBudget.tierReached, 'vlm-ocr');
  assert.ok(highBudget.frames.length >= 1);
  assert.ok(highBudget.ocrSegments.length >= 1);
  assert.ok(highBudget.tokensUsed <= 6000);

  // 紧预算：只够 Stage 1 稀疏抽帧，不够 Stage 2 OCR -> 在 Stage 1 优雅停止
  const midBudget = await planAndAcquireEvidence(
    { query: '请看幻灯片公式 OCR 里的近似比', segments: sampleSegments, frames: sampleFrames },
    { tokenBudget: 800, latencyBudgetMs: 300, stopConfidence: 0.90, minUtilityPerCost: 0.1, simulateStageLatency: true }
  );
  assert.equal(midBudget.tierReached, 'sparse-frames');
  assert.ok(midBudget.tokensUsed <= 800);
  assert.ok(midBudget.latencyMs <= 300);
});

test('Citation Verifier：准确识别真实引用、伪造时间戳、区间错位、无效 ID 与数值幻觉', () => {
  const groundedReport = verifyGroundedCitations(
    '区间树范围查询复杂度为 O(log N + k) [00:08]。\nLazy Greedy 保证 63.2% 近似比 [00:45]。',
    { segments: sampleSegments, frames: sampleFrames }
  );
  assert.equal(groundedReport.hallucinationRate, 0);
  assert.equal(groundedReport.groundedRate, 1);

  const mixedClaims = [
    { text: '区间树复杂度为 O(log N + k) [00:08]。', citations: ['s1'] },
    { text: '第 99 分钟提到了深度学习模型 [99:00]。', citations: [] },
    { text: '区间树复杂度为 O(log N + k) [01:35]。', citations: ['s1'] }, // 时间戳 95s 与 s1 [5,14] 错位
    { text: '系统准确率提升到了 99.9% [00:45]。', citations: ['s2'] },   // 数值 99.9% 在 s2 中不存在
    { text: '引用了不存在的片段 [00:08]。', citations: ['missing-id'] }
  ];
  const report = verifyGroundedCitations(mixedClaims, { segments: sampleSegments, frames: sampleFrames });
  assert.equal(report.groundedClaims, 1);
  assert.equal(report.ungroundedClaims, 4);
  assert.equal(report.violationCounts.FABRICATED_TIMESTAMP, 1);
  assert.equal(report.violationCounts.INTERVAL_MISMATCH, 1);
  assert.equal(report.violationCounts.UNGROUNDED_NUMERIC, 1);
  assert.equal(report.violationCounts.INVALID_CITATION_ID, 1);
  assert.ok(report.graphStats.nodes > 0 && report.graphStats.edges > 0);
});

test('enforceGroundedCitations：过滤幻觉句子后幻觉率降至 0 且保留有效证据', () => {
  const mixedText = [
    '区间树单次范围查询复杂度为 O(log N + k) [00:08]。',
    '作者在 [55:00] 声称支持量子纠缠加速 999 倍。',
    'Lazy Greedy 保证 (1 - 1/e) 近似比 [00:45]。'
  ].join('\n');
  const enforced = enforceGroundedCitations(mixedText, { segments: sampleSegments, frames: sampleFrames }, { mode: 'filter' });
  assert.ok(enforced.beforeReport.hallucinationRate > 0);
  assert.equal(enforced.afterReport.hallucinationRate, 0);
  assert.equal(enforced.keptClaims.length, 2);
  assert.equal(enforced.droppedClaims.length, 1);
});

test('Agent 集成 anytimeBudget + enforceCitations：在低幻觉率下输出可验证回答', async () => {
  const replies = [
    '{"thought":"检索","action":"search_subtitles","args":{"query":"区间树"}}',
    '{"thought":"完成","action":"final","args":{"answer":"区间树单次范围查询复杂度为 O(log N + k) [00:08]。\\n不存在的宇宙飞船理论在 [88:00] 被提出。"}}'
  ];
  let idx = 0;
  const res = await runAgent(
    {
      question: '区间树查询复杂度是多少？',
      tools: [{ name: 'search_subtitles', desc: '搜字幕', args: { query: '词' }, run: async () => sampleSegments[0].text }],
      settings: {},
      segments: sampleSegments,
      frames: sampleFrames,
      generate: async () => ({ text: replies[idx++], citations: [] })
    },
    {
      anytimeBudget: { tokenBudget: 2000, latencyBudgetMs: 1000, simulateStageLatency: true },
      enforceCitations: true
    }
  );
  assert.ok(res.planner);
  assert.ok(res.verification.before.hallucinationRate > 0);
  assert.equal(res.verification.after.hallucinationRate, 0);
  assert.match(res.answer, /O\(log N \+ k\)/);
  assert.doesNotMatch(res.answer, /宇宙飞船/);
});

test('Anytime Planner 与 Citation Verifier 边界：无视觉源跳过 Stage 1、数字边界/中文量词、尾随时间戳与结构化修复', async () => {
  // 1. 无 frames、duration=0、无 extractFrames 时不虚耗 Stage 1 token
  const textOnly = await planAndAcquireEvidence(
    { query: '幻灯片公式代码是什么', segments: sampleSegments, frames: [], duration: 0 },
    { tokenBudget: 5000, latencyBudgetMs: 5000, stopConfidence: 0.99, simulateStageLatency: true }
  );
  assert.equal(textOnly.tierReached, 'subtitle-only');
  assert.equal(textOnly.stoppedReason, 'no_visual_source');

  // 2. 数字子串与中文量词校验：18 不匹配 8，10万 匹配 100000，99.9% 不匹配 99.9
  const segs = [
    { id: 's1', start: 5, end: 15, text: '在 18 次实验中区间树耗时 0.8 毫秒，共 100000 条记录，准确率 99.9 秒内完成。' }
  ];
  const subNumErr = verifyGroundedCitations('在 8 次实验中区间树耗时 8 毫秒 [00:08]。', { segments: segs });
  assert.equal(subNumErr.hallucinationRate, 1);
  assert.equal(subNumErr.violationCounts.UNGROUNDED_NUMERIC, 1);

  const pctErr = verifyGroundedCitations('实验准确率达到 99.9% [00:08]。', { segments: segs });
  assert.equal(pctErr.violationCounts.UNGROUNDED_NUMERIC, 1);

  const wanOk = verifyGroundedCitations('共 10万 条记录耗时 0.8 毫秒 [00:08]。', { segments: segs });
  assert.equal(wanOk.hallucinationRate, 0);

  // 3. 句末时间戳跟在句号后不被拆成孤立句；纯时间戳 [00:08] 不得算 grounded
  const trailingOk = verifyGroundedCitations('在 18 次实验中耗时 0.8 毫秒。[00:08]', { segments: segs });
  assert.equal(trailingOk.totalClaims, 1);
  assert.equal(trailingOk.groundedRate, 1);

  const pureStamp = verifyGroundedCitations('[00:08]', { segments: segs });
  assert.equal(pureStamp.groundedRate, 0);

  // 4. repair-stamps 对结构化 citations 数组修复后 afterReport 应归零
  const repaired = enforceGroundedCitations(
    [{ text: '在 18 次实验中耗时 0.8 毫秒 [05:00]。', citations: ['s1'] }],
    { segments: segs },
    { mode: 'repair-stamps' }
  );
  assert.equal(repaired.afterReport.hallucinationRate, 0);
  assert.equal(repaired.keptItems.length, 1);
});

test('Anytime Planner：支持 UI 预设的 maxTokens / maxLatencyMs（fast / balanced / max）与 unlimited(null)', async () => {
  // fast: { maxTokens: 400, maxLatencyMs: 60 } -> 预算紧，停在 Stage 0
  const fast = await planAndAcquireEvidence(
    { query: '请看幻灯片公式 OCR 里的近似比', segments: sampleSegments, frames: sampleFrames },
    { maxTokens: 400, maxLatencyMs: 60, simulateStageLatency: true }
  );
  assert.equal(fast.tierReached, 'subtitle-only');
  assert.ok(fast.tokensUsed <= 400);

  // balanced: { maxTokens: 1600, maxLatencyMs: 450 } -> 预算在 1600 tokens / 450ms 内
  const balanced = await planAndAcquireEvidence(
    { query: '请看幻灯片公式 OCR 里的近似比', segments: sampleSegments, frames: sampleFrames },
    { maxTokens: 1600, maxLatencyMs: 450, stopConfidence: 0.90, minUtilityPerCost: 0.1, simulateStageLatency: true }
  );
  assert.ok(['sparse-frames', 'vlm-ocr'].includes(balanced.tierReached));
  assert.ok(balanced.tokensUsed <= 1600);
  assert.ok(balanced.latencyMs <= 450);

  // max: { maxTokens: 5000, maxLatencyMs: 1800 } -> 升级到 Stage 2 vlm-ocr
  const max = await planAndAcquireEvidence(
    { query: '请看幻灯片公式 OCR 里的近似比和 MIH 表结构', segments: sampleSegments, frames: sampleFrames },
    { maxTokens: 5000, maxLatencyMs: 1800, stopConfidence: 0.90, minUtilityPerCost: 0.1, simulateStageLatency: true }
  );
  assert.equal(max.tierReached, 'vlm-ocr');
  assert.ok(max.tokensUsed <= 5000);

  // unlimited (null): 不传 anytimeBudget 时 runAgent 不触发 planner
  const unlimitedRes = await runAgent(
    {
      question: '区间树查询复杂度是多少？',
      tools: [{ name: 'search_subtitles', desc: '搜字幕', args: { query: '词' }, run: async () => sampleSegments[0].text }],
      settings: {},
      segments: sampleSegments,
      frames: sampleFrames,
      generate: async () => ({ text: '{"thought":"完成","action":"final","args":{"answer":"O(log N + k) [00:08]"}}', citations: [] })
    },
    { anytimeBudget: null }
  );
  assert.equal(unlimitedRes.planner, undefined);
});

test('Citation Verifier：纯视觉帧不误报 UNSUPPORTED_CLAIM，中文数字与百分比双向对齐且拦截虚假中文数值', () => {
  const { normalizeNumericToken, extractQuantitativeNumbers } = require('../citation-verifier.cjs');

  // 1) 中文数字 / 百分比 / 大数归一化
  assert.equal(normalizeNumericToken('百分之九十五'), '95%');
  assert.equal(normalizeNumericToken('百分之百'), '100%');
  assert.equal(normalizeNumericToken('百分之零点八'), '0.8%');
  assert.equal(normalizeNumericToken('三十'), '30');
  assert.equal(normalizeNumericToken('一百零五'), '105');
  assert.equal(normalizeNumericToken('十万'), '100000');
  assert.equal(normalizeNumericToken('两亿'), '200000000');
  assert.equal(normalizeNumericToken('叁拾'), '30');
  assert.deepEqual(
    extractQuantitativeNumbers('在第十二章进一步讨论一种方法：准确率百分之九十五，共一百零五样本和三十组对照'),
    ['95%', '105', '30']
  );

  // 2) 混合中文数字 + ASCII 字幕对照验证
  const mixedSegs = [
    { id: 's1', start: 10, end: 20, text: '实验在 105 个节点上取得 95% 准确率，耗时 0.8 毫秒，共 30 轮迭代。' },
    { id: 's2', start: 40, end: 52, text: '大家请看这张屏幕上的架构示意图。' }
  ];
  const cnOk = verifyGroundedCitations(
    '实验在 105 个节点上达到百分之九十五准确率，耗时零点八毫秒，共三十轮迭代 [00:12]。',
    { segments: mixedSegs }
  );
  assert.equal(cnOk.groundedRate, 1);
  assert.equal(cnOk.violationCounts.UNGROUNDED_NUMERIC, 0);

  const cnHalluc = verifyGroundedCitations(
    '实验在一百零六个节点上达到百分之九十八准确率，共三十二轮迭代 [00:12]。',
    { segments: mixedSegs }
  );
  assert.equal(cnHalluc.hallucinationRate, 1);
  assert.equal(cnHalluc.violationCounts.UNGROUNDED_NUMERIC, 1);

  // 3) 纯视觉帧（无 OCR / visualText / caption）：合法帧引用不应盲报 UNSUPPORTED_CLAIM；
  //    但无效帧 ID、越界时间戳、无语义空句、或显式绑定不相干字幕均仍必须拦截。
  const visualFrames = [
    { id: 'f_vis', time: 45 },
    { id: 'f_ocr', time: 80, ocrText: '流水线共有 3 层架构' }
  ];
  const visualValid = verifyGroundedCitations(
    [
      { text: '画面展示了三层系统架构的模块连线关系 [00:45]。', citations: ['f_vis'] },
      { text: '关键帧展示特征曲线分布 frames/f_vis.jpg [00:45]。', citations: [] }
    ],
    { segments: mixedSegs, frames: visualFrames }
  );
  assert.equal(visualValid.groundedRate, 1);
  assert.equal(visualValid.violationCounts.UNSUPPORTED_CLAIM, 0);

  const visualInvalid = verifyGroundedCitations(
    [
      { text: '画面展示了量子电路。', citations: ['f_missing'] },
      { text: '画面展示了架构图 [99:00]。', citations: ['f_vis'] },
      { text: '[00:45]', citations: ['f_vis'] },
      { text: '量子编译器全新设计 [00:12]。', citations: ['s1', 'f_vis'] },
      { text: '流水线共有 12 层架构 [01:20]。', citations: ['f_ocr'] }
    ],
    { segments: mixedSegs, frames: visualFrames }
  );
  assert.equal(visualInvalid.groundedClaims, 0);
  assert.equal(visualInvalid.violationCounts.INVALID_CITATION_ID, 1);
  assert.equal(visualInvalid.violationCounts.FABRICATED_TIMESTAMP, 1);
  assert.equal(visualInvalid.violationCounts.UNSUPPORTED_CLAIM, 3);
  assert.equal(visualInvalid.violationCounts.UNGROUNDED_NUMERIC, 1);

  // 4) 中文数字子串边界防误切（三十分钟 / 十二分钟 / 五千万 / 百分之九十分 / 十分钟 vs 十分重要）
  //    以及纯视觉帧显式引用但内联时间戳错位时必须报 INTERVAL_MISMATCH
  assert.deepEqual(
    extractQuantitativeNumbers('等待三十分钟和十二分钟后，十分重要地处理了五千万条样本，得分百分之九十分，静置十分钟'),
    ['90%', '30', '12', '50000000', '10']
  );
  const frameMismatch = verifyGroundedCitations(
    [{ text: '量子编译器全新设计，延迟降低到 999 毫秒 [00:12]。', citations: ['f_vis'] }],
    { segments: mixedSegs, frames: visualFrames }
  );
  assert.equal(frameMismatch.groundedClaims, 0);
  assert.equal(frameMismatch.violationCounts.INTERVAL_MISMATCH, 1);
});
