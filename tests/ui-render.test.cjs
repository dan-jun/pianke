const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const rendererSource = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');

// 在 jsdom 里把 index.html + renderer.js 真跑一遍。
// 这台机器/CI 起不了 Electron GUI（Chromium 的单实例管道被拒），
// 所以「界面到底渲不渲得出来」只能这样验——它抓的是 element()/append/DOM id 这类真实错误。
function bootDom(overrides = {}) {
  const virtualConsole = new VirtualConsole(); // 静默：media 的 pause/load 在 jsdom 里本来就没实现
  const stub = {
    list: async () => ({ projects: [], collections: [], model: {} }),
    collections: async () => [],
    modelStatus: async () => ({ configured: false }),
    jobList: async () => [],
    exportList: async () => [],
    usageSummary: async () => ({
      thisMonth: { input: 0, output: 0, calls: 0 },
      all: { input: 0, output: 0, calls: 0 },
      models: [], recent: [],
      prices: { input: 0, output: 0 },
      monthEstimate: null, allEstimate: null
    }),
    baiduStatus: async () => ({
      hasApp: false, appKey: '', hasToken: false, authorized: false,
      expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true
    }),
    ...overrides
  };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole,
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      // jsdom 没实现这些；renderer 在切项目时会碰它们。
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      window.desk = new Proxy(stub, {
        get: (target, key) => (key in target ? target[key] : async () => ({}))
      });
    }
  });
  const script = dom.window.document.createElement('script');
  script.textContent = rendererSource;
  dom.window.document.body.append(script);
  return dom;
}

function makeProject(count) {
  return {
    id: 'p-test',
    title: '长课程',
    prompt: '',
    answers: [],
    learning: {},
    segments: Array.from({ length: count }, (_, index) => ({
      id: 'seg-' + index,
      start: index * 2,
      end: index * 2 + 2,
      text: '第 ' + (index + 1) + ' 句字幕',
      marked: false
    }))
  };
}

test('页面能在 jsdom 里加载，关键渲染函数都在', () => {
  const { window } = bootDom();
  for (const name of ['renderUsagePage', 'renderBaiduSettings', 'refreshBaiduHint',
    'renderSegments', 'segmentPager', 'gotoSegmentIndex', 'renderBaiduBrowser', 'loadBaiduDir']) {
    assert.equal(typeof window[name], 'function', name + ' 没定义');
  }
});

test('用量页渲染出 8 张 token 卡，没填单价就不编金额', async () => {
  const { window } = bootDom({
    usageSummary: async () => ({
      thisMonth: { input: 123456, output: 7890, calls: 12 },
      all: { input: 999999, output: 55555, calls: 40 },
      models: [{ model: 'deepseek-flash', input: 100000, output: 5000, calls: 10, estimate: null }],
      recent: [], prices: { input: 0, output: 0 },
      monthEstimate: null, allEstimate: null
    })
  });
  await window.renderUsagePage();
  const cards = window.document.querySelectorAll('#usage-token-stats .stat-card');
  assert.equal(cards.length, 8, '应有 8 张用量卡');
  const labels = [...window.document.querySelectorAll('#usage-token-stats .stat-label')].map(node => node.textContent);
  assert.ok(labels.includes('本月输入'), labels.join('/'));
  // 123456 token 用「万」显示，别铺一串数字
  assert.match(window.document.getElementById('usage-token-stats').textContent, /12\.3 万/);
  assert.match(window.document.getElementById('usage-price-status').textContent, /只显示 token/);
  // 模型行要有
  assert.match(window.document.getElementById('usage-models').textContent, /deepseek-flash/);
});

test('填了单价才算钱，并且标成估算', async () => {
  const { window } = bootDom({
    usageSummary: async () => ({
      thisMonth: { input: 1000000, output: 500000, calls: 3 },
      all: { input: 1000000, output: 500000, calls: 3 },
      models: [], recent: [],
      prices: { input: 2, output: 8 },
      monthEstimate: 6, allEstimate: 6
    })
  });
  await window.renderUsagePage();
  assert.match(window.document.getElementById('usage-price-status').textContent, /元每百万 token 估算/);
  assert.match(window.document.getElementById('usage-token-stats').textContent, /¥6\.00/);
  assert.equal(window.document.getElementById('usage-price-input').value, '2');
});

test('百度未授权时：设置页给出明确状态、新建页的浏览按钮是灰的', async () => {
  const { window } = bootDom();
  await window.renderBaiduSettings();
  assert.match(window.document.getElementById('baidu-status').textContent, /还没填应用信息/);
  await window.refreshBaiduHint();
  assert.equal(window.document.getElementById('baidu-browse').disabled, true, '没授权不该能点浏览');
  assert.match(window.document.getElementById('baidu-hint').textContent, /设置 → 百度网盘/);
});

test('百度已授权时浏览按钮点亮，提示改成可以挑文件', async () => {
  const { window } = bootDom({
    baiduStatus: async () => ({
      hasApp: true, appKey: 'ak', hasToken: true, authorized: true,
      expiresAt: Date.now() + 86400000, expiring: false, uid: 1, encryptionAvailable: true
    })
  });
  await window.refreshBaiduHint();
  assert.equal(window.document.getElementById('baidu-browse').disabled, false);
  assert.match(window.document.getElementById('baidu-hint').textContent, /已授权/);
});

test('百度目录：目录能点进去、视频和字幕能勾、其他类型禁用', async () => {
  const { window } = bootDom({
    baiduList: async () => ({
      dir: '/课程',
      entries: [
        { fsid: 1, name: '第01讲.mp4', isDir: false, size: 1048576, modifiedAt: 0, path: '' },
        { fsid: 2, name: '第01讲.srt', isDir: false, size: 2048, modifiedAt: 0, path: '' },
        { fsid: 3, name: '课件', isDir: true, size: 0, modifiedAt: 0, path: '/课程/课件' },
        { fsid: 4, name: 'readme.txt', isDir: false, size: 10, modifiedAt: 0, path: '' }
      ]
    })
  });
  await window.loadBaiduDir('/课程');
  const rows = window.document.querySelectorAll('#baidu-list .library-row');
  assert.equal(rows.length, 4);
  const text = window.document.getElementById('baidu-list').textContent;
  assert.match(text, /第01讲\.mp4/);
  assert.match(text, /1 MB/, '大小要显示成人能读的');
  assert.equal(window.document.getElementById('baidu-path').textContent, '/课程');
  // 目录和视频/字幕都有可勾选的 checkbox；txt 行禁用
  const boxes = [...window.document.querySelectorAll('#baidu-list input[type="checkbox"]')];
  assert.equal(boxes.length, 4, '目录与三个文件都有 checkbox');
  assert.equal(boxes[2].disabled, false, '目录可以直接勾选');
  assert.equal(boxes[3].disabled, true, 'txt 不支持，要禁用');
  // 勾一个视频，导入按钮就变成「导入选中的（1 个）」
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  assert.match(window.document.getElementById('baidu-import').textContent, /导入选中的（1 个）/);
});

test('长字幕分页：700 句只渲染 300 行，翻页能到第二页，跳转会到对应页', () => {
  const { window } = bootDom();
  window.storeProject(makeProject(700));
  window.selectProject('p-test');
  window.renderSegments();
  const host = window.document.getElementById('segments');
  assert.equal(host.querySelectorAll('.segment').length, 300, '一页只该建 300 行 DOM');
  assert.ok(host.querySelector('.segment-pager'), '超过一页要有翻页条');
  assert.match(host.querySelector('.segment-pager-text').textContent, /第 1\/3 页/);

  // 点下一页
  const next = [...host.querySelectorAll('.segment-pager .button')].find(button => button.textContent === '下一页');
  next.click();
  assert.equal(host.querySelectorAll('.segment').length, 300);
  assert.match(host.querySelector('.segment-pager-text').textContent, /第 2\/3 页/);
  assert.match(host.textContent, /第 301 句字幕/, '第二页第一行应该是第 301 句');

  // 跳到第 650 句 → 第 3 页
  const moved = window.gotoSegmentIndex(650);
  assert.equal(moved, true);
  assert.match(host.querySelector('.segment-pager-text').textContent, /第 3\/3 页/);
  assert.match(host.textContent, /第 601 句字幕/);
});

test('短字幕不加翻页条（5 句不该被分页）', () => {
  const { window } = bootDom();
  window.storeProject(makeProject(5));
  window.selectProject('p-test');
  window.renderSegments();
  const host = window.document.getElementById('segments');
  assert.equal(host.querySelectorAll('.segment').length, 5);
  assert.equal(host.querySelector('.segment-pager'), null);
});

test('脚本视图封顶 300 句，并说明超出的部分去哪改', () => {
  const { window } = bootDom();
  const project = makeProject(700);
  const host = window.document.createElement('div');
  window.renderScriptRows(project, host);
  assert.equal(host.querySelectorAll('.script-row').length, 300, '脚本视图每行带 input，更吃内存');
  assert.match(host.textContent, /共 700 句/);
  assert.match(host.textContent, /字幕工作室/);
});

// ===== 思维导图（2026-11-30 重做）=====
// 旧实现是一棵裸 <details>，零样式；新实现要有中心主题、带色的分支、折叠和跳转芯片。
function mindProject() {
  const project = makeProject(6);
  project.learning = {
    mindMap: {
      title: '矩阵乘法',
      citations: ['seg-0'],
      children: [
        { title: '定义', citations: ['seg-1'], children: [
          { title: '行乘列', citations: ['seg-2'], children: [] }
        ] },
        { title: '应用', citations: [], children: [] }
      ]
    }
  };
  return project;
}




test('导图能导出成 Markdown 大纲（前 6 层标题、再深用列表）', () => {
  const { window } = bootDom();
  const root = {
    title: '冒泡排序',
    citations: [],
    children: [
      { title: '核心定义', citations: [], children: [
        { title: '相邻比较逆序交换', citations: [], children: [] }
      ] },
      { title: '复杂度', citations: [], children: [] }
    ]
  };
  const md = window.mindMapMarkdown(root);
  assert.match(md, /^# 冒泡排序/);
  assert.match(md, /## 核心定义/);
  assert.match(md, /### 相邻比较逆序交换/);
  assert.match(md, /## 复杂度/);
  // 不该有连续三个空行
  assert.doesNotMatch(md, /\n{3,}/);

  // 很深的层级改用列表，避免 ####### 被当成正文
  let deep = { title: '第 8 层', citations: [], children: [] };
  for (let i = 0; i < 8; i += 1) deep = { title: 'L' + (8 - i), citations: [], children: [deep] };
  const deepMd = window.mindMapMarkdown({ title: '根', citations: [], children: [deep] });
  assert.match(deepMd, /^ {2,}- /m, '第六层往后要用缩进列表');
  assert.doesNotMatch(deepMd, /#######/);
});

test('导图工具栏有「复制大纲」按钮', () => {
  const { window } = bootDom();
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  window.document.body.append(panel);
  const labels = [...panel.querySelectorAll('.mindmap-bar .button')].map(b => b.textContent);
  assert.ok(labels.includes('复制大纲'), '工具栏应有复制大纲：' + labels.join('/'));
});

// 存量问题：用户那张已生成的坏导图不会自己变好，界面要告诉他并给出口
test('导图像讲述流水账时给出提示和「重新生成」入口', () => {
  const { window } = bootDom();
  const project = makeProject(6);
  project.learning = { mindMap: {
    title: '冒泡排序', citations: ['seg-0'],
    children: [
      { title: '基本概念', citations: ['seg-1'], children: [
        { title: '直到排序完成', citations: ['seg-2'], children: [] }
      ] },
      { title: '命名与比喻', citations: [], children: [
        { title: '如水泡逐渐上升', citations: [], children: [] },
        { title: '因此得名冒泡排序', citations: [], children: [] }
      ] }
    ]
  } };
  const panel = window.renderMindMap(project, project.learning.mindMap);
  const warn = panel.querySelector('.mindmap-warn');
  assert.ok(warn, '应该提示内容质量偏低');
  assert.match(warn.textContent, /讲述顺序|知识密度/);
  assert.ok([...warn.querySelectorAll('.button')].some(b => b.textContent === '重新生成'));
});

test('老老实实按知识维度写的导图不弹提示', () => {
  const { window } = bootDom();
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  assert.equal(panel.querySelector('.mindmap-warn'), null, '好导图不该被误报');
});

test('导图提示词里带了正例（照粒度写比堆规则管用）', () => {
  // specs 是模块内部结构，不为了测试导出它；直接查源码里那段提示词。
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'learning.cjs'), 'utf8');
  const block = /mindMap: \{[\s\S]*?root: 'mindMap'/.exec(src)?.[0] || '';
  assert.ok(block, '没找到 mindMap 的规格定义');
  assert.match(block, /【示例】/, '提示词应含示例段');
  assert.match(block, /"title":"时间复杂度"/, '示例里要有知识维度命名的示范');
  assert.match(block, /禁止按讲述顺序分/, '要保留最关键的禁令');
});

// 双击改名：AI 生成的图不可能次次都对，得让用户就地能修


// ===== 两个引擎 + 布局切换（2026-11-30 用户选定 A+B）=====
test('导图工具栏有两种布局可选，默认单侧展开', () => {
  const { window } = bootDom();
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  window.document.body.append(panel);
  const items = [...panel.querySelectorAll('.mindmap-switch-item')];
  assert.deepEqual(items.map(b => b.textContent), ['左右脑图', '单侧展开']);
  const active = items.find(b => b.classList.contains('active'));
  assert.ok(active, '要有一个是选中态');
  assert.equal(active.dataset.layout, 'jsmind', '没有记录时默认单侧展开（左右脑图在窄栏会出界）');
  assert.equal(active.getAttribute('aria-pressed'), 'true');
});

test('点「单侧展开」会切过去并记住选择', async () => {
  const { window } = bootDom();
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  window.document.body.append(panel);

  const target = [...panel.querySelectorAll('.mindmap-switch-item')].find(b => b.dataset.layout === 'jsmind');
  target.click();
  assert.ok(target.classList.contains('active'), '点了要变选中');
  assert.equal(panel.querySelector('.mindmap-switch-item[data-layout="elixir"]').classList.contains('active'), false);
  assert.equal(window.localStorage.getItem('pianke:mindmap-layout'), 'jsmind', '选择要记住');
  // dataset.layout 在挂载那一拍才写，等它一下
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(panel.querySelector('.mindmap-stage').dataset.layout, 'jsmind');
});

test('有记录时按记录恢复，不是每次都回默认', () => {
  const { window } = bootDom();
  window.localStorage.setItem('pianke:mindmap-layout', 'jsmind');
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  assert.equal(panel.querySelector('.mindmap-switch-item.active').dataset.layout, 'jsmind');
});

test('引擎没加载起来时给一句人话，不是白屏', async () => {
  const { window } = bootDom();
  const project = mindProject();
  const panel = window.renderMindMap(project, project.learning.mindMap);
  window.document.body.append(panel);
  // jsdom 里没引入第三方引擎，挂载后会走到「没加载起来」那支
  await new Promise(resolve => setTimeout(resolve, 50));
  const stage = panel.querySelector('.mindmap-stage');
  assert.match(stage.textContent, /没加载起来|渲染失败/, '要有可读的提示：' + stage.textContent);
});

test('在线导入进度实时更新状态栏与按钮，完成、失败或取消后复位', async () => {
  let emitOnline = () => {};
  let pendingResolve = null;
  let pendingReject = null;
  let cancelCount = 0;
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new window.Event('close'));
      };
      const stub = {
        list: async () => ({ projects: [], collections: [], model: {} }),
        collections: async () => [],
        modelStatus: async () => ({ configured: false }),
        jobList: async () => [],
        exportList: async () => [],
        usageSummary: async () => ({ thisMonth: { input: 0, output: 0, calls: 0 }, all: { input: 0, output: 0, calls: 0 }, models: [], recent: [], prices: { input: 0, output: 0 }, monthEstimate: null, allEstimate: null }),
        baiduStatus: async () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
        onOnlineProgress: cb => { emitOnline = cb; return () => {}; },
        importOnline: () => new Promise((resolve, reject) => { pendingResolve = resolve; pendingReject = reject; }),
        cancelOnline: async () => { cancelCount += 1; pendingReject?.(new Error('已取消在线导入。')); return true; }
      };
      window.desk = new Proxy(stub, { get: (target, key) => (key in target ? target[key] : async () => ({})) });
    }
  });
  const script = dom.window.document.createElement('script');
  script.textContent = rendererSource;
  dom.window.document.body.append(script);
  await new Promise(resolve => setTimeout(resolve, 20));

  const { document } = dom.window;
  const saveState = document.getElementById('save-state');
  const applyEdit = document.getElementById('apply-edit');
  const editForm = document.getElementById('edit-form');

  // 非进度探针包（如 full-surface 的 surfaceToken）在空闲时不应污染状态栏
  emitOnline({ surfaceToken: 'surface-probe-event', sequence: 1 });
  assert.equal(saveState.classList.contains('is-working'), false);

  // 1) 对话框导入：进度 -> 合并 -> 失败复位
  document.getElementById('import-online').click();
  document.querySelector('#edit-fields input').value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(saveState.classList.contains('is-working'), true);
  assert.match(saveState.lastElementChild.textContent, /连接并解析|下载/);
  assert.equal(applyEdit.disabled, true);

  emitOnline({ stage: 'downloading', percent: 42, speedText: '2.5 MB/s' });
  assert.equal(saveState.lastElementChild.textContent, '正在下载 42% · 2.5 MB/s');
  assert.equal(applyEdit.textContent, '正在下载 42% · 2.5 MB/s');

  emitOnline({ stage: 'postprocessing', postprocessor: 'Merger' });
  assert.equal(saveState.lastElementChild.textContent, '正在合并音视频…');
  assert.equal(applyEdit.textContent, '正在合并音视频…');

  pendingReject(new Error('下载失败'));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(saveState.classList.contains('is-working'), false);
  assert.equal(saveState.lastElementChild.textContent, '本地工作区');
  assert.equal(applyEdit.disabled, false);
  assert.equal(applyEdit.textContent, '下载并导入');

  // 2) 对话框取消：触发 cancelOnline 并复位
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  emitOnline({ stage: 'downloading', percent: 15, speedText: '800 KB/s' });
  assert.equal(applyEdit.textContent, '正在下载 15% · 800 KB/s');
  document.getElementById('edit-dialog').close();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(cancelCount, 1);
  assert.equal(saveState.classList.contains('is-working'), false);
  assert.equal(applyEdit.textContent, '下载并导入');
  assert.equal(applyEdit.disabled, false);

  // 3) 首页表单导入：进度 -> 成功复位
  const heroInput = document.getElementById('hero-url');
  const heroBtn = document.querySelector('#hero-import button[type="submit"]');
  heroInput.value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  document.getElementById('hero-import').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  emitOnline({ stage: 'downloading', percent: 88, speedText: '5.1 MB/s' });
  assert.equal(saveState.lastElementChild.textContent, '正在下载 88% · 5.1 MB/s');
  assert.equal(heroBtn.textContent, '正在下载 88% · 5.1 MB/s');
  assert.equal(heroBtn.disabled, true);
  pendingResolve({ id: 'p-online', title: '测试在线视频', media: 'pianke-media://library/p-online', segments: [], prompt: '', answers: [], learning: {} });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(saveState.classList.contains('is-working'), false);
  assert.equal(saveState.lastElementChild.textContent, '已保存在本机');
  assert.equal(heroBtn.textContent, '开始总结');
  assert.equal(heroBtn.disabled, false);

  // 4) 异步取消与跨对话框隔离：
  //    a) 取消弹窗后、底层 importOnline 尚未 reject 前打开其他弹窗，不应污染新弹窗或触发错误文本
  //    b) 首页导入期间打开并关闭其他 edit-dialog，不应误触发 cancelOnline
  let delayedReject = null;
  let delayedCancelCalls = 0;
  dom.window.desk.importOnline = () => new Promise((_resolve, reject) => { delayedReject = reject; });
  dom.window.desk.cancelOnline = async () => { delayedCancelCalls += 1; return true; };

  document.getElementById('import-online').click();
  document.querySelector('#edit-fields input').value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  emitOnline({ stage: 'downloading', percent: 55, speedText: '1.2 MB/s' });
  document.getElementById('edit-dialog').close();
  assert.equal(delayedCancelCalls, 1);
  assert.equal(saveState.lastElementChild.textContent, '正在取消导入…');
  assert.equal(applyEdit.textContent, '下载并导入');
  assert.equal(applyEdit.disabled, false);

  // 在旧请求尚未 reject 时打开「新建合集」弹窗
  document.getElementById('collection-create').click();
  assert.equal(applyEdit.textContent, '创建');
  delayedReject(new Error('已取消在线导入。'));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(applyEdit.textContent, '创建', '旧取消请求落地不得覆盖新弹窗按钮文案');
  assert.equal(document.getElementById('edit-error').textContent, '', '旧取消请求不得把错误写进新弹窗');
  assert.equal(saveState.classList.contains('is-working'), false);
  document.getElementById('edit-dialog').close();

  // b) 首页导入期间打开并关闭「新建合集」弹窗，不得误取消正在进行的首页导入
  let heroReject = null;
  dom.window.desk.importOnline = () => new Promise((_resolve, reject) => { heroReject = reject; });
  heroInput.value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  document.getElementById('hero-import').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  emitOnline({ stage: 'downloading', percent: 25, speedText: '1.0 MB/s' });
  document.getElementById('collection-create').click();
  document.getElementById('edit-dialog').close();
  assert.equal(delayedCancelCalls, 1, '关闭无关弹窗不应触发 cancelOnline');
  assert.equal(heroBtn.textContent, '正在下载 25% · 1.0 MB/s');
  heroReject(new Error('测试收尾'));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(heroBtn.textContent, '开始总结');
  assert.equal(heroBtn.disabled, false);
  dom.window.close();
});

test('B站多P/合集探测：三入口统一触发勾选弹窗、全选反选、1..50校验、分集进度、自动建合集与取消保留', async () => {
  let emitOnline = () => {};
  const probeCalls = [];
  const singleCalls = [];
  const batchCalls = [];
  let cancelCount = 0;
  let batchDeferred = null;

  const makeEntries = count => Array.from({ length: count }, (_, i) => ({
    url: `https://www.bilibili.com/video/BV1xx411c7mD/?p=${i + 1}`,
    id: `BV1xx411c7mD_p${i + 1}`,
    title: `P${i + 1}  第${i + 1}节`,
    duration: 125 + i
  }));

  let nextProbeResult = {
    kind: '分P',
    title: '高等数学合集',
    current: 1,
    entries: makeEntries(3)
  };

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new window.Event('close'));
      };
      const stub = {
        list: async () => ({ projects: [], collections: [], model: {} }),
        collections: async () => [],
        modelStatus: async () => ({ configured: false }),
        jobList: async () => [],
        exportList: async () => [],
        usageSummary: async () => ({ thisMonth: { input: 0, output: 0, calls: 0 }, all: { input: 0, output: 0, calls: 0 }, models: [], recent: [], prices: { input: 0, output: 0 }, monthEstimate: null, allEstimate: null }),
        baiduStatus: async () => ({ hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true }),
        onOnlineProgress: cb => { emitOnline = cb; return () => {}; },
        probeOnline: async url => { probeCalls.push(url); return nextProbeResult; },
        importOnline: async url => {
          singleCalls.push(url);
          return { id: 'single-1', title: '单集视频', media: 'pianke-media://library/single-1', segments: [], prompt: '', answers: [], learning: {} };
        },
        importOnlineBatch: payload => {
          batchCalls.push(payload);
          return new Promise((resolve, reject) => {
            batchDeferred = { resolve, reject };
          });
        },
        cancelOnline: async () => { cancelCount += 1; return true; }
      };
      window.desk = new Proxy(stub, { get: (target, key) => (key in target ? target[key] : async () => ({})) });
    }
  });
  const script = dom.window.document.createElement('script');
  script.textContent = rendererSource;
  dom.window.document.body.append(script);
  await new Promise(resolve => setTimeout(resolve, 20));

  const { document } = dom.window;
  const editDialog = document.getElementById('edit-dialog');
  const editForm = document.getElementById('edit-form');
  const editError = document.getElementById('edit-error');
  const applyEdit = document.getElementById('apply-edit');
  const saveState = document.getElementById('save-state');

  // 1) 弹窗入口命中多P：打开选集清单，默认勾选 current(1)，显示时长与「当前」徽章
  document.getElementById('import-online').click();
  document.querySelector('#edit-fields input').value = 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2';
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 15));

  assert.equal(editDialog.open, true);
  assert.equal(document.getElementById('edit-heading').textContent, '分P选集导入');
  const checkboxes = [...document.querySelectorAll('.online-collection-row input[type="checkbox"]')];
  assert.equal(checkboxes.length, 3);
  assert.deepEqual(checkboxes.map(box => box.checked), [false, true, false]);
  assert.match(document.querySelector('.online-collection-list').textContent, /P2\s+第2节/);
  assert.match(document.querySelector('.online-collection-list').textContent, /02:05/);
  assert.match(document.querySelector('.online-collection-list').textContent, /当前/);

  // 2) 全选 / 反选 / 0 选校验
  const [selectAllBtn, invertBtn] = [...document.querySelectorAll('.online-collection-actions button')];
  selectAllBtn.click();
  assert.deepEqual(checkboxes.map(box => box.checked), [true, true, true]);
  assert.equal(applyEdit.textContent, '导入选中的（3 集）');
  invertBtn.click();
  assert.deepEqual(checkboxes.map(box => box.checked), [false, false, false]);
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(editError.textContent, /请至少选择 1 集/);
  assert.equal(batchCalls.length, 0);

  // 3) 勾选前两集并提交：实时显示「第 k/N 集 · ...」，完成后更新项目与合集筛选器
  checkboxes[0].checked = true;
  checkboxes[1].checked = true;
  checkboxes[0].dispatchEvent(new dom.window.Event('change'));
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].collectionTitle, '高等数学合集');
  assert.equal(batchCalls[0].items.length, 2);

  emitOnline({ index: 1, total: 2, title: 'P1  第1节', stage: 'downloading', percent: 45, speedText: '1.5 MB/s' });
  assert.equal(saveState.lastElementChild.textContent, '第 1/2 集 · 正在下载 45% · 1.5 MB/s');
  assert.equal(applyEdit.textContent, '第 1/2 集 · 正在下载 45% · 1.5 MB/s');

  batchDeferred.resolve({
    created: [
      { id: 'bili-p1', title: 'P1', media: 'pianke-media://library/bili-p1', segments: [], prompt: '', answers: [], learning: {} },
      { id: 'bili-p2', title: 'P2', media: 'pianke-media://library/bili-p2', segments: [], prompt: '', answers: [], learning: {} }
    ],
    failed: [],
    cancelled: false,
    collection: { id: 'col-bili', name: '高等数学合集', projectIds: ['bili-p1', 'bili-p2'] }
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, false);
  assert.ok([...document.querySelectorAll('#collection-filter option')].some(opt => opt.textContent === '高等数学合集'));
  assert.ok([...document.querySelectorAll('#rail-collections .rail-collection')].some(btn => btn.textContent.includes('高等数学合集')));

  // 4) 超过 50 集上限校验 + 取消保留已完成项目
  nextProbeResult = { kind: '合集', title: '大合集', current: 0, entries: makeEntries(55) };
  const heroInput = document.getElementById('hero-url');
  heroInput.value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  document.getElementById('hero-import').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, true);
  assert.equal(document.getElementById('edit-heading').textContent, '合集选集导入');
  document.querySelector('.online-collection-actions button').click(); // 全选 55 集
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(editError.textContent, /一次最多导入 50 集/);
  assert.equal(batchCalls.length, 1);

  // 改选 2 集提交后中途取消：保留已完成第 1 集
  const bigBoxes = [...document.querySelectorAll('.online-collection-row input[type="checkbox"]')];
  bigBoxes.forEach((box, idx) => { box.checked = idx < 2; });
  bigBoxes[0].dispatchEvent(new dom.window.Event('change'));
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(batchCalls.length, 2);
  editDialog.close();
  assert.equal(cancelCount, 1);
  batchDeferred.resolve({
    created: [{ id: 'bili-kept', title: '已保留第一集', media: 'pianke-media://library/bili-kept', segments: [], prompt: '', answers: [], learning: {} }],
    failed: [],
    cancelled: true,
    collection: null
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.match(document.getElementById('projects').textContent, /已保留第一集/);

  // 5) 非 B 站链接零探测零弹窗直走 importOnline；单集 B 站链接探测返回 null 同样零额外点击
  const probesBeforeYt = probeCalls.length;
  heroInput.value = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  document.getElementById('hero-import').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(probeCalls.length, probesBeforeYt, '非 B 站链接不应触发 probeOnline');
  assert.equal(singleCalls.length, 1);

  nextProbeResult = null;
  document.getElementById('new-url').value = 'https://www.bilibili.com/video/BV1single0001';
  document.getElementById('new-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(probeCalls.length, probesBeforeYt + 1);
  assert.equal(singleCalls.length, 2);
  assert.equal(editDialog.open, false);

  // 6) 三入口输入框均允许粘贴 B 站带中文标题的分享文案（不因 type="url" 被浏览器原生拦截）
  assert.equal(document.getElementById('hero-url').type, 'text');
  assert.equal(document.getElementById('new-url').type, 'text');
  document.getElementById('import-online').click();
  assert.equal(document.querySelector('#edit-fields input').type, 'text');

  // 7) 探测期间取消弹窗：probeOnline 晚点返回时不得重开选集弹窗
  let lateProbeResolve = null;
  dom.window.desk.probeOnline = () => new Promise(resolve => { lateProbeResolve = resolve; });
  document.querySelector('#edit-fields input').value = '【好课】https://b23.tv/LateProbe。';
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  editDialog.close();
  lateProbeResolve({ kind: '分P', title: '晚到分P', current: 0, entries: makeEntries(2) });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, false, '探测期间取消后不得重开选集弹窗');

  // 8) 批量导入全部失败时保持选集弹窗打开并在 #edit-error 显示原因；部分失败时保留成功集
  dom.window.desk.probeOnline = async () => ({ kind: '分P', title: '失败重试', current: 0, entries: makeEntries(2) });
  document.getElementById('import-online').click();
  document.querySelector('#edit-fields input').value = 'https://www.bilibili.com/video/BV1xx411c7mD';
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, true);
  document.querySelector('.online-collection-actions button').click(); // 全选 2 集
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  batchDeferred.resolve({
    created: [],
    failed: [{ url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1', title: 'P1', reason: '需要大会员' }],
    cancelled: false,
    collection: null
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, true, '全部失败应保持弹窗打开以便改选');
  assert.match(editError.textContent, /需要大会员/);

  // 取消勾掉第 2 集只重试第 1 集 -> 1 成功 1 失败
  editForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  batchDeferred.resolve({
    created: [{ id: 'bili-partial', title: '部分成功集', media: 'pianke-media://library/bili-partial', segments: [], prompt: '', answers: [], learning: {} }],
    failed: [{ url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2', title: 'P2', reason: '网络超时' }],
    cancelled: false,
    collection: null
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(editDialog.open, false);
  assert.match(document.getElementById('projects').textContent, /部分成功集/);

  dom.window.close();
});

test('百度网盘导入传 { files, dir } 并实时显示 onBaiduProgress，结束或取消后复位', async () => {
  let emitBaidu = () => {};
  const importPayloads = [];
  let deferred = null;
  let cancelCalls = 0;

  const { window } = bootDom({
    baiduList: async () => ({
      dir: '/高数课程',
      entries: [
        { fsid: 101, name: '第01讲.mp4', isDir: false, size: 10 * 1024 * 1024, modifiedAt: 0, path: '' },
        { fsid: 102, name: '第01讲.srt', isDir: false, size: 2048, modifiedAt: 0, path: '' }
      ]
    }),
    onBaiduProgress: cb => { emitBaidu = cb; return () => {}; },
    baiduImport: payload => {
      importPayloads.push(payload);
      return new Promise((resolve, reject) => { deferred = { resolve, reject }; });
    },
    baiduCancel: async () => { cancelCalls += 1; return true; }
  });

  const { document } = window;
  // 空闲时收到 full-surface 探针包不应污染状态文本
  emitBaidu({ surfaceToken: 'surface-probe-event', sequence: 1 });
  assert.equal(document.getElementById('baidu-progress').textContent, '');

  await window.loadBaiduDir('/高数课程');
  const boxes = [...document.querySelectorAll('#baidu-list input[type="checkbox"]')];
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));

  document.getElementById('baidu-import').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(importPayloads[0])), {
    files: [{ fsid: 101, name: '第01讲.mp4', isDir: false, path: '/高数课程/第01讲.mp4' }],
    dir: '/高数课程',
    groupByFolder: true
  });
  assert.equal(document.getElementById('baidu-stop').hidden, false);

  emitBaidu({ index: 1, totalFiles: 1, name: '第01讲.mp4', written: 5 * 1024 * 1024, total: 10 * 1024 * 1024 });
  assert.match(document.getElementById('baidu-progress').textContent, /第 1\/1 个 · 第01讲\.mp4 · 50%/);

  deferred.resolve({
    created: [{ id: 'p-bd-1', title: '第01讲', media: 'pianke-media://library/p-bd-1', segments: [], prompt: '', answers: [], learning: {} }],
    failed: []
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('baidu-stop').hidden, true);
  assert.match(document.getElementById('baidu-progress').textContent, /导入了 1 个/);

  // 空闲态再次收到包应忽略
  emitBaidu({ index: 1, totalFiles: 1, name: '旧包.mp4', written: 100, total: 200 });
  assert.doesNotMatch(document.getElementById('baidu-progress').textContent, /旧包\.mp4/);

  // 取消流程：取消后不覆盖「正在取消…」，reject 后复位
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  document.getElementById('baidu-import').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  document.getElementById('baidu-stop').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(cancelCalls, 1);
  assert.equal(document.getElementById('baidu-progress').textContent, '正在取消…');
  emitBaidu({ index: 1, totalFiles: 1, name: '第01讲.mp4', written: 6 * 1024 * 1024, total: 10 * 1024 * 1024 });
  assert.equal(document.getElementById('baidu-progress').textContent, '正在取消…');
  deferred.reject(new Error('已取消百度网盘导入。'));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('baidu-progress').textContent, '');
  assert.equal(document.getElementById('baidu-stop').hidden, true);

  // 竞态回归：若 baiduImport 在 baiduCancel 返回前已结束，不能在 idle 后把状态覆写成「正在取消…」
  let releaseCancel = () => {};
  window.desk.baiduCancel = () => new Promise(resolve => { releaseCancel = () => resolve(true); });
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  document.getElementById('baidu-import').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  document.getElementById('baidu-stop').click();
  assert.equal(document.getElementById('baidu-progress').textContent, '正在取消…');
  deferred.reject(new Error('已取消百度网盘导入。'));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('baidu-progress').textContent, '');
  releaseCancel();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(document.getElementById('baidu-progress').textContent, '');
  window.close();
});

test('设置页「网页登录获取 Cookies」按钮调用 loginSiteCookies 并更新路径显示', async () => {
  const calls = [];
  let pendingResolve = null;
  const { window } = bootDom({
    loginSiteCookies: site => {
      calls.push(site);
      return new Promise(resolve => { pendingResolve = resolve; });
    }
  });
  const { document } = window;
  const select = document.getElementById('cookies-login-site');
  const button = document.getElementById('cookies-login');
  assert.ok(select && button);
  assert.deepEqual(Array.from(select.options).map(o => o.value), ['bilibili', 'douyin', 'xiaohongshu', 'youtube']);
  select.value = 'douyin';
  button.click();
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /登录窗口/);
  assert.deepEqual(calls, ['douyin']);

  pendingResolve({
    downloadDir: 'D:/downloads',
    defaultDownloadDir: 'D:/downloads',
    custom: false,
    cookiesFile: 'C:/userData/site-cookies.txt',
    cookiesMissing: false
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '网页登录获取 Cookies');
  assert.match(document.getElementById('cookies-path').textContent, /site-cookies\.txt/);
  assert.equal(document.getElementById('cookies-clear').disabled, false);
  window.close();
});

test('仅导入字幕勾选与按需下载原视频、PDF/播客导入、扩展本机地址按钮均可正常工作', async () => {
  const importOnlineCalls = [];
  const downloadCalls = [];
  const podcastCalls = [];
  let pdfCalls = 0;

  const { window } = bootDom({
    lanStatus: async () => ({
      enabled: true,
      port: 7621,
      token: 'tok-extension-secret-1234567890abcdef',
      urls: [{ name: 'WLAN', address: '192.168.1.20', family: 4, url: 'http://192.168.1.20:7621/?t=tok-extension-secret-1234567890abcdef' }],
      primary: { name: 'WLAN', address: '192.168.1.20', family: 4, url: 'http://192.168.1.20:7621/?t=tok-extension-secret-1234567890abcdef' },
      clientCount: 0
    }),
    importOnline: async payload => {
      importOnlineCalls.push(payload);
      return {
        id: 'p-subs-only',
        title: '仅字幕测试课程',
        media: null,
        sourceUrl: 'https://www.youtube.com/watch?v=subs123',
        subtitlesOnly: true,
        prompt: '',
        answers: [],
        learning: {},
        segments: [{ id: 's1', start: 0, end: 2, text: '字幕第一句', marked: false }]
      };
    },
    downloadProjectMedia: async id => {
      downloadCalls.push(id);
      return {
        id,
        title: '仅字幕测试课程',
        media: 'pianke-media://library/' + id,
        sourceUrl: 'https://www.youtube.com/watch?v=subs123',
        subtitlesOnly: false,
        prompt: '',
        answers: [],
        learning: {},
        segments: [{ id: 's1', start: 0, end: 2, text: '字幕第一句', marked: false }]
      };
    },
    importPdf: async () => {
      pdfCalls += 1;
      return {
        id: 'p-pdf',
        title: 'Bellman Paper',
        media: null,
        sourceType: 'pdf',
        prompt: '',
        answers: [],
        learning: {},
        segments: [{ id: 'pdf-1', start: 0, end: 1, text: '【第 1 页】Bellman optimality', marked: false }]
      };
    },
    importPodcast: async payload => {
      podcastCalls.push(payload);
      return {
        id: 'p-pod',
        title: '小宇宙播客单集',
        media: 'pianke-media://library/p-pod',
        sourceType: 'podcast',
        prompt: '',
        answers: [],
        learning: {},
        segments: []
      };
    }
  });
  await new Promise(resolve => setTimeout(resolve, 25));

  const { document } = window;
  // 1) 首页勾选「仅导入字幕」提交 -> 传 { url, subtitlesOnly: true }，项目区显示「下载原视频」
  document.getElementById('hero-subtitles-only').checked = true;
  document.getElementById('hero-url').value = 'https://www.youtube.com/watch?v=subs123';
  document.getElementById('hero-import').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(importOnlineCalls[0])), {
    url: 'https://www.youtube.com/watch?v=subs123',
    subtitlesOnly: true
  });
  const dlBtn = document.getElementById('media-download-source');
  assert.equal(dlBtn.hidden, false, '仅字幕项目应显示下载原视频按钮');
  assert.match(document.getElementById('media-placeholder-title').textContent, /仅字幕模式/);

  // 点击按需下载原视频 -> 调用 downloadProjectMedia，并更新状态与隐藏按钮
  dlBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(downloadCalls, ['p-subs-only']);
  assert.match(document.getElementById('project-meta').textContent, /已关联媒体/);
  assert.equal(dlBtn.hidden, true);

  // 网页文稿项目虽有 sourceUrl 且无 media，但不得显示「仅字幕模式」或「下载原视频」
  window.storeProject({
    id: 'p-webpage',
    title: '公众号推送文章',
    media: null,
    sourceUrl: 'https://mp.weixin.qq.com/s/test',
    sourceType: 'webpage',
    prompt: '',
    answers: [],
    learning: {},
    segments: [{ id: 'w1', start: 0, end: 1, text: '网页正文段落', marked: false }]
  });
  window.selectProject('p-webpage');
  assert.equal(dlBtn.hidden, true, '网页文稿项目不应显示下载原视频按钮');
  assert.equal(document.getElementById('media-placeholder-title').textContent, '暂无媒体');

  // 2) 新建导入页：PDF 与播客导入
  document.getElementById('new-pdf').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(pdfCalls, 1);
  assert.match(document.getElementById('projects').textContent, /Bellman Paper/);

  document.getElementById('podcast-url').value = 'https://www.xiaoyuzhoufm.com/episode/abc123';
  document.getElementById('podcast-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(podcastCalls)), [{ url: 'https://www.xiaoyuzhoufm.com/episode/abc123' }]);
  assert.match(document.getElementById('projects').textContent, /小宇宙播客单集/);

  // 3) 设置页：扩展本机地址按钮可用
  assert.equal(document.getElementById('lan-copy-local').disabled, false);
  window.close();
});

test('网盘分享链接浏览、账号连接引导、进度推送与验证码弹窗全流程可用', async () => {
  let emitQuark = () => {};
  let emitCaptcha = () => {};
  const captchaSubmits = [];
  const quarkImportPayloads = [];
  let quarkStatusData = { authorized: false, account: null, encryptionAvailable: true };
  let baiduStatusData = { hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0, encryptionAvailable: true, cookieAuthorized: false, cookieAccount: null };
  let baiduQrPolls = 0;

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.HTMLMediaElement.prototype.pause = function () {};
      window.HTMLMediaElement.prototype.play = async function () {};
      window.HTMLMediaElement.prototype.load = function () {};
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new window.Event('close'));
      };
      const stub = {
        list: async () => ({ projects: [], collections: [], model: {} }),
        collections: async () => [],
        modelStatus: async () => ({ configured: false }),
        jobList: async () => [],
        exportList: async () => [],
        usageSummary: async () => ({ thisMonth: { input: 0, output: 0, calls: 0 }, all: { input: 0, output: 0, calls: 0 }, models: [], recent: [], prices: { input: 0, output: 0 }, monthEstimate: null, allEstimate: null }),
        baiduStatus: async () => baiduStatusData,
        baiduQrStart: async () => ({ id: 'bd-qr-1', imageDataUrl: 'data:image/png;base64,AA==', hint: '请用百度网盘 App 扫码' }),
        baiduQrPoll: async () => {
          baiduQrPolls += 1;
          if (baiduQrPolls === 1) return { state: 'scanned' };
          baiduStatusData = {
            ...baiduStatusData,
            cookieAuthorized: true,
            cookieAccount: { uid: '888', nickname: '百度扫码测试', isVIP: true, vipLabel: '超级会员 V5', hasStoken: true }
          };
          return { state: 'confirmed', account: baiduStatusData.cookieAccount, status: baiduStatusData };
        },
        quarkStatus: async () => quarkStatusData,
        quarkCookieLogin: async () => {
          quarkStatusData = {
            authorized: true,
            account: { uid: 'q-user', nickname: '夸克测试用户', isVIP: true, vipLabel: '超级会员', totalCapacity: 100 * 1024 ** 3, useCapacity: 10 * 1024 ** 3, freeCapacity: 90 * 1024 ** 3 },
            encryptionAvailable: true
          };
          return { account: quarkStatusData.account, status: quarkStatusData };
        },
        quarkShareOpen: async () => ({
          sessionId: 'q-sess-1',
          pwdId: 'abc123',
          title: '高数分享',
          dir: '/',
          dirId: '0',
          needsLogin: !quarkStatusData.authorized,
          entries: [
            { fsid: 'q-f1', fid: 'q-f1', pdirFid: '0', name: '第01讲.mp4', isDir: false, size: 5 * 1024 * 1024 },
            { fsid: 'q-s1', fid: 'q-s1', pdirFid: '0', name: '第01讲.srt', isDir: false, size: 1024 }
          ]
        }),
        quarkShareImport: async payload => {
          quarkImportPayloads.push(payload);
          emitQuark({ index: 1, totalFiles: 1, name: '第01讲.mp4', phase: '正在临时转存到夸克网盘（下载完成后自动删除）…', written: 0, total: 5 * 1024 * 1024 });
          return {
            created: [{ id: 'p-quark-1', title: '第01讲', media: 'pianke-media://library/p-quark-1', segments: [], prompt: '', answers: [], learning: {} }],
            failed: [],
            cancelled: false,
            cleanupWarnings: []
          };
        },
        onQuarkProgress: cb => { emitQuark = cb; return () => {}; },
        onPanCaptcha: cb => { emitCaptcha = cb; return () => {}; },
        panCaptchaSubmit: async payload => { captchaSubmits.push(payload); return true; }
      };
      window.desk = new Proxy(stub, { get: (target, key) => (key in target ? target[key] : async () => ({})) });
    }
  });
  const script = dom.window.document.createElement('script');
  script.textContent = rendererSource;
  dom.window.document.body.append(script);
  await new Promise(resolve => setTimeout(resolve, 25));

  const window = dom.window;
  const { document } = window;
  // 1) 在首页粘贴夸克链接自动跳转到新建页并解析展示未登录提示
  document.getElementById('hero-url').value = 'https://pan.quark.cn/s/abc123';
  document.getElementById('hero-import').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(document.getElementById('pan-share-browser').hidden, false);
  assert.equal(document.getElementById('pan-share-auth-banner').hidden, false);
  assert.match(document.getElementById('pan-share-auth-text').textContent, /临时转存/);

  // 2) 去连接夸克账号 -> 粘贴 Cookie 登录 -> 返回后横幅消失并成功导入
  document.getElementById('pan-share-connect').click();
  await new Promise(resolve => setTimeout(resolve, 15));
  document.getElementById('quark-cookie-input').value = '__pus=1; __puus=2';
  document.getElementById('quark-cookie-save').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(document.getElementById('quark-status').textContent, /夸克测试用户/);
  assert.equal(document.getElementById('pan-share-auth-banner').hidden, true);

  const boxes = [...document.querySelectorAll('#pan-share-list input[type="checkbox"]')];
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  document.getElementById('pan-share-import').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(quarkImportPayloads.length, 1);
  assert.match(document.getElementById('pan-share-progress').textContent, /导入了 1 个/);
  assert.match(document.getElementById('projects').textContent, /第01讲/);

  // 3) 验证码弹窗校验 data:image/ 格式并支持提交
  emitCaptcha({ challengeId: 'cap-bad', provider: 'baidu', prompt: '恶意地址', imageDataUrl: 'https://evil.invalid/cap.png' });
  assert.equal(document.getElementById('pan-captcha-dialog').open, false, '非 data:image URL 不得弹出验证码框');

  emitCaptcha({ challengeId: 'cap-1', provider: 'baidu', prompt: '请输入字符', imageDataUrl: 'data:image/png;base64,AA==' });
  assert.equal(document.getElementById('pan-captcha-dialog').open, true);
  document.getElementById('pan-captcha-input').value = 'XYZW';
  document.getElementById('pan-captcha-submit').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(document.getElementById('pan-captcha-dialog').open, false);
  assert.deepEqual(JSON.parse(JSON.stringify(captchaSubmits)), [{ challengeId: 'cap-1', code: 'XYZW' }]);

  // 4) 百度扫码登录：qr-start 显示二维码，确认后更新状态并隐藏二维码框
  document.getElementById('baidu-qr-start').click();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(document.getElementById('baidu-qr-img').hidden, false);
  await new Promise(resolve => setTimeout(resolve, 1600));
  assert.equal(document.getElementById('baidu-qr-box').hidden, true);
  assert.match(document.getElementById('baidu-cookie-status').textContent, /百度扫码测试/);

  dom.window.close();
});

test('桌面端 #hero-url 与链接导入弹窗粘贴多个视频链接时自动触发批量确认与建合集', async t => {
  const batchPayloads = [];
  const { window } = bootDom({
    importOnlineBatch: async payload => {
      batchPayloads.push(payload);
      return {
        created: payload.items.map((item, idx) => ({
          id: `batch-proj-${idx + 1}`,
          title: `批量视频 ${idx + 1}`,
          sourceType: 'online',
          sourceUrl: item.url,
          segments: [{ id: 's1', start: 0, end: 2, text: 'hi' }]
        })),
        failed: [],
        cancelled: false,
        collection: {
          id: 'col-batch-1',
          name: payload.collectionTitle,
          projectIds: payload.items.map((_, idx) => `batch-proj-${idx + 1}`)
        }
      };
    }
  });
  t.after(() => window.close());
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };
  const { document } = window;
  await new Promise(resolve => setTimeout(resolve, 20));

  // 1) #hero-url 粘贴两个视频链接 + 勾选仅导入字幕
  document.getElementById('hero-subtitles-only').checked = true;
  document.getElementById('hero-url').value = 'https://www.bilibili.com/video/BV1xx411c7mD\nhttps://www.youtube.com/watch?v=abc12345';
  document.getElementById('hero-import').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 25));

  const editDialog = document.getElementById('edit-dialog');
  assert.equal(editDialog.open, true, '应打开批量链接确认弹窗');
  assert.match(document.getElementById('edit-heading').textContent, /批量链接导入/);
  const checks = [...document.querySelectorAll('.online-collection-list input[type="checkbox"]')];
  assert.equal(checks.length, 2);
  assert.ok(checks.every(c => c.checked), '多链接粘贴应默认全选');

  document.getElementById('edit-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(batchPayloads.length, 1);
  assert.equal(batchPayloads[0].subtitlesOnly, true);
  assert.equal(batchPayloads[0].items.length, 2);
  assert.match(batchPayloads[0].collectionTitle, /批量导入/);
  assert.equal(document.getElementById('hero-url').value, '');

  // 2) #import-online 弹窗粘贴两个链接同样进入批量确认流程
  document.getElementById('import-online').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const input = document.querySelector('#edit-fields input');
  input.value = 'https://b23.tv/AbCd123 https://www.bilibili.com/video/BV1yy411c7mE';
  document.getElementById('edit-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(editDialog.open, true);
  assert.match(document.getElementById('edit-heading').textContent, /批量链接导入/);
  document.getElementById('edit-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(batchPayloads.length, 2);
  assert.equal(batchPayloads[1].subtitlesOnly, undefined);

  // 3) 模拟真实浏览器 <input type="text"> paste 事件：多行含无空格中文标题时应自动将换行规范为空格，避免粘连破坏 URL
  const heroInput = document.getElementById('hero-url');
  heroInput.value = '';
  const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
  pasteEvent.clipboardData = {
    getData: type => (type === 'text/plain' || type === 'text'
      ? 'https://www.bilibili.com/video/BV1xx411c7mD\n第二集无空格标题\nhttps://www.youtube.com/watch?v=xyz98765'
      : '')
  };
  heroInput.dispatchEvent(pasteEvent);
  assert.equal(pasteEvent.defaultPrevented, true);
  assert.deepEqual([...window.extractBatchVideoUrls(heroInput.value)], [
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://www.youtube.com/watch?v=xyz98765'
  ]);
});

test('桌面端 B站合集含多P时支持在「合集 / 当前视频分P / 全部展开」间切换并提示50集分批', async t => {
  const batchPayloads = [];
  const probePayload = {
    kind: '合集',
    title: '信号与系统合集',
    current: 0,
    entries: [
      { url: 'https://www.bilibili.com/video/BV1xx411c7m1/', id: 'BV1xx411c7m1', title: '第1讲 信号基础', duration: 3600 },
      { url: 'https://www.bilibili.com/video/BV1xx411c7m2/', id: 'BV1xx411c7m2', title: '第2讲 系统响应', duration: 1200 }
    ],
    altPages: {
      kind: '分P',
      title: '信号速成精讲课 (1/8)',
      current: 2,
      entries: Array.from({ length: 60 }, (_, i) => ({
        url: `https://www.bilibili.com/video/BV1xx411c7m1/?p=${i + 1}`,
        id: `BV1xx411c7m1_p${i + 1}`,
        title: `P${i + 1} 小节${i + 1}`,
        duration: 60 + i
      }))
    },
    expandedEntries: Array.from({ length: 61 }, (_, i) => ({
      url: i < 60
        ? `https://www.bilibili.com/video/BV1xx411c7m1/?p=${i + 1}`
        : 'https://www.bilibili.com/video/BV1xx411c7m2/',
      id: i < 60 ? `BV1xx411c7m1_p${i + 1}` : 'BV1xx411c7m2',
      title: i < 60 ? `第1讲 · P${i + 1}` : '第2讲',
      duration: 60
    }))
  };

  const { window } = bootDom({
    probeOnline: async () => probePayload,
    importOnlineBatch: async payload => {
      batchPayloads.push(payload);
      return {
        created: [{ id: 'p-1', title: 'P3 小节3', segments: [], tracks: [] }],
        failed: [],
        collection: { id: 'col-1', name: payload.collectionTitle, projectIds: ['p-1'] }
      };
    }
  });
  t.after(() => window.close());
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };
  const { document } = window;
  await new Promise(resolve => setTimeout(resolve, 20));

  document.getElementById('hero-url').value = 'https://www.bilibili.com/video/BV1xx411c7m1/?p=3';
  document.getElementById('hero-import').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 30));

  const tabs = [...document.querySelectorAll('.online-collection-view-tab')];
  assert.equal(tabs.length, 3);
  assert.match(tabs[0].textContent, /合集 \(2 集\)/);
  assert.match(tabs[1].textContent, /当前视频分P \(60 集\)/);
  assert.match(tabs[2].textContent, /全部展开 \(61 集\)/);
  assert.equal(document.querySelectorAll('.online-collection-row').length, 2);

  // Switch to 当前视频分P (60 集)
  tabs[1].click();
  assert.match(document.querySelector('.online-collection-meta').textContent, /一次最多勾选 50 集，多于 50 集可分批勾选/);
  const pageChecks = [...document.querySelectorAll('.online-collection-list input[type="checkbox"]')];
  assert.equal(pageChecks.length, 60);
  assert.equal(pageChecks[2].checked, true);

  document.getElementById('edit-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(batchPayloads.length, 1);
  assert.equal(batchPayloads[0].collectionTitle, '信号速成精讲课 (1/8)');
  assert.equal(batchPayloads[0].items.length, 1);
  assert.equal(batchPayloads[0].items[0].url, 'https://www.bilibili.com/video/BV1xx411c7m1/?p=3');
});

test('增量局部重算按钮调用 incrementalRecompute 并刷新脏节点徽标与跳过/重算统计', async () => {
  const project = makeProject(4);
  project.notes = { text: '已有笔记', citations: [] };
  const recomputeCalls = [];
  let dirtyCount = 2;
  const { window } = bootDom({
    modelStatus: async () => ({ configured: true }),
    list: async () => ({ configured: true, projects: [project], collections: [], model: 'deepseek-chat' }),
    dagStatus: async () => ({ id: project.id, dirtyNodes: dirtyCount ? ['notes', 'mindMap'] : [], dirtyCount, cleanCount: 12 - dirtyCount }),
    incrementalRecompute: async (id) => {
      recomputeCalls.push(id);
      dirtyCount = 0;
      return {
        skippedNodes: ['translation', 'article', 'deepNote', 'flashcards', 'chapters', 'frames', 'visualSummary', 'answers', 'searchIndex', 'citations'],
        recomputedNodes: ['notes', 'mindMap'],
        skippedSubitems: 8,
        recomputedSubitems: 2,
        project: { ...project, notes: { text: '增量重算后的笔记', citations: [] } }
      };
    }
  });
  const { document } = window;
  await new Promise(resolve => setTimeout(resolve, 40));

  const badge = document.getElementById('dag-dirty-badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '待重算 2');

  const btn = document.getElementById('incremental-recompute');
  assert.equal(btn.disabled, false);
  btn.click();
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.deepEqual(recomputeCalls, [project.id]);
  assert.equal(badge.hidden, true);
  assert.match(document.getElementById('notes-result').textContent, /增量重算后的笔记/);
  assert.match(document.getElementById('toast').textContent, /重算 2 个节点（2 项），跳过 10 个节点（8 项）/);

  // 行内编辑字幕后应立即刷新待重算徽标
  document.getElementById('tab-script').click();
  const firstCueInput = document.querySelector('#script-body .script-input');
  assert.ok(firstCueInput);
  dirtyCount = 3;
  firstCueInput.value = '修改后的第一句字幕';
  firstCueInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '待重算 3');
});

test('Agent 预算选择器将 fast / balanced / max / unlimited 预设传给 backend.agent 并持久化', async () => {
  const project = makeProject(3);
  const agentCalls = [];
  const { window } = bootDom({
    modelStatus: async () => ({ configured: true }),
    list: async () => ({ configured: true, projects: [project], collections: [], model: 'deepseek-chat' }),
    agent: async (id, input) => {
      agentCalls.push({ id, input });
      return {
        ...project,
        answers: [...(project.answers || []), { question: input.question, text: '回答内容', citations: [], agent: true }]
      };
    }
  });
  const { document } = window;
  await new Promise(resolve => setTimeout(resolve, 60));

  const budgetSelect = document.getElementById('agent-budget-mode');
  assert.equal(budgetSelect.value, 'balanced');

  // 打开 Agent 模式
  const agentChip = document.getElementById('agent-mode');
  agentChip.click();
  assert.equal(agentChip.getAttribute('aria-pressed'), 'true');

  const sendWithMode = async (mode, q) => {
    budgetSelect.value = mode;
    budgetSelect.dispatchEvent(new window.Event('change'));
    document.getElementById('qa-question').value = q;
    document.getElementById('qa-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 40));
  };

  await sendWithMode('balanced', '均衡问题');
  await sendWithMode('fast', '省额度问题');
  await sendWithMode('max', '全量问题');
  await sendWithMode('unlimited', '不限问题');

  assert.equal(agentCalls.length, 4);
  const budgets = JSON.parse(JSON.stringify(agentCalls.map(c => c.input.anytimeBudget)));
  assert.deepEqual(budgets, [
    { maxTokens: 1600, maxLatencyMs: 450 },
    { maxTokens: 400, maxLatencyMs: 60 },
    { maxTokens: 5000, maxLatencyMs: 1800 },
    null
  ]);
  assert.equal(window.localStorage.getItem('pianke-agent-budget-mode'), 'unlimited');
});

test('百度目录支持直接勾选文件夹与点击进入子目录、按文件夹建合集开关与 200 项上限校验', async () => {
  const importPayloads = [];
  const { window } = bootDom({
    baiduList: async dir => {
      if (dir === '/课程/第1章') {
        return {
          dir: '/课程/第1章',
          entries: [{ fsid: 201, name: '01.mp4', isDir: false, size: 1024, modifiedAt: 0, path: '/课程/第1章/01.mp4' }]
        };
      }
      const entries = [
        { fsid: 10, name: '第1章', isDir: true, size: 0, modifiedAt: 0, path: '/课程/第1章' },
        ...Array.from({ length: 201 }, (_, i) => ({
          fsid: 1000 + i,
          name: `ep${i + 1}.mp4`,
          isDir: false,
          size: 1024,
          modifiedAt: 0,
          path: `/课程/ep${i + 1}.mp4`
        }))
      ];
      return { dir: '/课程', entries };
    },
    baiduImport: async payload => {
      importPayloads.push(payload);
      return {
        created: [{ id: 'p-dir-1', title: '01', media: 'pianke-media://library/p-dir-1', segments: [], prompt: '', answers: [], learning: {} }],
        failed: [],
        collections: [{ id: 'col-ch1', name: '第1章', projectIds: ['p-dir-1'] }]
      };
    }
  });
  const { document } = window;
  await window.loadBaiduDir('/课程');

  // 默认勾选按文件夹自动建合集
  const groupToggle = document.getElementById('baidu-group-folder');
  assert.equal(groupToggle.checked, true);

  // 点击文件夹标题进入子目录，再点「上一级」返回
  document.querySelector('#baidu-list button.artifact-title').click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('baidu-path').textContent, '/课程/第1章');
  document.getElementById('baidu-up').click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('baidu-path').textContent, '/课程');

  // 勾选 201 个视频触发 200 上限提示与禁用
  const boxes = [...document.querySelectorAll('#baidu-list input[type="checkbox"]')];
  for (let i = 1; i <= 201; i += 1) {
    boxes[i].checked = true;
    boxes[i].dispatchEvent(new window.Event('change'));
  }
  assert.equal(document.getElementById('baidu-import').disabled, true);
  assert.match(document.getElementById('baidu-import').textContent, /超出 200 上限/);
  assert.match(document.getElementById('baidu-progress').textContent, /201 项/);

  // 取消多余勾选，只勾选文件夹「第1章」并关闭按文件夹建合集
  for (let i = 1; i <= 201; i += 1) {
    boxes[i].checked = false;
    boxes[i].dispatchEvent(new window.Event('change'));
  }
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  assert.equal(document.getElementById('baidu-import').disabled, false);
  assert.match(document.getElementById('baidu-import').textContent, /1 个文件夹/);

  groupToggle.checked = false;
  document.getElementById('baidu-import').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(importPayloads.length, 1);
  assert.equal(importPayloads[0].groupByFolder, false);
  assert.equal(importPayloads[0].files[0].isDir, true);
  assert.equal(importPayloads[0].files[0].path, '/课程/第1章');
  assert.ok(document.getElementById('collection-filter').textContent.includes('第1章'));
});

test('网盘分享浏览器支持勾选文件夹、点击进入子目录、groupByFolder 开关、200 项上限校验及合集刷新', async () => {
  const sharePayloads = [];
  const { window } = bootDom({
    baiduStatus: async () => ({
      hasApp: false, appKey: '', hasToken: false, authorized: false, expiresAt: 0, expiring: false, uid: 0,
      encryptionAvailable: true, cookieAuthorized: true, cookieAccount: { uid: '1', nickname: '百度用户' }
    }),
    baiduShareOpen: async () => ({
      sessionId: 's-dir-1',
      surl: '1ShareDir',
      title: '分享课程',
      dir: '/',
      needsLogin: false,
      entries: [
        { fsid: 'd-1', name: '第1章', isDir: true, size: 0, path: '/第1章' },
        ...Array.from({ length: 201 }, (_, i) => ({
          fsid: `f-${i}`,
          name: `video-${i}.mp4`,
          isDir: false,
          size: 1024,
          path: `/video-${i}.mp4`
        }))
      ]
    }),
    baiduShareList: async ({ dir }) => {
      if (dir === '/') {
        return {
          dir: '/',
          entries: [
            { fsid: 'd-1', name: '第1章', isDir: true, size: 0, path: '/第1章' },
            ...Array.from({ length: 201 }, (_, i) => ({
              fsid: `f-${i}`,
              name: `video-${i}.mp4`,
              isDir: false,
              size: 1024,
              path: `/video-${i}.mp4`
            }))
          ]
        };
      }
      return {
        dir: '/第1章',
        entries: [{ fsid: 'f-sub-1', name: '01.mp4', isDir: false, size: 1024, path: '/第1章/01.mp4' }]
      };
    },
    baiduShareImport: async payload => {
      sharePayloads.push(payload);
      return {
        created: [{ id: 'p-share-1', title: '01', media: 'pianke-media://library/p-share-1', segments: [], prompt: '', answers: [], learning: {} }],
        failed: [],
        cancelled: false,
        collections: [{ id: 'col-share-1', name: '第1章', projectIds: ['p-share-1'] }]
      };
    }
  });
  const { document } = window;
  document.getElementById('pan-share-url').value = 'https://pan.baidu.com/s/1ShareDir';
  document.getElementById('pan-share-open').click();
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(document.getElementById('pan-share-group-folder').checked, true);

  // 点击文件夹进入子目录再返回
  document.querySelector('#pan-share-list button.artifact-title').click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('pan-share-path').textContent, '/第1章');
  document.getElementById('pan-share-up').click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(document.getElementById('pan-share-path').textContent, '/');

  // 201 项上限校验
  const boxes = [...document.querySelectorAll('#pan-share-list input[type="checkbox"]')];
  for (let i = 1; i <= 201; i += 1) {
    boxes[i].checked = true;
    boxes[i].dispatchEvent(new window.Event('change'));
  }
  assert.equal(document.getElementById('pan-share-import').disabled, true);
  assert.match(document.getElementById('pan-share-import').textContent, /超出 200 上限/);

  // 只勾选文件夹「第1章」并导入
  for (let i = 1; i <= 201; i += 1) {
    boxes[i].checked = false;
    boxes[i].dispatchEvent(new window.Event('change'));
  }
  boxes[0].checked = true;
  boxes[0].dispatchEvent(new window.Event('change'));
  assert.equal(document.getElementById('pan-share-import').disabled, false);
  assert.match(document.getElementById('pan-share-import').textContent, /1 个文件夹/);

  document.getElementById('pan-share-import').click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sharePayloads.length, 1);
  assert.equal(sharePayloads[0].groupByFolder, true);
  assert.equal(sharePayloads[0].files[0].isDir, true);
  assert.equal(sharePayloads[0].files[0].path, '/第1章');
  assert.ok(document.getElementById('collection-filter').textContent.includes('第1章'));
});

test('侧边栏状态筛选、空筛选一键重置，与网盘无字幕视频一键转写并总结', async () => {
  const calls = [];
  let currentProject = {
    id: 'p-baidu',
    title: '网盘课程第1讲',
    sourceType: 'baidu',
    sourceUrl: 'https://pan.baidu.com/s/1Demo',
    media: 'pianke-media://library/p-baidu',
    prompt: '',
    segments: [],
    notes: null,
    answers: [],
    learning: {}
  };
  const oldProject = {
    id: 'p-old',
    title: '旧课程有字幕',
    sourceType: 'local',
    media: 'pianke-media://library/p-old',
    prompt: '',
    segments: [{ id: 's1', start: 0, end: 4, text: 'hello world', marked: false }],
    notes: { text: '已有笔记', citations: [] },
    answers: [],
    learning: {}
  };

  const { window } = bootDom({
    list: async () => ({
      projects: [currentProject, oldProject],
      collections: [],
      configured: true,
      provider: 'deepseek',
      model: 'deepseek-chat'
    }),
    modelStatus: async () => ({ configured: true, provider: 'deepseek', model: 'deepseek-chat' }),
    transcribe: async id => {
      calls.push({ op: 'transcribe', id });
      currentProject = {
        ...currentProject,
        segments: [{ id: 't1', start: 0, end: 5, text: '自动识别出的字幕', marked: false }]
      };
      return currentProject;
    },
    generate: async (id, req) => {
      calls.push({ op: 'generate', id, prompt: req.prompt });
      currentProject = {
        ...currentProject,
        notes: { text: '自动转写后生成的总结 [00:00]', citations: ['t1'] }
      };
      return currentProject;
    }
  });
  const { document } = window;
  await new Promise(resolve => setTimeout(resolve, 25));

  // 1. 侧边栏显示数量、百度网盘标识、以及「有字幕 / 待转写」切换筛选与重置
  assert.equal(document.getElementById('rail-project-count').textContent, '2');
  const firstMeta = document.querySelector('#projects .project-item small').textContent;
  assert.match(firstMeta, /百度网盘 · 有视频 · 待转写\/总结/);

  document.getElementById('project-filter-subtitled').click();
  assert.equal(document.querySelectorAll('#projects .project-item').length, 1);
  assert.match(document.querySelector('#projects .project-item strong').textContent, /旧课程有字幕/);
  assert.equal(document.getElementById('rail-project-count').textContent, '1 / 2');

  document.getElementById('project-filter-pending').click();
  assert.equal(document.querySelectorAll('#projects .project-item').length, 1);
  assert.match(document.querySelector('#projects .project-item strong').textContent, /网盘课程第1讲/);

  document.getElementById('project-search').value = '不可能存在的关键字';
  document.getElementById('project-search').dispatchEvent(new window.Event('input'));
  assert.equal(document.querySelectorAll('#projects .project-item').length, 0);
  const resetBtn = document.querySelector('#projects .projects-empty-state button');
  assert.ok(resetBtn && /显示全部项目/.test(resetBtn.textContent));
  resetBtn.click();
  assert.equal(document.querySelectorAll('#projects .project-item').length, 2);

  // 2. 批量总结页也列出无字幕但带媒体的项目
  document.getElementById('batch-summary').click();
  assert.match(document.getElementById('batch-checks').textContent, /网盘课程第1讲.*待转写/);
  document.getElementById('batch-close').click();

  // 3. 网盘无字幕视频不锁死总结按钮，点击即自动转写并生成总结
  assert.equal(document.getElementById('generate-notes').disabled, false);
  assert.equal(document.getElementById('make-deep-note').disabled, false);
  const autoBtn = document.querySelector('#notes-result button.primary');
  assert.ok(autoBtn && /一键语音转写并总结/.test(autoBtn.textContent));

  autoBtn.click();
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.deepEqual(calls.map(c => c.op), ['transcribe', 'generate']);
  assert.equal(calls[0].id, 'p-baidu');
  assert.equal(calls[1].id, 'p-baidu');
  assert.match(document.getElementById('notes-result').textContent, /自动转写后生成的总结/);
});
