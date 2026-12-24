'use strict';

const searchMod = require('./search.cjs');
const framePicker = require('./frame-picker.cjs');

/**
 * Budgeted Anytime Planner
 *
 * 将多模态证据获取建模为受 token 与延迟预算约束的任意时间决策过程：
 *   Stage 0: subtitle-only   (倒排 BM25 + LSH + Interval Tree 检索)
 *   Stage 1: sparse-frames   (Submodular Lazy Greedy + MIH 稀疏关键帧抽取)
 *   Stage 2: vlm-ocr         (去重关键帧视觉 OCR / VLM 文本抽取)
 *
 * 路由判据（Utility-per-Cost & Confidence Threshold）：
 *   在阶段 s，计算当前认知置信度 C_s ∈ [0, 1] 与下一阶段的期望效用增益 E[ΔU_{s+1}]。
 *   仅当：
 *     1) 剩余预算可覆盖估计成本 (tokensLeft >= estTokens, latencyLeft >= estLatency)
 *     2) 未达到停止置信度阈值 (C_s < θ_stop)
 *     3) 单位成本效用 J_{s+1} = E[ΔU_{s+1}] / normCost >= λ_min
 *   时才升级到下一阶段；否则随时提前返回当前最优证据集合 (Anytime property)。
 */

const VISUAL_INTENT_RE = /画面|截图|幻灯片|课件|图表|公式|板书|代码|屏幕|显示|图中|ppt|slide|chart|diagram|equation|figure|table|ocr|vision|frame/i;
const OCR_INTENT_RE = /公式|代码|文字|参数|数值|报错|ppt|幻灯片|板书|表头|ocr|equation|code|text|number/i;

function detectQueryIntent(query = '') {
  const q = String(query || '');
  const visualIntent = VISUAL_INTENT_RE.test(q);
  const ocrIntent = OCR_INTENT_RE.test(q);
  return {
    visualIntent,
    ocrIntent,
    visualWeight: ocrIntent ? 0.9 : visualIntent ? 0.7 : 0.2
  };
}

function estimateSubtitleConfidence(hits, segments, intent) {
  if (!Array.isArray(segments) || !segments.length) return 0.05;
  if (!Array.isArray(hits) || !hits.length) return 0.12;
  const top = hits[0] || {};
  const bm25 = Math.min(1, Number(top.bm25 ?? top.score ?? 0));
  const sem = Math.min(1, Number(top.semantic ?? top.score ?? 0));
  const signal = Math.max(Number(top.score || 0), 0.65 * bm25 + 0.35 * sem);
  const hitCoverage = Math.min(1, hits.length / 2);
  const raw = 0.55 * Math.min(1, signal * 1.25) + 0.30 * hitCoverage + 0.15;
  // 若查询明显依赖画面/公式/板书，仅靠字幕置信度打折，鼓励在预算允许时升级视觉阶段
  const penalty = intent.ocrIntent ? 0.52 : intent.visualIntent ? 0.38 : 0.0;
  return Math.max(0.05, Math.min(0.98, raw - penalty));
}

function estimateExpectedUtilityGain(nextStage, currentConfidence, intent, segments) {
  const deficit = Math.max(0, 1 - currentConfidence);
  if (nextStage === 'sparse-frames') {
    const baseGain = 0.25 + 0.55 * intent.visualWeight + (segments.length ? 0 : 0.35);
    return Math.min(1, deficit * baseGain);
  }
  if (nextStage === 'vlm-ocr') {
    const ocrBoost = intent.ocrIntent ? 0.85 : intent.visualIntent ? 0.55 : 0.2;
    return Math.min(1, deficit * ocrBoost);
  }
  return 0;
}

function normalizedCost(estTokens, estLatencyMs, tokenBudget, latencyBudget) {
  const tRatio = tokenBudget > 0 ? estTokens / tokenBudget : 1;
  const lRatio = latencyBudget > 0 ? estLatencyMs / latencyBudget : 1;
  return Math.max(1e-4, 0.5 * tRatio + 0.5 * lRatio);
}

/**
 * 执行 Budgeted Anytime 多模态证据规划。
 */
async function planAndAcquireEvidence({
  query = '',
  segments = [],
  chapters = [],
  frames = [],
  duration = 0,
  index = null
} = {}, options = {}) {
  const rawTokenBudget = options.tokenBudget ?? options.maxTokens;
  const rawLatencyBudget = options.latencyBudgetMs ?? options.maxLatencyMs;
  const tokenBudget = Number.isFinite(rawTokenBudget) && rawTokenBudget > 0 ? rawTokenBudget : 4000;
  const latencyBudgetMs = Number.isFinite(rawLatencyBudget) && rawLatencyBudget > 0 ? rawLatencyBudget : 5000;
  const stopConfidence = Number.isFinite(options.stopConfidence) ? options.stopConfidence : 0.78;
  const minUtilityPerCost = Number.isFinite(options.minUtilityPerCost) ? options.minUtilityPerCost : 0.35;
  const maxFrames = Math.max(1, Math.min(12, Math.floor(Number(options.maxFrames) || 6)));
  const maxOcrFrames = Math.max(1, Math.min(maxFrames, Math.floor(Number(options.maxOcrFrames) || 3)));
  const now = typeof options.now === 'function' ? options.now : () => performance.now();

  const stageCosts = {
    subtitleTokens: options.costs?.subtitleTokens ?? 180,
    subtitleLatencyMs: options.costs?.subtitleLatencyMs ?? 8,
    frameTokens: options.costs?.frameTokens ?? 450,
    frameLatencyMs: options.costs?.frameLatencyMs ?? 120,
    ocrTokensPerFrame: options.costs?.ocrTokensPerFrame ?? 650,
    ocrLatencyPerFrameMs: options.costs?.ocrLatencyPerFrameMs ?? 180
  };

  const startedAt = now();
  let tokensUsed = 0;
  let latencyUsedMs = 0;
  const trace = [];
  const intent = detectQueryIntent(query);

  const remainingTokens = () => Math.max(0, tokenBudget - tokensUsed);
  const remainingLatency = () => Math.max(0, latencyBudgetMs - latencyUsedMs);

  // ===== Stage 0: Subtitle-only =====
  const st0 = now();
  const searchIdx = index || searchMod.buildIndex(
    (segments || []).map((s, i) => ({
      id: s.id || String(i),
      start: s.start,
      end: s.end,
      text: s.text,
      modality: s.modality || 'subtitle',
      projectTitle: ''
    })),
    { eagerLsh: false }
  );
  const subtitleHits = query.trim()
    ? searchMod.search(searchIdx, query, { limit: 8, mode: 'hybrid' })
    : [];
  const elapsed0 = Math.max(0.01, now() - st0);
  const s0Tokens = Math.min(tokenBudget, stageCosts.subtitleTokens + subtitleHits.length * 25);
  tokensUsed += s0Tokens;
  latencyUsedMs += options.simulateStageLatency ? stageCosts.subtitleLatencyMs : elapsed0;

  let confidence = estimateSubtitleConfidence(subtitleHits, segments, intent);
  let selectedFrames = [];
  let ocrSegments = [];
  let tierReached = 'subtitle-only';
  let stoppedReason = 'stage0_done';

  trace.push({
    stage: 'subtitle-only',
    executed: true,
    tokensUsed: s0Tokens,
    latencyMs: Number(latencyUsedMs.toFixed(3)),
    confidenceAfter: Number(confidence.toFixed(4)),
    hitsCount: subtitleHits.length
  });

  const canContinue = () => remainingTokens() > 0 && remainingLatency() > 0;

  const hasVisualSource = typeof options.extractFrames === 'function' ||
    (Array.isArray(frames) && frames.length > 0) ||
    Number(duration) > 0;

  // ===== Stage 1: Sparse Frames (Submodular + MIH) =====
  if (confidence >= stopConfidence) {
    stoppedReason = 'confidence_threshold_met';
  } else if (!hasVisualSource) {
    stoppedReason = 'no_visual_source';
    trace.push({ stage: 'sparse-frames', executed: false, reason: stoppedReason });
  } else if (canContinue()) {
    const estTokens1 = stageCosts.frameTokens;
    const estLat1 = stageCosts.frameLatencyMs;
    const gain1 = estimateExpectedUtilityGain('sparse-frames', confidence, intent, segments);
    const j1 = gain1 / normalizedCost(estTokens1, estLat1, tokenBudget, latencyBudgetMs);
    const affordable1 = remainingTokens() >= estTokens1 && remainingLatency() >= estLat1;

    if (!affordable1) {
      stoppedReason = 'budget_exhausted_before_stage1';
      trace.push({ stage: 'sparse-frames', executed: false, reason: stoppedReason, estTokens: estTokens1, estLatencyMs: estLat1, utilityPerCost: Number(j1.toFixed(4)) });
    } else if (j1 < minUtilityPerCost && !options.forceStage1) {
      stoppedReason = 'low_utility_per_cost_stage1';
      trace.push({ stage: 'sparse-frames', executed: false, reason: stoppedReason, estTokens: estTokens1, estLatencyMs: estLat1, utilityPerCost: Number(j1.toFixed(4)) });
    } else {
      const st1 = now();
      if (typeof options.extractFrames === 'function') {
        selectedFrames = await options.extractFrames({ query, segments, chapters, frames, maxFrames, budgetMs: remainingLatency() });
      } else if (Array.isArray(frames) && frames.length) {
        const candidates = frames.map((f, idx) => ({
          ...f,
          blockIndex: f.blockIndex ?? idx,
          stats: f.stats || { mean: 120, contrast: 180, sharpness: f.sharpness ?? 400, edgeDensity: 30, hash: f.hash ?? BigInt(idx + 1) * 0x9e3779b97f4a7c15n }
        }));
        selectedFrames = framePicker.selectFramesSubmodular(candidates, { budget: maxFrames, enforceDedup: true });
      } else if (duration > 0) {
        selectedFrames = framePicker.planFrameTimes({ duration, segments, chapters, maxFrames }).map((p, idx) => ({
          id: 'plan-' + idx,
          time: p.time,
          blockIndex: p.index,
          caption: p.title
        }));
      }
      const elapsed1 = Math.max(0.01, now() - st1);
      tokensUsed += estTokens1;
      latencyUsedMs += options.simulateStageLatency ? estLat1 : elapsed1;
      tierReached = 'sparse-frames';

      const frameBoost = selectedFrames.length ? Math.min(0.45, 0.15 + 0.06 * selectedFrames.length) : 0.02;
      confidence = Math.min(0.98, confidence + frameBoost * (intent.ocrIntent ? 0.55 : 1.0));
      stoppedReason = confidence >= stopConfidence ? 'confidence_threshold_met' : 'stage1_done';

      trace.push({
        stage: 'sparse-frames',
        executed: true,
        tokensUsed: estTokens1,
        latencyMs: Number(latencyUsedMs.toFixed(3)),
        utilityPerCost: Number(j1.toFixed(4)),
        confidenceAfter: Number(confidence.toFixed(4)),
        framesSelected: selectedFrames.length
      });
    }
  } else {
    stoppedReason = 'budget_exhausted_after_stage0';
  }

  // ===== Stage 2: VLM OCR =====
  if (tierReached === 'sparse-frames' && confidence < stopConfidence && canContinue() && selectedFrames.length) {
    const framesForOcr = selectedFrames.slice(0, maxOcrFrames);
    const estTokens2 = framesForOcr.length * stageCosts.ocrTokensPerFrame;
    const estLat2 = framesForOcr.length * stageCosts.ocrLatencyPerFrameMs;
    const gain2 = estimateExpectedUtilityGain('vlm-ocr', confidence, intent, segments);
    const j2 = gain2 / normalizedCost(estTokens2, estLat2, tokenBudget, latencyBudgetMs);
    const affordable2 = remainingTokens() >= estTokens2 && remainingLatency() >= estLat2;

    if (!affordable2) {
      // Anytime 降级：尝试在剩余预算内抽取更少张 OCR（至少 1 张）
      const affordableCount = Math.min(
        framesForOcr.length,
        Math.floor(remainingTokens() / stageCosts.ocrTokensPerFrame),
        Math.floor(remainingLatency() / stageCosts.ocrLatencyPerFrameMs)
      );
      const pTokens = affordableCount * stageCosts.ocrTokensPerFrame;
      const pLat = affordableCount * stageCosts.ocrLatencyPerFrameMs;
      const j2Partial = affordableCount >= 1
        ? gain2 / normalizedCost(pTokens, pLat, tokenBudget, latencyBudgetMs)
        : 0;
      if (affordableCount >= 1 && (j2Partial >= minUtilityPerCost || options.forceStage2)) {
        const partial = framesForOcr.slice(0, affordableCount);
        const st2 = now();
        if (typeof options.runVlmOcr === 'function') {
          ocrSegments = await options.runVlmOcr({ frames: partial, query, segments });
        } else {
          ocrSegments = partial
            .filter(f => f.ocrText || f.visualText)
            .map((f, idx) => ({
              id: 'ocr-' + (f.id || idx),
              start: Math.max(0, (f.time || 0) - 1),
              end: (f.time || 0) + 1,
              text: String(f.ocrText || f.visualText || '').trim(),
              modality: 'ocr'
            }));
        }
        const elapsed2 = Math.max(0.01, now() - st2);
        tokensUsed += pTokens;
        latencyUsedMs += options.simulateStageLatency ? pLat : elapsed2;
        tierReached = 'vlm-ocr';
        confidence = Math.min(0.99, confidence + (ocrSegments.length ? 0.25 : 0.08));
        stoppedReason = 'anytime_partial_ocr_budget_fit';
        trace.push({
          stage: 'vlm-ocr',
          executed: true,
          partial: true,
          framesOcred: partial.length,
          tokensUsed: pTokens,
          latencyMs: Number(latencyUsedMs.toFixed(3)),
          utilityPerCost: Number(j2Partial.toFixed(4)),
          confidenceAfter: Number(confidence.toFixed(4)),
          ocrCount: ocrSegments.length
        });
      } else {
        stoppedReason = 'budget_exhausted_before_stage2';
        trace.push({ stage: 'vlm-ocr', executed: false, reason: stoppedReason, estTokens: estTokens2, estLatencyMs: estLat2, utilityPerCost: Number(j2.toFixed(4)) });
      }
    } else if (j2 < minUtilityPerCost && !options.forceStage2) {
      stoppedReason = 'low_utility_per_cost_stage2';
      trace.push({ stage: 'vlm-ocr', executed: false, reason: stoppedReason, estTokens: estTokens2, estLatencyMs: estLat2, utilityPerCost: Number(j2.toFixed(4)) });
    } else {
      const st2 = now();
      if (typeof options.runVlmOcr === 'function') {
        ocrSegments = await options.runVlmOcr({ frames: framesForOcr, query, segments });
      } else {
        ocrSegments = framesForOcr
          .filter(f => f.ocrText || f.visualText)
          .map((f, idx) => ({
            id: 'ocr-' + (f.id || idx),
            start: Math.max(0, (f.time || 0) - 1),
            end: (f.time || 0) + 1,
            text: String(f.ocrText || f.visualText || '').trim(),
            modality: 'ocr'
          }));
      }
      const elapsed2 = Math.max(0.01, now() - st2);
      tokensUsed += estTokens2;
      latencyUsedMs += options.simulateStageLatency ? estLat2 : elapsed2;
      tierReached = 'vlm-ocr';
      confidence = Math.min(0.99, confidence + (ocrSegments.length ? 0.30 : 0.10));
      stoppedReason = 'stage2_complete';
      trace.push({
        stage: 'vlm-ocr',
        executed: true,
        framesOcred: framesForOcr.length,
        tokensUsed: estTokens2,
        latencyMs: Number(latencyUsedMs.toFixed(3)),
        utilityPerCost: Number(j2.toFixed(4)),
        confidenceAfter: Number(confidence.toFixed(4)),
        ocrCount: ocrSegments.length
      });
    }
  }

  return {
    tierReached,
    stoppedReason,
    confidence: Number(confidence.toFixed(4)),
    tokensUsed,
    latencyMs: Number(latencyUsedMs.toFixed(3)),
    wallTimeMs: Number((now() - startedAt).toFixed(3)),
    tokenBudget,
    latencyBudgetMs,
    intent,
    subtitleHits,
    frames: selectedFrames,
    ocrSegments,
    trace
  };
}

module.exports = {
  detectQueryIntent,
  estimateSubtitleConfidence,
  estimateExpectedUtilityGain,
  normalizedCost,
  planAndAcquireEvidence
};
