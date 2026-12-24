'use strict';

// 笔记与学习卡版本历史：保留旧结果不覆盖丢失，支持查看列表、行级对比与无损恢复。
// 向后兼容已有 library.json：缺少 noteHistory 字段的项目自动视为 []，不破坏既有结构。

const { randomUUID } = require('node:crypto');

const MAX_VERSIONS = 30;
const KINDS = new Set(['notes', 'flashcards']);

function normalizeHistory(project) {
  const list = Array.isArray(project?.noteHistory) ? project.noteHistory : [];
  return list
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && item.id && KINDS.has(item.kind))
    .slice(0, MAX_VERSIONS);
}

function makePreview(entry) {
  if (entry.kind === 'flashcards') {
    const cards = Array.isArray(entry.flashcards) ? entry.flashcards : [];
    const firstQ = cards[0]?.question ? ` · 首题：${String(cards[0].question).slice(0, 40)}` : '';
    return `共 ${cards.length} 张学习卡${firstQ}`;
  }
  const clean = String(entry.text || '').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 100) + (clean.length > 100 ? '…' : '');
}

/**
 * 将项目当前笔记或学习卡拍成历史快照（若与最近一条同类型快照完全相同则不重复写入）。
 */
function snapshotVersion(project, kind = 'notes', meta = {}) {
  if (!project || typeof project !== 'object') throw new Error('项目无效。');
  if (!KINDS.has(kind)) throw new Error('不支持的版本类型：' + kind);
  const existing = normalizeHistory(project);

  let entry = null;
  if (kind === 'notes') {
    const text = typeof project.notes?.text === 'string' ? project.notes.text.trim() : '';
    if (!text) return project;
    const latestSame = existing.find(item => item.kind === 'notes');
    if (latestSame && latestSame.text === text && (latestSame.prompt || '') === (meta.prompt ?? project.prompt ?? '')) {
      return project;
    }
    entry = {
      id: randomUUID(),
      kind: 'notes',
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : new Date().toISOString(),
      model: String(meta.model || project.notes?.model || '').slice(0, 200),
      prompt: String(meta.prompt ?? project.prompt ?? '').slice(0, 4000),
      label: String(meta.label || '').trim().slice(0, 80),
      text,
      citations: Array.isArray(project.notes?.citations) ? [...project.notes.citations] : [],
      reasoning: typeof project.notes?.reasoning === 'string' ? project.notes.reasoning : '',
      frames: Array.isArray(project.notes?.frames) ? project.notes.frames.map(f => ({ ...f })) : []
    };
  } else {
    const cards = Array.isArray(project.learning?.flashcards) ? project.learning.flashcards : [];
    if (!cards.length) return project;
    const serialized = JSON.stringify(cards);
    const latestSame = existing.find(item => item.kind === 'flashcards');
    if (latestSame && JSON.stringify(latestSame.flashcards || []) === serialized) {
      return project;
    }
    entry = {
      id: randomUUID(),
      kind: 'flashcards',
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : new Date().toISOString(),
      model: String(meta.model || '').slice(0, 200),
      prompt: String(meta.prompt ?? project.prompt ?? '').slice(0, 4000),
      label: String(meta.label || '').trim().slice(0, 80),
      flashcards: cards.map(card => ({ ...card }))
    };
  }

  return {
    ...project,
    noteHistory: [entry, ...existing].slice(0, MAX_VERSIONS)
  };
}

function listVersions(project, kind = '') {
  const all = normalizeHistory(project);
  const filtered = kind && KINDS.has(kind) ? all.filter(item => item.kind === kind) : all;
  return filtered.map(item => ({
    id: item.id,
    kind: item.kind,
    createdAt: item.createdAt || '',
    model: item.model || '',
    prompt: item.prompt || '',
    label: item.label || '',
    preview: makePreview(item),
    charCount: item.kind === 'notes' ? String(item.text || '').length : 0,
    cardCount: item.kind === 'flashcards' ? (item.flashcards?.length || 0) : 0
  }));
}

function versionAsText(entry) {
  if (!entry) return '';
  if (entry.kind === 'flashcards') {
    return (entry.flashcards || []).map((c, i) => `${i + 1}. Q: ${c.question || ''}\n   A: ${c.answer || ''}`).join('\n');
  }
  return String(entry.text || '');
}

function currentAsText(project, kind) {
  if (kind === 'flashcards') {
    const cards = Array.isArray(project?.learning?.flashcards) ? project.learning.flashcards : [];
    return cards.map((c, i) => `${i + 1}. Q: ${c.question || ''}\n   A: ${c.answer || ''}`).join('\n');
  }
  return String(project?.notes?.text || '');
}

/**
 * 轻量行级 LCS 对比，供界面对比历史版本与当前版本的增删变化。
 */
function diffVersionText(oldText, newText, { maxLines = 400 } = {}) {
  const a = String(oldText || '').replace(/\r\n?/g, '\n').split('\n').slice(0, maxLines);
  const b = String(newText || '').replace(/\r\n?/g, '\n').split('\n').slice(0, maxLines);
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ type: 'same', text: a[i] });
      unchanged += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'del', text: a[i] });
      removed += 1;
      i += 1;
    } else {
      lines.push({ type: 'add', text: b[j] });
      added += 1;
      j += 1;
    }
  }
  while (i < m) { lines.push({ type: 'del', text: a[i++] }); removed += 1; }
  while (j < n) { lines.push({ type: 'add', text: b[j++] }); added += 1; }
  return { added, removed, unchanged, lines };
}

function diffVersionWithCurrent(project, versionId) {
  const entry = normalizeHistory(project).find(item => item.id === versionId);
  if (!entry) throw new Error('找不到指定的历史版本。');
  const oldText = versionAsText(entry);
  const curText = currentAsText(project, entry.kind);
  return {
    version: {
      id: entry.id,
      kind: entry.kind,
      createdAt: entry.createdAt,
      model: entry.model || '',
      prompt: entry.prompt || '',
      label: entry.label || ''
    },
    ...diffVersionText(oldText, curText)
  };
}

/**
 * 恢复指定历史版本：先无损快照当前活跃内容，再写回历史版本。
 */
function restoreVersion(project, versionId) {
  const existing = normalizeHistory(project);
  const target = existing.find(item => item.id === versionId);
  if (!target) throw new Error('找不到要恢复的历史版本。');

  const backedUp = snapshotVersion(project, target.kind, { label: '恢复前自动备份' });
  if (target.kind === 'notes') {
    return {
      ...backedUp,
      notes: {
        text: target.text,
        citations: Array.isArray(target.citations) ? [...target.citations] : [],
        ...(target.reasoning ? { reasoning: target.reasoning } : {}),
        ...(Array.isArray(target.frames) && target.frames.length ? { frames: target.frames.map(f => ({ ...f })) } : {}),
        ...(target.model ? { model: target.model } : {})
      }
    };
  }
  return {
    ...backedUp,
    learning: {
      ...(backedUp.learning || {}),
      flashcards: (target.flashcards || []).map(card => ({ ...card }))
    }
  };
}

function deleteVersion(project, versionId) {
  const existing = normalizeHistory(project);
  const next = existing.filter(item => item.id !== versionId);
  if (next.length === existing.length) throw new Error('找不到要删除的历史版本。');
  return {
    ...project,
    noteHistory: next
  };
}

module.exports = {
  MAX_VERSIONS,
  normalizeHistory,
  snapshotVersion,
  listVersions,
  diffVersionText,
  diffVersionWithCurrent,
  restoreVersion,
  deleteVersion
};
