'use strict';

const path = require('node:path');

const MAX_PAN_BATCH_VIDEOS = 200;

function normalizePanPath(raw) {
  const s = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!s) return '';
  const collapsed = s.replace(/\/+/g, '/');
  const prefixed = collapsed.startsWith('/') ? collapsed : '/' + collapsed;
  return prefixed.length > 1 ? prefixed.replace(/\/+$/, '') : '/';
}

function joinPanPath(dir, name) {
  const base = normalizePanPath(dir) || '/';
  const leaf = String(name ?? '').replace(/^\/+/, '');
  if (!leaf) return base;
  return base === '/' ? '/' + leaf : base + '/' + leaf;
}

function parentDirOf(filePath) {
  const norm = normalizePanPath(filePath);
  if (!norm || norm === '/') return '';
  const idx = norm.lastIndexOf('/');
  if (idx <= 0) return '/';
  return norm.slice(0, idx);
}

function entryFileKey(entry, fullPath) {
  const id = entry?.fid || entry?.fsid;
  if (id !== undefined && id !== null && String(id) !== '' && String(id) !== '0') {
    return 'id:' + String(id);
  }
  return 'path:' + String(fullPath || entry?.name || '');
}

async function collectPanEntriesRecursive({
  items,
  baseDir = '',
  baseDirId = '0',
  listDir,
  classifyName,
  selectAutoSubtitles,
  maxMedia = MAX_PAN_BATCH_VIDEOS,
  signal
}) {
  const inputItems = Array.isArray(items) ? items : [];
  if (!inputItems.length) throw new Error('请先选择要导入的文件。');

  const hasDirs = inputItems.some(item => Boolean(item?.isDir));
  const hasBaseDir = typeof baseDir === 'string' && baseDir.trim() !== '';
  const baseNorm = hasBaseDir ? normalizePanPath(baseDir) : '';

  const visitedDirs = new Set();
  const seenFiles = new Set();
  const seenAutoSubKeys = new Set();
  const media = [];
  const checkedSubtitles = [];
  const autoSubtitles = [];

  const flatMedia = [];
  const dirQueue = [];

  for (const item of inputItems) {
    if (!item) continue;
    if (item.isDir) {
      const dirPath = item.path
        ? normalizePanPath(item.path)
        : joinPanPath(baseNorm || '/', item.name);
      const dirId = String(item.fid || item.fsid || '');
      dirQueue.push({ ...item, path: dirPath, fid: dirId || item.fid, fsid: item.fsid });
      continue;
    }
    const fullPath = item.path
      ? normalizePanPath(item.path)
      : (baseNorm ? joinPanPath(baseNorm, item.name) : String(item.name || ''));
    const parentDir = item.parentDir !== undefined
      ? normalizePanPath(item.parentDir)
      : (parentDirOf(fullPath) || baseNorm);
    const key = entryFileKey(item, fullPath);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);

    const kind = classifyName(item.name);
    const normalized = { ...item, path: fullPath, parentDir };
    if (kind === 'media') {
      media.push(normalized);
      flatMedia.push(normalized);
      if (media.length > maxMedia) {
        throw new Error(`超过 ${maxMedia} 个视频，单次最多导入 ${maxMedia} 个视频，请分批选择。`);
      }
    } else if (kind === 'subtitle') {
      checkedSubtitles.push(normalized);
    }
  }

  // Best-effort auto-subtitle pairing in the current directory for flat-selected media files.
  if (flatMedia.length && hasBaseDir && typeof listDir === 'function') {
    try {
      const listed = await listDir({ dir: baseNorm, dirId: baseDirId });
      const entries = Array.isArray(listed?.entries) ? listed.entries : [];
      const actualBase = normalizePanPath(listed?.dir || baseNorm) || baseNorm;
      const sameDirChecked = checkedSubtitles.filter(s => normalizePanPath(s.parentDir || '') === actualBase);
      const picked = selectAutoSubtitles(entries, flatMedia, sameDirChecked);
      for (const sub of picked) {
        const subPath = sub.path ? normalizePanPath(sub.path) : joinPanPath(actualBase, sub.name);
        const subKey = entryFileKey(sub, subPath);
        if (seenFiles.has(subKey) || seenAutoSubKeys.has(subKey)) continue;
        seenAutoSubKeys.add(subKey);
        seenFiles.add(subKey);
        autoSubtitles.push({ ...sub, path: subPath, parentDir: actualBase });
      }
    } catch {
      // Best-effort subtitle auto-pairing.
    }
  }

  for (let i = 0; i < dirQueue.length; i += 1) {
    if (signal?.aborted) {
      const err = new Error('已取消。');
      err.name = 'AbortError';
      throw err;
    }
    const dirEntry = dirQueue[i];
    const dirPath = normalizePanPath(dirEntry.path);
    const dirId = String(dirEntry.fid || dirEntry.fsid || '');
    const pathKey = dirPath ? 'path:' + dirPath : '';
    const idKey = dirId && dirId !== '0' ? 'id:' + dirId : '';
    if ((pathKey && visitedDirs.has(pathKey)) || (idKey && visitedDirs.has(idKey))) {
      continue;
    }
    if (pathKey) visitedDirs.add(pathKey);
    if (idKey) visitedDirs.add(idKey);

    const listed = await listDir({ dir: dirPath, dirId: dirId || undefined });
    const actualDir = normalizePanPath(listed?.dir || dirPath) || dirPath;
    if (actualDir) visitedDirs.add('path:' + actualDir);
    const entries = Array.isArray(listed?.entries) ? listed.entries : [];

    const dirMedia = [];
    for (const entry of entries) {
      if (!entry) continue;
      if (entry.isDir) {
        const childPath = entry.path
          ? normalizePanPath(entry.path)
          : joinPanPath(actualDir || '/', entry.name);
        dirQueue.push({
          ...entry,
          path: childPath,
          fid: entry.fid || entry.fsid,
          fsid: entry.fsid
        });
        continue;
      }
      const fullPath = entry.path
        ? normalizePanPath(entry.path)
        : joinPanPath(actualDir || '/', entry.name);
      const key = entryFileKey(entry, fullPath);
      if (seenFiles.has(key)) continue;

      const kind = classifyName(entry.name);
      if (kind === 'media') {
        seenFiles.add(key);
        const normalized = { ...entry, path: fullPath, parentDir: actualDir };
        media.push(normalized);
        dirMedia.push(normalized);
        if (media.length > maxMedia) {
          throw new Error(`超过 ${maxMedia} 个视频，单次最多导入 ${maxMedia} 个视频，请分批选择。`);
        }
      }
    }

    if (dirMedia.length) {
      const sameDirChecked = checkedSubtitles.filter(s => normalizePanPath(s.parentDir || '') === actualDir);
      const picked = selectAutoSubtitles(entries, dirMedia, sameDirChecked);
      for (const sub of picked) {
        const subPath = sub.path ? normalizePanPath(sub.path) : joinPanPath(actualDir || '/', sub.name);
        const subKey = entryFileKey(sub, subPath);
        if (seenFiles.has(subKey) || seenAutoSubKeys.has(subKey)) continue;
        seenAutoSubKeys.add(subKey);
        seenFiles.add(subKey);
        autoSubtitles.push({ ...sub, path: subPath, parentDir: actualDir });
      }
    }
  }

  if (!media.length) {
    throw new Error(hasDirs ? '选中的文件或文件夹里没有可导入的音视频。' : '选中的文件里没有可导入的音视频。');
  }

  return {
    media,
    subtitles: [...checkedSubtitles, ...autoSubtitles]
  };
}

function matchSubtitleForFile(file, savedSubtitles, matchSubtitleFn, savedName) {
  const subs = Array.isArray(savedSubtitles) ? savedSubtitles : [];
  if (!subs.length) return null;
  const targetName = String(file?.name || savedName || '');
  const parentDir = normalizePanPath(file?.parentDir || '');

  const toOrigList = list => list.map(s => ({ ...s, name: s.origName || s.name }));

  if (parentDir) {
    const sameDir = subs.filter(s => normalizePanPath(s.parentDir || '') === parentDir);
    if (sameDir.length) {
      const matched = matchSubtitleFn(targetName, toOrigList(sameDir));
      if (matched) return matched;
    }
  }
  return matchSubtitleFn(targetName, toOrigList(subs)) || (savedName ? matchSubtitleFn(savedName, subs) : null);
}

function sanitizeCollectionName(name) {
  return String(name || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 100)
    .trim();
}

function buildFolderCollectionPlan(createdItems) {
  const byDir = new Map();
  for (const item of Array.isArray(createdItems) ? createdItems : []) {
    const projectId = item?.projectId;
    const parentDir = normalizePanPath(item?.parentDir || '');
    if (!projectId || !parentDir || parentDir === '/') continue;
    if (!byDir.has(parentDir)) byDir.set(parentDir, []);
    byDir.get(parentDir).push(projectId);
  }
  if (!byDir.size) return [];

  const distinctDirs = [...byDir.keys()];
  const byLeaf = new Map();
  for (const dirPath of distinctDirs) {
    const segments = dirPath.split('/').filter(Boolean);
    if (!segments.length) continue;
    const leaf = segments[segments.length - 1];
    if (!byLeaf.has(leaf)) byLeaf.set(leaf, []);
    byLeaf.get(leaf).push({ dirPath, segments });
  }

  const dirToName = new Map();
  for (const [leaf, group] of byLeaf.entries()) {
    if (group.length === 1) {
      dirToName.set(group[0].dirPath, sanitizeCollectionName(leaf));
      continue;
    }
    for (const entry of group) {
      const { dirPath, segments } = entry;
      let chosen = segments.join(' / ');
      for (let depth = 2; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(-depth).join(' / ');
        const collides = group.some(other => other.dirPath !== dirPath && other.segments.slice(-depth).join(' / ') === candidate);
        if (!collides) {
          chosen = candidate;
          break;
        }
      }
      dirToName.set(dirPath, sanitizeCollectionName(chosen));
    }
  }

  const plan = [];
  for (const [dirPath, projectIds] of byDir.entries()) {
    const name = dirToName.get(dirPath);
    if (!name) continue;
    plan.push({ name, projectIds });
  }
  return plan;
}

function applyFolderCollections({ createdItems, getCollections, saveCollections, collectionTools, randomUUID }) {
  if (
    typeof getCollections !== 'function' ||
    typeof saveCollections !== 'function' ||
    !collectionTools ||
    typeof randomUUID !== 'function'
  ) {
    return [];
  }
  const plan = buildFolderCollectionPlan(createdItems);
  if (!plan.length) return [];

  let next = getCollections();
  const touchedIds = [];
  for (const { name, projectIds } of plan) {
    const existing = next.find(item => item.name.trim() === name);
    let targetId = existing?.id || '';
    if (!targetId) {
      targetId = randomUUID();
      next = collectionTools.createCollection(next, { id: targetId, name });
    }
    for (const projectId of projectIds) {
      const target = next.find(item => item.id === targetId);
      if (target && !target.projectIds.includes(projectId)) {
        next = collectionTools.addProject(next, targetId, projectId);
      }
    }
    if (!touchedIds.includes(targetId)) touchedIds.push(targetId);
  }
  const saved = saveCollections(next);
  return touchedIds.map(id => saved.find(item => item.id === id)).filter(Boolean);
}

module.exports = {
  MAX_PAN_BATCH_VIDEOS,
  normalizePanPath,
  joinPanPath,
  parentDirOf,
  collectPanEntriesRecursive,
  matchSubtitleForFile,
  buildFolderCollectionPlan,
  applyFolderCollections
};
