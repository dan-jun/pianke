const { generate, extractCitationsFromTimestamps } = require('./content.cjs');
const { buildIndex, search: searchIndex } = require('./search.cjs');

const RAG_AUTO_THRESHOLD = 120;

/**
 * 跨项目 RAG 检索：当多项目总字幕数较大时，先通过 BM25 + SimHash LSH 混合检索
 * 召回最相关片段并保留前后 1 句上下文与每项目保底代表句，保留精准时间戳回跳源。
 */
function retrieveCollectionContext({ projects, question, topK = 60, mode = 'hybrid' } = {}) {
  const flatItems = [];
  const byProject = new Map();
  for (const project of projects || []) {
    const segs = Array.isArray(project?.segments) ? project.segments : [];
    byProject.set(project.id, segs);
    segs.forEach((segment, segIdx) => {
      flatItems.push({
        id: `${project.id}::${segment.id}`,
        projectId: project.id,
        projectTitle: project.title || project.id,
        segmentId: segment.id,
        segIdx,
        start: segment.start,
        end: segment.end,
        text: segment.text
      });
    });
  }
  if (!flatItems.length) return [];

  const idx = buildIndex(flatItems);
  const hits = searchIndex(idx, question, { limit: Math.min(100, Math.max(20, topK)), mode });
  const pickedKeys = new Set();
  const ordered = [];

  const pushKey = (projectId, segIdx) => {
    const segs = byProject.get(projectId);
    if (!segs || segIdx < 0 || segIdx >= segs.length) return;
    const key = `${projectId}::${segIdx}`;
    if (pickedKeys.has(key)) return;
    pickedKeys.add(key);
    const project = projects.find(p => p.id === projectId);
    const segment = segs[segIdx];
    ordered.push({ project, segment, segIdx });
  };

  for (const hit of hits) {
    const item = flatItems.find(f => f.id === hit.id);
    if (!item) continue;
    pushKey(item.projectId, item.segIdx - 1);
    pushKey(item.projectId, item.segIdx);
    pushKey(item.projectId, item.segIdx + 1);
    if (ordered.length >= topK) break;
  }

  // 保证至少每个有字幕的项目有 1 句进入上下文，防止单项目垄断检索结果
  for (const project of projects || []) {
    const hasOne = ordered.some(entry => entry.project.id === project.id);
    if (!hasOne && project.segments?.length) {
      pushKey(project.id, 0);
    }
  }

  return ordered;
}

async function askCollection({ projects, question, rag, topK = 60, mode = 'hybrid' } = {}, options = {}) {
  if (!Array.isArray(projects) || !projects.length) throw new Error('请先选择至少一个项目。');
  if (typeof question !== 'string' || !question.trim()) throw new Error('请输入问题。');
  const projectIds = new Set();
  let totalSegments = 0;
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
      totalSegments += 1;
    }
  }
  if (!totalSegments) throw new Error('所选项目没有字幕，请先导入字幕。');

  const useRag = rag === true || (rag !== false && totalSegments > RAG_AUTO_THRESHOLD);
  const segments = [];
  const sources = new Map();

  if (useRag) {
    const selectedEntries = retrieveCollectionContext({ projects, question: question.trim(), topK, mode });
    for (const { project, segment } of selectedEntries) {
      const id = String(segments.length + 1);
      sources.set(id, { projectId: project.id, segmentId: segment.id, time: segment.start });
      segments.push({
        id,
        start: segment.start,
        end: segment.end,
        text: `【项目：${project.title || project.id}】${segment.text}`
      });
    }
  } else {
    for (const project of projects) {
      for (const segment of project.segments) {
        const id = String(segments.length + 1);
        sources.set(id, { projectId: project.id, segmentId: segment.id, time: segment.start });
        segments.push({
          id,
          start: segment.start,
          end: segment.end,
          text: `【项目：${project.title || project.id}】${segment.text}`
        });
      }
    }
  }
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
      lastResult = useRag
        ? { text: result.text, citations, ragUsed: true, retrievedCount: segments.length }
        : { text: result.text, citations };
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

module.exports = { askCollection, retrieveCollectionContext, RAG_AUTO_THRESHOLD };
