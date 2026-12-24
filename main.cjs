const { app, BrowserWindow, dialog, ipcMain, protocol, session, safeStorage, desktopCapturer, shell, globalShortcut } = require('electron');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const { Readable } = require('node:stream');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { groupBySpeaker } = require('./speakers.cjs');
const { runAgent } = require('./agent.cjs');
const { captureKeyFrames: runCaptureKeyFrames } = require('./frame-picker.cjs');
const { describeKeyFrames } = require('./video-vision.cjs');
const versionHistory = require('./version-history.cjs');
const { dedupeOverview, ensureReadableParagraphs } = require('./content.cjs');
const { defaultPrompt, model, deepseekModel, decodeSubtitles, normalizeCue, parseSubtitles, subtitleText, markdown, generate, generateLong, generateChunked, ensureCodeBlocks, onUsage } = require('./content.cjs');
const { isProvider, isLocalBaseUrl } = require('./chat-api.cjs');
const { serveFileRange, DEFAULT_CHUNK_BYTES } = require('./media-stream.cjs');
const { importOnline, probeOnlineCollection, validateUrl, resolveCookieLoginTarget, formatNetscapeCookies } = require('./online.cjs');
const { importPodcastEpisode } = require('./podcast-import.cjs');
const { extractPdfDocument } = require('./pdf-import.cjs');
const baidu = require('./baidu.cjs');
const { validateMindMap } = require('./mindmap.cjs');
const { fetchWithDeepSeek } = require('./web-search.cjs');
const { generateChapters, generateMindMap, generateFlashcards , normalizeDifficulty } = require('./learning.cjs');
const { generateDeepNote } = require('./deep-note.cjs');
const { collectSlides } = require('./slides.cjs');
const { renderInfographic, renderChart, blocksFor } = require('./graphics.cjs');
const { renderMiniAnimation, srtFrom } = require('./anim.cjs');
const { splitNarration, secondsFor } = require('./photostory.cjs');
const { buildIndex, search: bm25Search } = require('./search.cjs');
const { fetchFeed, diffNew } = require('./feed.cjs');
const { SEED_PRESETS } = require('./presets.cjs');
const { generateImages } = require('./imagegen.cjs');
const { subtitleCoverage } = require('./quality.cjs');
const { generateArticle } = require('./article.cjs');
const { extractReadableText, assertPublicUrl, fetchWebText } = require('./webtext.cjs');
const { askCollection } = require('./collection.cjs');
const studio = require('./studio.cjs');
const { proofreadSubtitles } = require('./proofread.cjs');
const { createProjectDag, recomputeIncremental, ARTIFACT_NODES } = require('./incremental-dag.cjs');
const { migrateProjectTranslations, normalizeLangCode, resolveTranslationItems, upsertCustomSummary } = require('./tracks.cjs');
const { pptxStatusAsync, buildPptx } = require('./pptx.cjs');
const { createSystemHandlers } = require('./ipc/system-ipc.cjs');
const { createStudioHandlers } = require('./ipc/studio-ipc.cjs');
const { createAiHandlers, useMediaFile } = require('./ipc/ai-ipc.cjs');
const { createProjectHandlers } = require('./ipc/project-ipc.cjs');
const { createPanHandlers } = require('./ipc/pan-ipc.cjs');
const {
  MAX_PAN_BATCH_VIDEOS,
  collectPanEntriesRecursive,
  matchSubtitleForFile,
  applyFolderCollections
} = require('./ipc/pan-folder-utils.cjs');
const collectionTools = require('./collections.cjs');
const { generatePodcast, synthesizePodcast, normalizeSpeechVoice } = require('./podcast.cjs');
const { splitLocalNarration, throwIfVoiceCancelled } = require('./local-voice.cjs');
const { exportFrame } = require('./visual.cjs');
const { exportClip } = require('./clips.cjs');
const { burnSubtitles, burnStyle } = require('./burn.cjs');
const { extractAudio } = require('./media-tools.cjs');
const { createFolderWatcher, isMediaFile } = require('./watch.cjs');
const { createProduction } = require('./production.cjs');
const { createRecorder } = require('./recorder.cjs');
const { createCapturePermission } = require('./capture-permission.cjs');
const { createWebServer } = require('./web.cjs');
const webPolicy = require('./web-policy.cjs');

app.setName('Pianke');
protocol.registerSchemesAsPrivileged([
  { scheme: 'pianke-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }
]);
const page = pathToFileURL(path.join(__dirname, 'index.html')).href;
const mediaTypes = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', flv: 'video/x-flv', wmv: 'video/x-ms-wmv', ts: 'video/mp2t',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg'
};
const subtitleExtensions = ['srt', 'vtt'];
const extension = filename => path.extname(filename).slice(1).toLowerCase();
const jobs = new Set();
const environmentKeys = { openai: process.env.OPENAI_API_KEY?.trim(), deepseek: process.env.DEEPSEEK_API_KEY?.trim() };
let modelSettings = {};
let settingsPath;
let collectionsPath;
let collections = [];
let onlineController;
// 百度网盘：配置单独一个文件，密钥和令牌都过 safeStorage，和模型密钥一个待遇。
let baiduSettings = {};
let baiduSettingsPath;
let baiduController;
let production;
const productionJobs = new Map();
const podcastControllers = new Map();
let photoStoryController;
let recording;
let displaySourceId = null;
let notifyTimer;
let workspacePath;
let workspace = { watchFolders: [] };
const watchers = new Map();
let libraryPath;
let exportsPath;
let jobsPath;
const capturePagePath = path.join(__dirname, 'capture.html');
const capturePermission = createCapturePermission(pathToFileURL(capturePagePath).href);
let captureWin;
let loginWin;
let activeProjectId = '';
let projects;
let win;
// 局域网 Web 版：同一批通道能力，手机那边从 HTTP 进来。
const channelHandlers = new Map();
let webServer = null;
let lanTokenPath;

function providerSettings(provider) {
  // Old settings belong to OpenAI, including the encrypted key.
  return modelSettings.providers?.[provider] || (provider === 'openai' ? { model: modelSettings.model, encryptedKey: modelSettings.encryptedKey } : {});
}
function selectedProvider() {
  return modelSettings.provider || (modelSettings.model || modelSettings.encryptedKey || (environmentKeys.openai && !environmentKeys.deepseek) ? 'openai' : 'deepseek');
}
// 「兼容接口」的地址由用户填：http(s)、不带账号密码、最多 300 字。
function normalizeBaseUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text.length > 300 || /[\x00-\x1f\s]/.test(text)) throw new Error('接口地址无效。');
  let address;
  try { address = new URL(text); } catch { throw new Error('接口地址无效。'); }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') throw new Error('接口地址必须是 http 或 https。');
  if (address.username || address.password) throw new Error('接口地址不能带用户名或密码。');
  return text.replace(/\/+$/, '');
}
function currentModelSettings(provider = selectedProvider()) {
  if (!isProvider(provider)) throw new Error('模型服务无效。');
  const saved = providerSettings(provider);
  let savedKey = '';
  if (saved.encryptedKey && safeStorage.isEncryptionAvailable()) {
    try { savedKey = safeStorage.decryptString(Buffer.from(saved.encryptedKey, 'base64')); } catch { /* OS account may have changed. */ }
  }
  // 地址缺失或写坏都不在这里抛：启动时要能读到状态，真正发请求时再报清楚。
  let baseUrl = '';
  if (provider === 'compat') {
    try { baseUrl = normalizeBaseUrl(saved.baseUrl || ''); } catch { baseUrl = ''; }
  }
  const chosenModel = saved.model || (provider === 'deepseek' ? deepseekModel : provider === 'openai' ? model : '');
  return {
    provider,
    key: savedKey || environmentKeys[provider] || '',
    model: chosenModel,
    baseUrl,
    visionModel: provider === 'compat' ? String(saved.visionModel || '') : ''
  };
}
function customVisionSettings() {
  if (modelSettings.visionMode !== 'custom') return null;
  let baseUrl = '';
  try { baseUrl = normalizeBaseUrl(modelSettings.visionBaseUrl || ''); } catch { baseUrl = ''; }
  const visionModel = typeof modelSettings.visionModel === 'string' ? modelSettings.visionModel.trim() : '';
  let key = '';
  if (modelSettings.encryptedVisionKey && safeStorage.isEncryptionAvailable()) {
    try { key = safeStorage.decryptString(Buffer.from(modelSettings.encryptedVisionKey, 'base64')); } catch { key = ''; }
  }
  const local = isLocalBaseUrl(baseUrl);
  if (baseUrl && visionModel && (key || local)) {
    return { provider: 'compat', baseUrl, key, model: visionModel, visionModel };
  }
  return null;
}
// 画面问答 / 画面摘要 / 硬字幕识别用哪套设置：
// 启用了「独立视觉服务」就优先走它；否则若「兼容接口」里填了「视觉模型」就走兼容接口（文本仍可留在更快的 DeepSeek）；否则用当前模型服务。
function visionModelSettings() {
  const custom = customVisionSettings();
  if (custom) return custom;
  const compat = providerSettings('compat');
  if (compat.baseUrl && compat.visionModel && (compat.encryptedKey || isLocalBaseUrl(compat.baseUrl))) {
    try { return currentModelSettings('compat'); } catch { /* 地址写坏就退回当前服务 */ }
  }
  return currentModelSettings();
}
function modelStatus(provider = selectedProvider()) {
  const current = currentModelSettings(provider);
  const localCompat = provider === 'compat' && isLocalBaseUrl(current.baseUrl);
  const localReady = localCompat && Boolean(current.model);
  const visionMode = modelSettings.visionMode === 'custom' ? 'custom' : 'follow';
  let visionBaseUrl = '';
  try { visionBaseUrl = normalizeBaseUrl(modelSettings.visionBaseUrl || ''); } catch { visionBaseUrl = ''; }
  const visionServiceModel = typeof modelSettings.visionModel === 'string' ? modelSettings.visionModel.trim() : '';
  const visionIsLocal = isLocalBaseUrl(visionBaseUrl);
  const hasSavedVisionKey = Boolean(modelSettings.encryptedVisionKey);
  const visionConfigured = visionMode === 'custom'
    ? Boolean(customVisionSettings())
    : Boolean(current.key) || localReady;
  return { provider, configured: Boolean(current.key) || localReady, model: current.model,
    baseUrl: current.baseUrl,
    visionModel: provider === 'compat' ? current.visionModel : (visionMode === 'custom' ? visionServiceModel : ''),
    isLocal: localCompat,
    hasSavedKey: Boolean(providerSettings(provider).encryptedKey), environmentKey: Boolean(environmentKeys[provider]),
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    visionMode, visionBaseUrl, visionServiceModel, visionIsLocal, hasSavedVisionKey, visionConfigured };
}
function saveModelSettings(input, options) {
  if (options?.onlyIfUnconfigured) {
    const status = modelStatus();
    if (status.configured) return status;
  }
  if (!input || typeof input.model !== 'string' || typeof input.key !== 'string' || !isProvider(input.provider)) throw new Error('模型设置无效。');
  const name = input.model.trim();
  const key = input.key.trim();
  const baseUrl = normalizeBaseUrl(input.baseUrl || '');
  const visionModel = typeof input.visionModel === 'string' ? input.visionModel.trim() : '';
  if (name.length > 200 || /[\x00-\x1f]/.test(name)) throw new Error('模型名称无效。');
  if (visionModel.length > 200 || /[\x00-\x1f]/.test(visionModel)) throw new Error('视觉模型名称无效。');
  if (input.provider === 'compat' && !baseUrl) throw new Error('兼容接口需要填写接口地址，例如 https://api.siliconflow.cn/v1。');
  if (input.provider === 'compat' && !name) throw new Error('兼容接口需要填写模型名称。');
  if (key.length > 4096 || /[\x00-\x1f]/.test(key)) throw new Error('API 密钥无效。');
  if (key && !safeStorage.isEncryptionAvailable()) throw new Error('系统密钥加密不可用，无法保存 API 密钥。');

  const hasVisionMode = input.visionMode !== undefined;
  if (hasVisionMode && input.visionMode !== 'follow' && input.visionMode !== 'custom') {
    throw new Error('视觉服务模式无效。');
  }
  const nextVisionMode = hasVisionMode ? input.visionMode : (modelSettings.visionMode === 'custom' ? 'custom' : 'follow');
  let nextVisionBaseUrl = typeof modelSettings.visionBaseUrl === 'string' ? modelSettings.visionBaseUrl : '';
  let nextVisionModel = typeof modelSettings.visionModel === 'string' ? modelSettings.visionModel : '';
  let nextEncryptedVisionKey = modelSettings.encryptedVisionKey;

  if (hasVisionMode) {
    const rawVisionBase = typeof input.visionBaseUrl === 'string' ? input.visionBaseUrl : '';
    const rawVisionModelSource = nextVisionMode === 'custom' ? (input.visionServiceModel ?? input.visionModel) : input.visionServiceModel;
    const rawVisionModel = typeof rawVisionModelSource === 'string' ? rawVisionModelSource.trim() : '';
    const rawVisionKey = typeof input.visionKey === 'string' ? input.visionKey.trim() : '';
    if (rawVisionModel.length > 200 || /[\x00-\x1f]/.test(rawVisionModel)) throw new Error('视觉模型名称无效。');
    if (rawVisionKey.length > 4096 || /[\x00-\x1f]/.test(rawVisionKey)) throw new Error('视觉 API 密钥无效。');
    if (rawVisionKey && !safeStorage.isEncryptionAvailable()) throw new Error('系统密钥加密不可用，无法保存视觉 API 密钥。');
    if (nextVisionMode === 'custom') {
      nextVisionBaseUrl = normalizeBaseUrl(rawVisionBase);
      if (!nextVisionBaseUrl) throw new Error('独立视觉服务需要填写接口地址，例如 https://api.siliconflow.cn/v1。');
      if (!rawVisionModel) throw new Error('独立视觉服务需要填写视觉模型名称。');
      nextVisionModel = rawVisionModel;
    } else {
      if (rawVisionBase.trim()) nextVisionBaseUrl = normalizeBaseUrl(rawVisionBase);
      if (rawVisionModel) nextVisionModel = rawVisionModel;
    }
    if (input.clearVisionKey) nextEncryptedVisionKey = undefined;
    if (rawVisionKey) nextEncryptedVisionKey = safeStorage.encryptString(rawVisionKey).toString('base64');
  }

  const providers = { openai: { ...providerSettings('openai') }, deepseek: { ...providerSettings('deepseek') }, compat: { ...providerSettings('compat') } };
  providers[input.provider].model = name;
  if (input.provider === 'compat') {
    providers.compat.baseUrl = baseUrl;
    if (visionModel) providers.compat.visionModel = visionModel;
    else delete providers.compat.visionModel;
  }
  if (input.clearKey) delete providers[input.provider].encryptedKey;
  if (key) providers[input.provider].encryptedKey = safeStorage.encryptString(key).toString('base64');
  const next = { provider: input.provider, providers };
  if (nextVisionMode === 'custom' || hasVisionMode) next.visionMode = nextVisionMode;
  if (nextVisionBaseUrl) next.visionBaseUrl = nextVisionBaseUrl;
  if (nextVisionModel) next.visionModel = nextVisionModel;
  if (nextEncryptedVisionKey) next.encryptedVisionKey = nextEncryptedVisionKey;
  const tmp = settingsPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, settingsPath);
  modelSettings = next;
  return modelStatus();
}
function resolveProbeModelInput(input) {
  const next = input && typeof input === 'object' ? { ...input } : {};
  if (!next.key && next.useSavedVisionKey && modelSettings.encryptedVisionKey && safeStorage.isEncryptionAvailable()) {
    try {
      const requested = normalizeBaseUrl(next.baseUrl || '');
      const saved = normalizeBaseUrl(modelSettings.visionBaseUrl || '');
      if (requested && saved && requested === saved) {
        next.key = safeStorage.decryptString(Buffer.from(modelSettings.encryptedVisionKey, 'base64'));
      }
    } catch { /* 地址或解密异常时保持无密钥探测 */ }
  }
  return next;
}
function sameEndpointOrigin(a, b) {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin;
  } catch {
    return false;
  }
}
function resolveTestModelInput(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const target = raw.target === 'vision' ? 'vision' : 'text';
  if (raw.useSavedOnly) {
    const effective = target === 'vision' ? visionModelSettings() : currentModelSettings();
    return {
      target,
      provider: effective.provider,
      baseUrl: effective.baseUrl || '',
      model: target === 'vision' ? (effective.visionModel || effective.model || '') : (effective.model || ''),
      key: effective.key || ''
    };
  }
  if (target === 'vision') {
    const visionMode = raw.visionMode === 'custom' ? 'custom' : 'follow';
    if (visionMode === 'custom') {
      const requestedBase = typeof raw.visionBaseUrl === 'string' ? raw.visionBaseUrl.trim() : '';
      let key = typeof raw.visionKey === 'string' ? raw.visionKey.trim() : '';
      if (!key && !raw.clearVisionKey && modelSettings.encryptedVisionKey && safeStorage.isEncryptionAvailable()) {
        try {
          const reqNorm = normalizeBaseUrl(requestedBase);
          const savedNorm = normalizeBaseUrl(modelSettings.visionBaseUrl || '');
          if (reqNorm && savedNorm && sameEndpointOrigin(reqNorm, savedNorm)) {
            key = safeStorage.decryptString(Buffer.from(modelSettings.encryptedVisionKey, 'base64'));
          }
        } catch { /* 地址不匹配或解密失败时不注入旧密钥 */ }
      }
      return {
        target: 'vision',
        provider: 'compat',
        baseUrl: requestedBase,
        model: typeof raw.visionServiceModel === 'string' ? raw.visionServiceModel.trim() : '',
        key
      };
    }
    // 跟随模式：若选了兼容接口并填了视觉模型，用兼容接口；否则沿用文本服务（或已配置的兼容视觉模型）
    const provider = isProvider(raw.provider) ? raw.provider : selectedProvider();
    const saved = currentModelSettings(provider);
    const requestedBase = provider === 'compat'
      ? (typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : saved.baseUrl)
      : '';
    let key = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!key && !raw.clearKey) {
      if (provider !== 'compat') {
        key = saved.key || '';
      } else if (requestedBase && saved.baseUrl && sameEndpointOrigin(requestedBase, saved.baseUrl)) {
        key = saved.key || '';
      }
    }
    const visionModel = provider === 'compat'
      ? ((typeof raw.visionModel === 'string' && raw.visionModel.trim()) || (typeof raw.model === 'string' && raw.model.trim()) || saved.visionModel || saved.model)
      : ((typeof raw.model === 'string' && raw.model.trim()) || saved.model);
    return { target: 'vision', provider, baseUrl: requestedBase, model: visionModel, key };
  }

  const provider = isProvider(raw.provider) ? raw.provider : selectedProvider();
  const saved = currentModelSettings(provider);
  const requestedBase = provider === 'compat'
    ? (typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : saved.baseUrl)
    : '';
  let key = typeof raw.key === 'string' ? raw.key.trim() : '';
  if (!key && !raw.clearKey) {
    if (provider !== 'compat') {
      key = saved.key || '';
    } else if (requestedBase && saved.baseUrl && sameEndpointOrigin(requestedBase, saved.baseUrl)) {
      key = saved.key || '';
    }
  }
  const modelName = (typeof raw.model === 'string' && raw.model.trim()) || saved.model;
  return { target: 'text', provider, baseUrl: requestedBase, model: modelName, key };
}

let projectsById = new Map();

function rebuildProjectIndex(list) {
  projectsById = new Map((list || []).map(entry => [entry.id, entry]));
}

function findProject(id) {
  const project = projectsById.get(id) || projects.find(entry => entry.id === id);
  if (!project) throw new Error('找不到这个项目。');
  return project;
}

function present(rawProject) {
  const migrated = rawProject?.translations ? rawProject : migrateProjectTranslations(rawProject);
  const { mediaPath, mediaRevision, bundledMedia, studioPack, studioEpisode, podcastAudioPath, podcastAudioRevision, ...project } = migrated;
  const revision = mediaRevision ? `?v=${mediaRevision}` : '';
  const podcastAudio = podcastAudioPath ? `pianke-media://podcast/${project.id}?v=${podcastAudioRevision || ''}` : null;
  return { ...project, media: mediaPath ? `pianke-media://library/${project.id}${revision}` : null, podcastAudio };
}

// 全库检索的索引缓存：每改一次库就换一个版本号，搜索时只在版本变了才重建索引。
let libraryRevision = 0;
let searchIndexCache = null;
const projectDags = new Map();
const projectDagMeta = new Map();

function ensureProjectDag(project) {
  if (!project || !project.id) return null;
  let dag = projectDags.get(project.id);
  if (!dag) {
    dag = createProjectDag(project);
    projectDags.set(project.id, dag);
    projectDagMeta.set(project.id, { pendingDirtySegments: new Set(), pendingSeeds: new Set() });
    return dag;
  }
  if (!projectDagMeta.has(project.id)) {
    projectDagMeta.set(project.id, { pendingDirtySegments: new Set(), pendingSeeds: new Set() });
  }
  return dag;
}

function syncProjectDag(project) {
  if (!project || !project.id) return null;
  if (!projectDags.has(project.id)) {
    const prev = projects.find(entry => entry.id === project.id);
    if (!prev) {
      ensureProjectDag(project);
      return null;
    }
    ensureProjectDag(prev);
  }
  const dag = ensureProjectDag(project);
  const meta = projectDagMeta.get(project.id);
  const prevSnap = dag.snapshot;
  const diff = dag.applyProjectChange(project);
  if (diff.changeKind === 'chapter_resplit') dag.markClean(['chapters']);
  else if (diff.changeKind === 'notes_update') dag.markClean(['notes']);
  else if (diff.changeKind === 'frame_update') dag.markClean(['frames']);
  if (diff.dirtySegmentIds?.size) {
    for (const segId of diff.dirtySegmentIds) meta.pendingDirtySegments.add(segId);
  }
  if (diff.changedSeeds?.length) {
    for (const seed of diff.changedSeeds) meta.pendingSeeds.add(seed);
  }
  const nextSnap = dag.updateSnapshot(project);
  for (const key of ['deepNote', 'article', 'mindMap', 'flashcards', 'translation', 'visualSummary', 'answers']) {
    if (prevSnap.artifactDigests?.[key] !== nextSnap.artifactDigests?.[key] && !diff.changedSeeds?.length) {
      dag.markClean([key]);
    }
  }
  return diff;
}

function getProjectDagStatus(id) {
  const project = findProject(id);
  const dag = ensureProjectDag(project);
  const meta = projectDagMeta.get(project.id);
  const dirtyNodes = [...dag.dirty].filter(node => ARTIFACT_NODES.includes(node));
  return {
    id: project.id,
    dirtyNodes,
    dirtyCount: dirtyNodes.length,
    cleanCount: Math.max(0, ARTIFACT_NODES.length - dirtyNodes.length),
    dirtySegmentIds: meta ? [...meta.pendingDirtySegments] : []
  };
}

function requireConfiguredModelSettings() {
  const settings = currentModelSettings();
  const localCompat = settings.provider === 'compat' && isLocalBaseUrl(settings.baseUrl);
  if (!settings.key && !localCompat) throw new Error('请在模型设置中配置 API 密钥。');
  return settings;
}

async function recomputeProjectIncremental(id, opts = {}) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
  const dag = ensureProjectDag(project);
  const meta = projectDagMeta.get(project.id);
  const requestedNodes = Array.isArray(opts?.nodes) ? new Set(opts.nodes) : null;
  const wantsNode = (node, exists) => (requestedNodes ? requestedNodes.has(node) : exists);

  const executors = {
    searchIndex: () => {
      rebuildProjectIndex(projects);
      return {};
    },
    citations: () => ({})
  };

  if (wantsNode('frames', Boolean(project.mediaPath && project.notes?.frames?.length && typeof project.notes?.text === 'string'))) {
    executors.frames = async ({ project: cur }) => {
      if (!cur.mediaPath || !cur.notes?.text) return {};
      try {
        const captured = await captureKeyFrames(cur, cur.notes.text);
        if (captured?.frames?.length) {
          return { notes: { ...cur.notes, frames: captured.frames, text: String(captured.text || cur.notes.text).trim() } };
        }
      } catch { /* 抽帧失败不阻断其余增量重算 */ }
      return {};
    };
  }

  if (wantsNode('chapters', Boolean(project.learning?.chapters?.length))) {
    executors.chapters = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateChapters({
        segments: cur.segments,
        prompt: cur.prompt,
        notes: cur.notes && typeof cur.notes.text === 'string' ? cur.notes.text : ''
      }, settings);
      return { learning: { ...cur.learning, ...res } };
    };
  }

  if (wantsNode('deepNote', Boolean(project.learning?.deepNote?.sections?.length))) {
    executors.deepNote = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateDeepNote({
        segments: cur.segments,
        prompt: cur.prompt,
        notes: cur.notes && typeof cur.notes.text === 'string' ? cur.notes.text : ''
      }, settings);
      return { learning: { ...cur.learning, ...res } };
    };
  }

  if (wantsNode('article', Boolean(project.learning?.article))) {
    executors.article = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateArticle({
        segments: cur.segments,
        prompt: cur.prompt,
        notes: cur.notes && typeof cur.notes.text === 'string' ? cur.notes.text : ''
      }, settings);
      return { learning: { ...cur.learning, ...res } };
    };
  }

  if (wantsNode('mindMap', Boolean(project.learning?.mindMap))) {
    executors.mindMap = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateMindMap({
        segments: cur.segments,
        prompt: cur.prompt,
        notes: cur.notes && typeof cur.notes.text === 'string' ? cur.notes.text : ''
      }, settings);
      return { learning: { ...cur.learning, ...res } };
    };
  }

  if (wantsNode('flashcards', Boolean(project.learning?.flashcards?.length))) {
    executors.flashcards = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateFlashcards({
        segments: cur.segments,
        prompt: cur.prompt,
        notes: cur.notes && typeof cur.notes.text === 'string' ? cur.notes.text : ''
      }, settings);
      return { learning: { ...cur.learning, ...res } };
    };
  }

  if (wantsNode('notes', Boolean(project.notes?.text))) {
    executors.notes = async ({ project: cur }) => {
      const settings = requireConfiguredModelSettings();
      const res = await generateOnceWithRetry({
        segments: cur.segments,
        prompt: cur.prompt || defaultPrompt(),
        thinkingEffort: 'low'
      }, settings);
      return { notes: cur.notes?.frames?.length ? { ...res, frames: cur.notes.frames } : res };
    };
  }

  const explicitSeeds = Array.isArray(opts?.changedSeeds) && opts.changedSeeds.length ? opts.changedSeeds : null;
  const pendingSeeds = explicitSeeds || (meta ? [...meta.pendingSeeds] : []);
  const pendingSegments = opts?.dirtySegmentIds
    ? new Set(opts.dirtySegmentIds)
    : (meta ? new Set(meta.pendingDirtySegments) : new Set());
  const hasQueuedDirty = Boolean(explicitSeeds || dag.dirty.size > 0);
  if (hasQueuedDirty && !pendingSeeds.length && dag.dirtyReasons?.size) {
    for (const reasons of dag.dirtyReasons.values()) {
      for (const seed of reasons) pendingSeeds.push(seed);
    }
  }

  jobs.add(id);
  try {
    const result = await recomputeIncremental(dag, project, executors, hasQueuedDirty
      ? {
          changedSeeds: [...new Set(pendingSeeds)],
          dirtySegmentIds: pendingSegments,
          skipSourceChecks: opts?.skipSourceChecks !== undefined ? Boolean(opts.skipSourceChecks) : true
        }
      : {});
    if (meta) {
      meta.pendingDirtySegments.clear();
      meta.pendingSeeds.clear();
    }
    const saved = result.executed.length > 0 ? put(result.project) : present(result.project);
    dag.markClean(ARTIFACT_NODES);
    dag.updateSnapshot(result.project);
    return {
      skippedNodes: result.skipped.map(item => item.node),
      recomputedNodes: result.executed.map(item => item.node),
      skippedSubitems: Math.max(0, (result.metrics?.totalSubitems || 0) - (result.metrics?.recomputedSubitems || 0)),
      recomputedSubitems: result.metrics?.recomputedSubitems || 0,
      metrics: result.metrics,
      dirtyOrder: result.dirtyOrder,
      cleanNodes: result.cleanNodes,
      skipped: result.skipped,
      executed: result.executed,
      project: saved
    };
  } finally {
    jobs.delete(id);
  }
}

function save(next) {
  const tmp = libraryPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, libraryPath);
  projects = next;
  rebuildProjectIndex(next);
  libraryRevision += 1;
}

function put(project) {
  syncProjectDag(project);
  const next = projects.some(entry => entry.id === project.id)
    ? projects.map(entry => entry.id === project.id ? project : entry)
    : [project, ...projects];
  save(next);
  return present(project);
}

async function protectMediaFiles(destination, options = {}) {
  const output = path.resolve(destination);
  const target = await fs.promises.stat(output).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  for (const project of projects) {
    const guarded = [];
    if (project.mediaPath) guarded.push([path.resolve(project.mediaPath), '原始媒体文件']);
    // Re-synthesising a project's own podcast audio may replace it; any other
    // project's generated audio is user data and must survive.
    if (project.podcastAudioPath && project.id !== options.allowPodcastProjectId) {
      guarded.push([path.resolve(project.podcastAudioPath), '双人讲解音频']);
    }
    for (const [source, label] of guarded) {
      if (source.toLowerCase() === output.toLowerCase()) throw new Error(`保存位置不能覆盖项目中的${label}。`);
      if (!target) continue;
      const stat = await fs.promises.stat(source).catch(() => null);
      if (stat && stat.ino && target.ino && stat.dev === target.dev && stat.ino === target.ino) {
        throw new Error(`保存位置不能覆盖项目中的${label}。`);
      }
    }
  }
}

function saveWorkspace(next) {
  if (next.exportDir !== undefined && next.exportDir !== '') validateExportDir(next.exportDir);
  const temporary = workspacePath + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, workspacePath);
  workspace = next;
  return workspace;
}

// ===== 用量记账 =====
// 每次模型调用后记一笔真实 token。写盘防抖 2 秒：分段生成一分钟能打十几次调用，
// 每次都整份 workspace 落盘会把主进程拖慢。
const USAGE_RECENT_LIMIT = 200;
let usageFlushTimer = null;
let usageFlushPending = false;

function monthKey(at = Date.now()) {
  const date = new Date(at);
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
}

function emptyUsageBucket() {
  return { input: 0, output: 0, calls: 0 };
}

// 从 workspace 读出累计结构，坏数据一律当空处理——记账坏了不能连累生成。
function usageBook() {
  const raw = workspace.usage && typeof workspace.usage === 'object' ? workspace.usage : {};
  const prices = {
    input: Number(raw.prices?.input) >= 0 ? Number(raw.prices.input) : 0,
    output: Number(raw.prices?.output) >= 0 ? Number(raw.prices.output) : 0,
    currency: typeof raw.prices?.currency === 'string' && raw.prices.currency ? raw.prices.currency : 'CNY'
  };
  const months = raw.months && typeof raw.months === 'object' ? raw.months : {};
  const models = raw.models && typeof raw.models === 'object' ? raw.models : {};
  const recent = Array.isArray(raw.recent) ? raw.recent.filter(item => item && typeof item === 'object').slice(0, USAGE_RECENT_LIMIT) : [];
  return { prices, months, models, recent };
}

function recordUsage(entry) {
  if (!entry || typeof entry !== 'object') return;
  const input = Math.max(0, Math.round(Number(entry.input) || 0));
  const output = Math.max(0, Math.round(Number(entry.output) || 0));
  if (!input && !output) return;
  const book = usageBook();
  const at = Number(entry.at) || Date.now();
  const month = monthKey(at);
  const bucket = { ...emptyUsageBucket(), ...(book.months[month] || {}) };
  bucket.input += input;
  bucket.output += output;
  bucket.calls += 1;
  book.months[month] = bucket;
  const modelKey = String(entry.model || 'unknown').slice(0, 80);
  const modelBucket = { ...emptyUsageBucket(), ...(book.models[modelKey] || {}) };
  modelBucket.input += input;
  modelBucket.output += output;
  modelBucket.calls += 1;
  book.models[modelKey] = modelBucket;
  book.recent = [{ at, model: modelKey, provider: String(entry.provider || ''), input, output }, ...book.recent].slice(0, USAGE_RECENT_LIMIT);
  saveWorkspaceQuietly({ ...workspace, usage: book });
}

function saveWorkspaceQuietly(next) {
  workspace = next;
  usageFlushPending = true;
  if (usageFlushTimer) return;
  usageFlushTimer = setTimeout(() => {
    usageFlushTimer = null;
    if (!usageFlushPending) return;
    usageFlushPending = false;
    try { saveWorkspace(workspace); } catch { /* 磁盘满了也不该打断生成 */ }
  }, 2000);
}

// 金额只在用户填了单价之后才算，并且明确标"估算"。
// 不内置价格表：各家调价、还有缓存命中价，写死一个数字等于给用户一个假账单。
function usageSummary() {
  const book = usageBook();
  const nowMonth = monthKey();
  const month = { ...emptyUsageBucket(), ...(book.months[nowMonth] || {}) };
  const all = Object.values(book.months).reduce((sum, bucket) => ({
    input: sum.input + (Number(bucket?.input) || 0),
    output: sum.output + (Number(bucket?.output) || 0),
    calls: sum.calls + (Number(bucket?.calls) || 0)
  }), emptyUsageBucket());
  const estimate = (bucket) => {
    if (!book.prices.input && !book.prices.output) return null;
    return (bucket.input / 1e6) * book.prices.input + (bucket.output / 1e6) * book.prices.output;
  };
  const models = Object.entries(book.models)
    .map(([name, bucket]) => ({
      model: name,
      input: Number(bucket?.input) || 0,
      output: Number(bucket?.output) || 0,
      calls: Number(bucket?.calls) || 0,
      estimate: estimate(bucket)
    }))
    .sort((left, right) => (right.input + right.output) - (left.input + left.output));
  return {
    monthKey: nowMonth,
    thisMonth: month,
    all,
    models,
    recent: book.recent,
    prices: book.prices,
    monthEstimate: estimate(month),
    allEstimate: estimate(all)
  };
}

function saveUsagePrices(input) {
  const price = value => {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0 || number > 100000) throw new Error('单价要填 0 以上的数字（单位：元 / 百万 token）。');
    return number;
  };
  const book = usageBook();
  book.prices = { input: price(input?.input), output: price(input?.output), currency: 'CNY' };
  usageFlushPending = false;
  if (usageFlushTimer) { clearTimeout(usageFlushTimer); usageFlushTimer = null; }
  saveWorkspace({ ...workspace, usage: book });
  return usageSummary();
}

function notifyProjects() {
  // 只在真的有人订阅时才排定时器：桌面窗口或手机那边任一个连着都算。
  if (notifyTimer) return;
  const desktopLive = Boolean(win) && !win.isDestroyed();
  if (!desktopLive && !webServer) return;
  // One burst of imports must not turn into one full refresh each.
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send('desk:projects');
    webServer?.broadcast('projects', null);
  }, 250);
}

function importWatchedFile(file) {
  const resolved = path.resolve(file);
  if (projects.some(project => project.mediaPath && path.resolve(project.mediaPath).toLowerCase() === resolved.toLowerCase())) return false;
  put({ id: randomUUID(), title: path.parse(resolved).name, mediaPath: resolved, mediaRevision: randomUUID(),
    prompt: defaultPrompt, segments: [], notes: null, answers: [] });
  notifyProjects();
  return true;
}

function watchState() {
  return workspace.watchFolders.map(folder => ({ folder, active: watchers.has(folder), exists: fs.existsSync(folder) }));
}

function watchFolder(folder) {
  if (watchers.has(folder)) return;
  try {
    watchers.set(folder, createFolderWatcher(folder, {
      onFile: file => importWatchedFile(file),
      onError: () => {
        // A vanished folder or a broken handle must not keep claiming to watch.
        watchers.get(folder)?.close();
        watchers.delete(folder);
      }
    }));
  } catch { /* The folder may have been removed; watchState reports it. */ }
}

async function watchAdd() {
  const picked = await dialog.showOpenDialog(win, {
    title: '选择要监控的文件夹', properties: ['openDirectory', 'createDirectory']
  });
  if (picked.canceled || !picked.filePaths.length) return watchState();
  const folder = path.resolve(picked.filePaths[0]);
  if (!workspace.watchFolders.includes(folder)) saveWorkspace({ ...workspace, watchFolders: [...workspace.watchFolders, folder] });
  watchFolder(folder);
  let names = [];
  try { names = await fs.promises.readdir(folder); } catch { names = []; }
  const added = [];
  for (const name of names) {
    if (!isMediaFile(name)) continue;
    const file = path.join(folder, name);
    // Half-copied files and directories with a media name are not importable yet.
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat || !stat.isFile() || !stat.size) continue;
    if (projects.some(project => project.mediaPath && path.resolve(project.mediaPath).toLowerCase() === file.toLowerCase())) continue;
    added.push({ id: randomUUID(), title: path.parse(file).name, mediaPath: file, mediaRevision: randomUUID(),
      prompt: defaultPrompt, segments: [], notes: null, answers: [] });
  }
  if (added.length) {
    save([...added, ...projects]);
    notifyProjects();
  }
  return watchState();
}

function watchRemove(folder) {
  if (typeof folder !== 'string' || !folder.trim()) throw new Error('监控目录无效。');
  const resolved = path.resolve(folder.trim());
  watchers.get(resolved)?.close();
  watchers.delete(resolved);
  saveWorkspace({ ...workspace, watchFolders: workspace.watchFolders.filter(item => path.resolve(item) !== resolved) });
  return watchState();
}

function saveCollections(next) {
  const temporary = collectionsPath + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, collectionsPath);
  collections = next;
  return collections;
}

async function modifyCollections(input) {
  if (!input || typeof input !== 'object') throw new Error('合集操作无效。');
  let next = collections;
  if (input.action === 'create') next = collectionTools.createCollection(next, { id: randomUUID(), name: input.name });
  else if (input.action === 'rename') next = collectionTools.renameCollection(next, input.id, input.name);
  else if (input.action === 'delete') {
    const collection = collections.find(item => item.id === input.id);
    if (!collection) throw new Error('合集不存在。');
    const answer = await dialog.showMessageBox(win, {
      type: 'warning', title: '删除合集', message: `删除合集“${collection.name}”？`,
      detail: '合集内的项目会保留。', buttons: ['取消', '删除合集'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) return collections;
    next = collectionTools.deleteCollection(collections, input.id);
  } else if (input.action === 'assign') {
    findProject(input.projectId);
    if (!Array.isArray(input.collectionIds) || input.collectionIds.some(id => !collections.some(item => item.id === id))) throw new Error('合集列表无效。');
    const chosen = new Set(input.collectionIds);
    for (const collection of collections) {
      const has = collection.projectIds.includes(input.projectId);
      if (chosen.has(collection.id) && !has) next = collectionTools.addProject(next, collection.id, input.projectId);
      if (!chosen.has(collection.id) && has) next = collectionTools.removeProject(next, collection.id, input.projectId);
    }
  } else throw new Error('不支持该合集操作。');
  return saveCollections(next);
}

function sample() {
  const existing = projects.find(project => project.id === 'demo');
  if (existing) return present(existing);
  const segments = parseSubtitles(fs.readFileSync(path.join(__dirname, 'demo', 'demo.srt'), 'utf8'));
  return put({
    id: 'demo', title: '如何照顾盆栽', mediaPath: path.join(__dirname, 'demo', 'demo.mp4'), bundledMedia: true,
    prompt: defaultPrompt, segments, notes: {
      text: '盆栽适合放在明亮、没有强烈直射光的位置。浇水前先检查表土，每个月检查一次叶片并清理枯叶。',
      citations: segments.slice(1, 4).map(segment => segment.id)
    }, answers: []
  });
}

function validateSegments(input, project) {
  // 字幕工作室允许拆分、合并、删除句子，所以这里不再要求条数与原来一致，
  // 只要求编号唯一、时间合法、每句都有字。
  if (!Array.isArray(input) || !input.length) throw new Error('字幕数据不完整。');
  if (input.length > 20000) throw new Error('一次保存的字幕太多了。');
  const seen = new Set();
  return input.map(({ id, start, end, text, marked }, index) => {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
      throw new Error('第 ' + (index + 1) + ' 句的编号无效。');
    }
    seen.add(id);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 ||
      typeof text !== 'string' || !text.trim() || text.length > 50000) {
      throw new Error('字幕时间或文字不合法。');
    }
    const from = Math.round(start * 1000) / 1000;
    const until = Math.round(end * 1000) / 1000;
    if (until <= from || until >= 3600000) throw new Error('字幕起止时间至少应相差 1 毫秒，且须小于 1000 小时。');
    return { id, start: from, end: until, text: normalizeCue(text), marked: Boolean(marked) };
  }).sort((a, b) => a.start - b.start);
}

async function importFiles(id) {
  const picked = await dialog.showOpenDialog(win, {
    title: '导入视频、音频、字幕或 PDF', properties: ['openFile', 'multiSelections'],
    filters: [{ name: '媒体、字幕和 PDF', extensions: [...Object.keys(mediaTypes), ...subtitleExtensions, 'pdf'] }]
  });
  if (picked.canceled) return null;
  const files = picked.filePaths;
  const pdfs = files.filter(file => extension(file) === 'pdf');
  if (pdfs.length) {
    if (files.length > 1 || id) throw new Error('PDF 文档请单独作为新项目导入。');
    return importPdfProject({ filePath: pdfs[0] });
  }
  const media = files.filter(file => Object.hasOwn(mediaTypes, extension(file)));
  const subtitles = files.filter(file => subtitleExtensions.includes(extension(file)));
  if (media.length > 1 || subtitles.length > 1 || media.length + subtitles.length !== files.length || !files.length) {
    throw new Error('每个项目可选择一份媒体和一份字幕。');
  }
  const project = id ? findProject(id) : {
    id: randomUUID(), title: path.parse(media[0] || subtitles[0]).name, mediaPath: null,
    prompt: defaultPrompt, segments: [], notes: null, answers: []
  };
  if (jobs.has(project.id)) throw new Error('这个项目正在生成，请稍后导入。');
  const updated = { ...project };
  if (media[0]) {
    updated.mediaPath = media[0];
    updated.mediaRevision = randomUUID();
    updated.bundledMedia = false;
  }
  if (subtitles[0]) {
    if (fs.statSync(subtitles[0]).size > 10 * 1024 * 1024) throw new Error('请选择 10 MB 以下的字幕文件。');
    updated.segments = parseSubtitles(decodeSubtitles(fs.readFileSync(subtitles[0])));
    updated.notes = null;
    updated.answers = [];
    updated.learning = {};
    updated.translation = null;
    updated.translations = {};
    updated.activeTranslationLang = '';
  }
  return put(updated);
}

async function importBatch() {
  const picked = await dialog.showOpenDialog(win, {
    title: '批量导入视频或音频', properties: ['openFile', 'multiSelections'],
    filters: [{ name: '视频和音频', extensions: Object.keys(mediaTypes) }]
  });
  if (picked.canceled) return [];
  if (!picked.filePaths.length || picked.filePaths.some(file => !Object.hasOwn(mediaTypes, extension(file)))) {
    throw new Error('请选择视频或音频文件。');
  }
  const added = picked.filePaths.map(file => ({
    id: randomUUID(), title: path.parse(file).name, mediaPath: file, mediaRevision: randomUUID(),
    prompt: defaultPrompt, segments: [], notes: null, answers: []
  }));
  save([...added, ...projects]);
  return added.map(present);
}

async function beginRecording(kind) {
  if (recording) throw new Error('已有录制正在进行。');
  if (!['audio', 'camera', 'screen'].includes(kind)) throw new Error('不支持这种录制方式。');
  const recorder = createRecorder(path.join(app.getPath('userData'), 'recordings'));
  const session = { kind, recorder, starting: true };
  recording = session;
  try {
    await recorder.start();
  } catch (error) {
    if (recording === session) recording = null;
    throw error;
  }
  if (recording !== session) {
    // The window closed or the app quit while the recorder was opening.
    await recorder.cancel().catch(() => {});
    throw new Error('录制已取消。');
  }
  session.starting = false;
  return true;
}

async function displaySources() {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
  return sources.map(source => ({ id: source.id, name: source.name, screen: source.id.startsWith('screen:') }));
}

function selectDisplaySource(id) {
  if (typeof id !== 'string' || !id) throw new Error('请选择要录制的屏幕或窗口。');
  displaySourceId = id;
  return true;
}

async function appendRecording(chunk) {
  if (!recording || recording.starting) throw new Error('录制尚未开始。');
  return recording.recorder.append(chunk);
}

async function finishRecording(cancel) {
  const current = recording;
  if (!current || current.starting) throw new Error('没有正在进行的录制。');
  if (current.finishing) throw new Error('录制正在保存。');
  current.finishing = true;
  try {
    if (cancel) { await current.recorder.cancel(); return null; }
    const file = await current.recorder.finish();
    const stat = await fs.promises.stat(file);
    if (!stat.size) {
      await fs.promises.unlink(file).catch(() => {});
      throw new Error('录制内容为空，请重试。');
    }
    return put({ id: randomUUID(), title: current.kind === 'audio' ? '录音' : current.kind === 'camera' ? '摄像录制' : '屏幕录制',
      mediaPath: file, mediaRevision: randomUUID(), prompt: defaultPrompt, segments: [], notes: null, answers: [] });
  } finally { if (recording === current) recording = null; }
}

// Closing the window, crashing the renderer or quitting must not leave the
// recorder locked for the rest of the session.
async function abortRecording() {
  const current = recording;
  if (!current || current.finishing) return false;
  recording = null;
  try { await current.recorder.cancel(); } catch { /* Starting or already finished. */ }
  return true;
}

// Partial recordings from an interrupted session are never referenced by a
// project, so they can be removed once the library is loaded.
async function sweepUnusedRecordings() {
  if (!Array.isArray(projects)) return;
  const directory = path.join(app.getPath('userData'), 'recordings');
  let names;
  try { names = await fs.promises.readdir(directory); } catch { return; }
  const used = new Set(projects.map(project => project.mediaPath && path.resolve(project.mediaPath).toLowerCase()).filter(Boolean));
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.webm')) continue;
    const file = path.join(directory, name);
    if (used.has(file.toLowerCase())) continue;
    await fs.promises.unlink(file).catch(() => {});
  }
}

async function removeProject(id) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后删除。');
  const answer = await dialog.showMessageBox(win, {
    type: 'warning', title: '删除项目', message: `删除“${project.title}”？`,
    detail: '项目中的笔记、字幕和生成结果会被删除，原始视频和音频文件会保留。',
    buttons: ['取消', '删除项目'], defaultId: 0, cancelId: 0, noLink: true
  });
  if (answer.response !== 1) return false;
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后删除。');
  save(projects.filter(item => item.id !== id));
  return true;
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function rejectSystemPath(target) {
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) throw new Error('不能使用驱动器根目录。');
  for (const dir of [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]) {
    if (dir && path.isAbsolute(dir) && isWithin(path.resolve(dir), resolved)) throw new Error('不能写入系统目录。');
  }
}

function realExistingPath(target) {
  let current = target;
  const missing = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error('无法解析保存目录。');
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...missing);
}

function validateExportDir(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('导出目录必须是绝对路径。');
  const target = path.resolve(value);
  rejectSystemPath(target);
  const home = path.resolve(app.getPath('home'));
  if (!isWithin(home, target) || !isWithin(realExistingPath(home), realExistingPath(target))) throw new Error('导出目录必须在用户目录内。');
  rejectSystemPath(realExistingPath(target));
  return target;
}

function exportDirectory() {
  const configured = typeof workspace.exportDir === 'string' ? workspace.exportDir.trim() : '';
  return configured ? validateExportDir(configured) : path.join(app.getPath('userData'), 'exports');
}

async function lstatWithoutSymlink(target, message) {
  const stat = await fs.promises.lstat(target).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat?.isSymbolicLink()) throw new Error(message);
  return stat;
}

async function assertSaveParentDirectories(directory) {
  for (;;) {
    await lstatWithoutSymlink(directory, '保存路径的父目录是符号链接，为了安全不往这里写');
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

async function assertSafeSavePath(savePath, filters, overwrite = false) {
  if (typeof savePath !== 'string' || !path.isAbsolute(savePath)) throw new Error('保存路径必须是绝对路径。');
  if (path.sep === '\\' && /^[\\/]{2}/.test(savePath)) throw new Error('不能使用 UNC 保存路径。');
  const target = path.resolve(savePath);
  const root = path.resolve(exportDirectory());
  rejectSystemPath(target);
  const parts = savePath.split(path.sep === '\\' ? /[\\/]/ : '/');
  if (parts.includes('..') || !isWithin(root, target) || target === root) throw new Error('保存路径必须在导出目录内。');
  const extensions = filters?.[0]?.extensions || [];
  if (!extensions.some(ext => String(ext).toLowerCase() === path.extname(target).slice(1).toLowerCase())) throw new Error('保存文件的扩展名不受支持。');
  const existing = await lstatWithoutSymlink(target, '目标是符号链接，为了安全不往这里写');
  const parent = path.dirname(target);
  await assertSaveParentDirectories(parent);
  if (existing && overwrite !== true) throw new Error('同名文件已存在。');
  await fs.promises.mkdir(parent, { recursive: true });
  const [realRoot, realParent] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(parent)]);
  rejectSystemPath(path.join(realParent, path.basename(target)));
  if (!isWithin(realRoot, realParent)) throw new Error('保存路径必须在导出目录内。');
  return target;
}

async function resolveSaveTarget(win, { title, defaultPath, filters }, savePath, overwrite = false) {
  if (savePath !== undefined) return { filePath: await assertSafeSavePath(savePath, filters, overwrite), overwrite };
  const picked = await dialog.showSaveDialog(win, { title, defaultPath, filters });
  return picked.canceled || !picked.filePath ? null : { filePath: picked.filePath };
}

async function writeExportFile({ filePath, overwrite }, content) {
  if (overwrite !== undefined) {
    await assertSaveParentDirectories(path.dirname(filePath));
    await lstatWithoutSymlink(filePath, '目标是符号链接，为了安全不往这里写');
  }
  const file = await fs.promises.open(filePath, overwrite === false ? 'wx' : 'w').catch(error => {
    if (error.code === 'EEXIST' && overwrite === false) throw new Error('同名文件已存在。');
    throw error;
  });
  try {
    await file.writeFile(typeof content === 'function' ? content() : content, 'utf8');
  } finally {
    await file.close();
  }
}

async function renderExportFile(picked, temp, render) {
  if (picked.overwrite === undefined) return render(picked.filePath);
  // 生成器可以替换自己的暂存文件。最终文件由本进程按覆盖选项打开。
  const renderedPath = path.join(temp, 'export' + path.extname(picked.filePath));
  await fs.promises.writeFile(renderedPath, '', { flag: 'wx' });
  const result = await render(renderedPath);
  await protectMediaFiles(picked.filePath);
  await writeExportFile(picked, () => fs.createReadStream(renderedPath));
  return { ...result, file: picked.filePath };
}

// 链接导入下载到哪：可配置（默认在 userData/downloads）。
function downloadDirectory() {
  const configured = typeof workspace.downloadDir === 'string' ? workspace.downloadDir.trim() : '';
  return configured || path.join(app.getPath('userData'), 'downloads');
}

function cookiesPath() {
  const configured = typeof workspace.cookiesFile === 'string' ? workspace.cookiesFile.trim() : '';
  return configured && fs.existsSync(configured) ? configured : '';
}

async function chooseDownloadDir() {
  const picked = await dialog.showOpenDialog(win, { title: '选择链接导入的下载目录', properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled || !picked.filePaths.length) return workspaceSettings();
  saveWorkspace({ ...workspace, downloadDir: picked.filePaths[0] });
  return workspaceSettings();
}

async function chooseCookiesFile() {
  const picked = await dialog.showOpenDialog(win, {
    title: '选择 cookies.txt（Netscape 格式，可选）',
    properties: ['openFile'],
    filters: [{ name: 'cookies', extensions: ['txt', 'cookies'] }]
  });
  if (picked.canceled || !picked.filePaths.length) return workspaceSettings();
  saveWorkspace({ ...workspace, cookiesFile: picked.filePaths[0] });
  return workspaceSettings();
}

function clearCookiesFile() {
  saveWorkspace({ ...workspace, cookiesFile: '' });
  return workspaceSettings();
}

async function loginSiteCookies(site) {
  const targetUrl = resolveCookieLoginTarget(site);
  if (loginWin && !loginWin.isDestroyed()) {
    loginWin.show();
    loginWin.focus();
    throw new Error('登录窗口已经打开，请先完成登录或关闭当前登录窗口。');
  }
  const loginSession = session.fromPartition('persist:pianke-login');
  loginSession.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
  loginSession.setPermissionCheckHandler(() => false);
  loginSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));

  const isHttpUrl = raw => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  };

  const window = new BrowserWindow({
    width: 980,
    height: 740,
    parent: win && !win.isDestroyed() ? win : undefined,
    title: '网页登录获取 Cookies（登录完成后关闭此窗口即可保存）',
    autoHideMenuBar: true,
    webPreferences: {
      session: loginSession,
      preload: undefined,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  loginWin = window;
  window.removeMenu();
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) window.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!isHttpUrl(url)) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, url) => {
    if (!isHttpUrl(url)) event.preventDefault();
  });

  return new Promise((resolve, reject) => {
    let finished = false;
    window.once('closed', async () => {
      if (finished) return;
      finished = true;
      if (loginWin === window) loginWin = null;
      try {
        const cookies = await loginSession.cookies.get({});
        const content = formatNetscapeCookies(cookies);
        const dest = path.join(app.getPath('userData'), 'site-cookies.txt');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const tmp = dest + '.tmp';
        fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ignores POSIX mode */ }
        fs.renameSync(tmp, dest);
        saveWorkspace({ ...workspace, cookiesFile: dest });
        resolve(workspaceSettings());
      } catch (error) {
        reject(error);
      }
    });
    window.loadURL(targetUrl).catch(() => {
      // 用户可能在页面加载途中关闭窗口，交由 closed 统一收尾。
    });
  });
}

// 选一个放 faster-whisper 权重的目录（可放 D 盘）。
async function pickWhisperDir() {
  const picked = await dialog.showOpenDialog(win, { title: '选择语音模型目录', properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled || !picked.filePaths.length) return false;
  return picked.filePaths[0];
}

function resetDownloadDir() {
  saveWorkspace({ ...workspace, downloadDir: '' });
  return workspaceSettings();
}

function emitOnlineProgress(info) {
  if (win && !win.isDestroyed()) win.webContents.send('desk:online-progress', info);
  webServer?.broadcast('online', info);
}

async function importOnlineOne(url, { signal, onProgress, subtitlesOnly = false } = {}) {
  const imported = await importOnline(url, {
    directory: downloadDirectory(),
    cookiesFile: cookiesPath(),
    signal,
    onProgress,
    subtitlesOnly: Boolean(subtitlesOnly)
  });
  let segments = [];
  let importWarning = '';
  try {
    if (imported.subtitlePath) {
      try { segments = parseSubtitles(decodeSubtitles(fs.readFileSync(imported.subtitlePath))); }
      catch { importWarning = imported.mediaPath ? '视频已导入，但字幕无法读取。可以点击语音转字幕。' : '字幕文件无法读取。'; }
    }
  } finally {
    if (!imported.mediaPath && imported.subtitlePath) {
      await fs.promises.rm(path.dirname(imported.subtitlePath), { recursive: true, force: true }).catch(() => {});
    }
  }
  if (!imported.mediaPath && !segments.length) {
    throw new Error(importWarning || '字幕文件无法读取或没有有效字幕内容。');
  }
  if (imported.mediaPath && !segments.length && !importWarning) {
    importWarning = imported.audioUrl
      ? '播客音频已导入，请点击「语音转字幕」生成字幕后再总结。'
      : '视频已导入（未附带外挂字幕），可点击「语音转字幕」。';
  }
  const presented = put({
    id: randomUUID(),
    title: imported.title,
    mediaPath: imported.mediaPath || null,
    ...(imported.mediaPath ? { mediaRevision: randomUUID() } : {}),
    sourceUrl: imported.sourceUrl || validateUrl(url),
    sourceType: imported.audioUrl ? 'podcast' : 'online',
    subtitlesOnly: Boolean(!imported.mediaPath),
    prompt: defaultPrompt,
    segments,
    notes: null,
    answers: [],
    learning: {}
  });
  notifyProjects();
  return {
    ...presented,
    importWarning
  };
}

async function probeOnlineTarget(input) {
  return probeOnlineCollection(input, { cookiesFile: cookiesPath() });
}

async function importOnlineProject(input, options = {}) {
  if (onlineController) throw new Error('正在导入另一个链接。');
  const url = typeof input === 'object' && input !== null ? input.url : input;
  const subtitlesOnly = Boolean(
    (typeof input === 'object' && input !== null ? input.subtitlesOnly : false) || options?.subtitlesOnly
  );
  onlineController = new AbortController();
  try {
    return await importOnlineOne(url, {
      signal: onlineController.signal,
      onProgress: emitOnlineProgress,
      subtitlesOnly
    });
  } finally {
    onlineController = null;
  }
}

async function downloadProjectMedia(id) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
  if (onlineController) throw new Error('正在导入另一个链接，请稍后再试。');
  if (project.sourceType && !['online', 'podcast'].includes(project.sourceType) && !project.subtitlesOnly) {
    throw new Error('文稿类项目没有可下载的原始视频。');
  }
  if (!project.sourceUrl) throw new Error('这个项目没有原始视频链接。');
  onlineController = new AbortController();
  jobs.add(id);
  try {
    const imported = await importOnline(project.sourceUrl, {
      directory: downloadDirectory(),
      cookiesFile: cookiesPath(),
      signal: onlineController.signal,
      onProgress: emitOnlineProgress,
      subtitlesOnly: false
    });
    if (!imported.mediaPath) throw new Error('下载完成，但没有找到可导入的媒体文件。');
    const latest = findProject(id);
    let nextSegments = latest.segments || [];
    if (!nextSegments.length && imported.subtitlePath) {
      try { nextSegments = parseSubtitles(decodeSubtitles(fs.readFileSync(imported.subtitlePath))); } catch { /* ignore */ }
    }
    const updated = put({
      ...latest,
      mediaPath: imported.mediaPath,
      mediaRevision: randomUUID(),
      bundledMedia: false,
      subtitlesOnly: false,
      segments: nextSegments
    });
    notifyProjects();
    return updated;
  } finally {
    jobs.delete(id);
    onlineController = null;
  }
}

async function importPodcastProject(input) {
  if (onlineController) throw new Error('正在导入另一个链接，请稍后再试。');
  const url = typeof input === 'object' && input !== null ? String(input.url ?? '').trim() : String(input ?? '').trim();
  if (!url) throw new Error('请粘贴播客或音频链接。');
  onlineController = new AbortController();
  try {
    const imported = await importPodcastEpisode(url, {
      directory: downloadDirectory(),
      signal: onlineController.signal,
      onProgress: emitOnlineProgress
    });
    const presented = put({
      id: randomUUID(),
      title: imported.title,
      mediaPath: imported.mediaPath,
      mediaRevision: randomUUID(),
      sourceUrl: imported.sourceUrl,
      sourceType: 'podcast',
      prompt: defaultPrompt,
      segments: [],
      notes: null,
      answers: [],
      learning: {}
    });
    notifyProjects();
    return {
      ...presented,
      importWarning: '播客音频已导入，请点击「语音转字幕」生成字幕后再总结。'
    };
  } finally {
    onlineController = null;
  }
}

async function importPdfProject(input = {}) {
  let filePath = typeof input?.filePath === 'string' ? input.filePath.trim() : '';
  if (!filePath) {
    const picked = await dialog.showOpenDialog(win, {
      title: '导入 PDF / 论文',
      properties: ['openFile'],
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    filePath = picked.filePaths[0];
  }
  const doc = await extractPdfDocument(filePath);
  const presented = put({
    id: randomUUID(),
    title: doc.title,
    mediaPath: null,
    sourceType: 'pdf',
    sourceFile: path.basename(doc.filePath),
    pageCount: doc.pageCount,
    prompt: defaultPrompt,
    segments: doc.segments,
    notes: null,
    answers: [],
    learning: {}
  });
  notifyProjects();
  return {
    ...presented,
    importWarning: doc.truncated ? `文档共 ${doc.pageCount} 页，已提取前 ${doc.extractedPages} 页。` : ''
  };
}

function splitTextToSegments(rawText, maxChars = 900) {
  const paragraphs = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{1,}/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (buf) { chunks.push(buf); buf = ''; }
      for (let i = 0; i < para.length; i += maxChars) {
        chunks.push(para.slice(i, i + maxChars));
      }
      continue;
    }
    if (!buf) buf = para;
    else if (buf.length + 1 + para.length <= maxChars) buf += '\n' + para;
    else { chunks.push(buf); buf = para; }
  }
  if (buf) chunks.push(buf);
  return chunks.slice(0, 20000).map((text, index) => ({
    id: randomUUID(),
    start: index,
    end: index + 1,
    text,
    marked: false
  }));
}

async function importTextProject(input = {}) {
  const rawText = typeof input?.text === 'string' ? input.text.trim() : '';
  if (rawText.length < 10) throw new Error('正文内容太短，至少需要 10 个字。');
  if (rawText.length > 500000) throw new Error('正文内容过长（最多 50 万字）。');
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
  const sourceUrl = rawUrl ? assertPublicUrl(rawUrl).toString() : '';
  const rawTitle = typeof input?.title === 'string' ? input.title.replace(/[\x00-\x1f]/g, ' ').trim() : '';
  const title = rawTitle.slice(0, 200) || (sourceUrl ? new URL(sourceUrl).hostname : '网页文稿');
  const sourceType = typeof input?.sourceType === 'string' && /^[a-z0-9_-]{2,20}$/i.test(input.sourceType)
    ? input.sourceType
    : 'webpage';
  const segments = splitTextToSegments(rawText);
  if (!segments.length) throw new Error('没有可导入的有效文本段落。');
  const presented = put({
    id: randomUUID(),
    title,
    mediaPath: null,
    ...(sourceUrl ? { sourceUrl } : {}),
    sourceType,
    prompt: defaultPrompt,
    segments,
    notes: null,
    answers: [],
    learning: {}
  });
  notifyProjects();
  return presented;
}

function normalizeOnlineBatchInput(input) {
  let rawItems;
  let collectionTitle = '';
  if (Array.isArray(input)) {
    rawItems = input;
  } else if (input && typeof input === 'object') {
    rawItems = Array.isArray(input.items)
      ? input.items
      : (Array.isArray(input.urls) ? input.urls : (Array.isArray(input.entries) ? input.entries : []));
    collectionTitle = typeof input.collectionTitle === 'string' ? input.collectionTitle : '';
  } else {
    rawItems = [];
  }
  if (!rawItems.length) throw new Error('请先选择要导入的视频链接。');
  if (rawItems.length > 50) throw new Error('一次最多导入 50 个视频。');
  const items = rawItems.map(entry => {
    if (typeof entry === 'string') return { url: validateUrl(entry), title: '' };
    if (entry && typeof entry === 'object' && typeof entry.url === 'string') {
      return {
        url: validateUrl(entry.url),
        title: typeof entry.title === 'string' ? entry.title.trim() : ''
      };
    }
    throw new Error('请输入有效的在线视频链接。');
  });
  const cleanTitle = collectionTitle.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 100).trim();
  return { items, collectionTitle: cleanTitle };
}

function appendOnlineBatchCollection(created, collectionTitle) {
  if (created.length < 2 || !collectionTitle) return null;
  const existing = collections.find(item => item.name.trim() === collectionTitle);
  let targetId = existing?.id || '';
  let next = collections;
  if (!targetId) {
    targetId = randomUUID();
    next = collectionTools.createCollection(next, { id: targetId, name: collectionTitle });
  }
  for (const project of created) {
    const target = next.find(item => item.id === targetId);
    if (!target.projectIds.includes(project.id)) {
      next = collectionTools.addProject(next, targetId, project.id);
    }
  }
  saveCollections(next);
  return next.find(item => item.id === targetId) || null;
}

async function importOnlineBatchProjects(input) {
  if (onlineController) throw new Error('正在导入另一个链接。');
  const { items, collectionTitle } = normalizeOnlineBatchInput(input);
  const subtitlesOnly = Boolean(!Array.isArray(input) && input?.subtitlesOnly);
  onlineController = new AbortController();
  const created = [];
  const failed = [];
  let cancelled = false;
  try {
    const total = items.length;
    for (let i = 0; i < total; i += 1) {
      if (onlineController.signal.aborted) {
        cancelled = true;
        break;
      }
      const item = items[i];
      const index = i + 1;
      const title = item.title || `第 ${index} 集`;
      emitOnlineProgress({
        index,
        total,
        title,
        stage: 'connecting',
        percent: null,
        speedText: ''
      });
      try {
        const project = await importOnlineOne(item.url, {
          signal: onlineController.signal,
          onProgress: progress => emitOnlineProgress({ index, total, title, ...progress }),
          subtitlesOnly
        });
        created.push(project);
      } catch (error) {
        if (onlineController.signal.aborted) {
          cancelled = true;
          break;
        }
        failed.push({
          url: item.url,
          title,
          reason: String(error?.message || error || '导入失败')
        });
      }
    }
    const collection = appendOnlineBatchCollection(created, collectionTitle);
    return { created, failed, cancelled, collection };
  } finally {
    onlineController = null;
  }
}

// ===== 百度网盘导入 =====
// 走官方开放平台 OAuth：用户自己在 pan.baidu.com/union 建个应用，把 AppKey/SecretKey 填进来，
// 授权一次拿到 access_token（加密存盘），之后就能列目录、挑文件、流式下载。
// 不碰 BDUSS cookie：那种做法开源出去就是给用的人埋风控雷。

function readBaiduSecret(field) {
  const encrypted = baiduSettings[field];
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return '';
  try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); } catch { return ''; }
}

function writeBaiduSettings(next) {
  const tmp = baiduSettingsPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, baiduSettingsPath);
  baiduSettings = next;
}

function baseBaiduStatus() {
  const appKey = String(baiduSettings.appKey || '');
  const secretKey = readBaiduSecret('encryptedSecretKey');
  const accessToken = readBaiduSecret('encryptedToken');
  const expiresAt = Number(baiduSettings.expiresAt) || 0;
  return {
    hasApp: Boolean(appKey && secretKey),
    appKey,
    hasToken: Boolean(accessToken),
    authorized: Boolean(appKey && secretKey && accessToken),
    expiresAt,
    // 令牌提前 10 分钟算过期，免得刚好卡在请求中间失效。
    expiring: Boolean(expiresAt && expiresAt - 600000 < Date.now()),
    uid: Number(baiduSettings.uid) || 0,
    encryptionAvailable: safeStorage.isEncryptionAvailable()
  };
}

function saveBaiduApp(input) {
  const appKey = String(input?.appKey ?? '').trim();
  const secretKey = String(input?.secretKey ?? '').trim();
  if (input?.clearApp) {
    const preserved = {};
    if (baiduSettings.encryptedCookieAuth) preserved.encryptedCookieAuth = baiduSettings.encryptedCookieAuth;
    if (baiduSettings.cookieAccount) preserved.cookieAccount = baiduSettings.cookieAccount;
    baiduSettings = preserved;
    writeBaiduSettings(preserved);
    return baiduStatus();
  }
  if (!appKey || !/^[A-Za-z0-9]{6,64}$/.test(appKey)) throw new Error('AppKey 格式不对，应该是一串字母数字。');
  if (secretKey && (secretKey.length > 200 || /[\x00-\x1f]/.test(secretKey))) throw new Error('SecretKey 无效。');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥加密不可用，无法保存百度网盘的密钥。');
  const next = { ...baiduSettings, appKey };
  // 留空表示沿用已保存的 SecretKey；勾了清除就删掉。
  if (input?.clearSecret) delete next.encryptedSecretKey;
  if (secretKey) next.encryptedSecretKey = safeStorage.encryptString(secretKey).toString('base64');
  writeBaiduSettings(next);
  return baiduStatus();
}

function baiduAuthLink() {
  const appKey = String(baiduSettings.appKey || '');
  if (!appKey) throw new Error('请先填写百度网盘应用的 AppKey。');
  return { url: baidu.authorizeUrl({ appKey }) };
}

async function baiduAuthorize(input) {
  const code = String(input?.code || '').trim();
  const appKey = String(baiduSettings.appKey || '');
  const secretKey = readBaiduSecret('encryptedSecretKey');
  if (!appKey || !secretKey) throw new Error('请先保存百度网盘应用的 AppKey 和 SecretKey。');
  const token = await baidu.exchangeCode({ appKey, secretKey, code });
  writeBaiduSettings({
    ...baiduSettings,
    encryptedToken: safeStorage.encryptString(token.accessToken).toString('base64'),
    encryptedRefreshToken: token.refreshToken ? safeStorage.encryptString(token.refreshToken).toString('base64') : undefined,
    expiresAt: token.expiresAt
  });
  return baiduStatus();
}

// 令牌快过期就先刷一次；刷不动就明确让用户重新授权，不要拿失效令牌去撞接口。
async function baiduToken() {
  const status = baiduStatus();
  if (!status.hasToken) throw new Error('请先授权百度网盘。');
  if (!status.expiring) return readBaiduSecret('encryptedToken');
  const appKey = String(baiduSettings.appKey || '');
  const secretKey = readBaiduSecret('encryptedSecretKey');
  const refreshToken = readBaiduSecret('encryptedRefreshToken');
  if (!refreshToken) throw new Error('百度网盘授权已过期，请重新授权。');
  const renewed = await baidu.refreshAccessToken({ appKey, secretKey, refreshToken });
  writeBaiduSettings({
    ...baiduSettings,
    encryptedToken: safeStorage.encryptString(renewed.accessToken).toString('base64'),
    encryptedRefreshToken: safeStorage.encryptString(renewed.refreshToken).toString('base64'),
    expiresAt: renewed.expiresAt
  });
  return renewed.accessToken;
}

async function baiduList(input) {
  const token = await baiduToken();
  return baidu.listDirectory({ token, dir: String(input?.dir || '/') });
}

function emitBaiduProgress(info) {
  if (win && !win.isDestroyed()) win.webContents.send('desk:baidu-progress', info);
  webServer?.broadcast('baidu', info);
}

// 下载一个文件并落成项目。字幕（srt/vtt）如果在同一批里选了，就直接挂上，
// 省掉长视频再跑一遍语音转字幕（那一跑正是最容易爆内存的活）。
async function baiduImportFiles(input) {
  if (baiduController) throw new Error('正在从百度网盘导入，请等这一批结束。');
  const files = Array.isArray(input) ? input : (Array.isArray(input?.files) ? input.files : []);
  const dir = !Array.isArray(input) && typeof input?.dir === 'string' && input.dir.trim()
    ? baidu.normalizeDir(input.dir)
    : '';
  const groupByFolder = !Array.isArray(input) && input?.groupByFolder !== false;
  if (!files.length) throw new Error('请先选择要导入的文件。');

  baiduController = new AbortController();
  const directory = downloadDirectory();
  const created = [];
  const createdItems = [];
  const failed = [];
  try {
    let media;
    let allSubtitles;
    if (typeof collectPanEntriesRecursive === 'function') {
      const collected = await collectPanEntriesRecursive({
        items: files,
        baseDir: dir,
        listDir: async target => baidu.listDirectory({ token: await baiduToken(), dir: target.dir || '/' }),
        classifyName: baidu.classifyName,
        selectAutoSubtitles: baidu.selectAutoSubtitles,
        maxMedia: typeof MAX_PAN_BATCH_VIDEOS === 'number' ? MAX_PAN_BATCH_VIDEOS : 200,
        signal: baiduController.signal
      });
      media = collected.media;
      allSubtitles = collected.subtitles;
    } else {
      if (files.length > 200) throw new Error('超过 200 个视频，单次最多导入 200 个文件。');
      media = files.filter(file => baidu.classifyName(file?.name) === 'media');
      if (!media.length) throw new Error('选中的文件里没有可导入的音视频。');
      const subtitles = files.filter(file => baidu.classifyName(file?.name) === 'subtitle');
      let autoSubtitles = [];
      if (dir) {
        try {
          const listed = await baidu.listDirectory({ token: await baiduToken(), dir });
          autoSubtitles = baidu.selectAutoSubtitles(listed.entries, media, subtitles);
        } catch {
          // 自动配对列目录失败时不影响主媒体文件下载
        }
      }
      allSubtitles = [...subtitles, ...autoSubtitles];
    }

    // 字幕先下：按文件名主干配对，同一个课程的第 03 讲字幕能自动配到第 03 讲视频。
    // 配对规则在 baidu.cjs 的 matchSubtitle 里，单独有测试盯着。
    const savedSubtitles = [];
    for (const file of allSubtitles) {
      if (baiduController.signal.aborted) throw new Error('已取消百度网盘导入。');
      try {
        const saved = await baidu.download({
          token: await baiduToken(), fsid: file.fsid, name: file.name,
          destDir: path.join(directory, 'baidu-subs'), signal: baiduController.signal
        });
        savedSubtitles.push({
          name: saved.name,
          origName: file.name,
          path: saved.path,
          parentDir: file.parentDir || ''
        });
      } catch (error) {
        if (baiduController.signal.aborted) throw new Error('已取消百度网盘导入。');
        failed.push({ name: file.name, reason: String(error.message || error) });
      }
    }
    const totalFiles = media.length;
    for (let i = 0; i < totalFiles; i += 1) {
      const file = media[i];
      if (baiduController.signal.aborted) throw new Error('已取消百度网盘导入。');
      const index = i + 1;
      emitBaiduProgress({
        index,
        totalFiles,
        name: String(file.name || ''),
        written: 0,
        total: Number(file.size) || 0
      });
      try {
        const saved = await baidu.download({
          token: await baiduToken(), fsid: file.fsid, name: file.name,
          destDir: directory, signal: baiduController.signal,
          onProgress: ({ written, total }) => {
            emitBaiduProgress({
              index,
              totalFiles,
              name: String(file.name || ''),
              written,
              total
            });
          }
        });
        let segments = [];
        let importWarning = '';
        const matched = typeof matchSubtitleForFile === 'function'
          ? matchSubtitleForFile(file, savedSubtitles, baidu.matchSubtitle, saved.name)
          : baidu.matchSubtitle(saved.name, savedSubtitles);
        if (matched) {
          try { segments = parseSubtitles(decodeSubtitles(fs.readFileSync(matched.path))); }
          catch { importWarning = '视频已导入，但同名字幕读不出来。'; }
        } else if (path.extname(saved.name).toLowerCase() !== '.srt') {
          importWarning = '没有配套字幕，可以点击语音转字幕。';
        }
        const project = put({
          id: randomUUID(), title: path.parse(saved.name).name, mediaPath: saved.path, mediaRevision: randomUUID(),
          prompt: defaultPrompt, segments, notes: null, answers: [], learning: {}
        });
        created.push({ ...project, importWarning });
        createdItems.push({ projectId: project.id, parentDir: file.parentDir || '' });
      } catch (error) {
        if (baiduController.signal.aborted) throw new Error('已取消百度网盘导入。');
        failed.push({ name: file.name, reason: String(error.message || error) });
      }
    }
    if (!created.length) throw new Error(failed.length ? '没有导入成功的文件：' + failed[0].reason : '没有导入成功的文件。');
    const updatedCollections = groupByFolder && createdItems.length && typeof applyFolderCollections === 'function'
      ? applyFolderCollections({ createdItems, getCollections: () => collections, saveCollections, collectionTools, randomUUID })
      : [];
    return { created, failed, collections: updatedCollections };
  } finally {
    baiduController = null;
    notifyProjects();
  }
}

function cancelBaiduImport() {
  baiduController?.abort();
  return true;
}

async function updateFlashcard(input) {
  if (!input || typeof input.id !== 'string') throw new Error('项目无效。');
  const project = findProject(input.id);
  const cards = project.learning?.flashcards;
  if (!Array.isArray(cards) || !cards.length) throw new Error('这个项目还没有学习卡。');
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0 || index >= cards.length) throw new Error('学习卡编号无效。');
  const difficulty = normalizeDifficulty(input.difficulty);
  const next = cards.map((card, position) => position === index ? { ...card, difficulty } : card);
  return put({ ...project, learning: { ...project.learning, flashcards: next } });
}

async function generateLearning(id, type) {
  const project = findProject(id);
  return trackedJob('learning', project, { type }, () => generateLearningInner(id, type));
}

async function generateLearningInner(id, type) {
  const generators = { chapters: generateChapters, mindMap: generateMindMap, flashcards: generateFlashcards, deepNote: generateDeepNote, article: generateArticle };
  if (!Object.hasOwn(generators, type)) throw new Error('不支持这种学习内容。');
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
  jobs.add(id);
  try {
    // 把已有笔记一起传下去：导图（mindMap）会先参考笔记再组织结构，
    // 章节/学习卡忽略这个字段。没有笔记的项目照旧只看字幕。
    const result = await generators[type]({
      segments: project.segments,
      prompt: project.prompt,
      notes: project.notes && typeof project.notes.text === 'string' ? project.notes.text : ''
    }, currentModelSettings());
    let nextProject = project;
    if (type === 'flashcards' && Array.isArray(project.learning?.flashcards) && project.learning.flashcards.length) {
      nextProject = versionHistory.snapshotVersion(nextProject, 'flashcards', {
        model: currentModelSettings().model || '',
        prompt: project.prompt || ''
      });
    }
    return put({ ...nextProject, learning: { ...nextProject.learning, ...result } });
  } finally {
    jobs.delete(id);
  }
}

async function askProjects(id, input) {
  if (!input || !Array.isArray(input.projectIds) || !input.projectIds.length || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 8000) {
    throw new Error('请选择项目并输入问题。');
  }
  const ids = [...new Set([id, ...input.projectIds])];
  if (ids.some(projectId => jobs.has(projectId))) throw new Error('所选项目正在处理，请稍后再试。');
  const anchor = findProject(id);
  const selected = [...new Set(input.projectIds)].map(findProject);
  ids.forEach(projectId => jobs.add(projectId));
  try {
    const result = await askCollection({ projects: selected, question: input.question }, currentModelSettings());
    const answer = { question: input.question.trim(), ...result };
    return put({ ...anchor, collectionAnswers: [...(anchor.collectionAnswers || []), answer] });
  } finally {
    ids.forEach(projectId => jobs.delete(projectId));
  }
}

async function createPodcast(id) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  try {
    const result = await generatePodcast({ segments: project.segments }, currentModelSettings());
    const history = project.podcast ? [...(project.podcastHistory || []), project.podcast] : (project.podcastHistory || []);
    return put({ ...project, podcast: result.podcast, podcastHistory: history, podcastAudioStale: Boolean(project.podcastAudioPath) });
  } finally { jobs.delete(id); }
}

function savePodcast(id, turns) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (!Array.isArray(turns) || !turns.length || turns.length > 100 || turns.some(turn =>
    !['A', 'B'].includes(turn?.speaker) || typeof turn.text !== 'string' || !turn.text.trim() || turn.text.length > 10000)) {
    throw new Error('请检查双人讲稿内容。');
  }
  const normalized = turns.map(turn => ({ speaker: turn.speaker, text: turn.text.trim() }));
  const changed = JSON.stringify(project.podcast?.turns) !== JSON.stringify(normalized);
  return put({ ...project, podcast: { turns: normalized }, podcastAudioStale: Boolean(project.podcastAudioStale || (project.podcastAudioPath && changed)) });
}

async function exportPodcast(id, voice) {
  const engine = normalizeSpeechVoice(voice);
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (!project.podcast?.turns?.length) throw new Error('请先生成双人讲稿。');
  const controller = new AbortController();
  const { signal } = controller;
  jobs.add(id);
  podcastControllers.set(id, controller);
  try {
    const picked = await dialog.showSaveDialog(win, {
      title: '合成双人讲解音频', defaultPath: '双人讲解.wav', filters: [{ name: 'WAV 音频', extensions: ['wav'] }]
    });
    if (picked.canceled || !picked.filePath) return false;
    throwIfVoiceCancelled(signal);
    await protectMediaFiles(picked.filePath, { allowPodcastProjectId: id });
    const turns = findProject(id).podcast.turns;
    const options = engine === 'windows' ? {} : currentModelSettings('deepseek');
    const result = await synthesizePodcast({ turns, destination: picked.filePath, voice: engine }, { ...options, signal });
    const latest = findProject(id);
    const sharedVoice = result.sharedVoice === true && new Set(turns.map(turn => turn.speaker)).size === 2;
    recordExport(latest, 'podcast', picked.filePath);
    return put({ ...latest, podcastAudioPath: picked.filePath, podcastAudioRevision: randomUUID(),
      podcastAudioStale: false, podcastAudioSharedVoice: sharedVoice });
  } finally {
    jobs.delete(id);
    podcastControllers.delete(id);
  }
}

const POLISH_MODES = {
  润色: '在保持事实与结构不变的前提下润色文字：去掉口语赘词、理顺逻辑、统一术语，保持原有段落。',
  精简: '把文字精简到原长的六成左右，只保留信息密度高的句子，不丢关键结论。',
  扩写: '在原有信息基础上扩写：补充必要的背景、例子和过渡句，不编造事实。',
  改教程: '把文字改写成一篇可照做的教程：先给目标，再按步骤讲解，每步写清楚做什么、为什么。'
};

// Turning pasted text into a finished piece reuses the article pipeline, so
// citations and validation behave exactly like the 文章 service.
// assertPublicUrl / fetchWebText live in webtext.cjs with hop-by-hop redirect SSRF validation & streaming 4MB cap.

// Web pages become article-style notes through the same validated pipeline.
async function summarizeWeb(input) {
  const url = typeof input?.url === 'string' ? input.url.trim() : '';
  const providedText = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!url && !providedText) throw new Error('请粘贴网页地址。');
  let finalUrl = url;
  let paragraphs = [];
  if (providedText) {
    if (url) finalUrl = assertPublicUrl(url).toString();
    if (providedText.length > 500000) throw new Error('网页正文太长（最多 50 万字）。');
    paragraphs = providedText
      .replace(/\r\n?/g, '\n')
      .split(/\n{1,}/)
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(line => line.length >= 2)
      .slice(0, 400);
    if (paragraphs.join('').length < 80) {
      throw new Error('推送的正文太短（至少 80 字）。');
    }
  } else {
    const safeUrl = assertPublicUrl(url).toString();
    finalUrl = safeUrl;
    // 联网检索选了 DeepSeek 时，正文也优先走它的 Fetch（回 Markdown，比本机正则稳）；失败再退回本机抓取。
    const search = searchStatus();
    if (search.provider === 'deepseek') {
      try {
        const key = currentModelSettings('deepseek').key;
        const fetched = await fetchWithDeepSeek(safeUrl, { key, endpoint: search.endpoint });
        paragraphs = fetched.content.split(/\n{2,}/).map(text => text.trim()).filter(Boolean);
      } catch { paragraphs = []; }
    }
    if (!paragraphs.length) {
      const { html, url: resolved } = await fetchWebText(safeUrl);
      finalUrl = resolved;
      paragraphs = extractReadableText(html).paragraphs;
    }
    if (paragraphs.length < 2 || paragraphs.join('').length < 80) {
      throw new Error('没抓到正文，可能是动态加载或需要登录的页面。');
    }
  }
  const segments = paragraphs.map((text, index) => ({ id: 'w' + (index + 1), start: index, end: index + 1, text }));
  const titleHint = typeof input?.title === 'string' && input.title.trim() ? `\n网页标题：${input.title.trim().slice(0, 200)}` : '';
  const extra = typeof input.prompt === 'string' && input.prompt.trim() ? '\n额外要求：' + input.prompt.trim().slice(0, 2000) : '';
  const instruction = '把网页正文整理成结构化笔记：先给一句话结论，再按主题分节，每节列出要点并补充必要背景，不要编造正文没有的信息，也不要照抄整段。' + titleHint + extra;
  // 网页总结是短任务：DeepSeek 的 flash 会把输出额度全用在思考上、正文为空，
  // 这里固定用不回思考的 deepseek-chat（实测 5 秒出稿）；兼容接口仍用用户配的模型。
  const settings = currentModelSettings();
  if (settings.provider === 'deepseek') settings.model = 'deepseek-chat';
  const localCompat = settings.provider === 'compat' && isLocalBaseUrl(settings.baseUrl);
  const localJsonHint = localCompat
    ? '\n请输出简洁、合法的 JSON 对象：{"article":{"title":"中文标题","text":"结构化中文笔记正文","citations":[1]}}，citations 必须包含至少一个支持正文内容的段落编号（1 到 ' + segments.length + '）。'
    : '';
  const result = await generateArticle({ segments, prompt: instruction + localJsonHint }, settings);
  return {
    title: result.article.title,
    markdown: '# ' + result.article.title + (finalUrl ? '\n\n来源：' + finalUrl : '') + '\n\n' + result.article.text + '\n'
  };
}

async function polishText(input) {
  if (!input || typeof input.text !== 'string') throw new Error('请先粘贴要处理的文字。');
  const text = input.text.trim();
  if (text.length < 10) throw new Error('文字太短，至少 10 个字。');
  if (text.length > 20000) throw new Error('文字太长，最多 20000 字。');
  const mode = typeof input.mode === 'string' && Object.hasOwn(POLISH_MODES, input.mode) ? input.mode : '润色';
  const paragraphs = text.split(/\n{2,}/).map(line => line.trim()).filter(Boolean).slice(0, 200);
  const segments = paragraphs.map((line, index) => ({ id: 'p' + (index + 1), start: index, end: index + 1, text: line }));
  const extra = typeof input.prompt === 'string' && input.prompt.trim() ? '\n额外要求：' + input.prompt.trim().slice(0, 2000) : '';
  const result = await generateArticle({ segments, prompt: POLISH_MODES[mode] + extra }, currentModelSettings());
  return { title: result.article.title, markdown: '# ' + result.article.title + '\n\n' + result.article.text + '\n' };
}

async function saveText(input) {
  const text = typeof input?.text === 'string' ? input.text : '';
  if (!text.trim()) throw new Error('没有可保存的内容。');
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : '文字稿';
  const picked = await dialog.showSaveDialog(win, {
    title: '保存文字', defaultPath: safeFileName(name, '文字稿') + '.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '纯文本', extensions: ['txt'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await protectMediaFiles(picked.filePath);
  await fs.promises.writeFile(picked.filePath, text, 'utf8');
  recordExport(null, 'article', picked.filePath);
  return true;
}

// 按库版本和搜索范围缓存索引，重复输入关键词时无需重建。
function libraryIndex(projectId) {
  if (searchIndexCache?.revision !== libraryRevision) {
    searchIndexCache = { revision: libraryRevision, scopes: new Map() };
  }
  const { scopes } = searchIndexCache;
  if (scopes.has(projectId)) return scopes.get(projectId);
  const sourceProjects = projectId === undefined ? projects : projects.filter(project => project.id === projectId);
  if (!sourceProjects.length) return null;
  const items = [];
  let segCount = 0;
  for (const project of sourceProjects) {
    for (const segment of project.segments || []) {
      if (!segment?.text) continue;
      segCount += 1;
      items.push({ id: segment.id, projectId: project.id, projectTitle: project.title, start: segment.start, end: segment.end, modality: segment.modality || 'subtitle', text: segment.text });
    }
    for (const frame of project.notes?.frames || []) {
      const fText = [frame?.ocrText, frame?.visualText, frame?.caption].filter(Boolean).join(' ').trim();
      if (!fText || !Number.isFinite(frame?.time)) continue;
      items.push({ id: frame.id, projectId: project.id, projectTitle: project.title, start: Math.max(0, frame.time - 1.5), end: frame.time + 1.5, modality: frame.ocrText ? 'ocr' : 'visual', text: fText, ocrText: frame.ocrText || '', visualText: frame.visualText || '' });
    }
    for (const ch of project.learning?.chapters || []) {
      const chText = [ch?.title, ch?.summary].filter(Boolean).join(' ').trim();
      if (!chText || !Number.isFinite(ch?.start)) continue;
      items.push({ id: ch.id || ch.title, projectId: project.id, projectTitle: project.title, start: ch.start, end: Number.isFinite(ch.end) && ch.end > ch.start ? ch.end : ch.start + 10, modality: 'chapter', text: chText });
    }
  }
  const cached = { index: buildIndex(items), cues: segCount };
  scopes.set(projectId, cached);
  return cached;
}

function searchLibrary(query, projectId, options) {
  const text = typeof query === 'string' ? query.trim() : '';
  const opts = options && typeof options === 'object' ? options : undefined;
  if ((!text && !opts?.timeWindow) || text.length > 200) return { results: [], cues: 0 };
  const cached = libraryIndex(projectId);
  if (!cached) return { results: [], cues: 0 };
  return { results: bm25Search(cached.index, text, opts ? { limit: 30, ...opts } : { limit: 30 }), cues: cached.cues };
}

function setActiveProject(id) {
  if (typeof id === 'string' && projects.some(project => project.id === id)) activeProjectId = id;
  return activeProjectId;
}

// The floating recorder writes into the project that is open in the main window.
async function saveCapture(bytes, seconds) {
  const project = projects.find(item => item.id === activeProjectId) || null;
  if (!project) return { ok: false, reason: 'no-project' };
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buffer.length) throw new Error('录音内容为空。');
  if (buffer.length > 60 * 1024 * 1024) throw new Error('录音太大。');
  const directory = path.join(app.getPath('userData'), 'captures');
  await fs.promises.mkdir(directory, { recursive: true });
  const noteId = randomUUID();
  const file = path.join(directory, noteId + '.webm');
  await fs.promises.writeFile(file, buffer);
  await protectMediaFiles(file);
  const duration = Math.max(0.3, Math.min(7200, Number(seconds) || 0));
  const note = { id: noteId, time: 0, text: '闪念录音 · ' + Math.round(duration) + ' 秒', audioPath: file };
  const updated = put({ ...project, annotations: [...(project.annotations || []), note] });
  notifyProjects();
  return { ok: true, projectId: updated.id, projectTitle: updated.title, noteId };
}

async function openCapture() {
  if (captureWin && !captureWin.isDestroyed()) {
    captureWin.show();
    captureWin.focus();
    return true;
  }
  // Keep the floating recorder out of the main window's screen-sharing session.
  const captureSession = session.fromPartition('pianke-capture');
  const window = new BrowserWindow({
    width: 380, height: 220, frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    backgroundColor: '#ffffff', title: '闪念录音',
    webPreferences: {
      session: captureSession, preload: path.join(__dirname, 'capture-preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false
    }
  });
  captureWin = window;
  const contents = window.webContents;
  captureSession.setPermissionRequestHandler((sender, permission, callback, details) => {
    callback(sender === captureWin?.webContents && capturePermission.request(sender, permission, details));
  });
  captureSession.setPermissionCheckHandler((sender, permission, _origin, details) =>
    sender === captureWin?.webContents && capturePermission.check(sender, permission, details));
  captureSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  const revokeMicrophone = () => capturePermission.clear(contents);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('did-start-navigation', ({ isMainFrame }) => { if (isMainFrame) revokeMicrophone(); });
  contents.on('render-process-gone', revokeMicrophone);
  window.removeMenu();
  window.on('close', revokeMicrophone);
  window.on('closed', () => {
    revokeMicrophone();
    if (captureWin === window) captureWin = null;
  });
  await window.loadFile(capturePagePath);
  return true;
}

function tagOverview() {
  const counts = new Map();
  for (const project of projects) {
    for (const tag of project.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([tag, count]) => ({ tag, count }));
}

function tagRename(input) {
  if (!input || typeof input.from !== 'string' || typeof input.to !== 'string') throw new Error('标签无效。');
  const from = input.from.trim();
  const to = input.to.trim();
  if (!from || !to) throw new Error('标签名不能为空。');
  if (to.length > 50 || /[\x00-\x1f]/.test(to)) throw new Error('标签名无效。');
  let changed = 0;
  const next = projects.map(project => {
    if (!Array.isArray(project.tags) || !project.tags.includes(from)) return project;
    changed += 1;
    return { ...project, tags: [...new Set(project.tags.map(tag => tag === from ? to : tag))] };
  });
  if (changed) save(next);
  return { changed, tags: tagOverview() };
}

function tagDelete(tag) {
  const value = typeof tag === 'string' ? tag.trim() : '';
  if (!value) throw new Error('标签无效。');
  let changed = 0;
  const next = projects.map(project => {
    if (!Array.isArray(project.tags) || !project.tags.includes(value)) return project;
    changed += 1;
    return { ...project, tags: project.tags.filter(item => item !== value) };
  });
  if (changed) save(next);
  return { changed, tags: tagOverview() };
}

let jobsCache = null;
let jobsCachePath = '';

function readJobs() {
  if (jobsCache && jobsCachePath === jobsPath) return jobsCache;
  try {
    const list = JSON.parse(fs.readFileSync(jobsPath, 'utf8'));
    jobsCache = Array.isArray(list) ? list : [];
  } catch {
    jobsCache = [];
  }
  jobsCachePath = jobsPath;
  return jobsCache;
}

function writeJobs(list) {
  const trimmed = list.slice(0, 200);
  jobsCache = trimmed;
  jobsCachePath = jobsPath;
  try { fs.writeFileSync(jobsPath, JSON.stringify(trimmed), 'utf8'); } catch { /* ledger is best effort */ }
}

function startJob(kind, project, payload) {
  const entry = {
    id: randomUUID(), kind, projectId: project?.id || '', projectTitle: project?.title || '',
    status: 'running', startedAt: new Date().toISOString(), endedAt: '', error: '', payload: payload || {}
  };
  writeJobs([entry, ...readJobs()]);
  return entry.id;
}

function finishJob(id, status, error) {
  writeJobs(readJobs().map(entry => entry.id === id
    ? { ...entry, status, endedAt: new Date().toISOString(), error: status === 'ok' ? '' : String(error || '').slice(0, 500) }
    : entry));
}

// Every generation is recorded so a failed run can be retried from the history.
async function trackedJob(kind, project, payload, action) {
  const jobId = startJob(kind, project, payload);
  try {
    const result = await action();
    finishJob(jobId, 'ok', '');
    return result;
  } catch (error) {
    finishJob(jobId, 'fail', error?.message || '失败');
    throw error;
  }
}

function jobList() {
  return readJobs();
}

async function jobRetry(id) {
  const entry = readJobs().find(item => item.id === id);
  if (!entry) throw new Error('找不到这条任务记录。');
  if (entry.status === 'running') throw new Error('这条任务还在跑。');
  const project = projects.find(item => item.id === entry.projectId);
  if (!project) throw new Error('原来的项目已经删除了。');
  if (entry.kind === 'notes') return generateNote(project.id, { ...entry.payload });
  if (entry.kind === 'answer') return runAgentAnswer(project.id, { ...entry.payload });
  if (entry.kind === 'learning') return generateLearning(project.id, entry.payload.type);
  throw new Error('这类任务暂不支持重试。');
}

let exportsCache = null;
let exportsCachePath = '';

function exportLedger() {
  if (exportsCache && exportsCachePath === exportsPath) return exportsCache;
  try {
    const list = JSON.parse(fs.readFileSync(exportsPath, 'utf8'));
    exportsCache = Array.isArray(list) ? list : [];
  } catch {
    exportsCache = [];
  }
  exportsCachePath = exportsPath;
  return exportsCache;
}

// Every finished export lands in a small ledger so the 产出物库 can list it.
function recordExport(project, kind, filePath) {
  if (!exportsPath || typeof filePath !== 'string' || !filePath) return;
  const list = [
    {
      id: randomUUID(), projectId: project?.id || '', projectTitle: project?.title || '',
      kind, path: filePath, at: new Date().toISOString()
    },
    ...exportLedger()
  ].slice(0, 500);
  exportsCache = list;
  exportsCachePath = exportsPath;
  try { fs.writeFileSync(exportsPath, JSON.stringify(list), 'utf8'); } catch { /* best effort */ }
}

function exportList() {
  return exportLedger();
}

async function exportOpen(id) {
  const entry = exportLedger().find(item => item.id === id);
  if (!entry) throw new Error('找不到这条产出物。');
  const result = await shell.openPath(entry.path);
  if (result) throw new Error('无法打开这个文件：' + result);
  return true;
}

function promptPresetList() {
  const saved = Array.isArray(workspace.promptPresets) ? workspace.promptPresets : SEED_PRESETS;
  return saved.filter(item => item && typeof item.name === 'string' && typeof item.text === 'string')
    .map(({ id, name, text }) => ({ id: String(id), name, text }));
}

function savePromptPreset(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('提示词预设无效。');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!name || name.length > 60) throw new Error('预设名称需为 1 到 60 个字符。');
  if (!text || text.length > 4000) throw new Error('预设内容需为 1 到 4000 个字符。');
  const list = promptPresetList();
  const existing = typeof input.id === 'string' ? list.find(item => item.id === input.id) : null;
  let next;
  if (existing) {
    if (list.some(item => item.id !== existing.id && item.name === name)) throw new Error('已有同名预设。');
    next = list.map(item => item.id === existing.id ? { ...item, name, text } : item);
  } else {
    if (list.some(item => item.name === name)) throw new Error('已有同名预设。');
    if (list.length >= 40) throw new Error('预设数量已达上限。');
    next = [...list, { id: randomUUID(), name, text }];
  }
  saveWorkspace({ ...workspace, promptPresets: next });
  return promptPresetList();
}

function deletePromptPreset(id) {
  if (typeof id !== 'string' || !id) throw new Error('预设编号无效。');
  saveWorkspace({ ...workspace, promptPresets: promptPresetList().filter(item => item.id !== id) });
  return promptPresetList();
}

function promptRules() {
  const rules = typeof workspace.promptRules === 'string' ? workspace.promptRules : '';
  return { rules };
}

function savePromptRules(input) {
  const value = typeof input === 'string' ? input : input?.rules;
  if (typeof value !== 'string') throw new Error('要求内容无效。');
  const rules = value.trim();
  if (rules.length > 4000) throw new Error('记住的要求不能超过 4000 字。');
  saveWorkspace({ ...workspace, promptRules: rules });
  return { rules };
}


// Agent 模式：模型自己决定查什么（字幕检索 / 按时间段读 / 联网检索），再给出回答。
async function runAgentAnswer(id, input) {
  const project = findProject(id);
  const question = typeof input?.question === 'string' ? input.question.trim().slice(0, 8000) : '';
  if (!question) throw new Error('请输入问题。');
  const anytimeBudget = input?.anytimeBudget && typeof input.anytimeBudget === 'object' ? input.anytimeBudget : undefined;
  return trackedJob('answer', project, { question }, () => runAgentAnswerInner(id, question, anytimeBudget));
}

async function runAgentAnswerInner(id, question, anytimeBudget) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
  const settings = currentModelSettings();
  // Agent 模式和生成走同一条规则：本机兼容接口不需要密钥。
  const localCompat = settings.provider === 'compat' && isLocalBaseUrl(settings.baseUrl);
  if (!settings.key && !localCompat) throw new Error('请在模型设置中配置 API 密钥。');
  const cues = project.segments || [];
  const tools = [
    {
      name: 'search_subtitles',
      desc: '在字幕里搜索关键词，返回匹配的句子与时间点',
      args: { query: '关键词' },
      run: async ({ query }) => {
        const word = String(query || '').trim();
        if (!word) return '没有给关键词';
        const hits = cues.filter(cue => cue.text.includes(word)).slice(0, 8);
        if (!hits.length) return '字幕里没有出现「' + word + '」';
        return hits.map(cue => '[' + Math.floor(cue.start / 60) + ':' + String(Math.floor(cue.start % 60)).padStart(2, '0') + '] ' + cue.text).join('\n');
      }
    },
    {
      name: 'read_subtitles',
      desc: '按时间段读字幕（秒），例如 0 到 120',
      args: { start: '起始秒', end: '结束秒' },
      run: async ({ start, end }) => {
        const from = Number(start);
        const to = Number(end);
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return '时间段无效';
        const hits = cues.filter(cue => cue.end > from && cue.start < to).slice(0, 80);
        if (!hits.length) return '这个时间段没有字幕';
        return hits.map(cue => cue.text).join('\n');
      }
    },
    {
      name: 'web_search',
      desc: '联网检索，返回标题、链接与摘要',
      args: { query: '检索词' },
      run: async ({ query }) => {
        const results = await webSearch(String(query || question));
        return (results || []).slice(0, 5).map((item, index) =>
          '[' + (index + 1) + '] ' + item.title + '\n' + item.url + '\n' + (item.snippet || '')).join('\n\n') || '没有检索结果';
      }
    }
  ];
  jobs.add(id);
  try {
    const result = await runAgent(
      { question, tools, settings, segments: cues, frames: project.notes?.frames || [], generate: require('./content.cjs').generate },
      { verifyCitations: cues.length > 0, ...(anytimeBudget ? { anytimeBudget } : {}) }
    );
    return put({
      ...project,
      answers: [
        ...project.answers,
        {
          question,
          text: result.answer,
          citations: [],
          steps: result.steps,
          agent: true,
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.verification ? { verification: {
            groundedRate: result.verification.groundedRate,
            hallucinationRate: result.verification.hallucinationRate,
            violationCounts: result.verification.violationCounts
          } } : {}),
          ...(result.planner ? { planner: {
            tierReached: result.planner.tierReached,
            confidence: result.planner.confidence,
            tokensUsed: result.planner.tokensUsed
          } } : {})
        }
      ]
    });
  } finally {
    jobs.delete(id);
  }
}

async function generateNote(id, options) {
  const project = findProject(id);
  return trackedJob('notes', project, {
    prompt: options?.prompt,
    question: options?.question,
    summary: options?.summary,
    followup: options?.followup,
    model: options?.model,
    thinkingEffort: options?.thinkingEffort,
    ...(options?.customGroup ? {
      customGroup: true,
      customSummaryId: options.customSummaryId,
      customTitle: options.customTitle,
      presetId: options.presetId
    } : {})
  }, () => generateNoteInner(id, options));
}

// 偶发的空返回/超时重试一次；仍然失败再交给长笔记兜底。
async function generateOnceWithRetry(input, settings) {
  try {
    return await generate(input, settings);
  } catch (error) {
    const transient = /未返回完整结果|请求超时|连接失败/.test(String(error && error.message));
    if (!transient) throw error;
    return await generate(input, settings);
  }
}
// ===== 关键画面：字幕定重点 → 并发抽帧（含总耗时上限）→ 空白/模糊/重复筛 → 可选 VLM 解读 → 插进对应小节 =====
async function captureKeyFrames(project, text, { useVision = true } = {}) {
  if (!project?.mediaPath) return { frames: [], text };
  const directory = path.join(app.getPath('userData'), 'frames');
  let describeFrames = null;
  if (useVision) {
    try {
      const vSettings = visionModelSettings();
      const canUseVision = vSettings && ['deepseek', 'compat'].includes(vSettings.provider) &&
        (Boolean(vSettings.key) || (vSettings.provider === 'compat' && isLocalBaseUrl(vSettings.baseUrl))) &&
        Boolean(vSettings.visionModel || vSettings.model);
      // 仅在独立视觉服务或兼容视觉模型显式配置时自动调用 VLM 图注，避免纯文本模型触发 400
      const hasExplicitVision = modelSettings.visionMode === 'custom' || Boolean(vSettings?.visionModel);
      if (canUseVision && hasExplicitVision) {
        describeFrames = (frames, segments) => describeKeyFrames({ frames, segments }, vSettings);
      }
    } catch { /* 无视觉配置时静默退回纯关键帧 */ }
  }
  return withUsableMedia(project, mediaPath => runCaptureKeyFrames({
    mediaPath,
    segments: project.segments || [],
    chapters: project.learning?.chapters || [],
    text,
    outputDir: directory,
    maxFrames: 8,
    strategy: 'submodular',
    describeFrames
  }));
}

async function generateNoteInner(id, options) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在生成。');
  const typed = typeof options.prompt === 'string' ? options.prompt.trim().slice(0, 18000) : project.prompt;
  // Remembered rules apply on top of this project's prompt, like BibiGPT's
  // "已记住要求": the user states a rule once and every later run obeys it.
  const remembered = typeof workspace.promptRules === 'string' ? workspace.promptRules.trim() : '';
  const followup = typeof options.followup === 'string' ? options.followup.trim().slice(0, 2000) : '';
  const base = followup ? `${typed}\n\n追加要求：${followup}` : typed;
  const prompt = remembered ? `${base}\n\n必须长期遵守的要求：${remembered}` : base;
  const question = typeof options.question === 'string' ? options.question.trim().slice(0, 8000) : undefined;
  if (options.question !== undefined && !question) throw new Error('请输入问题。');
  let summary;
  if (!question && options.summary !== undefined) {
    if (!options.summary || typeof options.summary !== 'object' || Array.isArray(options.summary)) throw new Error('总结参数无效。');
    summary = options.summary;
  }
  jobs.add(id);
  const startedAt = Date.now();
  const emitStream = (payload) => {
    try {
      const data = { id, ...payload };
      if (win && !win.isDestroyed()) win.webContents.send('desk:generate-stream', data);
      webServer?.broadcast('generate', data);
    } catch { /* 推送状态异常不打断主生成 */ }
  };
  try {
    const settings = currentModelSettings();
    const runModel = typeof options.model === 'string' ? options.model.trim() : '';
    if (runModel) {
      if (runModel.length > 200 || /[\x00-\x1f]/.test(runModel)) throw new Error('模型名称无效。');
      settings.model = runModel;
    }
    const thinkingEffort = ['off', 'low', 'high'].includes(options.thinkingEffort) ? options.thinkingEffort : 'low';
    const localCompat = settings.provider === 'compat' && isLocalBaseUrl(settings.baseUrl);
    settings.onStream = (info) => emitStream({ ...info, elapsedMs: Date.now() - startedAt, done: false });
    let result;
    // 长字幕先分段（云端分批避免 8K 上限；本机模型用抽样单趟免去 4 次重复预填充延迟）。
    const chunked = !question && !localCompat && project.segments.length > 400;
    try {
      result = chunked
        ? await generateChunked({ segments: project.segments, prompt, summary, thinkingEffort }, settings)
        : await generateOnceWithRetry({ segments: project.segments, prompt, question, summary, thinkingEffort }, settings);
    } catch (error) {
      // 单次输出装不下（finish_reason=length）：改成先要分段计划、再逐段写。
      const truncated = /未返回完整结果|内容太长|截断/.test(error.message);
      if (!question && truncated) {
        result = await generateLong({ segments: project.segments, prompt, summary, thinkingEffort }, settings);
      } else {
        throw error;
      }
    }
    // 提示词要求「代码单独成段」时，正文代码块不够就补一次代码附录（纯文字描述不算）。
    if (!question) {
      try {
        result = await ensureCodeBlocks(result, { prompt, segments: project.segments }, settings);
      } catch (error) {
        // 补齐失败不影响主结果，只是没有附录。
        workspace.lastCodeBackfill = String(error.message || "").slice(0, 200);
      }
    }
    // 单次生成时模型也会每节写一份速览，统一收口成一份。
    if (!question && typeof result.text === 'string') {
      result = { ...result, text: dedupeOverview(result.text) };
      try {
        result = await ensureReadableParagraphs(result, { segments: project.segments }, settings);
      } catch (error) {
        workspace.lastReadableError = String(error.message || '').slice(0, 200);
      }
    }
    if (question) {
      return put({ ...project, answers: [...project.answers, { question, ...result }] });
    }
    let nextProject = { ...project, prompt: typed };
    // 有视频的总结自动配关键画面；失败不影响总结本身。需先于自定义总结归档，保证 customSummaries 与 notes 正文一致。
    if (!question) {
      try {
        const captured = await captureKeyFrames(nextProject, result.text);
        // 有图就带图；一张都没有时 captured.text 里带着「没有抽到可用画面」的说明，也要用上。
        if (captured.frames.length) {
          result = { ...result, text: String(captured.text || '').trim(), frames: captured.frames };
        } else if (captured.text !== result.text) {
          result = { ...result, text: String(captured.text || '').trim() };
        }
      } catch (error) {
        workspace.lastFrameError = String(error?.message || error).slice(0, 200);
      }
    }
    if (options.customGroup || options.saveAsCustom) {
      nextProject = upsertCustomSummary(nextProject, {
        id: typeof options.customSummaryId === 'string' ? options.customSummaryId : '',
        title: typeof options.customTitle === 'string' && options.customTitle.trim() ? options.customTitle.trim() : '自定义总结',
        presetId: typeof options.presetId === 'string' ? options.presetId : '',
        prompt: typed,
        text: result.text,
        citations: result.citations || [],
        reasoning: result.reasoning || '',
        model: settings.model || '',
        createdAt: new Date().toISOString()
      });
    }
    if (!nextProject.notes?.text || options.updatePrimary !== false) {
      if (project.notes?.text) {
        nextProject = versionHistory.snapshotVersion(nextProject, 'notes', {
          model: project.notes?.model || '',
          prompt: project.prompt || ''
        });
      }
      nextProject.notes = { ...result, model: settings.model || '' };
    }
    return put(nextProject);
  } finally {
    emitStream({ done: true });
    jobs.delete(id);
  }
}

// 没有音轨的文件别硬转到 python 里（那边会抛 tuple index out of range）。
async function hasAudioStream(file) {
  const { ffprobe } = require('./media-tools.cjs');
  return new Promise(resolve => {
    let output = '';
    let child;
    try {
      child = require('node:child_process').spawn(ffprobe(), ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file], { windowsHide: true });
    } catch { resolve(null); return; }
    child.stdout?.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', () => resolve(null));
    child.on('close', () => resolve(output.trim().length > 0));
  });
}

async function pickImages() {
  const picked = await dialog.showOpenDialog(win, {
    title: '选择照片', properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
  });
  if (picked.canceled) return [];
  return picked.filePaths.slice(0, 30);
}

const PHOTO_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];

// 照片故事：讲稿按照片数分配 → 可选 TTS 配音 → 静帧 + 烧字幕 + 音轨合成。
async function createPhotoStory(input) {
  if (input?.cancel === true) {
    photoStoryController?.abort();
    return true;
  }
  const images = Array.isArray(input?.images) ? input.images.filter(item => typeof item === 'string' && item.trim()) : [];
  if (!images.length || images.length > 30) throw new Error('请选择 1 到 30 张照片。');
  const engine = normalizeSpeechVoice(input?.voiceEngine);
  const narrated = input?.voice !== false;
  const local = narrated && engine === 'windows';
  if (photoStoryController) throw new Error('照片故事正在生成。');
  photoStoryController = new AbortController();
  const { signal } = photoStoryController;
  let work;
  try {
    for (const image of images) {
      if (!PHOTO_EXTS.includes(path.extname(image).toLowerCase())) throw new Error('只支持 PNG / JPG / WEBP 图片。');
      const stat = await fs.promises.stat(image).catch(() => null);
      if (!stat?.isFile()) throw new Error('找不到照片：' + path.basename(image));
    }
    throwIfVoiceCancelled(signal);
    const cards = local ? splitLocalNarration(input?.text, images.length)
      : await splitNarration({ text: input?.text, count: images.length }, {
        ...currentModelSettings(),
        request: (url, options) => fetch(url, { ...options, signal: AbortSignal.any([options.signal, signal]) })
      }).catch(error => {
        throwIfVoiceCancelled(signal);
        throw error;
      });
    throwIfVoiceCancelled(signal);
    const title = (typeof input?.title === 'string' && input.title.trim() ? input.title.trim() : '照片故事').slice(0, 120);
    const picked = await dialog.showSaveDialog(win, {
      title: '导出照片故事', defaultPath: safeFileName(title, '照片故事') + '.mp4',
      filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
    });
    if (picked.canceled || !picked.filePath) return false;
    throwIfVoiceCancelled(signal);
    await protectMediaFiles(picked.filePath);
    if (extension(picked.filePath) !== 'mp4') throw new Error('请选择 MP4 保存路径。');
    const target = path.resolve(picked.filePath);
    work = await fs.promises.mkdtemp(path.join(path.dirname(target), '.pianke-story-'));
    throwIfVoiceCancelled(signal);
    const audio = narrated ? path.join(work, 'narration.wav') : '';
    let turnDurations;
    if (audio) {
      const options = local ? {} : currentModelSettings('deepseek');
      const speech = await synthesizePodcast({
        turns: cards.map(card => ({ speaker: 'A', text: card.text })), destination: audio, voice: engine
      }, { ...options, signal });
      turnDurations = speech.turnDurations;
    }
    let cursor = 0;
    const slides = [];
    const cues = [];
    for (const [index, card] of cards.entries()) {
      // Round up to a full frame so muxing cannot cut off the end of a turn.
      const duration = turnDurations ? Math.max(0.5, Math.ceil(turnDurations[index] * 25) / 25) : secondsFor(card.text);
      const parts = Math.ceil(duration / 120); // renderMiniAnimation's duration limit per slide
      for (let part = 0; part < parts; part++) slides.push({ image: images[index], duration: duration / parts });
      cues.push({ start: cursor, end: cursor + duration, text: card.text });
      cursor += duration;
    }
    throwIfVoiceCancelled(signal);
    const result = await renderMiniAnimation({ slides, subtitles: srtFrom(cues), audio, output: path.join(work, 'story.mp4') });
    throwIfVoiceCancelled(signal);
    await fs.promises.rename(result.file, target);
    recordExport(null, 'photostory', target);
    return { ...result, file: target, title };
  } finally {
    try {
      if (work) await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 3 });
    } finally { photoStoryController = undefined; }
  }
}

async function exportAnimation(id, options = {}) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (!project.mediaPath) throw new Error('请先导入视频。');
  if (!blocksFor(project).length) throw new Error('这个项目还没有字幕。');
  const picked = await resolveSaveTarget(win, {
    title: '导出小动画', defaultPath: safeFileName(project.title, '片刻') + '-小动画.mp4',
    filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
  }, options?.savePath, options?.overwrite === true);
  if (!picked) return false;
  await protectMediaFiles(picked.filePath);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  let temp;
  try {
    temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-mini-'));
    const collected = await withUsableMedia(project, source => collectSlides({
      mediaPath: source, segments: project.segments, directory: temp
    }));
    const blocks = blocksFor(project);
    const cues = [];
    let cursor = 0;
    const slides = collected.slides.map((slide, index) => {
      const next = collected.slides[index + 1];
      const duration = Math.max(1, Math.min(20, (next ? next.time : slide.time + 4) - slide.time));
      const text = (blocks[index]?.summary || blocks[index]?.title || project.segments[index]?.text || '').trim().slice(0, 120);
      if (text) cues.push({ start: cursor, end: cursor + duration, text });
      cursor += duration;
      return { image: slide.image, duration };
    });
    const result = await renderExportFile(picked, temp, output => renderMiniAnimation({ slides, subtitles: srtFrom(cues), output }));
    recordExport(project, 'anim', result.file);
    return result;
  } finally {
    jobs.delete(id);
    if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

async function saveStatic(id, kind, options = {}) {
  const project = findProject(id);
  const isChart = kind === 'chart';
  const content = isChart ? renderChart(project) : renderInfographic(project);
  const picked = await resolveSaveTarget(win, {
    title: isChart ? '导出时间轴图表' : '导出一图胜千言',
    defaultPath: safeFileName(project.title, '片刻') + (isChart ? '-时间轴.svg' : '-长图.html'),
    filters: [{ name: isChart ? 'SVG 图表' : 'HTML 长图', extensions: [isChart ? 'svg' : 'html'] }]
  }, options?.savePath, options?.overwrite === true);
  if (!picked) return false;
  await protectMediaFiles(picked.filePath);
  await writeExportFile(picked, content);
  recordExport(project, isChart ? 'chart' : 'infographic', picked.filePath);
  return { ok: true, path: picked.filePath };
}

async function editAnnotation(id, input) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后保存笔记。');
  if (!input || typeof input !== 'object') throw new Error('笔记内容无效。');
  jobs.add(id);
  let newFrame;
  try {
    const annotations = [...(project.annotations || [])];
    if (input.action === 'delete') {
      const index = annotations.findIndex(note => note.id === input.noteId);
      if (index < 0) throw new Error('找不到该笔记。');
      annotations.splice(index, 1);
    } else {
      if (!Number.isFinite(input.time) || input.time < 0 || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 50000) {
        throw new Error('请填写有效时间和笔记内容。');
      }
      if (input.capture) {
        if (!project.mediaPath) throw new Error('请先导入视频。');
        const dir = path.join(app.getPath('userData'), 'frames');
        await fs.promises.mkdir(dir, { recursive: true });
        const frameId = randomUUID();
        newFrame = path.join(dir, frameId + '.jpg');
        await withUsableMedia(project, source => exportFrame(source, input.time, newFrame));
        input = { ...input, frameId };
      }
      if (input.noteId) {
        const index = annotations.findIndex(note => note.id === input.noteId);
        if (index < 0) throw new Error('找不到该笔记。');
        annotations[index] = { ...annotations[index], time: input.time, text: input.text.trim(), ...(input.frameId ? { frameId: input.frameId } : {}) };
      } else {
        annotations.push({ id: randomUUID(), time: input.time, text: input.text.trim(), ...(input.frameId ? { frameId: input.frameId } : {}) });
      }
    }
    annotations.sort((a, b) => a.time - b.time);
    return put({ ...project, annotations });
  } catch (error) {
    if (newFrame) await fs.promises.unlink(newFrame).catch(() => {});
    throw error;
  } finally { jobs.delete(id); }
}

async function saveFrame(id, time) {
  const project = findProject(id);
  if (!project.mediaPath) throw new Error('请先导入视频。');
  const picked = await dialog.showSaveDialog(win, {
    title: '保存当前画面', defaultPath: '视频截图.png', filters: [{ name: 'PNG 图片', extensions: ['png'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await protectMediaFiles(picked.filePath);
  await withUsableMedia(project, input => exportFrame(input, time, picked.filePath));
  recordExport(project, 'frame', picked.filePath);
  return true;
}

function withUsableMedia(project, action) {
  return useMediaFile(project, action, app);
}

async function saveClip(id, start, end) {
  const project = findProject(id);
  if (!project.mediaPath) throw new Error('请先导入视频。');
  const picked = await dialog.showSaveDialog(win, {
    title: '导出视频片段', defaultPath: '视频片段.mp4', filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await protectMediaFiles(picked.filePath);
  await withUsableMedia(project, input => exportClip(input, start, end, picked.filePath));
  recordExport(project, 'clip', picked.filePath);
  return true;
}

async function exportAudio(id) {
  const project = findProject(id);
  if (!project.mediaPath) throw new Error('请先导入视频或音频。');
  const picked = await dialog.showSaveDialog(win, {
    title: '导出音频',
    defaultPath: safeFileName(project.title, '片刻音频') + '.m4a',
    filters: [{ name: 'M4A 音频', extensions: ['m4a'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await withUsableMedia(project, input => extractAudio(input, picked.filePath));
  recordExport(project, 'audio', picked.filePath);
  return true;
}

async function burnProjectSubtitles(id, input) {
  // 老调用点只传字符串（字幕层）；新界面传 { mode, style }，还带字幕样式。
  const options = typeof input === 'string' ? { mode: input } : (input || {});
  const mode = options.mode;
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (!project.mediaPath) throw new Error('请先导入视频。');
  if (!project.segments.length) throw new Error('这个项目还没有字幕。');
  if (!['plain', 'translated', 'bilingual'].includes(mode)) throw new Error('请选择要烧录的字幕。');
  const translationItems = resolveTranslationItems(project, options.trackLang);
  if (mode !== 'plain' && !translationItems) throw new Error('请先翻译字幕。');
  const style = options.style ? burnStyle(options.style) : '';
  // 译文层缺译文就退回原文（studio.burnSegments 会数出来），别把 undefined 写进 SRT。
  const baked = studio.burnSegments(project.segments, { mode, translation: translationItems || null });
  const segments = baked.segments;
  const picked = await dialog.showSaveDialog(win, {
    title: '烧录字幕到视频', defaultPath: '字幕视频.mp4', filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await protectMediaFiles(picked.filePath);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  let temp;
  try {
    temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-subs-'));
    const subtitlePath = path.join(temp, 'subs.srt');
    await fs.promises.writeFile(subtitlePath, subtitleText(segments), 'utf8');
    await withUsableMedia(project, source => burnSubtitles(source, subtitlePath, picked.filePath, style ? { style } : {}));
    recordExport(project, 'burn', picked.filePath);
    if (baked.fallback) notify('有 ' + baked.fallback + ' 句没有译文，烧录时用了原文。');
    return true;
  } finally {
    jobs.delete(id);
    if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

function productionClient() {
  if (!production || production.isClosed()) {
    const data = app.getPath('userData');
    const python = path.join(process.env.LOCALAPPDATA || '', 'Pianke', 'production-python', 'Scripts', 'python.exe');
    production = createProduction(data, fs.existsSync(python) ? { python } : {});
  }
  return production;
}

async function productionOpen(id) {
  const project = findProject(id);
  const client = productionClient();
  const modes = await client.modes();
  const ids = [...new Set([...(project.productionHistory || []), ...(project.productionId ? [project.productionId] : [])])];
  const versions = [];
  for (const version of ids) {
    // A damaged version reports spec:null instead of throwing, and a missing one
    // throws. Neither may hide the versions that still read.
    try {
      const draft = await client.read(version);
      if (!draft || !draft.spec || !Array.isArray(draft.spec.pages)) continue;
      versions.push(draft);
    } catch { /* Skip unreadable versions. */ }
  }
  const hasDraft = Boolean(project.productionId);
  const draft = versions.find(version => version.id === project.productionId) || null;
  // canCreate stays true when the stored draft is gone, so the project is not stuck.
  return { modes, versions, draft, hasDraft, canCreate: !hasDraft || !draft };
}

async function productionCreate(id, mode) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (project.productionId) {
    // Only an existing, readable draft blocks a new one; a lost draft must not.
    const existing = await productionClient().read(project.productionId).catch(() => null);
    if (existing) throw new Error('此项目已有制作草稿。');
  }
  jobs.add(id);
  try {
    const size = Math.max(1, Math.ceil(project.segments.length / 120));
    const segments = [];
    for (let index = 0; index < project.segments.length; index += size) {
      const group = project.segments.slice(index, index + size);
      segments.push({ id: group[0].id, text: group.map(segment => segment.text).join(' '), citations: group.map(segment => segment.id) });
    }
    const draft = await productionClient().create({ mode, title: project.title, segments });
    put({ ...project, productionId: draft.id });
    return draft;
  } finally { jobs.delete(id); }
}

async function productionSave(id, pages) {
  const project = findProject(id);
  if (!project.productionId) throw new Error('请先创建制作草稿。');
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  try {
    const client = productionClient();
    const draft = await client.read(project.productionId);
    if (!draft?.spec || !Array.isArray(draft.spec.pages)) throw new Error('这个脚本版本已损坏，请重新创建脚本。');
    if (!Array.isArray(pages) || pages.length !== draft.spec.pages.length ||
        pages.some(page => typeof page.title !== 'string' || !page.title.trim() || typeof page.narration !== 'string' || !page.narration.trim())) {
      throw new Error('每页都需要标题和讲稿。');
    }
    if (draft.hasStoryboard) {
      const changed = pages.some((page, index) => page.title.trim() !== draft.spec.pages[index].title || page.narration.trim() !== draft.spec.pages[index].narration);
      if (changed) throw new Error('分镜已生成，当前脚本已锁定，避免成片与脚本不一致。');
      return draft;
    }
    draft.spec.pages = draft.spec.pages.map((page, index) => ({
      ...page, title: pages[index].title.trim(), narration: pages[index].narration.trim(),
      items: [pages[index].narration.trim()]
    }));
    return await client.save(project.productionId, draft.spec);
  } finally { jobs.delete(id); }
}

async function productionClone(id) {
  const project = findProject(id);
  if (!project.productionId) throw new Error('请先创建制作草稿。');
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  try {
    const draft = await productionClient().clone(project.productionId);
    const history = [...new Set([...(project.productionHistory || []), project.productionId, draft.id])];
    put({ ...project, productionHistory: history, productionId: draft.id });
    return draft;
  } finally { jobs.delete(id); }
}

async function productionSelect(id, version) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  try {
    const all = [...(project.productionHistory || []), project.productionId].filter(Boolean);
    if (!all.includes(version)) throw new Error('找不到这个脚本版本。');
    await productionClient().read(version);
    const history = [...new Set(all)];
    put({ ...project, productionHistory: history, productionId: version });
    return true;
  } finally { jobs.delete(id); }
}

async function productionStart(id, action, voice) {
  const project = findProject(id);
  if (!project.productionId) throw new Error('请先创建制作草稿。');
  if (!['generate', 'gates', 'render', 'qa', 'verify'].includes(action)) throw new Error('不支持这个制作步骤。');
  if (voice !== undefined && voice !== '' && voice !== 'windows') throw new Error('不支持这个制作配音选项。');
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  try {
    const job = await productionClient().start(project.productionId, action, voice);
    productionJobs.set(job.id, project.id);
    for (const key of productionJobs.keys()) {
      if (productionJobs.size <= 200) break;
      productionJobs.delete(key);
    }
    return job;
  } finally { jobs.delete(id); }
}

async function productionJob(id, jobId, cancel = false) {
  if (productionJobs.get(jobId) !== id) throw new Error('制作任务已失效，请重新开始。');
  return cancel ? productionClient().cancel(jobId) : productionClient().job(jobId);
}

async function productionExport(id) {
  const project = findProject(id);
  if (!project.productionId || !/^[a-z0-9-]+$/.test(project.productionId)) throw new Error('请先制作视频。');
  const source = path.join(app.getPath('userData'), 'production', 'projects', project.productionId, 'build', 'final_hardsub.mp4');
  if (!fs.existsSync(source)) throw new Error('视频尚未渲染完成。');
  const picked = await dialog.showSaveDialog(win, {
    title: '保存制作的视频', defaultPath: '讲解视频.mp4', filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
  });
  if (picked.canceled || !picked.filePath) return false;
  await protectMediaFiles(picked.filePath);
  if (path.resolve(source).toLowerCase() === path.resolve(picked.filePath).toLowerCase()) throw new Error('请选择其他保存位置。');
  await fs.promises.copyFile(source, picked.filePath);
  return true;
}

function feedEntries() {
  return Array.isArray(workspace.subscriptions) ? workspace.subscriptions : [];
}

function feedList() {
  return feedEntries().map(entry => ({
    url: entry.url, title: entry.title || entry.url, checkedAt: entry.checkedAt || '', count: (entry.seen || []).length
  }));
}

async function feedAdd(input) {
  let url;
  try { url = new URL(String(input ?? '').trim()).href; } catch { throw new Error('请输入有效的订阅地址。'); }
  if (feedEntries().some(entry => entry.url === url)) throw new Error('这个订阅已经添加过了。');
  const feed = await fetchFeed(url);
  const entry = {
    url: feed.url, title: feed.title || new URL(feed.url).hostname,
    seen: feed.items.map(item => item.id), checkedAt: new Date().toISOString()
  };
  saveWorkspace({ ...workspace, subscriptions: [...feedEntries(), entry] });
  return feedList();
}

function feedRemove(input) {
  const url = String(input ?? '').trim();
  if (!url) throw new Error('订阅地址无效。');
  saveWorkspace({ ...workspace, subscriptions: feedEntries().filter(entry => entry.url !== url) });
  return feedList();
}

// One broken feed must not stop the others; each result carries its own error.
async function feedCheck() {
  const entries = feedEntries();
  if (!entries.length) return [];
  let next = entries;
  const results = [];
  for (const entry of entries) {
    try {
      const feed = await fetchFeed(entry.url);
      const fresh = diffNew(entry.seen, feed.items);
      const seen = [...new Set([...feed.items.map(item => item.id), ...(entry.seen || [])])].slice(0, 500);
      next = next.map(item => item.url === entry.url
        ? { ...item, title: feed.title || item.title, seen, checkedAt: new Date().toISOString() } : item);
      results.push({ url: entry.url, title: feed.title || entry.title, fresh, error: '' });
    } catch (error) {
      next = next.map(item => item.url === entry.url ? { ...item, checkedAt: new Date().toISOString() } : item);
      results.push({ url: entry.url, title: entry.title || entry.url, fresh: [], error: error.message });
    }
  }
  saveWorkspace({ ...workspace, subscriptions: next });
  return results;
}

function imageSettings() {
  const saved = workspace.image || {};
  let key = '';
  if (saved.encryptedKey && safeStorage.isEncryptionAvailable()) {
    try { key = safeStorage.decryptString(Buffer.from(saved.encryptedKey, 'base64')); } catch { /* OS account may have changed. */ }
  }
  return { endpoint: saved.endpoint || '', model: saved.model || '', key };
}

function imageStatus() {
  const current = imageSettings();
  return {
    endpoint: current.endpoint, model: current.model,
    configured: Boolean(current.endpoint && current.model && current.key),
    hasSavedKey: Boolean(workspace.image?.encryptedKey),
    encryptionAvailable: safeStorage.isEncryptionAvailable()
  };
}

function saveImageSettings(input) {
  if (!input || typeof input.endpoint !== 'string' || typeof input.model !== 'string' || typeof input.key !== 'string') {
    throw new Error('配图设置无效。');
  }
  const endpoint = input.endpoint.trim();
  const model = input.model.trim();
  const key = input.key.trim();
  if (!endpoint) throw new Error('请填写接口地址。');
  let address;
  try { address = new URL(endpoint); } catch { throw new Error('请输入有效的接口地址。'); }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') throw new Error('接口地址必须是 http 或 https。');
  if (address.username || address.password) throw new Error('接口地址不能包含用户名或密码。');
  if (model.length > 200 || /[\x00-\x1f]/.test(model)) throw new Error('模型名称无效。');
  if (key.length > 4096 || /[\x00-\x1f]/.test(key)) throw new Error('API 密钥无效。');
  if (key && !safeStorage.isEncryptionAvailable()) throw new Error('系统密钥加密不可用，无法保存 API 密钥。');
  const next = { endpoint, model, encryptedKey: workspace.image?.encryptedKey };
  if (input.clearKey) next.encryptedKey = undefined;
  if (key) next.encryptedKey = safeStorage.encryptString(key).toString('base64');
  if (!next.encryptedKey) delete next.encryptedKey;
  saveWorkspace({ ...workspace, image: next });
  return imageStatus();
}

async function generateProjectImages(id, input) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  const settings = imageSettings();
  if (!settings.endpoint || !settings.model || !settings.key) throw new Error('请先在侧栏「配图生成」里填写接口、模型和密钥。');
  const count = Number(input?.count);
  if (!Number.isInteger(count)) throw new Error('张数必须是整数。');
  const picked = await dialog.showOpenDialog(win, {
    title: '选择配图保存位置', properties: ['openDirectory', 'createDirectory']
  });
  if (picked.canceled || !picked.filePaths.length) return null;
  jobs.add(id);
  try {
    const result = await generateImages({ prompt: input?.prompt, count, size: input?.size, directory: picked.filePaths[0] }, settings);
    for (const file of result.files) recordExport(project, 'image', file);
    return result;
  } finally { jobs.delete(id); }
}

const safeFileName = (name, fallback = '片刻') =>
  String(name || '').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/[. ]+$/, '').slice(0, 100) || fallback;

// Markdown plus the note screenshots it references, shared by the save dialog and
// the notes-vault export. A half-written folder is removed when anything fails.
async function writeMarkdown(project, picked) {
  const { filePath } = picked;
  const noteFrames = (project.notes?.frames || []).filter(frame => frame && frame.id);
  const frameIds = [...new Set([
    ...(project.annotations || []).map(note => note.frameId).filter(Boolean),
    ...noteFrames.map(frame => frame.id)
  ])];
  const framePaths = {};
  let frameDir;
  try {
    if (frameIds.length) {
      if (picked.overwrite !== undefined) await assertSaveParentDirectories(path.dirname(filePath));
      const base = path.parse(filePath).name + '_files';
      for (let number = 1; ; number++) {
        const folder = base + (number === 1 ? '' : '-' + number);
        const candidate = path.join(path.dirname(filePath), folder);
        try { await fs.promises.mkdir(candidate); frameDir = candidate; break; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      for (const frameId of frameIds) {
        if (!/^[0-9a-f-]{36}$/i.test(frameId)) throw new Error('笔记画面编号无效。');
        const filename = frameId + '.jpg';
        try {
          await fs.promises.copyFile(path.join(app.getPath('userData'), 'frames', filename), path.join(frameDir, filename));
        } catch (error) {
          if (error.code === 'ENOENT') throw new Error('有一条时间笔记对应的画面文件已不存在，请先删除该笔记或重新截图。');
          throw error;
        }
        framePaths[frameId] = path.basename(frameDir) + '/' + filename;
      }
    }
    let output = markdown(project, framePaths);
    // 总结正文里的关键画面是相对路径，导出后指向拷过去的图片
    for (const frame of noteFrames) {
      const target = framePaths[frame.id];
      if (target) output = output.split('frames/' + frame.id + '.jpg').join(target);
    }
    await writeExportFile(picked, output);
  } catch (error) {
    if (frameDir) await fs.promises.rm(frameDir, { recursive: true, force: true });
    throw error;
  }
}

function vaultState() {
  const vault = workspace.notesVault || '';
  return { path: vault, exists: Boolean(vault) && fs.existsSync(vault) };
}

async function vaultChoose() {
  const picked = await dialog.showOpenDialog(win, {
    title: '选择笔记库目录', properties: ['openDirectory', 'createDirectory']
  });
  if (picked.canceled || !picked.filePaths.length) return vaultState();
  saveWorkspace({ ...workspace, notesVault: path.resolve(picked.filePaths[0]) });
  return vaultState();
}

function vaultClear() {
  saveWorkspace({ ...workspace, notesVault: '' });
  return vaultState();
}

async function exportToVault(id) {
  const project = findProject(id);
  const vault = workspace.notesVault;
  if (!vault) throw new Error('请先在侧栏「笔记库」里选择目录。');
  const stat = await fs.promises.stat(vault).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error('笔记库目录已不存在，请重新选择。');
  const filePath = path.join(vault, safeFileName(project.title, '片刻笔记') + '.md');
  await protectMediaFiles(filePath);
  await writeMarkdown(project, { filePath });
  recordExport(project, 'vault', filePath);
  return { file: filePath };
}

// 字幕工作室的「预览」都走这里：界面把正在编辑的草稿整份传上来，主进程用
// studio.cjs 算一遍再返回，保证预览与保存用的是同一套规则。
function draftSegments(input) {
  if (!Array.isArray(input)) throw new Error('字幕数据无效。');
  if (input.length > 20000) throw new Error('一次处理的字幕太多了。');
  return input.map((segment, index) => {
    const start = Number(segment?.start);
    const end = Number(segment?.end);
    const text = typeof segment?.text === 'string' ? segment.text : '';
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
      throw new Error('第 ' + (index + 1) + ' 句的时间无效。');
    }
    return {
      id: typeof segment?.id === 'string' && segment.id ? segment.id : 'draft-' + index,
      start, end, text,
      marked: Boolean(segment?.marked)
    };
  });
}

function studioCompute(action, payload = {}) {
  const data = payload || {};
  const segments = draftSegments(data.segments);
  switch (action) {
    case 'offset': return studio.offsetSegments(segments, data);
    case 'find': return studio.findMatches(segments, data);
    case 'replace': return studio.replaceMatches(segments, data);
    case 'rules': return studio.applyRules(segments, data.rules);
    case 'split': return studio.smartSplit(segments, data);
    case 'group': return studio.groupSegments(segments, data);
    case 'align': return studio.alignReport(segments, draftSegments(data.incoming));
    case 'merge-subtitles': return studio.mergeSubtitles(segments, draftSegments(data.incoming), { mode: data.mode });
    case 'split-cue': {
      const index = Number(data.index);
      if (!Number.isInteger(index) || !segments[index]) throw new Error('找不到要分割的句子。');
      return { pieces: studio.splitSegment(segments[index], data.offset) };
    }
    case 'merge': {
      const index = Number(data.index);
      if (!Number.isInteger(index) || !segments[index]) throw new Error('找不到要合并的句子。');
      return studio.mergeNeighbours(segments, index, data.direction);
    }
    case 'merge-sentences': return studio.mergeToSentences(segments, { maxChars: data.maxChars });
    case 'burn': return studio.burnPreview(segments, data);
    case 'export': {
      const { format = 'srt', layer = 'plain', translation } = data;
      if (typeof format !== 'string' || !Object.hasOwn(studio.FORMATS, format)) throw new Error('请选择要导出的字幕格式。');
      if (typeof layer !== 'string' || !Object.hasOwn(studio.LAYERS, layer)) throw new Error('请选择要导出的字幕语言。');
      assertExportTranslation(segments, layer, translation);
      return studio.subtitleExport(segments, data);
    }
    case 'review': return studio.reviewStats(segments, data.review);
    case 'lint': return studio.lintSubtitles(segments, data);
    default: throw new Error('未知的字幕操作：' + action);
  }
}

// 旧的译文按钮把语言写进了格式名；普通 SRT 和其他字幕格式接受独立的 layer。
const LEGACY_SUBTITLE_LAYERS = { 'translated-srt': 'translated', 'bilingual-srt': 'bilingual' };

function assertExportTranslation(segments, layer, translation) {
  if (layer === 'plain') return;
  if (!translation || !segments.some(({ id }) => Object.hasOwn(translation, id) && String(translation[id] ?? '').trim())) {
    throw new Error('请先翻译字幕。');
  }
}

function exportTranslation(project, layer, trackLang) {
  const translation = layer !== 'plain' && trackLang
    ? migrateProjectTranslations(project).translations[normalizeLangCode(trackLang)]?.items
    : resolveTranslationItems(project, trackLang);
  assertExportTranslation(project.segments, layer, translation);
  return translation;
}

function exportPlan(project, format, { layer: requestedLayer = 'plain', trackLang } = {}) {
  if (typeof format !== 'string') throw new Error('请选择字幕或笔记格式。');
  const legacyLayer = Object.hasOwn(LEGACY_SUBTITLE_LAYERS, format) ? LEGACY_SUBTITLE_LAYERS[format] : null;
  const base = legacyLayer ? 'srt' : format;
  const isSubtitle = Object.hasOwn(studio.FORMATS, base);
  const isCards = base === 'cards-csv';
  if (!isSubtitle && base !== 'md' && !isCards) throw new Error('请选择字幕或笔记格式。');
  const layer = legacyLayer || requestedLayer;
  if (typeof layer !== 'string' || !Object.hasOwn(studio.LAYERS, layer)) throw new Error('请选择要导出的字幕语言。');
  if (isSubtitle && !project.segments.length) throw new Error('这个项目还没有字幕。');
  const translation = isSubtitle ? exportTranslation(project, layer, trackLang) : null;
  if (isCards && !project.learning?.flashcards?.length) throw new Error('请先生成学习卡。');
  const label = isSubtitle ? studio.FORMATS[base].label : isCards ? 'CSV' : 'MD';
  const layerSuffix = layer === 'translated' ? '-译文' : layer === 'bilingual' ? '-双语' : '';
  const extension = isSubtitle ? studio.FORMATS[base].extension : isCards ? 'csv' : 'md';
  return { base, isSubtitle, isCards, layer, label, extension, layerSuffix, translation };
}

/**
 * AI 校对：界面把正在编辑的草稿传上来，主进程按同一套密钥与模型设置发请求。
 * 只返回「建议改哪句」，不动项目里的字幕；采不采纳由人决定。
 */
async function proofreadProject(id, input) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
  const segments = input?.segments ? draftSegments(input.segments) : project.segments;
  if (!segments.length) throw new Error('这个项目还没有字幕。');
  jobs.add(id);
  try {
    return await proofreadSubtitles({ segments }, {
      ...currentModelSettings(),
      // 分批校对可能跑好几分钟，把「第几批」推给界面，别让人以为卡死了。
      onProgress: (done, total) => {
        if (win && !win.isDestroyed()) win.webContents.send('desk:proofread-progress', { id, done, total });
        webServer?.broadcast('proofread', { id, done, total });
      }
    });
  } finally {
    jobs.delete(id);
  }
}

/**
 * 导入一份字幕文件：只解析、不落盘。界面拿它和正在编辑的草稿对一遍时间，
 * 让人看过「对得上几句」再决定要不要整份替换。
 */
async function pickSubtitleFile() {
  const picked = await dialog.showOpenDialog(win, {
    title: '导入字幕',
    properties: ['openFile'],
    filters: [{ name: '字幕文件', extensions: ['srt', 'vtt'] }, { name: '全部文件', extensions: ['*'] }]
  });
  if (picked.canceled || !picked.filePaths.length) return null;
  const file = picked.filePaths[0];
  if (!['srt', 'vtt'].includes(extension(file))) throw new Error('只支持导入 SRT 或 VTT 字幕。');
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error('这个字幕文件读不到。');
  if (stat.size > 20 * 1024 * 1024) throw new Error('字幕文件太大了（超过 20MB）。');
  const bytes = await fs.promises.readFile(file);
  const segments = parseSubtitles(decodeSubtitles(bytes));
  return {
    file,
    name: path.basename(file),
    segments: segments.map(({ id, start, end, text }) => ({ id, start, end, text }))
  };
}

async function exportFile(id, format, options = {}) {
  const project = findProject(id);
  const plan = exportPlan(project, format, options || {});
  const name = safeFileName(project.title);
  const filterName = plan.isSubtitle ? plan.label + ' 字幕' : plan.isCards ? 'CSV 学习卡' : 'Markdown 笔记';
  const picked = await resolveSaveTarget(win, {
    title: plan.isSubtitle ? '导出字幕' : plan.isCards ? '导出学习卡' : '导出笔记',
    defaultPath: name + plan.layerSuffix + (plan.isCards ? '-学习卡' : '') + '.' + plan.extension,
    filters: [{ name: filterName, extensions: [plan.extension] }]
  }, options?.savePath, options?.overwrite === true);
  if (!picked) return false;
  const { filePath } = picked;
  await protectMediaFiles(filePath);
  if (plan.base === 'md') {
    await writeMarkdown(project, picked);
  } else if (plan.isCards) {
    const field = value => '"' + String(value).replace(/"/g, '""') + '"';
    const output = '\uFEFF' + project.learning.flashcards.map(card => [field(card.question), field(card.answer), field(card.difficulty || '中等')].join(',')).join('\r\n') + '\r\n';
    await writeExportFile(picked, output);
  } else {
    const { text } = studio.subtitleExport(project.segments, {
      format: plan.base, layer: plan.layer, translation: plan.translation, title: project.title
    });
    await writeExportFile(picked, text);
  }
  recordExport(project, plan.base === 'srt' && plan.layer !== 'plain' ? (plan.layer === 'translated' ? 'translated-srt' : 'bilingual-srt') : plan.base, filePath);
  return { ok: true, path: filePath };
}

/**
 * 一次把五种字幕格式写进同一个目录（BibiGPT 那个格式下拉的「全都来一份」版本）。
 * 目录由用户在保存对话框里选，文件名带语言层后缀，避免互相覆盖。
 */
async function exportAllSubtitles(id, { layer = 'plain', trackLang } = {}) {
  const project = findProject(id);
  if (typeof layer !== 'string' || !Object.hasOwn(studio.LAYERS, layer)) throw new Error('请选择要导出的字幕语言。');
  if (!project.segments.length) throw new Error('这个项目还没有字幕。');
  const translationItems = exportTranslation(project, layer, trackLang);
  const picked = await dialog.showOpenDialog(win, { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled || !picked.filePaths.length) return false;
  const folder = path.join(picked.filePaths[0], safeFileName(project.title, '片刻字幕') + (layer === 'translated' ? '-译文' : layer === 'bilingual' ? '-双语' : ''));
  await fs.promises.mkdir(folder, { recursive: true });
  const files = [];
  for (const key of Object.keys(studio.FORMATS)) {
    const result = studio.subtitleExport(project.segments, { format: key, layer, translation: translationItems, title: project.title });
    const file = path.join(folder, '字幕.' + result.extension);
    await fs.promises.writeFile(file, result.text, 'utf8');
    recordExport(project, key, file);
    files.push(file);
  }
  return { folder, files };
}

/**
 * 批量导出字幕：勾中的每个项目各导一份（文件名用项目标题），写进同一个目录。
 * 没有字幕 / 缺译文的项目不中断整批，而是记进 skipped 里让界面列出来。
 */
async function exportSubtitlesBatch(input) {
  const ids = Array.isArray(input?.ids) ? [...new Set(input.ids.filter(id => typeof id === 'string' && id))] : [];
  if (!ids.length) throw new Error('请至少选择一个项目。');
  if (ids.length > 50) throw new Error('一次最多导出 50 个项目的字幕。');
  const { format = 'srt', layer = 'plain', trackLang } = input;
  if (typeof format !== 'string' || !Object.hasOwn(studio.FORMATS, format)) throw new Error('请选择要导出的字幕格式。');
  if (typeof layer !== 'string' || !Object.hasOwn(studio.LAYERS, layer)) throw new Error('请选择要导出的字幕语言。');
  const picked = await dialog.showOpenDialog(win, { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled || !picked.filePaths.length) return false;
  const stamp = new Date();
  const two = value => String(value).padStart(2, '0');
  const folder = path.join(picked.filePaths[0], '字幕导出-' + stamp.getFullYear() + two(stamp.getMonth() + 1) + two(stamp.getDate()) +
    '-' + two(stamp.getHours()) + two(stamp.getMinutes()) + two(stamp.getSeconds()));
  await fs.promises.mkdir(folder, { recursive: true });
  const files = [];
  const skipped = [];
  const used = new Set();
  for (const id of ids) {
    let project;
    try { project = findProject(id); } catch { skipped.push({ title: id, reason: '项目已不存在' }); continue; }
    let plan;
    try { plan = exportPlan(project, format, { layer, trackLang }); }
    catch (error) { skipped.push({ title: project.title, reason: error.message }); continue; }
    try {
      const result = studio.subtitleExport(project.segments, {
        format: plan.base, layer: plan.layer, translation: plan.translation, title: project.title
      });
      let name = safeFileName(project.title, '片刻字幕') + plan.layerSuffix;
      let file = path.join(folder, name + '.' + plan.extension);
      let index = 2;
      // 同名项目别互相覆盖。
      while (used.has(file.toLowerCase())) {
        file = path.join(folder, name + '-' + index + '.' + plan.extension);
        index += 1;
      }
      used.add(file.toLowerCase());
      await fs.promises.writeFile(file, result.text, 'utf8');
      recordExport(project, plan.base === 'srt' && plan.layer !== 'plain'
        ? (plan.layer === 'translated' ? 'translated-srt' : 'bilingual-srt') : plan.base, file);
      files.push(file);
    } catch (error) {
      skipped.push({ title: project.title, reason: error?.message || '导出失败' });
    }
  }
  return { folder, files, skipped, format, layer };
}

async function serveMedia(request) {
  const url = new URL(request.url);
  let filename;
  let type;
  if (url.hostname === 'library') {
    filename = projectsById.get(url.pathname.slice(1))?.mediaPath;
    type = filename && mediaTypes[extension(filename)];
  } else if (url.hostname === 'podcast') {
    filename = projectsById.get(url.pathname.slice(1))?.podcastAudioPath;
    type = filename && extension(filename) === 'wav' ? 'audio/wav' : null;
  } else if (url.hostname === 'captures') {
    const noteId = url.pathname.slice(1);
    if (/^[0-9a-f-]{36}$/i.test(noteId)) {
      for (const project of projects) {
        const note = (project.annotations || []).find(item => item.id === noteId && item.audioPath);
        if (note) {
          filename = note.audioPath;
          type = extension(note.audioPath) === 'wav' ? 'audio/wav' : 'audio/webm';
          break;
        }
      }
    }
  } else if (url.hostname === 'frames') {
    const frameId = url.pathname.slice(1).replace(/\.jpg$/i, '');
    const exists = projects.some(project => (project.annotations || []).some(note => note.frameId === frameId)
      || (project.notes?.frames || []).some(frame => frame.id === frameId));
    if (exists && /^[0-9a-f-]{36}$/i.test(frameId)) {
      filename = path.join(app.getPath('userData'), 'frames', frameId + '.jpg');
      type = 'image/jpeg';
    }
  }
  if (!type || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
  let memoryBuffer = null;
  if (filename.startsWith(path.join(__dirname, 'demo') + path.sep)) {
    try { memoryBuffer = await fs.promises.readFile(filename); } catch { return new Response(null, { status: 404 }); }
  }
  return serveFileRange({
    filePath: filename,
    contentType: type,
    request,
    memoryBuffer,
    maxChunkBytes: DEFAULT_CHUNK_BYTES
  });
}

function register(channel, action) {
  // 同一批处理函数喂两个入口：桌面窗口走 IPC，手机走局域网 HTTP。
  // 手机那边能调哪些由 web-policy.cjs 决定，这里只管把手伸出去。
  channelHandlers.set(channel, action);
  ipcMain.handle(`desk:${channel}`, async (event, ...args) => {
    // 页面路由用 #/… 换页，片段不改变文档；比较时去掉片段仍然是同一个页面。
    if (event.sender !== win.webContents || event.senderFrame?.url.split('#')[0] !== page) throw new Error('来源无效。');
    try {
      return { value: await action(...args) };
    } catch (error) {
      return { error: error.message };
    }
  });
}

// 读一个 JSON 文件：坏掉就备份原文件、返回空值，别让一个坏字节把整个应用卡死。
function readJsonFile(file, { array = false, label = '文件' } = {}) {
  if (!file || !fs.existsSync(file)) return array ? [] : {};
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return array ? [] : {}; }
  try {
    const parsed = JSON.parse(raw);
    if (array && !Array.isArray(parsed)) throw new Error('不是数组');
    if (!array && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('不是对象');
    return parsed;
  } catch (error) {
    const backup = file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
    try { fs.writeFileSync(backup, raw, 'utf8'); } catch { /* 备份失败也要继续启动 */ }
    const message = label + '读不出来（' + error.message + '），已备份到 ' + path.basename(backup) + '。';
    libraryWarning = libraryWarning ? libraryWarning + ' ' + message : message;
    console.warn(message);
    return array ? [] : {};
  }
}

let libraryWarning = '';

const {
  envStatus, onboardingStatus, saveOnboardingState, testModelConnection,
  lanStatus, workspaceSettings: baseWorkspaceSettings, setTranscribeOptions: baseSetTranscribeOptions,
  deliveryStatus, saveDeliverySettings, deliverNote,
  searchStatus, saveSearchSettings, webSearch, probeModels
} = createSystemHandlers({
  app, safeStorage, getWorkspace: () => workspace, saveWorkspace,
  getWebServer: () => webServer, findProject, currentModelSettings,
  downloadDirectory, cookiesPath
});

// 启动探测只读本机回环的 /v1/models：用 node:http 直连，不走渲染层的 fetch，
// 这样把 fetch 当外发探针的测试不会把「本机健康检查」误判成联网请求。
function readLoopbackModels(baseUrl, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + '/models');
    // socket 空闲超时挡不住「慢慢滴数据」的服务，另加一条绝对预算。
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(budget); fn(value); };
    const budget = setTimeout(() => { request.destroy(new Error('探测超时')); finish(reject, new Error('探测超时')); }, timeoutMs + 400);
    const request = http.get({ host: url.hostname, port: url.port, path: url.pathname, timeout: timeoutMs }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        finish(reject, new Error('HTTP ' + response.statusCode));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) request.destroy(new Error('模型列表过大'));
      });
      response.on('end', () => {
        try {
          const payload = JSON.parse(body);
          const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
          finish(resolve, list.map(item => (typeof item === 'string' ? item : item?.id || item?.name || '')).filter(Boolean));
        } catch (error) {
          finish(reject, error);
        }
      });
    });
    const rejectOnce = error => finish(reject, error);
    request.on('timeout', () => request.destroy(new Error('探测超时')));
    request.on('error', rejectOnce);
  });
}

async function probeStartupLocalModel() {
  const endpoints = [[8080, 'llama.cpp'], [11434, 'Ollama'], [8000, 'vLLM / SGLang'], [1234, 'LM Studio']];
  for (const [port, service] of endpoints) {
    if (modelStatus().configured) return null;
    const baseUrl = 'http://127.0.0.1:' + port + '/v1';
    try {
      const models = await readLoopbackModels(baseUrl);
      const model = models.find(name => name.length <= 200 && !/[\x00-\x1f]/.test(name));
      if (model && !modelStatus().configured) return { baseUrl, service, port, model };
    } catch (error) {
      // 探测失败不打扰用户，但留一行日志，端口被占／鉴权变化时能查。
      console.warn('[pianke] 本机模型探测失败 ' + port + '：' + (error?.message || error));
    }
  }
  return null;
}

function workspaceSettings() { return { ...baseWorkspaceSettings(), exportDir: exportDirectory() }; }
function setTranscribeOptions(input) {
  if (input && Object.prototype.hasOwnProperty.call(input, 'exportDir') && input.exportDir !== '') validateExportDir(input.exportDir);
  baseSetTranscribeOptions(input);
  if (input && Object.prototype.hasOwnProperty.call(input, 'exportDir')) saveWorkspace({ ...workspace, exportDir: input.exportDir });
  return workspaceSettings();
}

const {
  translateProject, setProjectTranslationTrack, removeProjectTranslationTrack,
  importSubtitleTrack, composeProject, saveComposed, exportXhsCards
} = createStudioHandlers({
  app, dialog, getWin: () => win, jobs, findProject, put, currentModelSettings,
  safeFileName, protectMediaFiles, recordExport
});

const {
  mergeProjects, extractCoursewareExport, transcribeProject
} = createProjectHandlers({
  app, dialog, getWin: () => win, getWebServer: () => webServer, jobs,
  findProject, put, protectMediaFiles, safeFileName, recordExport,
  withUsableMedia, workspaceSettings, currentModelSettings, hasAudioStream
});

const {
  deleteProjectCustomSummary, batchGenerate, askAboutFrame,
  summarizeVideoFrames, ocrSubtitles, translateVision
} = createAiHandlers({
  app, jobs, findProject, put, generateNote, withUsableMedia, visionModelSettings, transcribeProject
});

const {
  baiduStatus,
  baiduQrStart,
  baiduQrPoll,
  baiduCookieLogin,
  baiduCookieLogout,
  baiduShareOpen,
  baiduShareList,
  baiduShareImport,
  baiduShareCancel,
  panCaptchaSubmit,
  quarkStatus,
  quarkQrStart,
  quarkQrPoll,
  quarkCookieLogin,
  quarkCookieLogout,
  quarkShareOpen,
  quarkShareList,
  quarkShareImport,
  quarkShareCancel,
  quarkCleanupTemp
} = createPanHandlers({
  app,
  safeStorage,
  getWin: () => win,
  getWebServer: () => webServer,
  getBaiduSettings: () => baiduSettings,
  writeBaiduSettings,
  baiduStatus: baseBaiduStatus,
  downloadDirectory,
  parseSubtitles,
  decodeSubtitles,
  put,
  defaultPrompt,
  notifyProjects,
  getCollections: () => collections,
  saveCollections,
  collectionTools
});

async function exportPptx(id, options = {}) {
  const project = findProject(id);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  if (!project.mediaPath) throw new Error('请先导入视频。');
  if (!(await pptxStatusAsync()).ready) throw new Error('还没有 PPTX 环境（python-pptx），先安装后再试。');
  const picked = await resolveSaveTarget(win, {
    title: '导出 PPT 演示', defaultPath: safeFileName(project.title, '课件') + '.pptx',
    filters: [{ name: 'PowerPoint 演示', extensions: ['pptx'] }]
  }, options?.savePath, options?.overwrite === true);
  if (!picked) return false;
  await protectMediaFiles(picked.filePath);
  if (jobs.has(id)) throw new Error('这个项目正在处理。');
  jobs.add(id);
  let temp;
  try {
    temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'pianke-deck-'));
    const collected = await withUsableMedia(project, source => collectSlides({
      mediaPath: source, segments: project.segments, directory: temp
    }));
    const result = await renderExportFile(picked, temp, filePath => buildPptx({ title: project.title, slides: collected.slides, filePath }));
    recordExport(project, 'pptx', result.file);
    return result;
  } finally {
    jobs.delete(id);
    if (temp) await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

// 令牌跨重启复用：手机上存的书签才不会因为关一次电脑就作废。
function readLanToken() {
  try {
    const saved = JSON.parse(fs.readFileSync(lanTokenPath, 'utf8'));
    if (saved && typeof saved.token === 'string' && saved.token.length >= 32) return saved.token;
  } catch { /* 没有文件或读到坏的：生成新的 */ }
  return '';
}

function writeLanToken(token) {
  try {
    const temporary = lanTokenPath + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ token }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, lanTokenPath);
  } catch (error) {
    // 写不进去只影响「重启后书签还在不在」，不该拦住启动。
    console.warn('[片刻] 手机访问令牌没能存下来：' + (error?.message || error));
  }
}

async function startWebServer() {
  // 回归测试会一口气开三四个实例，每个都去监听端口既拖慢启动、又可能撞上
  // Windows 防火墙的重复确认，最后表现为随机超时。桌面回归测试不测手机端，
  // 局域网那套由 tests/web.test.cjs 单独覆盖，这里直接跳过。
  if (process.env.PIANKE_NO_WEB === '1') return null;
  try {
    const saved = readLanToken();
    const candidate = createWebServer({
      root: __dirname,
      handlers: channelHandlers,
      serveMedia,
      isAllowed: webPolicy.isAllowed,
      denyReason: webPolicy.denyReason,
      token: saved
    });
    const status = await candidate.start();
    webServer = candidate;
    if (!saved) writeLanToken(status.token);
    // 启动日志里直接给地址，不想开设置页的时候也能照抄。
    console.log('[片刻] 手机访问：' + (status.primary ? status.primary.url : '这台机器没有局域网地址'));
    return status;
  } catch (error) {
    // 起不来只影响手机端，桌面版照常，别把启动流程带崩。
    console.warn('[片刻] 局域网 Web 版没起来：' + (error?.message || error));
    webServer = null;
    return null;
  }
}

async function start() {
  libraryPath = path.join(app.getPath('userData'), 'library.json');
  exportsPath = path.join(app.getPath('userData'), 'exports.json');
  jobsPath = path.join(app.getPath('userData'), 'jobs.json');
  collectionsPath = path.join(app.getPath('userData'), 'collections.json');
  workspacePath = path.join(app.getPath('userData'), 'workspace.json');
  collections = readJsonFile(collectionsPath, { array: true, label: '合集' })
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string');
  settingsPath = path.join(app.getPath('userData'), 'model-settings.json');
  baiduSettingsPath = path.join(app.getPath('userData'), 'baidu-settings.json');
  baiduSettings = readJsonFile(baiduSettingsPath, { label: '网盘配置' });
  lanTokenPath = path.join(app.getPath('userData'), 'lan-token.json');
  modelSettings = readJsonFile(settingsPath, { label: '模型配置' });
  workspace = readJsonFile(workspacePath, { label: '工作区配置' });
  if (!Array.isArray(workspace.watchFolders)) workspace.watchFolders = [];
  // 记账钩子挂在这里：所有走 content.cjs 的模型调用都会经过它，
  // 不用去十几个调用点各写一遍。
  onUsage(entry => recordUsage(entry));
  projects = readJsonFile(libraryPath, { array: true, label: '项目库' })
    .filter(project => project && typeof project === 'object' && typeof project.id === 'string')
    .map(migrateProjectTranslations);
  rebuildProjectIndex(projects);
  if (!projects.length) sample();
  // Refresh the bundled demo path when the portable directory moves.
  const demo = projects.find(project => project.id === 'demo');
  if (demo && (demo.bundledMedia ?? !demo.mediaRevision)) demo.mediaPath = path.join(__dirname, 'demo', 'demo.mp4');
  await sweepUnusedRecordings();
  for (const folder of workspace.watchFolders) watchFolder(folder);

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = details.mediaTypes || [];
    callback(permission === 'media' && contents === win?.webContents && Boolean(recording) &&
      (recording.kind !== 'audio' || !types.includes('video')));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === 'media' && contents === win?.webContents && Boolean(recording) &&
    (recording.kind !== 'audio' || details?.mediaType !== 'video'));
  // Screen capture uses the source the user picked in the record panel.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!recording || recording.kind !== 'screen') return callback({});
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      // Falling back to a whole screen would record content the user did not pick.
      const source = displaySourceId
        ? sources.find(item => item.id === displaySourceId)
        : sources.find(item => item.id.startsWith('screen:')) || sources[0];
      if (!source) return callback({});
      const response = { video: source };
      if (process.platform === 'win32') response.audio = 'loopback';
      callback(response);
    } catch { callback({}); }
  });
  protocol.handle('pianke-media', serveMedia);
  const isCaptureSender = event => capturePermission.isSender(event, captureWin?.webContents);
  ipcMain.handle('capture-microphone-arm', event => {
    if (!isCaptureSender(event)) return false;
    capturePermission.arm(event.sender);
    return true;
  });
  ipcMain.handle('capture-microphone-clear', event => {
    if (isCaptureSender(event)) capturePermission.clear(event.sender);
  });
  ipcMain.handle('capture-save', (event, bytes, seconds) => {
    if (!isCaptureSender(event)) throw new Error('来源无效。');
    return saveCapture(bytes, seconds);
  });
  ipcMain.handle('capture-close', event => {
    if (isCaptureSender(event)) captureWin.close();
    return true;
  });
  register('list', () => ({ projects: projects.map(present), collections, libraryWarning, ...modelStatus() }));
  register('collections', modifyCollections);
  register('modelStatus', modelStatus);
  register('saveModelSettings', saveModelSettings);
  register('testModelConnection', input => testModelConnection(resolveTestModelInput(input)));
  register('onboardingStatus', onboardingStatus);
  register('saveOnboardingState', input => saveOnboardingState(input || {}));
  register('probeModels', input => input?.startup === true ? probeStartupLocalModel() : probeModels(resolveProbeModelInput(input)));
  register('importFiles', importFiles);
  register('importBatch', importBatch);
  register('beginRecording', beginRecording);
  register('appendRecording', appendRecording);
  register('finishRecording', finishRecording);
  register('displaySources', displaySources);
  register('selectDisplaySource', selectDisplaySource);
  register('burnSubtitles', burnProjectSubtitles);
  register('watchList', () => watchState());
  register('workspaceSettings', () => workspaceSettings());
  register('chooseDownloadDir', () => chooseDownloadDir());
  register('resetDownloadDir', () => resetDownloadDir());
  register('chooseCookiesFile', () => chooseCookiesFile());
  register('clearCookiesFile', () => clearCookiesFile());
  register('loginSiteCookies', loginSiteCookies);
  register('watchAdd', watchAdd);
  register('watchRemove', watchRemove);
  register('removeProject', removeProject);
  register('probeOnline', probeOnlineTarget);
  register('importOnline', importOnlineProject);
  register('importOnlineBatch', importOnlineBatchProjects);
  register('downloadProjectMedia', downloadProjectMedia);
  register('importPodcast', importPodcastProject);
  register('importPdf', importPdfProject);
  register('importTextProject', importTextProject);
  register('cancelOnline', () => { onlineController?.abort(); return true; });
  register('baiduStatus', () => baiduStatus());
  register('baiduSaveApp', saveBaiduApp);
  register('baiduAuthUrl', () => baiduAuthLink());
  register('baiduAuthorize', baiduAuthorize);
  register('baiduList', baiduList);
  register('baiduImport', baiduImportFiles);
  register('baiduCancel', () => cancelBaiduImport());
  register('baiduQrStart', baiduQrStart);
  register('baiduQrPoll', baiduQrPoll);
  register('baiduCookieLogin', baiduCookieLogin);
  register('baiduCookieLogout', baiduCookieLogout);
  register('baiduShareOpen', baiduShareOpen);
  register('baiduShareList', baiduShareList);
  register('baiduShareImport', baiduShareImport);
  register('baiduShareCancel', baiduShareCancel);
  register('panCaptchaSubmit', panCaptchaSubmit);
  register('quarkStatus', quarkStatus);
  register('quarkQrStart', quarkQrStart);
  register('quarkQrPoll', quarkQrPoll);
  register('quarkCookieLogin', quarkCookieLogin);
  register('quarkCookieLogout', quarkCookieLogout);
  register('quarkShareOpen', quarkShareOpen);
  register('quarkShareList', quarkShareList);
  register('quarkShareImport', quarkShareImport);
  register('quarkShareCancel', quarkShareCancel);
  register('quarkCleanupTemp', quarkCleanupTemp);
  register('usageSummary', () => usageSummary());
  register('saveUsagePrices', saveUsagePrices);
  register('update', (id, change) => {
    if (jobs.has(id)) throw new Error('这个项目正在生成，请稍后保存。');
    const project = { ...findProject(id) };
    if (typeof change.title === 'string' && change.title.trim()) project.title = change.title.trim().slice(0, 300);
    if (typeof change.prompt === 'string') project.prompt = change.prompt.slice(0, 18000);
    if (change.tags !== undefined) {
      if (!Array.isArray(change.tags) || change.tags.length > 20 || change.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 50)) throw new Error('标签无效。');
      project.tags = [...new Set(change.tags.map(tag => tag.trim()))];
    }
    if (change.segments !== undefined) {
      const segments = validateSegments(change.segments, project);
      const originals = new Map(project.segments.map(segment => [segment.id, segment.text]));
      // 改字、拆句、合并、删句都会让逐句译文失去对应关系，整份译文作废。
      const reshaped = segments.length !== project.segments.length ||
        segments.some(segment => !originals.has(segment.id) || originals.get(segment.id) !== segment.text);
      if (reshaped) {
        project.translation = null;
        project.translations = {};
        project.activeTranslationLang = '';
      }
      project.segments = segments;
      project.review = studio.pruneReview(project.review, segments);
    }
    if (change.review !== undefined) {
      if (!change.review || typeof change.review !== 'object' || Array.isArray(change.review)) throw new Error('校对记录无效。');
      project.review = studio.pruneReview(change.review, project.segments);
    }
    if (change.learning !== undefined) {
      // 只接导图节点改名这一种编辑。章节/学习卡是模型产出的结构化数据，
      // 整包覆盖会把引用关系改坏，所以其它字段一律不认。
      const nextMap = change.learning && typeof change.learning === 'object' ? change.learning.mindMap : undefined;
      if (nextMap !== undefined) project.learning = { ...project.learning, mindMap: validateMindMap(nextMap, project) };
    }
    if (change.proofread !== undefined) {
      if (!Array.isArray(change.proofread)) throw new Error('校对改动记录无效。');
      // 只留最近 200 条，别让库文件被历史无限撑大。
      project.proofread = change.proofread.slice(0, 200).map((entry, index) => {
        if (!entry || typeof entry !== 'object') throw new Error('校对改动记录无效。');
        const { id, before, after } = entry;
        if (typeof id !== 'string' || !id.trim() || typeof before !== 'string' || typeof after !== 'string') {
          throw new Error('第 ' + (index + 1) + ' 条校对记录无效。');
        }
        if (before.length > 20000 || after.length > 20000) throw new Error('校对记录里有过长的句子。');
        return { id, before, after, at: typeof entry.at === 'string' ? entry.at : new Date().toISOString() };
      });
    }
    return put(project);
  });
  register('generate', generateNote);
  register('jobList', jobList);
  register('jobRetry', id => jobRetry(id));
  register('batchGenerate', batchGenerate);
  register('mergeProjects', input => mergeProjects(input));
  register('summarizeWeb', input => summarizeWeb(input));
  register('polishText', input => polishText(input));
  register('saveText', input => saveText(input));
  register('searchLibrary', searchLibrary);
  register('setActiveProject', id => setActiveProject(id));
  register('openCapture', () => openCapture());
  try { globalShortcut.register('CommandOrControl+Shift+Space', () => openCapture()); } catch { /* shortcut may be taken */ }
  register('tagList', tagOverview);
  register('tagRename', input => tagRename(input));
  register('tagDelete', tag => tagDelete(tag));
  register('exportList', exportList);
  register('exportOpen', exportOpen);
  register('subtitleCoverage', (id, duration) => subtitleCoverage(findProject(id).segments, Number(duration)));
  register('promptRules', promptRules);
  register('speakerGroups', id => groupBySpeaker(findProject(id).segments));
  register('savePromptRules', savePromptRules);
  register('promptPresets', promptPresetList);
  register('savePromptPreset', savePromptPreset);
  register('deletePromptPreset', deletePromptPreset);
  register('askFrame', askAboutFrame);
  register('summarizeFrames', summarizeVideoFrames);
  register('askProjects', askProjects);
  register('agent', runAgentAnswer);
  register('createPodcast', createPodcast);
  register('savePodcast', savePodcast);
  register('exportPodcast', exportPodcast);
  register('cancelPodcast', id => { podcastControllers.get(id)?.abort(); return true; });
  register('generateLearning', generateLearning);
  register('incrementalRecompute', (id, opts) => recomputeProjectIncremental(id, opts || {}));
  register('dagStatus', id => getProjectDagStatus(id));
  register('updateFlashcard', input => updateFlashcard(input));
  register('translate', translateProject);
  register('setTranslationTrack', setProjectTranslationTrack);
  register('removeTranslationTrack', removeProjectTranslationTrack);
  register('importSubtitleTrack', importSubtitleTrack);
  register('deleteCustomSummary', deleteProjectCustomSummary);
  register('listVersions', (id, kind) => versionHistory.listVersions(findProject(id), kind));
  register('diffVersion', (id, versionId) => versionHistory.diffVersionWithCurrent(findProject(id), versionId));
  register('restoreVersion', (id, versionId) => {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    return put(versionHistory.restoreVersion(project, versionId));
  });
  register('deleteVersion', (id, versionId) => {
    const project = findProject(id);
    if (jobs.has(id)) throw new Error('这个项目正在处理，请稍后再试。');
    return put(versionHistory.deleteVersion(project, versionId));
  });
  register('transcribe', (id, input) => transcribeProject(id, input || {}));
  register('ocrSubtitles', ocrSubtitles);
  register('translateVision', translateVision);
  register('courseware', extractCoursewareExport);
  register('visualPreview', id => {
    const project = findProject(id);
    return { infographic: renderInfographic(project), chart: renderChart(project) };
  });
  register('exportInfographic', (id, options) => saveStatic(id, 'infographic', options));
  register('exportChart', (id, options) => saveStatic(id, 'chart', options));
  register('exportAnim', exportAnimation);
  register('createPhotoStory', createPhotoStory);
  register('pickImages', pickImages);
  register('pptxStatus', pptxStatusAsync);
  register('envStatus', envStatus);
  register('openExternal', href => {
    const target = new URL(String(href));
    if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('只允许打开网页链接。');
    return shell.openExternal(target.href);
  });
  register('webSearch', query => webSearch(query));
  register('searchStatus', searchStatus);
  register('saveSearchSettings', saveSearchSettings);
  register('deliveryStatus', deliveryStatus);
  register('saveDeliverySettings', saveDeliverySettings);
  register('deliverNote', (id, input) => deliverNote(id, input || {}));
  register('exportPptx', exportPptx);
  register('annotation', editAnnotation);
  register('saveFrame', saveFrame);
  register('saveClip', saveClip);
  register('exportAudio', exportAudio);
  register('saveComposed', (id, input) => saveComposed(id, input || {}));
  register('setTranscribeOptions', input => setTranscribeOptions(input || {}));
  register('pickWhisperDir', () => pickWhisperDir());
  register('productionOpen', productionOpen);
  register('productionCreate', productionCreate);
  register('productionSave', productionSave);
  register('productionClone', productionClone);
  register('productionSelect', productionSelect);
  register('productionStart', productionStart);
  register('productionJob', productionJob);
  register('productionExport', productionExport);
  register('exportFile', exportFile);
  register('exportAllSubtitles', (id, options) => exportAllSubtitles(id, options || {}));
  register('exportSubtitlesBatch', input => exportSubtitlesBatch(input || {}));
  register('studioCompute', (action, payload) => studioCompute(action, payload));
  register('proofread', (id, input) => proofreadProject(id, input));
  register('subtitleFile', () => pickSubtitleFile());
  register('composeProject', (id, input) => composeProject(id, input || {}));
  register('vaultStatus', vaultState);
  register('vaultChoose', vaultChoose);
  register('vaultClear', vaultClear);
  register('exportVault', exportToVault);
  register('feedList', feedList);
  register('feedAdd', feedAdd);
  register('feedRemove', feedRemove);
  register('feedCheck', feedCheck);
  register('imageStatus', imageStatus);
  register('saveImageSettings', saveImageSettings);
  register('generateImages', generateProjectImages);
  register('exportXhsCards', (id, input) => exportXhsCards(id, input || {}));
  register('demo', sample);
  register('lanStatus', lanStatus);

  win = new BrowserWindow({
    width: 1400, height: 925, minWidth: 820, minHeight: 620, show: false,
    backgroundColor: '#f4f2eb', title: '片刻', icon: path.join(__dirname, 'pianke.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  // A closed window or a crashed renderer must not keep the recorder locked.
  win.on('close', () => {
    abortRecording();
    if (loginWin && !loginWin.isDestroyed()) loginWin.close();
  });
  win.webContents.on('render-process-gone', () => { abortRecording(); });
  win.once('ready-to-show', () => win.show());
  await win.loadFile(path.join(__dirname, 'index.html'));
  // 桌面窗口起来之后再挂 HTTP 服务，桌面版不受它影响。
  await startWebServer();
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('片刻启动失败', error.message);
    app.quit();
  });
} else {
  app.quit();
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  onlineController?.abort();
  baiduController?.abort();
  if (loginWin && !loginWin.isDestroyed()) loginWin.destroy();
  for (const controller of podcastControllers.values()) controller.abort();
  photoStoryController?.abort();
  for (const watcher of watchers.values()) watcher.close();
  abortRecording();
  production?.close();
  webServer?.close();
  webServer = null;
});
