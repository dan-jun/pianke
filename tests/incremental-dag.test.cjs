'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGraph } = require('../structures/graph.cjs');
const {
  DEPENDENCY_EDGES,
  buildArtifactGraph,
  createProjectDag,
  recomputeIncremental
} = require('../incremental-dag.cjs');

test('createGraph：拓扑排序、入度、出度与环路检测', () => {
  const g = createGraph({ directed: true });
  g.addEdge('A', 'B');
  g.addEdge('A', 'C');
  g.addEdge('B', 'D');
  g.addEdge('C', 'D');
  assert.equal(g.hasEdge('A', 'B'), true);
  assert.equal(g.hasEdge('B', 'A'), false);
  assert.equal(g.inDegree('D'), 2);
  assert.deepEqual(g.inNeighbors('D'), ['B', 'C']);

  const topo = g.topologicalSort();
  assert.equal(topo.hasCycle, false);
  assert.equal(topo.order[0], 'A');
  assert.equal(topo.order[3], 'D');
  assert.deepEqual(g.reachableFrom(['B'], { topological: true }), ['B', 'D']);

  g.addEdge('D', 'A');
  const cyclic = g.topologicalSort();
  assert.equal(cyclic.hasCycle, true);
  assert.ok(cyclic.remaining.includes('A'));
});

test('buildArtifactGraph：所有依赖边均为合法有向无环图（DAG）', () => {
  const { graph, topoOrder } = buildArtifactGraph();
  const pos = new Map(topoOrder.map((id, i) => [id, i]));
  for (const [u, v] of DEPENDENCY_EDGES) {
    assert.ok(graph.hasEdge(u, v));
    assert.ok(pos.get(u) < pos.get(v), `拓扑序违背：${u} 必须在 ${v} 之前`);
  }
});

function makeProject() {
  const segments = [];
  const chapters = [];
  const sections = [];
  const flashcards = [];
  for (let i = 0; i < 8; i += 1) {
    const id = 'seg-' + i;
    segments.push({ id, start: i * 30, end: i * 30 + 25, text: `第 ${i} 章原始字幕内容` });
    chapters.push({ title: `第 ${i} 章`, summary: `摘要 ${i}`, citations: [id] });
    sections.push({ title: `知识点 ${i}`, text: `解析 ${i}`, citations: [id] });
    flashcards.push({ question: `问题 ${i}`, answer: `答案 ${i}`, citations: [id] });
  }
  return {
    id: 'p-dag',
    title: 'DAG 增量测试',
    prompt: '总结要点',
    mediaRevision: 'rev-1',
    segments,
    notes: { text: '初始总结', citations: ['seg-0'], frames: [{ id: 'f0', time: 10, blockIndex: 0 }] },
    learning: {
      chapters,
      deepNote: { sections },
      article: { title: '文章', text: '正文', citations: ['seg-0'] },
      mindMap: { title: '导图', citations: ['seg-0'], children: [] },
      flashcards,
      visual: { text: '画面摘要', citations: ['seg-0'], frameTimes: [10] }
    },
    translations: { en: [{ id: 'seg-0', text: 'line 0' }] },
    answers: [{ question: '第 2 章讲啥？', text: '讲 2', citations: ['seg-2'] }]
  };
}

test('增量计算 DAG：单句校对仅沿拓扑序重算受引用影响的子项，跳过无关章节与节点', async () => {
  const project = makeProject();
  const dag = createProjectDag(project);

  // 只校对 seg-2 的文字，时间不动
  const proofreadProject = {
    ...project,
    segments: project.segments.map(s => s.id === 'seg-2' ? { ...s, text: '第 2 章校对后字幕内容' } : s)
  };

  const calls = [];
  const executors = {
    chapters: ({ impactedIndices }) => { calls.push(['chapters', impactedIndices]); return {}; },
    deepNote: ({ impactedIndices }) => { calls.push(['deepNote', impactedIndices]); return {}; },
    flashcards: ({ impactedIndices }) => { calls.push(['flashcards', impactedIndices]); return {}; },
    answers: ({ impactedIndices }) => { calls.push(['answers', impactedIndices]); return {}; },
    notes: () => { calls.push(['notes']); return {}; },
    mindMap: () => { calls.push(['mindMap']); return {}; },
    article: () => { calls.push(['article']); return {}; },
    citations: () => { calls.push(['citations']); return {}; }
  };

  const res = await recomputeIncremental(dag, proofreadProject, executors);
  // notes 和 mindMap 的执行顺序：notes 必须在 mindMap 之前，citations 必须在最后
  const order = calls.map(c => c[0]);
  assert.ok(order.indexOf('notes') < order.indexOf('mindMap'));
  assert.equal(order.at(-1), 'citations');

  // 细粒度检查：chapters/deepNote/flashcards/answers 每个各 8 或 1 条里，只命中下标 [2]（answers 命中 [0]）
  assert.deepEqual(calls.find(c => c[0] === 'chapters')[1], [2]);
  assert.deepEqual(calls.find(c => c[0] === 'deepNote')[1], [2]);
  assert.deepEqual(calls.find(c => c[0] === 'flashcards')[1], [2]);
  assert.deepEqual(calls.find(c => c[0] === 'answers')[1], [0]);
  assert.ok(res.metrics.subitemSaveRatio > 0.6, `子项节省比例应 > 60%，实际 ${res.metrics.subitemSaveRatio}`);

  // 若校对了一条未被引用的句子 seg-7，而 answers 只引用 seg-2，则 answers 直接因 citation_scope_clean 跳过！
  const seg7Edited = {
    ...proofreadProject,
    segments: proofreadProject.segments.map(s => s.id === 'seg-7' ? { ...s, text: '第 7 章校对后' } : s)
  };
  const calls2 = [];
  const res2 = await recomputeIncremental(dag, seg7Edited, {
    answers: () => { calls2.push('answers'); return {}; },
    citations: () => { calls2.push('citations'); return {}; }
  });
  assert.deepEqual(calls2, ['citations']);
  assert.ok(res2.skipped.some(s => s.node === 'answers' && s.reason === 'citation_scope_clean'));
});

test('增量计算 DAG：章节重切与关键帧更新仅传播下游，上游与无关分支保持干净', async () => {
  const project = makeProject();
  const dag = createProjectDag(project);

  // 1. 章节重切：translation、article、searchIndex、visualSummary 应保持 clean
  const rechaptered = {
    ...project,
    learning: {
      ...project.learning,
      chapters: [{ title: '重切第一章', summary: '新切分', citations: ['seg-0', 'seg-1'] }]
    }
  };
  const prop1 = dag.applyProjectChange(rechaptered);
  assert.equal(prop1.changeKind, 'chapter_resplit');
  assert.ok(prop1.dirtyOrder.includes('notes'));
  assert.ok(prop1.dirtyOrder.includes('mindMap'));
  assert.ok(prop1.dirtyOrder.includes('citations'));
  assert.ok(prop1.cleanNodes.includes('translation'));
  assert.ok(prop1.cleanNodes.includes('article'));
  assert.ok(prop1.dirtyOrder.includes('searchIndex')); // chapters -> frames -> searchIndex 传导

  // 重置快照后测试 2. 关键帧更新：chapters、deepNote、article、flashcards、translation 全保持 clean
  dag.markClean(prop1.dirtyOrder);
  dag.updateSnapshot(rechaptered);
  const frameUpdated = {
    ...rechaptered,
    notes: { ...rechaptered.notes, frames: [{ id: 'f-new', time: 25, blockIndex: 0 }] }
  };
  const prop2 = dag.applyProjectChange(frameUpdated);
  assert.equal(prop2.changeKind, 'frame_update');
  assert.ok(prop2.dirtyOrder.includes('visualSummary'));
  assert.ok(prop2.dirtyOrder.includes('notes'));
  assert.ok(prop2.dirtyOrder.includes('searchIndex'));
  assert.ok(prop2.cleanNodes.includes('chapters'));
  assert.ok(prop2.cleanNodes.includes('deepNote'));
  assert.ok(prop2.cleanNodes.includes('article'));
  assert.ok(prop2.cleanNodes.includes('flashcards'));
  assert.ok(prop2.cleanNodes.includes('translation'));
});

test('增量计算 DAG：章节重切将 frames 纳入下游拓扑序，且空 dirtySegmentIds 不误跳过校对重算', async () => {
  const project = makeProject();
  const dag = createProjectDag(project);

  // 1. 章节重切应触发 frames 在 chapters -> frames -> visualSummary/notes 拓扑序中执行
  const rechaptered = {
    ...project,
    learning: { ...project.learning, chapters: [{ title: '新章', summary: '新摘要', citations: ['seg-0'] }] }
  };
  const called = [];
  const res = await recomputeIncremental(dag, rechaptered, {
    frames: () => { called.push('frames'); return {}; },
    visualSummary: () => { called.push('visualSummary'); return {}; },
    notes: () => { called.push('notes'); return {}; }
  });
  assert.ok(res.dirtyOrder.includes('frames'));
  assert.ok(called.indexOf('frames') >= 0);
  assert.ok(called.indexOf('frames') < called.indexOf('visualSummary'));
  assert.ok(called.indexOf('frames') < called.indexOf('notes'));

  // 2. 显式传入 changedSeeds=['subtitles:text'] 但 dirtySegmentIds 为空时，不得误跳过 chapters/answers
  const calls2 = [];
  await recomputeIncremental(dag, rechaptered, {
    chapters: () => { calls2.push('chapters'); return {}; },
    answers: () => { calls2.push('answers'); return {}; }
  }, { changedSeeds: ['subtitles:text'], dirtySegmentIds: new Set(), skipSourceChecks: true });
  assert.deepEqual(calls2.slice().sort(), ['answers', 'chapters']);
});

test('增量计算 DAG：clean 项目重算零执行且跳过全部节点，主进程接线完整', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const project = makeProject();
  const dag = createProjectDag(project);

  // 未发生变更时，recomputeIncremental 应跳过所有 12 个产物节点，0 重算
  const cleanCalled = [];
  const cleanRes = await recomputeIncremental(dag, project, {
    notes: () => { cleanCalled.push('notes'); return {}; },
    chapters: () => { cleanCalled.push('chapters'); return {}; },
    searchIndex: () => { cleanCalled.push('searchIndex'); return {}; }
  });
  assert.deepEqual(cleanCalled, []);
  assert.equal(cleanRes.executed.length, 0);
  assert.equal(cleanRes.skipped.length, 12);
  assert.equal(cleanRes.metrics.executedNodes, 0);

  // 验证 main.cjs 真正调用 recomputeIncremental 并提供 dagStatus / incrementalRecompute，且使用 readJsonFile 恢复损坏配置
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  assert.match(mainSource, /require\('\.\/incremental-dag\.cjs'\)/);
  assert.match(mainSource, /async function recomputeProjectIncremental\(/);
  assert.match(mainSource, /await recomputeIncremental\(/);
  assert.match(mainSource, /function getProjectDagStatus\(/);
  assert.match(mainSource, /register\('incrementalRecompute'/);
  assert.match(mainSource, /register\('dagStatus'/);
  assert.match(mainSource, /baiduSettings\s*=\s*readJsonFile\(/);
  assert.match(mainSource, /modelSettings\s*=\s*readJsonFile\(/);
  assert.match(mainSource, /workspace\s*=\s*readJsonFile\(/);
});

test('增量计算 DAG：更换 mediaRevision 必标脏 frames 并重算下游，且 no_executor 不计入节省率', async () => {
  const project = makeProject();
  const dag = createProjectDag(project);

  // 1) 更换媒体文件（mediaRevision 改变）：frames 必须被标脏并重新执行，不得永久冻结
  const mediaReplaced = { ...project, mediaRevision: 'rev-2' };
  const called = [];
  const res = await recomputeIncremental(dag, mediaReplaced, {
    frames: () => { called.push('frames'); return { notes: { ...mediaReplaced.notes, frames: [{ id: 'f1', time: 15, blockIndex: 0 }] } }; },
    visualSummary: () => { called.push('visualSummary'); return {}; },
    notes: () => { called.push('notes'); return {}; },
    searchIndex: () => { called.push('searchIndex'); return {}; },
    mindMap: () => { called.push('mindMap'); return {}; },
    citations: () => { called.push('citations'); return {}; }
  });
  assert.ok(res.dirtyOrder.includes('frames'), 'mediaRevision 变化必须将 frames 纳入 dirtyOrder');
  assert.equal(called[0], 'frames', 'frames 必须在下游之前重算');
  assert.ok(called.includes('visualSummary') && called.includes('notes') && called.includes('searchIndex'));
  assert.equal(res.metrics.noExecutorNodes, 0);
  assert.equal(res.metrics.dagSavedNodes, 6);
  assert.equal(res.metrics.nodeSaveRatio, 0.5);

  // 2) 若所有节点均受影响但部分节点缺少 executor（no_executor），nodeSaveRatio 不得虚报为 "25% saved"
  const dag2 = createProjectDag(project);
  const allChanged = {
    ...project,
    mediaRevision: 'rev-3',
    prompt: '改写提示词',
    segments: project.segments.map((s, idx) => idx === 0 ? { ...s, start: 1, end: 26, text: '全部改动触发全量下游' } : s)
  };
  const partialRes = await recomputeIncremental(dag2, allChanged, {
    chapters: () => ({}),
    notes: () => ({})
  });
  assert.equal(partialRes.dirtyOrder.length, 12);
  assert.equal(partialRes.metrics.executedNodes, 2);
  assert.equal(partialRes.metrics.noExecutorNodes, 10);
  assert.equal(partialRes.metrics.dagSavedNodes, 0);
  assert.equal(partialRes.metrics.nodeSaveRatio, 0);
});
