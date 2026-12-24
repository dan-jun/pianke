'use strict';

// Agent 模式：让模型自己决定「查什么、看哪段」再回答。
// 协议不依赖 function calling（DeepSeek / 兼容接口都能用）：每一步只让它返回一个 JSON 动作。
const content = require('./content.cjs');
const { verifyGroundedCitations, enforceGroundedCitations } = require('./citation-verifier.cjs');
const { planAndAcquireEvidence } = require('./anytime-planner.cjs');

const MAX_STEPS = 4;
const OBSERVATION_LIMIT = 1500;

function describeTools(tools) {
  return tools.map(tool => {
    const args = Object.keys(tool.args || {}).join('、') || '无参数';
    return '- ' + tool.name + '（参数：' + args + '）：' + tool.desc;
  }).join('\n');
}

function buildPrompt({ question, tools, history, feedback, anytimeContext }) {
  const lines = [
    '你是一个会自己动手查资料的助手。可用动作：',
    describeTools(tools),
    '',
    '规则：每一步只输出一个 JSON 对象，不要输出别的文字。',
    '要调用工具就输出 {"thought":"为什么这样做","action":"动作名","args":{...}}；',
    '可以回答了就输出 {"thought":"...","action":"final","args":{"answer":"完整回答"}}。',
    '回答必须只依据工具返回的内容与字幕，不确定就说不确定；引用原话时带上 [mm:ss] 时间戳。',
    '',
    '用户的问题：' + question
  ];
  if (anytimeContext) {
    lines.push('', '按预算规划预取的多模态线索：', anytimeContext);
  }
  if (history.length) {
    lines.push('', '你已经做过的步骤（观测结果）：');
    for (const step of history) {
      lines.push('· ' + step.action + '(' + JSON.stringify(step.args) + ') → ' + step.observation.slice(0, OBSERVATION_LIMIT));
    }
  }
  if (feedback) lines.push('', '上一次输出不合规：' + feedback + '。请只输出一个 JSON 对象。');
  return lines.join('\n');
}

// 从模型输出里抠 JSON（容忍围栏和前后说明）。
function extractAction(text) {
  const action = content.parseModelJson(text, ['action']);
  return typeof action?.action === 'string' ? action : null;
}

async function runAgent({ question, tools, settings, segments = [], frames = [], generate = content.generate }, options = {}) {
  const maxSteps = Math.max(1, Math.min(Math.floor(Number(options.maxSteps) || MAX_STEPS), 8));
  if (typeof question !== 'string' || !question.trim()) throw new Error('请输入问题。');
  if (!Array.isArray(tools) || !tools.length) throw new Error('Agent 模式需要至少一个工具。');
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const history = [];
  const observations = [];
  const usage = { input: 0, output: 0, total: 0 };
  let hasUsage = false;

  let plannerResult = null;
  let anytimeContext = '';
  let acquiredFrames = Array.isArray(frames) ? [...frames] : [];
  let acquiredOcrSegments = [];
  if (options.anytimeBudget && typeof options.anytimeBudget === 'object') {
    plannerResult = await planAndAcquireEvidence(
      { query: question, segments, frames: acquiredFrames, duration: options.duration || 0 },
      options.anytimeBudget
    );
    if (plannerResult.frames?.length) acquiredFrames = plannerResult.frames;
    if (plannerResult.ocrSegments?.length) acquiredOcrSegments = plannerResult.ocrSegments;
    const contextParts = [];
    for (const hit of (plannerResult.subtitleHits || []).slice(0, 4)) {
      const m = Math.floor((hit.start || 0) / 60);
      const s = String(Math.floor((hit.start || 0) % 60)).padStart(2, '0');
      contextParts.push(`· [字幕 ${String(m).padStart(2, '0')}:${s}] ${hit.text}`);
    }
    for (const ocr of acquiredOcrSegments.slice(0, 4)) {
      const m = Math.floor((ocr.start || 0) / 60);
      const s = String(Math.floor((ocr.start || 0) % 60)).padStart(2, '0');
      contextParts.push(`· [画面OCR ${String(m).padStart(2, '0')}:${s}] ${ocr.text}`);
    }
    anytimeContext = contextParts.join('\n');
  }

  const finalizeResult = (answerText, citations = []) => {
    let finalAnswer = answerText;
    let verification = null;
    if (options.enforceCitations || options.verifyCitations) {
      const ev = {
        segments: [...segments, ...acquiredOcrSegments],
        frames: acquiredFrames,
        duration: options.duration
      };
      if (options.enforceCitations) {
        const enforced = enforceGroundedCitations(finalAnswer, ev, options.citationOptions || {});
        finalAnswer = enforced.text;
        verification = {
          before: enforced.beforeReport,
          after: enforced.afterReport,
          droppedClaims: enforced.droppedClaims.length
        };
      } else {
        verification = verifyGroundedCitations(finalAnswer, ev, options.citationOptions || {});
      }
    }
    return {
      answer: finalAnswer,
      steps: history,
      citations,
      ...(hasUsage ? { usage } : {}),
      ...(plannerResult ? { planner: plannerResult } : {}),
      ...(verification ? { verification } : {})
    };
  };
  const addUsage = res => {
    const u = res && res.usage;
    if (!u || typeof u !== 'object') return;
    const inp = Math.max(0, Number(u.input) || 0);
    const out = Math.max(0, Number(u.output) || 0);
    const tot = Math.max(0, Number(u.total) || (inp + out));
    if (!inp && !out && !tot) return;
    usage.input += inp;
    usage.output += out;
    usage.total += tot;
    hasUsage = true;
  };
  let feedback = '';

  for (let step = 0; step < maxSteps; step += 1) {
    const prompt = buildPrompt({ question, tools, history, feedback, anytimeContext });
    // 每一步只发提示词（工具负责取字幕片段），不走整份字幕。
    let result;
    try {
      result = await generate({ prompt, plain: true }, settings);
      addUsage(result);
    } catch (error) {
      feedback = '模型请求失败：' + (error?.message || error);
      continue;
    }
    const action = extractAction(result?.text);
    if (!action) {
      feedback = '没有解析出 JSON';
      continue;
    }
    if (action.action === 'final') {
      const answer = typeof action.args?.answer === 'string' ? action.args.answer.trim() : '';
      if (!answer) { feedback = 'final 的 answer 是空的'; continue; }
      return finalizeResult(answer, result.citations || []);
    }
    const tool = byName.get(action.action);
    if (!tool) { feedback = '没有这个动作：' + action.action; continue; }
    let observation = '';
    try {
      observation = String(await tool.run(action.args || {}) ?? '').trim();
      if (observation) observations.push('· ' + action.action + '：' + observation.slice(0, 400));
      feedback = observation ? '' : '工具未返回内容';
    } catch (error) {
      feedback = observation = '工具报错：' + (error?.message || error);
    }
    history.push({
      thought: typeof action.thought === 'string' ? action.thought : '',
      action: action.action,
      args: action.args || {},
      observation: observation.slice(0, OBSERVATION_LIMIT * 2)
    });
  }

  // 步数用完还没 final：用它已经看到的东西兜一个回答。
  if (observations.length) {
    const digest = observations.join('\n');
    try {
      const fallback = await generate({
        plain: true,
        plainText: true,
        prompt: '根据下面这些工具观测结果，直接回答用户的问题（不要输出 JSON，不要提工具）。\n\n问题：' + question + '\n\n观测：\n' + digest
      }, settings);
      addUsage(fallback);
      const answer = String(fallback?.text || '').trim();
      if (answer) return finalizeResult(answer, fallback.citations || []);
    } catch { /* 仍可把已取得的资料交给用户 */ }
    return finalizeResult('未能生成完整回答，已找到以下资料：\n\n' + digest, []);
  }
  throw new Error('Agent 模式没能在 ' + maxSteps + ' 步内完成，可以再试一次。' + (feedback ? ' ' + feedback : ''));
}

module.exports = { runAgent, extractAction, buildPrompt, describeTools, MAX_STEPS };
