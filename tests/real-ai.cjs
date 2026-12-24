'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');

// PIANKE_TEST_EXE is required. PIANKE_REAL_AI_CASES accepts comma-separated IDs
// from the START lines (or *). Required cases run automatically. Set
// PIANKE_REAL_AI_TIMEOUT_MS to change the per-case deadline (default 18 minutes).
const baseUrl = 'http://127.0.0.1:8080/v1';
const projectTitle = '图书馆夜间还书指南';
const fixture = [
  '图书馆闭馆后，可以使用东门旁的自助还书箱。',
  '每次只放入一本书，让背面的条形码朝上，等提示灯变绿再放下一本。',
  '绿灯表示系统已登记还书，可以在读者账户里查看还书记录。',
  '遇到红灯不要硬塞。把书带回，第二天交给服务台处理。',
  '随书附带的光盘和磁带要到服务台归还，因为还书箱只收图书。'
];
const facts = {
  demo: [/光照|明亮|暴晒|直射/, /浇水|表土|土壤|湿度|干燥/, /叶片|枯叶|叶子/],
  imported: [/还书箱|条形码|条码/, /绿灯|变绿|绿色/, /红灯|服务台|光盘|磁带/]
};
const notePrompt = '用中文简要整理核心内容和具体做法。每条结论标注原字幕时间，例如 [mm:ss]。只依据字幕。';

class CheckError extends Error {}
class DeadlineError extends Error {}
class DeskError extends Error {
  constructor(method, cause) {
    super(`desk:${method}`, { cause });
  }
}

function check(condition, label) {
  if (!condition) throw new CheckError(label);
}

function deadline(promise, ms) {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError('超出时限')), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

function report(status, id, started, detail = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), status, id,
    elapsedMs: Math.round(performance.now() - started), ...detail }));
}

function failure(error, point, transport) {
  if (error instanceof DeskError) {
    point = error.message;
    error = error.cause;
  }
  const detail = (category, reason) => ({ point, category, reason });
  if (error instanceof CheckError) return detail('assertion', error.message);
  if (error instanceof DeadlineError) return detail('case-deadline', error.message);

  // Classify errors locally. Never print an IPC/Playwright error, stack, or
  // provider payload, even after matching a known message.
  const message = String(error?.message || '');
  const http = /请求失败（([1-5]\d\d)）/.exec(message);
  if (http) return detail('model-http', `模型接口 HTTP ${http[1]}`);
  if (/(?:target|session|connection|electron application) (?:was |has been |is )?closed|page, context or browser has been closed|browser (?:has )?disconnected|execution context was destroyed|launch.*(?:closed|failed)/i.test(message)) {
    return detail('electron-disconnected', 'Electron 窗口、进程或连接已中断');
  }
  if (/模型请求超时/.test(message)) return detail('model-timeout', '模型请求超时');
  if (/超时|timed out|TimeoutError/i.test(message)) return detail('operation-timeout', '连接或操作超时');
  if (/连接失败|fetch failed|ECONNREFUSED/i.test(message)) return detail('model-connection', '本地模型连接失败');
  if (/未返回完整结果|截断/.test(message)) return detail('model-incomplete', '模型输出为空或未正常结束');
  if (/未返回可用结果/.test(message)) return detail('model-result-shape', '模型结果缺少可用的正文或引用数组');
  if (/模型返回的结果格式有误/.test(message)) return detail('model-output-json', '模型正文无法解析为预期的 JSON');
  if (/SyntaxError|Unexpected token|Unexpected end of JSON|not valid JSON/i.test(message)) {
    return detail('response-json', '调用中发生 JSON 解析错误');
  }
  if (/正在(?:处理|生成)/.test(message)) return detail('project-busy', '示例项目已有操作正在运行');
  if (/请选择项目并输入问题|请先选择至少一个项目|请输入问题|所选项目无效或重复|所选项目包含无效字幕|所选项目没有字幕|找不到这个项目|字幕太长/.test(message)) {
    return detail('project-input', '所选示例项目、字幕或问题未通过应用校验');
  }
  if (/来源无效|No handler registered|window\.desk.*is not a function/i.test(message)) {
    return detail('ipc-entry', '桌面调用入口不可用或来源校验失败');
  }
  if (/引用/.test(message)) return detail('model-citations', '模型字幕引用不符合要求');
  if (/格式|结构|编号|JSON/.test(message)) return detail('result-validation', '生成结果未通过格式或结构校验');
  if (/改了 .*范围/.test(message)) return detail('proofread-scope', '模型校对范围过大');
  if (/密钥|权限|受限|账户余额|模型服务无效|填写模型名称/.test(message)) {
    return detail('model-configuration', '模型配置、服务限制或接口权限异常');
  }
  const fileCode = /\b(EACCES|EPERM|ENOENT|EEXIST|EBUSY|ENOSPC)\b/.exec(String(error?.code || message));
  if (fileCode) return detail('file-io', `文件操作失败（${fileCode[1]}）`);

  if (transport && ['desk:askProjects', 'desk:generate', 'desk:batchGenerate'].includes(point)) {
    const { before, after } = transport;
    if (after.blocked > before.blocked) return detail('outbound-blocked', '请求被测试隔离规则阻断');
    if (after.ok > before.ok) return detail('after-model-http', '已收到本地模型 HTTP 成功响应，后续应用处理失败');
    if (after.started > before.started) return detail('model-http-unconfirmed', '已发起本地模型请求，未观测到 HTTP 成功响应');
    return detail('before-model-http', '桌面调用失败，未观测到本地模型请求');
  }
  return detail('unclassified', '操作返回未识别的错误');
}

// Only pass text derived from the bundled demo or the verified SRT fixture.
// Drop entire lines with path, address, credential or contact markers before truncating.
function exampleExcerpt(value, maxChars = 260) {
  if (typeof value !== 'string') return '';
  const privateField = /(?:用户名|姓名|密码|密钥|令牌|住址|邮箱|电话|联系人|user(?:name)?|full name|address|pass(?:word)?|api[_ -]?key|token|email|phone|氏名|住所|電話)\s*[:：=]/iu;
  if (privateField.test(value)) return '';
  const sensitiveLine = /[\\/@<>]|[\p{Cc}\p{Cf}]|\d{5,}/u;
  const text = value.split(/\r?\n/).map(line => line.trim().replace(/\t/g, ' '))
    .filter(line => line && !sensitiveLine.test(line)).join('\n');
  return text.length > maxChars ? text.slice(0, maxChars).trimEnd() + '…' : text;
}

function cueNumbers(ids, project) {
  return ids.map(id => project.segments.findIndex(cue => cue.id === id) + 1);
}

function srtTime(seconds) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',');
}

function coverage(text, groups) {
  return groups.filter(pattern => pattern.test(text)).length;
}

function grounded(text, key, minimum = 2) {
  check(typeof text === 'string' && text.trim().length >= 12, '产物正文为空或过短');
  const hits = coverage(text, facts[key]);
  check(hits >= minimum, '产物未覆盖足够的源字幕事实');
  return { chars: text.trim().length, factGroups: hits };
}

function citations(ids, project) {
  const allowed = new Set(project.segments.map(segment => segment.id));
  check(Array.isArray(ids) && ids.length > 0 && ids.every(id => allowed.has(id)), '缺少有效的原字幕引用');
  return ids.length;
}

function freshJobs(before, after, id, kind, type) {
  const seen = new Set(before.map(job => job.id));
  const matches = after.filter(job => !seen.has(job.id) && job.projectId === id && job.kind === kind &&
    (type === undefined || job.payload?.type === type));
  check(matches.length === 1 && matches[0].status === 'ok' && Number.isFinite(Date.parse(matches[0].endedAt)),
    '未找到本次调用完成的任务记录');
}

function childEnv(temp) {
  const allowed = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY']);
  return {
    ...Object.fromEntries(Object.keys(process.env).filter(key => allowed.has(key.toUpperCase()))
      .map(key => [key, process.env[key]])),
    PATH: '', HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
    XDG_CONFIG_HOME: temp, XDG_CACHE_HOME: temp, XDG_DATA_HOME: temp,
    TEMP: temp, TMP: temp, TMPDIR: temp, PIANKE_NO_WEB: '1'
  };
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  try {
    await deadline(Promise.all([app.close(), exit]), 15000);
  } catch {
    child.kill();
    await deadline(exit, 5000);
  }
}

async function exercise() {
  const started = performance.now();
  let temp;
  let app;
  let page;
  let failed = 0;
  let passed = 0;
  let skipped = 0;
  const setupId = 'setup-isolation-and-model';
  report('START', setupId, started);
  try {
    check(process.env.PIANKE_TEST_EXE, '需要设置 PIANKE_TEST_EXE');
    const executablePath = path.resolve(process.env.PIANKE_TEST_EXE);
    check((await fs.stat(executablePath)).isFile(), 'PIANKE_TEST_EXE 必须指向可执行文件');
    const budget = Number(process.env.PIANKE_REAL_AI_TIMEOUT_MS || 1080000);
    check(Number.isSafeInteger(budget) && budget > 0 && budget <= 2147483647, '单项时限毫秒数无效');
    const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
      os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
    ));
    const tempRoot = await fs.realpath(os.tmpdir());
    temp = await fs.mkdtemp(path.join(tempRoot, 'pianke-real-ai-'));
    const profile = path.join(temp, 'profile');
    const home = path.join(temp, 'home');
    await Promise.all([fs.mkdir(profile), fs.mkdir(home)]);
    check((await fs.readdir(profile)).length === 0, '启动前测试档案目录必须为空');
    const src = path.join(temp, projectTitle + '.srt');
    await fs.writeFile(src, fixture.map((line, i) =>
      `${i + 1}\n${srtTime(i * 6)} --> ${srtTime(i * 6 + 5.5)}\n${line}\n`).join('\n'), 'utf8');

    async function launch() {
      app = await electron.launch({ executablePath, cwd: temp, env: childEnv(home), timeout: 25000,
        args: [`--user-data-dir=${profile}`, '--disable-background-networking', '--disable-component-update',
          '--disable-sync', '--disable-domain-reliability', '--no-first-run', '--proxy-server=http://127.0.0.1:1',
          '--host-resolver-rules=MAP * ~NOTFOUND'] });
      const isolated = await deadline(app.evaluate(({ app, session }, { baseUrl, profile }) => {
        const matches = value => value.replace(/\\/g, '/').toLowerCase() === profile.replace(/\\/g, '/').toLowerCase();
        if (!matches(app.getPath('userData')) || !matches(app.commandLine.getSwitchValue('user-data-dir')) ||
            process.env.PIANKE_NO_WEB !== '1') return false;
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
          callback({ cancel: !/^(file|pianke-media|data|blob|devtools):/.test(details.url) });
        });
        const realFetch = globalThis.fetch.bind(globalThis);
        const counts = globalThis.piankeRealAIRequests = { started: 0, ok: 0, blocked: 0 };
        // Enforce the offline boundary and count real HTTP responses. The native
        // fetch still sends every allowed request and returns the original response.
        globalThis.fetch = async (url, options) => {
          const target = String(url);
          const catalog = target === baseUrl + '/models' && (options?.method ?? 'GET') === 'GET';
          const completion = target === baseUrl + '/chat/completions' && options?.method === 'POST';
          if (!catalog && !completion) {
            counts.blocked += 1;
            throw new Error('Outbound request blocked');
          }
          if (completion) counts.started += 1;
          const response = await realFetch(url, { ...options, redirect: 'error' });
          if (completion && response.ok) counts.ok += 1;
          return response;
        };
        return true;
      }, { baseUrl, profile }), 25000);
      check(isolated, 'Electron 档案目录或离线模式核对失败');
      page = await deadline(app.firstWindow(), 25000);
      await page.waitForFunction(() => typeof window.desk?.list === 'function', null, { timeout: 15000 });
      check((await deadline(desk('lanStatus'), 10000)).enabled === false, '局域网服务必须关闭');
    }

    const desk = async (method, ...args) => {
      try {
        return await page.evaluate(({ method, args }) => window.desk[method](...args), { method, args });
      } catch (error) {
        throw new DeskError(method, error);
      }
    };
    const store = async id => {
      const project = (await desk('list')).projects.find(entry => entry.id === id);
      check(project, '项目未保存在隔离库中');
      return project;
    };
    const requests = () => app.evaluate(() => globalThis.piankeRealAIRequests);
    let model;
    async function assertModel() {
      const state = await deadline(desk('modelStatus'), 10000);
      check(state.configured && state.isLocal && state.provider === 'compat' && state.baseUrl === baseUrl &&
        state.model === model && state.visionModel === model && !state.hasSavedKey && !state.environmentKey,
      '未启用指定的免密钥本地模型');
    }

    const cases = new Map();
    const add = (id, run, { needs = [], ai = false } = {}) => cases.set(id, { run, needs, ai });
    let demo;
    let imported;
    add('import-srt', async () => {
      // Supply only the native picker result as desktop.cjs does. Import,
      // parsing and persistence run through the real renderer-to-main API.
      await app.evaluate(({ dialog }, file) => {
        const original = dialog.showOpenDialog;
        dialog.showOpenDialog = async () => {
          dialog.showOpenDialog = original;
          return { canceled: false, filePaths: [file] };
        };
      }, src);
      const created = await desk('importFiles', null);
      check(created?.id && created.id !== demo.id && created.title === projectTitle && !created.media,
        '没有从字幕创建独立项目');
      imported = await store(created.id);
      check(imported.segments.length === fixture.length && imported.segments.every((cue, index) =>
        cue.text === fixture[index] && cue.start === index * 6 && cue.end === index * 6 + 5.5),
      '导入后的字幕内容或时间不匹配');
      return { cues: imported.segments.length };
    });

    async function verifyNote(key, project, before, after, previous) {
      freshJobs(before, after, project.id, 'notes');
      const current = await store(project.id);
      check(current.notes?.text !== previous?.text, '仍是生成前的总结');
      const { text, citations: refs } = current.notes || {};
      return { ...grounded(text, key), citations: citations(refs, current),
        example: { text: exampleExcerpt(text), cueNumbers: cueNumbers(refs, current) } };
    }

    for (const key of ['demo', 'imported']) {
      add(`summary-${key}`, async trace => {
        const project = key === 'demo' ? demo : imported;
        trace.point = 'summary:read-before';
        const before = await desk('jobList');
        const previous = (await store(project.id)).notes;
        trace.point = 'desk:generate';
        const result = await desk('generate', project.id, { prompt: notePrompt, thinkingEffort: 'off' });
        trace.point = 'summary:verify';
        check(result.id === project.id && (await store(project.id)).notes?.text === result.notes?.text,
          '总结返回值与保存结果不一致');
        return verifyNote(key, project, before, await desk('jobList'), previous);
      }, { ai: true, needs: key === 'demo' ? [] : ['import-srt'] });
    }

    add('batch-summary', async trace => {
      trace.point = 'batch-summary:read-before';
      const ids = [demo.id, imported.id];
      const before = await desk('jobList');
      const previous = await Promise.all(ids.map(async id => (await store(id)).notes));
      trace.point = 'desk:batchGenerate';
      const result = await desk('batchGenerate', {
        ids, prompt: `${notePrompt}\n在正文第一条二级标题使用「实操提要」。`,
        summary: { sentenceCount: 3, language: '简体中文' }
      });
      trace.point = 'batch-summary:verify';
      const after = await desk('jobList');
      check(Array.isArray(result.done) && result.done.length === ids.length, '批量结果没有覆盖两个项目');
      const parts = [];
      for (const [index, key] of ['demo', 'imported'].entries()) {
        const partStarted = performance.now();
        let point = 'desk:batchGenerate:item';
        try {
          const item = result.done.find(entry => entry.id === ids[index]);
          check(item, '批量结果缺少项目');
          if (!item.ok) throw new Error(item.error);
          point = 'batch-summary:verify-item';
          parts.push(await verifyNote(key, { id: ids[index] }, before, after, previous[index]));
          report('ITEM_PASS', `batch-summary/${key}`, partStarted, parts.at(-1));
        } catch (error) {
          report('ITEM_FAIL', `batch-summary/${key}`, partStarted, failure(error, point));
        }
      }
      check(parts.length === ids.length, '至少一个项目的批量总结未通过校验');
      return { projects: parts.length };
    }, { ai: true, needs: ['import-srt'] });

    for (const type of ['chapters', 'mindMap', 'flashcards', 'deepNote', 'article']) {
      add(`learning-${type}`, async () => {
        const before = await desk('jobList');
        const result = await desk('generateLearning', imported.id, type);
        const current = await store(imported.id);
        const value = current.learning?.[type];
        freshJobs(before, await desk('jobList'), imported.id, 'learning', type);
        check(value && JSON.stringify(value) === JSON.stringify(result.learning?.[type]), '学习产物未保存');
        let rows;
        if (type === 'article') rows = [{ title: value.title, body: value.text, refs: value.citations }];
        else if (type === 'deepNote') rows = value.sections?.map(section => ({ title: section.title, body: section.text, refs: section.citations }));
        else if (type === 'chapters') rows = value.map(chapter => ({ title: chapter.title, body: chapter.summary, refs: chapter.citations }));
        else if (type === 'flashcards') {
          rows = value.map(card => {
            check(['简单', '中等', '困难'].includes(card.difficulty), '学习卡难度无效');
            check(card.question !== card.answer, '学习卡问题与答案重复');
            return { title: card.question, body: card.answer, refs: card.citations };
          });
        } else {
          check(Array.isArray(value.children) && value.children.length >= 2, '导图缺少有效分支');
          rows = [];
          function visit(node) {
            check(Array.isArray(node.children), '导图节点结构无效');
            rows.push({ title: node.title, refs: node.citations });
            node.children.forEach(visit);
          }
          visit(value);
        }
        check(rows?.length && rows.every(row => typeof row.title === 'string' && row.title.trim() &&
          (type === 'mindMap' || (typeof row.body === 'string' && row.body.trim()))), '学习产物缺少有效条目');
        const text = rows.map(row => [row.title, row.body].join(' ')).join('\n');
        const summary = { items: rows.length, ...grounded(text, 'imported'),
          citations: rows.reduce((sum, row) => sum + citations(row.refs, current), 0) };
        const typical = rows.filter(row => coverage(`${row.title} ${row.body || ''}`, facts.imported) > 0);
        summary.examples = typical.slice(0, 2).map(row => ({
          title: exampleExcerpt(row.title, 100),
          ...(row.body ? { text: exampleExcerpt(row.body) } : {}),
          cueNumbers: cueNumbers(row.refs, current)
        }));
        if (type === 'deepNote' || type === 'article') {
          summary.glossaryColumns = coverage(text, [/通俗|含义|释义/, /示例|例子|举例/, /首次|第一次/, /自评|自测/]);
        }
        return summary;
      }, { ai: true, needs: ['import-srt'] });
    }

    add('flashcard-edit-export', async () => {
      const previous = (await store(imported.id)).learning.flashcards;
      const difficulty = previous[0].difficulty === '困难' ? '简单' : '困难';
      await desk('updateFlashcard', { id: imported.id, index: 0, difficulty });
      const cards = (await store(imported.id)).learning.flashcards;
      check(JSON.stringify(cards) === JSON.stringify([{ ...previous[0], difficulty }, ...previous.slice(1)]),
        '学习卡修改未按预期保存');
      const savePath = path.join(profile, 'exports', 'cards.csv');
      const result = await desk('exportFile', imported.id, 'cards-csv', { savePath });
      check(result?.ok && result.path === savePath, '学习卡导出未完成');
      const csv = await fs.readFile(savePath, 'utf8');
      const headerlessFirstRow = [cards[0].question, cards[0].answer, difficulty]
        .map(value => `"${value.replace(/"/g, '""')}"`).join(',');
      check(csv.startsWith('\uFEFF' + headerlessFirstRow + '\r\n'), '导出的首张学习卡和修改后内容不一致');
      return { cards: cards.length, bytes: Buffer.byteLength(csv) };
    }, { needs: ['learning-flashcards'] });

    add('ask-projects', async trace => {
      trace.point = 'ask-projects:verify-fixtures';
      // collection.cjs flattens the projects in the requested order. The model
      // sees those combined numbers, while the saved answer stores per-project IDs and times.
      const projects = [['demo', demo], ['imported', imported]];
      const sources = projects.flatMap(([category, project]) => project.segments.map((cue, index) =>
        ({ category, projectId: project.id, cue, cueNumber: index + 1 })));
      const expected = [
        ['浇水前查表土干湿', 'demo', /浇水之前先检查土壤表面是否干燥/],
        ['绿灯表示已登记，可查账户记录', 'imported', /绿灯表示系统已登记/],
        ['红灯带回，次日交服务台', 'imported', /遇到红灯不要硬塞/]
      ].map(([fact, project, pattern]) => {
        const index = sources.findIndex(source => source.category === project && pattern.test(source.cue.text));
        check(index >= 0, '内置或导入示例缺少预期的问答证据');
        return { fact, project, cueNumber: sources[index].cueNumber, combinedNumber: index + 1 };
      });
      trace.evidence = { citationCheck: { expected, status: 'no-answer' } };

      const question = '请分别回答两个示例：盆栽浇水前先检查哪里、要确认什么？图书馆夜间还书时，绿灯表示什么、去哪里查登记记录？红灯亮时书要怎么处理、什么时候交到哪里？只依据字幕。JSON 的 citations 使用本次合并字幕列表中对应的整数 number，每项事实都要有对应字幕。';
      const before = (await store(demo.id)).collectionAnswers?.length || 0;
      trace.point = 'desk:askProjects';
      const result = await desk('askProjects', demo.id, { projectIds: projects.map(([, project]) => project.id), question });
      const returned = Array.isArray(result?.collectionAnswers) ? result.collectionAnswers.at(-1) : undefined;
      const refs = Array.isArray(returned?.citations) ? returned.citations : [];
      const verified = refs.map(ref => {
        const index = sources.findIndex(source => source.projectId === ref?.projectId && source.cue.id === ref?.segmentId);
        if (index < 0) {
          const project = projects.find(([, entry]) => entry.id === ref?.projectId);
          return { project: project?.[0] || 'unknown', valid: false };
        }
        const { category, cue, cueNumber } = sources[index];
        return { project: category, cueNumber, combinedNumber: index + 1, valid: cue.start === ref.time };
      });
      const missing = expected.filter(source => !verified.some(ref => ref.valid && ref.combinedNumber === source.combinedNumber));
      trace.evidence = {
        answerExample: exampleExcerpt(returned?.text, 620),
        citationCheck: { expected, verified, missing: missing.map(source => source.fact),
          status: !returned ? 'no-answer' : !verified.length || verified.some(ref => !ref.valid) ? 'invalid' :
            missing.length ? 'missing-facts' : 'valid' }
      };

      trace.point = 'ask-projects:verify-persistence';
      const { collectionAnswers } = await store(demo.id);
      const answer = collectionAnswers?.at(-1);
      check(collectionAnswers?.length === before + 1 && answer?.question === question &&
        JSON.stringify(answer) === JSON.stringify(returned), '跨项目回答未保存或与返回值不一致');

      trace.point = 'ask-projects:verify-content';
      check(typeof answer.text === 'string' && /土壤表面|土壤表层|表层土壤|表土|土表|土的表面|土壤|盆土|土层/.test(answer.text) &&
        /干燥|湿度|水分|干湿|干了|变干|湿润|干透/.test(answer.text), '回答未说明浇水前检查土壤干湿');
      check(/绿灯/.test(answer.text) && /登记|记录|还书成功|归还成功|成功归还|已归还/.test(answer.text) &&
        /账户|帐户|帐号|账号/.test(answer.text), '回答未说明绿灯含义或账户查询');
      check(/红灯/.test(answer.text) && /带回|拿回|带走|取回|拿走|取走/.test(answer.text) &&
        /次日|翌日|第二天/.test(answer.text) && /服务台|柜台/.test(answer.text), '回答未说明红灯后的带回和次日交服务台');

      trace.point = 'ask-projects:verify-citations';
      check(Array.isArray(returned.citations) && verified.length > 0 && verified.every(ref => ref.valid),
        '跨项目回答引用未匹配所选项目、源字幕和时间');
      check(missing.length === 0, '跨项目回答缺少支持全部要求事实的原字幕编号');
      return { chars: answer.text.length, citedProjects: new Set(verified.map(ref => ref.project)).size,
        citations: refs.length, ...trace.evidence };
    }, { ai: true, needs: ['import-srt'] });

    add('polish', async () => {
      const text = '这个还书吧，就是晚上图书馆关门了也还得了。你去东门那边，找到还书箱，把书放进去。要是亮红灯呢，别硬塞，第二天再拿到服务台。';
      const { title, markdown } = await desk('polishText', { text, mode: '精简',
        prompt: '使用简洁的书面语，保留地点、红灯和次日处理方式。正文只写操作提示。' });
      check(typeof title === 'string' && title.trim() && markdown.startsWith(`# ${title}\n\n`), '润色稿缺少标题或正文');
      const body = markdown.slice(title.length + 4).trim();
      check(body !== text && /东门/.test(body) && /还书箱/.test(body) && /红灯/.test(body) && /服务台/.test(body) &&
        /次日|翌日|第二天/.test(body), '润色稿缺少输入事实或未完成改写');
      return { sourceChars: text.length, resultChars: body.length };
    }, { ai: true });

    for (const [code, label] of [['en', '英语'], ['ja', '日语']]) {
      add(`translate-${code}`, async () => {
        const result = await desk('translate', imported.id, label);
        const current = await store(imported.id);
        const track = current.translations?.[code];
        check(current.activeTranslationLang === code && track?.source === 'translation' && track.label === label &&
          Object.keys(track.items).length === current.segments.length &&
          JSON.stringify(track.items) === JSON.stringify(result.translations?.[code]?.items), '译轨未激活、持久化或未覆盖全部字幕');
        const language = code === 'en' ? /[A-Za-z]{2}/ : /[\u3040-\u30ff]/;
        check(current.segments.every(cue => typeof track.items[cue.id] === 'string' &&
          track.items[cue.id] !== cue.text && language.test(track.items[cue.id])), '存在原文回显、空白或语言不符的译句');
        const text = Object.values(track.items).join(' ');
        const term = code === 'en' ? [/\blibrary\b/i, /\b(?:green|red)\b/i, /\bbooks?\b/i] : [/図書館|返却/, /緑|赤/, /本|書籍/];
        const hits = coverage(text, term);
        check(hits >= 2, '译文缺少预期主题词');
        const examples = [0, 2, 3].map(index => {
          const cue = current.segments[index];
          return { cueNumber: index + 1, source: cue.text, translation: exampleExcerpt(track.items[cue.id]) };
        });
        return { cues: Object.keys(track.items).length, chars: text.length, factGroups: hits, examples };
      }, { ai: true, needs: ['import-srt'] });

      add(`export-bilingual-${code}`, async () => {
        await desk('setTranslationTrack', imported.id, code);
        const current = await store(imported.id);
        const track = current.translations[code];
        check(current.activeTranslationLang === code && current.translation?.language === label, '未切到需要导出的译轨');
        const savePath = path.join(profile, 'exports', `bilingual-${code}.srt`);
        const output = await desk('exportFile', imported.id, 'srt', { layer: 'bilingual', savePath });
        check(output?.ok && output.path === savePath, '双语字幕导出未完成');
        const content = await fs.readFile(savePath, 'utf8');
        const expected = current.segments.map((cue, index) =>
          `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n${track.items[cue.id]}\n`).join('\n');
        check(content.replace(/\r\n/g, '\n') === expected, '导出字幕的时间、原文或当前译轨译文不一致');
        check((await desk('exportList')).some(entry => entry.path === savePath && entry.kind === 'bilingual-srt'),
          '双语导出未写入产物记录');
        return { cues: current.segments.length, bytes: Buffer.byteLength(content) };
      }, { needs: [`translate-${code}`] });
    }

    add('switch-tracks', async () => {
      const previous = await store(imported.id);
      const order = previous.activeTranslationLang === 'en' ? ['ja', 'en'] : ['en', 'ja'];
      for (const code of order) {
        const changed = await desk('setTranslationTrack', imported.id, code);
        const fresh = await store(imported.id);
        const savedTrack = previous.translations[code];
        check(changed.activeTranslationLang === code && fresh.activeTranslationLang === code &&
          JSON.stringify(fresh.translation?.items) === JSON.stringify(savedTrack.items) &&
          JSON.stringify(fresh.translations) === JSON.stringify(previous.translations), '切换译轨后内容或所选语言不一致');
      }
      return { switches: order.length, availableTracks: Object.keys(previous.translations).length };
    }, { needs: ['translate-en', 'translate-ja'] });

    add('proofread', async () => {
      const previous = await store(imported.id);
      const typo = '自柱还书箱';
      const correct = '自助还书箱';
      const draft = previous.segments.map((cue, i) => i === 0 ? { ...cue, text: cue.text.replace(correct, typo) } : cue);
      check(draft[0].text.includes(typo), '校对草稿缺少预设错词');
      const { result, progress } = await page.evaluate(async ({ id, segments }) => {
        const events = [];
        const stop = window.desk.onProofreadProgress(info => { if (info.id === id) events.push(info); });
        try { return { result: await window.desk.proofread(id, { segments }), progress: events.at(-1) }; }
        finally { stop(); }
      }, { id: imported.id, segments: draft });
      check(result.checked === draft.length && result.batches > 0 && result.changed === result.items?.length &&
        progress?.done === result.batches && progress?.total === result.batches, '校对没有处理全部字幕或未报告完成进度');
      const suggestion = result.items.find(item => item.id === draft[0].id);
      check(suggestion?.before === draft[0].text && suggestion.after.includes(correct) && !suggestion.after.includes(typo) &&
        suggestion.after.includes('东门'), '校对未修复预设错词或丢失原句地点');
      check(JSON.stringify((await store(imported.id)).segments) === JSON.stringify(previous.segments), '校对建议未经采纳就更改了已存字幕');
      const segments = draft.map(cue => cue.id === suggestion.id ? { ...cue, text: suggestion.after } : cue);
      const { id, before, after } = suggestion;
      await desk('update', imported.id, { segments, proofread: [{ id, before, after }] });
      const saved = await store(imported.id);
      check(JSON.stringify(saved.segments) === JSON.stringify(segments) && saved.proofread?.[0]?.id === id &&
        saved.proofread[0].before === before && saved.proofread[0].after === after, '采纳建议或保存校对记录失败');
      return { checked: result.checked, suggestions: result.changed, applied: 1, batches: result.batches };
    }, { ai: true, needs: ['import-srt'] });

    add('podcast-script', async () => {
      const result = await desk('createPodcast', imported.id);
      const turns = (await store(imported.id)).podcast?.turns;
      check(Array.isArray(turns) && turns.length >= 2 && turns.every(turn =>
        ['A', 'B'].includes(turn.speaker) && turn.text?.trim()) && new Set(turns.map(turn => turn.speaker)).size === 2 &&
        JSON.stringify(turns) === JSON.stringify(result.podcast?.turns), '双人讲稿不完整或未保存');
      return { turns: turns.length, speakers: 2, ...grounded(turns.map(turn => turn.text).join('\n'), 'imported') };
    }, { ai: true, needs: ['import-srt'] });

    add('podcast-edit', async () => {
      const previous = (await store(imported.id)).podcast.turns;
      const turns = previous.map((turn, index) => index === 0 ? { ...turn, text: `${turn.text} 请记得从图书馆东门还书。` } : turn);
      const result = await desk('savePodcast', imported.id, turns);
      const saved = (await store(imported.id)).podcast?.turns;
      check(JSON.stringify(saved) === JSON.stringify(turns) && JSON.stringify(saved) === JSON.stringify(result.podcast?.turns),
        '讲稿修改未保存或改动了其他轮次');
      return { turns: saved.length, edited: 1 };
    }, { needs: ['podcast-script'] });

    const selected = new Set();
    function select(id) {
      check(cases.has(id), '筛选包含未知测试编号');
      if (selected.has(id)) return;
      cases.get(id).needs.forEach(select);
      selected.add(id);
    }
    const filter = (process.env.PIANKE_REAL_AI_CASES || '*').split(',').map(id => id.trim()).filter(Boolean);
    check(filter.length, '测试筛选为空');
    for (const id of filter.includes('*') ? cases.keys() : filter) select(id);

    await launch();
    const clean = await deadline(desk('list'), 10000);
    const initialJobs = await deadline(desk('jobList'), 10000);
    check(clean.projects.length === 1 && clean.projects[0].id === 'demo' && clean.collections.length === 0 &&
      !clean.configured && initialJobs.length === 0, '新档案启动后应只有内置示例和空任务记录');
    [demo] = clean.projects;
    check(demo.segments.length > 0 && coverage(demo.segments.map(segment => segment.text).join(' '), facts.demo) === 3,
      '内置示例字幕与测试主题不符');
    const catalog = await deadline(app.evaluate(async (_electron, url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) return { status: response.status };
      return { id: (await response.json()).data?.[0]?.id };
    }, baseUrl + '/models'), 15000);
    check(!catalog.status, `模型列表 HTTP ${catalog.status}`);
    check(typeof catalog.id === 'string' && catalog.id.trim(), '模型列表没有可用的首个模型');
    model = catalog.id.trim();
    await deadline(desk('saveModelSettings', { provider: 'compat', model, baseUrl, visionModel: model, key: '' }), 10000);
    await assertModel();
    report('PASS', setupId, started, { isolated: true, modelConfigured: true, demoCues: demo.segments.length });

    const outcomes = new Map();
    let restart = false;
    for (const [id, item] of cases) {
      if (!selected.has(id)) continue;
      const at = performance.now();
      const dependency = item.needs.find(need => outcomes.get(need) !== 'PASS');
      if (dependency) {
        skipped += 1;
        report('SKIP', id, at, { unmetDependency: dependency });
        continue;
      }
      report('START', id, at);
      const trace = { point: 'electron:ensure-running', evidence: {} };
      const heartbeat = setInterval(() => report('RUNNING', id, at, { point: trace.point }), 30000);
      let before;
      try {
        if (restart || !app || page.isClosed()) {
          await closeApp(app);
          app = null;
          await launch();
          await assertModel();
          restart = false;
        }
        trace.point = 'model:read-counters-before';
        before = await deadline(requests(), 10000);
        trace.point = `case:${id}`;
        const summary = await deadline(item.run(trace), budget);
        trace.point = 'model:verify-real-requests';
        const after = await deadline(requests(), 10000);
        const requestDelta = after.started - before.started;
        const responseDelta = after.ok - before.ok;
        check(after.blocked === before.blocked && after.blocked === 0, '检测到被阻断的非本地请求');
        check(item.ai ? responseDelta >= (id === 'batch-summary' ? 2 : 1) : requestDelta === 0,
          '真实本地模型响应次数与该项操作不符');
        passed += 1;
        outcomes.set(id, 'PASS');
        report('PASS', id, at, { ...summary, localRequests: requestDelta, localHttpOk: responseDelta });
      } catch (error) {
        failed += 1;
        outcomes.set(id, 'FAIL');
        // The IPC has no cancel handle. Retire the timed-out process before the
        // next independent case so in-flight work cannot mutate its state.
        const child = app?.process();
        const disconnected = !app || !page || page.isClosed() ||
          (child && (child.exitCode !== null || child.signalCode !== null));
        let diagnostic = failure(error, trace.point);
        if (disconnected && diagnostic.category === 'unclassified') {
          diagnostic = { ...diagnostic, category: 'electron-disconnected', reason: 'Electron 窗口或进程已关闭' };
        }
        if (diagnostic.category === 'unclassified' && before && !disconnected &&
            ['desk:askProjects', 'desk:generate', 'desk:batchGenerate'].includes(diagnostic.point)) {
          const after = await deadline(requests(), 2000).catch(() => null);
          if (after) diagnostic = failure(error, trace.point, { before, after });
        }
        restart ||= disconnected || error instanceof DeadlineError || diagnostic.category === 'electron-disconnected';
        report('FAIL', id, at, { ...diagnostic, ...trace.evidence });
      } finally {
        clearInterval(heartbeat);
      }
    }
  } catch (error) {
    failed += 1;
    report('FAIL', setupId, started, failure(error, 'setup:isolation-and-model'));
  } finally {
    try {
      await closeApp(app);
      if (temp) await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      failed += 1;
      report('FAIL', 'cleanup', started, failure(error, 'electron:close-and-remove-profile'));
    }
  }
  report('TOTAL', 'real-ai', started, { passed, failed, skipped });
  return failed || skipped ? 1 : 0;
}

exercise().then(code => { process.exitCode = code; }, error => {
  report('FAIL', 'real-ai', performance.now(), failure(error, 'exercise'));
  process.exitCode = 1;
});
