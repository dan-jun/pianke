'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const title = 'Surface fixture needle';
const cue = 'surfaceuniquecue';
const feed = 'https://feeds.surface.invalid/fixture.xml';
const hook = 'https://hooks.surface.invalid/fixture';
const baseUrl = 'http://127.0.0.1:1/v1';
const demo = 'demo';
const missing = 'surface-missing';
const errorKey = /密钥|API_KEY|兼容接口/;
const scope = {
  model: 'The real provider, credentials and network transport are outside this probe.',
  media: 'Local synthetic media and the packaged demo only.',
  cancel: 'Checks the cancellation branch before work starts.',
  production: 'The production Python worker and renders are blocked by the isolated child-process policy.'
};

function cases(f) {
  const specs = [];
  const state = {};
  const add = (name, args, verify, options = {}) => specs.push({ name, args, verify, mode: 'isolated', ...options });
  const reject = (name, args, error, gap) => add(name, args, null, { error, mode: 'error-only', gap });
  const cancel = (name, args, expected, gap = scope.cancel) =>
    add(name, args, exact(expected), { mode: 'isolated', outcome: 'canceled', gap });
  const exact = expected => actual => assert.deepEqual(actual, expected);
  const property = (key, expected) => value => assert.deepEqual(value[key], expected);
  const array = (key, predicate) => value => assert.ok(value[key].some(predicate), 'Expected matching ' + key + ' entry');
  const subst = (kind, detail, gap = scope.model) => ({ mode: 'simulated', effect: { kind, detail }, gap });
  const pick = (...open) => ({ plan: { open }, effect: { kind: 'dialog', detail: 'showOpenDialog' } });
  const save = (file, verify, resultPath) => ({
    plan: { save: file }, effect: { kind: 'dialog', detail: 'showSaveDialog' },
    artifact: async value => {
      if (resultPath) assert.equal(value[resultPath], file);
      return f.checkFile(file, verify);
    }
  });
  const output = name => path.join(f.out, name);
  const text = pattern => bytes => assert.match(bytes.toString('utf8'), pattern);
  const fileList = (field, ext) => async value => {
    const files = value[field];
    assert.ok(Array.isArray(files) && files.length);
    if (ext) assert.ok(files.every(file => path.extname(file) === ext));
    return Promise.all(files.map(file => f.checkFile(file)));
  };
  const from = key => () => {
    assert.ok(state[key], 'Missing fixture from ' + key);
    return state[key];
  };
  const imported = from('imported');
  const mediaOnly = from('mediaOnly');
  const track = from('track');

  add('list', [], value => {
    assert.equal(value.projects.length, 1);
    assert.equal(value.projects[0].id, demo);
    assert.equal(value.environmentKey, false);
    assert.equal(value.configured, false);
  });
  add('demo', [], value => {
    assert.equal(value.id, demo);
    assert.match(value.media, /^pianke-media:/);
    assert.ok(value.segments.length > 1);
    state.demo = value;
  });
  add('dagStatus', [demo], value => {
    assert.equal(value.id, demo);
    assert.ok(Array.isArray(value.dirtyNodes));
    assert.equal(typeof value.dirtyCount, 'number');
  });
  add('incrementalRecompute', [demo], value => {
    assert.ok(Array.isArray(value.skippedNodes));
    assert.ok(Array.isArray(value.recomputedNodes));
    assert.equal(typeof value.skippedSubitems, 'number');
    assert.equal(typeof value.recomputedSubitems, 'number');
    assert.equal(value.project?.id, demo);
  });
  add('lanStatus', [], value => assert.deepEqual([value.enabled, value.port, value.urls], [false, 0, []]),
    { gap: 'LAN service deliberately disabled.' });
  add('modelStatus', [], value => assert.deepEqual([value.configured, value.hasSavedKey, value.environmentKey], [false, false, false]));
  add('pptxStatus', [], value => assert.equal(typeof value.ready, 'boolean'), { gap: scope.production });
  add('envStatus', [], value => {
    for (const key of ['ffmpeg', 'ffprobe', 'ytdlp', 'python', 'asr', 'production']) {
      const item = value.items.find(row => row.key === key);
      assert.equal(typeof item?.ok, 'boolean');
    }
  }, { gap: 'Network-capable tools and Python probes are deliberately disabled.' });
  add('workspaceSettings', [], value => {
    assert.equal(value.custom, false);
    assert.equal(path.relative(f.profile, path.dirname(value.defaultDownloadDir)), '');
    assert.equal(value.cookiesFile, '');
  });
  add('chooseDownloadDir', [], value => assert.deepEqual([value.custom, value.downloadDir], [true, f.download]), pick(f.download));
  add('resetDownloadDir', [], property('custom', false));
  add('chooseCookiesFile', [], property('cookiesFile', f.cookies), pick(f.cookies));
  add('clearCookiesFile', [], property('cookiesFile', ''));
  reject('loginSiteCookies', ['ftp://invalid.example'], /只支持|HTTPS/, 'Desktop login window and external network are prohibited in isolation.');
  add('pickWhisperDir', [], exact(f.models), pick(f.models));
  add('setTranscribeOptions', [{ provider: 'cloud', size: 'base', modelDir: f.models }], value =>
    assert.deepEqual([value.transcribeProvider, value.transcribeSize, value.whisperModelDir], ['cloud', 'base', f.models]));
  add('watchList', [], exact([]));
  add('watchAdd', [], value => assert.ok(value.some(row => row.folder === f.watch && row.active && row.exists)), {
    ...pick(f.watch),
    artifact: async () => {
      const watched = path.join(f.watch, 'surface-watched.mp4');
      const before = await f.page.evaluate(() => window.surfaceLive.onProjects.length);
      await fs.copyFile(f.video2, watched);
      await f.page.waitForFunction(async before => window.surfaceLive.onProjects.length > before &&
        (await window.desk.list()).projects.some(row => row.title === 'surface-watched'),
      before, { timeout: 6000 });
      return { autoImported: 'surface-watched', event: 'desk:projects' };
    }
  });
  add('watchRemove', [f.watch], exact([]));
  add('importFiles', [], value => {
    assert.equal(value.segments.length, 2);
    assert.match(value.segments[0].text, /surfaceuniquecue/);
    assert.match(value.media, /^pianke-media:/);
    state.imported = value.id;
    state.cues = value.segments;
  }, pick(f.video, f.srt));
  add('importBatch', [], value => {
    assert.equal(value.length, 1);
    assert.equal(value[0].segments.length, 0);
    assert.match(value[0].media, /^pianke-media:/);
    state.mediaOnly = value[0].id;
  }, pick(f.video2));
  add('subtitleFile', [], property('name', path.basename(f.srt)), pick(f.srt));
  add('collections', [{ action: 'create', name: 'Surface collection' }], value => {
    const collection = value.find(row => row.name === 'Surface collection');
    assert.ok(collection?.id);
    state.collection = collection.id;
  });
  add('collections', () => [{ action: 'assign', projectId: imported(), collectionIds: [state.collection] }], value =>
    assert.deepEqual(value.find(row => row.id === state.collection).projectIds, [imported()]));
  add('update', () => [imported(), {
    title, tags: ['surface-tag'], segments: state.cues.map((row, index) => ({ ...row, marked: index === 0 }))
  }], value => {
    assert.equal(value.title, title);
    assert.equal(value.segments[0].marked, true);
    assert.deepEqual(value.tags, ['surface-tag']);
  });
  add('tagList', [], value => assert.ok(value.some(row => row.tag === 'surface-tag' && row.count === 1)));
  add('tagRename', [{ from: 'surface-tag', to: 'surface-renamed' }], value =>
    assert.ok(value.changed === 1 && value.tags.some(row => row.tag === 'surface-renamed')));
  add('tagDelete', ['surface-renamed'], value => assert.ok(value.changed === 1 && !value.tags.some(row => row.tag === 'surface-renamed')));
  add('searchLibrary', [cue], value => {
    assert.ok(value.cues >= 2);
    assert.match(JSON.stringify(value.results), /surfaceuniquecue/);
  });
  add('setActiveProject', () => [imported()], value => assert.equal(value, imported()));
  add('annotation', () => [imported(), { time: 1, text: 'Surface timeline note' }], array('annotations', note => note.text === 'Surface timeline note'));
  add('subtitleCoverage', () => [imported(), 4], value => assert.ok(value.ok && value.coverage > 0 && value.coverage <= 1));
  add('speakerGroups', [demo], value => {
    assert.ok(Array.isArray(value.turns) && value.turns.length);
    assert.equal(typeof value.hasLabels, 'boolean');
  });
  add('studioCompute', () => ['offset', { segments: state.cues, seconds: 1, direction: 'later' }], value => {
    assert.equal(value.segments.length, 2);
    assert.equal(value.segments[0].start, state.cues[0].start + 1);
  });
  add('promptRules', [], property('rules', ''));
  add('savePromptRules', ['Surface rules'], property('rules', 'Surface rules'));
  add('promptPresets', [], value => assert.ok(value.length && value.every(row => row.id && row.name)));
  add('savePromptPreset', [{ name: 'Surface preset', text: 'Fixture only' }], value => {
    state.preset = value.find(row => row.name === 'Surface preset')?.id;
    assert.ok(state.preset);
  });
  add('deletePromptPreset', () => [from('preset')()], value => assert.ok(!value.some(row => row.id === state.preset)));
  add('usageSummary', [], value => assert.ok(Array.isArray(value.models) && Array.isArray(value.recent)));
  add('saveUsagePrices', [{ input: 1, output: 2 }], property('prices', { input: 1, output: 2, currency: 'CNY' }));
  add('importSubtitleTrack', () => [imported(), 'Surface English'], value => {
    assert.match(JSON.stringify(value.translations), /fixture translation/);
    assert.ok(value.activeTranslationLang);
    state.track = value.activeTranslationLang;
  }, pick(f.track));
  add('setTranslationTrack', () => [imported(), track()], value => assert.equal(value.activeTranslationLang, track()));
  const srtOut = output('surface.srt');
  const bilingualText = text(/surfaceuniquecue[\r\n]+fixture translation/);
  // The subtitle studio sends the format and language layer separately.
  add('exportFile', () => [imported(), 'srt', { layer: 'bilingual' }], property('ok', true),
    save(srtOut, bilingualText, 'path'));
  // The content page export menu uses the dedicated format name.
  add('exportFile', () => [imported(), 'bilingual-srt'], property('ok', true),
    save(output('surface-bilingual.srt'), bilingualText, 'path'));
  add('removeTranslationTrack', () => [imported(), track()], property('activeTranslationLang', ''));
  reject('deleteCustomSummary', () => [imported(), 'surface-unused-summary'], /找不到要删除的自定义总结版本/,
    'Deleting an unknown summary version is rejected.');
  add('composeProject', () => [imported(), { blocks: { transcript: true } }], value => {
    assert.match(value.markdown, /surfaceuniquecue/);
    assert.equal(value.available.transcript, true);
  });
  add('saveComposed', () => [imported(), { blocks: { transcript: true } }], value => assert.ok(value.sections.length),
    save(output('composed.md'), text(/surfaceuniquecue/), 'file'));
  add('exportAllSubtitles', () => [imported(), { layer: 'plain' }], value =>
    assert.deepEqual(value.files.map(file => path.extname(file)).sort(), ['.json', '.lrc', '.srt', '.txt', '.vtt']),
    { ...pick(f.out), artifact: fileList('files') });
  add('exportSubtitlesBatch', () => [{ ids: [imported(), demo, mediaOnly()], format: 'vtt' }], value => {
    assert.equal(value.files.length, 2);
    assert.equal(value.skipped.length, 1);
  }, { ...pick(f.out), artifact: fileList('files', '.vtt') });
  add('exportXhsCards', [demo, { theme: 'cream' }], value => assert.ok(value.file),
    save(output('cards.html'), text(/<html|<!doctype/i), 'file'));
  add('visualPreview', [demo], value => {
    assert.match(value.infographic, /盆栽/);
    assert.match(value.chart, /<svg/);
  });
  add('exportInfographic', [demo], property('ok', true), save(output('infographic.html'), text(/盆栽/), 'path'));
  add('exportChart', [demo], property('ok', true), save(output('chart.svg'), text(/<svg/), 'path'));
  add('saveText', [{ name: 'surface', text: '# Surface text' }], exact(true), save(output('saved.md'), text(/^# Surface text$/)));
  add('exportList', [], value => {
    const file = value.find(row => row.path === srtOut);
    assert.ok(file?.id);
    state.exportId = file.id;
  });
  add('exportOpen', () => [from('exportId')()], exact(true),
    subst('openPath', 'surface.srt', 'The operating-system application is replaced by a no-op.'));
  add('openExternal', ['https://external.surface.invalid/'], exact(undefined),
    subst('openExternal', 'https:', 'The browser handoff is replaced by a no-op.'));
  add('openCapture', [], exact(true), {
    gap: 'The real capture page opens in an Electron window with synthetic display sources and capture permissions denied.',
    artifact: async () => {
      const info = await f.instance.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(item => /capture\.html$/.test(item.webContents.getURL()));
        if (!win) return null;
        const visible = win.isVisible();
        win.close();
        return { document: 'capture.html', visible };
      });
      assert.equal(info?.visible, true);
      return info;
    }
  });
  add('displaySources', [], exact([
    { id: 'screen:991:0', name: 'Surface fixture screen', screen: true },
    { id: 'window:992:0', name: 'Surface fixture window', screen: false }
  ]), subst('displaySources', 'one synthetic screen and one synthetic window', 'OS display enumeration is stubbed.'));
  add('selectDisplaySource', ['screen:991:0'], exact(true), { gap: 'Selects only a synthetic identifier.' });
  reject('beginRecording', ['surface-invalid'], /不支持这种录制/, 'Recording is prohibited.');
  reject('appendRecording', [new Uint8Array([1])], /录制尚未开始/, 'Recording is prohibited.');
  reject('finishRecording', [true], /没有正在进行的录制/, 'Recording is prohibited.');
  const mediaOrCancel = (name, args, verify, evidence, fallback = false) => {
    if (f.ffmpeg && f.ffprobe) add(name, args, verify, { ...evidence, gap: scope.media });
    else cancel(name, args, fallback, 'Local FFmpeg tools are unavailable. Checked destination cancellation.');
  };
  const isoMedia = bytes => assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  mediaOrCancel('saveFrame', [demo, 2], exact(true),
    save(f.png, bytes => assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a')));
  mediaOrCancel('saveClip', () => [imported(), 0, 1], exact(true), save(output('clip.mp4'), isoMedia));
  mediaOrCancel('exportAudio', () => [imported()], exact(true), save(output('audio.m4a'), isoMedia));
  mediaOrCancel('burnSubtitles', () => [imported(), { mode: 'plain' }], exact(true), save(output('burned.mp4'), isoMedia));
  mediaOrCancel('courseware', () => [imported()], value => assert.ok(value.file), {
    ...pick(f.out), artifact: value => f.checkFile(value.file)
  }, null);
  cancel('exportAnim', [demo], false, 'Full animation encoding is left to the desktop render test.');
  add('pickImages', [], exact([f.image]), pick(f.image));
  reject('mergeProjects', () => [{ ids: [imported()] }], /至少选择两个/, 'Video concatenation is covered separately by the media tests.');
  add('mergeProjects', () => [{ ids: [imported(), mediaOnly()], title: 'Surface merged' }], value => {
    assert.equal(value.title, 'Surface merged');
    assert.equal(value.source, 'merge');
    assert.ok(value.segments.length);
  }, { artifact: value => f.checkFile(path.join(f.profile, 'merged', value.id + '.mp4'), isoMedia),
    when: () => Boolean(f.ffmpeg && f.ffprobe) });
  reject('exportPptx', ['surface-missing'], /找不到|不存在/, 'PPTX worker is blocked in this isolation.');
  add('vaultStatus', [], exact({ path: '', exists: false }));
  add('vaultChoose', [], exact({ path: f.vault, exists: true }), pick(f.vault));
  add('exportVault', [demo], value => assert.equal(path.dirname(value.file), f.vault), {
    artifact: value => f.checkFile(value.file, text(/盆栽/))
  });
  add('vaultClear', [], exact({ path: '', exists: false }));
  add('probeOnline', ['https://www.youtube.com/watch?v=example'], exact(null),
    { gap: 'Non-Bilibili URLs return null cleanly without network calls.' });
  add('probeOnline', ['https://www.bilibili.com/video/BV1surface12/?p=2'], value => {
    assert.equal(value.kind, '分P');
    assert.equal(value.title, 'Surface Bili Multi-P');
    assert.equal(value.current, 1);
    assert.equal(value.entries.length, 2);
  }, subst('fetch', 'bilibili view', 'Bilibili view API response is an in-process HTTP fixture.'));
  reject('importOnline', ['not-a-link'], /有效的在线视频链接/, 'The downloader is prohibited.');
  reject('importOnlineBatch', [[]], /请先选择/, 'Empty batch is rejected before any download.');
  reject('importOnlineBatch', [['not-a-link']], /有效的在线视频链接/, 'Invalid URL in batch is rejected before any download.');
  reject('downloadProjectMedia', [demo], /没有原始视频链接/, 'Local demo project has no online sourceUrl.');
  reject('importPodcast', [{ url: 'http://127.0.0.1/ep' }], /内网|地址|播客/, 'Private podcast URLs are rejected before network fetch.');
  reject('importPdf', [{ filePath: path.join(f.out, 'missing-surface.pdf') }], /找不到有效的 PDF 文件/, 'Missing PDF path rejects before spawning Python.');
  add('importTextProject', [{
    title: 'Surface Web Article',
    url: 'https://example.com/surface-post',
    text: 'First paragraph of authenticated page text.\n\nSecond paragraph with key takeaways.'
  }], value => {
    assert.equal(value.title, 'Surface Web Article');
    assert.equal(value.sourceType, 'webpage');
    assert.ok(value.segments.length >= 1);
  });
  add('cancelOnline', [], exact(true), { gap: 'Idle cancellation only.' });
  add('baiduStatus', [], value => assert.deepEqual([value.hasApp, value.hasToken, value.authorized, value.cookieAuthorized], [false, false, false, false]));
  reject('baiduAuthUrl', [], /先填写.*AppKey/, 'No account or credentials are present.');
  reject('baiduAuthorize', [{ code: '' }], /先保存.*AppKey.*SecretKey/, 'No account or credentials are present.');
  reject('baiduList', [{ dir: '/' }], /先授权/, 'No account or credentials are present.');
  reject('baiduImport', [{ files: [] }], /先选择/, 'Downloads require an account and are prohibited.');
  reject('baiduSaveApp', [{ appKey: '!', secretKey: '' }], /AppKey 格式/, 'Checks invalid input without saving a credential.');
  add('baiduCancel', [], exact(true), { gap: 'Idle cancellation only.' });
  add('baiduQrStart', [], value => {
    assert.equal(value.id, 'surface-baidu-qr');
    assert.match(value.imageDataUrl, /^data:image\/png;base64,/);
  }, subst('fetch', 'baidu qr', 'Baidu QR init and image fetch come from in-process HTTP fixtures.'));
  add('baiduQrPoll', [{ id: 'missing-qr' }], value => assert.equal(value.state, 'expired'),
    { gap: 'Unknown QR sign expires locally without network.' });
  reject('baiduCookieLogin', [{ cookie: '' }], /不能为空/, 'Empty cookie input rejects before network verification.');
  add('baiduCookieLogout', [], value => assert.equal(value.cookieAuthorized, false));
  reject('baiduShareOpen', [{ url: 'not-a-share' }], /百度网盘分享链接/, 'Invalid Baidu share link rejects before network.');
  reject('baiduShareList', [{ sessionId: 'missing-session' }], /分享会话已过期/, 'Unknown share session rejects before network.');
  reject('baiduShareImport', [{ sessionId: 'missing-session', files: [] }], /分享会话已过期/, 'Unknown share session rejects before network.');
  add('baiduShareCancel', [], exact(true), { gap: 'Idle cancellation only.' });
  add('panCaptchaSubmit', [{ challengeId: 'missing-challenge', code: 'abcd' }], exact(false),
    { gap: 'Unknown captcha challenge resolves to false cleanly.' });
  add('quarkStatus', [], value => assert.deepEqual([value.authorized, value.account], [false, null]));
  add('quarkQrStart', [], value => {
    assert.equal(value.id, 'surface-quark-qr');
    assert.match(value.imageDataUrl, /^data:image\/svg\+xml;base64,/);
  }, subst('fetch', 'quark qr', 'Quark QR init comes from an in-process HTTP fixture and SVG is generated locally.'));
  add('quarkQrPoll', [{ id: 'missing-qr' }], value => assert.equal(value.state, 'expired'),
    { gap: 'Unknown QR token expires locally without network.' });
  reject('quarkCookieLogin', [{ cookie: '' }], /完整的夸克 Cookie/, 'Empty cookie input rejects before network verification.');
  add('quarkCookieLogout', [], value => assert.equal(value.authorized, false));
  reject('quarkShareOpen', [{ url: 'not-a-quark-share' }], /夸克网盘分享链接/, 'Invalid Quark share link rejects before network.');
  reject('quarkShareList', [{ sessionId: 'missing-session' }], /分享会话已过期/, 'Unknown Quark session rejects before network.');
  reject('quarkShareImport', [{ sessionId: 'missing-session', files: [] }], /分享会话已过期/, 'Unknown Quark session rejects before network.');
  add('quarkShareCancel', [], exact(true), { gap: 'Idle cancellation only.' });
  reject('quarkCleanupTemp', [], /先登录夸克网盘/, 'Cleanup rejects cleanly when no Quark account is connected.');
  add('feedList', [], exact([]));
  add('feedAdd', [feed], value => assert.ok(value.some(row => row.url === feed && row.count === 1)),
    subst('fetch', 'atom revision 1', 'Feed XML comes from a main-process fetch fixture.'));
  add('feedCheck', [], value => {
    const row = value.find(row => row.url === feed);
    assert.equal(row?.error, '');
    assert.equal(row.fresh.length, 1);
    assert.equal(row.fresh[0].title, 'Surface episode 1');
  }, { ...subst('fetch', 'atom revision 2', 'Feed XML comes from a main-process fetch fixture.'), feedRevision: 2 });
  add('feedRemove', [feed], exact([]));
  add('deliveryStatus', [], value => assert.deepEqual([value.notionConfigured, value.webhookHasSecret, value.webhookUrl], [false, false, '']));
  add('saveDeliverySettings', [{ webhookUrl: hook, obsidianVault: 'Surface vault' }], value =>
    assert.deepEqual([value.webhookUrl, value.obsidianVault], [hook, 'Surface vault']));
  add('deliverNote', [demo, { target: 'webhook', blocks: { summary: true } }], exact({ ok: true, status: 200 }),
    subst('fetch', 'webhook composed markdown', 'The composed payload is verified in-process. No external service receives it.'));
  add('deliverNote', [demo, { target: 'obsidian', blocks: { summary: true } }], value =>
    assert.match(value.uri, /^obsidian:\/\/new\?/), { gap: 'URI construction only. No app is opened.' });
  reject('deliverNote', [demo, { target: 'notion', blocks: { summary: true } }], /Notion.*(?:令牌|密钥|Token)|配置.*Notion/i, 'No Notion token or delivery.');
  add('searchStatus', [], property('hasKey', false));
  add('saveSearchSettings', [{ provider: 'searxng', endpoint: '' }], property('provider', 'searxng'));
  reject('webSearch', ['surface query'], /SearXNG 地址/, 'No search server or credentials.');
  add('imageStatus', [], property('configured', false));
  add('saveImageSettings', [{ endpoint: 'https://images.surface.invalid/v1', model: 'fixture', key: '' }],
    property('model', 'fixture'));
  reject('generateImages', [demo, { count: 1 }], /填写接口、模型和密钥/, 'No image provider credential or request.');
  cancel('transcribe', [demo, { force: true }], false, 'The overwrite confirmation is canceled. No ASR backend is started.');
  reject('ocrSubtitles', [demo, { interval: 1, duration: 4 }], /已有字幕/, 'No vision backend is started.');
  reject('translateVision', [demo, { interval: 1, duration: 4 }], /5 到 600/, 'No vision backend is started.');
  reject('askFrame', [demo, { time: -1, question: 'Surface?' }], /请选择视频并输入问题/, 'No vision backend is started.');
  reject('summarizeFrames', [demo, 0], /无法读取视频时长/, 'No vision backend is started.');
  reject('generate', () => [imported(), { prompt: 'Surface note' }], errorKey, scope.model);
  add('batchGenerate', () => [{ ids: [imported()] }], value => {
    assert.equal(value.done.length, 1);
    assert.equal(value.done[0].id, imported());
    assert.equal(value.done[0].ok, false);
    assert.match(value.done[0].error, errorKey);
  }, { mode: 'error-only', outcome: 'item-error', gap: scope.model });
  add('jobList', [], value => {
    const recorded = value.find(row => row.kind === 'notes' && row.status === 'fail' && row.projectId === imported());
    assert.match(recorded?.error || '', errorKey);
    state.job = recorded.id;
  });
  reject('jobRetry', () => [from('job')()], errorKey, 'Retries a real isolated failed note job without credentials.');
  reject('askProjects', () => [demo, { projectIds: [imported()], question: 'Surface?' }], errorKey, scope.model);
  reject('agent', [demo, { question: 'Surface?' }], errorKey, scope.model);
  reject('createPodcast', [demo], errorKey, scope.model);
  add('savePodcast', [demo, [{ speaker: 'A', text: 'First fixture line' }, { speaker: 'B', text: 'Second fixture line' }]],
    value => assert.deepEqual(value.podcast.turns.map(row => row.speaker), ['A', 'B']));
  reject('exportPodcast', [demo], /DeepSeek 密钥/, 'No voice synthesis or credentials.');
  specs.at(-1).plan = { save: output('podcast.wav') };
  add('cancelPodcast', [demo], exact(true), { gap: 'Idle cancellation only.' });
  reject('summarizeWeb', [{ url: 'file:///surface-fixture' }], /只支持|http|网页地址/i, 'No fetch or model call.');
  reject('polishText', [{ text: 'abc' }], /文字太短/, 'No model call.');
  reject('productionOpen', [missing], /找不到|不存在/, scope.production);
  reject('productionCreate', [missing, 'surface'], /找不到|不存在/, scope.production);
  reject('productionSave', [demo, []], /先创建制作草稿/, scope.production);
  reject('productionClone', [demo], /先创建制作草稿/, scope.production);
  reject('productionSelect', [demo, missing], /找不到这个脚本版本/, scope.production);
  reject('productionStart', [demo, 'render'], /先创建制作草稿/, scope.production);
  reject('productionJob', [demo, missing], /任务已失效/, scope.production);
  reject('productionExport', [demo], /先制作视频/, scope.production);

  add('probeModels', [{ baseUrl }], exact({ ok: true, isLocal: true, models: ['surface-model'] }),
    subst('fetch', 'models', 'Model catalog response is an in-process HTTP fixture.'));
  add('saveModelSettings', [{ provider: 'compat', model: 'surface-model', baseUrl, key: '' }], value =>
    assert.deepEqual([value.configured, value.isLocal, value.hasSavedKey, value.model], [true, true, false, 'surface-model']));
  const withChat = payload => ({
    ...subst('fetch', 'chat completion'),
    plan: { modelReply: JSON.stringify({ ...payload, text: JSON.stringify(payload) }) }
  });
  add('translate', () => [imported(), 'English'], value => {
    assert.ok(value.activeTranslationLang);
    assert.match(JSON.stringify(value.translations), /Translated surface one/);
  }, withChat({ translations: [{ number: 1, text: 'Translated surface one' }, { number: 2, text: 'Translated surface two' }] }));
  add('proofread', () => [imported()], value => {
    assert.equal(value.checked, 2);
    assert.ok(Array.isArray(value.items));
  }, withChat({ items: [] }));
  add('generateLearning', () => [imported(), 'flashcards'], value =>
    assert.equal(value.learning.flashcards[0].question, 'What is the fixture?'),
    withChat({ flashcards: [{ question: 'What is the fixture?', answer: 'Synthetic subtitles.', citations: [1] }] }));
  const draft = withChat({ cards: [{ index: 1, text: '这是一条专供隔离验收的旁白。' }] });
  add('createPhotoStory', [{ images: [f.image], text: '这是一条专供隔离验收的旁白。用于验证照片故事的保存取消操作。', voice: false }],
    exact(false), { ...draft, outcome: 'canceled', gap: 'Model draft is simulated and save is canceled before encoding or voice synthesis.' });
  add('generate', () => [imported(), {
    prompt: 'Surface text summary', saveAsCustom: true, customTitle: 'Surface custom summary'
  }], value => {
    assert.match(value.notes.text, /Fixture summary from isolated model/);
    const summary = value.customSummaries.find(item => item.title === 'Surface custom summary');
    assert.ok(summary?.id);
    assert.equal(summary.text, value.notes.text);
    assert.equal(value.activeCustomSummaryId, summary.id);
    state.summary = summary.id;
  }, {
    ...subst('fetch', 'chat completion'),
    plan: { modelReply: JSON.stringify({ text: 'Fixture summary from isolated model.', citations: [1] }) }
  });
  add('deleteCustomSummary', () => [imported(), from('summary')()], value => {
    assert.equal(value.id, imported());
    assert.deepEqual(value.customSummaries ?? [], []);
    assert.equal(value.activeCustomSummaryId ?? '', '');
    assert.match(value.notes.text, /Fixture summary from isolated model/);
  });
  add('updateFlashcard', () => [{ id: imported(), index: 0, difficulty: '简单' }], value =>
    assert.equal(value.learning.flashcards[0].difficulty, '简单'));
  add('removeProject', () => [mediaOnly()], exact(true), {
    plan: { confirm: 1 }, effect: { kind: 'dialog', detail: 'showMessageBox' }
  });
  add('list', [], value => assert.ok(!value.projects.some(row => row.id === mediaOnly())));
  return specs;
}

module.exports = { cases, title, cue };
