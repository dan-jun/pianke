'use strict';

// 导出的「内容拼装」：按勾选的块拼成一份 Markdown / 纯文本。
// 对标 BibiGPT 的「导出内容」对话框（勾选总结/章节/高光/问答/字幕…再复制或下载）。

const { resolveTranslationItems } = require('./tracks.cjs');

const BLOCKS = {
  summary: { label: '总结', hint: '生成过的笔记正文与引用' },
  customSummaries: { label: '自定义总结（多版本）', hint: '按不同提示词生成的自定义总结版本' },
  chapters: { label: '章节', hint: '按时间排列的章节与摘要' },
  answers: { label: '问答', hint: '提过的问题与回答' },
  highlights: { label: '高光笔记', hint: '标记过的句子' },
  annotations: { label: '时间笔记', hint: '随手记下的时间点' },
  flashcards: { label: '学习卡', hint: '问答卡片与难度' },
  mindMap: { label: '思维导图', hint: '提纲式导图' },
  visual: { label: '画面摘要', hint: '按画面整理的要点' },
  article: { label: '文章', hint: '成稿的文章正文' },
  deepNote: { label: '深度笔记', hint: '分节的深入笔记' },
  podcast: { label: '双人讲解稿', hint: '两位讲解者的对话稿' },
  frames: { label: '截图', hint: '时间笔记里抓下来的画面' },
  reasoning: { label: '思考过程', hint: '模型生成时的推理过程（较长）' },
  transcript: { label: '字幕列表', hint: '逐句字幕，可带时间戳' }
};

const DEFAULT_BLOCKS = {
  summary: true, customSummaries: false, chapters: true, answers: true, highlights: true, annotations: true,
  flashcards: true, mindMap: false, visual: false, article: false, deepNote: false,
  podcast: false, frames: false, reasoning: false, transcript: false
};

function two(value) {
  return String(value).padStart(2, '0');
}

function clock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return two(Math.floor(total / 3600)) + ':' + two(Math.floor(total / 60) % 60) + ':' + two(total % 60);
}

function shortClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return two(Math.floor(total / 60)) + ':' + two(total % 60);
}

/** 引用行：把字幕编号换回「- [mm:ss] 原文」。 */
function citationLines(project, ids) {
  if (!Array.isArray(ids) || !ids.length) return [];
  const byId = new Map((project.segments || []).map(segment => [segment.id, segment]));
  return ids.map(id => byId.get(id)).filter(Boolean)
    .map(segment => '- [' + shortClock(segment.start) + '] ' + String(segment.text || '').replace(/\n/g, ' '));
}

function heading(level, text) {
  return '#'.repeat(level) + ' ' + text;
}

/**
 * 拼装导出文档。
 * options: { blocks: {…}, stripTimestamps: boolean, transcriptTimestamps: boolean }
 * 返回 { markdown, plain, sections: [标题…] }；没有任何内容时 markdown 为空串。
 */
function composeDocument(project, options = {}) {
  if (!project || typeof project !== 'object') throw new Error('没有可导出的项目。');
  const blocks = { ...DEFAULT_BLOCKS, ...(options.blocks || {}) };
  const strip = Boolean(options.stripTimestamps);
  const withTime = options.transcriptTimestamps !== false;
  const parts = [];
  const sections = [];
  const push = (title, text) => {
    const body = String(text || '').trim();
    if (!body) return;
    sections.push(title);
    parts.push(heading(2, title) + '\n\n' + body);
  };

  const title = String(project.title || '片刻笔记').trim() || '片刻笔记';
  const summary = project.notes?.text ? String(project.notes.text).trim() : '';
  const clean = text => strip ? text.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, '').replace(/[ \t]+\n/g, '\n') : text;
  const rewriteFrameLinks = text => typeof options.frameLink === 'function'
    ? String(text || '').replace(/frames\/([A-Za-z0-9_-]+)\.jpg/gi, (_, id) => options.frameLink(id))
    : text;

  if (blocks.summary && summary) {
    const sources = citationLines(project, project.notes?.citations || []);
    push('总结', clean(rewriteFrameLinks(summary)) + (sources.length ? '\n\n### 引用\n\n' + sources.join('\n') : ''));
  }

  if (blocks.customSummaries && Array.isArray(project.customSummaries) && project.customSummaries.length) {
    const wanted = Array.isArray(options.customSummaryIds) && options.customSummaryIds.length
      ? new Set(options.customSummaryIds)
      : null;
    const chosen = project.customSummaries.filter(item => item && item.text && (!wanted || wanted.has(item.id)));
    if (chosen.length) {
      push('自定义总结', chosen.map(item => {
        const sources = citationLines(project, item.citations || []);
        return '### ' + String(item.title || '自定义总结').trim() + '\n\n' + clean(rewriteFrameLinks(String(item.text).trim())) +
          (sources.length ? '\n\n' + sources.join('\n') : '');
      }).join('\n\n'));
    }
  }

  const learning = project.learning || {};
  if (blocks.chapters && Array.isArray(learning.chapters) && learning.chapters.length) {
    push('章节', learning.chapters.map(chapter =>
      '### ' + String(chapter.title || '').trim() + '\n\n' + String(chapter.summary || '').trim()).join('\n\n'));
  }
  if (blocks.visual && learning.visual?.text) {
    const sources = citationLines(project, learning.visual.citations || []);
    push('画面摘要', String(learning.visual.text).trim() + (sources.length ? '\n\n' + sources.join('\n') : ''));
  }
  if (blocks.article && learning.article?.text) {
    const sources = citationLines(project, learning.article.citations || []);
    push('文章：' + String(learning.article.title || '').trim(), String(learning.article.text).trim() + (sources.length ? '\n\n' + sources.join('\n') : ''));
  }
  if (blocks.deepNote && Array.isArray(learning.deepNote?.sections) && learning.deepNote.sections.length) {
    push('深度笔记', learning.deepNote.sections.map(section =>
      '### ' + String(section.title || '').trim() + '\n\n' + String(section.text || '').trim() +
      citationLines(project, section.citations || []).map(line => '\n' + line).join('')).join('\n\n'));
  }
  if (blocks.mindMap && learning.mindMap) {
    const walk = (node, depth) => {
      if (!node) return [];
      const lines = ['  '.repeat(depth) + '- ' + String(node.title || '').trim()];
      for (const child of node.children || []) lines.push(...walk(child, depth + 1));
      return lines;
    };
    const tree = walk(learning.mindMap, 0);
    if (tree.length) push('思维导图', tree.join('\n'));
  }
  if (blocks.answers && Array.isArray(project.answers) && project.answers.length) {
    push('问答', project.answers.map(answer => {
      const sources = citationLines(project, answer.citations || []);
      return '### ' + String(answer.question || '').trim() + '\n\n' + String(answer.text || '').trim() +
        (sources.length ? '\n\n' + sources.join('\n') : '');
    }).join('\n\n'));
  }
  if (blocks.highlights) {
    const marked = (project.segments || []).filter(segment => segment && segment.marked);
    if (marked.length) {
      push('高光笔记', marked.map(segment =>
        '- [' + shortClock(segment.start) + '] ' + String(segment.text || '').replace(/\n/g, ' ')).join('\n'));
    }
  }
  if (blocks.annotations && Array.isArray(project.annotations) && project.annotations.length) {
    push('时间笔记', project.annotations.map(note =>
      '- [' + shortClock(note.time) + '] ' + String(note.text || '').trim()).join('\n'));
  }
  if (blocks.flashcards && Array.isArray(learning.flashcards) && learning.flashcards.length) {
    push('学习卡', learning.flashcards.map((card, index) =>
      (index + 1) + '. **' + String(card.question || '').trim() + '** — ' + String(card.answer || '').trim() +
      (card.difficulty ? '（' + card.difficulty + '）' : '')).join('\n'));
  }
  if (blocks.podcast && Array.isArray(project.podcast?.turns) && project.podcast.turns.length) {
    push('双人讲解稿', project.podcast.turns.map(turn =>
      '**' + (turn.speaker === 'A' ? '讲解者 A' : '讲解者 B') + '**：' + String(turn.text || '').trim()).join('\n\n'));
  }
  if (blocks.frames) {
    const withFrame = (project.annotations || []).filter(note => note && note.frameId);
    const noteFrames = (project.notes?.frames || []).filter(frame => frame && frame.id);
    const seenIds = new Set();
    const items = [];
    for (const note of withFrame) {
      seenIds.add(note.frameId);
      const caption = String(note.text || '').trim() || '截图';
      items.push({ id: note.frameId, label: shortClock(note.time) + ' ' + caption });
    }
    for (const frame of noteFrames) {
      if (seenIds.has(frame.id)) continue;
      seenIds.add(frame.id);
      const caption = String(frame.caption || '').trim() || ('关键画面 ' + shortClock(frame.time));
      items.push({ id: frame.id, label: caption });
    }
    if (items.length) {
      const link = typeof options.frameLink === 'function' ? options.frameLink : id => 'frames/' + id + '.jpg';
      push('截图', items.map(item => '![' + item.label + '](' + link(item.id) + ')').join('\n\n'));
    }
  }
  if (blocks.reasoning && typeof project.notes?.reasoning === 'string' && project.notes.reasoning.trim()) {
    push('思考过程', '```text' + String.fromCharCode(10) + project.notes.reasoning.trim() + String.fromCharCode(10) + '```');
  }
  if (blocks.transcript && Array.isArray(project.segments) && project.segments.length) {
    const transItems = options.trackLang ? resolveTranslationItems(project, options.trackLang) : null;
    push('字幕列表', project.segments.map(segment => {
      const text = String(segment.text || '').replace(/\n/g, ' ').trim();
      const tr = transItems && typeof transItems[segment.id] === 'string' ? transItems[segment.id].trim() : '';
      const line = withTime ? '[' + clock(segment.start) + '] ' + text : text;
      return tr ? `${line}\n${tr}` : line;
    }).join('\n'));
  }

  if (!parts.length) return { markdown: '', plain: '', sections: [] };
  const markdown = [heading(1, title), ...parts].join('\n\n') + '\n';
  // 纯文本：去掉 Markdown 记号，保留内容
  const plain = [title, ...parts].join('\n\n')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^- /gm, '· ')
    .replace(/^\d+\.\s/gm, '')
    .trim() + '\n';
  return { markdown, plain, sections };
}

function blockOptions(blocks) {
  if (blocks === undefined) return { ...DEFAULT_BLOCKS };
  if (!blocks || typeof blocks !== 'object') throw new Error('导出内容的选择无效。');
  const next = {};
  for (const key of Object.keys(BLOCKS)) {
    next[key] = blocks[key] === undefined ? DEFAULT_BLOCKS[key] : Boolean(blocks[key]);
  }
  return next;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 将拼装后的 Markdown 渲染为独立可读的 HTML 图文笔记（保留相对图片路径 frames/<id>.jpg）。
 */
function renderComposedHtml(project, options = {}) {
  const composed = composeDocument(project, {
    ...options,
    frameLink: typeof options.frameLink === 'function' ? options.frameLink : id => `frames/${id}.jpg`
  });
  if (!composed.markdown) return { html: '', sections: [] };
  const title = escapeHtml(project?.title || '片刻笔记');
  const htmlLines = [];
  for (const rawLine of composed.markdown.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line);
    if (imgMatch) {
      const alt = escapeHtml(imgMatch[1]);
      const src = escapeHtml(imgMatch[2]);
      htmlLines.push(`<figure><img src="${src}" alt="${alt}" loading="lazy"><figcaption>${alt}</figcaption></figure>`);
      continue;
    }
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      htmlLines.push(`<h${level}>${escapeHtml(hMatch[2])}</h${level}>`);
      continue;
    }
    if (line.startsWith('> ')) {
      htmlLines.push(`<blockquote>${escapeHtml(line.slice(2)).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</blockquote>`);
      continue;
    }
    if (line.startsWith('- ')) {
      htmlLines.push(`<p class="bullet">• ${escapeHtml(line.slice(2)).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`);
      continue;
    }
    htmlLines.push(`<p>${escapeHtml(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`);
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
body{max-width:860px;margin:32px auto;padding:0 20px;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;line-height:1.7;color:#18181b;background:#fafafa;}
h1,h2,h3{color:#09090b;margin-top:1.4em;}
figure{margin:16px 0;padding:10px;background:#fff;border:1px solid #e4e4e7;border-radius:10px;}
figure img{display:block;max-width:100%;border-radius:6px;}
figcaption{margin-top:6px;font-size:12.5px;color:#52525b;}
blockquote{margin:10px 0;padding:8px 12px;border-left:3px solid #f6339a;background:#fdf2f8;color:#3f3f46;border-radius:0 6px 6px 0;}
.bullet{margin:4px 0 4px 12px;}
</style>
</head>
<body>
${htmlLines.join('\n')}
</body>
</html>\n`;
  return { html, sections: composed.sections };
}

module.exports = { composeDocument, renderComposedHtml, blockOptions, BLOCKS, DEFAULT_BLOCKS, clock, shortClock };
