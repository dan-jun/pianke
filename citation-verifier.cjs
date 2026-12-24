'use strict';

const intervalIndex = require('./structures/interval-index.cjs');
const { createGraph } = require('./structures/graph.cjs');

const TIMESTAMP_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)(?:\s*[-–~]\s*(\d{1,2}:\d{2}(?::\d{2})?))?\]/g;
const FRAME_REF_RE = /frames\/([A-Za-z0-9_-]+)\.(?:jpg|jpeg|png)/gi;

const STOP_BIGRAMS = new Set([
  '视频', '字幕', '画面', '总结', '要点', '内容', '通过', '进行', '可以', '这个', '那个',
  '主要', '说明', '介绍', '问题', '部分', '以及', '因为', '所以', '如果', '但是', '时候',
  '这里', '那里', '我们', '他们', '一个', '一种', '什么', '怎么', '没有', '不是', '就是'
]);

function parseStampSeconds(stamp) {
  const parts = String(stamp || '').trim().split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return -1;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return -1;
}

function formatStamp(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return [h, m, sec].map(v => String(v).padStart(2, '0')).join(':');
  return [m, sec].map(v => String(v).padStart(2, '0')).join(':');
}

function meaningfulTokens(text) {
  const cleaned = String(text || '')
    .replace(TIMESTAMP_RE, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[`*_>#]/g, ' ')
    .toLowerCase();
  const out = [];
  for (const m of cleaned.matchAll(/[a-z0-9_]+/g)) {
    if (m[0].length >= 2) out.push(m[0]);
  }
  for (const run of cleaned.match(/[\u3400-\u9fff]+/g) || []) {
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i + 1 < run.length; i += 1) {
        const bg = run.slice(i, i + 2);
        if (!STOP_BIGRAMS.has(bg)) out.push(bg);
      }
    }
  }
  return [...new Set(out)];
}

const CN_DIGIT_MAP = {
  '零': 0, '〇': 0, '一': 1, '壹': 1, '二': 2, '两': 2, '贰': 2,
  '三': 3, '叁': 3, '四': 4, '肆': 4, '五': 5, '伍': 5,
  '六': 6, '陆': 6, '七': 7, '柒': 7, '八': 8, '捌': 8, '九': 9, '玖': 9
};

const CN_UNIT_MAP = {
  '十': 10, '拾': 10, '百': 100, '佰': 100, '千': 1000, '仟': 1000
};

function parseChineseSection(section) {
  const s = String(section || '').trim();
  if (!s) return 0;
  let total = 0;
  let currentDigit = null;
  let sawUnit = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (Object.hasOwn(CN_DIGIT_MAP, ch)) {
      const d = CN_DIGIT_MAP[ch];
      if (d === 0) {
        currentDigit = null;
        continue;
      }
      if (currentDigit !== null) return null;
      currentDigit = d;
      continue;
    }
    if (Object.hasOwn(CN_UNIT_MAP, ch)) {
      const unit = CN_UNIT_MAP[ch];
      if (unit >= 100 && currentDigit === null) return null;
      const factor = currentDigit === null ? 1 : currentDigit;
      total += factor * unit;
      currentDigit = null;
      sawUnit = true;
      continue;
    }
    return null;
  }
  if (currentDigit !== null) total += currentDigit;
  if (!sawUnit && s.length > 1 && !/^[零〇]+$/.test(s)) return null;
  return total;
}

function parseChineseInteger(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^[零〇]+$/.test(s)) return 0;
  const yiParts = s.split('亿');
  if (yiParts.length > 2) return null;

  const parseBelowYi = part => {
    if (!part) return 0;
    const wanParts = part.split('万');
    if (wanParts.length > 2) return null;
    if (wanParts.length === 2) {
      const hi = wanParts[0] ? parseChineseSection(wanParts[0]) : null;
      const lo = wanParts[1] ? parseChineseSection(wanParts[1]) : 0;
      if (hi === null || lo === null || hi === 0 && wanParts[0] !== '零') return null;
      return hi * 10000 + lo;
    }
    return parseChineseSection(wanParts[0]);
  };

  if (yiParts.length === 2) {
    const hi = yiParts[0] ? parseBelowYi(yiParts[0]) : null;
    const lo = yiParts[1] ? parseBelowYi(yiParts[1]) : 0;
    if (hi === null || lo === null) return null;
    return hi * 100000000 + lo;
  }
  return parseBelowYi(yiParts[0]);
}

function parseChineseNumericValue(raw) {
  let s = String(raw || '').trim().replace(/,/g, '').replace(/\s+/g, '');
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  let scale = 1;
  if (s.endsWith('亿')) {
    scale = 100000000;
    s = s.slice(0, -1).trim();
  } else if (s.endsWith('万')) {
    scale = 10000;
    s = s.slice(0, -1).trim();
  }
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s) * scale;
    return Number.isFinite(n) ? n : null;
  }
  const dotIdx = s.indexOf('点');
  if (dotIdx >= 0) {
    if (s.indexOf('点', dotIdx + 1) >= 0) return null;
    const intRaw = s.slice(0, dotIdx);
    const fracRaw = s.slice(dotIdx + 1);
    if (!intRaw || !fracRaw) return null;
    const intVal = /^\d+$/.test(intRaw) ? Number(intRaw) : parseChineseInteger(intRaw);
    if (!Number.isFinite(intVal) || intVal === null) return null;
    let fracStr = '';
    for (const ch of fracRaw) {
      if (/^\d$/.test(ch)) fracStr += ch;
      else if (Object.hasOwn(CN_DIGIT_MAP, ch)) fracStr += String(CN_DIGIT_MAP[ch]);
      else return null;
    }
    const val = Number(`${intVal}.${fracStr}`) * scale;
    return Number.isFinite(val) ? val : null;
  }
  const intVal = parseChineseInteger(s);
  if (!Number.isFinite(intVal) || intVal === null) return null;
  return intVal * scale;
}

function normalizeNumericToken(raw) {
  const s = String(raw || '').trim().replace(/,/g, '').replace(/\s+/g, '');
  if (!s) return '';
  if (s.startsWith('百分之')) {
    const rest = s.slice(3);
    if (rest === '百') return '100%';
    const val = parseChineseNumericValue(rest);
    return val !== null ? `${val}%` : s;
  }
  if (s.endsWith('%')) {
    const val = parseChineseNumericValue(s.slice(0, -1));
    return val !== null ? `${val}%` : s;
  }
  if (s.endsWith('万') || s.endsWith('亿')) {
    const val = parseChineseNumericValue(s);
    return val !== null ? String(val) : s;
  }
  const n = Number(s);
  if (Number.isFinite(n)) return String(n);
  const cnVal = parseChineseNumericValue(s);
  return cnVal !== null ? String(cnVal) : s;
}

const CN_NUM_CHAR_CLASS = '零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟点';
const NON_QUANT_CN_WORDS_RE = new RegExp(
  `(?<![${CN_NUM_CHAR_CLASS}\\d])(?:` +
  '唯一|统一|一致|一般|一定|一直|一起|一样|一切|一旦|一带|一贯|一再|一律|一概|一味|一举|一步步|进一步|一方面|另一方面|一会儿|一下子|' +
  '万一(?!万)|' +
  `千万(?![${CN_NUM_CHAR_CLASS}\\d]|个|条|次|人|元|块|倍)|` +
  '百般|十分(?!钟|秒|制)|' +
  '二进制|二叉树|二分法|二分查找|一维|二维|三维|四维|五维|一阶|二阶|三阶|一元|二元|三元|' +
  '两者|双方|两边|两侧|两难|两全|两两|百科|百姓|百倍|千倍|万倍|千辛万苦|千方百计|成千上万|成百上千|万无一失|' +
  '零基础|零件|零散|零碎|零星|零头|归零|三番两次|一举两得|一石二鸟|三言两语|千姿百态|五颜六色|七零八落|十全十美|四面八方' +
  `)(?![${CN_NUM_CHAR_CLASS}\\d])`,
  'g'
);

function extractQuantitativeNumbers(text) {
  let stripped = String(text || '')
    .replace(TIMESTAMP_RE, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/^\s*\d+[.、)]\s*/gm, ' ')
    .replace(/第\s*\d+\s*[步趟轮节段章条句分钟秒次集期讲回节页项个种类别层]/g, ' ')
    .replace(new RegExp(`第\\s*[${CN_NUM_CHAR_CLASS}]+\\s*[步趟轮节段章条句分钟秒次集期讲回节页项个种类别层]`, 'g'), ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(NON_QUANT_CN_WORDS_RE, ' ');
  const nums = [];

  // 1) 中文百分比：百分之九十五 / 百分之百 / 百分之零点八 / 百分之95
  stripped = stripped.replace(
    new RegExp(`百分之\\s*(?:\\d+(?:,\\d{3})*(?:\\.\\d+)?|[${CN_NUM_CHAR_CLASS}]+)`, 'g'),
    match => {
      const norm = normalizeNumericToken(match);
      if (norm && norm.endsWith('%')) nums.push(norm);
      return ' ';
    }
  );

  // 2) 阿拉伯数字（含千分位、小数、万/亿/%）
  stripped = stripped.replace(
    /(?<![a-zA-Z0-9_.])\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:万|亿|%))?(?![a-zA-Z0-9_.])/g,
    match => {
      const norm = normalizeNumericToken(match);
      if (norm) nums.push(norm);
      return ' ';
    }
  );

  // 3) 纯中文数字（忽略孤立单字“一”，防止“一个/一种/一些”误判）
  for (const m of stripped.matchAll(new RegExp(`[${CN_NUM_CHAR_CLASS}]+`, 'g'))) {
    const token = m[0];
    if (token === '一') continue;
    const norm = normalizeNumericToken(token);
    if (norm && /^-?\d+(?:\.\d+)?$/.test(norm)) nums.push(norm);
  }

  return [...new Set(nums)];
}

function isPureCitationFragment(text) {
  const rest = String(text || '')
    .replace(TIMESTAMP_RE, ' ')
    .replace(FRAME_REF_RE, ' ')
    .replace(/[\s，。、；：！？,.;:!?"'（）()\[\]]/g, '');
  return rest.length === 0;
}

function splitClaimsFromText(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const claims = [];
  let inCode = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(trimmed)) continue;
    if (/^>\s*这段视频没有抽到可用画面/.test(trimmed)) continue;
    if (/^【速览】$/.test(trimmed)) continue;
    if (/^视频主题[:：]/.test(trimmed)) continue;

    // 拆句：按中文句号/分号换行保留完整主张；若句尾紧跟独立时间戳碎片，则并入前一句
    const parts = trimmed.split(/(?<=[。！？；])\s*/).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      const cleanBody = part.replace(/^[-*•]\s+/, '').replace(/^\d+[.、)]\s+/, '').trim();
      if (cleanBody.length < 4) continue;
      if (claims.length && isPureCitationFragment(cleanBody)) {
        const prev = claims[claims.length - 1];
        prev.text = `${prev.text} ${cleanBody}`.trim();
        prev.raw = `${prev.raw} ${part}`.trim();
        continue;
      }
      claims.push({ text: cleanBody, raw: part, citations: null });
    }
  }
  return claims;
}

function extractClaims(input) {
  if (typeof input === 'string') return splitClaimsFromText(input);
  if (Array.isArray(input)) {
    return input.map(item => {
      if (typeof item === 'string') return { text: item.trim(), raw: item, citations: null };
      return {
        text: String(item?.text || item?.summary || item?.title || '').trim(),
        raw: String(item?.text || item?.summary || item?.title || ''),
        citations: Array.isArray(item?.citations) ? item.citations : null,
        time: Number.isFinite(item?.time) ? item.time : null
      };
    }).filter(c => c.text);
  }
  if (!input || typeof input !== 'object') return [];

  const claims = [];
  if (typeof input.answer === 'string' || typeof input.text === 'string') {
    const baseText = input.answer ?? input.text;
    const baseCitations = Array.isArray(input.citations) ? input.citations : null;
    for (const c of splitClaimsFromText(baseText)) {
      claims.push({ ...c, citations: baseCitations });
    }
  }
  if (Array.isArray(input.sections)) {
    for (const sec of input.sections) {
      for (const c of splitClaimsFromText(sec?.text || '')) {
        claims.push({ ...c, citations: Array.isArray(sec?.citations) ? sec.citations : null });
      }
    }
  }
  if (Array.isArray(input.chapters)) {
    for (const ch of input.chapters) {
      const txt = [ch?.title, ch?.summary].filter(Boolean).join('：');
      if (txt) claims.push({ text: txt, raw: txt, citations: Array.isArray(ch?.citations) ? ch.citations : null });
    }
  }
  if (Array.isArray(input.flashcards)) {
    for (const card of input.flashcards) {
      const txt = [card?.question, card?.answer].filter(Boolean).join(' ');
      if (txt) claims.push({ text: txt, raw: txt, citations: Array.isArray(card?.citations) ? card.citations : null });
    }
  }
  if (input.mindMap) {
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      if (node.title) {
        claims.push({ text: String(node.title), raw: String(node.title), citations: Array.isArray(node.citations) ? node.citations : null });
      }
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(input.mindMap);
  }
  return claims;
}

/**
 * 构建确定性证据区间索引与验证图，校验每条主张与引用的时空对齐和语义支撑。
 */
function verifyGroundedCitations(input, evidence = {}, options = {}) {
  const segments = Array.isArray(evidence.segments) ? evidence.segments : [];
  const frames = Array.isArray(evidence.frames) ? evidence.frames : [];
  const toleranceSec = Number.isFinite(options.toleranceSec) ? Math.max(0, options.toleranceSec) : 5;
  const frameWindowSec = Number.isFinite(options.frameWindowSec) ? Math.max(0.5, options.frameWindowSec) : 3;
  const minLexicalRecall = Number.isFinite(options.minLexicalRecall) ? options.minLexicalRecall : 0.15;
  const requireCitation = options.requireCitation !== false;
  const checkNumeric = options.checkNumeric !== false;

  const segById = new Map();
  const frameById = new Map();
  const intervals = [];
  let maxDuration = Number.isFinite(evidence.duration) ? evidence.duration : 0;

  for (const seg of segments) {
    if (!seg || !seg.id) continue;
    const start = Number(seg.start);
    const end = Number(seg.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const validEnd = end > start ? end : start + 0.5;
    segById.set(seg.id, { ...seg, start, end: validEnd, kind: 'subtitle' });
    intervals.push({ start, end: validEnd, id: seg.id, kind: 'subtitle', text: String(seg.text || ''), source: seg });
    if (validEnd > maxDuration) maxDuration = validEnd;
  }

  for (const frame of frames) {
    if (!frame || !frame.id) continue;
    const t = Number(frame.time);
    if (!Number.isFinite(t) || t < 0) continue;
    const frameText = [frame.ocrText, frame.visualText, frame.caption].filter(Boolean).join(' ');
    const item = { ...frame, time: t, start: Math.max(0, t - frameWindowSec), end: t + frameWindowSec, text: frameText, kind: 'frame' };
    frameById.set(frame.id, item);
    intervals.push({ start: item.start, end: item.end, id: frame.id, kind: 'frame', text: frameText, source: item });
    if (t > maxDuration) maxDuration = t;
  }

  const tree = intervalIndex.build(intervals);
  const graph = createGraph({ directed: true });
  const claims = extractClaims(input);

  const claimReports = [];
  const violationCounts = {
    INVALID_CITATION_ID: 0,
    FABRICATED_TIMESTAMP: 0,
    INTERVAL_MISMATCH: 0,
    UNSUPPORTED_CLAIM: 0,
    MISSING_CITATION: 0,
    UNGROUNDED_NUMERIC: 0
  };

  for (let idx = 0; idx < claims.length; idx += 1) {
    const claim = claims[idx];
    const claimNode = 'claim:' + idx;
    graph.addNode(claimNode);

    const violations = [];
    const inlineStamps = [];
    let match;
    TIMESTAMP_RE.lastIndex = 0;
    while ((match = TIMESTAMP_RE.exec(claim.text)) !== null) {
      const t1 = parseStampSeconds(match[1]);
      const t2 = match[2] ? parseStampSeconds(match[2]) : t1;
      if (t1 >= 0) inlineStamps.push({ raw: match[0], start: t1, end: Math.max(t1, t2) });
    }
    if (Number.isFinite(claim.time) && claim.time >= 0) {
      inlineStamps.push({ raw: `[${formatStamp(claim.time)}]`, start: claim.time, end: claim.time });
    }

    const frameRefs = [];
    FRAME_REF_RE.lastIndex = 0;
    while ((match = FRAME_REF_RE.exec(claim.raw || claim.text)) !== null) {
      frameRefs.push(match[1]);
    }

    const explicitIds = Array.isArray(claim.citations) ? claim.citations : [];
    const alignedEvidence = new Map();
    const validExplicitItems = [];
    const explicitTextlessFrames = [];
    const explicitTextSources = [];

    // 1. 检查显式 ID 引用存在性
    for (const cid of explicitIds) {
      const seg = segById.get(cid);
      const frm = frameById.get(cid);
      if (!seg && !frm) {
        violations.push({ code: 'INVALID_CITATION_ID', detail: `引用编号 ${cid} 不存在` });
      } else {
        const ev = seg || frm;
        alignedEvidence.set(cid, ev);
        validExplicitItems.push(ev);
        if (seg) {
          explicitTextSources.push(seg);
        } else if (frm) {
          if (String(frm.text || '').trim()) explicitTextSources.push(frm);
          else explicitTextlessFrames.push(frm);
        }
        const citeNode = 'cite:id:' + cid;
        const evNode = 'ev:' + cid;
        graph.addEdge(claimNode, citeNode);
        graph.addEdge(citeNode, evNode);
      }
    }

    for (const fid of frameRefs) {
      const frm = frameById.get(fid);
      if (!frm) {
        violations.push({ code: 'INVALID_CITATION_ID', detail: `画面引用 ${fid} 不存在` });
      } else {
        alignedEvidence.set(fid, frm);
        if (String(frm.text || '').trim()) explicitTextSources.push(frm);
        else explicitTextlessFrames.push(frm);
        const citeNode = 'cite:frame:' + fid;
        graph.addEdge(claimNode, citeNode);
        graph.addEdge(citeNode, 'ev:' + fid);
      }
    }

    // 2. 检查内联时间戳合法性与 Interval Tree 对齐
    for (const stamp of inlineStamps) {
      const outOfBounds = stamp.start < 0 || (maxDuration > 0 && stamp.start > maxDuration + toleranceSec);
      const nearby = outOfBounds ? [] : tree.range(Math.max(0, stamp.start - toleranceSec), stamp.end + toleranceSec + 0.01);
      if (outOfBounds || !nearby.length) {
        violations.push({ code: 'FABRICATED_TIMESTAMP', detail: `时间戳 ${stamp.raw} 在视频有效证据区间外或无对应字幕/画面` });
        continue;
      }

      // 若同时有显式 citations（字幕或帧），检查时间戳是否在显式引用的区间附近
      if (validExplicitItems.length) {
        const matchesExplicit = validExplicitItems.some(ev =>
          stamp.end >= ev.start - toleranceSec && stamp.start <= ev.end + toleranceSec
        );
        if (!matchesExplicit) {
          violations.push({ code: 'INTERVAL_MISMATCH', detail: `时间戳 ${stamp.raw} 与引用证据区间不一致` });
        }
      }

      const citeNode = 'cite:time:' + stamp.raw;
      graph.addEdge(claimNode, citeNode);
      for (const hit of nearby) {
        if (!alignedEvidence.has(hit.id)) alignedEvidence.set(hit.id, hit.source);
        graph.addEdge(citeNode, 'ev:' + hit.id);
      }
    }

    // 3. 检查是否缺失任何引用或时间戳
    const hasReference = explicitIds.length > 0 || inlineStamps.length > 0 || frameRefs.length > 0;
    if (!hasReference && requireCitation) {
      violations.push({ code: 'MISSING_CITATION', detail: '缺少时间戳或字幕/画面引用' });
    }

    // 4. 词汇与数字一致性校验
    const claimTokens = meaningfulTokens(claim.text);
    let lexicalRecall = 0;
    let ungroundedNums = [];

    if (alignedEvidence.size > 0) {
      const evTexts = [...alignedEvidence.values()].map(ev => ev.text || '');
      const combinedEvText = evTexts.join(' ').trim();
      const evTokens = new Set(meaningfulTokens(combinedEvText));
      const allAlignedFramesWithoutText = !combinedEvText && [...alignedEvidence.values()].every(ev => ev.kind === 'frame');
      const pureVisualFrameOnly = allAlignedFramesWithoutText ||
        (explicitTextlessFrames.length > 0 && explicitTextSources.length === 0);

      if (claimTokens.length === 0) {
        violations.push({ code: 'UNSUPPORTED_CLAIM', detail: '主张缺少可验证的语义词元' });
      } else if (pureVisualFrameOnly) {
        // 纯视觉帧（无 OCR / visualText / caption）：若主张已合法引用有效画面，不做盲目词汇重叠拒杀
        lexicalRecall = 1;
      } else {
        let overlap = 0;
        for (const tok of claimTokens) {
          if (evTokens.has(tok)) overlap += 1;
        }
        lexicalRecall = overlap / claimTokens.length;
        if (overlap === 0 || (claimTokens.length >= 4 && lexicalRecall < minLexicalRecall)) {
          violations.push({ code: 'UNSUPPORTED_CLAIM', detail: `主张与引用证据词汇重叠不足 (${(lexicalRecall * 100).toFixed(0)}%)` });
        }
      }

      if (checkNumeric && !pureVisualFrameOnly) {
        const claimNums = extractQuantitativeNumbers(claim.text);
        if (claimNums.length) {
          const evNumSet = new Set(extractQuantitativeNumbers(combinedEvText));
          ungroundedNums = claimNums.filter(n => !evNumSet.has(n));
          if (ungroundedNums.length) {
            violations.push({ code: 'UNGROUNDED_NUMERIC', detail: `数值 ${ungroundedNums.join(', ')} 未在对齐证据中出现` });
          }
        }
      }
    } else if (hasReference) {
      violations.push({ code: 'UNSUPPORTED_CLAIM', detail: '所有引用均无效，无可用支撑证据' });
    }

    for (const v of violations) {
      if (Object.hasOwn(violationCounts, v.code)) violationCounts[v.code] += 1;
    }

    const grounded = violations.length === 0 && alignedEvidence.size > 0;
    claimReports.push({
      index: idx,
      text: claim.text,
      raw: claim.raw,
      grounded,
      violations,
      lexicalRecall: Number(lexicalRecall.toFixed(4)),
      alignedEvidenceIds: [...alignedEvidence.keys()],
      alignedEvidenceTimes: [...alignedEvidence.values()].map(ev => Number.isFinite(ev?.time) ? ev.time : ev?.start).filter(Number.isFinite),
      explicitCitations: Array.isArray(claim.citations) ? [...claim.citations] : null,
      inlineStamps: inlineStamps.map(s => s.raw),
      ungroundedNumbers: ungroundedNums
    });
  }

  const totalClaims = claimReports.length;
  const groundedClaims = claimReports.filter(c => c.grounded).length;
  const ungroundedClaims = totalClaims - groundedClaims;
  const hallucinationRate = totalClaims > 0 ? ungroundedClaims / totalClaims : 0;
  const groundedRate = totalClaims > 0 ? groundedClaims / totalClaims : 1;

  return {
    totalClaims,
    groundedClaims,
    ungroundedClaims,
    groundedRate: Number(groundedRate.toFixed(4)),
    hallucinationRate: Number(hallucinationRate.toFixed(4)),
    violationCounts,
    claimReports,
    graphStats: {
      nodes: graph.nodes().length,
      edges: graph.edgeCount()
    },
    graph
  };
}

/**
 * 确定性引用修复与过滤：
 * - 修复错位/伪造时间戳或剔除无证据支撑的幻觉句子
 * - 在严格验证模式下只保留经过图-区间校验的主张
 */
function enforceGroundedCitations(input, evidence = {}, options = {}) {
  const mode = options.mode || 'filter'; // 'filter' | 'repair-stamps'
  const isArrayInput = Array.isArray(input);
  const beforeReport = verifyGroundedCitations(input, evidence, options);
  const keptClaims = [];
  const keptStructured = [];
  const droppedClaims = [];

  for (const item of beforeReport.claimReports) {
    if (item.grounded) {
      keptClaims.push(item.raw);
      if (isArrayInput) {
        const orig = input[item.index];
        keptStructured.push(typeof orig === 'string' ? orig : { ...orig });
      }
      continue;
    }
    if (mode === 'repair-stamps') {
      const onlyStampIssues = item.violations.every(v => v.code === 'FABRICATED_TIMESTAMP' || v.code === 'INTERVAL_MISMATCH');
      if (onlyStampIssues && item.alignedEvidenceIds.length) {
        const stampSec = item.alignedEvidenceTimes?.[0];
        const stripped = item.raw.replace(TIMESTAMP_RE, '').replace(/\s{2,}/g, ' ').trim();
        const repaired = Number.isFinite(stampSec)
          ? `${stripped} [${formatStamp(stampSec)}]`.trim()
          : stripped;
        if (repaired) {
          keptClaims.push(repaired);
          if (isArrayInput) {
            const orig = input[item.index];
            keptStructured.push(typeof orig === 'string' ? repaired : { ...orig, text: repaired });
          }
          continue;
        }
      }
    }
    droppedClaims.push(item);
  }

  const filteredText = keptClaims.length
    ? keptClaims.join('\n')
    : '根据当前已验证的字幕与画面证据，暂无法确认支持该问题的明确结论。';

  const afterInput = isArrayInput ? keptStructured : filteredText;
  const afterReport = keptClaims.length
    ? verifyGroundedCitations(afterInput, evidence, options)
    : { ...beforeReport, totalClaims: 0, groundedClaims: 0, ungroundedClaims: 0, groundedRate: 1, hallucinationRate: 0 };

  return {
    text: filteredText,
    keptClaims,
    ...(isArrayInput ? { keptItems: keptStructured } : {}),
    droppedClaims,
    beforeReport,
    afterReport
  };
}

module.exports = {
  parseStampSeconds,
  formatStamp,
  meaningfulTokens,
  normalizeNumericToken,
  extractQuantitativeNumbers,
  extractClaims,
  verifyGroundedCitations,
  enforceGroundedCitations
};
