'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { translateSubtitles } = require('../translation.cjs');
const { decodeSubtitles, parseSubtitles } = require('../content.cjs');
const { composeDocument, blockOptions, BLOCKS } = require('../compose.cjs');
const { exportXhsCardsHtml } = require('../exporters/xhs-cards.cjs');
const {
  upsertTranslationTrack,
  setActiveTranslationTrack,
  removeTranslationTrack: removeTrackEntry,
  alignImportedTrack
} = require('../tracks.cjs');

function createStudioHandlers(ctx) {
  const {
    app, dialog, getWin, jobs, findProject, put, currentModelSettings,
    safeFileName, protectMediaFiles, recordExport
  } = ctx;

  async function translateProject(id, languageOrOptions) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    const isOpts = languageOrOptions && typeof languageOrOptions === 'object' && !Array.isArray(languageOrOptions);
    const language = isOpts ? String(languageOrOptions.language || '') : String(languageOrOptions || '');
    const glossary = isOpts && Array.isArray(languageOrOptions.glossary) ? languageOrOptions.glossary : [];
    const existingTranslations = isOpts && languageOrOptions.resume
      ? (project.translations?.[language.trim()]?.items || project.translation?.items || null)
      : null;
    jobs.add(id);
    try {
      const result = await translateSubtitles(
        { segments: project.segments, targetLanguage: language, glossary, existingTranslations },
        currentModelSettings()
      );
      return put(upsertTranslationTrack(project, {
        label: language.trim(),
        source: 'translation',
        items: result.translations
      }));
    } finally {
      jobs.delete(id);
    }
  }

  function setProjectTranslationTrack(id, lang) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    return put(setActiveTranslationTrack(project, lang));
  }

  function removeProjectTranslationTrack(id, lang) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    return put(removeTrackEntry(project, lang));
  }

  async function importSubtitleTrack(id, language) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    if (!project.segments.length) throw new Error('请先为项目导入或生成基准字幕。');
    const label = typeof language === 'string' && language.trim() ? language.trim().slice(0, 100) : '自定义字幕轨';
    const picked = await dialog.showOpenDialog(getWin(), {
      title: '选择要挂载的字幕轨',
      properties: ['openFile'],
      filters: [{ name: '字幕文件', extensions: ['srt', 'vtt'] }]
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    const file = picked.filePaths[0];
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error('这个字幕文件读不到。');
    if (stat.size > 20 * 1024 * 1024) throw new Error('字幕文件太大了（超过 20MB）。');
    const incoming = parseSubtitles(decodeSubtitles(await fs.promises.readFile(file)));
    const aligned = alignImportedTrack(project.segments, incoming);
    if (!aligned.matched) throw new Error('导入的字幕时间与当前字幕没有重叠，无法挂载为对照轨。');
    return put(upsertTranslationTrack(project, { label, source: 'custom', items: aligned.items }));
  }

  function collectExportFrameIds(project, blocks, options = {}) {
    const ids = new Set();
    const add = id => {
      if (typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id)) ids.add(id);
    };
    const scanText = text => {
      for (const match of String(text || '').matchAll(/frames\/([A-Za-z0-9_-]+)\.jpg/gi)) {
        add(match[1]);
      }
    };
    if (blocks.frames) {
      for (const note of project.annotations || []) add(note?.frameId);
      for (const frame of project.notes?.frames || []) add(frame?.id);
    }
    if (blocks.summary && String(project.notes?.text || '').trim()) {
      for (const frame of project.notes?.frames || []) add(frame?.id);
      scanText(project.notes.text);
    }
    if (blocks.customSummaries && Array.isArray(project.customSummaries)) {
      const wanted = Array.isArray(options.customSummaryIds) && options.customSummaryIds.length
        ? new Set(options.customSummaryIds)
        : null;
      for (const item of project.customSummaries) {
        if (!item?.text || (wanted && !wanted.has(item.id))) continue;
        scanText(item.text);
      }
    }
    return [...ids];
  }

  function composeProject(id, input) {
    const project = findProject(id);
    const options = input && typeof input === 'object' ? input : {};
    const blocks = blockOptions(options.blocks);
    const frameDir = path.join(app.getPath('userData'), 'frames');
    const frameFile = frameId => path.join(frameDir, String(frameId) + '.jpg');
    const availableFrameIds = collectExportFrameIds(project, { frames: true }, options).filter(fid => fs.existsSync(frameFile(fid)));
    const frameLink = options.absoluteFrames === false
      ? frameId => 'frames/' + frameId + '.jpg'
      : frameId => pathToFileURL(frameFile(frameId)).href;
    const result = composeDocument(project, {
      blocks,
      stripTimestamps: Boolean(options.stripTimestamps),
      transcriptTimestamps: options.transcriptTimestamps !== false,
      customSummaryIds: options.customSummaryIds,
      trackLang: options.trackLang,
      frameLink
    });
    const learning = project.learning || {};
    const available = {
      summary: Boolean(project.notes?.text),
      customSummaries: Boolean(project.customSummaries?.length),
      chapters: Boolean(learning.chapters?.length),
      answers: Boolean(project.answers?.length),
      highlights: Boolean((project.segments || []).some(segment => segment && segment.marked)),
      annotations: Boolean(project.annotations?.length),
      flashcards: Boolean(learning.flashcards?.length),
      mindMap: Boolean(learning.mindMap),
      visual: Boolean(learning.visual?.text),
      article: Boolean(learning.article?.text),
      deepNote: Boolean(learning.deepNote?.sections?.length),
      podcast: Boolean(project.podcast?.turns?.length),
      frames: availableFrameIds.length > 0,
      reasoning: Boolean(project.notes?.reasoning),
      transcript: Boolean(project.segments?.length)
    };
    return { ...result, blocks, available, labels: BLOCKS };
  }

  async function saveComposed(id, input) {
    const project = findProject(id);
    const options = input && typeof input === 'object' ? input : {};
    const blocks = blockOptions(options.blocks);
    const frameDir = path.join(app.getPath('userData'), 'frames');
    const existingFrames = collectExportFrameIds(project, blocks, options)
      .filter(frameId => fs.existsSync(path.join(frameDir, frameId + '.jpg')));
    const baseName = safeFileName(project.title, '片刻导出');

    if (!existingFrames.length) {
      const picked = await dialog.showSaveDialog(getWin(), {
        title: '导出内容',
        defaultPath: baseName + '.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      });
      if (picked.canceled || !picked.filePath) return false;
      const result = composeDocument(project, {
        blocks,
        stripTimestamps: Boolean(options.stripTimestamps),
        transcriptTimestamps: options.transcriptTimestamps !== false,
        customSummaryIds: options.customSummaryIds,
        trackLang: options.trackLang,
        frameLink: frameId => 'frames/' + frameId + '.jpg'
      });
      if (!result.markdown) throw new Error('没有勾选任何有内容的块。');
      await fs.promises.writeFile(picked.filePath, result.markdown, 'utf8');
      recordExport(project, 'compose', picked.filePath);
      return { file: picked.filePath, sections: result.sections, frames: 0 };
    }

    const picked = await dialog.showOpenDialog(getWin(), { title: '导出内容到目录', properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || !picked.filePaths.length) return false;
    const folder = path.join(picked.filePaths[0], baseName + '-导出');
    await fs.promises.mkdir(folder, { recursive: true });
    const copied = [];
    const targetDir = path.join(folder, 'frames');
    await fs.promises.mkdir(targetDir, { recursive: true });
    for (const frameId of existingFrames) {
      const source = path.join(frameDir, frameId + '.jpg');
      if (!fs.existsSync(source)) continue;
      await fs.promises.copyFile(source, path.join(targetDir, frameId + '.jpg'));
      copied.push(frameId);
    }
    const result = composeDocument(project, {
      blocks,
      stripTimestamps: Boolean(options.stripTimestamps),
      transcriptTimestamps: options.transcriptTimestamps !== false,
      customSummaryIds: options.customSummaryIds,
      trackLang: options.trackLang,
      frameLink: frameId => 'frames/' + frameId + '.jpg'
    });
    if (!result.markdown) throw new Error('没有勾选任何有内容的块。');
    const file = path.join(folder, safeFileName(project.title, '片刻导出') + '.md');
    await fs.promises.writeFile(file, result.markdown, 'utf8');
    recordExport(project, 'compose', file);
    return { folder, file, sections: result.sections, frames: copied.length };
  }

  async function exportXhsCards(id, input = {}) {
    const project = findProject(id);
    const picked = await dialog.showSaveDialog(getWin(), {
      title: '导出小红书图文卡片',
      defaultPath: safeFileName(project.title, '小红书卡片') + '-卡片.html',
      filters: [{ name: 'HTML 卡片页', extensions: ['html'] }]
    });
    if (picked.canceled || !picked.filePath) return false;
    await protectMediaFiles(picked.filePath);
    const highlights = (project.segments || []).filter(seg => seg && seg.marked);
    const result = await exportXhsCardsHtml({
      title: project.title,
      notes: project.notes?.text || '',
      highlights,
      segments: project.segments || [],
      theme: typeof input?.theme === 'string' ? input.theme : 'cream',
      filePath: picked.filePath
    });
    recordExport(project, 'xhs-cards', result.file);
    return result;
  }

  return {
    translateProject,
    setProjectTranslationTrack,
    removeProjectTranslationTrack,
    importSubtitleTrack,
    composeProject,
    saveComposed,
    exportXhsCards
  };
}

module.exports = { createStudioHandlers };
