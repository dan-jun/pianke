'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { askFrame } = require('../vision.cjs');
const { summarizeFrames } = require('../video-vision.cjs');
const { exportFrame } = require('../visual.cjs');
const { extractHardSubtitles, sampleFrames, recognizeSamples, normalizeRegion } = require('../ocr.cjs');
const { removeCustomSummary: removeCustomSummaryEntry } = require('../tracks.cjs');

async function useMediaFile(project, action, app) {
  let input = project.mediaPath;
  let temp;
  try {
    if (input.includes('.asar' + path.sep)) {
      temp = await fs.promises.mkdtemp(path.join(app?.getPath('temp') ?? os.tmpdir(), 'pianke-frame-'));
      input = path.join(temp, 'demo' + path.extname(project.mediaPath));
      await pipeline(fs.createReadStream(project.mediaPath), fs.createWriteStream(input));
    }
    return await action(input);
  } finally {
    if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

function createAiHandlers(ctx) {
  const {
    app, jobs, findProject, put, generateNote, visionModelSettings, transcribeProject,
    withUsableMedia = (project, action) => useMediaFile(project, action, app)
  } = ctx;

  function deleteProjectCustomSummary(id, summaryId) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    return put(removeCustomSummaryEntry(project, summaryId));
  }

  async function batchGenerate(input) {
    if (!input || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > 50) throw new Error('请选择要总结的项目。');
    const ids = [...new Set(input.ids.filter(id => typeof id === 'string' && id))];
    if (!ids.length) throw new Error('请选择要总结的项目。');
    const done = [];
    for (const id of ids) {
      try {
        const project = findProject(id);
        if (!project.segments?.length) {
          if (project.mediaPath && typeof transcribeProject === 'function') {
            await transcribeProject(id);
          }
          if (!findProject(id).segments?.length) {
            throw new Error('语音转写未提取到字幕，请先识别硬字幕或导入字幕。');
          }
        }
        await generateNote(id, {
          prompt: input.prompt, summary: input.summary, model: input.model, followup: input.followup
        });
        done.push({ id, ok: true, error: '' });
      } catch (error) {
        done.push({ id, ok: false, error: error?.message || '生成失败' });
      }
    }
    return { done };
  }

  async function askAboutFrame(id, input) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    if (!project.mediaPath || !Number.isFinite(input?.time) || input.time < 0 || typeof input.question !== 'string') throw new Error('请选择视频并输入问题。');
    jobs.add(id);
    let temp;
    try {
      temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-vision-'));
      const imagePath = path.join(temp, 'frame.jpg');
      await withUsableMedia(project, source => exportFrame(source, input.time, imagePath));
      const result = await askFrame({ imagePath, time: input.time, question: input.question, segments: project.segments }, visionModelSettings());
      return put({ ...project, answers: [...project.answers, { question: input.question.trim(), ...result, frameTime: input.time }] });
    } finally {
      jobs.delete(id);
      if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }

  async function summarizeVideoFrames(id, duration) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理。');
    if (!project.mediaPath || !Number.isFinite(duration) || duration <= 0 || duration > 3600000) throw new Error('无法读取视频时长。');
    jobs.add(id);
    let temp;
    try {
      temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-frames-'));
      const times = Array.from({ length: 6 }, (_, index) => duration * (index + 0.5) / 6);
      const frames = [];
      await withUsableMedia(project, async source => {
        for (const [index, time] of times.entries()) {
          const file = path.join(temp, `frame-${index}.jpg`);
          await exportFrame(source, time, file);
          frames.push({ path: file, time });
        }
      });
      const summary = await summarizeFrames({
        frames, segments: project.segments,
        prompt: '根据抽取的六个时间点和字幕总结视频，明确这些画面是抽样，不要猜测未显示的内容。'
      }, visionModelSettings());
      return put({ ...project, learning: { ...project.learning, visual: { ...summary, frameTimes: times } } });
    } finally {
      jobs.delete(id);
      if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }

  async function ocrSubtitles(id, input) {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    if (!project.mediaPath) throw new Error('请先导入视频。');
    if (project.segments.length) throw new Error('这个项目已有字幕，请新建项目后再识别。');
    const interval = Number(input?.interval);
    if (!Number.isFinite(interval)) throw new Error('识别间隔无效。');
    if (!Number.isFinite(input?.duration) || input.duration <= 0) throw new Error('请等待视频加载后再识别。');
    jobs.add(id);
    try {
      const result = await withUsableMedia(project, source => extractHardSubtitles(source, {
        region: input.region, interval, duration: input.duration, ...visionModelSettings()
      }));
      const updated = put({
        ...project,
        segments: result.segments.map(segment => ({
          id: randomUUID(), start: segment.start, end: segment.end, text: segment.text, marked: false
        }))
      });
      return { ...updated, failedFrames: result.failedFrames };
    } finally { jobs.delete(id); }
  }

  async function translateVision(id, input) {
    const project = findProject(id);
    if (!project.mediaPath) throw new Error('请先导入视频。');
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    const interval = Number(input?.interval) || 30;
    if (!Number.isFinite(interval) || interval < 5 || interval > 600) throw new Error('翻译间隔需在 5 到 600 秒之间。');
    if (!Number.isFinite(input?.duration) || input.duration <= 0) throw new Error('请等待视频加载后再翻译。');
    const region = normalizeRegion(input?.region || { x: 0, y: 0.08, width: 1, height: 0.80 });
    jobs.add(id);
    let directory;
    try {
      directory = await fs.promises.mkdtemp(path.join(app?.getPath('temp') ?? os.tmpdir(), 'pianke-vt-'));
      const samples = await withUsableMedia(project, source => sampleFrames(source, {
        region, interval, duration: input.duration, directory
      }));
      const result = await recognizeSamples(samples, interval, { ...visionModelSettings(), translate: true });
      const segments = result.segments
        .map(segment => ({ start: segment.start, end: segment.end, text: String(segment.text || '').replace(/\s+/g, ' ').slice(0, 300) }))
        .filter(segment => segment.text);
      const { frames, uniqueFrames, failedFrames } = result;
      if (segments.length || !failedFrames) {
        put({ ...project, visionSubs: segments, visionMeta: { at: Date.now(), interval, frames, uniqueFrames, failedFrames } });
      }
      return { segments, frames, uniqueFrames, failedFrames };
    } finally {
      jobs.delete(id);
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true });
    }
  }

  return {
    deleteProjectCustomSummary,
    batchGenerate,
    askAboutFrame,
    summarizeVideoFrames,
    ocrSubtitles,
    translateVision
  };
}

module.exports = { createAiHandlers, useMediaFile };
