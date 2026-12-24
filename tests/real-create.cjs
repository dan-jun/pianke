'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const groups = ['production', 'animation', 'courseware', 'export-open', 'external'];
const short = 25000;
const mediaTimeout = 120000;
const renderTimeout = 9 * 60000;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pythonNetworkGuard = `import sys


def deny_remote(event, args):
    if event in ('socket.connect', 'socket.sendto', 'socket.getaddrinfo',
                 'socket.gethostbyname', 'socket.gethostbyaddr'):
        raise PermissionError('real-create: Python networking denied')


sys.addaudithook(deny_remote)
`;
const verifyNetworkGuard = `import sitecustomize
import sys

assert sitecustomize.__file__ == sys.argv[1]
try:
    sys.audit('socket.getaddrinfo', 'network-guard.invalid', 443, 0, 0, 0)
except PermissionError:
    pass
else:
    raise AssertionError('network guard did not block DNS')
`;
const readPptx = `import io
import json
import sys
from PIL import Image
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

result = []
for slide in Presentation(sys.argv[1]).slides:
    pictures = [shape.image for shape in slide.shapes if shape.shape_type == MSO_SHAPE_TYPE.PICTURE]
    for picture in pictures:
        with Image.open(io.BytesIO(picture.blob)) as image:
            image.verify()
    notes = slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else ''
    result.append({'pictures': len(pictures), 'notes': notes})
print(json.dumps(result))
`;

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const normalized = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalized(left) === normalized(right);
}

function inside(parent, target) {
  const relative = path.relative(parent, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function timed(work, timeout = short) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('real-create timeout')), timeout);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

function failureLabel(error) {
  const positions = (error?.stack || '').split('\n').slice(1)
    .filter(line => line.trimStart().startsWith('at ') && line.includes(__filename))
    .map(line => line.match(/:(\d+):(\d+)\)?$/)?.[0].replace(/\)$/, ''))
    .filter(Boolean).slice(0, 3);
  return failureCategory(error) + (positions.length ? ' [' + path.basename(__filename) + positions.join(', ') + ']' : '');
}

function failureCategory(error) {
  if (error instanceof assert.AssertionError && !error.generatedMessage) return error.message;
  const message = String(error?.message || '');
  if (error?.code === 'ETIMEDOUT' || /timeout|timed out|超时/i.test(message)) return '操作超时';
  if (/Python networking denied|real-create network blocked/.test(message)) return '测试拦截了范围外的网络访问';
  if (/保存路径|保存文件的扩展名|同名文件已存在/.test(message)) return '应用拒绝了导出保存目标';
  if (/could not be decoded/i.test(message)) return '本机播放器无法解码导出视频';
  if (/无法打开这个文件/.test(message)) return '系统未能打开导出文件';
  if (/小动画合成失败|换页检测失败|幻灯片抽帧失败|提取画面失败/.test(message)) return 'FFmpeg 生成或抽帧失败';
  if (/生成 PPTX 失败/.test(message)) return 'PPTX 生成失败';
  if (/dependencies are missing|offline speech helper is missing|PPTX 环境/.test(message)) return '缺少本机制作依赖';
  if (/ENOENT/.test(message)) return '所需文件或程序不存在';
  if (/EACCES|EPERM/.test(message)) return '访问被拒绝或文件被占用';
  if (/target.*closed|process exited/i.test(message)) return '测试窗口或进程已退出';
  return '操作失败（已隐藏内部信息）';
}

let passed = 0;
let failed = 0;
let skipped = 0;
async function step(label, work, ready = true) {
  if (!ready) {
    skipped++;
    console.log(`[跳过] ${label}：前置步骤未完成`);
    return null;
  }
  console.log(`[开始] ${label}`);
  try {
    const result = await work();
    passed++;
    console.log(`[通过] ${label}`);
    return result ?? true;
  } catch (error) {
    failed++;
    console.error(`[失败] ${label}：${failureLabel(error)}`);
    return null;
  }
}

function runTool(command, args, env, label, timeout = short) {
  const result = spawnSync(command, args, { env, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  assert.ok(result.status === 0, `${label}未正常结束（退出码 ${result.status ?? '未知'}）`);
  return result.stdout;
}

async function isolatedEnvironment(directory) {
  const home = path.join(directory, 'home');
  const local = path.join(home, 'local');
  const roaming = path.join(home, 'roaming');
  const scratch = path.join(directory, 'scratch');
  const guard = path.join(directory, 'python-guard');
  await Promise.all([local, roaming, scratch, guard].map(folder => fs.mkdir(folder, { recursive: true })));
  const guardFile = path.join(guard, 'sitecustomize.py');
  await fs.writeFile(guardFile, pythonNetworkGuard, 'utf8');
  const keep = /^(SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|PATH|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PIANKE_PYTHON|PIANKE_PPTX_PYTHON|PIANKE_FFMPEG|PIANKE_FFPROBE)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  const toolDirs = ['PIANKE_FFMPEG', 'PIANKE_FFPROBE'].map(key => env[key]).filter(value => value && path.isAbsolute(value)).map(value => path.dirname(value));
  env[pathKey] = [...new Set([...toolDirs, env[pathKey]].filter(Boolean))].join(path.delimiter);
  return {
    ...env, APPDATA: roaming, LOCALAPPDATA: local, USERPROFILE: home, HOME: home,
    HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2),
    TEMP: scratch, TMP: scratch, TMPDIR: scratch, XDG_CONFIG_HOME: roaming, XDG_CACHE_HOME: local,
    PIANKE_NO_WEB: '1', TTS_PROVIDER: 'disabled-for-real-create',
    PYTHONPATH: guard, PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8'
  };
}

function verifyPython(env, key) {
  assert.ok(path.isAbsolute(env[key] || ''), `请传入绝对路径 ${key}`);
  runTool(env[key], ['-X', 'utf8', '-c', verifyNetworkGuard, path.join(env.PYTHONPATH, 'sitecustomize.py')], env, 'Python 网络隔离检查');
}

async function closeApp(app, env) {
  if (!app) return;
  const child = app.process();
  try {
    await timed(app.close(), 15000);
  } catch (error) {
    if (child.exitCode === 0) return;
    if (child.exitCode !== null || child.signalCode !== null) throw error;
    if (process.platform === 'win32') {
      runTool(path.join(env.SystemRoot || env.SYSTEMROOT, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], env, '隔离测试进程清理', 10000);
    } else {
      assert.ok(child.kill('SIGKILL'), '未能终止隔离测试进程');
    }
    if (child.exitCode === null && child.signalCode === null) await timed(new Promise(resolve => child.once('exit', resolve)), 10000);
    throw error;
  }
}

async function launch(context) {
  const { electron, executablePath, env, profile } = context;
  assert.equal(context.app, null, '上一个隔离实例尚未关闭');
  context.app = await electron.launch({
    executablePath, cwd: root, env, timeout: short,
    args: [`--user-data-dir=${profile}`, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>']
  });
  const actualPaths = await timed(context.app.evaluate(({ app }) => ({
    profile: app.getPath('userData'), scratch: app.getPath('temp'), web: process.env.PIANKE_NO_WEB
  })));
  assert.ok(samePath(actualPaths.profile, profile), 'Electron 未使用临时工作库');
  assert.ok(samePath(actualPaths.scratch, env.TEMP), 'Electron 未使用临时中转目录');
  assert.equal(actualPaths.web, '1', 'Electron 未禁用应用网页服务');
  context.page = await timed(context.app.firstWindow());
  await timed(context.app.evaluate(({ session, shell }) => {
    const audit = globalThis.__realCreateNetwork = { blocked: 0, receiptUrl: '', exportFile: '' };
    const block = () => {
      audit.blocked++;
      throw new Error('real-create network blocked');
    };
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, callback) => {
      const allowed = /^(?:file:|pianke-media:|blob:|data:|about:|devtools:)/i.test(url);
      if (!allowed) audit.blocked++;
      callback({ cancel: !allowed });
    });
    globalThis.fetch = async () => block();
    const openExternal = shell.openExternal.bind(shell);
    const openPath = shell.openPath.bind(shell);
    shell.openExternal = async url => url === audit.receiptUrl && url ? openExternal(url) : block();
    shell.openPath = async file => file === audit.exportFile && file ? openPath(file) : block();
  }));
  await context.page.waitForFunction(() => typeof window.desk?.demo === 'function', null, { timeout: short });
  const lan = await desk(context, 'lanStatus');
  assert.ok(lan.enabled === false && lan.port === 0 && lan.urls.length === 0, '隔离实例启动了局域网服务');
}

async function stop(context) {
  const app = context.app;
  try {
    const blocked = await timed(app.evaluate(() => globalThis.__realCreateNetwork?.blocked));
    assert.equal(blocked, 0, '应用尝试了测试范围外的网络或系统打开操作');
  } finally {
    await closeApp(app, context.env);
    context.app = null;
    context.page = null;
  }
}

function desk(context, method, args = [], timeout = short) {
  return timed(context.page.evaluate(async ({ method, args }) => {
    const result = await window.desk[method](...args);
    if ((method === 'productionStart' || method === 'productionJob') && result && typeof result === 'object') {
      const { id, project, action, status, returncode } = result;
      return { id, project, action, status, returncode };
    }
    return result;
  }, { method, args }), timeout);
}

async function pickDestination(context, method, destination) {
  await timed(context.app.evaluate(({ dialog }, { method, destination }) => {
    const original = dialog[method];
    dialog[method] = async () => {
      dialog[method] = original;
      return method === 'showSaveDialog' ? { canceled: false, filePath: destination } : { canceled: false, filePaths: [destination] };
    };
  }, { method, destination }));
}

async function demo(context, title, segments) {
  const project = await desk(context, 'demo');
  assert.ok(project?.id === 'demo' && project.segments?.length >= 2, '未读取到内置演示');
  if (!title) return project;
  return desk(context, 'update', [project.id, { title, ...(segments ? { segments } : {}) }]);
}

function ffprobeVideo(file, env, audioRequired) {
  const output = runTool(env.PIANKE_FFPROBE || 'ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', file
  ], env, 'ffprobe');
  const { format, streams } = JSON.parse(output.toString('utf8'));
  assert.ok(Number(format?.duration) > 0 && format.format_name?.split(',').includes('mp4'), '成品不是可读、有时长的 MP4');
  assert.ok(streams?.some(stream => stream.codec_type === 'video' && stream.width > 0 && stream.height > 0), '成品缺少可读视频流');
  if (!audioRequired) {
    assert.equal(streams.some(stream => stream.codec_type === 'audio'), false, '小动画导出了意外音轨');
    return;
  }
  assert.ok(streams.some(stream => stream.codec_type === 'audio' && Number(stream.sample_rate) > 0), '制作成品缺少可读音轨');
  const pcm = runTool(env.PIANKE_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-i', file, '-map', '0:a:0', '-t', '30', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'
  ], env, '实际解码音轨');
  let audible = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    if (Math.abs(pcm.readInt16LE(offset)) >= 100) audible++;
  }
  assert.ok(audible >= 160, '制作音轨未检测到足够的非静音采样');
}

async function exportRow(context, project, kind, file) {
  const matches = (await desk(context, 'exportList')).filter(row =>
    row.projectId === project.id && row.kind === kind && samePath(row.path, file));
  assert.ok(matches.length === 1 && matches[0].id, '本次导出未唯一登记');
  return matches[0];
}

async function waitForJob(context, projectId, job, expected, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await desk(context, 'productionJob', [projectId, job.id]);
    assert.ok(state?.id === job.id && state.project === job.project && state.action === job.action, '任务查询返回了不匹配的任务');
    if (state.status !== 'running') {
      assert.ok(state.status === expected && (expected !== 'done' || state.returncode === 0),
        `制作任务未达到预期终态：${expected}`);
      return state;
    }
    await sleep(350);
  }
  throw new Error('real-create timeout');
}

async function runJob(context, projectId, version, action, timeout, cancel = false) {
  const args = action === 'render' ? [projectId, 'render', 'windows'] : [projectId, action];
  const job = await desk(context, 'productionStart', args, mediaTimeout);
  assert.ok(job?.id && job.project === version && job.action === action, '制作任务未返回匹配的标识');
  try {
    if (cancel) {
      assert.equal(job.status, 'running', '渲染任务未进入可取消状态');
      assert.equal(await desk(context, 'productionJob', [projectId, job.id, true]), true, '取消未被实际接受');
    }
    return await waitForJob(context, projectId, job, cancel ? 'cancelled' : 'done', timeout);
  } catch (error) {
    await desk(context, 'productionJob', [projectId, job.id, true], 12000).catch(() => {});
    throw error;
  }
}

function renderedFile(context, version) {
  assert.ok(typeof version === 'string' && /^[a-z0-9-]+$/.test(version), '制作版本标识不合法');
  return path.join(context.profile, 'production', 'projects', version, 'build', 'final_hardsub.mp4');
}

async function production(context) {
  const segments = [
    { id: 'fixture-light', start: 0, end: 1.4, text: '植物需要光照。' },
    { id: 'fixture-water', start: 1.4, end: 2.8, text: '土干了再浇水。' }
  ];
  verifyPython(context.env, 'PIANKE_PYTHON');
  const project = await demo(context, '离线制作验收', segments);
  const id = project.id;
  await step('production / 打开空草稿与 remix 模式', async () => {
    const opened = await desk(context, 'productionOpen', [id]);
    const modes = Array.isArray(opened.modes) ? opened.modes : opened.modes?.modes;
    assert.ok(opened.canCreate && !opened.hasDraft && !opened.draft && !opened.versions.length, '新演示项目不是空制作状态');
    assert.ok(modes?.some(mode => mode.id === 'remix'), '没有读到 remix 模式');
  });
  const draft = await step('production / 新建 remix 草稿', async () => {
    const result = await desk(context, 'productionCreate', [id, 'remix']);
    assert.ok(result.id && result.mode === 'remix' && result.spec?.pages?.length === segments.length, '新草稿与输入片段不匹配');
    for (const [index, segment] of segments.entries()) {
      const page = result.spec.pages[index];
      assert.ok(page.narration === segment.text && page.citations?.includes(segment.id), '草稿未保留原文和引用');
    }
    return result;
  });
  const originals = [{ title: '光照', narration: '植物需要阳光。' }, { title: '浇水', narration: '先检查泥土。' }];
  const revisions = [{ title: '光照副本', narration: '盆栽需要光线。' }, originals[1]];
  const verifyPages = (entry, pages) => {
    assert.deepEqual(entry?.spec?.pages.map(({ title, narration }) => ({ title, narration })), pages, '版本讲稿没有按预期持久化');
  };
  const saved = await step('production / 保存并读回原版', async () => {
    const result = await desk(context, 'productionSave', [id, originals]);
    assert.equal(result.id, draft.id, '保存错误地改了版本标识');
    verifyPages((await desk(context, 'productionOpen', [id])).draft, originals);
  }, draft);
  const clone = await step('production / 克隆并独立修改副本', async () => {
    const result = await desk(context, 'productionClone', [id]);
    assert.ok(result.id && result.id !== draft.id && !result.hasStoryboard, '未创建独立、可编辑的副本');
    verifyPages(result, originals);
    assert.equal((await desk(context, 'productionOpen', [id])).draft?.id, result.id, '克隆后未选中新版');
    const modified = await desk(context, 'productionSave', [id, revisions]);
    verifyPages(modified, revisions);
    return result;
  }, saved);
  const selected = await step('production / 切回原版', async () => {
    assert.equal(await desk(context, 'productionSelect', [id, draft.id]), true, '选择原版未成功');
    const opened = await desk(context, 'productionOpen', [id]);
    assert.equal(opened.draft?.id, draft.id, '当前制作版本不是原版');
    verifyPages(opened.draft, originals);
    verifyPages(opened.versions.find(version => version.id === clone.id), revisions);
  }, clone);
  const generated = await step('production / 生成分镜并查询成功终态', async () => {
    await runJob(context, id, draft.id, 'generate', mediaTimeout);
    const { draft: generatedDraft } = await desk(context, 'productionOpen', [id]);
    assert.ok(generatedDraft?.id === draft.id && generatedDraft.hasStoryboard, '生成后未读到当前版本分镜');
  }, selected);
  const cancelled = await step('production / 取消真实渲染并等待取消终态', async () => {
    const job = await runJob(context, id, draft.id, 'render', 45000, true);
    const { draft: afterCancel } = await desk(context, 'productionOpen', [id]);
    assert.ok(afterCancel?.id === draft.id && !afterCancel.hasVideo, '取消后不应产生正式成片');
    return job;
  }, generated);
  const rendered = await step('production / 用 Windows 离线配音重新渲染', async () => {
    const job = await runJob(context, id, draft.id, 'render', renderTimeout);
    assert.ok(!cancelled || job.id !== cancelled.id, '重跑复用了已取消的任务');
    const { draft: afterRender } = await desk(context, 'productionOpen', [id]);
    assert.ok(afterRender?.id === draft.id && afterRender.hasVideo, '渲染后未读到当前版本的成片');
    return job;
  }, generated);
  await step('production / 核对成片报告的离线配音后端', async () => {
    const build = path.dirname(renderedFile(context, draft.id));
    const report = JSON.parse(await fs.readFile(path.join(build, 'build-report.json'), 'utf8'));
    assert.equal(report.tts, 'windows', '成片报告未证实使用 Windows 离线配音');
    assert.ok(report.pages === segments.length && report.audio_durations?.length === segments.length &&
      report.audio_durations.every(duration => Number.isFinite(duration) && duration > 0), '成片报告缺少逐页配音时长');
  }, rendered);
  await step('production / 导出成片并探测真实画面和音轨', async () => {
    const file = path.join(context.directory, 'produced.mp4');
    await pickDestination(context, 'showSaveDialog', file);
    assert.equal(await desk(context, 'productionExport', [id], mediaTimeout), true, '制作导出没有成功');
    ffprobeVideo(file, context.env, true);
    const source = renderedFile(context, draft.id);
    assert.ok((await fs.readFile(file)).equals(await fs.readFile(source)), '导出文件不是该版本的成片');
  }, rendered);
  await step('production / 重启桌面后读回版本、分镜和成片状态', async () => {
    await stop(context);
    await launch(context);
    const opened = await desk(context, 'productionOpen', [id]);
    assert.equal(opened.draft?.id, draft.id, '重启后没有保留已选原版');
    assert.equal(opened.versions.length, 2, '重启后版本历史缺失');
    verifyPages(opened.draft, originals);
    verifyPages(opened.versions.find(version => version.id === clone.id), revisions);
    if (generated) assert.equal(opened.draft.hasStoryboard, true, '重启后分镜不可读');
    if (rendered) assert.equal(opened.draft.hasVideo, true, '重启后成片不可读');
  }, selected);
}

async function playExport(context, file) {
  const player = path.join(context.directory, 'player.html');
  const relative = path.relative(path.dirname(player), file);
  assert.ok(inside(path.join(context.profile, 'exports'), file) && inside(context.directory, file) &&
    /^[a-z]+\.mp4$/i.test(path.basename(file)), '播放器只接受本次测试的 MP4');
  const source = relative.split(path.sep).map(encodeURIComponent).join('/');
  await fs.writeFile(player, `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src file:">
    <video muted playsinline src="${source}"></video>`, 'utf8');
  const verifyPlayback = `new Promise((resolve, reject) => {
    const video = document.querySelector('video');
    const deadline = setTimeout(() => reject(new Error('playback timeout')), 15000);
    const fail = () => { clearTimeout(deadline); reject(new Error('exported video could not be decoded')); };
    video.addEventListener('error', fail, { once: true });
    if (video.error || typeof video.requestVideoFrameCallback !== 'function') return fail();
    let firstTime;
    const frame = (_, metadata) => {
      firstTime ??= metadata.mediaTime;
      if (!video.paused && metadata.mediaTime - firstTime >= 0.2) {
        clearTimeout(deadline);
        video.pause();
        resolve({ width: video.videoWidth, height: video.videoHeight, duration: video.duration, frames: metadata.presentedFrames });
      } else {
        video.requestVideoFrameCallback(frame);
      }
    };
    video.muted = true;
    video.requestVideoFrameCallback(frame);
    video.play().catch(fail);
  })`;
  const result = await timed(context.app.evaluate(async ({ BrowserWindow }, { player, verifyPlayback }) => {
    const window = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false }
    });
    try {
      await window.loadFile(player);
      return await window.webContents.executeJavaScript(verifyPlayback, true);
    } finally {
      if (!window.isDestroyed()) window.destroy();
    }
  }, { player, verifyPlayback }));
  assert.ok(result.width > 0 && result.height > 0 && result.duration > 0 && result.frames > 1, '未观察到真实播放和多帧解码');
}

async function animation(context) {
  const project = await demo(context);
  const file = path.join(context.profile, 'exports', 'animation.mp4');
  const exported = await step('animation / 导出动画并校验 MP4', async () => {
    const result = await desk(context, 'exportAnim', [project.id, { savePath: file }], mediaTimeout);
    assert.ok(samePath(result?.file, file) && Number.isFinite(result.seconds) &&
      result.seconds > 0 && result.audio === false, '动画未返回预期的静音 MP4 导出');
    ffprobeVideo(file, context.env, false);
    await exportRow(context, project, 'anim', file);
  });
  await step('animation / 实播并观察解码画面前进', () => playExport(context, file), exported);
}

async function courseware(context) {
  const project = await demo(context);
  const texts = project.segments.slice(0, 2).map(segment => segment.text);
  await step('courseware / 导出 HTML 课件并读回截图和讲者备注', async () => {
    const folder = path.join(context.directory, 'courseware');
    await fs.mkdir(folder);
    await pickDestination(context, 'showOpenDialog', folder);
    const result = await desk(context, 'courseware', [project.id], mediaTimeout);
    assert.ok(result?.file && path.isAbsolute(result.file) && inside(folder, result.file), '课件没有导出到隔离目录');
    const html = await fs.readFile(result.file, 'utf8');
    const images = [...html.matchAll(/<img\b[^>]*\bsrc="(slides\/\d+\.png)"/g)].map(match => match[1]);
    assert.ok(result.slides > 0 && new Set(images).size === result.slides, '课件页数和截图数量不匹配');
    assert.ok(html.includes('class="notes"') && texts.every(text => html.includes(text)), '课件缺少演示字幕备注');
    for (const image of images) {
      const data = await fs.readFile(path.join(path.dirname(result.file), image));
      assert.ok(data.length > 24 && data.subarray(0, 8).equals(pngSignature) &&
        data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0, '课件截图不是有效的 PNG 画面');
    }
    await exportRow(context, project, 'courseware', result.file);
  });
  await step('courseware / 导出 PPTX 并读回嵌图和讲者备注', async () => {
    verifyPython(context.env, 'PIANKE_PPTX_PYTHON');
    const status = await desk(context, 'pptxStatus');
    assert.ok(status?.ready && samePath(status.python, context.env.PIANKE_PPTX_PYTHON), 'PPTX 未使用指定的可用 Python');
    const file = path.join(context.profile, 'exports', 'courseware.pptx');
    const result = await desk(context, 'exportPptx', [project.id, { savePath: file }], mediaTimeout);
    assert.ok(samePath(result?.file, file) && result.slides > 0, 'PPTX 未导出到隔离目标');
    const readback = runTool(context.env.PIANKE_PPTX_PYTHON, ['-X', 'utf8', '-c', readPptx, file], context.env, 'PPTX 读回');
    const pages = JSON.parse(readback.toString('utf8'));
    assert.equal(pages.length, result.slides, 'PPTX 读回页数不正确');
    assert.ok(pages.every(page => page.pictures > 0), 'PPTX 有幻灯片缺少可解码的嵌入图片');
    assert.ok(texts.every(text => pages.some(page => page.notes.includes(text))), 'PPTX 缺少演示字幕讲者备注');
    await exportRow(context, project, 'pptx', file);
  });
}

async function withReceipt(work) {
  const route = '/receipt/' + randomUUID();
  let seen;
  let resolveReceipt;
  const received = new Promise(resolve => { resolveReceipt = resolve; });
  const server = http.createServer((request, response) => {
    const mode = request.headers['sec-fetch-mode'];
    if (request.method !== 'GET' || request.url !== route || request.socket.remoteAddress !== '127.0.0.1' ||
        !request.headers['user-agent'] || (mode && mode !== 'navigate')) {
      response.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    const receipt = { route: request.url, method: request.method };
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close',
      'Content-Security-Policy': "default-src 'none'"
    });
    response.once('finish', () => {
      seen = receipt;
      resolveReceipt(receipt);
    });
    response.end('<!doctype html><meta charset="utf-8"><title>Pianke test receipt</title><p>Local Pianke test receipt. You may close this tab.</p>');
  });
  try {
    await timed(new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    }), 5000);
    const url = `http://127.0.0.1:${server.address().port}${route}`;
    await work({
      url,
      async confirm() {
        const receipt = seen || await timed(received, short);
        assert.ok(receipt.route === route && receipt.method === 'GET', '未收到真实浏览器的唯一页面访问');
      }
    });
  } finally {
    if (server.listening) {
      await timed(new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }), 5000);
    }
  }
}

async function exportOpen(context) {
  const title = 'Local-Export-' + randomUUID();
  const project = await demo(context, title);
  const file = path.join(context.profile, 'exports', 'opened.html');
  const entry = await step('export-open / 新导出 HTML 并定位本次记录', async () => {
    const result = await desk(context, 'exportInfographic', [project.id, { savePath: file }]);
    assert.ok(result?.ok === true && samePath(result.path, file), '未得到本次 HTML 导出');
    return exportRow(context, project, 'infographic', file);
  });
  await step('export-open / 系统真实打开该 HTML 并接收访问回执', async () => {
    const html = await fs.readFile(file, 'utf8');
    assert.ok(html.includes(`<h1>${title}</h1>`) && html.includes('</body>'), '导出的 HTML 缺少本次唯一内容');
    assert.ok(!/<(?:script|link|iframe|frame|object|embed|img|audio|video|source|form|base|svg)\b|<meta\b[^>]*http-equiv|\bon[a-z]+\s*=|@import\b|\burl\s*\(/i.test(html),
      '应用生成的长图 HTML 含意外的活动内容或外部资源引用');
    await withReceipt(async ({ url, confirm }) => {
      const fileUrl = pathToFileURL(file).href;
      const nonce = randomUUID();
      const receiptScript = `<script nonce="${nonce}">addEventListener('load', () => {
        const expected = new URL(${JSON.stringify(fileUrl)});
        if (location.protocol === 'file:' && decodeURIComponent(location.pathname) === decodeURIComponent(expected.pathname) &&
            document.querySelector('h1')?.textContent === ${JSON.stringify(title)}) location.replace(${JSON.stringify(url)});
      }, { once: true });</script>`;
      const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">`;
      const instrumented = html.replace(/<head>/i, '$&' + csp).replace('</body>', receiptScript + '</body>');
      await fs.writeFile(file, instrumented, 'utf8');
      try {
        await permitSystemOpen(context, { exportFile: file }, async () => {
          assert.equal(await desk(context, 'exportOpen', [entry.id]), true, '系统打开导出记录失败');
          await confirm();
        });
      } finally {
        await fs.writeFile(file, html, 'utf8');
      }
    });
  }, entry);
}

async function permitSystemOpen(context, allowed, work) {
  await timed(context.app.evaluate((_, allowed) => Object.assign(globalThis.__realCreateNetwork, allowed), allowed));
  try {
    await work();
  } finally {
    await timed(context.app.evaluate(() => {
      globalThis.__realCreateNetwork.receiptUrl = '';
      globalThis.__realCreateNetwork.exportFile = '';
    }));
  }
}

async function external(context) {
  await step('external / 系统浏览器打开本机唯一网页并接收访问回执', () => withReceipt(({ url, confirm }) =>
    permitSystemOpen(context, { receiptUrl: url }, async () => {
      await desk(context, 'openExternal', [url]);
      await confirm();
    })
  ));
}

function selectedGroups(argv) {
  let selector = process.env.PIANKE_REAL_CREATE_GROUPS || '';
  if (argv.length) {
    const inline = /^--groups?=(.+)$/.exec(argv[0]);
    if (argv.length === 1 && inline) selector = inline[1];
    else if (argv.length === 2 && /^--groups?$/.test(argv[0])) selector = argv[1];
    else throw new assert.AssertionError({ message: '参数不合法；请使用 --help 或 --groups production,animation' });
  }
  const chosen = selector ? selector.split(',').map(group => group.trim()) : groups;
  assert.ok(chosen.length && chosen.every(group => groups.includes(group)), '分组名称无效；请使用 --help 查看');
  return groups.filter(group => chosen.includes(group));
}

async function exercise() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') {
    console.log(`Usage: node tests/real-create.cjs [--groups ${groups.join(',')}]`);
    console.log('Requires PIANKE_TEST_EXE; production also requires PIANKE_PYTHON, PPTX requires PIANKE_PPTX_PYTHON.');
    return;
  }
  const chosen = selectedGroups(argv);
  const executable = process.env.PIANKE_TEST_EXE?.trim();
  assert.ok(process.platform === 'win32', '此桌面实测脚本需要 Windows');
  assert.ok(path.isAbsolute(executable || ''), '请设置 PIANKE_TEST_EXE 为测试版可执行文件的绝对路径');
  const executablePath = await fs.realpath(executable);
  assert.ok((await fs.stat(executablePath)).isFile(), '测试版可执行文件不可用');
  const harness = process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  );
  const { _electron: electron } = require(harness);
  const handlers = { production, animation, courseware, 'export-open': exportOpen, external };
  const tempBase = await fs.realpath(os.tmpdir());
  const temp = await fs.mkdtemp(path.join(tempBase, 'pianke-real-create-'));
  try {
    for (const group of chosen) {
      const directory = path.join(temp, group);
      const context = { electron, executablePath, directory, profile: path.join(directory, 'profile'), app: null, page: null };
      try {
        const launched = await step(`${group} / 启动并校验隔离桌面`, async () => {
          context.env = await isolatedEnvironment(directory);
          await launch(context);
        });
        if (launched) await handlers[group](context);
      } catch (error) {
        failed++;
        console.error(`[失败] ${group} / 组准备：${failureLabel(error)}`);
      } finally {
        if (context.app) await step(`${group} / 关闭本次隔离桌面`, () => stop(context));
      }
    }
  } finally {
    await step('清理本次临时目录', async () => {
      const resolved = await fs.realpath(temp);
      assert.ok(samePath(resolved, temp) && inside(tempBase, resolved) && path.basename(resolved).startsWith('pianke-real-create-'), '临时目录边界验证失败');
      await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    });
  }
  console.log(`验收汇总：通过 ${passed}，失败 ${failed}，跳过 ${skipped}`);
  if (failed || skipped) process.exitCode = 1;
}

exercise().catch(error => {
  console.error(`[失败] 验收初始化：${failureLabel(error)}`);
  process.exitCode = 1;
});
