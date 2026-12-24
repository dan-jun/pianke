'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const THEMES = {
  cream: { label: '奶杏笔记', bg: '#fbf6ef', card: '#ffffff', accent: '#d96b43', text: '#2b241d', muted: '#7a6c5d' },
  ink: { label: '极简黑金', bg: '#16171a', card: '#212328', accent: '#f3b35c', text: '#f3f4f6', muted: '#9ca3af' },
  mint: { label: '薄荷清爽', bg: '#eef7f3', card: '#ffffff', accent: '#258a68', text: '#163028', muted: '#5a766c' },
  sunset: { label: '落日珊瑚', bg: '#fff3f0', card: '#ffffff', accent: '#e14d67', text: '#2c181d', muted: '#81626a' }
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function stripCitations(text) {
  return String(text || '')
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, '')
    .replace(/\[\d+\]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function buildXhsCards({ title, notes = '', highlights = [], segments = [], maxCards = 9 } = {}) {
  const cleanTitle = String(title || '视频干货笔记').trim().slice(0, 80) || '视频干货笔记';
  const rawNotes = String(notes || '').replace(/\r\n/g, '\n').trim();
  const limit = Math.max(3, Math.min(12, Number(maxCards) || 9));

  const sections = [];
  let currentHeading = '核心要点';
  let currentLines = [];
  for (const line of rawNotes.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,3}\s+/.test(trimmed)) {
      if (currentLines.length) {
        sections.push({ heading: currentHeading, points: currentLines });
        currentLines = [];
      }
      currentHeading = stripCitations(trimmed.replace(/^#{1,3}\s+/, '')) || '核心要点';
      continue;
    }
    const cleanLine = stripCitations(trimmed.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, ''));
    if (cleanLine) currentLines.push(cleanLine);
  }
  if (currentLines.length) sections.push({ heading: currentHeading, points: currentLines });

  const highlightLines = (Array.isArray(highlights) ? highlights : [])
    .map(item => stripCitations(typeof item === 'string' ? item : item?.text))
    .filter(Boolean);
  if (!sections.length && highlightLines.length) {
    sections.push({ heading: '高光金句', points: highlightLines });
  }
  if (!sections.length && Array.isArray(segments) && segments.length) {
    sections.push({
      heading: '内容摘录',
      points: segments.slice(0, 8).map(seg => stripCitations(seg?.text)).filter(Boolean)
    });
  }
  if (!sections.length) {
    throw new Error('没有可用的笔记或高光内容，无法生成小红书图文卡片。');
  }

  const bodyCards = [];
  for (const section of sections) {
    let chunk = [];
    let chars = 0;
    for (const point of section.points) {
      if (chunk.length && (chars + point.length > 160 || chunk.length >= 4)) {
        bodyCards.push({ kind: 'body', heading: section.heading, points: chunk });
        chunk = [];
        chars = 0;
      }
      chunk.push(point.slice(0, 140));
      chars += point.length;
    }
    if (chunk.length) bodyCards.push({ kind: 'body', heading: section.heading, points: chunk });
  }

  const cards = [];
  const firstBullets = sections.slice(0, 3).map(sec => sec.heading);
  cards.push({
    kind: 'cover',
    heading: cleanTitle,
    points: firstBullets,
    badge: '视频笔记卡片'
  });

  const maxBody = Math.max(1, limit - 2);
  for (const card of bodyCards.slice(0, maxBody)) {
    cards.push(card);
  }

  const tailPoints = highlightLines.length
    ? highlightLines.slice(0, 3)
    : sections.slice(-2).flatMap(sec => sec.points.slice(0, 2)).slice(0, 3);
  cards.push({
    kind: 'summary',
    heading: '总结与行动清单',
    points: tailPoints.length ? tailPoints : ['收藏本篇卡片，随时回顾核心知识点'],
    badge: 'TAKEAWAYS'
  });

  return cards.slice(0, limit);
}

function renderXhsCardsHtml({ title, cards, theme = 'cream' } = {}) {
  if (!Array.isArray(cards) || !cards.length) throw new Error('没有可渲染的卡片内容。');
  const palette = THEMES[theme] || THEMES.cream;
  const heading = escapeHtml(title || '小红书图文卡片');
  const total = cards.length;
  const rendered = cards.map((card, index) => {
    const pageTag = `${index + 1} / ${total}`;
    const items = (card.points || []).map(point => `<li>${escapeHtml(point)}</li>`).join('\n');
    const badge = card.badge ? `<span class="badge">${escapeHtml(card.badge)}</span>` : `<span class="badge">NOTE ${index + 1}</span>`;
    return `    <article class="xhs-card ${escapeHtml(card.kind || 'body')}">
      <header class="card-top">${badge}<span class="page-no">${pageTag}</span></header>
      <h2>${escapeHtml(card.heading || '')}</h2>
      <ul>${items}</ul>
      <footer class="card-foot"><span>片刻 · 视频干货</span><span>${pageTag}</span></footer>
    </article>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading} - 小红书图文卡片</title>
  <style>
    :root { --bg: ${palette.bg}; --card: ${palette.card}; --accent: ${palette.accent}; --text: ${palette.text}; --muted: ${palette.muted}; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px; background: var(--bg); color: var(--text); font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
    .toolbar { max-width: 1120px; margin: 0 auto 20px; display: flex; justify-content: space-between; align-items: center; }
    .toolbar h1 { font-size: 20px; margin: 0; }
    .toolbar span { font-size: 13px; color: var(--muted); }
    .grid { max-width: 1120px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 20px; }
    .xhs-card { aspect-ratio: 3 / 4; background: var(--card); border-radius: 18px; padding: 24px; display: flex; flex-direction: column; box-shadow: 0 10px 30px rgba(0,0,0,0.08); border: 1px solid rgba(128,128,128,0.14); overflow: hidden; }
    .card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
    .badge { font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
    .page-no { font-size: 12px; color: var(--muted); }
    .xhs-card h2 { margin: 0 0 14px; font-size: 20px; line-height: 1.35; color: var(--text); }
    .xhs-card.cover h2 { font-size: 24px; margin-top: 18px; }
    .xhs-card ul { margin: 0; padding-left: 18px; display: grid; gap: 10px; font-size: 14px; line-height: 1.65; flex: 1; align-content: start; }
    .xhs-card li::marker { color: var(--accent); }
    .card-foot { margin-top: 12px; padding-top: 10px; border-top: 1px dashed rgba(128,128,128,0.22); display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); }
    @media print { body { background: #fff; padding: 0; } .toolbar { display: none; } .xhs-card { break-inside: avoid; box-shadow: none; } }
  </style>
</head>
<body>
  <div class="toolbar"><h1>${heading}</h1><span>共 ${total} 张 3:4 竖版卡片 · 浏览器打印或截图即可发布</span></div>
  <main class="grid">
${rendered}
  </main>
</body>
</html>
`;
}

async function exportXhsCardsHtml({ title, notes = '', highlights = [], segments = [], theme = 'cream', filePath, maxCards = 9 } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || path.extname(filePath).toLowerCase() !== '.html') {
    throw new Error('请选择 .html 保存路径。');
  }
  const cards = buildXhsCards({ title, notes, highlights, segments, maxCards });
  const html = renderXhsCardsHtml({ title, cards, theme });
  const target = path.resolve(filePath);
  const temporary = path.join(path.dirname(target), `.pianke-xhs-${randomUUID()}.html`);
  try {
    await fs.writeFile(temporary, html, 'utf8');
    await fs.rename(temporary, target);
    return { file: target, cards: cards.length, theme: THEMES[theme] ? theme : 'cream' };
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

module.exports = {
  THEMES,
  buildXhsCards,
  renderXhsCardsHtml,
  exportXhsCardsHtml
};
