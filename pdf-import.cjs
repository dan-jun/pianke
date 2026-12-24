'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolveTranscribePython } = require('./transcribe.cjs');

const MAX_PDF_BYTES = 150 * 1024 * 1024;
const MAX_CHUNK_CHARS = 900;
const MAX_SEGMENTS = 20000;
let cachedPdfPython = '';

function hasFitz(command) {
  try {
    const probe = spawnSync(command, ['-c', 'import importlib.util as u; assert u.find_spec("pymupdf") or u.find_spec("fitz")'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function resolvePdfPython(explicit = '') {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (process.env.PIANKE_PDF_PYTHON?.trim()) return process.env.PIANKE_PDF_PYTHON.trim();
  if (process.env.PIANKE_PYTHON?.trim()) return process.env.PIANKE_PYTHON.trim();
  if (cachedPdfPython) return cachedPdfPython;
  const candidates = [...new Set(['python', 'python3', resolveTranscribePython()].filter(Boolean))];
  for (const candidate of candidates) {
    if (hasFitz(candidate)) {
      cachedPdfPython = candidate;
      return candidate;
    }
  }
  return 'python';
}

function splitLongParagraph(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const parts = [];
  let cursor = 0;
  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + maxChars);
    if (end < clean.length) {
      const slice = clean.slice(cursor, end);
      const breakIdx = Math.max(
        slice.lastIndexOf('。'),
        slice.lastIndexOf('！'),
        slice.lastIndexOf('？'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('\n')
      );
      if (breakIdx >= Math.floor(maxChars * 0.4)) {
        end = cursor + breakIdx + 1;
      }
    }
    const piece = clean.slice(cursor, end).trim();
    if (piece) parts.push(piece);
    cursor = end;
  }
  return parts;
}

function chunkPdfPages(pages, { maxChunkChars = MAX_CHUNK_CHARS } = {}) {
  const segments = [];
  let index = 0;
  for (const page of Array.isArray(pages) ? pages : []) {
    const pageNum = Number(page?.page) || 0;
    const rawText = typeof page?.text === 'string' ? page.text.trim() : '';
    if (!rawText) continue;
    const paragraphs = rawText
      .split(/\n{2,}/)
      .map(p => p.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .flatMap(p => splitLongParagraph(p, maxChunkChars));

    let buffer = '';
    let firstInPage = true;
    const flush = () => {
      const text = buffer.trim();
      buffer = '';
      if (!text || segments.length >= MAX_SEGMENTS) return;
      const tagged = firstInPage && pageNum > 0 ? `【第 ${pageNum} 页】${text}` : text;
      firstInPage = false;
      segments.push({
        id: randomUUID(),
        start: index,
        end: index + 1,
        text: tagged,
        marked: false
      });
      index += 1;
    };

    for (const para of paragraphs) {
      if (!buffer) {
        buffer = para;
      } else if (buffer.length + 1 + para.length <= maxChunkChars) {
        buffer += '\n' + para;
      } else {
        flush();
        buffer = para;
      }
    }
    flush();
    if (segments.length >= MAX_SEGMENTS) break;
  }
  if (!segments.length) {
    throw new Error('PDF 中没有可提取的文字内容。');
  }
  return segments;
}

function isGenericPdfTitle(title) {
  const t = String(title || '').trim();
  if (!t || t.length < 2) return true;
  return /^(?:untitled|microsoft word|powerpoint|slide \d+|document\d*|presentation\d*)$/i.test(t) ||
    /\.(?:docx?|pptx?|tex)$/i.test(t);
}

function resolveWorkerPath() {
  const unpacked = path.join(__dirname, 'pdf_worker.py').replace('app.asar', 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, 'pdf_worker.py');
}

async function extractPdfDocument(filePath, {
  python = '',
  spawnProcess = spawn,
  timeoutMs = 60000,
  workerPath = resolveWorkerPath()
} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('请选择 PDF 文件。');
  }
  const resolved = path.resolve(filePath.trim());
  if (path.extname(resolved).toLowerCase() !== '.pdf') {
    throw new Error('只支持导入 .pdf 文件。');
  }
  const stat = await fsp.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile() || !stat.size) {
    throw new Error('找不到有效的 PDF 文件。');
  }
  if (stat.size > MAX_PDF_BYTES) {
    throw new Error('PDF 文件太大（超过 150MB）。');
  }

  const command = resolvePdfPython(python);
  const parsed = await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess(command, [workerPath, resolved], {
        shell: false,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      reject(new Error(`无法启动 Python 提取 PDF：${error.message}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error('提取 PDF 文字超时，请检查文件是否过大。'));
    }, timeoutMs);

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => {
      finish(new Error(error?.code === 'ENOENT'
        ? '未找到 Python 环境（需要安装 PyMuPDF / fitz）。'
        : `提取 PDF 失败：${error.message}`));
    });
    child.on('close', code => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let payload = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          payload = JSON.parse(lines[i]);
          break;
        } catch { /* ignore warning lines before JSON */ }
      }
      if (!payload || typeof payload !== 'object') {
        const tail = stderr.trim().split(/\r?\n/).pop() || `退出代码 ${code}`;
        finish(new Error(`提取 PDF 失败：${tail}`));
        return;
      }
      if (code !== 0 || !payload.ok) {
        finish(new Error(payload.error || '提取 PDF 失败。'));
        return;
      }
      finish(null, payload);
    });
  });

  const segments = chunkPdfPages(parsed.pages);
  const fallbackTitle = path.parse(resolved).name || 'PDF 文档';
  const title = !isGenericPdfTitle(parsed.title) ? String(parsed.title).trim().slice(0, 200) : fallbackTitle;
  return {
    title,
    pageCount: Number(parsed.pageCount) || parsed.pages?.length || 1,
    extractedPages: Number(parsed.extractedPages) || parsed.pages?.length || 1,
    truncated: Boolean(parsed.truncated),
    segments,
    filePath: resolved
  };
}

module.exports = {
  resolvePdfPython,
  chunkPdfPages,
  extractPdfDocument
};
