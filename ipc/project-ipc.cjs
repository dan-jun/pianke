'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { concatVideos, shiftSegments, probeSeconds } = require('../merge.cjs');
const { extractCourseware, collectSlides } = require('../slides.cjs');
const { buildPptx, pptxStatusAsync } = require('../pptx.cjs');
const { transcribe, transcribeCloud } = require('../transcribe.cjs');

function createProjectHandlers(ctx) {
  const {
    app, dialog, getWin, getWebServer, jobs, findProject, put, protectMediaFiles,
    safeFileName, recordExport, withUsableMedia, workspaceSettings,
    currentModelSettings, hasAudioStream
  } = ctx;

  async function mergeProjects(input) {
    if (!input || !Array.isArray(input.ids) || input.ids.length < 2 || input.ids.length > 30) throw new Error('请至少选择两个项目。');
    const ids = [...new Set(input.ids.filter(id => typeof id === 'string' && id))];
    const chosen = ids.map(id => findProject(id));
    for (const project of chosen) {
      if (!project.mediaPath) throw new Error('「' + project.title + '」没有媒体文件。');
      if (jobs.has(project.id)) throw new Error('有项目正在处理，稍后再合并。');
    }
    const title = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim().slice(0, 120)
      : '合并：' + chosen.map(project => project.title).join(' + ');
    const id = randomUUID();
    const directory = path.join(app.getPath('userData'), 'merged');
    await fs.promises.mkdir(directory, { recursive: true });
    const target = path.join(directory, id + '.mp4');
    await concatVideos({ files: chosen.map(project => project.mediaPath), output: target });
    const segments = [];
    let offset = 0;
    for (const project of chosen) {
      segments.push(...shiftSegments(project.segments, offset).map(segment => ({ ...segment, id: randomUUID() })));
      const tail = project.segments.length ? Math.max(...project.segments.map(segment => segment.end)) : 0;
      offset += Math.max(await probeSeconds(project.mediaPath), tail);
    }
    await protectMediaFiles(target);
    return put({
      id, title, mediaPath: target, segments,
      prompt: chosen[0].prompt || '', tags: [...new Set(chosen.flatMap(project => project.tags || []))],
      annotations: [], createdAt: new Date().toISOString(), source: 'merge'
    });
  }

  async function exportPptx(id) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    if (!project.mediaPath) throw new Error('请先导入视频。');
    if (!(await pptxStatusAsync()).ready) throw new Error('还没有 PPTX 环境（python-pptx），先安装后再试。');
    const picked = await dialog.showSaveDialog(getWin(), {
      title: '导出 PPT 演示', defaultPath: safeFileName(project.title, '课件') + '.pptx',
      filters: [{ name: 'PowerPoint 演示', extensions: ['pptx'] }]
    });
    if (picked.canceled || !picked.filePath) return false;
    await protectMediaFiles(picked.filePath);
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    jobs.add(id);
    let temp;
    try {
      temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-deck-'));
      const collected = await withUsableMedia(project, source => collectSlides({
        mediaPath: source, segments: project.segments, directory: temp
      }));
      const result = await buildPptx({ title: project.title, slides: collected.slides, filePath: picked.filePath });
      recordExport(project, 'pptx', result.file);
      return result;
    } finally {
      jobs.delete(id);
      if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }

  async function extractCoursewareExport(id) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    if (!project.mediaPath) throw new Error('请先导入视频。');
    const picked = await dialog.showOpenDialog(getWin(), {
      title: '选择课件保存位置', properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    jobs.add(id);
    try {
      const result = await withUsableMedia(project, source => extractCourseware({
        mediaPath: source, segments: project.segments, title: project.title, directory: picked.filePaths[0]
      }));
      recordExport(project, 'courseware', result.file);
      return result;
    } finally { jobs.delete(id); }
  }

  async function transcribeProject(id, input = {}) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    if (!project.mediaPath) throw new Error('请先导入音频或视频。');
    if (project.segments.length && !input?.force) throw new Error('这个项目已有字幕；要覆盖请用「重新转写」。');
    const win = getWin();
    if (project.segments.length && input?.force) {
      const answer = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['取消', '覆盖并重新转写'],
        defaultId: 0,
        cancelId: 0,
        message: '重新转写会覆盖现有字幕、译文和审校记录，确定吗？'
      });
      if (answer.response !== 1) return false;
    }
    jobs.add(id);
    try {
      const size = workspaceSettings().transcribeSize;
      const modelDir = workspaceSettings().whisperModelDir;
      const providerMode = input?.provider === 'cloud' || input?.provider === 'local'
        ? input.provider
        : workspaceSettings().transcribeProvider;
      const replaced = project.segments.length > 0;
      const audio = await hasAudioStream(project.mediaPath);
      if (audio === false) throw new Error('这个文件没有音轨，转写不出来；请导入带声音的视频，或先用「只要声音」抽出音频。');
      const onProgress = info => {
        const currentWin = getWin();
        if (currentWin && !currentWin.isDestroyed()) currentWin.webContents.send('desk:transcribe-progress', { id, ...info });
        getWebServer()?.broadcast('transcribe', { id, ...info });
      };
      let segments;
      if (providerMode === 'cloud') {
        const ds = currentModelSettings('deepseek');
        const active = currentModelSettings();
        const cloudSettings = ds.key ? ds : (active.provider === 'compat' && active.key ? active : ds);
        segments = await transcribeCloud(project.mediaPath, {
          key: cloudSettings.key,
          baseUrl: cloudSettings.baseUrl,
          onProgress
        });
      } else {
        segments = await transcribe(project.mediaPath, {
          preprocess: true,
          env: { ...(size ? { PIANKE_WHISPER_SIZE: size } : {}), ...(modelDir ? { PIANKE_WHISPER_ROOT: modelDir } : {}) },
          onProgress
        });
      }
      if (!replaced) return put({ ...project, segments });
      return put({ ...project, segments, translation: null, translations: {}, activeTranslationLang: '', review: {}, proofread: [] });
    } finally {
      jobs.delete(id);
    }
  }

  return {
    mergeProjects,
    exportPptx,
    extractCoursewareExport,
    transcribeProject
  };
}

module.exports = { createProjectHandlers };
