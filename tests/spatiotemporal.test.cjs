'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const intervalIndex = require('../structures/interval-index.cjs');
const lshIndex = require('../structures/lsh-index.cjs');
const spatioTemporal = require('../structures/spatiotemporal-index.cjs');
const search = require('../search.cjs');

test('Centered Interval Tree：含超长跨度区间时仍保持精确匹配（不退化）', () => {
  const cues = [{ id: 'span', start: 0, end: 100000 }];
  for (let i = 0; i < 5000; i += 1) {
    cues.push({ id: 'c' + i, start: i * 10 + 1, end: i * 10 + 5 });
  }
  const tree = intervalIndex.build(cues);
  // 点刺在 [45001, 45005) 同时命中 span 和 c4500，locate 应返回起点最早的 span
  assert.equal(tree.locate(45002).id, 'span');
  const hits = tree.range(45000, 45020);
  assert.deepEqual(hits.map(h => h.id), ['span', 'c4500', 'c4501']);
  assert.deepEqual(tree.stab(45002).map(h => h.id), ['span', 'c4500']);
});

test('LSH SimHash 索引：相近语义文本高频碰撞并返回正确余弦排序', () => {
  const docs = [
    { id: 'd0', text: '梯度下降法优化凸函数参数收敛', modality: 'subtitle' },
    { id: 'd1', text: '随机梯度下降与学习率调度器', modality: 'ocr' },
    { id: 'd2', text: '番茄炒蛋火候与放盐顺序', modality: 'subtitle' },
    { id: 'd3', text: '红烧肉冰糖炒糖色技巧', modality: 'visual' }
  ];
  const idx = lshIndex.build(docs, { tables: 12, bits: 10 });
  const res = idx.query('梯度下降优化参数', { topK: 4 });
  assert.ok(res.hits.length >= 1);
  assert.ok(['d0', 'd1'].includes(res.hits[0].id));
  assert.ok(res.candidatesEvaluated <= docs.length);
  assert.deepEqual(idx.query('', { topK: 4 }).hits, []);
});

test('时空跨模态检索：支持时间窗口 + 模态过滤 + OCR/视觉跨模态混合召回', () => {
  const items = [
    { id: 'sub-early', projectId: 'p1', projectTitle: '强化学习', start: 10, end: 18, modality: 'subtitle', text: '今天介绍马尔可夫决策过程 MDP 定义' },
    { id: 'ocr-mid', projectId: 'p1', projectTitle: '强化学习', start: 120, end: 135, modality: 'ocr', text: '', ocrText: 'Bellman 最优方程 V*(s) = max_a Q*(s,a)' },
    { id: 'vis-mid', projectId: 'p1', projectTitle: '强化学习', start: 125, end: 130, modality: 'visual', text: '白板推导 Bellman 方程与价值迭代曲线', visualTags: ['公式', '白板'] },
    { id: 'sub-late', projectId: 'p1', projectTitle: '强化学习', start: 900, end: 915, modality: 'subtitle', text: '最后讨论 Bellman 误差在 DQN 中的近似' },
    { id: 'other-proj', projectId: 'p2', projectTitle: '数据库', start: 122, end: 132, modality: 'subtitle', text: 'B+ 树区间扫描与 Bellman 无关' }
  ];

  const idx = search.buildIndex(items, { eagerLsh: true });

  // 1. 仅时间窗口 [110, 140) + 项目 p1
  const winOnly = search.queryTimeWindow(idx, 110, 140, { projectId: 'p1' });
  assert.deepEqual(winOnly.map(x => x.id), ['ocr-mid', 'vis-mid']);

  // 2. 联合时空 + 跨模态语义查询（只搜 [100, 200) 内的 ocr 模态）
  const jointOcr = search.searchJoint(idx, {
    query: 'Bellman 方程',
    timeWindow: [100, 200],
    projectId: 'p1',
    modalities: ['ocr'],
    limit: 5
  });
  assert.equal(jointOcr.length, 1);
  assert.equal(jointOcr[0].id, 'ocr-mid');
  assert.equal(jointOcr[0].modality, 'ocr');
  assert.ok(jointOcr[0].score > 0);

  // 3. 联合查询应排除时间窗口之外的 sub-late
  const jointAllModal = search.search(idx, 'Bellman', {
    timeWindow: [100, 200],
    projectId: 'p1',
    mode: 'hybrid'
  });
  assert.ok(jointAllModal.every(hit => hit.start >= 100 && hit.start < 200));
  assert.ok(!jointAllModal.some(hit => hit.id === 'sub-late'));

  // 4. 空或非法时间窗口返回空
  assert.deepEqual(search.queryTimeWindow(idx, 200, 100), []);
});

test('时空检索边界：null/非法区间不崩溃、size()准确、宽窗口与跨项目过滤不丢失BM25命中', () => {
  const tree = intervalIndex.build([null, undefined, { id: 'bad', start: 10, end: 5 }, { id: 'eq', start: 5, end: 5 }, { id: 'ok', start: 2, end: 6 }]);
  assert.equal(tree.size(), 1);
  assert.deepEqual(tree.entries().map(e => e.id), ['ok']);

  // 构造 1200 条早期高频匹配 + 1200 条晚期窗口（>1024 使窗口走 Path 3），验证不会因 post-filter 饿死
  const docs = [];
  for (let i = 0; i < 120; i += 1) {
    docs.push({ id: 'early-' + i, projectId: 'ep-0', start: i, end: i + 0.5, modality: 'subtitle', text: 'Bellman Bellman Bellman 最优方程' });
  }
  for (let i = 0; i < 1200; i += 1) {
    docs.push({
      id: 'late-' + i,
      projectId: 'ep-99',
      start: 5000 + i,
      end: 5000 + i + 0.5,
      modality: i === 600 ? 'ocr' : 'subtitle',
      text: i === 600 ? 'Bellman 方程在 OCR 屏幕中的推导' : '无关填充文本内容'
    });
  }
  const st = spatioTemporal.build(docs, { lazyLsh: false });
  const wideHits = st.search({ query: 'Bellman', timeWindow: [5000, 6500], mode: 'bm25', limit: 5 });
  assert.equal(wideHits.length, 1);
  assert.equal(wideHits[0].doc.id, 'late-600');

  const projOcrHits = st.search({ query: 'Bellman', projectId: 'ep-99', modalities: ['ocr'], mode: 'hybrid', limit: 5 });
  assert.equal(projOcrHits.length, 1);
  assert.equal(projOcrHits[0].doc.id, 'late-600');

  // tight window semantic mode 不应被 lexical textFirst 强制排序或混入 bm25
  const semWinHits = st.search({ query: 'Bellman 推导', timeWindow: [5590, 5610], mode: 'semantic', limit: 5 });
  assert.ok(semWinHits.length >= 1);
  assert.equal(semWinHits[0].bm25, 0);
});
