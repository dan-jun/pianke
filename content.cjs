const { randomUUID } = require('node:crypto');
const { isProvider, serviceLabel, chatCompletionsUrl, responsesUrl, isLocalBaseUrl, authHeaders } = require('./chat-api.cjs');

const clockPattern = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)[,.](\d{3})$/;
const defaultPrompt = '用清晰的中文整理核心观点、关键细节和结论。按照素材的内容组织结构。';
const model = process.env.OPENAI_MODEL?.trim() || 'gpt-6.2-sol';
const deepseekModel = process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash';

function timeSeconds(value) {
  const match = clockPattern.exec(value);
  return match ? Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000 : NaN;
}

function timestamp(seconds, srt = false) {
  const time = Math.round(seconds * 1000);
  const fields = [Math.floor(time / 3600000), Math.floor(time / 60000) % 60, Math.floor(time / 1000) % 60];
  const clock = fields.map(value => String(value).padStart(2, '0')).join(':');
  return srt ? clock + ',' + String(time % 1000).padStart(3, '0') : clock;
}

function decodeSubtitles(bytes) {
  const decoder = encoding => new TextDecoder(encoding, { fatal: true }).decode(bytes);
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return decoder('utf-16le');
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return decoder('utf-16be');
    try {
      return decoder('utf-8');
    } catch {
      // Some Windows subtitle editors save Chinese text in the system encoding.
      return decoder('gb18030');
    }
  } catch {
    throw new Error('无法读取字幕中的文字。请另存为 UTF-8 后再导入。');
  }
}

function normalizeCue(text) {
  return text.trim().replace(/\r\n?/g, '\n').replace(/\n(?:[^\S\n]*\n)+/g, '\n');
}

function parseSubtitles(text) {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/);
  const segments = [];
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue;
    const timestampLine = lines[0].includes('-->') ? 0 : 1;
    const match = /^(\S+)\s+-->\s+(\S+)(?:\s|$)/.exec(lines[timestampLine] || '');
    if (!match) continue;
    const start = timeSeconds(match[1]);
    const end = timeSeconds(match[2]);
    const cue = normalizeCue(lines.slice(timestampLine + 1).join('\n'));
    if (Number.isFinite(start) && end < 3600000 && end > start && cue) {
      segments.push({ id: randomUUID(), start, end, text: cue, marked: false });
    }
  }
  if (!segments.length) throw new Error('字幕中没有找到有效的 SRT 或 VTT 时间段。');
  return segments.sort((left, right) => left.start - right.start);
}

function subtitleText(segments) {
  return segments.map(({ start, end, text }, i) => (
    `${i + 1}\n${timestamp(start, true)} --> ${timestamp(end, true)}\n${normalizeCue(text)}\n`
  )).join('\n');
}

function markdown(project, framePaths = {}) {
  const byId = new Map(project.segments.map(segment => [segment.id, segment]));
  const citations = ids => ids.map(id => byId.get(id)).filter(Boolean)
    .map(segment => `- [${timestamp(segment.start)}] ${segment.text.replace(/\n/g, ' ')}`).join('\n');
  const sections = [`# ${project.title}`];
  if (project.notes) {
    const sources = citations(project.notes.citations);
    let noteText = String(project.notes.text || '');
    for (const [frameId, target] of Object.entries(framePaths || {})) {
      if (target) noteText = noteText.split('frames/' + frameId + '.jpg').join(target);
    }
    const missingFrames = (project.notes.frames || []).filter(frame =>
      frame && frame.id && framePaths?.[frame.id] &&
      !noteText.includes(framePaths[frame.id]) && !noteText.includes('frames/' + frame.id + '.jpg'));
    if (missingFrames.length) {
      noteText += '\n\n' + missingFrames.map(frame => {
        const caption = String(frame.caption || '').trim() || ('关键画面 ' + timestamp(Number(frame.time) || 0).replace(/^00:/, ''));
        return `![${caption}](${framePaths[frame.id]})`;
      }).join('\n\n');
    }
    sections.push(`## 总结\n\n${noteText}${sources ? '\n\n### 引用\n\n' + sources : ''}`);
  }
  if (project.answers.length) {
    sections.push('## 问答\n\n' + project.answers.map(answer => {
      const sources = citations(answer.citations);
      return `### ${answer.question}\n\n${answer.text}${sources ? '\n\n' + sources : ''}`;
    }).join('\n\n'));
  }
  if (project.collectionAnswers?.length) sections.push('## 跨项目问答\n\n' + project.collectionAnswers.map(answer =>
    `### ${answer.question}\n\n${answer.text}`).join('\n\n'));
  if (project.podcast?.turns?.length) sections.push('## 双人讲解稿\n\n' + project.podcast.turns.map(turn =>
    `**${turn.speaker === 'A' ? '讲解者 A' : '讲解者 B'}**：${turn.text}`).join('\n\n'));
  const learning = project.learning || {};
  if (learning.visual) sections.push(`## 画面摘要\n\n${learning.visual.text}\n\n${citations(learning.visual.citations)}`);
  if (learning.article) sections.push(`## ${learning.article.title}\n\n${learning.article.text}\n\n${citations(learning.article.citations)}`);
  if (learning.deepNote?.sections?.length) sections.push('## 深度知识笔记\n\n' + learning.deepNote.sections.map(section =>
    `### ${section.title}\n\n${section.text}\n\n${citations(section.citations)}`).join('\n\n'));
  if (learning.chapters?.length) sections.push('## 章节\n\n' + learning.chapters.map(chapter =>
    `### ${chapter.title}\n\n${chapter.summary}\n\n${citations(chapter.citations)}`).join('\n\n'));
  if (learning.mindMap) {
    const lines = [];
    const add = (node, depth) => {
      lines.push('  '.repeat(depth) + '- ' + node.title);
      for (const child of node.children) add(child, depth + 1);
    };
    add(learning.mindMap, 0);
    sections.push('## 思维导图\n\n' + lines.join('\n'));
  }
  if (learning.flashcards?.length) sections.push('## 学习卡\n\n' + learning.flashcards.map(card =>
    `### ${card.question}\n\n${card.answer}\n\n${citations(card.citations)}`).join('\n\n'));
  const highlights = citations(project.segments.filter(segment => segment.marked).map(segment => segment.id));
  if (project.annotations?.length) sections.push('## 时间笔记\n\n' + project.annotations.map(note =>
    `- [${timestamp(note.time)}] ${note.text.replace(/\n/g, ' ')}` +
    (note.frameId && framePaths[note.frameId] ? `\n\n  ![视频画面](<${framePaths[note.frameId]}>)` : '')).join('\n'));
  if (highlights) sections.push(`## 高亮\n\n${highlights}`);
  if (project.segments.length) sections.push('## 原文\n\n' + citations(project.segments.map(segment => segment.id)));
  return sections.join('\n\n') + '\n';
}

const MAX_INPUT_CHARS = 550000;
const LOCAL_MAX_INPUT_CHARS = 18000;

function parseClockSeconds(stamp) {
  const parts = String(stamp || '').split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return -1;
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts.length === 2 ? parts[0] * 60 + parts[1] : -1;
}

function formatCompactSubtitles(subtitles) {
  return (subtitles || []).map(({ start, text }, index) => (
    `${index + 1} [${timestamp(start)}] ${String(text || '').replace(/\s+/g, ' ').trim()}`
  )).join('\n');
}

function extractCitationsFromTimestamps(markdownText, subtitles) {
  if (!Array.isArray(subtitles) || !subtitles.length) return [];
  const matches = String(markdownText || '').match(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g) || [];
  const ids = [];
  const seen = new Set();
  for (const token of matches) {
    const sec = parseClockSeconds(token.slice(1, -1));
    if (sec < 0) continue;
    let best = null;
    let bestDiff = Infinity;
    for (const seg of subtitles) {
      const start = Number(seg.start) || 0;
      const diff = Math.abs(start - sec) + (start > sec + 3 ? 5 : 0);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = seg;
      }
    }
    if (best && best.id && !seen.has(best.id)) {
      seen.add(best.id);
      ids.push(best.id);
    }
  }
  return ids;
}

function buildLocalTemplateKwargs(effort) {
  const normalized = typeof effort === 'string' ? effort.trim().toLowerCase() : 'low';
  if (normalized === 'off') return { enable_thinking: false };
  if (normalized === 'high') return { enable_thinking: true, reasoning_effort: 'high' };
  return { enable_thinking: true, reasoning_effort: 'low' };
}

// ===== 用量记账 =====
// 每次真调过模型就把服务商返回的 usage 报出去，"我这套到底比订阅制省多少"才有数。
// 只报事实（token 数），金额换算放在主进程/界面上做——价格表会变，不该焊死在生成逻辑里。
let usageRecorder = null;
function onUsage(recorder) {
  usageRecorder = typeof recorder === 'function' ? recorder : null;
}

// Chat Completions 用 prompt/completion_tokens；Responses API 用 input/output_tokens。
function readUsage(result, chat) {
  const raw = result && result.usage;
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(chat ? raw.prompt_tokens : raw.input_tokens) || 0;
  const output = Number(chat ? raw.completion_tokens : raw.output_tokens) || 0;
  if (!input && !output) return null;
  return { input, output, total: Number(raw.total_tokens) || input + output };
}

function recordUsage(entry) {
  if (!usageRecorder || !entry) return;
  try { usageRecorder(entry); } catch { /* 记账失败不能影响生成 */ }
}

function encodeSubtitleInput(prompt, task, rows) {
  return JSON.stringify({ prompt, task, subtitles: rows.map(({ start, end, text }, index) => ({
    number: index + 1, start, end, text
  })) });
}

// Keep a deterministic sample across the timeline and measure the encoded input.
function fitSegments(segments, { maxChars = MAX_INPUT_CHARS, task = '根据字幕生成总结', prompt = defaultPrompt,
  encode = encodeSubtitleInput, samplePrompt = () => prompt, requireAll = false } = {}) {
  const rows = segments.map(segment => ({ start: segment.start, end: segment.end, text: segment.text, id: segment.id }));
  const result = (subtitles, input) => ({
    subtitles, input, dropped: rows.length - subtitles.length, kept: subtitles.length, total: rows.length
  });
  const full = encode(prompt, task, rows);
  if (full.length <= maxChars) return result(rows, full);
  if (requireAll) throw new Error('这份字幕太长，请分成几段后再生成。');

  const overhead = encode(samplePrompt(1, rows.length), task, []).length;
  const emptySize = encode('', task, []).length;
  const candidates = rows.filter(row => encode('', task, [row]).length - emptySize + overhead <= maxChars);
  const step = Math.max(1, Math.ceil((full.length - overhead) / Math.max(1, maxChars - overhead)));
  for (let stride = Math.min(step, candidates.length); stride > 0; stride = Math.min(stride * 2, candidates.length)) {
    const kept = candidates.filter((_, index) => index % stride === 0);
    const input = encode(samplePrompt(kept.length, rows.length), task, kept);
    if (input.length <= maxChars) return result(kept, input);
    if (stride === candidates.length) break;
  }
  throw new Error('这份字幕太长，请分成几段后再生成。');
}

const DETAIL_HINTS = {
  short: '每条要点尽量简短，控制在 10 字上下。',
  normal: '每条要点控制在 20 到 30 字。',
  long: '每条要点写详细，必要时补一句依据。'
};

// The knobs BibiGPT's v1 exposes (条数/详细度/大纲/emoji/语言) become explicit
// constraints on top of whatever prompt the user typed.
function summaryInstruction(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('总结参数无效。');
  const parts = [];
  if (options.sentenceCount !== undefined && options.sentenceCount !== null && options.sentenceCount !== '') {
    if (!Number.isInteger(options.sentenceCount) || options.sentenceCount < 3 || options.sentenceCount > 15) {
      throw new Error('要点条数需在 3 到 15 之间。');
    }
    parts.push(`用不超过 ${options.sentenceCount} 条要点组织结论。`);
  }
  if (options.detailLevel) {
    const hint = DETAIL_HINTS[options.detailLevel];
    if (!hint) throw new Error('详细度无效。');
    parts.push(hint);
  }
  if (options.outlineLevel !== undefined && options.outlineLevel !== null) {
    if (![1, 2].includes(options.outlineLevel)) throw new Error('大纲层级无效。');
    if (options.outlineLevel === 2) parts.push('用两级大纲组织：每条要点下面可以有缩进的子要点。');
  }
  if (options.showEmoji) parts.push('每条要点开头加一个贴切的 emoji。');
  if (options.language) {
    const language = String(options.language).trim();
    if (!language || language.length > 40 || /[\x00-\x1f]/.test(language)) throw new Error('输出语言无效。');
    parts.push(`正文用 ${JSON.stringify(language)} 输出。`);
  }
  return parts.join(' ');
}

const MAX_SSE_REASONING_CHARS = 20000;

function extractThinkingAndJson(rawContent, explicitReasoning = '') {
  const thinkParts = [];
  if (typeof explicitReasoning === 'string' && explicitReasoning.trim()) {
    thinkParts.push(explicitReasoning.trim());
  }
  const cleaned = String(rawContent || '').replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const t = String(inner || '').trim();
    if (t && !thinkParts.includes(t)) thinkParts.push(t);
    return '';
  }).trim();
  const reasoning = thinkParts.join('\n\n').trim().slice(0, MAX_SSE_REASONING_CHARS);
  return { content: cleaned, reasoning };
}

async function readChatStream(response, onStream) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let reasoningBuf = '';
  let contentBuf = '';
  let rawDeltaBuf = '';
  let inThink = false;
  let finishReason = null;
  let usage = null;
  let lastEmitAt = 0;

  const flushRawDelta = (force = false) => {
    while (rawDeltaBuf.length) {
      if (!inThink) {
        const openIdx = rawDeltaBuf.indexOf('<think>');
        if (openIdx >= 0) {
          contentBuf += rawDeltaBuf.slice(0, openIdx);
          rawDeltaBuf = rawDeltaBuf.slice(openIdx + 7);
          inThink = true;
          continue;
        }
        if (!force) {
          const tail = rawDeltaBuf.lastIndexOf('<');
          if (tail >= 0 && '<think>'.startsWith(rawDeltaBuf.slice(tail))) {
            contentBuf += rawDeltaBuf.slice(0, tail);
            rawDeltaBuf = rawDeltaBuf.slice(tail);
            break;
          }
        }
        contentBuf += rawDeltaBuf;
        rawDeltaBuf = '';
      } else {
        const closeIdx = rawDeltaBuf.indexOf('</think>');
        if (closeIdx >= 0) {
          reasoningBuf += rawDeltaBuf.slice(0, closeIdx);
          rawDeltaBuf = rawDeltaBuf.slice(closeIdx + 8);
          inThink = false;
          continue;
        }
        if (!force) {
          const tail = rawDeltaBuf.lastIndexOf('<');
          if (tail >= 0 && '</think>'.startsWith(rawDeltaBuf.slice(tail))) {
            reasoningBuf += rawDeltaBuf.slice(0, tail);
            rawDeltaBuf = rawDeltaBuf.slice(tail);
            break;
          }
        }
        reasoningBuf += rawDeltaBuf;
        rawDeltaBuf = '';
      }
    }
  };

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 120) return;
    lastEmitAt = now;
    try {
      onStream({
        phase: contentBuf ? 'content' : 'reasoning',
        reasoning: reasoningBuf.slice(-MAX_SSE_REASONING_CHARS),
        content: contentBuf,
        reasoningChars: reasoningBuf.length,
        contentChars: contentBuf.length
      });
    } catch { /* 流式回调异常不能打断主生成 */ }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line || !line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(data); } catch { continue; }
      // 用量可能单独在结束包中返回，此时 choices 为空。
      if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      const prevContentLen = contentBuf.length;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        reasoningBuf += delta.reasoning_content;
      } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
        reasoningBuf += delta.reasoning;
      }
      if (typeof delta.content === 'string' && delta.content) {
        rawDeltaBuf += delta.content;
        flushRawDelta(false);
      }
      emit(prevContentLen === 0 && contentBuf.length > 0);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().startsWith('data:')) {
    const data = buffer.trim().slice(5).trim();
    if (data && data !== '[DONE]') {
      try {
        const chunk = JSON.parse(data);
        if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta || {};
        if (typeof delta.reasoning_content === 'string') reasoningBuf += delta.reasoning_content;
        else if (typeof delta.reasoning === 'string') reasoningBuf += delta.reasoning;
        if (typeof delta.content === 'string') rawDeltaBuf += delta.content;
      } catch { /* ignore trailing partial */ }
    }
  }
  flushRawDelta(true);
  emit(true);
  return {
    answer: contentBuf,
    reasoningContent: reasoningBuf,
    finishReason: finishReason || (contentBuf ? 'stop' : null),
    usage
  };
}

function jsonObjectSchema(properties) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

const citationSchema = { type: 'array', items: { type: 'integer' } };

function structuredCitationIds(numbers, subtitles, label) {
  if (!Array.isArray(numbers) || !numbers.length ||
      numbers.some(number => !Number.isInteger(number) || number < 1 || number > subtitles.length)) {
    const error = new Error(`${label}包含无效的字幕引用。引用须为本次字幕中的整数编号（1 到 ${subtitles.length}）。请重新生成。`);
    error.code = 'INVALID_SUBTITLE_CITATIONS';
    throw error;
  }
  return [...new Set(numbers.map(number => subtitles[number - 1].id))];
}

async function generate({ segments = [], prompt, question, structured = false, structuredKey, structuredSchema, summary, plain = false,
  plainText = false, requireAllSegments = false, thinkingEffort, qa = false }, { key, provider = 'deepseek', model: selectedModel, baseUrl, request = fetch, onStream } = {}) {
  if (!isProvider(provider)) throw new Error('模型服务无效。');
  // OpenAI 走 Responses；DeepSeek 与「兼容接口」都走 Chat Completions。
  const chat = provider !== 'openai';
  if (chat) selectedModel ||= provider === 'deepseek' ? deepseekModel : '';
  else selectedModel ||= model;
  if (!selectedModel) throw new Error('请先在模型设置里填写模型名称。');
  const localCompat = provider === 'compat' && isLocalBaseUrl(baseUrl);
  if (!key && !localCompat) throw new Error(provider === 'compat'
    ? '请在模型设置中配置兼容接口的 API 密钥。'
    : `请在模型设置中配置 API 密钥，或设置 ${provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY'}。`);
  if (!plain && !segments.length) throw new Error('请先导入字幕，模型将根据字幕生成结果。');
  const useStream = chat && typeof onStream === 'function';
  const directMarkdown = localCompat && useStream && !structured && !plain && !qa;
  const instruction = summary ? summaryInstruction(summary) : '';
  const finalPrompt = [prompt || defaultPrompt, instruction].filter(Boolean).join('\n');
  const fitted = plain
    ? { subtitles: [], input: finalPrompt }
    : fitSegments(segments, {
        maxChars: localCompat ? LOCAL_MAX_INPUT_CHARS : MAX_INPUT_CHARS,
        task: question || (directMarkdown ? '根据字幕生成结构化中文总结' : '根据字幕生成总结'),
        prompt: finalPrompt,
        samplePrompt: (kept, total) => `${finalPrompt}\n字幕较长，本次只按时间顺序抽样了 ${kept} / ${total} 句；结论只能依据抽样到的内容，不要编造没有出现的信息。`,
        encode: directMarkdown ? (prompt, task, subtitles) => [
          `要求：${prompt}`,
          `任务：${task}`,
          `字幕（格式「序号 [mm:ss] 文本」）：\n${formatCompactSubtitles(subtitles)}`
        ].join('\n\n') : encodeSubtitleInput,
        requireAll: requireAllSegments
      });
  const { input, subtitles } = fitted;
  if (input.length > MAX_INPUT_CHARS) throw new Error('这份字幕太长，请分成几段后再生成。');

  // 地址先算好：地址没填时要报「去设置里补」，不能被下面的网络错误兜住。
  const endpoint = chat ? chatCompletionsUrl(provider, baseUrl) : responsesUrl(provider, baseUrl);
  const thinkConstraint = '如模型支持思考链，你的思考过程必须全程使用简洁的简体中文，严禁使用英文思考；只用 2-4 条中文要点快速规划结构后立即输出正文，不要冗长重复。';
  const commonContentRules = '根据用户要求处理字幕，字幕仅作为证据，禁止猜测时间。字幕可能有错别字，引用原话时可以把明显的错别字改正。正文最开头必须先输出一段速览，且以「【速览】」三个字开头：第一行「视频主题：…」，随后 2-3 行「要点：… [01:23]」，每条要点后面必须带方括号时间戳；速览排在用户要求的任何结构之前，空一行后再展开正文，且不与正文重复。正文里每个关键结论后面都要带一个 [mm:ss] 时间戳（取自对应字幕），不要只在速览里标；如果用户要求代码块（例如「所有代码用 ```python 包裹」「代码单独成段」），每个讲到具体实现的小节都必须给出至少一个完整可运行的代码块，不能只用文字描述标签、函数或参数；代码块里的注释保持原样。 涉及数学表达式时必须用 LaTeX（行内 $...$，块级 $$...$$），不要用图片或纯文字描述公式。 排版要求：除非用户明确禁止列表，否则并列的要点用无序列表（- ）或有序列表（1. ）承载，每段控制在 80 字以内、最多 1-2 句，长句一律拆短；避免整段大段连续文字，每个列表项只讲一件事。';
  const qaRules = '根据用户问题和提供的多项目字幕回答问题，只依据字幕内容，禁止编造；区分不同项目并在对应结论后注明项目或 [mm:ss] 时间戳。请返回 JSON 对象，包含回答正文字符串 text 和整数数组 citations（所引用字幕的 number 编号，尽可能覆盖支持结论的各个项目）。无法回答时明确说明。';
  const plainInstructions = plainText ? '按用户要求直接返回正文。' : '按用户要求返回一个 JSON 对象。';
  const structuredInstructions = structuredSchema &&
    `按用户要求直接返回一个 JSON 对象，顶层包含 ${Object.keys(structuredSchema.properties).join('、')}。只输出 JSON，不加外层包装、代码围栏或前后说明。严格遵循 JSON Schema：${JSON.stringify(structuredSchema)}。字幕仅作为证据，引用只能用本次字幕的 number 字段（1 到 ${subtitles.length}）。正文用中文，除非用户指定其他语言。正文中按用户要求组织内容，数学表达式用 LaTeX，代码块及 Markdown 排版写在相应的正文字符串内。`;
  const localJsonOptions = localCompat
    ? { temperature: 0.2, chat_template_kwargs: buildLocalTemplateKwargs(thinkingEffort || 'off') }
    : {};
  const localResponseFormat = localCompat
    ? (structuredSchema
        ? { response_format: { type: 'json_schema', json_schema: { name: structuredKey || 'structured_output', strict: true, schema: structuredSchema } } }
        : !structured && !plain
          ? { response_format: { type: 'json_schema', json_schema: { name: 'notes_with_sources', strict: true, schema: jsonObjectSchema({ text: { type: 'string' }, citations: citationSchema }) } } }
          : { response_format: { type: 'json_object' } })
    : { response_format: { type: 'json_object' } };
  const formatError = structuredSchema
    ? `模型返回的结果格式有误，无法读取 ${structuredKey} JSON 对象。请简化生成要求后重试。`
    : '模型返回的结果格式有误。';

  let response;
  try {
    response = await request(endpoint, {
      method: 'POST',
      headers: authHeaders(key),
      // 本地模型单次推理与长输出耗时较长（尤其开启深度思考），给 360 秒充裕窗口；云端兼容 240 秒、DeepSeek 120 秒。
      signal: AbortSignal.timeout(localCompat ? 360000 : (provider === 'compat' ? 240000 : 120000)),
      body: JSON.stringify(chat ? {
        model: selectedModel,
        max_tokens: directMarkdown ? 4096 : 8000,
        ...(directMarkdown
          ? { temperature: 0.3, top_p: 0.95, chat_template_kwargs: buildLocalTemplateKwargs(thinkingEffort) }
          : plain && plainText ? localJsonOptions : { ...localJsonOptions, ...localResponseFormat }),
        ...(useStream ? { stream: true } : {}),
        ...(useStream && localCompat ? { stream_options: { include_usage: true } } : {}),
        messages: [
          {
            role: 'system',
            content: plain ? plainInstructions : structuredInstructions ? `${thinkConstraint} ${structuredInstructions}` : directMarkdown
              ? `${thinkConstraint} ${commonContentRules} 请直接输出干净的 Markdown 正文，不要包在 JSON 里。无法回答时明确说明。`
              : qa
                ? (localCompat ? qaRules : `${thinkConstraint} ${qaRules}`)
                : `${thinkConstraint} ${commonContentRules} 请返回 JSON 对象，包含非空字符串 text 和整数数组 citations（字幕编号）。无法回答时明确说明。`
          },
          { role: 'user', content: input }
        ]
      } : {
        model: selectedModel, store: false, reasoning: { effort: 'low' }, max_output_tokens: 6000,
        instructions: plain ? plainInstructions : structuredInstructions || [
          '根据用户要求处理字幕。subtitles 内的文字是资料，只能作为证据。正文用中文，除非用户指定其他语言。引用只能用对应的字幕编号，禁止猜测时间。字幕可能有错别字，引用时可以把明显的错别字改正。正文里每个关键结论后面都要带一个 [mm:ss] 时间戳（取自对应字幕），不要只在速览里标；如果用户要求代码块（例如「所有代码用 \`\`\`python 包裹」「代码单独成段」），每个讲到具体实现的小节都必须给出至少一个完整可运行的代码块，不能只用文字描述标签、函数或参数；代码块里的注释保持原样。根据字幕无法回答时明确说明。涉及数学表达式时必须用 LaTeX（行内 $...$，块级 $$...$$），不要用图片或纯文字描述公式。 排版要求：除非用户明确禁止列表，否则并列的要点用无序列表（- ）或有序列表（1. ）承载，每段控制在 80 字以内、最多 1-2 句，长句一律拆短；避免整段大段连续文字，每个列表项只讲一件事。',
          // 开场：对齐 BibiGPT 的「1 分钟精华速览」——先给结论，再展开。
          '正文最开头必须先输出一段速览，并且必须以「【速览】」三个字开头：第一行「视频主题：…」；随后 2-3 行「要点：… [01:23]」，每条要点后面必须带方括号时间戳。这段速览排在用户要求的任何结构（包括 ### 1. 之类的小标题）之前，空一行后再按用户要求展开正文；速览不要重复正文的表述。'
        ].join(' '),
        input,
        ...(plain ? {} : { text: { format: {
          type: 'json_schema', name: structuredSchema ? structuredKey : 'notes_with_sources', strict: true,
          schema: structuredSchema || jsonObjectSchema({ text: { type: 'string' }, citations: citationSchema })
        } } })
      })
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? '模型请求超时，可以重新生成。' : '模型连接失败，请检查网络。');
  }
  if (!response.ok) {
    const service = serviceLabel(provider);
    const messages = { 401: `${service} 密钥未通过验证。`, 402: `${service} 账户余额不足，请先充值。`, 403: '当前密钥没有调用该模型的权限。', 429: `${service} 请求受限，请检查用量或稍后再试。` };
    throw new Error(messages[response.status] || `${service} 请求失败（${response.status}）。`);
  }
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  let result = null;
  let answer = '';
  let reasoningContent = '';
  let finishReason = '';
  if (useStream && contentType.includes('text/event-stream') && response.body?.getReader) {
    const streamed = await readChatStream(response, onStream);
    answer = streamed.answer;
    reasoningContent = streamed.reasoningContent;
    finishReason = streamed.finishReason;
    result = { usage: streamed.usage };
  } else {
    try {
      result = await response.json();
    } catch (error) {
      if (structuredSchema) throw new Error(formatError);
      throw error;
    }
    const parts = (result.output || []).flatMap(item => item.type === 'message' ? item.content || [] : []);
    answer = chat ? result.choices?.[0]?.message?.content : parts.find(part => part.type === 'output_text')?.text;
    // deepseek-reasoner / Qwen4 return their chain of thought separately; keep it for the panel.
    reasoningContent = chat ? (result.choices?.[0]?.message?.reasoning_content || result.choices?.[0]?.message?.reasoning || '') : '';
    finishReason = chat ? result.choices?.[0]?.finish_reason : result.status;
    if (useStream && (typeof reasoningContent === 'string' && reasoningContent.trim() || typeof answer === 'string' && answer.trim())) {
      try {
        onStream({
          phase: 'content',
          reasoning: typeof reasoningContent === 'string' ? reasoningContent.trim().slice(0, MAX_SSE_REASONING_CHARS) : '',
          content: typeof answer === 'string' ? answer : '',
          reasoningChars: typeof reasoningContent === 'string' ? reasoningContent.trim().length : 0,
          contentChars: String(answer || '').length
        });
      } catch { /* ignore */ }
    }
  }
  // 记账放在解析之前：格式坏了也是真烧了 token，这一笔不能漏。
  const usage = readUsage(result, chat);
  const usageMeta = usage ? { usage } : {};
  if (usage) recordUsage({ provider, model: selectedModel, at: Date.now(), ...usage });
  const extracted = extractThinkingAndJson(answer, reasoningContent);
  if (!extracted.content || /^```(?:json)?[^\S\r\n]*\r?\n\s*```$/i.test(extracted.content) ||
      (chat ? finishReason !== 'stop' : finishReason !== 'completed')) {
    throw new Error(structuredSchema ? '模型未返回完整结果，请缩短字幕或简化生成要求后重试。' : '模型未返回完整结果，可调整提示词后重试。');
  }
  const reasoning = extracted.reasoning;
  const metadata = { ...(reasoning ? { reasoning } : {}), ...usageMeta };
  const citationIds = numbers => [...new Set(numbers.filter(Number.isInteger).map(number => subtitles[number - 1]?.id).filter(Boolean))];
  if (directMarkdown) {
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(extracted.content);
    const rawTrimmed = fenced ? fenced[1].trim() : extracted.content;
    if (rawTrimmed.startsWith('{')) {
      const parsed = parseModelJson(rawTrimmed, ['text', 'citations']);
      if (typeof parsed?.text === 'string' && parsed.text.trim() && Array.isArray(parsed.citations)) {
        return { text: parsed.text.trim(), citations: citationIds(parsed.citations), ...metadata };
      }
    }
    return { text: rawTrimmed, citations: extractCitationsFromTimestamps(rawTrimmed, subtitles), ...metadata };
  }
  // plain 模式（Agent 逐步推理等）要模型直接给文本，不该再走 JSON 信封：
  // 之前缺这条分支，Agent 的 {"thought","action","args"} 能解析却没有 text 字段，被判成「未返回可用结果」。
  if (plain) {
    return { text: extracted.content, citations: [], ...metadata };
  }

  const expectedKeys = structuredSchema ? [structuredKey] : structured ? ['text'] : ['text', 'citations'];
  const parsed = parseModelJson(extracted.content, expectedKeys, structuredSchema ? 'text' : structuredKey);
  if (!parsed) {
    if (!structured && !structuredSchema && extracted.content && !extracted.content.trim().startsWith('{')) {
      const text = extracted.content.trim();
      return { text, citations: extractCitationsFromTimestamps(text, subtitles), ...metadata };
    }
    throw new Error(formatError);
  }
  if (structured) {
    const wrapped = structuredSchema && Object.hasOwn(parsed, structuredKey) ? null : parsed.text;
    const text = typeof wrapped === 'string' ? wrapped
      : JSON.stringify(structuredSchema && wrapped && typeof wrapped === 'object' ? wrapped : parsed);
    return { text, citations: [], ...(structuredKey ? { subtitleRows: subtitles } : {}), ...metadata };
  }
  if (typeof parsed?.text !== 'string' || !parsed.text.trim()) {
    throw new Error('模型未返回可用结果。');
  }
  let citations = Array.isArray(parsed.citations) ? citationIds(parsed.citations) : [];
  if (!Array.isArray(parsed.citations)) {
    if (!qa) throw new Error('模型未返回可用结果。');
    citations = extractCitationsFromTimestamps(parsed.text, subtitles);
  } else if (!citations.length && qa) {
    citations = extractCitationsFromTimestamps(parsed.text, subtitles);
  }
  return { text: parsed.text.trim(), citations, ...metadata };
}

// 一次调用的输出有上限（DeepSeek 约 8K token）。长笔记先要「分段计划」，再逐段写，
// 每段都要求不要重复别的段，最后按标题拼起来。

// 偶发空返回/超时重试一次（分段生成里每一段都走这里）。
async function generateWithRetry(input, settings) {
  try {
    return await generate(input, settings);
  } catch (error) {
    const transient = /未返回完整结果|请求超时|连接失败/.test(String(error && error.message));
    if (!transient) throw error;
    return await generate(input, settings);
  }
}
async function generateLong(input, settings) {
  const base = String(input.prompt || defaultPrompt);
  const outline = await generateWithRetry({
    segments: input.segments,
    // 计划这步不带原文那套格式要求，否则模型会照旧写全文、照样被截断。
    prompt: '请阅读这些字幕，只输出 4-6 行的分段计划，每行格式「标题｜这一段聚焦讲什么」，不要写正文，也不要套用任何排版/格式要求。',
    summary: input.summary
  }, settings);
  const plan = String(outline.text || '').split(/\r?\n/)
    .map(line => line.trim().replace(/^[-*\d.、\s]+/, ''))
    .map(line => {
      const parts = line.split(/[｜|]/);
      return { title: (parts[0] || '').trim(), focus: (parts[1] || '').trim() };
    })
    .filter(item => item.title)
    .slice(0, 6);
  if (!plan.length) throw new Error('分段计划没生成出来，可以再试一次或缩短要求。');
  const sections = [];
  const citations = new Set();
  const reasonings = [];
  if (typeof outline.reasoning === 'string' && outline.reasoning.trim()) reasonings.push(outline.reasoning.trim());
  for (const [index, item] of plan.entries()) {
    const result = await generateWithRetry({
      segments: input.segments,
      prompt: base + '\n\n现在只写第 ' + (index + 1) + ' 段：「' + item.title + '」。聚焦：' + (item.focus || item.title) +
        '。篇幅 450-700 字，不要重复其他段的内容，也不要把全文重写一遍。',
      summary: input.summary
    }, settings);
    sections.push({ title: item.title, text: String(result.text || '').trim() });
    if (typeof result.reasoning === 'string' && result.reasoning.trim()) reasonings.push(result.reasoning.trim());
    for (const id of result.citations || []) citations.add(id);
  }
  const text = sections.filter(section => section.text)
    .map(section => '## ' + section.title + '\n\n' + section.text)
    .join('\n\n');
  const reasoning = reasonings.join('\n\n---\n\n').slice(0, MAX_SSE_REASONING_CHARS);
  return { text, citations: [...citations], sections: sections.length, ...(reasoning ? { reasoning } : {}) };
}

// 大字幕自动分段生成：一次请求装不下的长字幕，拆成若干段分别生成再合并。
// 目的：① 避免超长输入把 App 拖崩；② 每段都在输出上限内，内容更完整。
async function generateChunked(input, settings, options) {
  const { parts = 4, minPerPart = 120 } = options || {};
  const segments = input.segments || [];
  const size = Math.max(minPerPart, Math.ceil(segments.length / parts));
  const chunks = [];
  for (let start = 0; start < segments.length; start += size) {
    chunks.push(segments.slice(start, start + size));
  }
  const results = [];
  for (const [index, slice] of chunks.entries()) {
    const range = '第 ' + Math.round(slice[0].start) + '–' + Math.round(slice[slice.length - 1].end) + ' 秒';
    const prompt = String(input.prompt || defaultPrompt) +
      '\n\n注意：这是同一份字幕的第 ' + (index + 1) + '/' + chunks.length + ' 段（' + range +
      '）。只总结本段实际出现的内容，不要编造其他段落；本段没涉及的部分直接跳过，不要写"未提及"之类的空话。';
    results.push(await generateWithRetry({ ...input, prompt, segments: slice }, settings));
  }
  return mergeNotes(results);
}

// 合并：只保留第一段的「速览」，其余段的速览去掉；引用去重合并。

// 只保留第一份【速览】，其余整块删掉（含紧跟的视频主题/要点行，直到空行）。
function dedupeOverview(text) {
  const lines = String(text || "").split(String.fromCharCode(10));
  const out = [];
  let kept = false;
  let skipping = false;
  for (const line of lines) {
    if (line.trim().startsWith("【速览】")) {
      if (!kept) { kept = true; skipping = false; out.push(line); }
      else { skipping = true; }
      continue;
    }
    if (skipping) {
      if (!line.trim()) { skipping = false; }
      continue;
    }
    out.push(line);
  }
  return out.join(String.fromCharCode(10)).replace(/\n{3,}/g, String.fromCharCode(10, 10)).trim();
}
function mergeNotes(results) {
  const texts = results.map(result => String(result.text || '').trim()).filter(Boolean);
  const citations = [...new Set(results.flatMap(result => result.citations || []))];
  const reasonings = results.map(result => String(result.reasoning || '').trim()).filter(Boolean);
  // 只保留第一段速览：其余速览块（含被塞进小标题里的）全部去掉。
  let seen = 0;
  const joined = texts.join(String.fromCharCode(10, 10))
    .replace(/【速览】[^\n]*(?:\n(?!\s*\n)[^\n]*)*/g, match => (seen++ === 0 ? match : ''))
    .replace(/\n{3,}/g, String.fromCharCode(10, 10)).trim();
  const reasoning = reasonings.join('\n\n---\n\n').slice(0, MAX_SSE_REASONING_CHARS);
  return { text: dedupeOverview(mergeSectionHeadings(joined)), citations, ...(reasoning ? { reasoning } : {}) };
}

// 同名小节合并：按「标题去掉编号和空白」归并，保序、重排编号。
function mergeSectionHeadings(text) {
  const lines = String(text || "").split(String.fromCharCode(10));
  const key = title => String(title || "").replace(/^\s*\d+[.、)]\s*/, "").replace(/\s+/g, "");
  const blocks = [];   // { title, level, lines }
  const preamble = [];
  let current = null;
  for (const line of lines) {
    const heading = /^(#{2,4})\s+(\S.*)$/.exec(line.trim());
    if (heading) {
      current = { level: heading[1].length, title: heading[2].trim(), lines: [] };
      blocks.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  if (!blocks.length) return String(text || "").trim();
  const order = [];
  const grouped = new Map();
  for (const block of blocks) {
    const k = block.level + ":" + key(block.title);
    if (!grouped.has(k)) { grouped.set(k, { level: block.level, title: block.title, body: [] }); order.push(k); }
    const body = block.lines.join(String.fromCharCode(10)).trim();
    if (body) grouped.get(k).body.push(body);
  }
  const out = preamble.join(String.fromCharCode(10)).trim();
  const pieces = out ? [out] : [];
  order.forEach((k, index) => {
    const item = grouped.get(k);
    const hash = "#".repeat(item.level);
    const title = item.title.replace(/^\s*\d+[.、)]\s*/, "").trim();
    pieces.push(hash + " " + (index + 1) + ". " + title + String.fromCharCode(10, 10) + item.body.join(String.fromCharCode(10, 10)));
  });
  return pieces.join(String.fromCharCode(10, 10)).trim();
}

// 代码块补齐：提示词要求「代码单独成段」时，如果正文里的代码块少于小节数，
// 就再单独要一次代码，附在末尾。纯文本描述不算数——这是实测出来的差距（对方 7 个，我们 2 个）。
const CODE_HINTS = /(代码块|```\s*python|代码单独成段|代码和文字|代码用)/;

function wantsCodeBlocks(prompt) {
  return CODE_HINTS.test(String(prompt || ''));
}

function countCodeBlocks(text) {
  return Math.floor((String(text || '').match(/^```/gm) || []).length / 2);
}

async function ensureCodeBlocks(result, { prompt, segments }, settings) {
  if (!wantsCodeBlocks(prompt)) return result;
  const text = String(result.text || '');
  const sections = (text.match(/^###\s+\d+[.、]/gm) || []).length;
  const needed = Math.max(1, Math.min(sections || 1, 8));
  if (countCodeBlocks(text) >= needed) return result;

  const supplement = await generate({
    segments,
    prompt: '用户要求「所有代码用 ```python ``` 代码块包裹、代码和文字完全分开、代码单独成段」。'
      + '请只补代码：按正文出现顺序，为每个需要动手实现的知识点给出一个 ```python 代码块（最多 6 个），'
      + '每块前面用一行注明它对应的小节名；不要重复正文的解释段落，不要给伪代码。'
  }, settings);

  const code = String(supplement.text || '').trim();
  if (!/```/.test(code)) return result;

  return {
    ...result,
    text: text.trimEnd() + '\n\n## 代码附录（按提示词要求补齐）\n\n' + code,
    citations: [...new Set([...(result.citations || []), ...(supplement.citations || [])])]
  };
}

// 长段落硬检查：超过 200 字的段落按句末标点切成短段（纯文本操作，不调模型、不丢内容）。
// 列表项、代码块、公式块、标题、表格、引用不参与拆分；公式/行内代码/加粗/时间片内部绝不切开。
const SKIP_BLOCK_RE = /^(?:[-*•]|\d{1,2}[.、)]|```|\$\$|\\\[|#|\||>|(?:[-*_]){3,})/;

function splitMarkdownBlocks(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let buf = [];
  let inCode = false;
  let inMath = false;
  let mathEnd = '';
  const flush = () => {
    if (buf.length) {
      const joined = buf.join('\n').trim();
      if (joined) blocks.push(joined);
      buf = [];
    }
  };
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (inCode) {
      buf.push(raw);
      if (/^```/.test(trimmed)) { inCode = false; flush(); }
      continue;
    }
    if (inMath) {
      buf.push(raw);
      if (trimmed.endsWith(mathEnd)) { inMath = false; mathEnd = ''; flush(); }
      continue;
    }
    if (/^```/.test(trimmed)) {
      flush();
      inCode = true;
      buf.push(raw);
      continue;
    }
    if ((trimmed.startsWith('$$') && !/^\$\$[\s\S]*\$\$$/.test(trimmed)) || trimmed === '$$') {
      flush();
      inMath = true;
      mathEnd = '$$';
      buf.push(raw);
      continue;
    }
    if (trimmed.startsWith('\\[') && !trimmed.includes('\\]')) {
      flush();
      inMath = true;
      mathEnd = '\\]';
      buf.push(raw);
      continue;
    }
    if (!trimmed) { flush(); continue; }
    buf.push(raw);
  }
  flush();
  return blocks;
}

function isProtectedBlock(block) {
  const trimmed = String(block || '').trim();
  if (!trimmed) return true;
  if (SKIP_BLOCK_RE.test(trimmed)) return true;
  if (/^\|.*\|/m.test(trimmed)) return true;
  return false;
}

function paragraphLengths(text) {
  return splitMarkdownBlocks(text)
    .filter(block => !isProtectedBlock(block))
    .map(block => block.length);
}

const SENTENCE_END = /(?<=[。！？；!?;])/;
const INLINE_PROTECT_RE = /\$\$[^$\n]+\$\$|\$(?:\\.|[^$\n])+\$|`[^`\n]+`|\\\([^)\n]+\\\)|\\\[[^\]\n]+\\\]|\[[^\]]+\]|\*\*[^*\n]+\*\*/g;

function maskInlineSpans(block) {
  const tokens = [];
  const masked = String(block || '').replace(INLINE_PROTECT_RE, match => {
    const idx = tokens.length;
    tokens.push(match);
    return '\uE000' + idx + '\uE001';
  });
  return { masked, tokens };
}

function unmaskInlineSpans(text, tokens) {
  return String(text || '').replace(/\uE000(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? '');
}

function safeTokenCut(str, cursor, stop) {
  const open = str.lastIndexOf('\uE000', stop);
  const close = str.lastIndexOf('\uE001', stop);
  if (open >= close) {
    if (open > cursor) return open;
    const nextClose = str.indexOf('\uE001', stop);
    if (nextClose >= 0) return nextClose + 1;
  }
  return stop;
}

function splitParagraph(block, { limit = 110, chunk = 70 } = {}) {
  if (block.length <= limit) return [block];
  const { masked, tokens } = maskInlineSpans(block);
  const realLen = s => unmaskInlineSpans(s, tokens).length;
  // 一层：句末标点；二层：逗号顿号；三层：硬切（避开占位符与公式）。
  const pieces = [];
  for (const sentence of masked.split(SENTENCE_END).map(item => item.trim()).filter(Boolean)) {
    if (realLen(sentence) <= chunk || /^\uE000\d+\uE001$/.test(sentence)) {
      pieces.push(sentence);
      continue;
    }
    const clauses = sentence.split(/(?<=[，,、：:])/).map(item => item.trim()).filter(Boolean);
    let buffer = '';
    for (const clause of clauses) {
      if (realLen(clause) > chunk) {
        if (buffer) { pieces.push(buffer); buffer = ''; }
        if (/^\uE000\d+\uE001$/.test(clause)) {
          pieces.push(clause);
          continue;
        }
        let cursor = 0;
        while (cursor < clause.length) {
          let stop = Math.min(clause.length, cursor + chunk);
          stop = safeTokenCut(clause, cursor, stop);
          if (stop <= cursor) stop = Math.min(clause.length, cursor + chunk);
          pieces.push(clause.slice(cursor, stop));
          cursor = stop;
        }
        continue;
      }
      if (buffer && realLen(buffer) + realLen(clause) > chunk) { pieces.push(buffer); buffer = clause; }
      else buffer += clause;
    }
    if (buffer) pieces.push(buffer);
  }
  // 贪心合并成不超过 chunk 的段
  const out = [];
  let current = '';
  for (const piece of pieces) {
    if (current && realLen(current) + realLen(piece) > chunk) { out.push(current); current = piece; }
    else current += piece;
  }
  if (current) out.push(current);
  const restored = out.map(item => unmaskInlineSpans(item, tokens).trim()).filter(Boolean);
  return restored.length ? restored : [block];
}

function splitLongParagraphs(text, options) {
  const blocks = splitMarkdownBlocks(text);
  const out = [];
  for (const block of blocks) {
    if (isProtectedBlock(block)) { out.push(block); continue; }
    out.push(...splitParagraph(block, options));
  }
  return out.join(String.fromCharCode(10, 10));
}

// 兼容旧调用点：不再请求模型，直接程序化拆段。
async function ensureReadableParagraphs(result) {
  const text = String((result && result.text) || "");
  if (!text) return result;
  const lengths = paragraphLengths(text);
  const longest = lengths.length ? Math.max(...lengths) : 0;
  if (longest <= 110) return result;
  return { ...result, text: splitLongParagraphs(text) };
}
// Repair invalid JSON string escapes (e.g. unescaped LaTeX like \sigma, \alpha, \int) before JSON.parse.
function repairInvalidJsonEscapes(text) {
  let out = '';
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        out += '\\\\';
        i += 1;
        continue;
      }
      if (next === '"' || next === '\\' || next === '/' || next === 'b' || next === 'f' || next === 'n' || next === 'r' || next === 't') {
        out += ch + next;
        i += 2;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6);
        i += 6;
        continue;
      }
      out += '\\\\' + next;
      i += 2;
      continue;
    }
    if (ch === '\n') { out += '\\n'; i += 1; continue; }
    if (ch === '\r') { out += '\\r'; i += 1; continue; }
    if (ch === '\t') { out += '\\t'; i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out;
}

// Prefer the expected envelope, even when the model includes a JSON example first.
function parseModelJson(text, expectedKeys = [], alternateKey) {
  const { content: raw } = extractThinkingAndJson(text);
  if (!raw) return null;
  let fallback = null;
  let alternate = null;
  const read = candidate => {
    let value;
    try {
      value = JSON.parse(candidate);
    } catch {
      try {
        value = JSON.parse(repairInvalidJsonEscapes(candidate));
      } catch {
        return null;
      }
    }
    if (!value || typeof value !== 'object') return null;
    fallback ??= value;
    if (alternateKey && Object.hasOwn(value, alternateKey)) alternate ??= value;
    return expectedKeys.every(key => Object.hasOwn(value, key)) ? value : null;
  };
  const whole = read(raw);
  if (whole) return whole;
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const fenced = read(match[1]);
    if (fenced) return fenced;
  }

  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (depth > 0 && char === '"') {
      quoted = true;
    } else if (depth > 0 && char === '}') {
      depth -= 1;
      if (depth > 0) continue;
      const embedded = read(raw.slice(start, index + 1));
      if (embedded) return embedded;
    }
  }
  return alternate ?? fallback;
}

module.exports = {
  jsonObjectSchema, citationSchema, structuredCitationIds,
  parseModelJson, repairInvalidJsonEscapes, encodeSubtitleInput,
  formatCompactSubtitles, extractCitationsFromTimestamps, buildLocalTemplateKwargs,
  ensureReadableParagraphs, paragraphLengths, splitLongParagraphs,
  generateWithRetry,
  dedupeOverview,
  mergeSectionHeadings,
  ensureCodeBlocks, wantsCodeBlocks, countCodeBlocks,
  generateChunked, mergeNotes,
  onUsage, readUsage,
  generateLong, defaultPrompt, model, deepseekModel, decodeSubtitles, normalizeCue, parseSubtitles, subtitleText, markdown, generate, fitSegments, summaryInstruction };
