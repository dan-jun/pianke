'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveTranscribePython } = require('../transcribe.cjs');
const { resolvePdfPython } = require('../pdf-import.cjs');
const { pptxStatusAsync } = require('../pptx.cjs');
const { composeDocument, blockOptions } = require('../compose.cjs');
const { deliverToNotion, buildObsidianUri, deliverToWebhook } = require('../exporters/deliver.cjs');
const { searchWeb, normalizeProvider, TAVILY_DEFAULT_ENDPOINT } = require('../web-search.cjs');
const {
  isProvider, serviceLabel, chatCompletionsUrl, responsesUrl, modelsUrl, authHeaders, isLocalBaseUrl
} = require('../chat-api.cjs');

const PROBE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function redactSecret(text, secret) {
  let out = String(text || '');
  const trimmed = typeof secret === 'string' ? secret.trim() : '';
  if (trimmed && trimmed.length >= 4) {
    out = out.split(trimmed).join('[已隐藏密钥]');
  }
  return out;
}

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
    const { ffmpeg, ffprobe, ytdlp, resolveExecutable } = require('../media-tools.cjs');
    const python = resolveTranscribePython();
    const pdfPython = resolvePdfPython();
    const productionRoot = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Pianke', 'production-python');
    const productionPython = path.join(productionRoot, 'Scripts', 'python.exe');
    const productionOk = fs.existsSync(productionPython) || fs.existsSync(productionRoot);
    const [ff, fp, yt, py, asr, pymupdf, pptxInfo] = await Promise.all([
      probeCommand(ffmpeg(), ['-version']),
      probeCommand(ffprobe(), ['-version']),
      probeCommand(ytdlp(), ['--version']),
      probeCommand(python, ['--version']),
      probeCommand(python, ['-c', 'import faster_whisper, zhconv; print("ok")']),
      probeCommand(pdfPython, ['-c', 'import importlib.util as u; assert u.find_spec("pymupdf") or u.find_spec("fitz"); print("ok")']),
      pptxStatusAsync({ force: true }).catch(() => ({ ready: false, python: '', detail: '未找到 PPTX Python 环境' }))
    ]);
    let pptxOk = Boolean(pptxInfo?.ready);
    let pptxDetail = pptxInfo?.detail || '未安装 python-pptx';
    let pptxPath = pptxInfo?.python || '';
    if (!pptxOk && py.ok) {
      const fallbackPptx = await probeCommand(python, ['-c', 'import pptx; print("ok")']);
      if (fallbackPptx.ok) {
        pptxOk = true;
        pptxDetail = '已安装（通过当前 Python；设置 PIANKE_PPTX_PYTHON 可启用 PPTX 导出）';
        pptxPath = resolveExecutable(python) || python;
      }
    }
    const items = [
      {
        key: 'ffmpeg',
        label: 'ffmpeg',
        ok: ff.ok,
        required: true,
        detail: ff.detail,
        resolvedPath: resolveExecutable('ffmpeg', 'PIANKE_FFMPEG') || '',
        envVar: 'PIANKE_FFMPEG',
        installCmd: 'winget install Gyan.FFmpeg',
        installUrl: 'https://www.gyan.dev/ffmpeg/builds/',
        hint: '截图、抽帧、导出片段、提取音频、烧录字幕'
      },
      {
        key: 'ffprobe',
        label: 'ffprobe',
        ok: fp.ok,
        required: true,
        detail: fp.detail,
        resolvedPath: resolveExecutable('ffprobe', 'PIANKE_FFPROBE') || '',
        envVar: 'PIANKE_FFPROBE',
        installCmd: 'winget install Gyan.FFmpeg',
        installUrl: 'https://www.gyan.dev/ffmpeg/builds/',
        hint: '读取时长与音视频流信息（通常随 ffmpeg 一起安装）'
      },
      {
        key: 'ytdlp',
        label: 'yt-dlp',
        ok: yt.ok,
        required: false,
        detail: yt.detail,
        resolvedPath: resolveExecutable('yt-dlp', 'PIANKE_YTDLP') || '',
        envVar: 'PIANKE_YTDLP',
        installCmd: 'winget install yt-dlp.yt-dlp',
        installUrl: 'https://github.com/yt-dlp/yt-dlp/releases',
        hint: '链接导入（B 站 / YouTube 等公开视频）'
      },
      {
        key: 'python',
        label: 'Python（转写 / 文档）',
        ok: py.ok,
        required: false,
        detail: py.detail,
        resolvedPath: resolveExecutable(python, 'PIANKE_PYTHON') || (py.ok ? python : ''),
        envVar: 'PIANKE_PYTHON',
        installCmd: 'winget install Python.Python.3.12',
        installUrl: 'https://www.python.org/downloads/windows/',
        hint: '语音转字幕、PDF 解析与 PPTX 导出运行环境；可用 PIANKE_PYTHON 指定解释器'
      },
      {
        key: 'asr',
        label: '语音转写依赖（faster-whisper）',
        ok: asr.ok,
        required: false,
        detail: asr.ok ? '已安装' : '缺少 faster-whisper 或 zhconv',
        resolvedPath: asr.ok ? python : '',
        envVar: 'PIANKE_PYTHON',
        installCmd: 'pip install faster-whisper zhconv',
        installUrl: 'https://github.com/SYSTRAN/faster-whisper',
        hint: '本机语音转字幕（zhconv 负责繁体转简体）'
      },
      {
        key: 'pymupdf',
        label: 'PDF 解析（PyMuPDF）',
        ok: pymupdf.ok,
        required: false,
        detail: pymupdf.ok ? '已安装' : '缺少 pymupdf（fitz）',
        resolvedPath: pymupdf.ok ? pdfPython : '',
        envVar: 'PIANKE_PDF_PYTHON',
        installCmd: 'pip install pymupdf',
        installUrl: 'https://pymupdf.readthedocs.io/',
        hint: '导入 PDF / 学术论文并提取分页正文'
      },
      {
        key: 'pptx',
        label: 'PPT 导出（python-pptx）',
        ok: pptxOk,
        required: false,
        detail: pptxDetail,
        resolvedPath: pptxPath,
        envVar: 'PIANKE_PPTX_PYTHON',
        installCmd: 'pip install python-pptx',
        installUrl: 'https://python-pptx.readthedocs.io/',
        hint: '导出 PPTX 演示课件'
      },
      {
        key: 'production',
        label: '视频制作环境',
        ok: productionOk,
        required: false,
        detail: productionOk ? '已安装' : '未安装（可选）',
        resolvedPath: productionOk ? (fs.existsSync(productionPython) ? productionPython : productionRoot) : '',
        envVar: '',
        installCmd: '',
        installUrl: 'https://github.com/dan-jun/pianke/blob/main/docs/guide.md#%E5%A4%96%E9%83%A8%E4%BE%9D%E8%B5%96',
        hint: '视频制作的分镜与渲染（未就绪时仍可编辑讲解脚本）'
      }
    ];
    const ready = items.filter(item => item.ok).length;
    const missingRequired = items.filter(item => item.required && !item.ok).map(item => item.key);
    const missingOptional = items.filter(item => !item.required && !item.ok).map(item => item.key);
    return {
      items,
      summary: { total: items.length, ready, missingRequired, missingOptional }
    };
  }

  function onboardingStatus() {
    const workspace = getWorkspace();
    const ob = workspace.onboarding && typeof workspace.onboarding === 'object' ? workspace.onboarding : {};
    return {
      completed: Boolean(ob.completed),
      skippedModel: Boolean(ob.skippedModel),
      dismissedAt: Number.isFinite(ob.dismissedAt) ? ob.dismissedAt : 0,
      lastStep: Number.isInteger(ob.lastStep) && ob.lastStep >= 1 && ob.lastStep <= 4 ? ob.lastStep : 1
    };
  }

  function saveOnboardingState(input = {}) {
    const workspace = getWorkspace();
    const prev = onboardingStatus();
    const next = {
      completed: input.completed !== undefined ? Boolean(input.completed) : prev.completed,
      skippedModel: input.skippedModel !== undefined ? Boolean(input.skippedModel) : prev.skippedModel,
      dismissedAt: input.completed ? (Date.now()) : (input.completed === false ? 0 : prev.dismissedAt),
      lastStep: Number.isInteger(input.lastStep) && input.lastStep >= 1 && input.lastStep <= 4 ? input.lastStep : prev.lastStep
    };
    saveWorkspace({ ...workspace, onboarding: next });
    return next;
  }

  async function testModelConnection(input = {}) {
    const target = input?.target === 'vision' ? 'vision' : 'text';
    const provider = isProvider(input?.provider) ? input.provider : 'deepseek';
    const baseUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
    const model = typeof input?.model === 'string' ? input.model.trim() : '';
    const key = typeof input?.key === 'string' ? input.key.trim() : '';
    const fetchImpl = input?.fetchImpl || globalThis.fetch;
    const timeoutMs = Number.isFinite(input?.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : (target === 'vision' ? 20000 : 15000);

    if (target === 'vision' && provider === 'openai') {
      throw new Error('画面问答、画面摘要和硬字幕识别目前仅支持 DeepSeek 或「兼容接口 / 独立视觉服务」，暂不支持 OpenAI 官方接口。');
    }
    if (provider === 'compat' && !baseUrl) {
      throw new Error(target === 'vision' ? '请先填写视觉接口地址。' : '请先填写兼容接口地址。');
    }
    if (baseUrl) {
      let parsed;
      try { parsed = new URL(baseUrl); } catch { throw new Error('接口地址格式无效。'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('接口地址必须是 http 或 https。');
      if (parsed.username || parsed.password) throw new Error('接口地址不能包含用户名或密码。');
    }
    if (!model) {
      throw new Error(target === 'vision' ? '请先填写视觉模型名称。' : '请先填写模型名称。');
    }
    const localCompat = provider === 'compat' && isLocalBaseUrl(baseUrl);
    if (!key && !localCompat) {
      throw new Error(target === 'vision'
        ? '尚未配置视觉 API 密钥（如已在下方保存过，请先保存或确认接口地址未更换）。'
        : '尚未配置 API 密钥（可先跳过，离线功能仍可正常使用）。');
    }

    const service = serviceLabel(provider);
    const startedAt = Date.now();
    let endpoint;
    let body;

    if (target === 'vision') {
      endpoint = chatCompletionsUrl(provider, baseUrl);
      body = {
        model,
        max_tokens: 8,
        temperature: 0,
        ...(localCompat ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reply OK.' },
              { type: 'image_url', image_url: { url: PROBE_PNG_DATA_URL } }
            ]
          }
        ]
      };
    } else if (provider === 'openai') {
      endpoint = responsesUrl(provider, baseUrl);
      body = {
        model,
        input: 'Reply OK.',
        max_output_tokens: 16
      };
    } else {
      endpoint = chatCompletionsUrl(provider, baseUrl);
      body = {
        model,
        max_tokens: 8,
        temperature: 0,
        ...(localCompat ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        messages: [{ role: 'user', content: 'Reply OK.' }]
      };
    }

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: authHeaders(key),
        redirect: localCompat ? 'error' : 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(body)
      });
    } catch (error) {
      const msg = error?.name === 'TimeoutError'
        ? `${target === 'vision' ? '视觉' : '文本'}模型连接超时，请检查网络或确认模型服务已启动。`
        : `${target === 'vision' ? '视觉' : '文本'}模型连接失败：${redactSecret(error?.message || '请检查地址、端口或网络。', key)}`;
      throw new Error(msg);
    }

    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (!response.ok) {
      const statusMap = {
        400: target === 'vision'
          ? '请求被拒绝（HTTP 400）：该模型可能不支持图像输入，请改用支持视觉的多模态模型。'
          : '请求参数被拒绝（HTTP 400），请检查模型名称是否正确。',
        401: `${service} API 密钥无效或已过期（HTTP 401）。`,
        402: `${service} 账户余额不足（HTTP 402）。`,
        403: `${service} 拒绝访问当前模型（HTTP 403），请检查密钥权限。`,
        404: `找不到接口或模型「${model}」（HTTP 404），请核对接口地址与模型名。`,
        429: `${service} 触发限流或额度不足（HTTP 429），请稍后再试。`
      };
      throw new Error(redactSecret(statusMap[response.status] || `${service} 返回异常状态（HTTP ${response.status}）。`, key));
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('接口返回内容不是有效 JSON，请确认接口地址指向 OpenAI 兼容端点。');
    }

    const validReply = provider === 'openai'
      ? Boolean(payload && (typeof payload.output_text === 'string' || Array.isArray(payload.output) || payload.id))
      : Boolean(payload && Array.isArray(payload.choices) && payload.choices.length > 0);
    if (!validReply) {
      throw new Error('连接已建立，但响应结构不符合预期（缺少 choices/output）。');
    }

    return {
      ok: true,
      target,
      provider,
      service,
      model,
      isLocal: localCompat,
      latencyMs,
      detail: `${target === 'vision' ? '视觉' : '文本'}模型「${model}」连接正常（${latencyMs} ms）`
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
    onboardingStatus,
    saveOnboardingState,
    testModelConnection,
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
