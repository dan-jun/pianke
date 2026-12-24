'use strict';

const { createHash } = require('node:crypto');
const { createGraph } = require('./structures/graph.cjs');

/**
 * 增量计算依赖图 (Incremental Computation Dependency DAG)
 *
 * 拓扑结构（基于 structures/graph.cjs 有向图）：
 *   subtitles:timing ──▶ chapters ──▶ frames ──▶ visualSummary ──▶ citations
 *         │                │           │                              ▲
 *         │                ├───────────┼──────────▶ notes ────────────┤
 *         │                │           │              │               │
 *         ▼                ▼           │              ▼               │
 *   subtitles:text ──▶ deepNote ───────┼──────────▶ mindMap ──────────┤
 *         │                │           │                              │
 *         ├────────────────┴──▶ flashcards ───────────────────────────┤
 *         ├──▶ article ───────────────────────────────────────────────┤
 *         ├──▶ translation                                            │
 *         ├──▶ searchIndex ◀── frames                                 │
 *         └──▶ answers ───────────────────────────────────────────────┘
 *   prompt ──▶ notes, article
 */

const PURE_SOURCE_NODES = ['subtitles:text', 'subtitles:timing', 'media', 'prompt'];
const SOURCE_NODES = ['subtitles:text', 'subtitles:timing', 'media', 'frames', 'prompt'];
const ARTIFACT_NODES = [
  'chapters', 'searchIndex', 'translation', 'frames', 'visualSummary',
  'notes', 'deepNote', 'article', 'mindMap', 'flashcards', 'answers', 'citations'
];

const DEPENDENCY_EDGES = [
  ['subtitles:timing', 'chapters'],
  ['subtitles:timing', 'frames'],
  ['subtitles:timing', 'citations'],
  ['media', 'frames'],

  ['subtitles:text', 'chapters'],
  ['subtitles:text', 'searchIndex'],
  ['subtitles:text', 'translation'],
  ['subtitles:text', 'notes'],
  ['subtitles:text', 'deepNote'],
  ['subtitles:text', 'article'],
  ['subtitles:text', 'mindMap'],
  ['subtitles:text', 'flashcards'],
  ['subtitles:text', 'visualSummary'],
  ['subtitles:text', 'answers'],
  ['subtitles:text', 'citations'],

  ['prompt', 'notes'],
  ['prompt', 'article'],

  ['chapters', 'frames'],
  ['chapters', 'notes'],
  ['chapters', 'deepNote'],
  ['chapters', 'flashcards'],
  ['chapters', 'citations'],

  ['frames', 'visualSummary'],
  ['frames', 'notes'],
  ['frames', 'searchIndex'],
  ['frames', 'citations'],

  ['notes', 'mindMap'],
  ['notes', 'citations'],

  ['visualSummary', 'citations'],
  ['deepNote', 'citations'],
  ['article', 'citations'],
  ['mindMap', 'citations'],
  ['flashcards', 'citations'],
  ['answers', 'citations']
];

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
}

function buildArtifactGraph() {
  const graph = createGraph({ directed: true });
  for (const id of [...SOURCE_NODES, ...ARTIFACT_NODES]) graph.addNode(id);
  for (const [from, to] of DEPENDENCY_EDGES) graph.addEdge(from, to);
  const topo = graph.topologicalSort();
  if (topo.hasCycle) {
    throw new Error('依赖图存在环路：' + topo.remaining.join(', '));
  }
  return { graph, topoOrder: topo.order };
}

function segmentHashes(segments) {
  const map = new Map();
  for (const seg of segments || []) {
    if (!seg || !seg.id) continue;
    map.set(seg.id, {
      id: seg.id,
      start: seg.start,
      end: seg.end,
      textHash: digest(seg.text),
      timingHash: digest([seg.start, seg.end])
    });
  }
  return map;
}

function computeSnapshot(project = {}) {
  const segs = Array.isArray(project.segments) ? project.segments : [];
  const chapters = Array.isArray(project.learning?.chapters) ? project.learning.chapters : [];
  const frames = Array.isArray(project.notes?.frames) ? project.notes.frames : [];
  return {
    segments: segmentHashes(segs),
    timingDigest: digest(segs.map(s => [s.id, s.start, s.end])),
    textDigest: digest(segs.map(s => [s.id, s.text])),
    chaptersDigest: digest(chapters),
    mediaDigest: digest(project.mediaRevision || ''),
    framesDigest: digest({
      frames: frames.map(f => [f.id, f.time, f.blockIndex]),
      frameTimes: project.learning?.visual?.frameTimes || []
    }),
    promptDigest: digest(project.prompt || ''),
    notesDigest: digest(project.notes?.text || ''),
    artifactDigests: {
      chapters: digest(chapters),
      deepNote: digest(project.learning?.deepNote || null),
      article: digest(project.learning?.article || null),
      mindMap: digest(project.learning?.mindMap || null),
      flashcards: digest(project.learning?.flashcards || null),
      visualSummary: digest(project.learning?.visual || null),
      translation: digest(project.translations || project.translation || null),
      notes: digest(project.notes || null),
      answers: digest(project.answers || null)
    }
  };
}

/**
 * 对比前后项目状态，精确识别变更源与受影响的字幕 ID 集合（支持校对/重切章/帧更新）。
 */
function diffProjectChanges(prevSnapshot, nextProject) {
  if (!prevSnapshot) {
    return {
      changedSeeds: [...SOURCE_NODES],
      dirtySegmentIds: new Set((nextProject?.segments || []).map(s => s.id).filter(Boolean)),
      changeKind: 'initial'
    };
  }
  const nextSnap = computeSnapshot(nextProject);
  const changedSeeds = [];
  const dirtySegmentIds = new Set();

  if (prevSnapshot.timingDigest !== nextSnap.timingDigest) {
    changedSeeds.push('subtitles:timing');
  }
  if (prevSnapshot.textDigest !== nextSnap.textDigest || prevSnapshot.timingDigest !== nextSnap.timingDigest) {
    for (const [id, cur] of nextSnap.segments.entries()) {
      const old = prevSnapshot.segments.get(id);
      if (!old || old.textHash !== cur.textHash || old.timingHash !== cur.timingHash) {
        dirtySegmentIds.add(id);
      }
    }
    for (const id of prevSnapshot.segments.keys()) {
      if (!nextSnap.segments.has(id)) dirtySegmentIds.add(id);
    }
    if (prevSnapshot.textDigest !== nextSnap.textDigest) changedSeeds.push('subtitles:text');
  }
  if (prevSnapshot.chaptersDigest !== nextSnap.chaptersDigest && !changedSeeds.includes('subtitles:timing')) {
    changedSeeds.push('chapters');
  }
  if (prevSnapshot.mediaDigest !== nextSnap.mediaDigest) {
    changedSeeds.push('media');
  }
  if (prevSnapshot.framesDigest !== nextSnap.framesDigest && !changedSeeds.includes('media')) {
    changedSeeds.push('frames');
  }
  if (prevSnapshot.promptDigest !== nextSnap.promptDigest) {
    changedSeeds.push('prompt');
  }
  if (prevSnapshot.notesDigest !== nextSnap.notesDigest && !changedSeeds.includes('subtitles:text')) {
    changedSeeds.push('notes');
  }

  let changeKind = 'none';
  if (changedSeeds.includes('subtitles:timing')) changeKind = 'subtitle_timing';
  else if (changedSeeds.includes('media')) changeKind = 'media_update';
  else if (changedSeeds.includes('subtitles:text')) changeKind = 'subtitle_proofread';
  else if (changedSeeds.includes('chapters')) changeKind = 'chapter_resplit';
  else if (changedSeeds.includes('frames')) changeKind = 'frame_update';
  else if (changedSeeds.includes('prompt')) changeKind = 'prompt_update';
  else if (changedSeeds.includes('notes')) changeKind = 'notes_update';

  return { changedSeeds, dirtySegmentIds, changeKind, nextSnapshot: nextSnap };
}

/**
 * 细粒度引用作用域分析：
 * 当只有部分字幕被校对修改时，基于 citations / 时间区间找出真正受影响的章节、小节、学习卡、问答下标，
 * 未引用脏字幕的条目保持 clean（无需重算）。
 */
function findImpactedSubitems(project, dirtySegmentIds) {
  const dirtySet = dirtySegmentIds instanceof Set ? dirtySegmentIds : new Set(dirtySegmentIds || []);
  const segments = Array.isArray(project?.segments) ? project.segments : [];
  const segCount = segments.length;

  const hitsDirty = citations => {
    if (!Array.isArray(citations) || !citations.length) return true; // 无引用元数据则保守重算
    for (let i = 0; i < citations.length; i += 1) {
      if (dirtySet.has(citations[i])) return true;
    }
    return false;
  };

  // 若全部字幕都脏了，所有项都受影响
  const allDirty = dirtySet.size > 0 && dirtySet.size >= segCount;
  const filterIndices = list => {
    if (!Array.isArray(list) || !list.length) return { impacted: [], clean: [], total: 0 };
    if (!dirtySet.size) return { impacted: [], clean: list.map((_, i) => i), total: list.length };
    if (allDirty) return { impacted: list.map((_, i) => i), clean: [], total: list.length };
    const impacted = [];
    const clean = [];
    for (let i = 0; i < list.length; i += 1) {
      if (hitsDirty(list[i]?.citations)) impacted.push(i);
      else clean.push(i);
    }
    return { impacted, clean, total: list.length };
  };

  return {
    chapters: filterIndices(project?.learning?.chapters),
    deepNoteSections: filterIndices(project?.learning?.deepNote?.sections),
    flashcards: filterIndices(project?.learning?.flashcards),
    answers: filterIndices(project?.answers)
  };
}

/**
 * 创建项目增量依赖图状态控制器。
 */
function createProjectDag(project = {}) {
  const { graph, topoOrder } = buildArtifactGraph();
  const dirty = new Set();
  const dirtyReasons = new Map();
  let snapshot = computeSnapshot(project);

  return {
    graph,
    topoOrder,
    dirty,
    dirtyReasons,
    get snapshot() {
      return snapshot;
    },

    /** 从变更源按拓扑顺序传播脏标记，O(V + E)。 */
    propagateDirty(seeds) {
      const list = Array.isArray(seeds) ? seeds : [seeds];
      const validSeeds = list.filter(id => graph.nodes().includes(id));
      const impacted = graph.reachableFrom(validSeeds, { topological: true });
      for (const node of impacted) {
        dirty.add(node);
        let reasons = dirtyReasons.get(node);
        if (!reasons) {
          reasons = new Set();
          dirtyReasons.set(node, reasons);
        }
        for (const seed of validSeeds) reasons.add(seed);
      }
      const allOrdered = topoOrder.filter(id => !PURE_SOURCE_NODES.includes(id));
      const dirtyOrder = topoOrder.filter(id => dirty.has(id) && !PURE_SOURCE_NODES.includes(id));
      const cleanNodes = allOrdered.filter(id => !dirty.has(id));
      return {
        seeds: validSeeds,
        dirtyOrder,
        cleanNodes,
        allImpacted: impacted
      };
    },

    /** 对比新项目并传播脏标记。 */
    applyProjectChange(nextProject) {
      const diff = diffProjectChanges(snapshot, nextProject);
      const prop = this.propagateDirty(diff.changedSeeds);
      const subitems = findImpactedSubitems(nextProject, diff.dirtySegmentIds);
      return {
        ...diff,
        ...prop,
        subitems
      };
    },

    markClean(nodes) {
      for (const id of nodes) {
        dirty.delete(id);
        dirtyReasons.delete(id);
      }
    },

    updateSnapshot(nextProject) {
      snapshot = computeSnapshot(nextProject);
      return snapshot;
    }
  };
}

/**
 * 按拓扑顺序选择性重算受影响的子图，跳过未变节点。
 *
 * 细粒度章节/小节/学习卡保护：
 * 若某节点只因 `subtitles:text` 脏了（校对），且其子项级受影响数量为 0，
 * 则该节点可直接跳过（零重算）；若部分子项受影响，则只重算受影响的子项下标。
 */
async function recomputeIncremental(dag, project, executors = {}, {
  changedSeeds = [],
  dirtySegmentIds = new Set(),
  skipSourceChecks = false
} = {}) {
  const startedAt = performance.now();
  let current = {
    ...project,
    learning: { ...(project.learning || {}) }
  };

  let prop;
  let effectiveDirtySegments = dirtySegmentIds instanceof Set ? dirtySegmentIds : new Set(dirtySegmentIds || []);
  if (!skipSourceChecks && (!changedSeeds || !changedSeeds.length)) {
    const diff = dag.applyProjectChange(current);
    prop = diff;
    effectiveDirtySegments = diff.dirtySegmentIds;
  } else {
    prop = dag.propagateDirty(changedSeeds);
  }

  const subitems = findImpactedSubitems(current, effectiveDirtySegments);
  const onlyTextProofread = prop.seeds.length === 1 && prop.seeds[0] === 'subtitles:text' && effectiveDirtySegments.size > 0;
  const executed = [];
  const skipped = [];
  let recomputedSubitems = 0;
  let totalSubitems = 0;

  const subitemMap = {
    chapters: subitems.chapters,
    deepNote: subitems.deepNoteSections,
    flashcards: subitems.flashcards,
    answers: subitems.answers
  };

  for (const node of prop.dirtyOrder) {
    const exec = executors[node];
    if (typeof exec !== 'function') {
      skipped.push({ node, reason: 'no_executor' });
      continue;
    }

    // 细粒度引用级跳过：仅当本节点所有脏因均来自文字校对，且没有任何子项引用被改动字幕时，直接复用缓存
    const nodeReasons = dag.dirtyReasons?.get(node);
    const nodeOnlyText = onlyTextProofread && (!nodeReasons || (nodeReasons.size === 1 && nodeReasons.has('subtitles:text')));
    const sub = subitemMap[node];
    if (sub && sub.total > 0) {
      totalSubitems += sub.total;
      if (nodeOnlyText && sub.impacted.length === 0) {
        skipped.push({ node, reason: 'citation_scope_clean', cleanCount: sub.clean.length });
        dag.markClean([node]);
        continue;
      }
      recomputedSubitems += sub.impacted.length;
    } else {
      totalSubitems += 1;
      recomputedSubitems += 1;
    }

    const patch = await exec({
      project: current,
      node,
      dirtySegmentIds: effectiveDirtySegments,
      impactedIndices: sub ? sub.impacted : null,
      cleanIndices: sub ? sub.clean : null,
      dirtyNodes: prop.dirtyOrder
    });

    if (patch && typeof patch === 'object') {
      if (patch.learning) {
        current.learning = { ...current.learning, ...patch.learning };
      }
      const { learning: _l, ...rest } = patch;
      current = { ...current, ...rest };
    }
    dag.markClean([node]);
    executed.push({
      node,
      impactedCount: sub ? sub.impacted.length : 1,
      totalCount: sub ? sub.total : 1
    });
  }

  for (const cleanNode of prop.cleanNodes) {
    skipped.push({ node: cleanNode, reason: 'clean_upstream' });
  }

  dag.updateSnapshot(current);
  const totalArtifacts = ARTIFACT_NODES.length;
  const noExecutorNodes = skipped.filter(s => s.reason === 'no_executor').length;
  const cleanUpstreamNodes = skipped.filter(s => s.reason === 'clean_upstream').length;
  const citationScopeCleanNodes = skipped.filter(s => s.reason === 'citation_scope_clean').length;
  const dagSavedNodes = cleanUpstreamNodes + citationScopeCleanNodes;
  const elapsedMs = performance.now() - startedAt;

  return {
    project: current,
    dirtyOrder: prop.dirtyOrder,
    cleanNodes: prop.cleanNodes,
    executed,
    skipped,
    subitems,
    metrics: {
      executedNodes: executed.length,
      totalArtifactNodes: totalArtifacts,
      dagSavedNodes,
      cleanUpstreamNodes,
      citationScopeCleanNodes,
      noExecutorNodes,
      nodeSaveRatio: totalArtifacts > 0 ? dagSavedNodes / totalArtifacts : 1,
      recomputedSubitems,
      totalSubitems,
      subitemSaveRatio: totalSubitems > 0 ? 1 - recomputedSubitems / totalSubitems : 1,
      elapsedMs
    }
  };
}

module.exports = {
  PURE_SOURCE_NODES,
  SOURCE_NODES,
  ARTIFACT_NODES,
  DEPENDENCY_EDGES,
  buildArtifactGraph,
  computeSnapshot,
  diffProjectChanges,
  findImpactedSubitems,
  createProjectDag,
  recomputeIncremental
};
