const { contextBridge, ipcRenderer } = require('electron');

const invoke = name => async (...args) => {
  const reply = await ipcRenderer.invoke(`desk:${name}`, ...args);
  if (reply.error) throw new Error(reply.error);
  return reply.value;
};

const channels = [
  'list', 'collections', 'modelStatus', 'saveModelSettings', 'testModelConnection', 'onboardingStatus', 'saveOnboardingState', 'probeModels', 'importFiles', 'importBatch',
  'beginRecording', 'appendRecording', 'finishRecording', 'displaySources', 'selectDisplaySource',
  'burnSubtitles', 'pptxStatus', 'envStatus', 'exportPptx', 'visualPreview', 'exportInfographic', 'exportChart', 'exportAnim', 'createPhotoStory', 'pickImages', 'watchList', 'watchAdd', 'workspaceSettings', 'chooseDownloadDir', 'resetDownloadDir', 'chooseCookiesFile', 'clearCookiesFile', 'loginSiteCookies', 'watchRemove',
  'removeProject', 'probeOnline', 'importOnline', 'importOnlineBatch', 'downloadProjectMedia', 'importPodcast', 'importPdf', 'importTextProject', 'cancelOnline', 'update', 'generate', 'batchGenerate', 'subtitleCoverage', 'promptRules', 'speakerGroups', 'savePromptRules', 'promptPresets', 'savePromptPreset', 'deletePromptPreset', 'askFrame', 'summarizeFrames',
  'baiduStatus', 'baiduSaveApp', 'baiduAuthUrl', 'baiduAuthorize', 'baiduList', 'baiduImport', 'baiduCancel',
  'baiduQrStart', 'baiduQrPoll', 'baiduCookieLogin', 'baiduCookieLogout',
  'baiduShareOpen', 'baiduShareList', 'baiduShareImport', 'baiduShareCancel',
  'panCaptchaSubmit',
  'quarkStatus', 'quarkQrStart', 'quarkQrPoll', 'quarkCookieLogin', 'quarkCookieLogout',
  'quarkShareOpen', 'quarkShareList', 'quarkShareImport', 'quarkShareCancel', 'quarkCleanupTemp',
  'usageSummary', 'saveUsagePrices',
  'askProjects', 'agent', 'createPodcast', 'savePodcast', 'exportPodcast', 'cancelPodcast', 'generateLearning', 'updateFlashcard', 'jobList', 'jobRetry',
  'incrementalRecompute', 'dagStatus',
  'translate', 'setTranslationTrack', 'removeTranslationTrack', 'importSubtitleTrack', 'deleteCustomSummary', 'listVersions', 'diffVersion', 'restoreVersion', 'deleteVersion', 'transcribe', 'ocrSubtitles', 'translateVision', 'courseware', 'annotation', 'saveFrame', 'saveClip', 'exportAudio', 'saveComposed', 'setTranscribeOptions', 'pickWhisperDir',
  'productionOpen', 'productionCreate', 'productionSave', 'productionClone', 'productionSelect',
  'productionStart', 'productionJob', 'productionExport', 'exportFile', 'exportAllSubtitles', 'exportSubtitlesBatch', 'studioCompute', 'proofread', 'subtitleFile', 'composeProject', 'demo', 'exportList', 'exportOpen', 'tagList', 'tagRename', 'tagDelete', 'searchLibrary', 'setActiveProject', 'openCapture', 'mergeProjects', 'polishText', 'saveText', 'summarizeWeb',
  'webSearch', 'searchStatus', 'saveSearchSettings', 'deliveryStatus', 'saveDeliverySettings', 'deliverNote', 'openExternal', 'vaultStatus', 'vaultChoose', 'vaultClear', 'exportVault',
  'feedList', 'feedAdd', 'feedRemove', 'feedCheck',
  'imageStatus', 'saveImageSettings', 'generateImages', 'exportXhsCards', 'lanStatus'
];

contextBridge.exposeInMainWorld('desk', {
  ...Object.fromEntries(channels.map(name => [name, invoke(name)])),
  // A watched folder can add projects while the window is open.
  onProjects: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('desk:projects', listener);
    return () => ipcRenderer.removeListener('desk:projects', listener);
  },
  // 分批校对时主进程报进度，界面显示「第 3/12 批」。
  // 语音转字幕时主进程报进度，按钮上显示百分比。
  onTranscribeProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:transcribe-progress', listener);
    return () => ipcRenderer.removeListener('desk:transcribe-progress', listener);
  },
  onProofreadProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:proofread-progress', listener);
    return () => ipcRenderer.removeListener('desk:proofread-progress', listener);
  },
  onGenerateStream: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:generate-stream', listener);
    return () => ipcRenderer.removeListener('desk:generate-stream', listener);
  },
  onOnlineProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:online-progress', listener);
    return () => ipcRenderer.removeListener('desk:online-progress', listener);
  },
  onBaiduProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:baidu-progress', listener);
    return () => ipcRenderer.removeListener('desk:baidu-progress', listener);
  },
  onQuarkProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:quark-progress', listener);
    return () => ipcRenderer.removeListener('desk:quark-progress', listener);
  },
  onPanCaptcha: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('desk:pan-captcha', listener);
    return () => ipcRenderer.removeListener('desk:pan-captcha', listener);
  }
});
