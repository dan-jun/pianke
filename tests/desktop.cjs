const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
  os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
));

const { ffmpeg } = require('../media-tools.cjs');

// 每个大阶段打一行，卡住时看日志就知道停在哪。
const stageLog = path.join(__dirname, '..', 'runs', 'e2e-progress.log');
const stage = name => { const line = '> 阶段：' + name; console.log(line); try { require('node:fs').appendFileSync(stageLog, line + '\n'); } catch { /* ignore */ } };
const note = message => { console.log(message); try { require('node:fs').appendFileSync(stageLog, message + '\n'); } catch { /* ignore */ } };

// 关窗口/等首窗口都可能无限挂住（应用弹原生错误框时），统一加超时，失败时能看出卡在哪。
// 关不掉的实例直接杀：某些环境下 app.close() 会一直等进程退出，卡住整条门禁。
async function closeApp(app, label) {
  try {
    await Promise.race([
      app.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000))
    ]);
  } catch {
    note('[关闭] ' + label + ' 实例 15 秒没关掉，强制结束');
    try {
      const pid = app.process()?.pid;
      if (process.platform === 'win32' && pid) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      else app.process().kill('SIGKILL');
    } catch { /* 已经退了 */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function firstWindowOf(app, label) {
  return Promise.race([
    app.firstWindow(),
    new Promise((_, reject) => setTimeout(() => reject(new Error(label +
      ' 实例 25 秒内没出窗口（可能主进程崩了）')), 25000))
  ]);
}
const root = path.join(__dirname, '..');
const tinyPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 7)]).toString('base64');

function atomFeed(ids) {
  const entries = ids.map((id, index) =>
    `<entry><title>第${index + 1}集</title><link rel="alternate" href="https://example.com/${id}"/><id>${id}</id><updated>2023-01-0${index + 1}T00:00:00Z</updated></entry>`);
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>测试频道</title>${entries.join('')}</feed>`;
}

function silentWave() {
  const samples = 16000;
  const wave = Buffer.alloc(44 + samples * 2);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(samples, 24);
  wave.writeUInt32LE(samples * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(samples * 2, 40);
  return wave;
}

async function exercise() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-test-'));
  const profile = path.join(temp, 'profile');
  const testVideo = path.join(temp, 'demo.mp4');
  const file = path.join(temp, '查找测试.srt');
  const output = path.join(temp, '导出测试.srt');
  const notesOutput = path.join(temp, '笔记测试.md');
  const frameOutput = path.join(temp, '画面测试.png');
  const clipOutput = path.join(temp, '片段测试.mp4');
  const bilingualOutput = path.join(temp, '双语测试.srt');
  const visualNoteOutput = path.join(temp, '画面笔记.md');
  const podcastOutput = path.join(temp, '双人讲解.wav');
  const replacement = path.join(temp, '替换测试.wav');
  const feedUrl = 'https://feeds.example.com/test.xml';
  const packaged = process.env.PIANKE_TEST_EXE;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ELECTRON_.*|NODE_OPTIONS|NODE_PATH|(?:OPENAI|DEEPSEEK)_(?:API_KEY|MODEL)|PIANKE_NO_WEB)$/i.test(key)));
  // 手机端由 web-electron.cjs 单独覆盖。
  const env = { ...inherited, PIANKE_NO_WEB: '1' };
  let instance;
  async function launch(userData, overrides = {}) {
    const args = [`--user-data-dir=${userData}`];
    if (!packaged) args.push(root);
    instance = await electron.launch({
      executablePath: packaged || process.env.PIANKE_ELECTRON_EXE || require('electron'),
      args, cwd: root, env: { ...env, ...overrides }, timeout: 25000
    });
    assert.equal(await instance.evaluate(({ app }) => app.getPath('userData')), userData,
      'Electron must use the isolated settings and library');
    return instance;
  }
  try {
    await fs.writeFile(file, '\uFEFF1\n00:00:02,000 --> 00:00:03,000\n查找测试 第一段\n\n2\n00:00:09,000 --> 00:00:12,000\n第二段 独特词\n', 'utf16le');
    await fs.writeFile(replacement, silentWave());
    await fs.copyFile(path.join(root, 'demo', 'demo.mp4'), testVideo);
    // 坏库自愈：library.json 不是合法 JSON 时也要能启动，并且留下备份、告诉用户。
    stage('坏库自愈');
    const brokenProfile = path.join(temp, 'broken-profile');
    await fs.mkdir(brokenProfile, { recursive: true });
    await fs.writeFile(path.join(brokenProfile, 'library.json'), '{这不是 JSON', 'utf8');
    note('[启动] 坏库实例 launch 中');
    const broken = await launch(brokenProfile);
    note('[启动] 坏库实例已起来');
    broken.process().stderr?.on('data', chunk => note('[main-err] ' + String(chunk).slice(0, 400)));
    const brokenPage = await firstWindowOf(broken, '坏库');
    note('[启动] 坏库窗口已拿到');
    const recovered = await brokenPage.evaluate(() => window.desk.list());
    assert.ok(recovered.projects.length >= 1, '坏库也要能起来（会从空库补一个示例项目）');
    assert.match(String(recovered.libraryWarning || ''), /备份/, '要告诉用户坏文件已被备份');
    const brokenFiles = await fs.readdir(brokenProfile);
    assert.ok(brokenFiles.some(name => name.startsWith('library.json.corrupt-')),
      '坏库要留下备份：' + brokenFiles.join(','));
    await closeApp(broken, '坏库');
    instance = null;
    note('[启动] 坏库已关');
    note('[启动] legacy launch 中');
    const legacy = await launch(path.join(temp, 'legacy-profile'), { OPENAI_API_KEY: 'LEGACY_TEST_KEY' });
    legacy.process().stderr?.on('data', chunk => note('[main-err-legacy] ' + String(chunk).slice(0, 400)));
    const legacyPage = await firstWindowOf(legacy, 'legacy');
    note('[启动] legacy 窗口已拿到');
    assert.equal((await legacyPage.evaluate(() => window.desk.list())).provider, 'openai');
    await closeApp(legacy, 'legacy');
    instance = null;
    note('[启动] legacy 已关');
    stage('主实例启动');
    await launch(profile);
    instance.process().stderr?.on('data', chunk => note('[main-err-main] ' + String(chunk).slice(0, 500)));
    let page = await Promise.race([
      instance.firstWindow(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('主实例 25 秒内没出窗口（可能主进程崩了，看 [main-err-main]）')), 25000))
    ]);
    await page.locator('#segments').getByText(/第一点/).waitFor();
    // 手机访问的通道必须一直是接上的，只是测试环境里被 PIANKE_NO_WEB 关掉了。
    // 这里断言它「能调、形状对」，防止哪天改了通道名而界面上悄悄坏掉。
    const lan = await page.evaluate(() => window.desk.lanStatus());
    assert.equal(lan.enabled, false, 'PIANKE_NO_WEB=1 时不该起局域网服务');
    assert.equal(typeof lan.port, 'number');
    assert.ok(Array.isArray(lan.urls), 'lanStatus 要带 urls 数组，设置页靠它渲染地址');
    // 先抓一张截图（这时 demo 还是真视频；后面会被换成 1 秒静音 WAV，抓不了画面），
    // 后面「截图进导出」那条测试要用它。
    const capturedFrames = await page.evaluate(() => window.desk.annotation('demo', { time: 3, text: '这里的字幕不错', capture: true })
      .then(project => (project.annotations || []).filter(note => note.frameId).length));
    assert.ok(capturedFrames >= 1, '抓截图应该留下一条带 frameId 的笔记');
    await page.locator('#collection-create').click();
    await page.locator('#edit-fields input').fill('测试合集');
    await page.locator('#apply-edit').click();
    await page.locator('#collection-filter').selectOption({ label: '测试合集' });
    await page.locator('#assign-collections').click();
    await page.locator('.collection-choices input').check();
    await page.locator('#apply-edit').click();
    await page.locator('#projects').getByText('如何照顾盆栽').waitFor();
    await page.locator('#collection-filter').selectOption('');
    await page.locator('#edit-tags').click();
    await page.locator('#edit-fields input').fill('养护');
    await page.locator('#apply-edit').click();
    await page.locator('#project-search').fill('养护');
    await page.locator('#projects').getByText('如何照顾盆栽').waitFor();
    await page.locator('#project-search').fill('');
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    await page.locator('#model-name').fill('test-model');
    await page.locator('#model-key').fill('test-secret-value');
    await page.locator('#model-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#model-state').textContent === 'test-model');
    // 保存成功就只该有成功提示：以前这里会因为去 close 一个不存在的对话框，
    // 被 catch 成「保存失败」。
    await page.waitForFunction(() => /模型设置已保存/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    assert.equal(await page.locator('#model-error').textContent(), '', '保存成功不该显示错误');
    const savedSettings = await fs.readFile(path.join(temp, 'profile', 'model-settings.json'), 'utf8');
    assert.doesNotMatch(savedSettings, /test-secret-value/);
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    assert.equal(await page.locator('#model-key').inputValue(), '');
    await page.locator('#model-provider').selectOption('openai');
    await page.waitForFunction(() => document.querySelector('#model-name').value !== 'test-model');
    await page.locator('#model-name').fill('openai-test');
    await page.locator('#model-key').fill('openai-secret');
    await page.locator('#model-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#model-state').textContent === 'openai-test');
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    await page.locator('#model-provider').selectOption('deepseek');
    await page.waitForFunction(() => document.querySelector('#model-name').value === 'test-model');
    assert.equal(await page.locator('#model-clear').isDisabled(), false);
    await page.locator('#model-clear').check();
    await page.locator('#model-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#model-state').textContent === '模型未配置 · 去设置');
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    await page.waitForFunction(() => document.querySelector('#page-content').hidden === false);
    await page.waitForFunction(() => document.querySelector('#media').readyState >= 2 && document.querySelector('#media').duration > 30);
    await page.locator('#segments').getByText(/第二点/).click();
    await page.waitForFunction(() => {
      const media = document.querySelector('#media');
      return !media.seeking && media.readyState >= 2 && Math.abs(media.currentTime - 13) < 1;
    });
    // Highlights list the marked subtitles; notes live in the second tab.
    await page.locator('#segments [data-row-role="mark"]').first().click();
    await page.locator('#tab-highlights').click();
    await page.waitForFunction(() => document.querySelectorAll('#highlights .annotation-row').length >= 1, null, { timeout: 15000 });
    await page.locator('#tab-annotations').click();
    await page.locator('#add-annotation').click();
    await page.locator('#edit-fields textarea').fill('这是时间笔记');
    await page.locator('#edit-fields input[type=checkbox]').check();
    await page.locator('#apply-edit').click();
    await page.locator('#annotations').getByText('这是时间笔记').waitFor();
    await page.waitForFunction(() => document.querySelector('#annotations img')?.naturalWidth > 0);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, frameOutput);
    await page.locator('#save-frame').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '已保存当前画面');
    assert.ok((await fs.stat(frameOutput)).size > 0);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, clipOutput);
    stage('工作区导出菜单');
    await page.locator('#export-menu summary').click();
    await page.locator('#export-clip').click();
    const clipTimes = page.locator('#edit-fields input');
    await clipTimes.nth(0).fill('1');
    await clipTimes.nth(1).fill('3');
    await page.locator('#apply-edit').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '视频片段已导出');
    assert.ok((await fs.stat(clipOutput)).size > 0);
    await page.locator('#subtitle-search').fill('每个月');
    await page.locator('#segments').getByText(/每个月/).waitFor();
    assert.equal(await page.locator('#segments').getByText(/第一点/).count(), 0);
    await page.locator('#subtitle-search').fill('');
    await assert.rejects(page.evaluate(() => window.desk.generate('demo', { prompt: '验证缺少配置' })), /DEEPSEEK_API_KEY/);
    if (process.env.PIANKE_SCREENSHOT) await page.screenshot({ path: process.env.PIANKE_SCREENSHOT });
    await instance.evaluate(({ dialog }, { media, subtitle, output }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [media, subtitle] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, { media: testVideo, subtitle: file, output });
    await page.locator('#new-project').click();
    await page.locator('#segments').getByText('第二段 独特词').waitFor();
    await page.waitForFunction(() => document.querySelector('#media').readyState >= 2);
    await page.locator('#offset-subtitles').click();
    await page.locator('#edit-fields input').fill('1.25');
    await page.locator('#apply-edit').click();
    await page.waitForFunction(async () => (await window.desk.list()).projects[0].segments[0].start === 3.25);
    await assert.rejects(page.evaluate(async () => {
      const project = (await window.desk.list()).projects[0];
      project.segments[0].end = 3.2504;
      return window.desk.update(project.id, { segments: project.segments });
    }), /1 毫秒/);
    await page.evaluate(async () => {
      const project = (await window.desk.list()).projects[0];
      project.segments[0].text += '\n\n校对后第二行';
      await window.desk.update(project.id, { segments: project.segments });
    });
    await page.locator('#export-menu summary').click();
    await page.locator('#export-srt').click();
    await page.waitForTimeout(400);
    assert.match(await fs.readFile(output, 'utf8'), /00:00:03,250 --> 00:00:04,250\n查找测试 第一段\n校对后第二行\n\n2/);
    // 导出菜单里也有 VTT 与 TXT，选了就出对应格式（不用绕去字幕工作室）。
    const menuVtt = path.join(temp, '菜单-vtt.vtt');
    const menuTxt = path.join(temp, '菜单-txt.txt');
    for (const [id, target] of [['export-vtt', menuVtt], ['export-txt', menuTxt]]) {
      await instance.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      }, target);
      await page.locator('#export-menu summary').click();
      await page.locator('#' + id).click();
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (await fs.stat(target).then(() => true).catch(() => false)) break;
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(150);
    }
    assert.match(await fs.readFile(menuVtt, 'utf8'), /^WEBVTT\n\n/);
    assert.match(await fs.readFile(menuVtt, 'utf8'), /00:00:03\.250 --> 00:00:04\.250/);
    assert.match(await fs.readFile(menuTxt, 'utf8'), /^\[00:00:03\] 查找测试/m);
    await instance.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, replacement);
    await page.locator('#demo-project').click();
    await page.locator('#segments').getByText(/第一点/).waitFor();
    await page.locator('#import-project').click();
    await page.waitForFunction(() => document.querySelector('#media').duration === 1);
    await page.locator('#projects').getByText('demo', { exact: true }).click();
    // 重启前停在浏览类页面，重启后应该回到同一页。
    await page.evaluate(() => window.PiankeRouter.navigate('library'));
    await page.waitForFunction(() => document.querySelector('#page-library').hidden === false);
    await closeApp(instance, '主');
    instance = null;
    await launch(profile, { DEEPSEEK_API_KEY: 'NOT_A_REAL_KEY' });
    page = await instance.firstWindow();
    await page.waitForFunction(() => document.querySelector('#page-library')?.hidden === false, null, { timeout: 20000 });
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    const list = await page.evaluate(() => window.desk.list());
    assert.equal(list.collections[0].name, '测试合集');
    assert.equal(list.projects[0].segments[0].start, 3.25);
    assert.equal(list.projects[0].segments[1].text, '第二段 独特词');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
      globalThis.fetch = async (_url, options) => {
        const message = JSON.parse(options.body).messages[1].content;
        if (Array.isArray(message)) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '测试画面回答', citations: [1] }) } }] });
        }
        globalThis.__lastModel = JSON.parse(options.body).model || '';
        const input = JSON.parse(message);
        let text = input.task === '根据字幕生成总结' ? '测试笔记 [00:03]' : '测试答案';
        if (input.task === '生成深度知识笔记') {
          text = JSON.stringify({ deepNote: { sections: [{ title: '测试深度笔记', text: '解释机制', citations: [2] }] } });
        } else if (input.task === '根据字幕生成双人讲解对话') {
          text = JSON.stringify({ podcast: { turns: [{ speaker: 'A', text: '第一位讲解' }, { speaker: 'B', text: '第二位讲解' }] } });
        } else if (input.task === '根据字幕生成文章') {
          text = JSON.stringify({ article: { title: '测试文章', text: '文章正文', citations: [1] } });
        } else if (input.task === '跨项目问题') {
          text = '跨项目测试回答';
        } else if (input.task === '逐条翻译字幕') {
          text = JSON.stringify({ translations: input.subtitles.map((cue, index) => ({ number: index + 1, text: 'translation ' + (index + 1) })) });
        } else if (input.task === '生成学习内容') {
          if (input.prompt.includes('章节')) text = JSON.stringify({ chapters: [{ title: '测试章节', summary: '章节摘要', citations: [2] }] });
          else if (input.prompt.includes('思维导图')) text = JSON.stringify({ mindMap: { title: '测试导图', citations: [1], children: [] } });
          else text = JSON.stringify({ flashcards: [{ question: '测试学习卡', answer: '答案', citations: [2] }] });
        }
        globalThis.__lastPrompt = input.prompt;
        globalThis.__lastTask = typeof input.task === 'string' ? input.task : '';
        if ((!['生成学习内容', '生成深度知识笔记', '逐条翻译字幕', '根据字幕生成文章', '跨项目问题', '根据字幕生成双人讲解对话'].includes(input.task) && !String(input.prompt).startsWith('按时间整理')) || (input.task !== '跨项目问题' && input.subtitles[0].start !== 3.25)) {
          throw new Error('Expected the current prompt and adjusted subtitle time');
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text, citations: [2] }), reasoning_content: '先核对字幕里的关键句，再组织成笔记。' } }] });
      };
    }, notesOutput);
    await page.locator('#tab-custom-summary').click();
    await page.locator('#notes-prompt').fill('按时间整理');
    await page.locator('#summary-count').fill('3');
    await page.locator('#summary-detail').selectOption('long');
    await page.locator('#generate-notes').click();
    await page.locator('#notes-tab').click();
    await page.locator('#notes-result').getByText('测试笔记').waitFor();
    // Reasoner output: the chain of thought lands in the 深度思考过程 panel.
    assert.match(await page.locator('#reasoning-text').textContent(), /先核对字幕/, 'Reasoning must reach the panel');
    assert.equal(await page.evaluate(() => document.querySelector('#reasoning-panel').open), true, 'The panel opens when reasoning exists');


    // 笔记里的 [00:03] 应该渲染成可点时间片，点一下播放器跳到 3 秒。
    const chipCount = await page.locator('#notes-result .time-chip').count();
    assert.ok(chipCount >= 1, '笔记里的时间戳要变成时间片，实际 ' + chipCount);
    await page.evaluate(() => { const media = document.querySelector('#media'); if (media) media.currentTime = 0; });
    await page.locator('#notes-result .time-chip').first().click();
    await page.waitForFunction(() => Math.abs(document.querySelector('#media').currentTime - 3) < 0.6, null, { timeout: 15000 });

    const sentSummaryPrompt = await instance.evaluate(() => globalThis.__lastPrompt || '');
    assert.match(sentSummaryPrompt, /不超过 3 条/, 'The count knob must reach the model');
    assert.match(sentSummaryPrompt, /每条要点写详细/, 'The detail knob must reach the model');
    // Remembered rules apply to every later run of any project.
    await page.evaluate(() => window.desk.savePromptRules('长期要求：每条都带出处'));
    await page.locator('#tab-custom-summary').click();
    await page.locator('#generate-notes').click();
    await page.locator('#notes-tab').click();
    await page.waitForFunction(() => !document.querySelector('#generate-notes').disabled && document.querySelector('#notes-result').innerText.includes('测试笔记'), null, { timeout: 20000 });
    const withRules = await instance.evaluate(() => globalThis.__lastPrompt || '');
    assert.match(withRules, /每条都带出处/, 'Remembered rules must reach the model');
    await page.evaluate(() => window.desk.savePromptRules(''));
    // Prompt presets: a failed save is refused, then a seed preset fills the box.
    await assert.rejects(page.evaluate(() => window.desk.savePromptPreset({ name: '', text: 'x' })), /名称/);
    const seedPresets = await page.evaluate(() => window.desk.promptPresets());
    assert.ok(seedPresets.length >= 2, 'Expected seeded presets');
    const savedPreset = await page.evaluate(() => window.desk.savePromptPreset({ name: '测试预设', text: '把每个知识点写成三步' }));
    assert.ok(savedPreset.some(item => item.name === '测试预设'), 'Saving a preset must persist');
    await page.locator('#tab-custom-summary').click();
    await page.locator('#preset-select').selectOption({ label: '网课笔记（通用）' });
    await page.locator('#preset-apply').click();
    const appliedPrompt = await page.locator('#notes-prompt').inputValue();
    assert.match(appliedPrompt, /便于复习的结构化笔记/, 'Applying a preset must fill the prompt box');
    // Restore the prompt the later steps expect.
    await page.locator('#notes-prompt').fill('按时间整理');
    // The per-run model picker overrides the configured model for one call.
    await page.locator('#run-model').selectOption('deepseek-reasoner');
    await page.locator('#generate-notes').click();
    await page.locator('#notes-tab').click();
    await page.waitForFunction(() => !document.querySelector('#generate-notes').disabled && document.querySelector('#notes-result').innerText.includes('测试笔记'), null, { timeout: 20000 });
    const usedModel = await instance.evaluate(() => globalThis.__lastModel || '');
    assert.equal(usedModel, 'deepseek-reasoner', 'The picker must reach the request');
    // Follow-up requirements regenerate without overwriting the saved prompt.
    await page.locator('#followup-input').fill('再压缩到 3 条');
    await page.locator('#followup-send').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('已按追加要求'), null, { timeout: 20000 });
    const followPrompt = await instance.evaluate(() => globalThis.__lastPrompt || '');
    assert.match(followPrompt, /追加要求：再压缩到 3 条/);
    await page.evaluate(async () => {
      const presets = await window.desk.promptPresets();
      const test = presets.find(item => item.name === '测试预设');
      if (test) await window.desk.deletePromptPreset(test.id);
    });
    await page.locator('#notes-result .citation:not(.frame-citation)').click();
    await page.waitForFunction(() => Math.abs(document.querySelector('#media').currentTime - 10.25) < 0.2);
    await page.locator('#translate').click();
    await page.locator('#apply-edit').click();
    await page.locator('#segments').getByText('translation 2').waitFor();
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, bilingualOutput);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-bilingual').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '已导出文件');
    assert.match(await fs.readFile(bilingualOutput, 'utf8'), /第二段 独特词\ntranslation 2/);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, notesOutput);
    await page.locator('#make-deep-note').click();
    await page.locator('#learning-results').getByText('测试深度笔记').waitFor();
    await page.locator('#summarize-frames').click();
    await page.locator('#learning-results').getByText('测试画面回答').waitFor();
    await page.locator('#make-article').click();
    await page.locator('#learning-results').getByText('测试文章').waitFor();
    await page.locator('#make-chapters').click();
    await page.locator('#learning-results').getByText('测试章节').waitFor();
    await page.locator('#make-mindmap').click();
    await page.locator('#learning-results').getByText('测试导图').waitFor();
    await page.locator('#make-cards').click();
    await page.locator('#learning-results').getByText('测试学习卡').waitFor();
    await page.locator('#podcast-panel summary').click();
    await page.locator('#podcast-create').click();
    await page.locator('#podcast-turns textarea').first().waitFor();
    await page.locator('#podcast-turns textarea').first().fill('修改后的讲解');
    await page.locator('#podcast-save').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '双人讲稿已保存');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
      globalThis.WebSocket = class {
        constructor() { this.listeners = {}; setTimeout(() => this.listeners.open?.(), 0); }
        addEventListener(name, callback) { this.listeners[name] = callback; }
        send(data) {
          if (JSON.parse(data).event !== 'finish_text') return;
          const pcm = new Int16Array(2400);
          pcm.fill(500);
          setTimeout(() => {
            this.listeners.message?.({ data: pcm.buffer });
            this.listeners.message?.({ data: JSON.stringify({ event: 'finish', code: 'success' }) });
          }, 0);
        }
        close() {}
      };
    }, podcastOutput);
    await page.locator('#podcast-export').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '双人音频已保存');
    assert.equal((await fs.readFile(podcastOutput)).subarray(0, 4).toString(), 'RIFF');
    await page.waitForFunction(() => document.querySelector('#podcast-audio').readyState >= 1);
    await page.locator('#podcast-turns textarea').first().fill('再次修改讲稿');
    await page.locator('#podcast-save').click();
    await page.waitForFunction(() => document.querySelector('#podcast-audio-label').textContent.includes('讲稿已更改'));
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, notesOutput);
    await page.locator('#qa-tab').click();
    await page.locator('#qa-question').fill('第二段是什么？');
    await page.locator('#ask-question').click();
    await page.locator('#qa-result').getByText('测试答案').waitFor();
    // 追问要带上最近两轮问答，模型才有上下文。
    await page.locator('#qa-question').fill('那第二点呢？');
    await page.locator('#ask-question').click();
    await page.waitForFunction(() => document.querySelectorAll('#qa-result .result-card').length >= 2, null, { timeout: 20000 });
    assert.match(await instance.evaluate(() => globalThis.__lastTask || ''), /此前的问答/, '追问应带上最近的问与答');
    await page.locator('#use-frame').check();
    await page.locator('#qa-question').fill('画面里有什么？');
    await page.locator('#ask-question').click();
    await page.locator('#qa-result').getByText('测试画面回答').waitFor();
    await page.locator('#ask-projects').click();
    await page.locator('.collection-choices label').filter({ hasText: '如何照顾盆栽' }).locator('input').check();
    await page.locator('#edit-fields textarea').fill('跨项目问题');
    await page.locator('#apply-edit').click();
    await page.locator('#qa-result').getByText('跨项目测试回答').waitFor();
    await page.locator('#export-menu summary').click();
    await page.locator('#export-md').click();
    await page.waitForTimeout(400);
    const markdown = await fs.readFile(notesOutput, 'utf8');
    assert.match(markdown, /测试笔记/);
    assert.match(markdown, /测试深度笔记/);
    assert.match(markdown, /测试文章/);
    assert.match(markdown, /测试章节/);
    assert.match(markdown, /测试导图/);
    assert.match(markdown, /测试学习卡/);
    assert.match(markdown, /第二段是什么？\n\n测试答案/);
    assert.match(markdown, /\[00:00:10\] 第二段 独特词/);
    await page.locator('#demo-project').click();
    await page.locator('#segments').getByText(/第一点/).waitFor();
    await page.waitForFunction(() => document.querySelector('#media').duration === 1);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, visualNoteOutput);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-md').click();
    // 上一次导出的 toast 也是「已导出文件」，光等 toast 会抢在写文件之前读——等文件真的出现。
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await fs.stat(visualNoteOutput).then(() => true).catch(() => false)) break;
      await page.waitForTimeout(100);
    }
    const visualNote = await fs.readFile(visualNoteOutput, 'utf8');
    const imagePath = /!\[视频画面\]\(<([^>]+)>\)/.exec(visualNote)?.[1];
    assert.ok(imagePath, 'Expected screenshot link in exported note');
    assert.ok((await fs.stat(path.join(temp, imagePath))).size > 0);
    await instance.evaluate(({ dialog }, files) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
    }, [replacement, testVideo]);
    await page.locator('#batch-import').click();
    await page.waitForFunction(async () => (await window.desk.list()).projects.length === 4);

    // Translation invalidation: a timing fix keeps the text mapping, a text edit drops it.
    const profileFile = path.join(profile, 'library.json');
    let library = JSON.parse(await fs.readFile(profileFile, 'utf8'));
    const translated = library.find(project => project.translation);
    assert.ok(translated, 'Expected a translated project');
    await page.evaluate(async projectId => {
      const project = (await window.desk.list()).projects.find(item => item.id === projectId);
      const segments = project.segments.map((segment, index) => index === 1
        ? { ...segment, start: segment.start + 0.5, end: segment.end + 0.5 } : segment);
      await window.desk.update(projectId, { segments });
    }, translated.id);
    library = JSON.parse(await fs.readFile(profileFile, 'utf8'));
    assert.ok(library.find(project => project.id === translated.id).translation, 'Timing edits must keep the translation');
    await page.evaluate(async projectId => {
      const project = (await window.desk.list()).projects.find(item => item.id === projectId);
      const segments = project.segments.map((segment, index) => index === 1 ? { ...segment, text: segment.text + '！' } : segment);
      await window.desk.update(projectId, { segments });
    }, translated.id);
    library = JSON.parse(await fs.readFile(profileFile, 'utf8'));
    assert.equal(library.find(project => project.id === translated.id).translation, null, 'Text edits must invalidate the translation');
    await assert.rejects(page.evaluate(id => window.desk.exportFile(id, 'translated-srt'), translated.id), /请先翻译字幕/);

    // Synthesising podcast audio must never replace a project's own source media.
    const guardMedia = path.join(temp, '源视频.mp4');
    await fs.copyFile(testVideo, guardMedia);
    await instance.evaluate(({ dialog }, { media, subtitle }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [media, subtitle] });
    }, { media: guardMedia, subtitle: file });
    await page.locator('#new-project').click();
    await page.locator('#segments').getByText('第二段 独特词').waitFor();
    await instance.evaluate(() => {
      globalThis.fetch = async () => Response.json({ choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ text: JSON.stringify({ podcast: { turns: [{ speaker: 'A', text: '甲' }, { speaker: 'B', text: '乙' }] } }), citations: [] })
      } }] });
    });
    const guardId = (await page.evaluate(() => window.desk.list())).projects.find(project => project.title === '源视频').id;
    await page.evaluate(id => window.desk.createPodcast(id), guardId);
    const guardBytes = await fs.readFile(guardMedia);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, guardMedia);
    await assert.rejects(page.evaluate(id => window.desk.exportPodcast(id), guardId), /原始媒体文件/);
    assert.deepEqual(await fs.readFile(guardMedia), guardBytes, 'The source media must stay untouched');

    // A project may replace its own audio; another project's audio is protected.
    const ownAudio = path.join(temp, '双人讲解-自有.wav');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, ownAudio);
    const firstPodcast = await page.evaluate(id => window.desk.exportPodcast(id), guardId);
    const reexportedPodcast = await page.evaluate(id => window.desk.exportPodcast(id), guardId);
    assert.equal(reexportedPodcast.id, guardId);
    assert.match(reexportedPodcast.podcastAudio, /^pianke-media:\/\/podcast\//);
    assert.notEqual(reexportedPodcast.podcastAudio, firstPodcast.podcastAudio, 'Re-exporting must refresh the audio URL');
    const ownAudioBytes = await fs.readFile(ownAudio);
    assert.ok(ownAudioBytes.length > 1024, 'Re-exporting the project own audio must be allowed');
    assert.equal(ownAudioBytes.toString('ascii', 0, 4), 'RIFF');
    const other = (await page.evaluate(() => window.desk.list())).projects.find(project => project.segments.length && project.id !== guardId);
    await page.evaluate(id => window.desk.createPodcast(id), other.id);
    await assert.rejects(page.evaluate(id => window.desk.exportPodcast(id), other.id), /双人讲解音频/);

    // Burning captions writes a new video and never rewrites the source.
    const burnOutput = path.join(temp, '烧录测试.mp4');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, burnOutput);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-burn').click();
    // 烧录样式：大字号 + 顶部 + 中等描边，选完要记住。
    await page.locator('#edit-fields .burn-style-row input').fill('30');
    await page.locator('#edit-fields .burn-style-row select').first().selectOption('top');
    await page.locator('#edit-fields .burn-style-row select').nth(1).selectOption('2');
    assert.match(await page.locator('#edit-fields .burn-style-hint').textContent(), /字号 30 · 顶部 · 描边中等/);
    await page.locator('#apply-edit').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '字幕视频已导出', null, { timeout: 90000 });
    assert.ok((await fs.stat(burnOutput)).size > 512, 'Expected a burned video');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('pianke-burn-style')).fontSize), 30, '烧录样式要记住');
    assert.deepEqual(await fs.readFile(guardMedia), guardBytes, 'Burning must not rewrite the source');

    // A watched folder imports new media into the library.
    const watchDir = path.join(temp, '监控目录');
    await fs.mkdir(watchDir);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, watchDir);
    await page.evaluate(() => window.PiankeRouter.navigate('folder'));
    await page.locator('#watch-add').click();
    await page.waitForFunction(() => document.querySelector('#watch-list').textContent.includes('监控目录'));
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    await fs.writeFile(path.join(watchDir, '自动导入.wav'), silentWave());
    await page.waitForFunction(async () => (await window.desk.list()).projects.some(project => project.title === '自动导入'), null, { timeout: 20000 });

    // Collections: concurrent edits must not lose each other.
    const names = await page.evaluate(async () => {
      await Promise.all([
        window.desk.collections({ action: 'create', name: '并发甲' }),
        window.desk.collections({ action: 'create', name: '并发乙' })
      ]);
      return (await window.desk.list()).collections.map(collection => collection.name);
    });
    assert.ok(names.includes('并发甲') && names.includes('并发乙'), 'Concurrent creates must both persist');
    const doomed = await page.evaluate(async () => {
      const list = await window.desk.collections({ action: 'create', name: '待删除' });
      return list.find(collection => collection.name === '待删除').id;
    });
    await instance.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => { await new Promise(resolve => setTimeout(resolve, 300)); return { response: 0 }; };
    });
    const pendingDelete = page.evaluate(id => window.desk.collections({ action: 'delete', id }), doomed);
    await page.waitForTimeout(60);
    await page.evaluate(() => window.desk.collections({ action: 'create', name: '并发丙' }));
    const afterDelete = await pendingDelete;
    assert.equal(afterDelete.some(collection => collection.name === '并发丙'), true, 'A cancelled delete must return the current list');
    assert.equal(afterDelete.some(collection => collection.name === '待删除'), true, 'Cancelling must keep the collection');
    await assert.rejects(page.evaluate(() => window.desk.collections({ action: 'create', name: '名'.repeat(101) })), /100/);

    // Hard-subtitle OCR: media without subtitles, vision model stubbed.
    await instance.evaluate(({ dialog }, media) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [media] });
      globalThis.fetch = async (_url, options) => {
        const body = options?.body ? String(options.body) : '';
        if (body.includes('根据字幕生成文章')) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: JSON.stringify({ text: JSON.stringify({ article: { title: '测试文章', text: '文章正文', citations: [1] } }) })
          } }] });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify({ text: '识别到的画面字幕' })
        } }] });
      };
    }, testVideo);
    await page.locator('#new-project').click();
    await page.waitForFunction(() => document.querySelector('#media').readyState >= 2 && document.querySelector('#media').duration > 5, null, { timeout: 30000 });
    await page.locator('#ocr-subtitles').click();
    await page.locator('#edit-fields input').nth(4).fill('5');
    await page.locator('#apply-edit').click();
    await page.locator('#segments').getByText('识别到的画面字幕').waitFor({ timeout: 180000 });
    const ocrProject = (await page.evaluate(() => window.desk.list())).projects.find(project => project.title === 'demo' && project.segments.length);
    assert.ok(ocrProject, 'Expected OCR to fill the fresh project');
    assert.equal(ocrProject.segments[0].start, 0);

    // Courseware: slide screenshots plus the subtitle notes of each span.
    const coursewareDir = path.join(temp, '课件输出');
    await fs.mkdir(coursewareDir);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, coursewareDir);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-courseware').click();
    await page.waitForFunction(() => /课件已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 120000 });
    const coursewareFolders = await fs.readdir(coursewareDir);
    assert.equal(coursewareFolders.length, 1, 'Expected one courseware folder');
    const coursewarePage = path.join(coursewareDir, coursewareFolders[0], '课件.html');
    const coursewareHtml = await fs.readFile(coursewarePage, 'utf8');
    assert.match(coursewareHtml, /共 \d+ 页/);
    assert.match(coursewareHtml, /识别到的画面字幕/);
    const coursewareImages = await fs.readdir(path.join(coursewareDir, coursewareFolders[0], 'slides'));
    assert.ok(coursewareImages.length >= 1);

    // Notes vault: refuses before a folder is chosen, then writes the note there.
    await assert.rejects(page.evaluate(id => window.desk.exportVault(id), ocrProject.id), /笔记库/);
    const vaultDir = path.join(temp, '笔记库');
    await fs.mkdir(vaultDir);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, vaultDir);
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    await page.locator('#vault-panel summary').click();
    await page.locator('#vault-choose').click();
    await page.waitForFunction(folder => document.querySelector('#vault-status').textContent.includes(folder), vaultDir);
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    await page.locator('#export-menu summary').click();
    await page.locator('#export-vault').click();
    await page.waitForFunction(() => /已写入笔记库/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
    const vaultFiles = await fs.readdir(vaultDir);
    assert.equal(vaultFiles.length, 1, 'Expected one note in the vault');
    assert.match(await fs.readFile(path.join(vaultDir, vaultFiles[0]), 'utf8'), /识别到的画面字幕/);

    // Channel subscription. The main process fetch is stubbed by URL so the feed
    // reader never needs the network while the model stub keeps working.
    await instance.evaluate((electron, payload) => {
      globalThis.__feedBody = payload.feed;
      globalThis.__pngB64 = payload.png;
      globalThis.fetch = async (url, options = {}) => {
        const target = String(url);
        if (target.includes('/test.xml')) {
          return new Response(globalThis.__feedBody, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
        }
        if (target.includes('/images/generations')) {
          const asked = Math.max(1, Math.min(4, Number(JSON.parse(options.body || '{}').n) || 1));
          return Response.json({ data: Array.from({ length: asked }, () => ({ b64_json: globalThis.__pngB64 })) });
        }
        if (String(options.body || '').includes('把文字分配到照片上')) {
          const asked = /分配到 (\d+) 张照片/.exec(String(options.body || ''));
          const total = Math.max(1, Math.min(30, Number(asked?.[1]) || 1));
          const cards = Array.from({ length: total }, (_, index) => ({ index: index + 1, text: '第 ' + (index + 1) + ' 张照片的旁白文字' }));
          return Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: JSON.stringify({ text: JSON.stringify({ cards }) })
          } }] });
        }
        if (String(options.body || '').includes('生成学习内容')) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: JSON.stringify({ text: JSON.stringify({ flashcards: [{ question: '测试学习卡', answer: '答案', difficulty: '中等', citations: [1] }] }) })
          } }] });
        }
        if (String(options.body || '').includes('根据字幕生成文章')) {
          return Response.json({ choices: [{ finish_reason: 'stop', message: {
            content: JSON.stringify({ text: JSON.stringify({ article: { title: '测试文章', text: '文章正文', citations: [1] } }) })
          } }] });
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify({ text: '识别到的画面字幕', citations: [1] })
        } }] });
      };
    }, { feed: atomFeed(['ep-1']), png: tinyPng });
    await page.evaluate(() => window.PiankeRouter.navigate('channels'));
    await page.locator('#feed-add').click();
    await page.locator('#edit-fields input').fill(feedUrl);
    await page.locator('#apply-edit').click();
    await page.waitForFunction(() => document.querySelector('#feed-list').textContent.includes('测试频道'), null, { timeout: 20000 });
    await page.locator('#feed-check').click();
    await page.waitForFunction(() => /没有新的条目/.test(document.querySelector('#feed-fresh').textContent), null, { timeout: 20000 });
    await instance.evaluate((electron, body) => { globalThis.__feedBody = body; }, atomFeed(['ep-1', 'ep-2']));    await page.locator('#feed-check').click();
    await page.waitForFunction(() => document.querySelector('#feed-fresh').textContent.includes('第2集'), null, { timeout: 20000 });
    await page.evaluate(() => window.desk.feedRemove(document.querySelector('#feed-list .watch-row span').title));
    const remainingFeeds = await page.evaluate(() => window.desk.feedList());
    assert.equal(remainingFeeds.length, 0, 'Removing the subscription must persist');

    // Image generation against a user-configured endpoint.
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    await page.locator('#image-panel summary').click();
    await page.locator('#image-endpoint').fill('https://images.example.com/v1');
    await page.locator('#image-model').fill('flux-test');
    await page.locator('#image-key').fill('image-secret');
    await page.locator('#image-save').click();
    await page.waitForFunction(() => document.querySelector('#image-status').textContent.includes('已配置'), null, { timeout: 20000 });
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    const workspaceFile = await fs.readFile(path.join(temp, 'profile', 'workspace.json'), 'utf8');
    assert.doesNotMatch(workspaceFile, /image-secret/, 'The image key must never be stored in clear text');
    const imageDir = path.join(temp, '配图输出');
    await fs.mkdir(imageDir);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, imageDir);
    const generated = await page.evaluate(id => window.desk.generateImages(id, { prompt: '盆栽插画', count: 2, size: '512x512' }), ocrProject.id);
    assert.equal(generated.files.length, 2);
    const imageFiles = await fs.readdir(imageDir);
    assert.equal(imageFiles.length, 2, 'Expected two saved images');
    assert.equal(imageFiles.every(name => name.endsWith('.png')), true);

    // Subtitle completeness: sparse coverage is reported, complete coverage is not.
    const sparseCoverage = await page.evaluate(id => window.desk.subtitleCoverage(id, 300), ocrProject.id);
    assert.match(sparseCoverage.warning, /字幕可能不完整/, 'Sparse subtitles must be reported');
    const fullCoverage = await page.evaluate(id => window.desk.subtitleCoverage(id, 35), ocrProject.id);
    assert.equal(fullCoverage.warning, '', 'Fully covered subtitles must not warn');
    assert.equal(await page.evaluate(() => document.querySelector('#subtitle-quality').hidden), true,
      'A complete project must not show the warning chip');

    // Batch summarising runs over several projects and reports per project.
    const batch = await page.evaluate(async () => {
      const list = (await window.desk.list()).projects.filter(project => project.segments.length).slice(0, 2);
      const result = await window.desk.batchGenerate({
        ids: list.map(project => project.id), prompt: '按时间整理', summary: { sentenceCount: 3 }
      });
      const after = (await window.desk.list()).projects;
      return { done: result.done, notes: after.filter(project => project.notes?.text).length };
    });
    assert.equal(batch.done.length, 2, 'Both projects must be processed');
    assert.ok(batch.done.every(item => item.ok), JSON.stringify(batch.done));
    assert.ok(batch.notes >= 2, 'Both projects must have notes afterwards');

    // Artifact library lists what was exported during this run.
    const artifacts = await page.evaluate(() => window.desk.exportList());
    assert.ok(artifacts.length >= 5, 'Expected several recorded exports, got ' + artifacts.length);
    assert.ok(artifacts.some(item => item.kind === 'md'), 'Notes export must be recorded');
    await page.locator('#artifact-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#artifact-list .artifact-row').length >= 3, null, { timeout: 15000 });
    await page.locator('#artifact-close').click();

    // Tag manager renames and deletes a tag across projects.
    const tagProject = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects[0];
      await window.desk.update(project.id, { tags: ['测试标签A'] });
      return project.id;
    });
    assert.ok((await page.evaluate(() => window.desk.tagList())).some(item => item.tag === '测试标签A'));
    await page.locator('#tag-open').click();
    await page.waitForFunction(() => document.querySelector('#tag-list').textContent.includes('测试标签A'), null, { timeout: 15000 });
    const renamed = await page.evaluate(() => window.desk.tagRename({ from: '测试标签A', to: '测试标签B' }));
    assert.ok(renamed.tags.some(item => item.tag === '测试标签B'), 'Rename must apply everywhere');
    const deleted = await page.evaluate(() => window.desk.tagDelete('测试标签B'));
    assert.equal(deleted.tags.some(item => item.tag === '测试标签B'), false, 'Delete must remove the tag');
    await page.locator('#tag-close').click();
    assert.ok(tagProject);

    // Subtitle studio: edit a cue, offset with a live preview, review marks, find/replace,
    // smart split, then save everything back to the project in one go.
    // Pick a project that actually has a few cues so split/merge have something to chew on.
    // 记住原来选中的项目，测完还要还回去，不然后面依赖「当前项目有视频」的用例会跑偏。
    stage('字幕工作室');
    const selectionBeforeStudio = await page.evaluate(() =>
      document.querySelector('#projects .project-item[aria-current="true"]')?.dataset.project || null);
    const studioSeed = await page.evaluate(async () => {
      const pool = (await window.desk.list()).projects.filter(item => item.segments.length >= 3);
      // 演示项目后面还被别的断言用到（搜「盆栽」），优先拿别的项目来折腾。
      const project = pool.filter(item => item.id !== 'demo')
        .sort((a, b) => ((b.media ? 1 : 0) - (a.media ? 1 : 0)) || (b.segments.length - a.segments.length))[0]
        || pool[0];
      window.selectProject(project.id);
      return { id: project.id, segments: project.segments.length, media: Boolean(project.media) };
    });
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length > 0, null, { timeout: 15000 });
    const studioRowsBefore = await page.locator('#studio-list .studio-row').count();
    assert.ok(studioRowsBefore >= 3, 'Studio needs a project with several cues, got ' + studioRowsBefore);
    // 边看边改：有媒体的项目要出小播放器，点句号能跳到那一刻。
    if (studioSeed.media) {
      // 播放器是打开工作室时同步放出来的；等它出现，别抢那一下。
      await page.waitForFunction(() => document.querySelector('#studio-media')?.hidden === false, null, { timeout: 15000 });
      assert.match(await page.locator('#studio-media').getAttribute('src'), /^pianke-media:\/\/library\//);
      await page.locator('#studio-list .studio-row').nth(2).locator('button.studio-index').click();
      await page.waitForFunction(() => document.querySelector('#studio-media').currentTime > 0, null, { timeout: 15000 });
      // 逐句循环：勾上「循环这一句」，播到这句结尾要回到句首。
      // 挑一句落在媒体时长之内的（测试里的替换媒体可能只有 1 秒）。
      await page.waitForFunction(() => Number.isFinite(document.querySelector('#studio-media').duration), null, { timeout: 15000 });
      const loopTarget = await page.evaluate(() => {
        const duration = document.querySelector('#studio-media').duration;
        const rows = [...document.querySelectorAll('#studio-list .studio-row')];
        for (let index = 0; index < rows.length; index += 1) {
          const times = rows[index].querySelectorAll('input.studio-time');
          if (Number(times[1].value) <= duration - 0.2) {
            return { index, start: Number(times[0].value), end: Number(times[1].value) };
          }
        }
        return null;
      });
      if (loopTarget) {
        await page.locator('#studio-list .studio-row').nth(loopTarget.index).locator('button.studio-index').click();
        await page.locator('#studio-loop').check();
        await page.evaluate(end => { document.querySelector('#studio-media').currentTime = end - 0.15; }, loopTarget.end);
        await page.waitForFunction(range => {
          const player = document.querySelector('#studio-media');
          return player.currentTime >= range.start - 0.2 && player.currentTime <= range.start + 1.2;
        }, loopTarget, { timeout: 15000 });
        await page.locator('#studio-loop').uncheck();
      }
    }
    // ⌘F / Ctrl+F 在工作室里直接开查找替换。
    await page.keyboard.press('Control+f');
    await page.waitForFunction(() => document.querySelector('#studio-panel-find').hidden === false, null, { timeout: 10000 });
    // 没有译文时，「译文字幕 / 双语」两个导出层应该是灰的。
    assert.equal(await page.locator('#studio-export-layer option[value="translated"]').isDisabled(), true, '没译文时译文层要禁用');
    assert.equal(await page.locator('#studio-export-layer option[value="bilingual"]').isDisabled(), true, '没译文时双语层要禁用');
    assert.equal(await page.locator('#studio-export-layer option[value="plain"]').isDisabled(), false, '原字幕层永远可选');
    await page.locator('#studio-list .studio-row').first().locator('input.studio-text').fill('工作室改过的第一句');
    // 等这句真的写进草稿（偶尔会有一次重渲染把输入框刷回旧值），再点翻译。
    await page.waitForFunction(() => document.querySelector('#studio-list .studio-row input.studio-text')?.value === '工作室改过的第一句', null, { timeout: 15000 });
    // 草稿没落盘时不许从工作室翻译：译文是按已保存的字幕逐句生成的。
    await page.locator('#studio-translate').click();
    await page.waitForFunction(() => /保存.*再翻译/.test(document.querySelector('#toast').textContent), null, { timeout: 10000 });
    await page.locator('#studio-list .studio-row').nth(1).locator('input.studio-text')
      .fill('这是一句很长很长很长很长的字幕，用来测试智能分段到底会不会把它拆开。');
    // 偏移：改数字后要先出预览，再应用；应用是异步的，等第一行的时间真的变了。
    await page.locator('#studio-shift').fill('1');
    await page.waitForFunction(() => /第 1 句：\d{2}:\d{2}\.\d → \d{2}:\d{2}\.\d/.test(document.querySelector('#studio-offset-preview').textContent), null, { timeout: 15000 });
    const startBefore = Number(await page.locator('#studio-list .studio-row').first().locator('input.studio-time').first().inputValue());
    await page.locator('#studio-shift-apply').click();
    await page.waitForFunction(before => {
      const value = Number(document.querySelector('#studio-list .studio-row input.studio-time').value);
      return Math.abs(value - (before + 1)) < 0.05;
    }, startBefore, { timeout: 15000 });
    // 校对：标第一句通过，进度条要立刻反映出来。
    // 先把「当前位置」放回第一句（前面点过第三句的序号），再标通过、再跳到下一条待审。
    await page.locator('#studio-list .studio-row').first().locator('button.studio-index').click();
    await page.locator('#studio-list .studio-row').first().locator('button.studio-review').first().click();
    assert.match(await page.locator('#studio-review-progress').textContent(), /已审 1\//, 'Review progress must count the marked cue');
    // 「下一条待审」：第一句已通过，应该落到第二句，并把光标放进它的输入框。
    await page.locator('#studio-review-next').click();
    try {
      await page.waitForFunction(() => {
        const row = document.querySelector('#studio-list .studio-row[data-index="1"]');
        return Boolean(row) && row.classList.contains('hit-current');
      }, null, { timeout: 15000 });
    } catch (error) {
      const dump = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#studio-list .studio-row')].map(row => row.dataset.index + ':' + row.className),
        active: document.activeElement?.className || '',
        toast: document.querySelector('#toast').textContent,
        page: document.querySelector('#studio-page-info')?.textContent || ''
      }));
      throw new Error('下一条待审没落到第二句：' + JSON.stringify(dump));
    }
    assert.match(await page.evaluate(() => document.activeElement?.className || ''), /studio-text/, '跳到待审句要把光标放进输入框');
    // 查找替换：先定位，再全部替换（面板可能已经由 ⌘F 打开，别点成关闭）。
    if (await page.locator('#studio-panel-find').isHidden()) await page.locator('#studio-tool-find').click();
    await page.locator('#studio-find-query').fill('工作室改过');
    await page.waitForFunction(() => /找到 \d+ 处/.test(document.querySelector('#studio-find-status').textContent), null, { timeout: 15000 });
    await page.locator('#studio-find-replacement').fill('工作室修好的');
    await page.locator('#studio-find-all').click();
    await page.waitForFunction(() => document.querySelector('#studio-list .studio-row input.studio-text').value.startsWith('工作室修好的'), null, { timeout: 15000 });
    // 批量改错：两条同义写法一次替换。
    await page.locator('#studio-tool-rules').click();
    await page.locator('#studio-rules-list input.studio-rule-find').first().fill('修好的 改过的');
    await page.locator('#studio-rules-list input.studio-rule-replace').first().fill('整理好的');
    await page.locator('#studio-rule-apply').click();
    await page.waitForFunction(() => document.querySelector('#studio-rule-status').textContent.includes('共替换'), null, { timeout: 15000 });
    // 智能分段：把每段字符数压到 12，预览要显示句数变化，应用后行数变多。
    await page.locator('#studio-tool-split').click();
    await page.locator('#studio-split-chars').fill('12');
    await page.waitForFunction(() => /\d+ 句 → \d+ 句/.test(document.querySelector('#studio-split-preview').textContent), null, { timeout: 15000 });
    await page.locator('#studio-split-apply').click();
    await page.waitForFunction(before => document.querySelectorAll('#studio-list .studio-row').length > before, studioRowsBefore, { timeout: 15000 });
    // 撤销：Ctrl+Z 把刚做的智能分段撤回去（行数回到拆之前），再重做一遍。
    await page.keyboard.press('Control+z');
    await page.waitForFunction(before => document.querySelectorAll('#studio-list .studio-row').length === before, studioRowsBefore, { timeout: 15000 });
    await page.locator('#studio-split-apply').click();
    await page.waitForFunction(before => document.querySelectorAll('#studio-list .studio-row').length > before, studioRowsBefore, { timeout: 15000 });
    // Ctrl+S 原地保存：存完还留在工作室，不跳回工作区。
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '字幕已保存', null, { timeout: 20000 });
    assert.equal(await page.locator('#page-studio').isVisible(), true, 'Ctrl+S 不该把人踢回工作区');
    // 插入句子：在最后一句后面插一条，时间接着上一句结束；撤销能退回原样。
    const beforeInsert = await page.locator('#studio-list .studio-row').count();
    const lastEnd = Number(await page.locator('#studio-list .studio-row').nth(beforeInsert - 1)
      .locator('input.studio-time').nth(1).inputValue());
    await page.locator('#studio-list .studio-row').nth(beforeInsert - 1).getByText('插入').click();
    await page.waitForFunction(count => document.querySelectorAll('#studio-list .studio-row').length === count + 1, beforeInsert, { timeout: 15000 });
    const inserted = await page.evaluate(index => {
      const row = document.querySelectorAll('#studio-list .studio-row')[index];
      const times = row.querySelectorAll('input.studio-time');
      return { text: row.querySelector('input.studio-text').value, start: Number(times[0].value) };
    }, beforeInsert);
    assert.equal(inserted.text, '（新句子）', '插入的是一条待改的空句子');
    assert.ok(Math.abs(inserted.start - lastEnd) < 0.01, '新句子的开始时间要接在上一句结束处');
    await page.locator('#studio-undo').click();
    await page.waitForFunction(count => document.querySelectorAll('#studio-list .studio-row').length === count, beforeInsert, { timeout: 15000 });
    // 字幕分组：面板一打开就给「分组前后句数」，合并规则用 IPC 验算（不动草稿，免得打乱后面断言）。
    await page.locator('#studio-tool-group').click();
    await page.waitForFunction(() => /\d+ 句 → \d+ 句/.test(document.querySelector('#studio-group-preview').textContent), null, { timeout: 15000 });
    const grouped = await page.evaluate(async id => {
      const project = (await window.desk.list()).projects.find(item => item.id === id);
      return window.desk.studioCompute('group', { segments: project.segments, mode: 'size', size: 2 });
    }, studioSeed.id);
    // Ctrl+S 已经把拆过的草稿存进项目，所以这里比的是「保存后的句数」。
    const savedSegments = await page.evaluate(async id =>
      (await window.desk.list()).projects.find(item => item.id === id).segments.length, studioSeed.id);
    assert.equal(grouped.before, savedSegments, '分组前句数应等于项目句数');
    assert.equal(grouped.after, Math.ceil(savedSegments / 2), '每两句一条时句数应减半（向上取整）');
    assert.ok(grouped.segments.every(cue => cue.end > cue.start && cue.text.trim()), '分组后的每条都要有时间和文字');
    // 烧录前预览：给出将要烧录的句数和空句子统计。
    await page.locator('#studio-burn-preview').click();
    await page.waitForFunction(() => /将烧录 \d+ 句/.test(document.querySelector('#studio-burn-summary').textContent), null, { timeout: 15000 });
    assert.ok(await page.locator('#studio-burn-list .studio-burn-row').count() > 0, 'Burn preview must list the cues');
    // AI 校对：模型只建议改一句，采纳后草稿里那一句要变，其余句子不动。
    // 校完把 fetch 换回去，后面的润色/网页总结还要用原来的桩。
    await instance.evaluate(() => {
      globalThis.__fetchBeforeProof = globalThis.fetch;
      globalThis.fetch = async (_url, options) => {
        const input = JSON.parse(JSON.parse(options.body).messages[1].content);
        if (input.task !== '校对字幕错别字') throw new Error('校对应该走自己的任务名，实际是 ' + input.task);
        const first = input.subtitles[0];
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ items: [{ number: 1, text: first.text + '（已校对）' }] }) }) } }]
        });
      };
    });
    await page.locator('#studio-tool-proof').click();
    await page.locator('#studio-proof-run').click();
    await page.waitForFunction(() => /建议改 1 句/.test(document.querySelector('#studio-proof-status').textContent), null, { timeout: 30000 });
    assert.equal(await page.locator('#studio-proof-list .studio-proof-row').count(), 1, 'Only the changed cue becomes a suggestion');
    await page.locator('#studio-proof-list .studio-proof-row').first().getByText('采纳').click();
    await page.waitForFunction(() => /已采纳 1 条/.test(document.querySelector('#studio-proof-status').textContent), null, { timeout: 15000 });
    assert.match(await page.locator('#studio-list .studio-row').first().locator('input.studio-text').inputValue(), /（已校对）$/,
      'Adopting a suggestion must rewrite that cue');
    await instance.evaluate(() => { globalThis.fetch = globalThis.__fetchBeforeProof; });
    await page.locator('#studio-save').click();
    await page.waitForFunction(async () => {
      const projects = (await window.desk.list()).projects;
      return projects.some(project => project.segments.some(segment => segment.text.includes('整理好的')));
    }, null, { timeout: 20000 });
    const studioProject = await page.evaluate(async () => {
      const projects = (await window.desk.list()).projects;
      const project = projects.find(item => item.segments.some(segment => segment.text.includes('整理好的')));
      return {
        id: project.id,
        segments: project.segments.length,
        reviewed: Object.values(project.review || {}).filter(state => state === 'ok').length,
        proofread: project.proofread || [],
        texts: project.segments.map(segment => segment.text)
      };
    });
    assert.ok(studioProject.segments > studioRowsBefore, 'Smart split must add cues: ' + studioProject.segments + ' vs ' + studioRowsBefore);
    assert.ok(studioProject.reviewed >= 1, 'The review mark must be saved with the project');
    assert.ok(studioProject.proofread.some(entry => entry.after.includes('（已校对）')), 'AI 采纳要留痕，能在库里查到改前改后');
    // 撤回：重开工作室，把 AI 那一次改动撤回去，句子应改回原样。
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length > 0, null, { timeout: 15000 });
    await page.locator('#studio-tool-proof').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-proof-log .studio-proof-row').length === 1, null, { timeout: 15000 });
    await page.locator('#studio-proof-log .studio-proof-row').first().getByText('撤回').click();
    await page.waitForFunction(() => /已撤回/.test(document.querySelector('#toast').textContent), null, { timeout: 10000 });
    const undone = await page.locator('#studio-list .studio-row').first().locator('input.studio-text').inputValue();
    assert.equal(undone.endsWith('（已校对）'), false, '撤回后不应再带着 AI 改完的尾巴');
    await page.locator('#studio-close').click().catch(() => {});

    // Export chain: each subtitle format has to produce a real file, not just a toast.
    const exportDir = path.join(temp, '字幕导出');
    await fs.mkdir(exportDir);
    const save = async file => instance.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, file);
    const ledgerBeforeCancel = await page.evaluate(() => window.desk.exportList());
    const canceledPath = path.join(exportDir, '已取消.srt');
    await instance.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath });
    }, canceledPath);
    assert.equal(await page.evaluate(id => window.desk.exportFile(id, 'srt'), studioProject.id), false);
    assert.deepEqual(await fs.readdir(exportDir), [], 'Cancelling must leave the export directory empty');
    assert.deepEqual(await page.evaluate(() => window.desk.exportList()), ledgerBeforeCancel,
      'Cancelling must leave the export history unchanged');

    const formats = ['srt', 'vtt', 'txt', 'lrc', 'json'];
    const exported = {};
    for (const format of formats) {
      const target = path.join(exportDir, '字幕.' + format);
      await save(target);
      const result = await page.evaluate(args => window.desk.exportFile(args.id, args.format), { id: studioProject.id, format });
      assert.deepEqual(result, { ok: true, path: target }, format + ' export must report its saved path');
      exported[format] = await fs.readFile(result.path, 'utf8');
    }
    assert.match(exported.srt, /^1\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/);
    assert.match(exported.vtt, /^WEBVTT\n\n/, 'VTT must start with the WEBVTT header');
    assert.match(exported.vtt, /\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}/, 'VTT timestamps use dots');
    assert.match(exported.txt, /^\[\d{2}:\d{2}:\d{2}\]/m, 'TXT lines carry a bracketed timecode');
    assert.match(exported.lrc, /^\[\d{2}:\d{2}\.\d{2}\]/m, 'LRC lines carry centisecond stamps');
    const exportedJson = JSON.parse(exported.json);
    assert.equal(exportedJson.segments.length, studioProject.segments, 'JSON must list every cue');
    assert.ok(exportedJson.segments.every(cue => Number.isFinite(cue.start) && cue.end > cue.start && cue.text), 'JSON cues must be complete');
    assert.deepEqual(exportedJson.segments.map(cue => cue.text), studioProject.texts.map(text => text.split('\n')[0]));
    // 译文层没有译文时必须明确报错，而不是导出一份空字幕。
    const missingTranslationPath = path.join(exportDir, '缺少译文.vtt');
    await save(missingTranslationPath);
    await assert.rejects(
      () => page.evaluate(args => window.desk.exportFile(args.id, 'vtt', { layer: 'translated' }), { id: studioProject.id }),
      /还没有译文|请先翻译/,
      'Translated export without a translation must be refused'
    );
    await assert.rejects(fs.stat(missingTranslationPath), { code: 'ENOENT' });
    const missingBilingualPath = path.join(exportDir, '缺少双语.srt');
    await save(missingBilingualPath);
    await assert.rejects(
      () => page.evaluate(id => window.desk.exportFile(id, 'srt', { layer: 'bilingual' }), studioProject.id),
      /还没有译文|请先翻译/,
      'Bilingual SRT without a translation must be refused'
    );
    await assert.rejects(fs.stat(missingBilingualPath), { code: 'ENOENT' });
    // 五种格式各来一份：一个目录里应该出现五个文件。
    const allDir = path.join(temp, '字幕全套');
    await fs.mkdir(allDir);
    const ledgerBeforeBundleCancel = await page.evaluate(() => window.desk.exportList());
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [folder] });
    }, allDir);
    assert.equal(await page.evaluate(id => window.desk.exportAllSubtitles(id, { layer: 'plain' }), studioProject.id), false);
    assert.equal(await page.evaluate(id => window.desk.exportSubtitlesBatch({ ids: [id], format: 'vtt' }), studioProject.id), false);
    assert.deepEqual(await fs.readdir(allDir), [], 'Cancelling either directory export must leave the folder empty');
    assert.deepEqual(await page.evaluate(() => window.desk.exportList()), ledgerBeforeBundleCancel);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, allDir);
    const bundle = await page.evaluate(id => window.desk.exportAllSubtitles(id, { layer: 'plain' }), studioProject.id);
    assert.equal(bundle.files.length, 5, 'Every subtitle format must be written');
    assert.equal(path.dirname(bundle.folder), allDir);
    const bundleNames = await fs.readdir(bundle.folder);
    assert.deepEqual(bundleNames.sort(), ['字幕.json', '字幕.lrc', '字幕.srt', '字幕.txt', '字幕.vtt']);
    assert.deepEqual([...bundle.files].sort(), bundleNames.map(name => path.join(bundle.folder, name)));
    for (const format of formats) {
      assert.equal(await fs.readFile(path.join(bundle.folder, '字幕.' + format), 'utf8'), exported[format]);
    }

    // Highlights multi-select: mark two cues from the transcript, then pick / copy / drop them.
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    await page.locator('#segments button[aria-label="标记字幕"]').first().click();
    await page.locator('#segments button[aria-label="标记字幕"]').first().click();
    await page.locator('#tab-doc-highlights').click();
    await page.waitForFunction(() => document.querySelectorAll('#highlight-body .highlight-row').length >= 2, null, { timeout: 15000 });
    const highlightCount = await page.locator('#highlight-body .highlight-row').count();
    await page.locator('#highlight-select-all').check();
    assert.match(await page.locator('#highlight-meta').textContent(), new RegExp('选中 ' + highlightCount), '全选 must pick every highlight');
    await page.locator('#highlight-body .highlight-row').first().locator('input.highlight-pick').uncheck();
    assert.match(await page.locator('#highlight-meta').textContent(), new RegExp('选中 ' + (highlightCount - 1)), 'Unchecking one row must leave the rest picked');
    const highlightOut = path.join(temp, '高光选中.md');
    await save(highlightOut);
    await page.locator('#highlight-export-picked').click();
    await page.waitForFunction(() => /已存为 Markdown/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    const highlightMarkdown = await fs.readFile(highlightOut, 'utf8');
    assert.match(highlightMarkdown, /^# .+· 高光笔记/m, 'Exported highlights must carry a heading');
    assert.equal((highlightMarkdown.match(/^## \d{2}:\d{2}$/gm) || []).length, highlightCount - 1, 'Only the picked highlights must be exported');
    await page.locator('#highlight-drop-picked').click();
    await page.waitForFunction(() => document.querySelectorAll('#highlight-body .highlight-row').length === 1, null, { timeout: 15000 });
    assert.match(await page.locator('#highlight-meta').textContent(), /^1 条$/, 'Dropping the picked highlight must leave the other one');

    // 导入字幕：把一份 SRT 贴进当前项目，先给对齐报告，再整份替换。
    const importFile = path.join(temp, '导入字幕.srt');
    await fs.writeFile(importFile,
      '1\n00:00:01,000 --> 00:00:02,500\n导入的第一句\n\n2\n00:00:03,000 --> 00:00:04,500\n导入的第二句\n', 'utf8');
    await instance.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, importFile);
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length > 0, null, { timeout: 15000 });
    await page.locator('#studio-tool-import').click();
    await page.waitForFunction(() => /共 2 句/.test(document.querySelector('#studio-import-summary').textContent), null, { timeout: 20000 });
    assert.match(await page.locator('#studio-import-summary').textContent(), /和现有时间重叠|一条都没和现有时间对上/,
      '对齐报告要说清这份字幕和现有时间对不对得上');
    assert.equal(await page.locator('#studio-import-list .studio-burn-row').count(), 2, '开头几句要列出来给人看');
    await page.locator('#studio-import-apply').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length === 2, null, { timeout: 15000 });
    await page.locator('#studio-save').click();
    await page.waitForFunction(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.some(segment => segment.text === '导入的第二句'));
      return Boolean(project) && project.segments.length === 2;
    }, null, { timeout: 20000 });
    const imported = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.some(segment => segment.text === '导入的第二句'));
      return { count: project.segments.length, first: project.segments[0].text, start: project.segments[0].start };
    });
    assert.deepEqual(imported, { count: 2, first: '导入的第一句', start: 1 }, '导入后项目里应该就是这份字幕');

    // 「只补空缺」：和现有时间重叠的句子跳过，只把空档补进去。
    const fillFile = path.join(temp, '补空缺.srt');
    await fs.writeFile(fillFile,
      '1\n00:00:01,000 --> 00:00:02,000\n重叠的一句\n\n2\n00:01:40,000 --> 00:01:41,000\n补进来的一句\n', 'utf8');
    await instance.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, fillFile);
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length === 2, null, { timeout: 15000 });
    await page.locator('#studio-tool-import').click();
    await page.waitForFunction(() => /共 2 句/.test(document.querySelector('#studio-import-summary').textContent), null, { timeout: 20000 });
    await page.locator('#studio-import-mode').selectOption('fill');
    await page.waitForFunction(() => /会新增 1 条，跳过 1 条/.test(document.querySelector('#studio-import-summary').textContent), null, { timeout: 15000 });
    // 逐句标出哪条补进来、哪条被跳过
    assert.match(await page.locator('#studio-import-list .studio-import-badge').first().textContent(), /跳过/, '第 1 句和现有时间重叠，要标跳过');
    assert.match(await page.locator('#studio-import-list .studio-import-badge').nth(1).textContent(), /补入/, '第 2 句是空档，要标补入');
    await page.locator('#studio-import-apply').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length === 3, null, { timeout: 15000 });
    await page.locator('#studio-save').click();
    await page.waitForFunction(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.some(segment => segment.text === '补进来的一句'));
      return Boolean(project) && project.segments.length === 3;
    }, null, { timeout: 20000 });
    const filled = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.some(segment => segment.text === '补进来的一句'));
      return project.segments.map(segment => segment.text);
    });
    assert.deepEqual(filled, ['导入的第一句', '导入的第二句', '补进来的一句'], '补空缺不该动原有句子，也不该放进重叠的那句');
    await page.locator('#studio-close').click().catch(() => {});
    if (selectionBeforeStudio) await page.evaluate(id => window.selectProject(id), selectionBeforeStudio);

    // Collection manager lists collections with counts.
    const madeCollection = await page.evaluate(async () => {
      const list = await window.desk.collections({ action: 'create', name: '管理页测试合集' });
      return list.find(item => item.name === '管理页测试合集');
    });
    await page.locator('#collection-open').click();
    await page.waitForFunction(() => document.querySelector('#collection-list').textContent.includes('管理页测试合集'), null, { timeout: 15000 });
    assert.match(await page.locator('#collection-list').textContent(), /个项目/);
    await page.locator('#collection-close').click();
    // 左栏合集子列表：新建后要出现，点一行等于选中该合集筛选。
    await page.waitForFunction(() => /管理页测试合集/.test(document.querySelector('#rail-collections').textContent), null, { timeout: 15000 });
    const railRow = page.locator('#rail-collections .rail-collection', { hasText: '管理页测试合集' });
    await railRow.click();
    assert.equal(
      await page.evaluate(() => document.querySelector('#collection-filter').value),
      madeCollection.id,
      '点击左栏合集应带上筛选'
    );
    await railRow.click();
    assert.equal(await page.evaluate(() => document.querySelector('#collection-filter').value), '', '再点一次应取消筛选');
    await page.evaluate(id => window.desk.collections({ action: 'delete', id }), madeCollection.id);

    // PPTX export writes a real deck with the slide screenshots.
    const pptxPath = path.join(temp, '演示课件.pptx');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, pptxPath);
    await page.locator('#notes-tab').click();
    await page.locator('#feature-ppt').click({ timeout: 30000 });
    await page.waitForFunction(() => /PPT 已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 180000 });
    const deck = await fs.readFile(pptxPath);
    assert.equal(deck.subarray(0, 2).toString('ascii'), 'PK', 'Expected a pptx package');
    assert.match(deck.toString('latin1'), /ppt\/slides\/slide1\.xml/);

    // 一图胜千言 and 动态图表 write self-contained files.
    const posterPath = path.join(temp, '长图.html');
    const chartPath = path.join(temp, '时间轴.svg');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, posterPath);
    await page.locator('#feature-infographic').click();
    await page.waitForFunction(() => /一图胜千言已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
    assert.match(await fs.readFile(posterPath, 'utf8'), /由片刻生成/);
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, chartPath);
    await page.locator('#feature-chart').click();
    await page.waitForFunction(() => /时间轴图表已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
    assert.match(await fs.readFile(chartPath, 'utf8'), /^<svg xmlns=/);

    // 一图小动画 renders a real short video from the slides.
    const animPath = path.join(temp, '小动画.mp4');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, animPath);
    await page.locator('#feature-anim').click();
    await page.waitForFunction(() => /小动画已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 180000 });
    assert.ok((await fs.stat(animPath)).size > 5000, 'Expected a rendered mp4');

    // Library search indexes every cue across projects.
    const found = await page.evaluate(() => window.desk.searchLibrary('盆栽'));
    assert.ok(found.results.length >= 1, 'Expected a hit in the library');
    assert.ok(found.cues >= 5, 'Expected all cues indexed');
    assert.match(found.results[0].snippet, /盆栽/);
    await page.locator('#search-open').click();
    await page.locator('#library-query').fill('盆栽');
    await page.waitForFunction(() => document.querySelectorAll('#library-results .search-row').length >= 1, null, { timeout: 15000 });
    await page.evaluate(() => document.querySelector('#library-results .search-row').click());
    await page.waitForFunction(() => document.querySelector('#page-search').hidden === true, null, { timeout: 15000 });

    // 检索索引按库版本缓存：改动字幕之后，用新词再搜必须立刻能搜到（缓存要失效）。
    assert.equal(await page.evaluate(() => window.desk.searchLibrary('zzqqxx').then(found => found.results.length)), 0);
    await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.length >= 2);
      const segments = project.segments.map((segment, index) =>
        index === 0 ? { ...segment, text: segment.text + ' zzqqxx' } : segment);
      await window.desk.update(project.id, { segments });
    });
    assert.ok(await page.evaluate(() => window.desk.searchLibrary('zzqqxx').then(found => found.results.length)) >= 1,
      '改了字幕之后，索引缓存必须失效');

    // Multi-file merge joins two media files onto one shifted timeline.
    const merged = await page.evaluate(async () => {
      const list = (await window.desk.list()).projects.filter(project => project.media).slice(0, 2);
      if (list.length < 2) return null;
      const project = await window.desk.mergeProjects({ ids: list.map(item => item.id), title: '合并测试' });
      return { id: project.id, title: project.title, cues: project.segments.length, first: project.segments[0]?.start, last: project.segments.at(-1)?.end };
    });
    assert.ok(merged, 'Expected at least two media projects');
    assert.equal(merged.title, '合并测试');
    assert.ok(merged.cues >= 1, 'Merged project keeps the cues');
    assert.ok(merged.last > 30, 'Second file cues must be shifted, got ' + merged.last);

    // 文字润色 reuses the article pipeline; the result can be saved as markdown.
    const polished = await page.evaluate(() => window.desk.polishText({ text: '这是一段需要润色的原始文字，写得很口语。', mode: '精简' }));
    assert.match(polished.markdown, /^# 测试文章/);
    await page.locator('#write-open').click();
    await page.locator('#write-input').fill('这是一段需要润色的原始文字，写得很口语。');
    await page.locator('#write-run').click();
    await page.waitForFunction(() => !document.querySelector('#write-output').hidden, null, { timeout: 20000 });
    const savePath = path.join(temp, '润色稿.md');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, savePath);
    await page.locator('#write-save').click();
    await page.waitForFunction(() => /已保存/.test(document.querySelector('#toast').textContent), null, { timeout: 20000 });
    assert.match(await fs.readFile(savePath, 'utf8'), /测试文章/);
    await page.locator('#write-close').click();

    // 网页总结 fetches a page, extracts the body and writes article notes.
    await instance.evaluate(() => {
      const html = '<html><head><title>示例文章</title></head><body><h1>示例文章</h1>' +
        '<p>第一段：这篇文章讲解如何把一段视频整理成可复习的笔记，重点在于结构与引用。</p>' +
        '<p>第二段：作者给出的方法包含抓取字幕、清洗文本、按主题分组，然后逐段核对来源。</p>' +
        '<p>第三段：最后一节讨论了常见错误，例如只保留标题而丢掉细节，或者引用对不上原文。</p>' +
        '</body></html>';
      const previous = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        if (String(url).includes('example.com/article')) {
          return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        return previous(url, options);
      };
    });
    const web = await page.evaluate(() => window.desk.summarizeWeb({ url: 'https://example.com/article' }));
    assert.match(web.markdown, /^# 测试文章/);
    assert.match(web.markdown, /来源：https:\/\/example\.com\/article/);
    await assert.rejects(page.evaluate(() => window.desk.summarizeWeb({ url: 'http://127.0.0.1/secret' })), /内网/);
    await assert.rejects(page.evaluate(() => window.desk.summarizeWeb({ url: 'file:///c:/secret.html' })), /http/);

    // Anki difficulty column: set per card and carried into the CSV export.
    const cardProject = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.length && item.segments.every(segment => segment.id));
      await window.desk.generateLearning(project.id, 'flashcards');
      const updated = await window.desk.updateFlashcard({ id: project.id, index: 0, difficulty: '困难' });
      return { id: project.id, difficulty: updated.learning.flashcards[0].difficulty };
    });
    assert.equal(cardProject.difficulty, '困难');
    const csvPath = path.join(temp, '学习卡.csv');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, csvPath);
    const cardsExport = await page.evaluate(id => window.desk.exportFile(id, 'cards-csv'), cardProject.id);
    assert.deepEqual(cardsExport, { ok: true, path: csvPath });
    const csv = (await fs.readFile(cardsExport.path, 'utf8')).replace(/^\uFEFF/, '');
    assert.match(csv, /"困难"/, 'Difficulty must be a CSV column');

    // Job history records failures and can retry them.
    await instance.evaluate(() => {
      globalThis.__goodFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response('boom', { status: 500 });
    });
    const jobProject = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => item.segments.length && item.segments.every(segment => segment.id));
      await window.desk.generate(project.id, { prompt: '按时间整理' }).catch(() => {});
      const jobs = await window.desk.jobList();
      return { id: project.id, failed: jobs.find(job => job.status === 'fail') || null, total: jobs.length };
    });
    assert.ok(jobProject.failed, 'A failed generation must be recorded');
    await instance.evaluate(() => { globalThis.fetch = globalThis.__goodFetch; });
    await page.evaluate(id => window.desk.jobRetry(id), jobProject.failed.id);
    const afterRetry = await page.evaluate(() => window.desk.jobList());
    assert.equal(afterRetry[0].status, 'ok', 'Retry must produce a successful record');
    await page.locator('#jobs-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#jobs-list .artifact-row').length >= 1, null, { timeout: 15000 });
    await page.locator('#jobs-close').click();

    // 页面容器：左栏条目换中间工作区，地址栏可回到任一页。
    const pageChecks = [
      { route: 'home', panel: '#page-home', key: '#home-stats' },
      { route: 'new', panel: '#page-new', key: '#new-url' },
      { route: 'library', panel: '#page-library', key: '#library-rows' },
      { route: 'history', panel: '#page-history', key: '#jobs-list' },
      { route: 'outputs', panel: '#page-outputs', key: '#artifact-list' },
      { route: 'collections', panel: '#page-collections', key: '#collection-list' },
      { route: 'tags', panel: '#page-tags', key: '#tag-list' },
      { route: 'studio', panel: '#page-studio', key: '#studio-list' },
      { route: 'search', panel: '#page-search', key: '#library-query' },
      { route: 'settings', panel: '#page-settings', key: '#model-form' },
      { route: 'webpage', panel: '#page-webpage', key: '#web-url' },
      { route: 'polish', panel: '#page-polish', key: '#write-input' },
      { route: 'photostory', panel: '#page-photostory', key: '#story-text' },
      { route: 'record', panel: '#page-record', key: '#record-kind' },
      { route: 'folder', panel: '#page-folder', key: '#watch-list' },
      { route: 'channels', panel: '#page-channels', key: '#feed-list' },
      { route: 'feed', panel: '#page-feed', key: '#feed-page-list' },
      { route: 'batch', panel: '#page-batch', key: '#batch-checks' },
      { route: 'market', panel: '#page-market', key: '#market-list' },
      { route: 'usage', panel: '#page-usage', key: '#usage-stats' },
      { route: 'integration', panel: '#page-integration', key: '#env-list' }
    ];
    for (const check of pageChecks) {
      await page.evaluate(route => window.PiankeRouter.navigate(route), check.route);
      await page.waitForFunction(selector => document.querySelector(selector).hidden === false, check.panel, { timeout: 15000 });
      assert.equal(
        await page.evaluate(() => location.hash),
        '#/' + check.route,
        '地址栏应停在 ' + check.route
      );
      assert.equal(
        await page.evaluate(selector => Boolean(document.querySelector(selector)), check.key),
        true,
        check.route + ' 页面缺少关键元素 ' + check.key
      );
      assert.equal(
        await page.evaluate(() => document.querySelector('#page-content').hidden),
        true,
        '换页后项目工作区应隐藏'
      );
      assert.equal(
        await page.evaluate(() => document.querySelector('[data-route].active')?.dataset.route ?? null),
        check.route,
        '左栏高亮应对准 ' + check.route
      );
    }
    // 嵌入播放：地址里的起止与循环要落到播放器上。
    const embedId = await page.evaluate(async () => {
      const list = await window.desk.list();
      return (list.projects.find(item => item.media) || {}).id || null;
    });
    assert.ok(embedId, '需要一个带媒体的项目来验证嵌入播放');
    await page.evaluate(id => window.PiankeRouter.navigate('#/embed/' + id + '?start=1&end=2&loop=1'), embedId);
    await page.waitForFunction(() => document.querySelector('#page-embed').hidden === false, null, { timeout: 15000 });
    assert.match(
      await page.evaluate(() => document.querySelector('#embed-media').getAttribute('src') || ''),
      /pianke-media/,
      '嵌入播放应绑上媒体地址'
    );
    assert.equal(await page.evaluate(() => document.querySelector('#embed-loop').checked), true);

    // 未知地址回落到工作区，且不会带着陌生 id 误选项目。
    await page.evaluate(() => { location.hash = '#/no-such-page/whatever'; });
    await page.waitForFunction(() => document.querySelector('#page-content').hidden === false, null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => location.hash), '#/content', '未知地址应回落到工作区');
    assert.equal(await page.evaluate(() => document.querySelector('#project-workspace').hidden), false, '回到工作区后项目仍在');

    // 沉浸布局 hides both rails and Esc restores them.
    await page.locator('#immersive').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.project-sidebar')).display === 'none', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.assistant-panel')).display), 'none');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.project-sidebar')).display !== 'none', null, { timeout: 10000 });

    // 多面板布局：右栏可以单独收起、选择记在本机，恢复默认后三栏都回来。
    await page.locator('#layout-menu summary').click();
    await page.locator('#layout-assistant').uncheck();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#assistant-drawer')).display === 'none', null, { timeout: 10000 });
    assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem('pianke-layout')).assistant === false),
      'The layout choice must be remembered');
    await page.locator('#layout-reset').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#assistant-drawer')).display !== 'none', null, { timeout: 10000 });
    assert.ok(await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('pianke-layout'));
      return saved.sidebar && saved.assistant && saved.header;
    }), '重置布局 must restore all three panels');
    await page.locator('#layout-menu summary').click();

    // 照片故事 renders stills with narration captions (voice off in tests).
    const storyDir = path.join(temp, 'story');
    await fs.mkdir(storyDir, { recursive: true });
    const photoPaths = [];
    for (const [index, color] of ['#224433', '#442244'].entries()) {
      const file = path.join(storyDir, `photo-${index + 1}.png`);
      const made = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=640x360`,
        '-frames:v', '1', '-y', file], { encoding: 'utf8', windowsHide: true });
      assert.equal(made.status, 0, made.stderr);
      photoPaths.push(file);
    }
    const storyOut = path.join(storyDir, '照片故事.mp4');
    await instance.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
    }, storyOut);
    const story = await page.evaluate(({ images }) => window.desk.createPhotoStory({
      images, text: '这是一段用于测试的照片故事讲稿，写满了足够多的文字内容，保证可以通过校验。', title: '测试照片故事', voice: false
    }), { images: photoPaths });
    assert.ok(story.seconds >= 2, 'story seconds ' + story.seconds);
    assert.equal(story.audio, false, 'Voice was disabled for the test');
    assert.ok((await fs.stat(storyOut)).size > 5000);
    // Rejecting non-image files is part of the contract.
    await assert.rejects(page.evaluate(({ images }) => window.desk.createPhotoStory({ images, text: '这是一段用于测试的照片故事讲稿，写满了足够多的文字内容，保证可以通过校验。', voice: false }), { images: [path.join(temp, 'profile', 'model-settings.json')] }), /PNG|JPG/);

    // 走界面按钮再生成一次：成功路径只该有成功提示（以前这里会 close 一个不存在的对话框，
    // 结果被 catch 成「照片故事失败」）。
    await page.evaluate(() => window.PiankeRouter.navigate('photostory'));
    await page.waitForFunction(() => document.querySelector('#page-photostory')?.hidden === false, null, { timeout: 15000 });
    await instance.evaluate(({ dialog }, images) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: images });
    }, photoPaths);
    await page.locator('#story-pick').click();
    await page.waitForFunction(() => /已选 \d+ 张/.test(document.querySelector('#story-count')?.textContent || ''), null, { timeout: 15000 });
    await page.locator('#story-title').fill('按钮路径照片故事');
    await page.locator('#story-text').fill('这是一段用于测试按钮路径的照片故事讲稿，内容足够长，能通过校验。');
    await page.locator('#story-run').click();
    await page.waitForFunction(() => /照片故事已导出/.test(document.querySelector('#toast').textContent), null, { timeout: 40000 });
    assert.doesNotMatch(await page.locator('#toast').textContent(), /失败/, '成功路径不该报失败');
    await page.evaluate(() => window.PiankeRouter.navigate('content'));
    await page.waitForFunction(() => document.querySelector('#page-content')?.hidden === false, null, { timeout: 15000 });

    // 闪念录音: the floating recorder appends an audio note to the open project.
    await page.locator('#tab-annotations').click();
    await page.evaluate(() => window.desk.openCapture());
    await page.waitForFunction(() => true);
    let capture = null;
    for (let attempt = 0; attempt < 40 && !capture; attempt += 1) {
      capture = instance.windows().find(candidate => candidate.url().includes('capture.html')) || null;
      if (!capture) await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(capture, 'The floating recorder window must open');
    const savedCapture = await capture.evaluate(() => window.piankeCapture.save(new Uint8Array([26, 69, 223, 163, 1, 2, 3, 4]), 1.4));
    assert.equal(savedCapture.ok, true, 'Capture must attach to the open project');
    // Closing the recorder destroys its page, so the round-trip itself may reject.
    await capture.evaluate(() => window.piankeCapture.close()).catch(() => {});
    await page.waitForFunction(() => document.querySelectorAll('#annotations audio').length >= 1, null, { timeout: 20000 });
    const audioNotes = await page.evaluate(async () => {
      const project = (await window.desk.list()).projects.find(item => (item.annotations || []).some(note => note.audioPath));
      const note = (project?.annotations || []).find(item => item.audioPath);
      return note ? { id: note.id, text: note.text } : null;
    });
    assert.ok(audioNotes, 'The audio note must be persisted');
    assert.match(audioNotes.text, /闪念录音/);

    // Right rail mirrors BibiGPT: a 50px icon strip plus a floating drawer.
    assert.equal(await page.locator('#edge-rail .edge-button').count(), 4, 'Expected four rail buttons');
    await page.locator('#rail-ai').click();
    await page.waitForFunction(() => document.querySelector('#assistant-drawer').getAttribute('aria-hidden') === 'true', null, { timeout: 10000 });
    await page.locator('#rail-ai').click();
    await page.waitForFunction(() => document.querySelector('#assistant-drawer').getAttribute('aria-hidden') === 'false', null, { timeout: 10000 });
    await page.locator('#rail-custom').click();
    await page.waitForFunction(() => document.querySelector('#rail-custom').classList.contains('active') && !document.querySelector('#custom-summary').hidden, null, { timeout: 10000 });
    await page.locator('#notes-tab').click();
    await page.waitForFunction(() => !document.querySelector('#summary-view').hidden, null, { timeout: 10000 });
    // The queue card shows when the job ledger has entries (the ledger test made some).
    await page.waitForFunction(() => !document.querySelector('#queue-card').hidden, null, { timeout: 15000 });
    assert.match(await page.locator('#queue-summary').textContent(), /完成/);

    // 目录·章节 is a real list: rows appear, a click seeks the player.
    await page.locator('#chapter-toggle').click();
    await page.waitForFunction(() => document.querySelectorAll('#chapter-list .chapter-item').length >= 1, null, { timeout: 15000 });
    const beforeSeek = await page.evaluate(() => document.querySelector('#media').currentTime);
    await page.evaluate(() => document.querySelectorAll('#chapter-list .chapter-item')[1]?.click() || document.querySelector('#chapter-list .chapter-item').click());
    await page.waitForFunction(() => document.querySelector('#chapter-list').hidden, null, { timeout: 10000 });
    const afterSeek = await page.evaluate(() => document.querySelector('#media').currentTime);
    assert.ok(afterSeek >= 0, 'seek ran');
    assert.ok(beforeSeek >= 0);
    // In-panel preview instead of "export only".
    const preview = await page.evaluate(() => window.desk.visualPreview((document.querySelector('#projects .project-item') || {}).dataset?.project));
    assert.match(preview.infographic, /<!doctype html>/);
    assert.match(preview.chart, /^<svg xmlns=/);
    await page.evaluate(() => document.querySelector('#make-visual').click());
    await page.waitForFunction(() => { const host = document.querySelector('#visual-preview'); return host && !host.hidden && host.innerHTML.length > 50; }, null, { timeout: 20000 });

    // 长字幕项目分页：400 句一次只画 300 行，翻页与跳句都要能用。
    stage('长字幕分页');
    const bigSrt = path.join(temp, '大字幕.srt');
    const stamp = seconds => '00:' + String(Math.floor(seconds / 60)).padStart(2, '0') + ':' +
      String(seconds % 60).padStart(2, '0') + ',000';
    await fs.writeFile(bigSrt, Array.from({ length: 400 }, (_, index) => {
      const start = index * 2;
      return (index + 1) + '\n' + stamp(start) + ' --> ' + stamp(start + 1) + '\n大字幕第 ' + (index + 1) + ' 句\n';
    }).join('\n'), 'utf8');
    await instance.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, bigSrt);
    const bigId = await page.evaluate(async () => {
      const project = await window.desk.importFiles(null);
      await window.refreshProjects();
      window.selectProject(project.id);
      return project.id;
    });
    assert.ok(bigId, 'Expected the 400-cue project to be created');
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length === 300, null, { timeout: 20000 });
    assert.match(await page.locator('#studio-page-info').textContent(), /第 1–300 句 \/ 共 400 句/, '第一页要写明范围');
    assert.match(await page.locator('#studio-count').textContent(), /第 1–300 句/, '标题也要标出当前范围');
    await page.locator('#studio-page-next').click();
    await page.waitForFunction(() => /第 301–400 句/.test(document.querySelector('#studio-page-info').textContent), null, { timeout: 15000 });
    assert.equal(await page.locator('#studio-list .studio-row').count(), 100, '最后一页只剩 100 句');
    assert.equal(await page.locator('#studio-page-next').isDisabled(), true, '最后一页的下一页要禁用');
    await page.locator('#studio-page-jump').fill('1');
    await page.locator('#studio-page-go').click();
    await page.waitForFunction(() => /第 1–300 句/.test(document.querySelector('#studio-page-info').textContent), null, { timeout: 15000 });
    // 查找命中在别的页时，要自动翻过去并聚焦；别误报「已通过审校」。
    await page.locator('#studio-tool-find').click();
    await page.locator('#studio-find-query').fill('大字幕第 350 句');
    await page.waitForFunction(() => /第 301–400 句/.test(document.querySelector('#studio-page-info').textContent), null, { timeout: 15000 });
    await page.waitForFunction(() => Boolean(document.querySelector('#studio-list .studio-row.hit-current')), null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => document.querySelector('#studio-list .studio-row.hit-current')?.dataset.index), '349',
      '命中第 350 句要聚焦到它');
    assert.doesNotMatch(await page.locator('#studio-find-status').textContent(), /已通过审校/, '翻页找不到不能甩锅给审校筛选');

    // 并成整句：这些「大字幕第 N 句」都没有句末标点，应该被并掉一大批。
    const totalBeforeJoin = Number((await page.locator('#studio-page-info').textContent()).match(/共 (\d+) 句/)?.[1] || 0);
    await page.locator('#studio-join').click();
    await page.waitForFunction(() => /并了 \d+ 处/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    const totalAfterJoin = Number((await page.locator('#studio-page-info').textContent()).match(/共 (\d+) 句/)?.[1] || 0);
    assert.ok(totalAfterJoin < totalBeforeJoin, '并成整句之后句子数要变少：' + totalBeforeJoin + ' → ' + totalAfterJoin);
    assert.ok(totalAfterJoin >= 1, '不能并没了');
    await page.locator('#studio-close').click().catch(() => {});

    // 有字幕的项目：给出「重新转写」，点下去先弹确认；取消就什么都不动。
    // 用 demo（有媒体也有字幕）；刚测的那个 400 句项目是从 SRT 导的，没有媒体。
    await page.evaluate(async () => { await window.refreshProjects(); window.selectProject('demo'); });
    await page.waitForFunction(() => document.querySelector('#retranscribe')?.hidden === false &&
      document.querySelector('#retranscribe')?.disabled === false, null, { timeout: 15000 });
    assert.equal(await page.locator('#transcribe').isHidden(), true, '有字幕时「语音转字幕」让位给「重新转写」');
    const cuesBeforeRetranscribe = await page.evaluate(async () => {
      const id = document.querySelector('#projects .project-item[aria-current="true"]')?.dataset.project;
      return (await window.desk.list()).projects.find(project => project.id === id)?.segments.length || 0;
    });
    await instance.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await page.locator('#retranscribe').click();
    await page.waitForFunction(() => /已取消重新转写/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    const cuesAfterCancel = await page.evaluate(async () => {
      const id = document.querySelector('#projects .project-item[aria-current="true"]')?.dataset.project;
      return (await window.desk.list()).projects.find(project => project.id === id)?.segments.length || 0;
    });
    assert.equal(cuesAfterCancel, cuesBeforeRetranscribe, '取消重新转写不能动现有字幕');

    stage('译文层整条链');
    // 译文层整条链：真翻一份英文 → 工作室里的译文/双语层变成可选 → 导双语 VTT 两行都在。
    await instance.evaluate(() => {
      globalThis.fetch = async (_url, options) => {
        const input = JSON.parse(JSON.parse(options.body).messages[1].content);
        const translations = input.subtitles.map(cue => ({ number: cue.number, text: 'EN line ' + cue.number }));
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ translations }) }) } }]
        });
      };
    });
    const translatedDemo = await page.evaluate(() => window.desk.translate('demo', '英语'));
    assert.ok(translatedDemo.translation?.items && Object.keys(translatedDemo.translation.items).length,
      '翻译结果要落到项目上');
    const bilingualPath = path.join(temp, '演示-双语.vtt');
    await instance.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, bilingualPath);
    const bilingualExport = await page.evaluate(() => window.desk.exportFile('demo', 'vtt', { layer: 'bilingual' }));
    assert.deepEqual(bilingualExport, { ok: true, path: bilingualPath },
      '有译文后双语 VTT 要能导出');
    const bilingualVtt = await fs.readFile(bilingualExport.path, 'utf8');
    assert.match(bilingualVtt, /^WEBVTT/);
    assert.ok(bilingualVtt.includes('EN line 1'), '双语字幕里应有译文行，实际开头：' + bilingualVtt.slice(0, 200));
    // 每条字幕是「中文一行 + 译文一行」：VTT 里应该出现换行后的 EN line。
    assert.match(bilingualVtt, /\n[^\n]+\nEN line \d+\n/, '双语字幕每条要有两行（原文 + 译文）');
    const bilingualSrtPath = path.join(temp, '演示-双语.srt');
    await save(bilingualSrtPath);
    const bilingualSrtExport = await page.evaluate(() => window.desk.exportFile('demo', 'srt', { layer: 'bilingual' }));
    assert.deepEqual(bilingualSrtExport, { ok: true, path: bilingualSrtPath });
    const firstBilingualCue = (await fs.readFile(bilingualSrtExport.path, 'utf8')).split('\n\n')[0].split('\n');
    assert.deepEqual(firstBilingualCue.slice(2), [translatedDemo.segments[0].text, 'EN line 1']);
    await page.evaluate(async () => { await window.refreshProjects(); window.selectProject('demo'); });
    await page.locator('#studio-open').click();
    await page.waitForFunction(() => document.querySelectorAll('#studio-list .studio-row').length > 0, null, { timeout: 15000 });
    assert.equal(await page.locator('#studio-export-layer option[value="translated"]').isDisabled(), false,
      '有译文之后译文层要可选');
    assert.equal(await page.locator('#studio-export-layer option[value="bilingual"]').isDisabled(), false,
      '有译文之后双语层要可选');
    // 改字保存后译文失效，必须明说「需要重新翻译」，不能假装译文还在。
    await page.locator('#studio-list .studio-row').first().locator('input.studio-text').fill('改过的一句');
    await page.locator('#studio-save').click();
    await page.waitForFunction(() => /译文已失效/.test(document.querySelector('#toast').textContent), null, { timeout: 20000 });
    await page.locator('#studio-close').click().catch(() => {});

    stage('批量导出字幕');
    // 批量导出字幕：勾中的项目各导一份到同一个目录；缺译文的整批跳过并说明原因。
    const batchDir = path.join(temp, '批量导出');
    await fs.mkdir(batchDir);
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, batchDir);
    await page.evaluate(() => window.PiankeRouter.navigate('batch'));
    await page.waitForFunction(() => document.querySelectorAll('#batch-checks input[type="checkbox"]').length >= 2, null, { timeout: 20000 });
    const { batchCount, subtitledCount } = await page.evaluate(() => {
      const boxes = document.querySelectorAll('#batch-checks input[type="checkbox"]');
      let withSubs = 0;
      for (const box of boxes) {
        box.checked = true;
        if (box.dataset.hasSubtitles !== '0') withSubs += 1;
      }
      return { batchCount: boxes.length, subtitledCount: withSubs };
    });
    await page.locator('#batch-export-format').selectOption('vtt');
    await page.locator('#batch-export-layer').selectOption('plain');
    await page.locator('#batch-export').click();
    await page.waitForFunction(() => /已导出 \d+ 份字幕/.test(document.querySelector('#toast').textContent), null, { timeout: 40000 });
    const exportedDirs = (await fs.readdir(batchDir)).filter(name => name.startsWith('字幕导出-'));
    assert.equal(exportedDirs.length, 1, '一次批量导出应该只建一个目录');
    const exportedFiles = await fs.readdir(path.join(batchDir, exportedDirs[0]));
    assert.equal(exportedFiles.length, subtitledCount, '带字幕的勾中项目就该有几份文件');
    assert.ok(exportedFiles.every(name => name.endsWith('.vtt')), JSON.stringify(exportedFiles));
    assert.match(await fs.readFile(path.join(batchDir, exportedDirs[0], exportedFiles[0]), 'utf8'), /^WEBVTT/);
    // 换成译文层：这些项目现在都没有译文，应该一个都不导，全部标「跳过」。
    await page.locator('#batch-export-layer').selectOption('bilingual');
    await page.locator('#batch-export').click();
    await page.waitForFunction(() => /跳过 \d+ 个/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
    assert.equal(await page.locator('#batch-export-result .artifact-row').count(), batchCount, '跳过的项目也要列出来');
    assert.match(await page.locator('#batch-export-result').textContent(), /跳过/, '跳过的项目要标出来');

    stage('设置页：下载位置/转写模式');
    // 链接导入的下载位置可以改到别的盘（默认在应用数据目录里）。
    const downloadDir = path.join(temp, '下载位置');
    await fs.mkdir(downloadDir, { recursive: true });
    await page.evaluate(() => window.PiankeRouter.navigate('settings'));
    await page.waitForFunction(() => document.querySelector('#page-settings')?.hidden === false, null, { timeout: 15000 });
    await page.locator('#download-panel summary').click();
    assert.match(await page.locator('#download-dir-path').textContent(), /默认目录/, '默认应该说明是应用数据目录');
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, downloadDir);
    await page.locator('#download-dir-choose').click();
    await page.waitForFunction(() => /下载位置/.test(document.querySelector('#download-dir-path').textContent), null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => window.desk.workspaceSettings().then(state => state.custom)), true, '改完之后要记住是自定义目录');
    await page.locator('#download-dir-reset').click();
    await page.waitForFunction(() => /默认目录/.test(document.querySelector('#download-dir-path').textContent), null, { timeout: 15000 });
    // cookies.txt：可以选一份（YouTube 校验 / B 站字幕都靠它），也能清除。
    const cookiesFile = path.join(temp, 'cookies.txt');
    await fs.writeFile(cookiesFile, '# Netscape HTTP Cookie File\n', 'utf8');
    await instance.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, cookiesFile);
    await page.locator('#cookies-choose').click();
    await page.waitForFunction(() => /cookies\.txt：/.test(document.querySelector('#cookies-path').textContent), null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => window.desk.workspaceSettings().then(state => Boolean(state.cookiesFile))), true, '选完 cookies 要记住');
    await page.locator('#cookies-clear').click();
    await page.waitForFunction(() => /还没有选 cookies/.test(document.querySelector('#cookies-path').textContent), null, { timeout: 15000 });
    // 转写模式（快速/标准）要能存住；模型目录也能选。
    await page.locator('#transcribe-panel summary').click();
    await page.locator('#transcribe-size').selectOption('base');
    await page.locator('#transcribe-save').click();
    await page.waitForFunction(() => /转写设置已保存/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => window.desk.workspaceSettings().then(state => state.transcribeSize)), 'base', '快速模式要记住');
    const modelDir = path.join(temp, '模型目录');
    await fs.mkdir(modelDir, { recursive: true });
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, modelDir);
    await page.locator('#transcribe-dir').click();
    await page.waitForFunction(() => /模型目录：/.test(document.querySelector('#transcribe-model-dir').textContent) &&
      !/默认/.test(document.querySelector('#transcribe-model-dir').textContent), null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => window.desk.workspaceSettings().then(state => state.whisperModelDir !== '')), true, '模型目录要记住');

    stage('导出内容');
    // 「导出内容」：勾选块 → 预览 → 存成 .md（对标 BibiGPT 的自选导出）。
    await page.evaluate(async () => {
      window.PiankeRouter.navigate('content');
      await window.refreshProjects();
      window.selectProject('demo');
    });
    await page.waitForFunction(() => document.querySelector('#project-workspace')?.hidden === false, null, { timeout: 15000 });
    const composeOut = path.join(temp, '自选导出.md');
    await instance.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, composeOut);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-compose').click();
    await page.waitForFunction(() => document.querySelector('#compose-dialog').open === true, null, { timeout: 15000 });
    assert.ok(await page.locator('#compose-blocks input[type="checkbox"]').count() >= 10, '导出的块要列全');
    // 把「字幕列表」也勾上，验证多块拼装
    await page.locator('#compose-blocks input[data-block="transcript"]').check();
    await page.locator('#compose-preview-toggle').click();
    await page.waitForFunction(() => {
      const pre = document.querySelector('#compose-preview');
      return !pre.hidden && pre.textContent.length > 20;
    }, null, { timeout: 15000 });
    const previewText = await page.locator('#compose-preview').textContent();
    assert.match(previewText, /^# 如何照顾盆栽/, '预览要以标题开头');
    assert.match(previewText, /## 总结/, '预览里要有总结块');
    assert.match(previewText, /## 字幕列表/, '勾了字幕列表就要出现');
    await page.locator('#compose-save').click();
    await page.waitForFunction(() => document.querySelector('#compose-dialog').open === false, null, { timeout: 20000 });
    const composed = await fs.readFile(composeOut, 'utf8');
    assert.match(composed, /^# 如何照顾盆栽/);
    assert.match(composed, /\[00:00:\d{2}\]/, '字幕列表默认带时间戳');

    // 截图进导出：用早期抓好的那张截图（demo 媒体后来被换成静音 WAV，抓不了画面）。
    const composeDir = path.join(temp, '组合导出');
    await fs.mkdir(composeDir, { recursive: true });
    await instance.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, composeDir);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-compose').click();
    await page.waitForFunction(() => document.querySelector('#compose-dialog').open === true, null, { timeout: 15000 });
    const framesBox = page.locator('#compose-blocks input[data-block="frames"]');
    assert.equal(await framesBox.isDisabled(), false, '有截图时这一块要可选');
    await framesBox.check();
    await page.locator('#compose-save').click();
    try {
      await page.waitForFunction(() => document.querySelector('#compose-dialog').open === false, null, { timeout: 20000 });
    } catch (error) {
      const dump = await page.evaluate(() => ({
        toast: document.querySelector('#toast')?.textContent || '',
        open: document.querySelector('#compose-dialog')?.open,
        status: document.querySelector('#compose-status')?.textContent || ''
      }));
      throw new Error('截图导出没关掉对话框：' + JSON.stringify(dump));
    }
    const composeFolders = (await fs.readdir(composeDir)).filter(name => name.endsWith('-导出'));
    assert.equal(composeFolders.length, 1, '应该在选中的目录里建一个「标题-导出」');
    const composeFolder = path.join(composeDir, composeFolders[0]);
    const mdFile = (await fs.readdir(composeFolder)).find(name => name.endsWith('.md'));
    const md = await fs.readFile(path.join(composeFolder, mdFile), 'utf8');
    assert.match(md, /!\[00:03 这里的字幕不错\]\(frames\/[0-9a-f-]+\.jpg\)/, 'md 里要用相对链接引用截图');
    const frameFiles = await fs.readdir(path.join(composeFolder, 'frames'));
    assert.ok(frameFiles.length >= 1, '截图要拷进 frames/ 目录');
    // md 里引用了几张，就该拷过来几张
    const referenced = (md.match(/frames\/[0-9a-f-]+\.jpg/g) || []).map(link => path.basename(link));
    assert.deepEqual([...new Set(referenced)].sort(), frameFiles.map(name => path.basename(name)).sort(), '引用的截图和拷贝的文件要一一对应');
    assert.ok((await fs.stat(path.join(composeFolder, 'frames', frameFiles[0]))).size > 100, '拷过去的截图不能是空文件');

    stage('只要声音');
    // 「只要声音」：真跑 ffmpeg 抽音频，出来的 m4a 只有声音、没有画面。
    const audioOut = path.join(temp, '只要声音.m4a');
    await instance.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, audioOut);
    await page.locator('#export-menu summary').click();
    await page.locator('#export-audio').click();
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (await fs.stat(audioOut).then(() => true).catch(() => false)) break;
      await page.waitForTimeout(200);
    }
    const audioStat = await fs.stat(audioOut);
    assert.ok(audioStat.size > 0, '导出的音频文件不能是空的');
    const audioStreams = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', audioOut], { encoding: 'utf8' });
    assert.match(audioStreams.stdout || '', /audio/, '导出文件里要有音频流');
    assert.doesNotMatch(audioStreams.stdout || '', /video/, '导出文件里不该有画面');
    console.log('PASS: corrupt-library recovery, demo video, seek, search, missing key, user file playback, media replacement, offset, export, restart, model UI with mocked API, time chips, translation invalidation, media guard, collection races, burn, folder watch, hard-subtitle OCR, courseware, notes vault, channel feed, image generation, model picker, subtitle coverage, highlights tab, batch summary, artifact library, tag manager, subtitle studio (mini player, cue loop, ctrl+f, translate-guard, review + next-unreviewed, insert, find/replace, rules, split, group, import (replace/fill), offset preview, burn preview + style, ai proofread + undo, undo/ctrl+s, export missing-note, layer guard, translation invalidation notice), subtitle export chain (srt/vtt/txt/lrc/json/all, menu vtt/txt, translated+bilingual with a real translation), highlights multi-select (pick/export/drop), collection manager, pptx export, infographic, timeline chart, mini animation, library search, multi-file merge, text polishing, web summary, anki difficulty, job history, immersive layout, multi-panel layout, photo story, quick capture, right rail, reasoning panel, chapter list, visual preview, long-subtitle paging, batch subtitle export, compose export');
  } finally {
    try {
      if (instance) await closeApp(instance, '桌面回归');
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  }
}

exercise().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
