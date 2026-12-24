const { generate, extractCitationsFromTimestamps } = require('./content.cjs');

async function askCollection({ projects, question } = {}, options = {}) {
  if (!Array.isArray(projects) || !projects.length) throw new Error('请先选择至少一个项目。');
  if (typeof question !== 'string' || !question.trim()) throw new Error('请输入问题。');
  const segments = [];
  const sources = new Map();
  const projectIds = new Set();
  for (const project of projects) {
    if (!project || typeof project.id !== 'string' || !project.id || projectIds.has(project.id) || !Array.isArray(project.segments)) {
      throw new Error('所选项目无效或重复。');
    }
    projectIds.add(project.id);
    for (const segment of project.segments) {
      if (!segment || typeof segment.id !== 'string' || !segment.id || !Number.isFinite(segment.start) ||
          !Number.isFinite(segment.end) || typeof segment.text !== 'string' || !segment.text.trim()) {
        throw new Error('所选项目包含无效字幕。');
      }
      const id = String(segments.length + 1);
      sources.set(id, { projectId: project.id, segmentId: segment.id, time: segment.start });
      segments.push({ id, start: segment.start, end: segment.end,
        text: `【项目：${project.title || project.id}】${segment.text}` });
    }
  }
  if (!segments.length) throw new Error('所选项目没有字幕，请先导入字幕。');
  const basePrompt = '根据所选项目的字幕回答问题，区分不同项目，并引用支持结论的字幕（citations 数组中尽量包含每个相关项目的字幕 number 编号）。';
  let lastError;
  let lastResult;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const prompt = attempt === 0
        ? basePrompt
        : basePrompt + '\n注意：必须返回包含 text 与 citations（非空整数数组，对应支持结论的字幕 number）的 JSON 对象。';
      const result = await generate({ segments, question: question.trim(), prompt, qa: true }, options);
      const mergedIds = [...result.citations];
      const seenIds = new Set(mergedIds);
      const distinctProjects = ids => new Set(ids.map(id => sources.get(id)?.projectId).filter(Boolean)).size;
      const neededProjects = Math.min(2, projects.length);
      if (distinctProjects(mergedIds) < neededProjects) {
        for (const id of extractCitationsFromTimestamps(result.text, segments)) {
          if (!seenIds.has(id)) {
            seenIds.add(id);
            mergedIds.push(id);
          }
        }
      }
      const citations = mergedIds.map(id => sources.get(id)).filter(Boolean);
      lastResult = { text: result.text, citations };
      if ((citations.length > 0 && distinctProjects(mergedIds) >= neededProjects) || attempt === 1) return lastResult;
    } catch (error) {
      lastError = error;
      const retryable = /格式有误|未返回完整|未返回可用/.test(String(error?.message || ''));
      if (!retryable || attempt === 1) throw error;
    }
  }
  if (lastResult) return lastResult;
  throw lastError;
}

module.exports = { askCollection };
