'use strict';

const { randomUUID } = require('node:crypto');

const LANG_ALIASES = new Map([
  ['zh', 'zh'], ['zh-cn', 'zh'], ['zh-hans', 'zh'], ['中文', 'zh'], ['简体中文', 'zh'], ['汉语', 'zh'],
  ['zh-tw', 'zh-TW'], ['zh-hant', 'zh-TW'], ['繁体中文', 'zh-TW'], ['繁體中文', 'zh-TW'],
  ['en', 'en'], ['en-us', 'en'], ['en-gb', 'en'], ['英文', 'en'], ['英语', 'en'], ['english', 'en'],
  ['ja', 'ja'], ['jp', 'ja'], ['日语', 'ja'], ['日文', 'ja'], ['日本語', 'ja'], ['japanese', 'ja'],
  ['ko', 'ko'], ['kr', 'ko'], ['韩语', 'ko'], ['韩文', 'ko'], ['한국어', 'ko'], ['korean', 'ko'],
  ['fr', 'fr'], ['法语', 'fr'], ['french', 'fr'],
  ['de', 'de'], ['德语', 'de'], ['german', 'de'],
  ['es', 'es'], ['西班牙语', 'es'], ['spanish', 'es'],
  ['ru', 'ru'], ['俄语', 'ru'], ['russian', 'ru'],
  ['ar', 'ar'], ['阿拉伯语', 'ar'], ['arabic', 'ar']
]);

function normalizeLangCode(language) {
  const raw = String(language || '').trim();
  if (!raw) return 'und';
  const alias = LANG_ALIASES.get(raw.toLowerCase());
  if (alias) return alias;
  const slug = raw.toLowerCase().replace(/[^\w\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '');
  return (slug || 'und').slice(0, 40);
}

function cleanItems(items) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) return {};
  const next = {};
  for (const [key, value] of Object.entries(items)) {
    if (typeof key === 'string' && key && typeof value === 'string' && value.trim()) {
      next[key] = value.trim();
    }
  }
  return next;
}

function migrateProjectTranslations(project) {
  if (!project || typeof project !== 'object') return project;
  const translations = {};
  if (project.translations && typeof project.translations === 'object' && !Array.isArray(project.translations)) {
    for (const [rawCode, entry] of Object.entries(project.translations)) {
      if (!entry || typeof entry !== 'object') continue;
      const code = normalizeLangCode(entry.lang || rawCode);
      const items = cleanItems(entry.items);
      if (!Object.keys(items).length) continue;
      translations[code] = {
        lang: code,
        label: String(entry.label || rawCode || code).trim() || code,
        source: entry.source === 'custom' ? 'custom' : 'translation',
        items
      };
    }
  }
  if (project.translation && typeof project.translation === 'object' && project.translation.items) {
    const legacyItems = cleanItems(project.translation.items);
    if (Object.keys(legacyItems).length) {
      const label = String(project.translation.language || '译文').trim() || '译文';
      const code = normalizeLangCode(label);
      if (!translations[code]) {
        translations[code] = { lang: code, label, source: 'translation', items: legacyItems };
      }
    }
  }
  const codes = Object.keys(translations);
  let active = typeof project.activeTranslationLang === 'string' ? project.activeTranslationLang : '';
  if (!active || !translations[active]) {
    if (project.translation?.language) {
      const legacyCode = normalizeLangCode(project.translation.language);
      active = translations[legacyCode] ? legacyCode : (codes[0] || '');
    } else {
      active = codes[0] || '';
    }
  }
  const activeTrack = active ? translations[active] : null;
  return {
    ...project,
    translations,
    activeTranslationLang: active,
    translation: activeTrack ? { language: activeTrack.label, items: activeTrack.items } : null
  };
}

function upsertTranslationTrack(project, { lang, label, source = 'translation', items } = {}) {
  const migrated = migrateProjectTranslations(project);
  const cleanLabel = String(label || lang || '译文').trim().slice(0, 100);
  if (!cleanLabel) throw new Error('请选择有效的字幕语言。');
  const code = normalizeLangCode(lang || cleanLabel);
  const cleaned = cleanItems(items);
  if (!Object.keys(cleaned).length) throw new Error('字幕轨内容为空。');
  const nextTracks = {
    ...migrated.translations,
    [code]: {
      lang: code,
      label: cleanLabel,
      source: source === 'custom' ? 'custom' : 'translation',
      items: cleaned
    }
  };
  return {
    ...migrated,
    translations: nextTracks,
    activeTranslationLang: code,
    translation: { language: cleanLabel, items: cleaned }
  };
}

function setActiveTranslationTrack(project, lang) {
  const migrated = migrateProjectTranslations(project);
  if (!lang) {
    return { ...migrated, activeTranslationLang: '', translation: null };
  }
  const code = migrated.translations[lang] ? lang : normalizeLangCode(lang);
  const track = migrated.translations[code];
  if (!track) throw new Error('找不到指定的字幕语言轨。');
  return {
    ...migrated,
    activeTranslationLang: code,
    translation: { language: track.label, items: track.items }
  };
}

function removeTranslationTrack(project, lang) {
  const migrated = migrateProjectTranslations(project);
  const code = migrated.translations[lang] ? lang : normalizeLangCode(lang);
  if (!migrated.translations[code]) throw new Error('找不到要删除的字幕语言轨。');
  const nextTracks = { ...migrated.translations };
  delete nextTracks[code];
  const remaining = Object.keys(nextTracks);
  const nextActive = migrated.activeTranslationLang === code ? (remaining[0] || '') : migrated.activeTranslationLang;
  const activeTrack = nextActive ? nextTracks[nextActive] : null;
  return {
    ...migrated,
    translations: nextTracks,
    activeTranslationLang: nextActive,
    translation: activeTrack ? { language: activeTrack.label, items: activeTrack.items } : null
  };
}

function listTranslationTracks(project) {
  const migrated = migrateProjectTranslations(project);
  return Object.values(migrated.translations).map(track => ({
    lang: track.lang,
    label: track.label,
    source: track.source,
    count: Object.keys(track.items).length,
    active: track.lang === migrated.activeTranslationLang
  }));
}

function resolveTranslationItems(project, trackLang = '') {
  if (!project || typeof project !== 'object') return null;
  if (trackLang) {
    const tracks = project.translations || {};
    const code = tracks[trackLang] ? trackLang : normalizeLangCode(trackLang);
    if (tracks[code]?.items) return tracks[code].items;
  }
  if (project.activeTranslationLang && project.translations?.[project.activeTranslationLang]?.items) {
    return project.translations[project.activeTranslationLang].items;
  }
  return project.translation?.items || null;
}

// 按最大时间重叠（兜底 2 秒内最近起始时间）把外部导入的字幕轨对齐到当前项目基准字幕。
function alignImportedTrack(baseSegments, importedSegments) {
  if (!Array.isArray(baseSegments) || !baseSegments.length) {
    throw new Error('请先为项目导入或生成基准字幕。');
  }
  if (!Array.isArray(importedSegments) || !importedSegments.length) {
    throw new Error('导入的字幕轨里没有可用句子。');
  }
  const items = {};
  let matched = 0;
  for (const base of baseSegments) {
    if (!base || typeof base.id !== 'string' || !Number.isFinite(base.start) || !Number.isFinite(base.end)) continue;
    let bestText = '';
    let bestOverlap = 0;
    let nearestDist = Infinity;
    let nearestText = '';
    for (const incoming of importedSegments) {
      if (!incoming || typeof incoming.text !== 'string' || !incoming.text.trim()) continue;
      if (!Number.isFinite(incoming.start) || !Number.isFinite(incoming.end)) continue;
      const overlap = Math.min(base.end, incoming.end) - Math.max(base.start, incoming.start);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestText = incoming.text.trim();
      }
      const dist = Math.abs(base.start - incoming.start);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestText = incoming.text.trim();
      }
    }
    const chosen = bestOverlap > 0 ? bestText : (nearestDist <= 2.0 ? nearestText : '');
    if (chosen) {
      items[base.id] = chosen;
      matched += 1;
    }
  }
  return { items, matched, total: baseSegments.length };
}

function normalizeCustomSummaries(project) {
  const list = Array.isArray(project?.customSummaries) ? project.customSummaries : [];
  return list
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && item.id && typeof item.text === 'string' && item.text.trim())
    .slice(0, 30)
    .map(item => ({
      id: item.id,
      title: String(item.title || '自定义总结').trim().slice(0, 80) || '自定义总结',
      presetId: typeof item.presetId === 'string' ? item.presetId : '',
      prompt: typeof item.prompt === 'string' ? item.prompt : '',
      text: item.text,
      citations: Array.isArray(item.citations) ? item.citations : [],
      reasoning: typeof item.reasoning === 'string' ? item.reasoning : '',
      model: typeof item.model === 'string' ? item.model : '',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString()
    }));
}

function upsertCustomSummary(project, entry = {}) {
  const existing = normalizeCustomSummaries(project);
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : randomUUID();
  const nextEntry = {
    id,
    title: String(entry.title || '自定义总结').trim().slice(0, 80) || '自定义总结',
    presetId: typeof entry.presetId === 'string' ? entry.presetId : '',
    prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
    text: String(entry.text || '').trim(),
    citations: Array.isArray(entry.citations) ? entry.citations : [],
    reasoning: typeof entry.reasoning === 'string' ? entry.reasoning : '',
    model: typeof entry.model === 'string' ? entry.model : '',
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString()
  };
  if (!nextEntry.text) throw new Error('自定义总结正文不能为空。');
  const filtered = existing.filter(item => item.id !== id);
  const nextList = [nextEntry, ...filtered].slice(0, 30);
  return {
    ...project,
    customSummaries: nextList,
    activeCustomSummaryId: id
  };
}

function removeCustomSummary(project, summaryId) {
  const existing = normalizeCustomSummaries(project);
  const nextList = existing.filter(item => item.id !== summaryId);
  if (nextList.length === existing.length) throw new Error('找不到要删除的自定义总结版本。');
  const nextActive = project.activeCustomSummaryId === summaryId ? (nextList[0]?.id || '') : (project.activeCustomSummaryId || nextList[0]?.id || '');
  return {
    ...project,
    customSummaries: nextList,
    activeCustomSummaryId: nextActive
  };
}

module.exports = {
  normalizeLangCode,
  migrateProjectTranslations,
  upsertTranslationTrack,
  setActiveTranslationTrack,
  removeTranslationTrack,
  listTranslationTracks,
  resolveTranslationItems,
  alignImportedTrack,
  normalizeCustomSummaries,
  upsertCustomSummary,
  removeCustomSummary
};
