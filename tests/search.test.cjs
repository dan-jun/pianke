'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { tokensOf, buildIndex, search } = require('../search.cjs');

const items = [
  { id: 's1', projectId: 'p1', projectTitle: '盆栽', start: 0, text: '浇水前先检查表土是否干燥' },
  { id: 's2', projectId: 'p1', projectTitle: '盆栽', start: 8, text: '光照要明亮但不能暴晒' },
  { id: 's3', projectId: 'p2', projectTitle: 'NumPy', start: 3, text: 'axis=n 就是沿着第 n 个维度压缩' },
  { id: 's4', projectId: 'p2', projectTitle: 'NumPy', start: 12, text: 'broadcasting 广播机制要理解 4 条规则' }
];
const index = buildIndex(items);

test('tokenizer keeps ascii words plus chinese unigrams and bigrams', () => {
  const tokens = tokensOf('NumPy 广播机制');
  assert.equal(tokens[0], 'numpy');
  for (const term of ['广', '播', '广播', '播机', '机制']) assert.ok(tokens.includes(term), term);
  assert.deepEqual(tokensOf('a b'), ['a', 'b']);
  assert.deepEqual(tokensOf('光'), ['光']);
  assert.deepEqual(tokensOf(''), []);
});

test('finds the cue that holds the term and ranks by bm25', () => {
  const hits = search(index, '广播');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, 's4');
  assert.ok(hits[0].score > 0);
  assert.match(hits[0].snippet, /广播/);
});

test('ascii search is case insensitive and matches words', () => {
  assert.equal(search(index, 'NUMPY')[0]?.projectTitle, 'NumPy');
  assert.ok(search(index, 'numpy').some(hit => hit.id === 's3'), 'Should match via the project title');
});

test('a cue that really holds the term outranks a title-only match', () => {
  const mixed = buildIndex([
    { id: 'title-only', projectId: 'p1', projectTitle: '盆栽养护', start: 0, text: '浇' },
    { id: 'in-text', projectId: 'p2', projectTitle: '别的东西', start: 5, text: '这盆盆栽要换土了' }
  ]);
  const hits = search(mixed, '盆栽');
  assert.equal(hits[0].id, 'in-text', '正文命中要排在只命中项目名之前');
  assert.match(hits[0].snippet, /盆栽/);
  assert.ok(hits.some(hit => hit.id === 'title-only'), '只命中项目名的句子仍然要能被搜到');
});

test('chinese single characters still match', () => {
  const hits = search(index, '光');
  assert.ok(hits.some(hit => hit.id === 's2'));
});

test('empty queries, unknown terms and limit behave', () => {
  assert.deepEqual(search(index, '   '), []);
  assert.deepEqual(search(index, 'zzz 醋'), [], 'Terms absent from the corpus return nothing');
  assert.ok(search(index, '光', { limit: 1 }).length <= 1);
  assert.deepEqual(search(buildIndex([]), 'x'), []);
});

test('snippets are bounded and mark truncation', () => {
  const long = buildIndex([{ id: 'l', projectId: 'p', start: 0, text: '前'.repeat(80) + '关键词' + '后'.repeat(80) }]);
  const [hit] = search(long, '关键词');
  assert.ok(hit.snippet.length <= 80);
  assert.match(hit.snippet, /^…/);
  assert.match(hit.snippet, /…$/);
});

test('library search scopes the candidates before the 30-result limit and counts cues in scope', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const librarySearch = source.slice(source.indexOf('function libraryIndex('), source.indexOf('function setActiveProject('));
  const competing = Array.from({ length: 31 }, (_, id) => ({ id, start: id, text: 'orchid' }));
  const target = {
    id: 'target', title: 'Target', segments: [
      { id: 'hit', start: 12, text: 'orchid with more words in this cue' },
      { id: 'miss', start: 16, text: 'unrelated' },
      { id: 'empty', start: 20, text: '' }
    ]
  };
  let builds = 0;
  const context = vm.createContext({
    libraryRevision: 0, searchIndexCache: null,
    projects: [{ id: 'other', title: 'Other', segments: competing }, target, { id: 'empty', segments: [] }],
    buildIndex: items => { builds++; return buildIndex(items); }, bm25Search: search
  });
  const searchLibrary = vm.runInContext(librarySearch + '\nsearchLibrary', context);
  const all = searchLibrary('orchid');
  assert.equal(all.results.length, 30);
  assert.equal(all.cues, 33);
  assert.ok(all.results.every(hit => hit.projectId === 'other'));
  const scoped = searchLibrary('orchid', 'target');
  assert.equal(scoped.cues, 2);
  assert.deepEqual(scoped.results.map(({ id, projectId, start }) => ({ id, projectId, start })), [
    { id: 'hit', projectId: 'target', start: 12 }
  ]);
  assert.equal(searchLibrary('unrelated', 'target').results[0].id, 'miss');
  assert.equal(searchLibrary('orchid', 'other').results.length, 30);
  assert.equal(searchLibrary('orchid', 'other').cues, 31);
  for (const id of ['missing', '', null]) {
    const missing = searchLibrary('orchid', id);
    assert.equal(missing.cues, 0);
    assert.equal(missing.results.length, 0);
  }
  assert.equal(builds, 3);
  assert.equal(searchLibrary('orchid', 'empty').cues, 0);
  assert.equal(searchLibrary('unrelated').results[0].id, 'miss');

  target.segments.push({ id: 'new', start: 24, text: 'fresh' });
  ++context.libraryRevision;
  assert.equal(searchLibrary('fresh', 'target').cues, 3);
  assert.equal(searchLibrary('fresh', 'target').results[0].id, 'new');
  assert.equal(searchLibrary('fresh').results[0].id, 'new');
});

function rendererSearch() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const librarySearch = source.slice(source.indexOf('let librarySearchTimer'), source.indexOf('async function openCollectionManager('));
  function element(tag, className, text) {
    return {
      tag, className, text, value: '', children: [], handlers: {},
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children.push(...children); },
      addEventListener(event, handler) { this.handlers[event] = handler; },
      focus() { this.focused = true; }
    };
  }
  const nodes = new Map(
    ['library-query', 'library-results', 'search-scope', 'search-open', 'search-close'].map(id => [id, element(id)])
  );
  const $ = id => nodes.get(id);
  const calls = [];
  let route = 'search';
  let timer;
  const context = vm.createContext({
    $, element, activePage: 'search', pageRouter: { current: () => ({ page: route }) },
    gotoPage: page => { route = page; },
    projects: new Map([['target', { id: 'target', title: 'Target' }]]),
    setTimeout: callback => (timer = callback), clearTimeout: () => { timer = undefined; },
    errorText: (error, fallback) => error.message || fallback, clockText: String,
    backend: {
      searchLibrary: (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject }))
    }
  });
  vm.runInContext(librarySearch, context);
  context.prepareSearch();
  return {
    $, calls, context, run: context.runLibrarySearch,
    navigate: page => { route = page; },
    flush: () => timer(),
    text: () => $('library-results').children[0]?.text
  };
}

test('renderer sends the selected scope and ignores an older response for the same query', async () => {
  const view = rendererSearch();
  view.$('library-query').value = 'orchid';
  const older = view.run();
  view.$('search-scope').value = 'target';
  const newer = view.run();
  assert.deepEqual(view.calls.map(call => call.args), [['orchid'], ['orchid', 'target']]);
  view.calls[1].resolve({
    results: [{ projectId: 'target', projectTitle: 'Target', start: 12, score: 1, snippet: '目标字幕' }]
  });
  await newer;
  view.calls[0].reject(new Error('过期错误'));
  await older;
  assert.equal(view.$('library-results').children[0].children[1].text, '目标字幕');
});

test('renderer invalidates work during debounce and navigation and distinguishes errors from empty results', async () => {
  const view = rendererSearch();
  const query = view.$('library-query');
  query.value = 'orchid';
  const older = view.run();
  query.value = 'changed';
  query.handlers.input();
  query.value = 'orchid';
  query.handlers.input();
  view.calls[0].resolve({ results: [] });
  await older;
  assert.match(view.text(), /正在搜索/);

  const current = view.flush();
  view.calls[1].reject(new Error('后台超时'));
  await current;
  assert.match(view.text(), /搜索失败.*后台超时/);

  const empty = view.run();
  view.calls[2].resolve({ results: [] });
  await empty;
  assert.match(view.text(), /没有找到/);

  const pending = view.run();
  view.navigate('content');
  view.calls[3].reject(new Error('离开后的错误'));
  await pending;
  assert.match(view.text(), /正在搜索/);

  query.handlers.input();
  await view.flush();
  assert.equal(view.calls.length, 4);
  view.navigate('search');
  view.context.prepareSearch();
  assert.match(view.text(), /输入关键词/);
  assert.equal(query.focused, true);
});
