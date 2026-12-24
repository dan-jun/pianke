// 笔记正文渲染：Markdown + LaTeX（KaTeX）。浏览器里挂到 window.PiankeNote，Node 里可直接 require 做单测。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PiankeNote = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const escapeHtml = value => String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function countUnescapedSingleDollars(line) {
    const stripped = String(line || '')
      .replace(/`[^`\n]+`/g, '')
      .replace(/\\\$|\$\$/g, '');
    return (stripped.match(/\$/g) || []).length;
  }

  function nextLinesCloseMath(lines, startIndex, isStructural) {
    for (let j = startIndex; j < Math.min(lines.length, startIndex + 6); j += 1) {
      const t = lines[j].trim();
      if (!t) continue;
      if (isStructural(lines[j])) return false;
      if (countUnescapedSingleDollars(lines[j]) >= 1) return true;
    }
    return false;
  }

  function looksLikeMathBody(body, afterChar) {
    const raw = String(body || '');
    if (!raw.trim() || /^\s|\s$/.test(raw)) return false;
    if (/^\d/.test(raw) && !/[\\^_{}=+\-*/<>|()]/.test(raw) && /[\u4e00-\u9fff\s]/.test(raw)) return false;
    if (afterChar && /\d/.test(afterChar)) return false;
    return true;
  }

  function convertParenDelimiters(line) {
    const spans = [];
    let masked = String(line || '').replace(/`[^`\n]+`/g, match => {
      const idx = spans.length;
      spans.push(match);
      return '\uE002' + idx + '\uE003';
    });
    masked = masked.replace(/\\\(([^\n]+?)\\\)/g, (_, body) => '$' + body + '$');
    return masked.replace(/\uE002(\d+)\uE003/g, (_, idx) => spans[Number(idx)] ?? '');
  }

  // 修复历史已保存笔记里被旧拆段逻辑切坏的表格空行与跨段公式，以及常见 LaTeX 定界符。
  function normalizeNoteMarkdown(text) {
    const cleaned = String(text || '')
      .replace(/\r\n/g, '\n')
      .replace(/<think>[\s\S]*?<\/think>/gi, '');
    const rawLines = cleaned.split('\n');
    const step1 = [];
    let inCode = false;
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        inCode = !inCode;
        step1.push(line);
        continue;
      }
      if (inCode) {
        step1.push(line);
        continue;
      }
      if (!trimmed) {
        // 表格行之间被插了空行时把空行收掉，防止表头与数据行拆散
        let prevIdx = step1.length - 1;
        while (prevIdx >= 0 && !step1[prevIdx].trim()) prevIdx -= 1;
        let nextIdx = i + 1;
        while (nextIdx < rawLines.length && !rawLines[nextIdx].trim()) nextIdx += 1;
        if (prevIdx >= 0 && nextIdx < rawLines.length &&
          step1[prevIdx].trim().startsWith('|') && rawLines[nextIdx].trim().startsWith('|')) {
          continue;
        }
      }
      if (trimmed === '\\[' || trimmed === '\\]') {
        step1.push('$$');
        continue;
      }
      const singleLineBracket = /^\\\[(.+)\\\]$/.exec(trimmed);
      if (singleLineBracket) {
        step1.push('$$' + singleLineBracket[1].trim() + '$$');
        continue;
      }
      step1.push(convertParenDelimiters(line));
    }

    // 修复因换行或旧拆段插入空行导致单行内 $...$ 被连续切断的多跳场景
    const isStructural = l => /^(?:```|\$\$|#|\s*[-*•]\s+|\s*\d{1,2}[.、)]\s+|\||>|(?:[-*_]){3,}$)/.test(l.trim());
    const out = [];
    inCode = false;
    for (let i = 0; i < step1.length; i += 1) {
      const line = step1[i];
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        inCode = !inCode;
        out.push(line);
        continue;
      }
      if (inCode || !trimmed) {
        out.push(line);
        continue;
      }
      if (out.length >= 1) {
        const prev = out[out.length - 1];
        if (prev.trim() && !isStructural(prev) && !isStructural(line) &&
          countUnescapedSingleDollars(prev) % 2 === 1 && nextLinesCloseMath(step1, i, isStructural)) {
          out[out.length - 1] = prev.trimEnd() + ' ' + trimmed;
          continue;
        }
        if (!prev.trim() && out.length >= 2) {
          const prevNonEmpty = out[out.length - 2];
          if (prevNonEmpty.trim() && !isStructural(prevNonEmpty) && !isStructural(line) &&
            countUnescapedSingleDollars(prevNonEmpty) % 2 === 1 && nextLinesCloseMath(step1, i, isStructural)) {
            out.pop();
            out[out.length - 1] = prevNonEmpty.trimEnd() + ' ' + trimmed;
            continue;
          }
        }
      }
      out.push(line);
    }
    return out.join('\n');
  }

  function makeInline(katex) {
    return function inline(value) {
      const raw = String(value || '');
      const tokens = [];
      const pushToken = html => {
        const idx = tokens.length;
        tokens.push(html);
        return '\uE000' + idx + '\uE001';
      };

      // 1) 行内代码优先：内部的 $ * < > 不被当成公式或 HTML
      let staged = raw.replace(/`([^`\n]+)`/g, (_, code) => pushToken('<code>' + escapeHtml(code) + '</code>'));

      // 2) 行内 $$...$$
      staged = staged.replace(/\$\$([^$\n]+)\$\$/g, (_, body) => pushToken(renderMath(katex, body, false)));

      // 3) 行内 $...$（用线性扫描避免拒识货币 $ 时把下一组公式的开符号吞掉）
      let scanned = '';
      let cursor = 0;
      while (cursor < staged.length) {
        const open = staged.indexOf('$', cursor);
        if (open < 0) {
          scanned += staged.slice(cursor);
          break;
        }
        const escaped = open > 0 && staged[open - 1] === '\\';
        const isDouble = staged[open + 1] === '$';
        if (escaped || isDouble || !staged[open + 1] || /\s/.test(staged[open + 1])) {
          scanned += staged.slice(cursor, open + 1);
          cursor = open + 1;
          continue;
        }
        let close = open + 1;
        while (close < staged.length) {
          if (staged[close] === '$' && staged[close - 1] !== '\\' && staged[close + 1] !== '$') break;
          close += 1;
        }
        if (close >= staged.length) {
          scanned += staged.slice(cursor, open + 1);
          cursor = open + 1;
          continue;
        }
        const body = staged.slice(open + 1, close);
        const afterChar = staged[close + 1] || '';
        if (!looksLikeMathBody(body, afterChar)) {
          scanned += staged.slice(cursor, open + 1);
          cursor = open + 1;
          continue;
        }
        scanned += staged.slice(cursor, open) + pushToken(renderMath(katex, body.replace(/\\\$/g, '$'), false));
        cursor = close + 1;
      }
      staged = scanned;

      // 4) 对剩余普通正文做 HTML 转义，再处理粗体/斜体/删除线
      let out = escapeHtml(staged)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/~~([^~]+)~~/g, '<del>$1</del>')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

      return out.replace(/\uE000(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? '');
    };
  }

  function renderMath(katex, body, displayMode) {
    const source = String(body || '').trim();
    if (!source) return '';
    if (katex && typeof katex.renderToString === 'function') {
      try {
        return katex.renderToString(source, { throwOnError: false, displayMode, strict: 'ignore', output: 'html' });
      } catch {
        /* 落到下面的兜底 */
      }
    }
    return '<code class="math-fallback">' + escapeHtml(source) + '</code>';
  }

  function render(text, options) {
    const settings = options || {};
    const katex = settings.katex || (typeof window !== 'undefined' ? window.katex : null);
    const inline = makeInline(katex);
    const lines = normalizeNoteMarkdown(text).split('\n');
    const blocks = [];
    let paragraph = [];
    let list = null;          // { tag: 'ul' | 'ol', items: [] }
    let code = null;          // { lang, lines }
    let display = null;       // 收集 $$ ... $$ 跨行
    let quote = null;
    let table = null;      // { header: [], rows: [] }
    const headings = [];   // { id, level, text } 用于目录
    const flushTable = () => {
      if (!table) return;
      const cells = cells => cells.map(cell => '<td>' + inline(cell) + '</td>').join('');
      const head = '<tr>' + table.header.map(cell => '<th>' + inline(cell) + '</th>').join('') + '</tr>';
      const body = table.rows.map(row => '<tr>' + cells(row) + '</tr>').join('');
      blocks.push('<div class="table-wrap"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>');
      table = null;
    };

    const flushParagraph = () => {
      if (paragraph.length) {
        blocks.push('<p>' + inline(paragraph.join(' ')) + '</p>');
        paragraph = [];
      }
    };
    const flushList = () => {
      if (list) {
        blocks.push('<' + list.tag + '>' + list.items.join('') + '</' + list.tag + '>');
        list = null;
      }
    };
    const flushQuote = () => {
      if (quote) {
        blocks.push('<blockquote>' + inline(quote.join(' ')) + '</blockquote>');
        quote = null;
      }
    };
    const flushAll = () => { flushParagraph(); flushList(); flushQuote(); };

    for (const raw of lines) {
      const line = raw.trimEnd();

      if (code) {
        if (/^```/.test(line.trim())) {
          blocks.push('<pre class="code-block"' + (code.lang ? ' data-lang="' + escapeHtml(code.lang) + '"' : '') +
            '><code>' + escapeHtml(code.lines.join('\n')) + '</code></pre>');
          code = null;
        } else {
          code.lines.push(raw);
        }
        continue;
      }

      if (display) {
        display.lines.push(line);
        if (line.includes('$$')) {
          const body = display.lines.join('\n').replace(/^\s*\$\$/, '').replace(/\$\$\s*$/, '');
          blocks.push('<div class="math-block">' + renderMath(katex, body, true) + '</div>');
          display = null;
        }
        continue;
      }

      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        flushTable();
        flushAll();
        code = { lang: trimmed.slice(3).trim(), lines: [] };
        continue;
      }
      if (trimmed.startsWith('$$')) {
        flushTable();
        flushAll();
        if (/^\$\$[\s\S]*\$\$$/.test(trimmed) && trimmed.length > 4) {
          blocks.push('<div class="math-block">' + renderMath(katex, trimmed.slice(2, -2), true) + '</div>');
        } else {
          display = { lines: [trimmed] };
        }
        continue;
      }
      if (!trimmed) { flushTable(); flushAll(); continue; }

      if (/^([-*_])\1{2,}$/.test(trimmed)) {
        flushTable();
        flushAll();
        blocks.push('<hr>');
        continue;
      }

      // 关键画面：独占一行的 ![说明](地址) 渲染成 figure；图注就是 alt（容忍说明里带 [mm:ss]）。
      const image = /^!\[((?:[^\]\n]|\[[^\]\n]*\])*)\]\(([^)\s]+)\)$/.exec(trimmed);
      if (image) {
        flushTable();
        flushAll();
        const alt = image[1].trim();
        const src = image[2];
        if (!/^(https?:\/\/|data:image\/|[^:]*$)/i.test(src)) throw new Error('图片地址无效：' + src.slice(0, 40));
        const timeMatch = /\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?/.exec(alt);
        const timeSec = timeMatch ? toSeconds(timeMatch[1]) : -1;
        const timeAttr = timeSec >= 0
          ? ' data-time="' + timeSec + '" role="button" tabindex="0" title="点击跳转到 ' + escapeHtml(timeMatch[1]) + '"'
          : '';
        blocks.push('<figure class="note-figure"' + timeAttr + '><img loading="lazy" src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '"' +
          (alt ? '' : ' aria-hidden="true"') + '>' + (alt ? '<figcaption>' + escapeHtml(alt) + '</figcaption>' : '') + '</figure>');
        continue;
      }

      const tableCells = trimmed.startsWith('|') || (trimmed.includes('|') && /\|\s*:?-{2,}/.test(trimmed));
      if (tableCells) {
        const parts = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
        if (/^:?-{2,}:?$/.test(parts[0] || '')) { continue; }   // 分隔行
        flushParagraph(); flushList(); flushQuote();
        if (!table) table = { header: parts, rows: [] };
        else table.rows.push(parts);
        continue;
      }
      flushTable();
      const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (heading) {
        flushAll();
        const level = Math.min(4, Math.max(2, heading[1].length));
        const headingText = heading[2].trim();
        const id = 'note-h-' + (headings.length + 1);
        headings.push({ id, level, text: headingText });
        blocks.push('<h' + level + ' id="' + id + '">' + inline(headingText) + '</h' + level + '>');
        continue;
      }

      const quoteLine = /^>\s?(.*)$/.exec(trimmed);
      if (quoteLine) {
        flushParagraph(); flushList();
        quote = quote || [];
        quote.push(quoteLine[1]);
        continue;
      }

      const ordered = /^\s*(\d{1,2})[.、)]\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
      if (ordered || bullet) {
        flushParagraph(); flushQuote();
        const tag = ordered ? 'ol' : 'ul';
        if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
        list.items.push('<li>' + inline(ordered ? ordered[2] : bullet[1]) + '</li>');
        continue;
      }

      flushList(); flushQuote();
      paragraph.push(trimmed);
    }

    if (code) blocks.push('<pre class="code-block"><code>' + escapeHtml(code.lines.join('\n')) + '</code></pre>');
    if (display) blocks.push('<div class="math-block">' + renderMath(katex, display.lines.join('\n').replace(/^\s*\$\$/, ''), true) + '</div>');
    flushTable();
    flushAll();
    // 三个以上标题才给目录，否则纯属噪音
    if (headings.length >= 3) {
      const items = headings.map(item => '<li class="toc-l' + item.level + '"><a href="#' + item.id + '">' + inline(item.text) + '</a></li>').join('');
      blocks.unshift('<nav class="note-outline"><div class="note-outline-title">目录</div><ul>' + items + '</ul></nav>');
    }
    return linkTimestamps(blocks.join('\n'));
  }

  // [01:23] / [1:02:03] 这类时间戳换成可点按钮，data-time 带秒数。
  function toSeconds(stamp) {
    const parts = String(stamp).split(':').map(value => Number(value));
    if (parts.some(value => !Number.isFinite(value))) return -1;
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2]
      : parts.length === 2 ? parts[0] * 60 + parts[1] : -1;
  }

  function linkTimestamps(html) {
    // 只处理标签外的文字，避免把 KaTeX 的标记或属性里的方括号改坏。
    return String(html).split(/(<[^>]+>)/).map(part => {
      if (part.startsWith('<')) return part;
      return part.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (match, stamp) => {
        const seconds = toSeconds(stamp);
        if (seconds < 0) return match;
        return '<button class="time-chip" type="button" data-time="' + seconds + '">' + match + '</button>';
      });
    }).join('');
  }

  return { render, renderMath, normalizeNoteMarkdown, linkTimestamps, toSeconds };
});
