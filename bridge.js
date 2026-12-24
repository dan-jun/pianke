/* 片刻 · 网页版适配层
 *
 * 桌面版里 window.desk 是 preload 注入的原生桥；网页版没有 preload，
 * 这份脚本把同一个形状用 HTTP 补上，界面（renderer.js）一行都不用改。
 *
 * 在 Electron 里 window.desk 已经存在，这里直接返回，什么都不做。
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  if (window.desk) return; // 桌面版：走原生桥
  if (window.PIANKE_WEB) return; // 重复加载

  window.PIANKE_WEB = true;
  // 媒体地址：桌面版是自定义协议，网页版是同源路径。
  window.PIANKE_MEDIA = '/media/';

  const TOKEN_KEY = 'pianke.token';

  function readToken() {
    // 地址里带了就用地址里的（电脑上复制过来的那条完整地址）。
    let fromUrl = '';
    try {
      fromUrl = new URLSearchParams(location.search).get('t') || '';
    } catch {
      fromUrl = '';
    }
    if (fromUrl) {
      try { localStorage.setItem(TOKEN_KEY, fromUrl); } catch { /* 隐私模式下写不了，也能用 */ }
      // 地址栏里留着令牌容易被截图分享出去，换掉，但保留 #/ 路由。
      try {
        const clean = location.pathname + location.hash;
        history.replaceState(null, '', clean);
      } catch { /* 换不掉就算了 */ }
      return fromUrl;
    }
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch {
      return '';
    }
  }

  let token = readToken();
  // 服务端在返回页面时已经种过 cookie；这里再种一次，
  // 兜住「清过 cookie 但 localStorage 还在」的情况，省得用户回电脑重拿地址。
  if (token) {
    try {
      document.cookie = 'pianke_token=' + token + '; Path=/; SameSite=Strict; Max-Age=31536000';
    } catch { /* 种不上就靠 localStorage + 请求头 */ }
  }

  async function invoke(name, ...args) {
    const response = await fetch('/desk/' + encodeURIComponent(name), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pianke-Token': token
      },
      body: JSON.stringify(args)
    });
    if (response.status === 401) {
      // 令牌失效时别静默失败，界面上得看到人话。
      throw new Error('登录令牌失效了，请在电脑上「设置 → 手机访问」重新拿地址。');
    }
    let reply;
    try {
      reply = await response.json();
    } catch {
      throw new Error('后台没有回话（HTTP ' + response.status + '）。');
    }
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  }

  // 界面用到的通道名，和 preload.cjs 的 channels 保持一致。
  const channels = [
    'list', 'collections', 'modelStatus', 'saveModelSettings', 'testModelConnection', 'onboardingStatus', 'saveOnboardingState', 'probeModels', 'importFiles', 'importBatch',
    'beginRecording', 'appendRecording', 'finishRecording', 'displaySources', 'selectDisplaySource',
    'burnSubtitles', 'pptxStatus', 'envStatus', 'exportPptx', 'visualPreview', 'exportInfographic', 'exportChart', 'exportAnim', 'createPhotoStory', 'pickImages', 'watchList', 'watchAdd', 'workspaceSettings', 'chooseDownloadDir', 'resetDownloadDir', 'chooseCookiesFile', 'clearCookiesFile', 'loginSiteCookies', 'watchRemove',
    'removeProject', 'probeOnline', 'importOnline', 'importOnlineBatch', 'downloadProjectMedia', 'importPodcast', 'importPdf', 'importTextProject', 'cancelOnline', 'update', 'generate', 'batchGenerate', 'subtitleCoverage', 'promptRules', 'speakerGroups', 'savePromptRules', 'promptPresets', 'savePromptPreset', 'deletePromptPreset', 'askFrame', 'summarizeFrames', 'agent',
    'askProjects', 'createPodcast', 'savePodcast', 'exportPodcast', 'cancelPodcast', 'generateLearning', 'updateFlashcard', 'jobList', 'jobRetry',
    'incrementalRecompute', 'dagStatus',
    'translate', 'setTranslationTrack', 'removeTranslationTrack', 'importSubtitleTrack', 'deleteCustomSummary', 'listVersions', 'diffVersion', 'restoreVersion', 'deleteVersion', 'transcribe', 'ocrSubtitles', 'translateVision', 'courseware', 'annotation', 'saveFrame', 'saveClip', 'exportAudio', 'saveComposed', 'setTranscribeOptions', 'pickWhisperDir',
    'productionOpen', 'productionCreate', 'productionSave', 'productionClone', 'productionSelect',
    'productionStart', 'productionJob', 'productionExport', 'exportFile', 'exportAllSubtitles', 'exportSubtitlesBatch', 'studioCompute', 'proofread', 'subtitleFile', 'composeProject', 'demo', 'exportList', 'exportOpen', 'tagList', 'tagRename', 'tagDelete', 'searchLibrary', 'setActiveProject', 'openCapture', 'mergeProjects', 'polishText', 'saveText', 'summarizeWeb',
    'webSearch', 'searchStatus', 'saveSearchSettings', 'deliveryStatus', 'saveDeliverySettings', 'deliverNote', 'openExternal', 'vaultStatus', 'vaultChoose', 'vaultClear', 'exportVault',
    'feedList', 'feedAdd', 'feedRemove', 'feedCheck',
    'imageStatus', 'saveImageSettings', 'generateImages', 'exportXhsCards',
    // 百度网盘与用量：让手机上的 window.desk 也有同名函数（点下去会被
    // web-policy 拦下并返回一句人话，而不是 undefined 静默失灵）。
    'baiduStatus', 'baiduSaveApp', 'baiduAuthUrl', 'baiduAuthorize', 'baiduList', 'baiduImport', 'baiduCancel',
    'baiduQrStart', 'baiduQrPoll', 'baiduCookieLogin', 'baiduCookieLogout',
    'baiduShareOpen', 'baiduShareList', 'baiduShareImport', 'baiduShareCancel',
    'panCaptchaSubmit',
    'quarkStatus', 'quarkQrStart', 'quarkQrPoll', 'quarkCookieLogin', 'quarkCookieLogout',
    'quarkShareOpen', 'quarkShareList', 'quarkShareImport', 'quarkShareCancel', 'quarkCleanupTemp',
    'usageSummary', 'saveUsagePrices'
  ];

  const api = {};
  for (const name of channels) api[name] = (...args) => invoke(name, ...args);
  // 网页端没有的原生能力，调了会得到一句人能看懂的话。
  api.lanStatus = async () => ({ enabled: true, web: true });

  // 桌面版靠主进程推送，网页版靠 SSE。
  const listeners = new Map();
  function on(event, callback) {
    if (typeof callback !== 'function') return function () {};
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(callback);
    return function () {
      const set = listeners.get(event);
      if (!set) return;
      set.delete(callback);
      if (!set.size) listeners.delete(event);
    };
  }
  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const callback of [...set]) {
      try { callback(payload); } catch (error) { console.error(error); }
    }
  }

  api.onProjects = callback => on('projects', callback);
  api.onTranscribeProgress = callback => on('transcribe', callback);
  api.onProofreadProgress = callback => on('proofread', callback);
  api.onGenerateStream = callback => on('generate', callback);
  api.onOnlineProgress = callback => on('online', callback);
  api.onBaiduProgress = callback => on('baidu', callback);
  api.onQuarkProgress = callback => on('quark', callback);
  api.onPanCaptcha = callback => on('pan-captcha', callback);

  let source = null;
  function connect() {
    if (typeof EventSource === 'undefined') return;
    try {
      source = new EventSource('/events');
    } catch {
      return;
    }
    source.addEventListener('projects', () => emit('projects'));
    source.addEventListener('transcribe', event => {
      try { emit('transcribe', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('proofread', event => {
      try { emit('proofread', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('generate', event => {
      try { emit('generate', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('online', event => {
      try { emit('online', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('baidu', event => {
      try { emit('baidu', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('quark', event => {
      try { emit('quark', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    source.addEventListener('pan-captcha', event => {
      try { emit('pan-captcha', JSON.parse(event.data)); } catch { /* 忽略坏包 */ }
    });
    // EventSource 自己会重连；这里只处理「令牌没了」这种情况，别再无限敲。
    source.addEventListener('error', () => {
      if (source && source.readyState === EventSource.CLOSED) {
        setTimeout(connect, 5000);
      }
    });
  }

  window.desk = api;

  // 页面一进来就接上推送；DOM 还没就绪也不影响，EventSource 只依赖网络。
  connect();

  // 小工具：手机端用来判断要不要藏掉桌面专属按钮。
  window.PIANKE_WEB_INFO = { token, connection: () => (source ? source.readyState : -1) };
})();
