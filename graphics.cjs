'use strict';

// Two static artifacts generated from what the project already holds: a readable
// long-image page (一图胜千言) and a data-driven timeline chart (动态图表).
// Both are self-contained files, so they open anywhere without the app.

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g,
  character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

const clock = seconds => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const pair = value => String(value).padStart(2, '0');
  return (Math.floor(total / 3600) ? pair(Math.floor(total / 3600)) + ':' : '') +
    pair(Math.floor(total / 60) % 60) + ':' + pair(total % 60);
};

// Chapters carry citations instead of times, so the span is derived from them.
function blocksFor(project) {
  const segments = Array.isArray(project?.segments) ? project.segments : [];
  const chapters = Array.isArray(project?.learning?.chapters) ? project.learning.chapters : [];
  if (chapters.length) {
    const byId = new Map(segments.map(segment => [segment.id, segment]));
    return chapters.map((chapter, index) => {
      const cited = (chapter.citations || []).map(id => byId.get(id)).filter(Boolean);
      const start = cited.length ? Math.min(...cited.map(segment => segment.start)) : 0;
      const end = cited.length ? Math.max(...cited.map(segment => segment.end)) : start;
      return { index: index + 1, title: String(chapter.title || ''), summary: String(chapter.summary || ''), start, end };
    });
  }
  if (!segments.length) return [];
  const total = Math.max(...segments.map(segment => segment.end));
  const count = Math.min(8, Math.max(1, Math.ceil(segments.length / 6)));
  const span = total / count;
  return Array.from({ length: count }, (_, index) => {
    const from = index * span;
    const to = (index + 1) * span;
    const inside = segments.filter(segment => segment.start >= from && segment.start < to);
    return {
      index: index + 1,
      title: '第 ' + (index + 1) + ' 段',
      summary: inside.slice(0, 2).map(segment => segment.text).join(' ').slice(0, 90),
      start: from,
      end: to
    };
  });
}

function projectMeta(project) {
  const segments = Array.isArray(project?.segments) ? project.segments : [];
  const duration = segments.length ? Math.max(...segments.map(segment => segment.end)) : 0;
  return {
    title: String(project?.title || '片刻笔记'),
    cues: segments.length,
    duration,
    notes: String(project?.notes?.text || '').trim()
  };
}

function renderInfographic(project) {
  const meta = projectMeta(project);
  const blocks = blocksFor(project);
  if (!meta.notes && !blocks.length) throw new Error('这个项目还没有笔记或字幕，先生成后再试。');
  const paragraphs = meta.notes
    ? meta.notes.split(/\n+/).map(line => line.trim()).filter(Boolean)
      .map(line => `<p>${escapeHtml(line)}</p>`).join('\n')
    : '<p class="muted">这个项目还没有笔记，下面只有时间分段。</p>';
  const cards = blocks.map(block => `
    <section class="card">
      <div class="card-head"><span class="index">${block.index}</span><h3>${escapeHtml(block.title)}</h3><time>${clock(block.start)}</time></div>
      ${block.summary ? `<p>${escapeHtml(block.summary)}</p>` : ''}
    </section>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.title)} · 片刻</title>
<style>
  body{margin:0;background:#fafafa;color:#0f172a;font-family:"Microsoft YaHei",system-ui,sans-serif}
  .sheet{max-width:860px;margin:0 auto;background:#fff}
  header{padding:40px 44px 24px;background:radial-gradient(600px 240px at 12% -10%,#fee7f3,transparent),radial-gradient(600px 240px at 88% -10%,#e6f0ff,transparent)}
  h1{margin:0 0 8px;font-size:34px;letter-spacing:-.02em}
  .meta{color:#64748b;font-size:13px}
  .body{padding:8px 44px 40px}
  .body p{font-size:15px;line-height:1.75;margin:0 0 10px}
  .muted{color:#94a3b8}
  .card{border:1px solid #e9eaf0;border-radius:14px;padding:14px 16px;margin:12px 0}
  .card-head{display:flex;align-items:center;gap:10px}
  .index{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:#fdf2f8;color:#db2777;font-size:12px;font-weight:700}
  .card h3{margin:0;font-size:15px;flex:1}
  time{color:#94a3b8;font-size:12px;font-variant-numeric:tabular-nums}
  .card p{margin:8px 0 0;font-size:13.5px;color:#475569;line-height:1.7}
  footer{padding:16px 44px;border-top:1px solid #e9eaf0;color:#94a3b8;font-size:12px}
</style></head>
<body><div class="sheet">
  <header><h1>${escapeHtml(meta.title)}</h1>
    <div class="meta">${meta.cues} 条字幕 · 时长 ${clock(meta.duration)} · 由片刻生成</div></header>
  <div class="body">${paragraphs}${cards}</div>
  <footer>片刻 · 本地生成，不含外部资源</footer>
</div></body></html>
`;
}

function renderChart(project) {
  const blocks = blocksFor(project);
  if (!blocks.length) throw new Error('这个项目还没有字幕，生成章节或字幕后再试。');
  const meta = projectMeta(project);
  const total = Math.max(meta.duration, ...blocks.map(block => block.end), 1);
  const width = 960;
  const left = 150;
  const right = 40;
  const rowHeight = 34;
  const top = 34;
  const height = top + blocks.length * rowHeight + 40;
  const plot = width - left - right;
  const bars = blocks.map((block, index) => {
    const x = left + (block.start / total) * plot;
    const w = Math.max(4, ((Math.max(block.end, block.start + 1) - block.start) / total) * plot);
    const y = top + index * rowHeight;
    const label = escapeHtml(block.title.slice(0, 14));
    return `  <g><title>${escapeHtml(block.title)} ${clock(block.start)} – ${clock(block.end)}</title>
    <text x="${left - 10}" y="${y + 13}" text-anchor="end" font-size="12" fill="#475569">${label}</text>
    <rect x="${x.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="18" rx="9" fill="#f9a8d4"/>
    <text x="${(x + 8).toFixed(1)}" y="${y + 13}" font-size="11" fill="#831843">${clock(block.start)}</text></g>`;
  }).join('\n');
  const ticks = Array.from({ length: 5 }, (_, index) => {
    const position = left + (plot * index) / 4;
    return `<line x1="${position.toFixed(1)}" y1="${top - 8}" x2="${position.toFixed(1)}" y2="${height - 30}" stroke="#e9eaf0" stroke-dasharray="3 3"/>
    <text x="${position.toFixed(1)}" y="${height - 14}" text-anchor="middle" font-size="11" fill="#94a3b8">${clock((total * index) / 4)}</text>`;
  }).join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(meta.title)} 章节时间轴">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <text x="${left}" y="20" font-size="14" font-weight="700" fill="#0f172a">${escapeHtml(meta.title)} · 章节时间轴</text>
${ticks}
${bars}
</svg>`;
}

module.exports = { blocksFor, renderInfographic, renderChart, clock };
