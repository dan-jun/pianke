'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
const helpers = source.slice(source.indexOf('function isWithin('), source.indexOf('// 链接导入下载到哪'));
const staticSource = source.slice(source.indexOf('async function saveStatic('), source.indexOf('async function editAnnotation('));
const animationSource = source.slice(source.indexOf('async function exportAnimation('), source.indexOf('async function saveStatic('));
const pptSource = source.slice(source.indexOf('async function exportPptx('), source.indexOf('// 令牌跨重启复用'));
const fileSource = source.slice(source.indexOf('async function exportFile('), source.indexOf('/**', source.indexOf('async function exportFile(')));
const markdownSource = source.slice(source.indexOf('async function writeMarkdown('), source.indexOf('function vaultState('));

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pianke-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const project = { id: 'id', title: '测试', mediaPath: 'source', segments: [] };
  let dialogs = 0;
  const history = [];
  const ctx = vm.createContext({
    fs, path, process, workspace: {}, win: {}, jobs: new Set(),
    app: { getPath: () => temp },
    dialog: { showSaveDialog: async () => { dialogs++; return { canceled: true }; } },
    findProject: () => project, renderChart: () => '<svg/>', renderInfographic: () => '<html/>',
    safeFileName: () => 'test', protectMediaFiles: async () => {}, recordExport: (...args) => history.push(args),
    blocksFor: () => [{}], pptxStatusAsync: async () => ({ ready: true }),
    withUsableMedia: async (p, fn) => fn(p.mediaPath), collectSlides: async () => ({ slides: [] }),
    buildPptx: async ({ filePath }) => { fs.writeFileSync(filePath, 'ppt'); return { file: filePath }; },
    renderMiniAnimation: async ({ output }) => { fs.writeFileSync(output, 'animation'); return { file: output }; },
    srtFrom: () => '', exportPlan: () => ({ base: 'srt', isSubtitle: true, label: 'SRT', layerSuffix: '', extension: 'srt', layer: 'plain' }),
    studio: { subtitleExport: () => ({ text: 'subtitle' }) }, resolveTranslationItems: () => [],
    markdown: (p, framePaths) => Object.values(framePaths).join('\n')
  });
  vm.runInContext(helpers + staticSource + animationSource + pptSource + fileSource + markdownSource, ctx);
  return { temp, ctx, project, history, dialogs: () => dialogs };
}

test('保存路径校验边界、扩展名和覆盖', async t => {
  const { temp, ctx } = fixture(t);
  const root = path.join(temp, 'exports');
  const filters = [{ extensions: ['svg'] }];
  const check = (name, overwrite) => ctx.assertSafeSavePath(name, filters, overwrite);
  await assert.rejects(check('relative.svg'), /绝对路径/);
  await assert.rejects(check(path.join(root, '..', 'outside.svg')), /导出目录/);
  await assert.rejects(check(path.join(root, 'nested') + path.sep + '..' + path.sep + 'traversal.svg'), /导出目录/);
  await assert.rejects(check(path.join(root, 'bad.txt')), /扩展名/);
  await assert.rejects(check(path.parse(temp).root), /根目录/);
  if (process.platform === 'win32') await assert.rejects(check('\\\\server\\share\\file.svg'), /UNC/);
  if (process.env.SystemRoot) await assert.rejects(check(path.join(process.env.SystemRoot, 'evil.svg')), /系统目录/);
  const target = path.join(root, '..nested', 'good.SVG');
  assert.equal(await check(target), target);
  fs.writeFileSync(target, 'old');
  await assert.rejects(check(target), /同名文件已存在/);
  assert.equal(await check(target, true), target);
  assert.throws(() => ctx.validateExportDir(path.join(temp, '..', 'outside')), /用户目录/);
  assert.equal(ctx.validateExportDir(path.join(temp, 'custom')), path.join(temp, 'custom'));
});

function makeSymlink(t, destination, link, type) {
  try {
    fs.symlinkSync(destination, link, type);
    return true;
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Windows 无法创建 ${type} 符号链接（${error.code}）`);
    return false;
  }
}

test('拒绝悬空目标符号链接，即使允许覆盖', async t => {
  const { temp, ctx } = fixture(t);
  const root = path.join(temp, 'exports');
  fs.mkdirSync(root);
  const target = path.join(root, 'chart.svg');
  const outside = path.join(temp, 'missing.svg');
  if (!makeSymlink(t, outside, target, 'file')) return;
  for (const overwrite of [false, true]) {
    await assert.rejects(ctx.saveStatic('id', 'chart', { savePath: target, overwrite }), /目标是符号链接，为了安全不往这里写/);
  }
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(fs.existsSync(outside), false);
});

test('拒绝任一级父目录为符号链接，即使链接仍在导出目录内', async t => {
  const { temp, ctx } = fixture(t);
  const root = path.join(temp, 'exports');
  const destination = path.join(root, 'destination');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(destination, { recursive: true });
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  if (!makeSymlink(t, destination, alias, type)) return;
  const target = path.join(alias, 'nested', 'chart.svg');
  await assert.rejects(ctx.saveStatic('id', 'chart', { savePath: target }), /父目录是符号链接/);
  assert.equal(fs.existsSync(path.join(destination, 'nested')), false);
});

test('同名文件默认保留原内容，overwrite:true 才覆盖', async t => {
  const { temp, ctx } = fixture(t);
  const root = path.join(temp, 'exports');
  fs.mkdirSync(root);
  const target = path.join(root, 'chart.svg');
  fs.writeFileSync(target, 'original');
  await assert.rejects(ctx.saveStatic('id', 'chart', { savePath: target }), /同名文件已存在/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  await ctx.saveStatic('id', 'chart', { savePath: target, overwrite: true });
  assert.equal(fs.readFileSync(target, 'utf8'), '<svg/>');
});

test('两次写入都完成路径校验后争用同名文件，只有一次成功', async t => {
  const { temp, ctx, history } = fixture(t);
  const target = path.join(temp, 'exports', 'concurrent.svg');
  let arrivals = 0;
  let release;
  const bothValidated = new Promise(resolve => { release = resolve; });
  ctx.protectMediaFiles = async () => {
    if (++arrivals === 2) release();
    await bothValidated;
  };
  const results = await Promise.allSettled([
    ctx.saveStatic('id', 'chart', { savePath: target }),
    ctx.saveStatic('id', 'chart', { savePath: target })
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /同名文件已存在/);
  assert.equal(fs.readFileSync(target, 'utf8'), '<svg/>');
  assert.equal(history.length, 1);
});

test('PPTX 和小动画渲染期间出现的同名文件不会被替换', async t => {
  const { temp, ctx, history } = fixture(t);
  const root = path.join(temp, 'exports');
  for (const [fn, field, render, name] of [
    [ctx.exportPptx, 'filePath', 'buildPptx', 'deck.pptx'],
    [ctx.exportAnimation, 'output', 'renderMiniAnimation', 'animation.mp4']
  ]) {
    const target = path.join(root, name);
    let rendered;
    ctx[render] = async options => {
      rendered = options[field];
      assert.notEqual(rendered, target);
      assert.equal(fs.statSync(rendered).size, 0);
      fs.writeFileSync(target, 'concurrent', { flag: 'wx' });
      fs.writeFileSync(rendered, 'rendered');
      return { file: rendered };
    };
    await assert.rejects(fn('id', { savePath: target }), /同名文件已存在/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent');
    assert.equal(fs.existsSync(rendered), false);
  }
  assert.equal(history.length, 0);
});

test('允许覆盖的小动画在渲染后仍拒绝新出现的目标符号链接', async t => {
  const { temp, ctx, history } = fixture(t);
  const root = path.join(temp, 'exports');
  const target = path.join(root, 'animation.mp4');
  const outside = path.join(temp, 'missing-directory');
  const pendingLink = path.join(temp, 'pending-link');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  if (!makeSymlink(t, outside, pendingLink, type)) return;
  ctx.renderMiniAnimation = async ({ output }) => {
    fs.renameSync(pendingLink, target);
    fs.writeFileSync(output, 'rendered');
    return { file: output };
  };
  await assert.rejects(ctx.exportAnimation('id', { savePath: target, overwrite: true }), /目标是符号链接/);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(fs.existsSync(outside), false);
  assert.equal(history.length, 0);
});

test('Markdown 写入冲突时清理本次创建的截图目录', async t => {
  const { temp, ctx, project, history } = fixture(t);
  const root = path.join(temp, 'exports');
  const target = path.join(root, 'note.md');
  const frameId = '00000000-0000-0000-0000-000000000000';
  project.annotations = [{ frameId }];
  fs.mkdirSync(path.join(temp, 'frames'));
  fs.writeFileSync(path.join(temp, 'frames', frameId + '.jpg'), 'frame');
  ctx.exportPlan = () => ({ base: 'md', extension: 'md', layerSuffix: '' });
  ctx.protectMediaFiles = async () => fs.writeFileSync(target, 'concurrent', { flag: 'wx' });
  await assert.rejects(ctx.exportFile('id', 'md', { savePath: target }), /同名文件已存在/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent');
  assert.deepEqual(fs.readdirSync(root), ['note.md']);
  assert.equal(history.length, 0);
});

test('静态导出直接写入，缺少路径则显示对话框并可取消', async t => {
  const f = fixture(t);
  const target = path.join(f.temp, 'exports', 'chart.svg');
  const result = await f.ctx.saveStatic('id', 'chart', { savePath: target });
  assert.equal(result.ok, true);
  assert.equal(result.path, target);
  assert.equal(fs.readFileSync(target, 'utf8'), '<svg/>');
  assert.equal(f.dialogs(), 0);
  assert.equal(f.history.length, 1);
  assert.equal(await f.ctx.saveStatic('id', 'chart'), false);
  assert.equal(f.dialogs(), 1);
});

test('五种导出传路径时都不弹框，取消时仍弹框', async t => {
  const f = fixture(t);
  const root = path.join(f.temp, 'exports');
  const cases = [
    [f.ctx.saveStatic, ['id', 'chart'], 'c.svg'],
    [f.ctx.saveStatic, ['id', 'infographic'], 'i.html'],
    [f.ctx.exportAnimation, ['id'], 'a.mp4'],
    [f.ctx.exportPptx, ['id'], 'p.pptx'],
    [f.ctx.exportFile, ['id', 'srt'], 's.srt']
  ];
  let count = 0;
  for (const [fn, args, name] of cases) {
    const target = path.join(root, name);
    const result = await fn(...args, { savePath: target });
    assert.equal(result.file ?? result.path, target);
    assert.ok(fs.statSync(target).size > 0, name);
    const expected = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, 'old');
    await fn(...args, { savePath: target, overwrite: true });
    assert.equal(fs.readFileSync(target, 'utf8'), expected, name);
    assert.equal(f.dialogs(), count, name);
    assert.equal(await fn(...args), false, name);
    assert.equal(f.dialogs(), ++count, name);
  }
  assert.equal(f.dialogs(), 5);
  assert.equal(f.history.length, 10);
});
