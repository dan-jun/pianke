'use strict';

// D:/node.exe tests/real-deskplus.cjs [vision|vision-qa|vision-summary|vision-demo-translate|vision-translate|vision-ocr|transcribe|queue ...]
// Set PIANKE_TEST_EXE to the packaged .exe. Vision and queue use the local server on 8080.
// For transcribe, set PIANKE_TEST_MODEL_DIR to the faster-whisper cache root.
// Use python.exe on PATH or set PIANKE_TEST_PYTHON to an existing interpreter with faster_whisper.
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual, promisify } = require('node:util');

const exec = promisify(execFile);
const root = path.join(__dirname, '..');
const baseUrl = 'http://127.0.0.1:8080/v1';
const uiTimeout = 20_000;
const asrTimeout = 240_000;
const visionSetupBudget = 60_000;
// Frame QA and the six-frame summary each use one request with a 360 s loopback limit.
const singleRequestVisionTimeout = visionSetupBudget + 360_000;
// Loopback OCR and translation run serially. Allow 150 s per sample (observed 30–120 s).
const perSampleBudget = 150_000;
const visionProgressInterval = 30_000;
const sampleInterval = 5;
const translationDuration = 19.5;
const summaryFrames = 6;
const demoRegion = { x: 0.05, y: 0.32, width: 0.65, height: 0.30 };
const watering = /[浇澆]水/;
const soil = /土壤|盆土|表土|泥土/;
const wateringTitle = /[浇澆]水(?:之)?前[检檢]查土壤/;
const light = /光照|日照|[阳陽]光|光[线線]|明亮|暴[晒曬]/;
const leaves = /[叶葉](?:片|子)|枯[叶葉]/;
const missingModel = /模型未配置|模型设置.{0,10}配置.{0,10}密钥|DEEPSEEK_API_KEY/;
const huihuiSpeech = '种花时要注意光照。给花草浇水之前，先检查土壤是否干燥。平时还要定期检查叶片，及时清理枯叶。';
const englishSource = ['Check the soil before watering.', 'Wait until the surface is dry.'];
const translatedWateringTitle = /[浇澆]水(?:之)?前.{0,7}(?:[检檢]查|查看|[确確][认認]).{0,8}(?:土壤|盆土|表土|泥土)/;
const drySurface = /(?:等|待|直到).{0,10}(?:表面|表层|表土).{0,8}干|(?:表面|表层|表土).{0,8}干.{0,8}(?:再|才|后)/;
const exampleTerms = /[浇澆]水|土壤|盆土|表土|泥土|[检檢]查|查看|[确確][认認]|光照|日照|[阳陽]光|光[线線]|明亮|暴[晒曬]|[叶葉][片子]|枯[叶葉]|表面|表[层層]|[干乾]燥|[干乾]透|[干乾]了|check|soil|before|watering|wait|surface|dry/giu;

class TestFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new TestFailure(message);
}

function failureText(error) {
  const positions = (error?.stack || '').split('\n').slice(1)
    .filter(line => line.trimStart().startsWith('at ') && line.includes(__filename))
    .map(line => line.match(/:(\d+):(\d+)\)?$/)?.[0].replace(/\)$/, ''))
    .filter(Boolean).slice(0, 3);
  return failureCategory(error) + (positions.length ? ' [' + path.basename(__filename) + positions.join(', ') + ']' : '');
}

function failureCategory(error) {
  if (error instanceof TestFailure) return error.message;
  if (error?.name === 'TimeoutError') return '等待应用界面超时。';
  if (error instanceof SyntaxError) return '应用或测试工具返回的数据格式无效。';
  if (/target.*closed|execution context was destroyed/i.test(String(error?.message || ''))) return '测试窗口或进程已关闭。';
  if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(error?.code)) {
    return '本地文件或程序访问失败（' + error.code + '）。';
  }
  return knownFailure(String(error?.message || '')) || '应用或测试工具返回异常，原始输出已省略。';
}

function knownFailure(message) {
  if (/超时|timed out|timeout/i.test(message)) return '操作超时。';
  if (/没有在选定的区域里识别到文字|其余画面未识别到文字/.test(message)) return '选区未识别到文字。';
  if (/格式有误|缺少文字字段|结果格式无效|引用无效/.test(message)) return '模型返回的结果结构无效。';
  if (/未返回完整结果/.test(message)) return '模型返回的结果不完整。';
  if (/无法启动 ffmpeg|抽样画面失败|无法读取画面图片/i.test(message)) return '抽帧或画面读取失败。';
  if (/模型连接失败/.test(message)) return '无法连接本地模型。';
  if (/项目正在处理|项目正在生成/.test(message)) return '应用仍有任务在处理该项目。';
  if (/画面识别失败/.test(message)) return '模型未能识别画面。';
  return '';
}

async function within(work, ms, message) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new TestFailure(message)), ms); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function evaluate(surface, fn, input, timeout = uiTimeout) {
  return within(surface.evaluate(fn, input), timeout, '应用接口未按时返回。');
}

function isolatedEnv(directory) {
  const inherited = new Set([
    'PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'NUMBER_OF_PROCESSORS'
  ]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toUpperCase())));
  return {
    ...env,
    APPDATA: directory, LOCALAPPDATA: directory, HOME: directory, USERPROFILE: directory,
    TEMP: directory, TMP: directory, TMPDIR: directory,
    HF_HOME: path.join(directory, 'hf'), HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    HF_HUB_DISABLE_TELEMETRY: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    PIANKE_NO_WEB: '1'
  };
}

function systemTool(name, directory = 'System32') {
  return path.join(process.env.SystemRoot || 'C:\\Windows', directory, name);
}

async function launch(ctx) {
  ctx.networkReady = false;
  ctx.app = await ctx.electron.launch({
    executablePath: ctx.executable,
    cwd: ctx.directory,
    env: ctx.env,
    timeout: 30_000,
    args: [
      '--user-data-dir=' + ctx.profile,
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'
    ]
  });
  const state = await evaluate(ctx.app, ({ app }) => ({
    packaged: app.isPackaged,
    executable: app.getPath('exe'),
    profile: app.getPath('userData'),
    session: app.getPath('sessionData'),
    temp: app.getPath('temp'),
    webDisabled: process.env.PIANKE_NO_WEB === '1'
  }));
  check(state.packaged && path.relative(ctx.executable, state.executable) === '',
    '须由 PIANKE_TEST_EXE 启动打包应用。');
  check([state.profile, state.session].every(folder => path.relative(ctx.profile, folder) === '') &&
    path.relative(ctx.directory, state.temp) === '' && state.webDisabled,
    '应用须使用临时用户目录、会话目录和暂存目录，并关闭网页服务。');

  // Leave real responses untouched. Only the two expected loopback routes may receive requests.
  await evaluate(ctx.app, ({ app, session, shell }, { url, allowModel }) => {
    const audit = globalThis.__deskplusNetwork = { blocked: 0, requests: [] };
    const fetchReal = globalThis.fetch.bind(globalThis);
    const block = () => {
      audit.blocked += 1;
      throw new Error('Deskplus test blocked a request');
    };
    globalThis.fetch = async (input, init = {}) => {
      const address = String(input?.url ?? input);
      const method = (init.method || input?.method || 'GET').toUpperCase();
      const models = address === url + '/models' && method === 'GET';
      const chat = address === url + '/chat/completions' && method === 'POST';
      const headers = new Headers(init.headers ?? input?.headers);
      if (!allowModel || (!models && !chat) || headers.has('Authorization') || headers.has('Cookie')) block();

      const body = chat ? JSON.parse(init.body) : {};
      const images = (body.messages || []).flatMap(message => Array.isArray(message.content) ? message.content : [])
        .filter(item => item.type === 'image_url');
      if (images.some(item => !/^data:image\/(?:jpeg|png);base64,./.test(item.image_url?.url || ''))) block();
      const system = Array.isArray(body.messages) ? body.messages.find(message => message.role === 'system')?.content : null;
      const request = {
        route: models ? 'models' : 'chat', model: body.model, images: images.length,
        targetSimplifiedChinese: typeof system === 'string' && /翻译.{0,12}简体中文/.test(system),
        ok: false, status: null, failure: null
      };
      audit.requests.push(request);
      try {
        const response = await fetchReal(input, { ...init, redirect: 'error' });
        request.ok = response.ok;
        request.status = response.status;
        return response;
      } catch (error) {
        request.failure = init.signal?.aborted ? 'timeout' : 'connection';
        throw error;
      }
    };
    shell.openExternal = async () => block();
    const guardRenderer = () => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, done) => {
        const allowed = /^(?:file|pianke-media|data|blob|devtools|about):/.test(details.url);
        if (!allowed) audit.blocked += 1;
        done({ cancel: !allowed });
      });
    };
    if (app.isReady()) guardRenderer();
    else app.once('ready', guardRenderer);
  }, { url: baseUrl, allowModel: ctx.name !== 'transcribe' });
  ctx.networkReady = true;

  ctx.page = await within(ctx.app.firstWindow(), 30_000, '打包应用没有打开首个窗口。');
  ctx.page.setDefaultTimeout(uiTimeout);
  await ctx.page.locator('#projects [data-project="demo"]').waitFor();
  const lanDisabled = await evaluate(ctx.page, async () => {
    const lan = await window.desk.lanStatus();
    return lan.enabled === false && lan.port === 0 && lan.urls.length === 0;
  });
  check(lanDisabled, '桌面测试期间开启了局域网服务。');
}

async function close(ctx) {
  const child = ctx.app.process();
  check(childRunning(child), '打包应用在正常关闭前已退出。' + exitStatus(child));
  await within(ctx.app.close(), 12_000, '打包应用未按时正常退出。');
  if (childRunning(child)) await within(once(child, 'exit'), 8_000, '未收到打包应用的退出事件。');
  ctx.app = null;
  check(child.exitCode === 0 && child.signalCode === null, '打包应用异常退出。' + exitStatus(child));
}

function childRunning(child) {
  return child.exitCode === null && child.signalCode === null;
}

function exitStatus(child) {
  return '退出码 ' + child.exitCode + '，信号 ' + child.signalCode + '。';
}

async function terminate(ctx) {
  const child = ctx.app?.process();
  if (!child || !childRunning(child)) return;
  check(Number.isInteger(child.pid) && child.pid > 0, '未取得本次测试进程的 PID。');
  let treeTerminated = false;
  try {
    await exec(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { env: ctx.env, cwd: ctx.directory, windowsHide: true, timeout: 10_000 });
    treeTerminated = true;
  } catch {
    if (childRunning(child)) child.kill();
  }
  if (childRunning(child)) await within(once(child, 'exit'), 8_000, '无法结束打包应用。');
  check(treeTerminated, '无法确认本次测试应用的所有子进程均已结束。');
}

function requestAudit(ctx, consume, timeout) {
  return evaluate(ctx.app, (_electron, consume) => {
    const network = globalThis.__deskplusNetwork;
    return { blocked: network.blocked, requests: consume ? network.requests.splice(0) : network.requests };
  }, consume, timeout);
}

async function readRequests(ctx) {
  const audit = await requestAudit(ctx, true);
  check(audit.blocked === 0, '应用尝试了测试范围外的网络请求。');
  return audit.requests;
}

async function withVisionProgress(ctx, frames, timeout, action) {
  const started = Date.now();
  ctx.report('等待画面结果', { sampledFrames: frames, timeoutSeconds: timeout / 1000 });
  const reportProgress = async () => {
    const elapsedSeconds = Math.round((Date.now() - started) / 1000);
    try {
      const { requests, blocked } = await requestAudit(ctx, false, 3_000);
      const calls = requests.filter(request => request.route === 'chat');
      ctx.report('视觉请求进度', {
        elapsedSeconds, blocked, sent: calls.length,
        waitingForHeaders: calls.filter(call => call.status === null && !call.failure).length,
        imageCounts: calls.map(call => call.images), httpStatuses: calls.map(call => call.status),
        timeouts: calls.filter(call => call.failure === 'timeout').length,
        connectionFailures: calls.filter(call => call.failure === 'connection').length
      });
    } catch {
      ctx.report('视觉请求进度', { elapsedSeconds, auditAvailable: false });
    }
  };
  let poll;
  const timer = setInterval(() => {
    if (!poll) poll = reportProgress().finally(() => { poll = null; });
  }, visionProgressInterval);
  try {
    return await action();
  } finally {
    clearInterval(timer);
    if (poll) await poll;
    await reportProgress();
  }
}

function checkModelRequests(requests, model, imageCount, expectedCount) {
  check(requests.length > 0 && (expectedCount === undefined || requests.length === expectedCount) &&
    requests.every(request => request.route === 'chat' && request.ok &&
      request.model === model && request.images === imageCount),
  '本地模型请求的数量、模型、图片数或响应状态不匹配。');
}

// Complete only the native file/confirmation interaction. The application still runs its handlers.
function selectDialog(ctx, method, option, expected, response) {
  return evaluate(ctx.app, ({ dialog }, spec) => {
    const original = dialog[spec.method];
    dialog[spec.method] = async (...args) => {
      dialog[spec.method] = original;
      if (args.at(-1)?.[spec.option] !== spec.expected) throw new Error('Unexpected native dialog');
      return spec.response;
    };
  }, { method, option, expected, response });
}

async function waitOutcome(page, { success, text = '', error = '#toast.error:not([hidden])', timeout = uiTimeout, detail }) {
  let result;
  try {
    result = await page.waitForFunction(({ success, text, error }) => {
      const target = document.querySelector(success);
      if (target && target.textContent.includes(text)) return { ok: true };
      const message = error && document.querySelector(error)?.textContent.trim();
      return message ? { ok: false, message } : false;
    }, { success, text, error }, { timeout });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    throw new TestFailure(detail + ' 等待 ' + timeout / 1000 + ' 秒后界面仍未返回结果。');
  }
  const outcome = await result.jsonValue();
  if (!outcome.ok) throw new TestFailure(detail + ' ' + (knownFailure(outcome.message) || '界面已报告错误。'));
}

function waitToast(page, text, detail, timeout = uiTimeout) {
  return waitOutcome(page, { success: '#toast:not([hidden]):not(.error)', text, detail, timeout });
}

async function configureCompat(ctx) {
  const { page } = ctx;
  ctx.stage('在设置中探测并保存本地模型');
  await page.locator('#settings-open').click();
  await page.locator('#model-hint').filter({ hasText: /密钥/ }).waitFor();
  await page.locator('#model-provider').selectOption('compat');
  await page.locator('#model-base').waitFor();
  await page.locator('#model-base').fill(baseUrl);
  check(await page.locator('#model-key').inputValue() === '', '测试模型接口须免密钥。');
  await page.locator('#probe-compat-models').click();
  await page.waitForFunction(() => {
    const status = document.querySelector('#compat-probe-status').textContent;
    return status && !status.startsWith('正在探测');
  });
  const model = (await page.locator('#model-name').inputValue()).trim();
  check(model && /^发现 \d+ 个模型/.test(await page.locator('#compat-probe-status').textContent()),
    '本地模型服务未返回可选模型。');
  const probes = await readRequests(ctx);
  check(probes.length === 1 && probes[0].route === 'models' && probes[0].ok, '设置页没有成功探测本地接口。');

  await page.locator('#model-vision').fill(model);
  await page.locator('#model-form button[type=submit]').click();
  await waitOutcome(page, { success: '#toast:not([hidden]):not(.error)', text: '模型设置已保存',
    error: '#model-error', detail: '应用未保存本地模型设置。' });
  const settings = await evaluate(page, () => window.desk.modelStatus());
  check(settings.provider === 'compat' && settings.configured && settings.isLocal &&
    settings.baseUrl === baseUrl && settings.model === model && settings.visionModel === model &&
    !settings.hasSavedKey && !settings.environmentKey, '正文和视觉模型未使用探测所得的免密本地配置。');
  await page.locator('#model-cancel').click();
  return model;
}

function getProject(page, id) {
  return evaluate(page, async id => (await window.desk.list()).projects.find(project => project.id === id), id);
}

async function importMedia(ctx, file) {
  await selectDialog(ctx, 'showOpenDialog', 'title', '导入视频、音频或字幕', { canceled: false, filePaths: [file] });
  await ctx.page.locator('#new-project').click();
  await waitToast(ctx.page, '已导入文件', '应用未导入测试媒体。');
  const title = path.parse(file).name;
  const project = await evaluate(ctx.page, async title => (await window.desk.list()).projects.find(item => item.title === title), title);
  check(project?.id !== 'demo' && project?.media && project.segments.length === 0, '应导入一个初始无字幕的媒体项目。');
  check(await ctx.page.locator('#project-title').textContent() === title, '导入的媒体未显示在工作区。');
  return project.id;
}

async function mediaDuration(page, video) {
  await page.waitForFunction(video => {
    const media = document.querySelector('#media');
    return media.readyState >= 2 && Number.isFinite(media.duration) && media.duration > 0 &&
      (video ? media.videoWidth > 0 : media.videoWidth === 0);
  }, video);
  return evaluate(page, () => document.querySelector('#media').duration);
}

function waitTime(page, time) {
  return page.waitForFunction(time => {
    const media = document.querySelector('#media');
    return !media.seeking && media.readyState >= 2 && Math.abs(media.currentTime - time) < 0.15;
  }, time);
}

async function seek(page, time) {
  await page.locator('#media-position').fill(String(time));
  await waitTime(page, time);
}

function normalize(value) {
  return String(value || '').normalize('NFKC').replace(/[^\p{Letter}\p{Number}]/gu, '');
}

function exampleText(value) {
  if (typeof value !== 'string') return null;
  return {
    length: value.length,
    hanCharacters: (value.match(/\p{Script=Han}/gu) || []).length,
    latinCharacters: (value.match(/\p{Script=Latin}/gu) || []).length,
    sampleTerms: [...new Set(value.match(exampleTerms) || [])].slice(0, 16)
  };
}

function cueSummary(cues) {
  if (!Array.isArray(cues)) return { cueCount: null, samples: [] };
  return {
    cueCount: cues.length,
    samples: cues.slice(0, 8).map(cue => ({
      start: Number.isFinite(cue?.start) ? cue.start : null,
      end: Number.isFinite(cue?.end) ? cue.end : null,
      text: exampleText(cue?.text)
    }))
  };
}

function cueTimes(cues, duration, tail = 0.1) {
  check(Array.isArray(cues) && cues.length > 0, '应生成非空的带时间字幕。');
  let previous = 0;
  for (const { start, end, text } of cues) {
    check(Number.isFinite(start) && Number.isFinite(end) && start >= previous && start < duration &&
      end > start && end <= duration + tail && normalize(text), '字幕文字或时间范围无效。');
    previous = start;
  }
}

function checkWateringSample(cues, duration, pattern) {
  // The final sample ends exactly at the requested duration, even between grid points.
  cueTimes(cues, duration, 0);
  check(cues.every(({ start, end }, index) => Number.isInteger(start / sampleInterval) &&
    (Number.isInteger(end / sampleInterval) || (index === cues.length - 1 && end === duration))),
  '画面字幕须对齐采样点，末段可在采样时长处结束。');
  const cue = cues.find(({ start, end, text }) => start <= 15 && end > 15 && pattern.test(normalize(text)));
  check(cue, '15 秒的采样字幕未识别到「浇水前检查土壤」。');
  return cue;
}

function checkCitations(result, demo) {
  const ids = new Set(demo.segments.map(cue => cue.id));
  check(Array.isArray(result.citations) && result.citations.every(id => ids.has(id)), '结果引用了不存在的原字幕。');
}

async function loadDemo(page) {
  const demo = await getProject(page, 'demo');
  const duration = await mediaDuration(page, true);
  check(duration > 30 && demo?.segments.some(cue => watering.test(cue.text) && soil.test(cue.text)),
    '内置示例应带视频和盆栽养护字幕。');
  return { demo, duration };
}

async function testFrameQuestion(ctx) {
  const { page } = ctx;
  const model = await configureCompat(ctx);
  const { demo } = await loadDemo(page);
  ctx.stage('示例截帧问答与画面跳转');
  const question = '这张图的标题给出了什么建议？说明浇水前应该做什么。';
  await seek(page, 15);
  await page.locator('#qa-tab').click();
  await page.locator('#web-search-toggle').uncheck();
  await page.locator('#use-frame').check();
  await page.locator('#qa-question').fill(question);
  await withVisionProgress(ctx, 1, singleRequestVisionTimeout, async () => {
    await page.locator('#ask-question').click();
    await waitOutcome(page, { success: '#qa-result .result-text', error: '#assistant-notice.error',
      timeout: singleRequestVisionTimeout, detail: '示例的画面问答失败。' });
  });
  const answer = (await getProject(page, 'demo'))?.answers?.at(-1);
  ctx.report('示例问答结果', {
    frameTime: Number.isFinite(answer?.frameTime) ? answer.frameTime : null,
    citationCount: Array.isArray(answer?.citations) ? answer.citations.length : null,
    text: exampleText(answer?.text)
  });
  check(answer?.question === question && Math.abs(answer.frameTime - 15) < 0.15, '回答未关联提问所在的画面时间。');
  const answerText = normalize(answer.text);
  check(watering.test(answerText) && soil.test(answerText) &&
    /[浇澆]水.{0,8}前.{0,20}(?:[检檢]查|查看|[确確][认認]|察看|[观觀]察)|(?:先|[检檢]查).{0,36}(?:再|後|后|才).{0,12}[浇澆]水/.test(answerText),
  '回答应表达先检查土壤，再浇水。');
  checkCitations(answer, demo);
  checkModelRequests(await readRequests(ctx), model, 1, 1);
  await seek(page, 2);
  await page.locator('#qa-result').getByRole('button', { name: '画面 00:15', exact: true }).click();
  await waitTime(page, 15);
}

async function testFrameSummary(ctx) {
  const { page } = ctx;
  const model = await configureCompat(ctx);
  const { demo, duration } = await loadDemo(page);
  ctx.stage('六帧画面摘要与时间定位');
  await page.locator('#notes-tab').click();
  await withVisionProgress(ctx, summaryFrames, singleRequestVisionTimeout, async () => {
    await page.locator('#summarize-frames').click();
    await waitOutcome(page, { success: '#learning-results .result-text', timeout: singleRequestVisionTimeout,
      detail: '应用未生成示例的画面摘要。' });
  });
  const visual = (await getProject(page, 'demo'))?.learning?.visual;
  ctx.report('示例摘要结果', {
    frameTimes: Array.isArray(visual?.frameTimes) ? visual.frameTimes.slice(0, summaryFrames).map(time =>
      Number.isFinite(time) ? time : null) : null,
    citationCount: Array.isArray(visual?.citations) ? visual.citations.length : null,
    text: exampleText(visual?.text)
  });
  const summary = normalize(visual?.text);
  check(light.test(summary) && watering.test(summary) && soil.test(summary) && leaves.test(summary),
    '画面摘要应涵盖光照、浇水前看土壤和叶片养护。');
  checkCitations(visual, demo);
  check(Array.isArray(visual.frameTimes) && visual.frameTimes.length === summaryFrames &&
    visual.frameTimes.every((time, index) => Math.abs(time - duration * (index + 0.5) / summaryFrames) < 0.02),
  '画面摘要时间应对应视频的六个抽样点。');
  checkModelRequests(await readRequests(ctx), model, summaryFrames, 1);
  const chips = page.locator('#learning-results .result-card').filter({ hasText: '六个抽样画面' })
    .locator('.citations').last().locator('button');
  check(await chips.count() === summaryFrames, '摘要界面未显示六个画面的时间按钮。');
  await chips.nth(2).click();
  await waitTime(page, visual.frameTimes[2]);
}

async function translateSample(ctx, model, project, duration) {
  const { page } = ctx;
  const input = { interval: sampleInterval, duration: Math.min(duration, translationDuration), region: demoRegion };
  const frames = Math.ceil(input.duration / input.interval);
  const timeout = visionSetupBudget + frames * perSampleBudget;
  const translation = await withVisionProgress(ctx, frames, timeout, () => within(page.evaluate(
    ({ id, input }) => window.desk.translateVision(id, input), { id: project.id, input }
  ), timeout, '画面翻译等待 ' + timeout / 1000 + ' 秒后仍未返回结果。'));
  ctx.report('示例画面译文结果', {
    frames: Number.isInteger(translation?.frames) ? translation.frames : null,
    uniqueFrames: Number.isInteger(translation?.uniqueFrames) ? translation.uniqueFrames : null,
    failedFrames: Number.isInteger(translation?.failedFrames) ? translation.failedFrames : null,
    ...cueSummary(translation?.segments)
  });
  check(translation?.frames === frames && Number.isInteger(translation.uniqueFrames) && translation.uniqueFrames > 0 &&
    translation.uniqueFrames <= translation.frames && translation.failedFrames === 0,
  '画面翻译须产出预期数量的采样，且所有采样识别成功。');
  const requests = await readRequests(ctx);
  checkModelRequests(requests, model, 1, translation.uniqueFrames);
  check(requests.every(request => request.targetSimplifiedChinese), '模型请求须指定译入简体中文。');
  const saved = await getProject(page, project.id);
  check(isDeepStrictEqual(saved?.visionSubs, translation.segments) && isDeepStrictEqual(saved.segments, project.segments) &&
    saved.visionMeta?.interval === sampleInterval, '译文及时间应保存到画面字幕，原字幕应可照常读取。');
  const translated = checkWateringSample(translation.segments, input.duration, translatedWateringTitle);
  return { translated, segments: translation.segments };
}

async function checkVisionLine(page, translated, duration) {
  await evaluate(page, () => window.refreshProjects());
  await seek(page, (translated.start + Math.min(translated.end, duration)) / 2);
  const line = page.locator('#vision-line');
  await line.waitFor();
  check(normalize(await line.textContent()) === normalize(translated.text), '播放器未按时间显示对应的画面译文。');
}

async function testDemoTranslation(ctx) {
  const model = await configureCompat(ctx);
  const { demo, duration } = await loadDemo(ctx.page);
  ctx.stage('核对内置示例的画面字幕、原字幕与播放器显示');
  const { translated } = await translateSample(ctx, model, demo, duration);
  await checkVisionLine(ctx.page, translated, duration);
}

async function writeEnglishExample(ctx) {
  const png = await evaluate(ctx.page, lines => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const drawing = canvas.getContext('2d');
    drawing.fillStyle = '#14212b';
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    drawing.fillStyle = '#fff';
    drawing.font = 'bold 44px Arial, sans-serif';
    lines.forEach((line, index) => drawing.fillText(line, 92, 305 + index * 65));
    return canvas.toDataURL('image/png').split(',')[1];
  }, englishSource);
  const still = path.join(ctx.directory, 'english-title.png');
  const video = path.join(ctx.directory, 'english-title.mp4');
  await fs.writeFile(still, Buffer.from(png, 'base64'));
  try {
    await exec('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-loop', '1', '-framerate', '10', '-i', still,
      '-t', String(translationDuration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', '-n', video
    ], { cwd: ctx.directory, env: ctx.env, windowsHide: true, timeout: 30_000 });
  } catch (error) {
    if (error.killed) throw new TestFailure('生成英文样片超时。');
    throw new TestFailure('无法用本地 FFmpeg 生成英文样片。' + failureCategory(error));
  }
  check(await fileExists(video), '英文样片未生成。');
  return video;
}

async function testEnglishTranslation(ctx) {
  const { page } = ctx;
  const model = await configureCompat(ctx);
  ctx.stage('生成仅含英文画面文字的临时样片');
  const video = await writeEnglishExample(ctx);
  const id = await importMedia(ctx, video);
  const project = await getProject(page, id);
  const duration = await mediaDuration(page, true);
  check(Math.abs(duration - translationDuration) < 0.1, '英文样片时长无效。');
  ctx.report('英文样片原文', { source: englishSource, target: '简体中文' });

  ctx.stage('核对英文画面到简体中文的语义、时间与播放器显示');
  const { translated, segments } = await translateSample(ctx, model, project, duration);
  check(segments.every(({ text }) => {
    const content = normalize(text);
    return translatedWateringTitle.test(content) && drySurface.test(content) &&
      !/[澆檢確認乾層]|\p{Script=Latin}/u.test(content);
  }), '每段简体中文译文须表达「浇水前检查土壤」和「等表面干燥」，且无英文原文。');
  for (let time = 0; time < translationDuration; time += sampleInterval) {
    check(segments.some(cue => cue.start <= time && time < cue.end), '英文样片的采样时间缺少对应译文。');
  }
  await checkVisionLine(page, translated, duration);
}

async function testVisionOcr(ctx) {
  const { page } = ctx;
  const model = await configureCompat(ctx);
  ctx.stage('对无外挂字幕的示例副本框选 OCR');
  const copy = path.join(ctx.directory, 'demo-ocr.mp4');
  await fs.copyFile(path.join(root, 'demo', 'demo.mp4'), copy);
  const ocrId = await importMedia(ctx, copy);
  const ocrDuration = await mediaDuration(page, true);
  await page.locator('#ocr-subtitles').click();
  const fields = page.locator('#edit-dialog #edit-fields input[type=number]');
  const values = [demoRegion.x, demoRegion.y, demoRegion.width, demoRegion.height].map(value => Math.round(value * 100));
  values.push(sampleInterval);
  for (const [index, value] of values.entries()) await fields.nth(index).fill(String(value));
  const frames = Math.ceil(ocrDuration / sampleInterval);
  const timeout = visionSetupBudget + frames * perSampleBudget;
  await withVisionProgress(ctx, frames, timeout, async () => {
    await page.locator('#apply-edit').click();
    await waitOutcome(page, { success: '#segments .segment-text', error: '#edit-error', timeout,
      detail: '选区未生成硬字幕。' });
  });
  const ocr = await getProject(page, ocrId);
  ctx.report('示例硬字幕识别结果', { sampledFrames: frames, ...cueSummary(ocr?.segments) });
  checkWateringSample(ocr?.segments, ocrDuration, wateringTitle);
  const rendered = await page.locator('#segments .segment-text').allTextContents();
  check(rendered.some(text => wateringTitle.test(normalize(text))), '字幕工作区没有显示选区里识别的画面标题。');
  const requests = await readRequests(ctx);
  checkModelRequests(requests, model, 1);
  check(requests.length <= frames && requests.every(request => !request.targetSimplifiedChinese),
    '硬字幕识别的请求数量须在采样范围内，且应抄录原文。');
}

async function fileExists(file) {
  const info = await fs.stat(file).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  return Boolean(info?.isFile() && info.size);
}

function localPath(value) {
  return /^[a-z]:[\\/]/i.test(value || '');
}

async function baseCacheRoot() {
  const configured = process.env.PIANKE_TEST_MODEL_DIR;
  check(localPath(configured), 'PIANKE_TEST_MODEL_DIR 须指向本地 faster-whisper 缓存根。');
  const directory = path.resolve(configured);
  for (const candidate of [directory, path.join(directory, 'hub')]) {
    const model = path.join(candidate, 'models--Systran--faster-whisper-base');
    const snapshots = path.join(model, 'snapshots');
    const revisions = await fs.readdir(snapshots).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
      throw error;
    });
    for (const entry of [model, ...revisions.sort().reverse().map(name => path.join(snapshots, name))]) {
      if (!await fileExists(path.join(entry, 'model.bin'))) continue;
      check(await fileExists(path.join(entry, 'config.json')) && await fileExists(path.join(entry, 'tokenizer.json')),
        'base 模型缓存需要本地模型配置和 tokenizer.json。');
      return candidate;
    }
  }
  throw new TestFailure('指定缓存根没有完整的 faster-whisper base 权重。');
}

async function writeHuihui(ctx, output) {
  const ssmlSentences = huihuiSpeech.split('。').map(s => s.trim()).filter(Boolean).map(s => s + '。');
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">${ssmlSentences.join('<break time="800ms"/>')}</speak>`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Speech',
    '$synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()',
    'try {',
    "  $culture = [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN')",
    "  $voice = $synth.GetInstalledVoices($culture) | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -like '*Huihui*' } | Select-Object -First 1",
    "  if (-not $voice) { throw 'Huihui is unavailable' }",
    '  $synth.SelectVoice($voice.VoiceInfo.Name)',
    '  $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)',
    '  $synth.SetOutputToWaveFile($env:PIANKE_TEST_WAV, $format)',
    `  $synth.SpeakSsml('${ssml}')`,
    '} finally { $synth.Dispose() }'
  ].join('\n');
  const powershell = systemTool('powershell.exe', path.join('System32', 'WindowsPowerShell', 'v1.0'));
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const speechEnv = { ...ctx.env, PIANKE_TEST_WAV: output };
  // System.Speech enumerates Huihui but SelectVoice rejects it with the temporary USERPROFILE.
  delete speechEnv.USERPROFILE;
  try {
    await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      cwd: ctx.directory, env: speechEnv, windowsHide: true, timeout: 30_000
    });
  } catch (error) {
    if (error.killed) throw new TestFailure('SAPI Huihui 合成超时。');
    if (/SelectVoice|ArgumentException/i.test(error.stderr || '')) throw new TestFailure('System.Speech SelectVoice 无法选择 Huihui。');
    if (/Huihui is unavailable/i.test(error.stderr || '')) throw new TestFailure('System.Speech 未找到可用的 Huihui 语音。');
    throw new TestFailure('无法使用系统 SAPI Huihui 生成 WAV，请检查该中文语音是否可用。');
  }
  const wave = await fs.readFile(output);
  check(wave.length > 44 && wave.toString('ascii', 0, 4) === 'RIFF' && wave.toString('ascii', 8, 12) === 'WAVE',
    'SAPI 未生成有效的 WAV 文件。');
}

async function configureWhisper(ctx, modelDir) {
  const { page } = ctx;
  await page.locator('#settings-open').click();
  await page.locator('#transcribe-panel summary').click();
  await page.locator('#transcribe-model-dir').filter({ hasText: '模型目录' }).waitFor();
  await page.locator('#transcribe-provider').selectOption('local');
  await page.locator('#transcribe-size').selectOption('base');
  await selectDialog(ctx, 'showOpenDialog', 'title', '选择语音模型目录', { canceled: false, filePaths: [modelDir] });
  await page.locator('#transcribe-dir').click();
  await waitToast(page, '模型目录已更新', '应用未选定本地语音模型目录。');
  await page.locator('#transcribe-save').click();
  await waitToast(page, '转写设置已保存', '应用未保存本地转写设置。');
  await checkWhisperSettings(page, modelDir);
  await page.locator('#model-cancel').click();
}

async function checkWhisperSettings(page, modelDir) {
  const status = await evaluate(page, () => window.desk.workspaceSettings());
  check(status.transcribeProvider === 'local' && status.transcribeSize === 'base' &&
    status.whisperModelDir && path.relative(modelDir, status.whisperModelDir) === '',
  '转写设置应使用指定缓存根的本地 base 模型。');
}

function listenForProgress(page, id) {
  return evaluate(page, id => {
    window.__deskplusAsr?.unsubscribe();
    const samples = [];
    const unsubscribe = window.desk.onTranscribeProgress(sample => {
      if (sample?.id === id) samples.push({ done: sample.done, total: sample.total, cues: sample.cues });
    });
    window.__deskplusAsr = { samples, unsubscribe };
  }, id);
}

async function checkAsrProgress(page, duration) {
  const samples = await evaluate(page, () => {
    const state = window.__deskplusAsr;
    state.unsubscribe();
    delete window.__deskplusAsr;
    return state.samples;
  });
  check(samples.length > 0, '语音转写未收到进度事件。');
  let previous = 0;
  let previousCues = 0;
  for (const { done, total, cues } of samples) {
    check(Number.isFinite(done) && Number.isFinite(total) && Math.abs(total - duration) < 0.75 &&
      done >= previous && done <= total + 0.3 && Number.isInteger(cues) && cues > previousCues,
    '语音转写进度的秒数、总长或字幕计数无效。');
    previous = done;
    previousCues = cues;
  }
  check(previous >= duration / 2, '转写进度未覆盖讲解的主要部分。');
}

function reportHuihuiCues(ctx, stage, project, id, wav) {
  check(project?.id === id && project.title === path.parse(wav).name &&
    project.media?.startsWith('pianke-media://library/' + id + '?v=') && Array.isArray(project.segments),
  '识别结果未关联本次自拟 Huihui 音频。');
  ctx.report(stage + ' · 自拟 Huihui 讲解（秒）', cueSummary(project.segments));
}

function checkSpeechCues(cues, duration) {
  cueTimes(cues, duration, 0.5);
  const text = normalize(cues.map(cue => cue.text).join(''));
  check(watering.test(text), '自拟讲解转写应识别浇水。');
  check(soil.test(text), '自拟讲解转写应识别土壤或盆土。');
  check(light.test(text) || leaves.test(text), '自拟讲解转写应识别光照或叶片养护。');
  check(cues[0].start <= 2 && cues.at(-1).end >= duration / 2, '转写时间未覆盖讲解的主要部分。');
}

function checkSrt(raw, cues) {
  const stamp = seconds => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',');
  const expected = cues.map(({ start, end, text }, index) =>
    [index + 1, stamp(start) + ' --> ' + stamp(end), text].join('\n')).join('\n\n');
  check(raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd() === expected,
    '导出的 SRT 应逐条保留本次转写文字和毫秒时间。');
}

async function testTranscribe(ctx) {
  const { page } = ctx;
  ctx.stage('检查 base 缓存并用 SAPI Huihui 生成三句自拟养护讲解');
  const modelDir = await baseCacheRoot();
  const wav = path.join(ctx.directory, 'huihui-plant-care.wav');
  await writeHuihui(ctx, wav);
  await configureWhisper(ctx, modelDir);

  ctx.stage('导入 WAV 并使用 window.desk.transcribe 本地转写');
  const id = await importMedia(ctx, wav);
  const duration = await mediaDuration(page, false);
  check(duration >= 4 && duration <= 30, 'Huihui 讲解 WAV 的时长异常。');
  await listenForProgress(page, id);
  const initial = await evaluate(page, async id => {
    try {
      return { project: await window.desk.transcribe(id, { provider: 'local' }) };
    } catch (error) {
      const message = String(error?.message || '');
      if (/timeout|超时/i.test(message)) return { failure: 'timeout' };
      if (/没有音轨|无法读取音频/.test(message)) return { failure: 'audio' };
      if (/faster.whisper|无法启动 Python/i.test(message)) return { failure: 'python' };
      return { failure: 'other' };
    }
  }, id, asrTimeout);
  const asrFailure = {
    timeout: '本地语音转写超时。',
    audio: '转写未能读取自拟 Huihui 音频。',
    python: '本地 Python 或 faster-whisper 执行失败，请检查 PATH 或 PIANKE_TEST_PYTHON。',
    other: '本地语音转写未返回项目。'
  };
  check(initial.project, asrFailure[initial.failure]);
  reportHuihuiCues(ctx, '初次转写', initial.project, id, wav);
  await checkAsrProgress(page, duration);
  checkSpeechCues(initial.project.segments, duration);
  await evaluate(page, () => window.refreshProjects());
  await page.locator('#retranscribe').waitFor();

  ctx.stage('确认重新转写并验证新的字幕和进度');
  await listenForProgress(page, id);
  await selectDialog(ctx, 'showMessageBox', 'message', '重新转写会覆盖现有字幕、译文和审校记录，确定吗？', { response: 1 });
  await page.locator('#retranscribe').click();
  await waitToast(page, '已重新转写', '应用重新转写失败。', asrTimeout);
  const rerun = await getProject(page, id);
  reportHuihuiCues(ctx, '重新转写', rerun, id, wav);
  await checkAsrProgress(page, duration);
  checkSpeechCues(rerun.segments, duration);
  const oldIds = new Set(initial.project.segments.map(cue => cue.id));
  check(rerun.segments.every(cue => cue.id && !oldIds.has(cue.id)), '重新转写没有替换旧字幕。');
  check(await readRequests(ctx).then(requests => requests.length === 0), '本地转写使用了网络模型。');

  ctx.stage('导出并逐条核对 SRT');
  const srt = path.join(ctx.directory, 'huihui-plant-care.srt');
  await selectDialog(ctx, 'showSaveDialog', 'title', '导出字幕', { canceled: false, filePath: srt });
  await page.locator('#export-menu summary').click();
  await page.locator('#export-srt').click();
  await waitToast(page, '已导出文件', '应用未导出转写字幕。');
  checkSrt(await fs.readFile(srt, 'utf8'), rerun.segments);

  ctx.stage('重启打包应用并复查字幕、模型设置及导出记录');
  await close(ctx);
  await launch(ctx);
  const restored = await getProject(ctx.page, id);
  check(restored?.media && isDeepStrictEqual(restored.segments, rerun.segments), '重启后媒体或重转字幕没有保存。');
  await checkWhisperSettings(ctx.page, modelDir);
  await ctx.page.locator('#projects').getByText(restored.title, { exact: true }).click();
  await ctx.page.locator('#segments .segment-text').first().waitFor();
  checkSpeechCues(restored.segments, await mediaDuration(ctx.page, false));
  const exports = await evaluate(ctx.page, () => window.desk.exportList());
  check(exports.some(item => item.projectId === id && item.kind === 'srt' && item.path === srt),
    '重启后缺少实际导出字幕的记录。');
  checkSrt(await fs.readFile(srt, 'utf8'), restored.segments);
}

async function testQueue(ctx) {
  const { page } = ctx;
  ctx.stage('模型未配置时发起真实 demo 总结任务');
  const demo = await getProject(page, 'demo');
  const before = await evaluate(page, async () => ({
    status: await window.desk.modelStatus(),
    jobs: await window.desk.jobList(),
    usage: await window.desk.usageSummary()
  }));
  check(!before.status.configured && !before.status.environmentKey && !before.status.hasSavedKey &&
    before.jobs.length === 0 && before.usage.all.calls === 0, '新测试资料中应没有模型、任务或用量。');

  // Keep the model implicit so the retry uses the newly configured provider's model.
  const prompt = '用简明中文总结三项盆栽养护建议，涵盖光照、浇水和叶片检查。';
  const errorText = await evaluate(page, async prompt => {
    try {
      await window.desk.generate('demo', { prompt });
      return '';
    } catch (error) {
      return String(error.message);
    }
  }, prompt);
  check(missingModel.test(errorText), '未配置模型的真实生成应因模型配置缺失而失败。');
  const failures = await evaluate(page, () => window.desk.jobList());
  const failed = failures[0];
  check(failures.length === 1 && failed?.projectId === demo.id && failed.kind === 'notes' &&
    failed.status === 'fail' && failed.endedAt && failed.payload?.prompt === prompt && !failed.payload?.model &&
    missingModel.test(failed.error), '真实生成失败没有留下可重试的 demo 笔记任务。');
  check((await getProject(page, demo.id)).notes?.text === demo.notes?.text &&
    (await readRequests(ctx)).length === 0, '缺少模型时应保留原笔记，且不发送模型请求。');
  await page.locator('#jobs-open').click();
  await page.locator('#jobs-list').getByText('失败', { exact: true }).waitFor();
  await page.locator('#jobs-close').click();

  const model = await configureCompat(ctx);
  ctx.stage('在处理队列点击单项重试');
  const toggle = page.locator('#queue-toggle');
  await toggle.waitFor();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await page.locator('#queue-filter-failed').click();
  const row = page.locator('#queue-list .queue-item.failed').filter({ hasText: demo.title });
  check(await row.count() === 1, '失败队列中应只有该 demo 任务。');
  await row.getByRole('button', { name: '重试', exact: true }).click();
  const result = await page.waitForFunction(() => {
    const text = document.querySelector('#queue-result-list li')?.textContent || '';
    if (text.startsWith('成功 ·')) return 'ok';
    if (/^(失败|跳过) ·/.test(text)) return 'error';
    return false;
  }, null, { timeout: 430_000 });
  check(await result.jsonValue() === 'ok', '界面队列的实际重试未成功。');
  await page.locator('#queue-filter-all').click();
  await page.locator('#queue-list .queue-item.ok').filter({ hasText: demo.title }).waitFor();
  const jobs = await evaluate(page, () => window.desk.jobList());
  check(jobs.length === 2 && jobs[0].id !== failed.id && jobs[0].projectId === demo.id &&
    jobs[0].kind === 'notes' && jobs[0].status === 'ok' && jobs[0].endedAt &&
    isDeepStrictEqual(jobs[0].payload, failed.payload) && jobs[1].id === failed.id && jobs[1].status === 'fail',
  '重试须记录同一请求的新成功任务及原失败任务。');
  checkModelRequests(await readRequests(ctx), model, 0);

  ctx.stage('核对新正文与真实输入、输出用量');
  const { notes } = await getProject(page, demo.id);
  const text = normalize(notes?.text);
  check(notes?.text !== demo.notes?.text && light.test(text) && watering.test(text) && soil.test(text) && leaves.test(text),
    '重试应生成新的正文，并包含示例的三项养护建议。');
  const rendered = normalize(await page.locator('#notes-result .result-text').textContent());
  check(rendered !== normalize(demo.notes?.text) && light.test(rendered) && watering.test(rendered) &&
    soil.test(rendered) && leaves.test(rendered), '工作区未显示重试生成的正文。');
  const { input, output } = notes.usage || {};
  check(Number.isInteger(input) && input > 0 && Number.isInteger(output) && output > 0,
    '真实总结响应未提供有效的输入和输出用量。');
  const usage = await evaluate(page, () => window.desk.usageSummary());
  const modelKey = model.slice(0, 80);
  const bucket = usage.models.find(item => item.model === modelKey);
  check(usage.all.calls > before.usage.all.calls && usage.all.input >= input && usage.all.output >= output &&
    bucket?.calls >= 1 && bucket.input >= input && bucket.output >= output &&
    usage.recent.some(item => item.provider === 'compat' && item.model === modelKey &&
      item.input === input && item.output === output),
  '用量汇总未记录重试所返回的真实输入和输出数量。');
  await page.locator('#usage-open').click();
  await page.locator('#usage-models').getByText(modelKey, { exact: true }).waitFor();
}

const visionCases = new Map([
  ['vision-qa', testFrameQuestion],
  ['vision-summary', testFrameSummary],
  ['vision-demo-translate', testDemoTranslation],
  ['vision-translate', testEnglishTranslation],
  ['vision-ocr', testVisionOcr]
]);

const cases = new Map([
  ...visionCases,
  ['transcribe', testTranscribe],
  ['queue', testQueue]
]);

async function runCase(name, electron, executable, tempRoot) {
  const ctx = { name, electron, executable };
  let phase;
  let failed = false;
  const fail = (label, error) => {
    failed = true;
    console.error('[' + name + '] FAIL ' + label + '。' + failureText(error));
  };
  ctx.stage = label => {
    phase = label;
    console.log('[' + name + '] ' + label);
  };
  ctx.report = (label, data) => console.log('[' + name + '] ' + label + ' ' + JSON.stringify(data));
  try {
    ctx.stage('创建隔离临时目录');
    ctx.directory = await fs.mkdtemp(path.join(tempRoot, 'pianke-deskplus-'));
    ctx.profile = path.join(ctx.directory, 'profile');
    ctx.env = isolatedEnv(ctx.directory);
    ctx.stage('启动隔离的打包应用');
    await fs.mkdir(ctx.profile);
    if (name === 'transcribe' && process.env.PIANKE_TEST_PYTHON) {
      const python = process.env.PIANKE_TEST_PYTHON;
      check(localPath(python) && path.extname(python).toLowerCase() === '.exe' && await fileExists(python),
        'PIANKE_TEST_PYTHON 须指向安装了 faster-whisper 的本地 Python .exe。');
      ctx.env.PIANKE_PYTHON = path.resolve(python);
    }
    await launch(ctx);
    await cases.get(name)(ctx);
  } catch (error) {
    fail(phase, error);
  } finally {
    if (ctx.app) {
      try {
        if (ctx.networkReady && childRunning(ctx.app.process())) await readRequests(ctx);
      } catch (error) {
        fail('核对测试网络访问', error);
      }
      ctx.stage('关闭测试应用');
      try {
        await close(ctx);
      } catch (error) {
        fail(phase, error);
        try {
          await terminate(ctx);
        } catch (error) {
          fail('结束本次测试进程', error);
        }
      }
    }
    if (ctx.directory) {
      try {
        const resolved = await fs.realpath(ctx.directory);
        check(path.relative(ctx.directory, resolved) === '' && path.relative(tempRoot, path.dirname(resolved)) === '' &&
          path.basename(resolved).startsWith('pianke-deskplus-'), '临时目录越界，停止清理。');
        await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        fail('清理测试临时目录', error);
      }
    }
  }
  if (!failed) console.log('[' + name + '] PASS');
  return !failed;
}

async function main(args) {
  check(args.every(name => name === 'vision' || cases.has(name)),
    '可用测试项为 ' + ['vision', ...cases.keys()].join('、') + '，可用空格列出多项。');
  const selected = args.length ? new Set(args.flatMap(name => name === 'vision' ? [...visionCases.keys()] : [name])) : cases.keys();
  check(process.platform === 'win32', '此打包桌面实测需要 Windows。');
  const executable = process.env.PIANKE_TEST_EXE;
  check(localPath(executable) && path.extname(executable).toLowerCase() === '.exe' && await fileExists(executable),
    'PIANKE_TEST_EXE 须指向本机打包的 .exe。');
  const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  ));
  check(electron?.launch, '未找到 Playwright Electron 启动器。');
  const [tempRoot, exe] = await Promise.all([fs.realpath(os.tmpdir()), fs.realpath(executable)]);
  for (const name of selected) {
    if (!await runCase(name, electron, exe, tempRoot)) process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('[deskplus] FAIL ' + failureText(error));
  process.exitCode = 1;
});
