'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveTranscribePython } = require('../transcribe.cjs');
const { composeDocument, blockOptions } = require('../compose.cjs');
const { deliverToNotion, buildObsidianUri, deliverToWebhook } = require('../exporters/deliver.cjs');
const { searchWeb, normalizeProvider, TAVILY_DEFAULT_ENDPOINT } = require('../web-search.cjs');
const { modelsUrl, authHeaders, isLocalBaseUrl } = require('../chat-api.cjs');

function probeCommand(command, args) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawn(command, args, { windowsHide: true });
    } catch (error) {
      done({ ok: false, detail: error.message });
      return;
    }
    let output = '';
    const collect = chunk => {
      if (output.length < 400) output += String(chunk);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', error => done({ ok: false, detail: error.code === 'ENOENT' ? '未找到可执行文件' : error.message }));
    child.on('close', code => done({ ok: code === 0, detail: output.split('\n')[0].trim().slice(0, 120) }));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      done({ ok: false, detail: '检查超时' });
    }, 5000);
    timer.unref?.();
  });
}

function endpointOrigin(endpoint) {
  if (!/^https?:\/\//i.test(endpoint) || /[\s\\?#]/.test(endpoint)) return '';
  try {
    const url = new URL(endpoint);
    return url.username || url.password ? '' : url.origin;
  } catch { return ''; }
}

function readSearchSettings(workspace) {
  const saved = workspace.search || {};
  const provider = normalizeProvider(saved.provider);
  if (saved.providers) return { ...saved, provider };
  const endpoint = typeof saved.endpoint === 'string' ? saved.endpoint.trim() : '';
  const keyEnc = typeof saved.keyEnc === 'string' ? saved.keyEnc : '';
  const providers = {};
  if (provider === 'tavily') {
    const requiresKeyReentry = Boolean(keyEnc && endpoint && endpointOrigin(endpoint) !== endpointOrigin(TAVILY_DEFAULT_ENDPOINT));
    providers.tavily = { endpoint, keyEnc, requiresKeyReentry };
    return { provider, providers };
  }
  if (provider === 'searxng') providers.searxng = { endpoint };
  const unassignedEndpoint = provider === 'searxng' ? '' : endpoint;
  if (!unassignedEndpoint && !keyEnc) return { provider, providers };
  return { provider, providers, legacyUnassigned: { endpoint: unassignedEndpoint, keyEnc } };
}

function createSystemHandlers(ctx) {
  const {
    app, safeStorage, getWorkspace, saveWorkspace, getWebServer,
    findProject, currentModelSettings, downloadDirectory, cookiesPath
  } = ctx;

  function workspaceSettings() {
    const workspace = getWorkspace();
    return {
      downloadDir: downloadDirectory(),
      defaultDownloadDir: path.join(app.getPath('userData'), 'downloads'),
      custom: Boolean(typeof workspace.downloadDir === 'string' && workspace.downloadDir.trim()),
      transcribeProvider: workspace.transcribeProvider === 'cloud' ? 'cloud' : 'local',
      transcribeSize: typeof workspace.transcribeSize === 'string' && workspace.transcribeSize ? workspace.transcribeSize : 'small',
      whisperModelDir: typeof workspace.whisperModelDir === 'string' ? workspace.whisperModelDir : '',
      cookiesFile: cookiesPath(),
      cookiesMissing: Boolean(typeof workspace.cookiesFile === 'string' && workspace.cookiesFile.trim() && !fs.existsSync(workspace.cookiesFile.trim()))
    };
  }

  function setTranscribeOptions(input) {
    const workspace = getWorkspace();
    const provider = input?.provider === 'cloud' ? 'cloud' : input?.provider === 'local' ? 'local' : (workspace.transcribeProvider === 'cloud' ? 'cloud' : 'local');
    const size = String(input?.size || 'small');
    if (!['tiny', 'base', 'small', 'medium', 'large-v3'].includes(size)) throw new Error('未知的转写模式。');
    const directory = typeof input?.modelDir === 'string' ? input.modelDir.trim() : '';
    saveWorkspace({ ...workspace, transcribeProvider: provider, transcribeSize: size, whisperModelDir: directory });
    return workspaceSettings();
  }

  function deliveryStatus() {
    const workspace = getWorkspace();
    const saved = workspace.delivery && typeof workspace.delivery === 'object' ? workspace.delivery : {};
    return {
      notionConfigured: Boolean(saved.notionTokenEnc),
      notionParentId: typeof saved.notionParentId === 'string' ? saved.notionParentId : '',
      obsidianVault: typeof saved.obsidianVault === 'string' ? saved.obsidianVault : '',
      webhookUrl: typeof saved.webhookUrl === 'string' ? saved.webhookUrl : '',
      webhookHasSecret: Boolean(saved.webhookSecretEnc)
    };
  }

  function saveDeliverySettings(input) {
    const workspace = getWorkspace();
    const current = workspace.delivery && typeof workspace.delivery === 'object' ? workspace.delivery : {};
    const notionParentId = typeof input?.notionParentId === 'string' ? input.notionParentId.trim().slice(0, 120) : (current.notionParentId || '');
    const obsidianVault = typeof input?.obsidianVault === 'string' ? input.obsidianVault.trim().slice(0, 120) : (current.obsidianVault || '');
    const webhookUrl = typeof input?.webhookUrl === 'string' ? input.webhookUrl.trim().slice(0, 500) : (current.webhookUrl || '');
    if (webhookUrl) {
      let parsed;
      try { parsed = new URL(webhookUrl); } catch { throw new Error('Webhook 地址格式无效。'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Webhook 只支持 http 或 https 地址。');
    }
    const encryptField = (raw, existing) => {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) return existing || '';
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法保存密钥。');
      return safeStorage.encryptString(trimmed).toString('base64');
    };
    const notionTokenEnc = input?.clearNotionToken ? '' : encryptField(input?.notionToken, current.notionTokenEnc);
    const webhookSecretEnc = input?.clearWebhookSecret ? '' : encryptField(input?.webhookSecret, current.webhookSecretEnc);
    saveWorkspace({
      ...workspace,
      delivery: { notionTokenEnc, notionParentId, obsidianVault, webhookUrl, webhookSecretEnc }
    });
    return deliveryStatus();
  }

  function decryptField(encoded) {
    if (!encoded || !safeStorage.isEncryptionAvailable()) return '';
    try { return safeStorage.decryptString(Buffer.from(encoded, 'base64')); } catch { return ''; }
  }

  async function deliverNote(id, input = {}) {
    const project = findProject(id);
    const target = String(input?.target || '').trim().toLowerCase();
    if (!['notion', 'obsidian', 'webhook'].includes(target)) throw new Error('请选择投递目标（notion / obsidian / webhook）。');
    const composed = composeDocument(project, {
      blocks: blockOptions(input?.blocks),
      stripTimestamps: Boolean(input?.stripTimestamps),
      transcriptTimestamps: input?.transcriptTimestamps !== false,
      customSummaryIds: input?.customSummaryIds,
      trackLang: input?.trackLang
    });
    if (!composed.markdown) throw new Error('没有勾选任何有内容的块。');
    const workspace = getWorkspace();
    const saved = workspace.delivery && typeof workspace.delivery === 'object' ? workspace.delivery : {};

    if (target === 'notion') {
      const token = decryptField(saved.notionTokenEnc);
      return deliverToNotion({
        token,
        parentPageId: saved.notionParentId || '',
        title: project.title,
        markdown: composed.markdown
      });
    }
    if (target === 'obsidian') {
      return buildObsidianUri({
        vault: saved.obsidianVault || '',
        title: project.title,
        markdown: composed.markdown
      });
    }
    return deliverToWebhook({
      url: saved.webhookUrl || '',
      secret: decryptField(saved.webhookSecretEnc),
      payload: {
        projectId: project.id,
        title: project.title,
        sections: composed.sections,
        markdown: composed.markdown,
        sentAt: new Date().toISOString()
      }
    });
  }

  function searchStatus(selection) {
    const saved = readSearchSettings(getWorkspace());
    const provider = selection === undefined ? saved.provider : normalizeProvider(selection);
    const settings = saved.providers[provider] || {};
    const endpoint = provider === 'searxng' || provider === 'tavily' ? (settings.endpoint || '') : '';
    const invalidEndpoint = Boolean(endpoint && !endpointOrigin(endpoint));
    const requiresKeyReentry = provider === 'tavily' && Boolean(settings.requiresKeyReentry);
    const keyUnavailable = provider === 'tavily' && !requiresKeyReentry && Boolean(settings.keyEnc) && !decryptField(settings.keyEnc);
    let hasKey = provider === 'tavily' && Boolean(settings.keyEnc) && !requiresKeyReentry && !keyUnavailable;
    if (provider === 'deepseek') {
      try { hasKey = Boolean(currentModelSettings('deepseek').key); } catch { hasKey = false; }
    }
    return {
      provider,
      activeProvider: saved.provider,
      endpoint: invalidEndpoint ? '' : endpoint,
      hasKey,
      requiresKeyReentry,
      keyUnavailable,
      invalidEndpoint,
      legacyUnassigned: Boolean(saved.legacyUnassigned)
    };
  }

  function saveSearchSettings(input) {
    const workspace = getWorkspace();
    const provider = normalizeProvider(input?.provider);
    const saved = readSearchSettings(workspace);
    const providers = { ...saved.providers };
    if (provider === 'searxng' || provider === 'tavily') {
      const current = providers[provider] || {};
      const endpoint = typeof input?.endpoint === 'string' ? input.endpoint.trim() : (current.endpoint || '');
      if (typeof input?.endpoint === 'string' && endpoint && (endpoint.length > 500 || !endpointOrigin(endpoint))) {
        throw new Error('检索地址无效。请填写不带用户名、密码、查询参数或片段的 http(s) 地址。');
      }
      if (provider === 'tavily') {
        const rawKey = typeof input?.key === 'string' ? input.key.trim() : '';
        let keyEnc = current.keyEnc || '';
        let requiresKeyReentry = Boolean(current.requiresKeyReentry);
        if (input?.clearKey) {
          keyEnc = '';
          requiresKeyReentry = false;
        } else if (rawKey) {
          if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，无法保存密钥。');
          keyEnc = safeStorage.encryptString(rawKey).toString('base64');
          requiresKeyReentry = false;
        } else if (keyEnc && endpointOrigin(endpoint || TAVILY_DEFAULT_ENDPOINT) !== endpointOrigin(current.endpoint || TAVILY_DEFAULT_ENDPOINT)) {
          throw new Error('Tavily 地址换了站点，请重新填写 Tavily 密钥或清除已保存的密钥。');
        }
        providers.tavily = { endpoint, keyEnc, requiresKeyReentry };
      } else {
        providers.searxng = { endpoint };
      }
    }
    saveWorkspace({ ...workspace, search: { ...saved, provider, providers } });
    return searchStatus();
  }

  async function webSearch(query) {
    const { provider, providers } = readSearchSettings(getWorkspace());
    const settings = providers[provider] || {};
    const endpoint = provider === 'searxng' || provider === 'tavily' ? (settings.endpoint || '') : '';
    if (endpoint && !endpointOrigin(endpoint)) throw new Error('检索地址无效，请到设置里修改。');
    let key = '';
    if (provider === 'deepseek') {
      key = currentModelSettings('deepseek').key;
    } else if (provider === 'tavily') {
      if (settings.requiresKeyReentry) throw new Error('旧版 Tavily 自定义地址的密钥归属无法确认，请到设置里重新填写 Tavily 密钥。');
      key = decryptField(settings.keyEnc);
      if (settings.keyEnc && !key) throw new Error('保存的检索密钥无法解密，请到设置里重新填写。');
    }
    return searchWeb({ provider, query, endpoint, key });
  }

  async function envStatus() {
    const { ffmpeg, ffprobe, ytdlp } = require('../media-tools.cjs');
    const python = resolveTranscribePython();
    const productionRoot = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Pianke', 'production-python');
    const productionPython = path.join(productionRoot, 'Scripts', 'python.exe');
    const productionOk = fs.existsSync(productionPython) || fs.existsSync(productionRoot);
    const asr = await probeCommand(python, ['-c', 'import faster_whisper, zhconv; print("ok")']);
    const asrDetail = asr.ok ? '已安装' : '缺少 faster-whisper 或 zhconv';
    const [ff, fp, yt, py] = await Promise.all([
      probeCommand(ffmpeg(), ['-version']),
      probeCommand(ffprobe(), ['-version']),
      probeCommand(ytdlp(), ['--version']),
      probeCommand(python, ['--version'])
    ]);
    return {
      items: [
        { key: 'ffmpeg', label: 'ffmpeg', ok: ff.ok, detail: ff.detail, hint: '截图、导出片段、烧录字幕' },
        { key: 'ffprobe', label: 'ffprobe', ok: fp.ok, detail: fp.detail, hint: '读取时长与画面信息' },
        { key: 'ytdlp', label: 'yt-dlp', ok: yt.ok, detail: yt.detail, hint: '链接导入' },
        { key: 'python', label: 'Python（转写）', ok: py.ok, detail: py.detail, hint: '语音转字幕；可用 PIANKE_PYTHON 指定' },
        { key: 'asr', label: '语音模型依赖', ok: asr.ok, detail: asrDetail, hint: 'faster-whisper + zhconv；zhconv 负责把繁体转简体（pip install faster-whisper zhconv）' },
        {
          key: 'production',
          label: '制作环境',
          ok: productionOk,
          detail: productionOk ? '已安装' : '未安装',
          hint: '视频制作的分镜与渲染'
        }
      ]
    };
  }

  function lanStatus() {
    const webServer = getWebServer();
    if (!webServer) {
      return { enabled: false, port: 0, urls: [], token: '', primary: null, clientCount: 0, web: false };
    }
    return { enabled: true, ...webServer.listening(), web: false };
  }

  async function probeModels(input = {}, { startup = false } = {}) {
    const rawUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : '';
    if (!rawUrl) throw new Error('请先填写接口地址，例如 http://127.0.0.1:11434/v1。');
    let parsed;
    try { parsed = new URL(rawUrl); } catch { throw new Error('接口地址格式无效。'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('接口地址必须是 http 或 https。');

    const key = typeof input?.key === 'string' ? input.key.trim() : '';
    const fetchImpl = input?.fetchImpl || globalThis.fetch;
    const url = modelsUrl('compat', rawUrl);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: authHeaders(key),
        redirect: startup ? 'error' : 'follow',
        signal: AbortSignal.timeout(startup ? 1200 : 5000)
      });
    } catch (error) {
      throw new Error(error?.name === 'TimeoutError'
        ? '探测超时，请确认本地模型服务已启动。'
        : '连接失败：请确认本地模型服务已启动且地址端口正确。');
    }
    if (!response.ok) {
      throw new Error(`探测模型列表失败（HTTP ${response.status}）。`);
    }
    let payload;
    try { payload = await response.json(); } catch { throw new Error('接口返回的模型列表不是有效的 JSON。'); }
    const fromOpenAI = Array.isArray(payload?.data) ? payload.data.map(item => item?.id).filter(Boolean) : [];
    const fromOllama = Array.isArray(payload?.models) ? payload.models.map(item => item?.name || item?.model).filter(Boolean) : [];
    const names = [...fromOpenAI, ...fromOllama].filter(item => !startup || typeof item === 'string');
    const models = [...new Set(names.map(item => String(item).trim()).filter(Boolean))];
    return { ok: true, isLocal: isLocalBaseUrl(rawUrl), models };
  }

  return {
    envStatus,
    lanStatus,
    workspaceSettings,
    setTranscribeOptions,
    deliveryStatus,
    saveDeliverySettings,
    deliverNote,
    searchStatus,
    saveSearchSettings,
    webSearch,
    probeModels
  };
}

module.exports = { createSystemHandlers };
