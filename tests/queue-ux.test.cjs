'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM, VirtualConsole } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('index.html');
const sources = ['router.js', 'renderer.js'].map(read);

function project(id, media) {
  return {
    id, media, title: '项目 ' + id, prompt: '', answers: [], learning: {},
    segments: [{ id: 'cue', start: 5, end: 8, text: '保留的字幕' }],
    notes: { text: '保留的笔记', citations: [] }
  };
}

function job(id, status = 'fail', options = {}) {
  return {
    id, projectId: id, projectTitle: '项目 ' + id, kind: 'notes', status,
    payload: { prompt: '总结 ' + id, summary: {} },
    error: status === 'fail' ? '模型错误 ' + id : '',
    ...options
  };
}

function boot(t, { projects = [], list = () => [], retry, phone = false, fetch } = {}) {
  const console = new VirtualConsole();
  const errors = [];
  console.on('jsdomError', error => errors.push(error.message));
  const api = {
    list: async () => ({ projects, collections: [], configured: true }),
    jobList: async () => structuredClone(list()),
    jobRetry: retry,
    watchList: async () => [],
    vaultStatus: async () => ({}),
    feedList: async () => [],
    imageStatus: async () => ({}),
    promptRules: async () => '',
    promptPresets: async () => [],
    onProjects() {},
    onGenerateStream() {}
  };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/#/content',
    virtualConsole: console,
    beforeParse(window) {
      window.matchMedia = () => ({ matches: phone, addEventListener() {} });
      window.ResizeObserver = class { observe() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = () => {};
      window.HTMLMediaElement.prototype.load = () => {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.HTMLElement.prototype.scrollIntoView = function () {};
      window.fetch = fetch;
      window.desk = new Proxy(api, { get: (target, key) => target[key] || (async () => ({})) });
    }
  });
  const { window } = dom;
  const $ = id => window.document.getElementById(id);
  for (const source of sources) {
    const script = window.document.createElement('script');
    script.textContent = source;
    window.document.body.append(script);
  }
  t.after(() => {
    window.close();
    assert.deepEqual(errors, []);
  });
  return { window, $ };
}

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(check(), '界面未更新为预期状态');
}

test('窄屏队列可展开全部任务，按失败筛选并展示类型、原因和实际运行数', async t => {
  const entries = [
    ...Array.from({ length: 28 }, (_, i) => job('fail-' + i)),
    job('running', 'running'),
    job('done', 'ok')
  ];
  const { $ } = boot(t, {
    list: () => entries,
    projects: entries.map(entry => project(entry.projectId)),
    phone: true
  });
  await until(() => !$('queue-card').hidden);
  assert.match($('queue-summary').textContent, /运行中 1 · 共 30 · 完成 1 · 失败 28/);
  assert.equal($('queue-body').hidden, true);
  $('queue-toggle').click();
  assert.equal($('queue-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal($('queue-list').children.length, 30);
  assert.match($('queue-list').children[27].textContent, /生成笔记.*模型错误 fail-27/);
  $('queue-filter-failed').click();
  assert.equal($('queue-list').children.length, 28);
  assert.equal($('queue-filter-failed').getAttribute('aria-pressed'), 'true');
  $('queue-filter-all').click();
  assert.equal($('queue-list').children.length, 30);
});

test('批量取消零提交，确认固定范围，每项回报成功、失败和跳过，旧历史与并发点击不会重复提交', async t => {
  const first = job('first');
  const second = job('second', 'fail', { kind: 'learning', payload: { type: 'mindMap' } });
  const stale = job('stale');
  const historical = job('old-first', 'fail', {
    projectId: first.projectId, projectTitle: first.projectTitle, payload: first.payload
  });
  const ledger = [first, second, stale, historical];
  const projects = ['first', 'second', 'stale', 'new'].map(id => project(id));
  const calls = [];
  let finishFirst;
  const { $, window } = boot(t, {
    projects, list: () => ledger,
    retry: async id => {
      calls.push(id);
      const source = ledger.find(entry => entry.id === id);
      const attempt = { ...source, id: 'retry-' + id, status: 'running' };
      ledger.unshift(attempt);
      if (id === 'second') {
        Object.assign(attempt, { status: 'fail', error: '导图服务拒绝请求' });
        throw new Error('导图服务拒绝请求');
      }
      await new Promise(resolve => { finishFirst = resolve; });
      Object.assign(attempt, { status: 'ok', error: '' });
      return { ...projects[0], notes: { text: '重试生成的新笔记' } };
    }
  });
  await until(() => !$('queue-card').hidden);
  await window.openJobs();
  const history = $('jobs-list').children;
  assert.match(history[3].textContent, /已有后续尝试.*模型错误 old-first/);
  assert.equal(history[3].querySelector('button'), null);
  const oldButton = history[0].querySelector('button');
  $('queue-toggle').click();
  $('queue-retry-all').click();
  assert.equal($('queue-retry-dialog').open, true);
  assert.equal($('queue-retry-items').children.length, 3);
  assert.match($('queue-retry-cost').textContent, /预计重新执行 3 次生成/);
  assert.match($('queue-retry-cost').textContent, /15 个字幕字符/);
  assert.match($('queue-retry-items').textContent, /项目 second · 导图/);
  $('queue-retry-cancel').click();
  assert.deepEqual(calls, []);

  $('queue-retry-all').click();
  ledger.unshift(job('new'), { ...stale, id: 'newer-stale-success', status: 'ok', error: '' });
  const submit = () => $('queue-retry-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  submit();
  submit();
  oldButton.click();
  await until(() => typeof finishFirst === 'function' && /运行中 1/.test($('queue-summary').textContent));
  assert.deepEqual(calls, ['first']);
  finishFirst();
  await until(() => /3\/3 项 · 成功 1 · 失败 1 · 跳过 1/.test($('queue-result-summary').textContent));
  assert.deepEqual(calls, ['first', 'second']);
  assert.deepEqual([...$('queue-result-list').children].map(row => row.textContent), [
    '成功 · 项目 first · 生成笔记', '失败 · 项目 second · 导图 · 导图服务拒绝请求',
    '跳过 · 项目 stale · 生成笔记 · 已有后续尝试'
  ]);
  await window.openJobs();
  assert.equal([...history].filter(row => row.textContent.includes('项目 second') && row.querySelector('button')).length, 1);
  assert.match(window.document.body.textContent, /重试生成的新笔记/);
});

test('读取队列出错后显示真实原因，刷新恢复任务和重试入口', async t => {
  let unavailable = true;
  const { $ } = boot(t, {
    projects: [project('a')],
    list: () => {
      if (unavailable) throw new Error('无法连接任务服务');
      return [job('a')];
    }
  });
  await until(() => !$('queue-load-error').hidden);
  assert.match($('queue-load-message').textContent, /无法连接任务服务/);
  unavailable = false;
  $('queue-refresh').click();
  await until(() => $('queue-load-error').hidden);
  assert.equal($('queue-list').children.length, 1);
  assert.equal($('queue-retry-all').disabled, false);
});

for (const type of ['edit', 'notes']) {
  test(`本地 ${type} 任务占用和释放后，队列与历史按原滚动位置更新重试入口`, async t => {
    const entries = [job('a')];
    let requests = 0;
    const { $, window } = boot(t, {
      projects: [project('a')],
      list: () => { requests += 1; return entries; }
    });
    await until(() => !$('queue-card').hidden);
    window.gotoPage('history');
    const queue = $('queue-list');
    const history = $('jobs-list');
    await until(() => !$('page-history').hidden && history.querySelector('button'));
    $('queue-toggle').click();
    const queueBody = $('queue-body');
    queueBody.scrollTop = 40;
    history.scrollTop = 70;
    const before = requests;
    let finish;
    const pending = window.projectJob('a', type, () => new Promise(resolve => { finish = resolve; }));
    try {
      assert.match(queue.textContent, /项目正在处理/);
      assert.match(history.textContent, /项目正在处理/);
      assert.equal(queue.querySelector('.primary'), null);
      assert.equal(history.querySelector('button'), null);
      assert.equal($('queue-retry-all').hidden, true);
    } finally {
      finish();
      await pending;
    }
    const retry = queue.querySelector('.primary');
    assert.equal(retry?.textContent, '重试');
    assert.equal(history.querySelector('button')?.textContent, '重试');
    assert.equal($('queue-retry-all').hidden, false);
    assert.doesNotMatch(queue.textContent, /项目正在处理/);
    assert.doesNotMatch(history.textContent, /项目正在处理/);
    assert.equal(queueBody.scrollTop, 40);
    assert.equal(history.scrollTop, 70);
    assert.equal(requests - before, type === 'notes' ? 2 : 0);
    await window.renderQueue();
    assert.equal(queue.querySelector('.primary'), retry);
  });
}

test('切换媒体后忽略旧播放请求的失败，当前媒体的播放失败仍可恢复', async t => {
  const { $, window } = boot(t, {
    projects: [project('a', '/media/library/a'), project('b', '/media/library/b')]
  });
  const media = $('media');
  await until(() => media.getAttribute('src') === '/media/library/a');
  let rejectPlay;
  media.play = () => new Promise((_resolve, reject) => { rejectPlay = reject; });
  const unsupported = new window.DOMException('No supported streams', 'NotSupportedError');
  const oldPlayback = window.togglePlayback();
  window.selectProject('b');
  media.dispatchEvent(new window.Event('loadedmetadata'));
  rejectPlay(unsupported);
  await oldPlayback;
  assert.equal(media.getAttribute('src'), '/media/library/b');
  assert.equal($('play-toggle').disabled, false);
  assert.equal($('media-placeholder-actions').hidden, true);

  const currentPlayback = window.togglePlayback();
  rejectPlay(unsupported);
  await currentPlayback;
  assert.equal($('play-toggle').disabled, true);
  assert.equal($('media-placeholder-actions').hidden, false);
  assert.match($('media-placeholder-title').textContent, /格式或编码不受支持/);
});

test('区分无媒体、损坏、格式和网络，字幕仍可定位，重新导入打开新建页并保留原项目', async t => {
  const projects = [project('missing'), project('failed', '/media/library/failed')];
  let fetchResult = { ok: true, status: 200 };
  const { $, window } = boot(t, { projects, fetch: async () => fetchResult });
  await until(() => $('media-placeholder-title').textContent === '暂无媒体' && !$('media-placeholder-actions').hidden);
  assert.match($('media-placeholder-hint').textContent, /字幕和笔记仍可使用/);
  $('media-go-subtitles').click();
  assert.equal(window.document.activeElement, $('transcript-heading'));
  const media = $('media');
  Object.defineProperty(media, 'error', { configurable: true, writable: true, value: null });
  for (const [code, expected] of [[3, /可能已损坏/], [4, /格式或编码不受支持/], [2, /网络问题/]]) {
    media.error = null;
    window.selectProject('missing');
    window.selectProject('failed');
    media.error = { code };
    media.dispatchEvent(new window.Event('error'));
    assert.match($('media-placeholder-title').textContent, expected);
    assert.equal($('play-toggle').disabled, true);
    assert.equal($('media-placeholder-actions').hidden, false);
    window.seekTo(6);
    assert.match($('media-time').textContent, /^00:06/);
    assert.match($('segments').querySelector('.active').textContent, /保留的字幕/);
  }
  fetchResult = { ok: false, status: 404 };
  window.selectProject('missing');
  window.selectProject('failed');
  media.error = { code: 4 };
  media.dispatchEvent(new window.Event('error'));
  await until(() => $('media-placeholder-title').textContent === '找不到媒体文件');
  $('media-reimport').click();
  await until(() => !$('page-new').hidden);
  $('new-close').click();
  await until(() => !$('page-content').hidden);
  assert.match($('segments').textContent, /保留的字幕/);
  assert.match(window.document.body.textContent, /保留的笔记/);
});
