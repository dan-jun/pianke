'use strict';

// 界面层的集成测试：真的在 jsdom 里把 index.html + cue-index.js + renderer.js 跑起来，
// 验证「播放时定位字幕」用的不是线性扫描，且定位结果与原来的线性 find 完全一致。
//
// 这一条补的是单测够不着的地方：structures/interval-index.cjs 的测试只证明算法对，
// 证明不了它接进渲染层之后还对。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cueIndexSource = fs.readFileSync(path.join(root, 'cue-index.js'), 'utf8');
const rendererSource = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');

// 让页面能启动的最小后端桩：只回空数据，渲染层不报错即可。
const stub = new Proxy({
  list: async () => ({ projects: [], collections: [], model: {} }),
  collections: async () => [],
  modelStatus: async () => ({ configured: false }),
  jobList: async () => [],
  exportList: async () => [],
  usageSummary: async () => ({
    thisMonth: { input: 0, output: 0, calls: 0 },
    all: { input: 0, output: 0, calls: 0 },
    models: [], recent: [], prices: { input: 0, output: 0 },
    monthEstimate: null, allEstimate: null
  })
}, { get: (target, key) => (key in target ? target[key] : async () => ({})) });

/** 把页面跑起来：index.html + cue-index.js + renderer.js（顺序与真实页面一致）。 */
function bootDom() {
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      // jsdom 没实现媒体播放，渲染层切项目时会碰
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      window.desk = stub;
    }
  });
  // index.html 里这两个是 <script src>，jsdom 不加载外部脚本，这里按原顺序手动注入。
  for (const source of [cueIndexSource, rendererSource]) {
    const script = dom.window.document.createElement('script');
    script.textContent = source;
    dom.window.document.body.append(script);
  }
  return dom.window;
}

/** 造 n 条互不重叠的字幕（真实课程的形态）。 */
function makeCues(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: 's' + i,
    start: i * 2,
    end: i * 2 + 2,
    text: '第' + i + '句'
  }));
}

test('页面注入后，区间索引与定位函数都在', () => {
  const window = bootDom();
  assert.equal(typeof window.PiankeCueIndex, 'object');
  assert.equal(typeof window.PiankeCueIndex.build, 'function');
  assert.equal(typeof window.buildCueIndex, 'function');
  assert.equal(typeof window.locateCue, 'function');
});

test('建索引后挂在 project 上，但不污染枚举字段', () => {
  const window = bootDom();
  const project = { id: 'p', segments: makeCues(200) };
  const index = window.buildCueIndex(project);
  assert.ok(index);
  assert.equal(index.size(), 200);
  assert.equal(project.__cueIndex, index);
  assert.equal(Object.keys(project).includes('__cueIndex'), false);
});

test('定位边界：起点命中、右端点不命中、空隙返回 null', () => {
  const window = bootDom();
  const project = { id: 'p', segments: makeCues(200) };
  window.buildCueIndex(project);
  assert.equal(window.locateCue(project, project.segments, 0).id, 's0');
  assert.equal(window.locateCue(project, project.segments, 1.99).id, 's0');
  assert.equal(window.locateCue(project, project.segments, 2).id, 's1');
  assert.equal(window.locateCue(project, project.segments, 399.2).id, 's199');

  const holed = { id: 'h', segments: [{ id: 'a', start: 0, end: 1 }, { id: 'b', start: 5, end: 6 }] };
  window.buildCueIndex(holed);
  assert.equal(window.locateCue(holed, holed.segments, 3), null);
});

test('重叠区间下与原来的线性 find 结果一致（500 次随机对拍）', () => {
  const window = bootDom();
  const cues = [
    { id: 'x', start: 0, end: 10 },
    { id: 'y', start: 2, end: 4 },
    { id: 'z', start: 3, end: 5 }
  ];
  const project = { id: 'o', segments: cues };
  window.buildCueIndex(project);
  const linear = (list, t) => list.find(item => item.start <= t && t < item.end) || null;
  for (let i = 0; i < 500; i++) {
    const t = Math.random() * 12;
    const viaIndex = window.locateCue(project, project.segments, t);
    const viaLinear = linear(project.segments, t);
    assert.equal(viaIndex && viaIndex.id, viaLinear && viaLinear.id, 't=' + t);
  }
});

test('没有索引时退回线性扫描（旧行为不变）', () => {
  const window = bootDom();
  const cues = makeCues(50);
  const project = { id: 'n', segments: cues };
  assert.equal(window.locateCue(project, project.segments, 4.2).id, 's2');
});

test('坏数据不会让播放抛异常', () => {
  const window = bootDom();
  assert.doesNotThrow(() => {
    window.buildCueIndex({ segments: [null, {}] });
    window.locateCue({ segments: [null] }, [null], 1);
  });
  assert.equal(window.locateCue({ segments: [null] }, [null], 1), null);
});
