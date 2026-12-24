(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.PiankeExtClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VIDEO_HOSTS = [
    'youtube.com', 'youtu.be',
    'bilibili.com', 'b23.tv',
    'douyin.com', 'v.douyin.com', 'iesdouyin.com',
    'xiaohongshu.com', 'xhslink.com', 'rednote.com',
    'tiktok.com', 'vm.tiktok.com',
    'weibo.com', 'iqiyi.com', 'youku.com', 'v.qq.com',
    'vimeo.com', 'dailymotion.com', 'dai.ly', 'soundcloud.com'
  ];

  function hostMatches(hostname, candidates) {
    const h = String(hostname || '').toLowerCase();
    return candidates.some(item => h === item || h.endsWith('.' + item));
  }

  function parseConnectionInput(rawInput, fallbackPort = 7621) {
    const text = String(rawInput ?? '').trim();
    const portNum = Number.parseInt(String(fallbackPort || 7621), 10);
    const defaultPort = Number.isInteger(portNum) && portNum > 0 && portNum < 65536 ? portNum : 7621;
    if (!text) return { baseUrl: 'http://127.0.0.1:' + defaultPort, port: defaultPort, token: '' };

    if (/^https?:\/\//i.test(text)) {
      let parsed;
      try { parsed = new URL(text); } catch {
        throw new Error('连接地址格式有误，请从片刻「设置 → 手机与浏览器扩展访问」复制完整地址。');
      }
      const token = (parsed.searchParams.get('t') || '').trim();
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
      if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
        throw new Error('端口号无效。');
      }
      // 扩展在本地浏览器运行，用 127.0.0.1 / localhost 匹配 host_permissions，最稳。
      const host = parsed.hostname === 'localhost' ? 'localhost' : '127.0.0.1';
      return { baseUrl: `http://${host}:${port}`, port, token };
    }

    return {
      baseUrl: 'http://127.0.0.1:' + defaultPort,
      port: defaultPort,
      token: text
    };
  }

  function classifyPageUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || '').trim());
    } catch {
      return { kind: 'unsupported', isBilibili: false, label: '当前页面不支持' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { kind: 'unsupported', isBilibili: false, label: '浏览器内置页' };
    }
    const host = parsed.hostname.toLowerCase();
    if (hostMatches(host, ['xiaoyuzhoufm.com']) || /\.(?:m4a|mp3|wav|ogg|aac|opus)$/i.test(parsed.pathname)) {
      return { kind: 'podcast', isBilibili: false, label: '播客 / 音频' };
    }
    const isBilibili = hostMatches(host, ['bilibili.com', 'b23.tv']);
    const isBiliFavorites = host === 'space.bilibili.com' && /\/favlist/i.test(parsed.pathname);
    if (hostMatches(host, VIDEO_HOSTS)) {
      return {
        kind: 'video',
        isBilibili,
        ...(isBiliFavorites ? { isBiliFavorites: true } : {}),
        label: isBiliFavorites ? 'B站收藏夹' : (isBilibili ? 'B站视频' : '在线视频')
      };
    }
    return { kind: 'article', isBilibili: false, label: '网页文章' };
  }

  function formatSseEvent(eventName, data) {
    if (eventName === 'online' && data && typeof data === 'object') {
      const prefix = Number.isFinite(data.index) && Number.isFinite(data.total) && data.total > 1
        ? `第 ${data.index}/${data.total} 集 · `
        : '';
      if (data.stage === 'connecting') {
        return { text: prefix + (data.speedText || '正在连接并解析…'), percent: null, active: true };
      }
      if (data.stage === 'postprocessing') {
        return { text: prefix + '正在合并音视频…', percent: 100, active: true };
      }
      const pct = Number.isFinite(data.percent) ? Math.max(0, Math.min(100, Math.round(data.percent))) : null;
      const speed = typeof data.speedText === 'string' && data.speedText.trim() ? ` · ${data.speedText.trim()}` : '';
      return {
        text: prefix + (pct !== null ? `正在下载 ${pct}%${speed}` : `正在下载…${speed}`),
        percent: pct,
        active: data.status !== 'finished'
      };
    }
    if (eventName === 'generate' && data && typeof data === 'object') {
      if (data.done) return { text: 'AI 总结完成', percent: 100, active: false };
      const chars = Number(data.contentChars) || 0;
      const reasonChars = Number(data.reasoningChars) || 0;
      return {
        text: data.phase === 'reasoning'
          ? `AI 正在思考（${reasonChars} 字）…`
          : `AI 正在输出正文（${chars} 字）…`,
        percent: null,
        active: true
      };
    }
    if (eventName === 'transcribe' && data && typeof data === 'object') {
      const pct = Number.isFinite(data.percent) ? Math.max(0, Math.min(100, Math.round(data.percent))) : null;
      return {
        text: pct !== null ? `语音转字幕 ${pct}%` : '正在语音转字幕…',
        percent: pct,
        active: pct === null || pct < 100
      };
    }
    if (eventName === 'projects') {
      return { text: '片刻项目库已更新', percent: null, active: false };
    }
    return { text: `收到事件：${eventName}`, percent: null, active: false };
  }

  function parseSseBuffer(buffer, onPacket) {
    const normalized = String(buffer || '').replace(/\r\n/g, '\n');
    const blocks = normalized.split('\n\n');
    const rest = blocks.pop() ?? '';
    for (const block of blocks) {
      if (!block.trim()) continue;
      let eventName = 'message';
      let sawEvent = false;
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim() || 'message';
          sawEvent = true;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!sawEvent && !dataLines.length) continue;
      const rawData = dataLines.join('\n');
      let parsed = rawData;
      try { parsed = rawData ? JSON.parse(rawData) : null; } catch { /* keep string */ }
      onPacket({ event: eventName, data: parsed });
    }
    return rest;
  }

  function createPiankeClient({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    const cleanToken = String(token || '').trim();
    if (!cleanBase) throw new Error('请填写片刻本地服务地址。');
    if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持 fetch。');

    async function ping() {
      const res = await fetchImpl(cleanBase + '/ping', { method: 'GET' });
      if (!res.ok) throw new Error(`片刻服务返回 HTTP ${res.status}`);
      return res.json();
    }

    async function invoke(channel, ...args) {
      if (!cleanToken) throw new Error('请先填写访问令牌（从片刻「设置 → 手机与浏览器扩展访问」复制）。');
      const res = await fetchImpl(cleanBase + '/desk/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pianke-Token': cleanToken
        },
        body: JSON.stringify(args)
      });
      if (res.status === 401) throw new Error('令牌无效，请在片刻「设置」重新复制地址或令牌。');
      let reply;
      try { reply = await res.json(); } catch {
        throw new Error(`后台响应异常（HTTP ${res.status}）`);
      }
      if (!res.ok || reply.error) throw new Error(reply.error || `请求失败（HTTP ${res.status}）`);
      return reply.value;
    }

    async function streamEvents({ onEvent, onOpen, onError, signal } = {}) {
      if (!cleanToken) throw new Error('缺少访问令牌。');
      let reader = null;
      try {
        const res = await fetchImpl(cleanBase + '/events', {
          method: 'GET',
          headers: { 'X-Pianke-Token': cleanToken },
          signal
        });
        if (!res.ok) throw new Error(res.status === 401 ? 'SSE 鉴权失败（令牌无效）' : `SSE 连接失败（HTTP ${res.status}）`);
        if (!res.body?.getReader) throw new Error('当前浏览器不支持流式读取。');
        onOpen?.();
        reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          buffer = parseSseBuffer(buffer, packet => onEvent?.(packet));
        }
        buffer += decoder.decode();
        if (buffer.trim()) parseSseBuffer(buffer + '\n\n', packet => onEvent?.(packet));
      } catch (error) {
        if (!signal?.aborted) onError?.(error);
      } finally {
        if (reader) {
          try { await reader.cancel(); } catch { /* ignore */ }
        }
      }
    }

    return { ping, invoke, streamEvents, baseUrl: cleanBase, token: cleanToken };
  }

  function parseTimestampToSeconds(raw) {
    const cleaned = String(raw ?? '').trim().replace(/^\[|\]$/g, '');
    const match = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(cleaned);
    if (!match) return null;
    const a = Number.parseInt(match[1], 10);
    const b = Number.parseInt(match[2], 10);
    const c = match[3] !== undefined ? Number.parseInt(match[3], 10) : null;
    if (c !== null) {
      if (b >= 60 || c >= 60) return null;
      return a * 3600 + b * 60 + c;
    }
    if (b >= 60) return null;
    return a * 60 + b;
  }

  function splitTextWithTimestamps(text) {
    const source = String(text ?? '');
    if (!source) return [];
    const tokens = [];
    const pattern = /\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g;
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const seconds = parseTimestampToSeconds(match[1]);
      if (seconds === null) continue;
      if (match.index > lastIndex) {
        tokens.push({ type: 'text', text: source.slice(lastIndex, match.index) });
      }
      tokens.push({
        type: 'timestamp',
        raw: match[0],
        label: match[1],
        seconds
      });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < source.length) {
      tokens.push({ type: 'text', text: source.slice(lastIndex) });
    }
    return tokens;
  }

  function seekVideoElement(seconds, doc = globalThis.document) {
    const sec = Number(seconds);
    if (!Number.isFinite(sec) || sec < 0 || !doc || typeof doc.querySelectorAll !== 'function') return false;
    const videos = [...doc.querySelectorAll('video')];
    if (!videos.length) return false;
    const target = videos.find(v => (v.readyState > 0 || v.videoWidth > 0) && !v.ended) || videos[0];
    if (!target) return false;
    try {
      target.currentTime = sec;
      const playResult = typeof target.play === 'function' ? target.play() : null;
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function parseBatchUrls(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text) return [];
    const rawTokens = text.match(/https?:\/\/[^\s"'<>()（）【】「」《》，。、；：！？]+/gi) || [];
    const seen = new Set();
    const urls = [];
    for (const token of rawTokens) {
      for (const raw of token.split(/(?<!=)(?=https?:\/\/)/i)) {
        const cleaned = raw.replace(/[.,;:!?]+$/, '');
        if (!cleaned) continue;
        try {
          const parsed = new URL(cleaned);
          const host = parsed.hostname.toLowerCase();
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) continue;
          if (!hostMatches(host, VIDEO_HOSTS)) continue;
          if (!seen.has(parsed.href)) {
            seen.add(parsed.href);
            urls.push(parsed.href);
          }
        } catch { /* ignore invalid URL */ }
      }
    }
    return urls;
  }

  function buildCollectionViews(probe) {
    const entries = Array.isArray(probe?.entries) ? probe.entries : [];
    const views = [];
    if (entries.length) {
      views.push({
        key: 'default',
        label: `${probe.kind || '合集'} (${entries.length} 集)`,
        kind: probe.kind || '合集',
        title: probe.title || '选集',
        current: Number.isInteger(probe.current) && probe.current >= 0 && probe.current < entries.length ? probe.current : 0,
        entries
      });
    }
    const altPages = probe?.altPages;
    if (altPages && Array.isArray(altPages.entries) && altPages.entries.length > 1) {
      const pEntries = altPages.entries;
      views.push({
        key: 'pages',
        label: `当前视频分P (${pEntries.length} 集)`,
        kind: altPages.kind || '分P',
        title: altPages.title || probe.title || '选集',
        current: Number.isInteger(altPages.current) && altPages.current >= 0 && altPages.current < pEntries.length ? altPages.current : 0,
        entries: pEntries
      });
    }
    const expanded = Array.isArray(probe?.expandedEntries) ? probe.expandedEntries : [];
    if (expanded.length > entries.length) {
      const activePageId = altPages?.entries?.[altPages.current]?.id;
      const activeEpId = entries[probe?.current]?.id;
      let expCurrent = activePageId ? expanded.findIndex(e => e.id === activePageId) : -1;
      if (expCurrent < 0 && activeEpId) {
        expCurrent = expanded.findIndex(e => e.id === activeEpId || (typeof e.id === 'string' && e.id.startsWith(activeEpId + '_p')));
      }
      views.push({
        key: 'expanded',
        label: `全部展开 (${expanded.length} 集)`,
        kind: probe.kind || '合集',
        title: probe.title || '选集',
        current: expCurrent >= 0 ? expCurrent : 0,
        entries: expanded
      });
    }
    return views;
  }

  const AI_PLATFORM_PRESETS = [
    {
      id: 'deepseek',
      name: 'DeepSeek 官方',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      textModel: 'deepseek-chat / deepseek-reasoner',
      visionModel: '建议使用兼容接口独立视觉模型',
      local: false,
      note: '长文总结速度快、性价比高，桌面端「设置 → DeepSeek」填密钥即可。'
    },
    {
      id: 'siliconflow',
      name: '硅基流动（SiliconFlow）',
      provider: 'compat',
      baseUrl: 'https://api.siliconflow.cn/v1',
      textModel: 'Qwen/Qwen2.5-72B-Instruct',
      visionModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
      local: false,
      note: '国内直连，同时支持文本与视觉模型（画面问答/硬字幕识别）。'
    },
    {
      id: 'zhipu',
      name: '智谱 GLM',
      provider: 'compat',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      textModel: 'glm-4-flash / glm-4-plus',
      visionModel: 'glm-4v-flash',
      local: false,
      note: 'OpenAI 兼容接口，国内直连。'
    },
    {
      id: 'dashscope',
      name: '阿里百炼（DashScope）',
      provider: 'compat',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      textModel: 'qwen-plus / qwen-max',
      visionModel: 'qwen-vl-max',
      local: false,
      note: '通义千问兼容接口，国内直连。'
    },
    {
      id: 'openai',
      name: 'OpenAI 官方',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      textModel: 'gpt-4.1-mini / gpt-4.1',
      visionModel: '视觉分析请配置兼容视觉服务',
      local: false,
      note: '桌面端选 OpenAI 服务并填密钥。'
    },
    {
      id: 'ollama',
      name: '本机 Ollama（免密钥）',
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      textModel: '自动探测已拉取模型',
      visionModel: '支持本地多模态模型',
      local: true,
      note: '完全离线运行，无需 API 密钥。'
    },
    {
      id: 'llamacpp',
      name: '本机 llama.cpp（免密钥）',
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:8080/v1',
      textModel: '自动探测本机模型',
      visionModel: '支持本机多模态服务',
      local: true,
      note: '完全离线运行，无需 API 密钥。'
    }
  ];

  function formatSeconds(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function findActiveSegmentIndex(segments, currentTime) {
    if (!Array.isArray(segments) || !segments.length) return -1;
    const t = Number(currentTime);
    if (!Number.isFinite(t) || t < 0) return -1;
    let lo = 0;
    let hi = segments.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = Number(segments[mid]?.start);
      if (Number.isFinite(start) && start <= t) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate >= 0) {
      const seg = segments[candidate];
      const end = Number(seg?.end);
      if (!Number.isFinite(end) || t <= end + 0.5) return candidate;
    }
    return candidate;
  }

  function parseBiliFavFolders(payload) {
    const list = Array.isArray(payload?.data?.list) ? payload.data.list : [];
    return list
      .filter(item => item && item.id)
      .map(item => ({
        id: String(item.id),
        title: String(item.title || '默认收藏夹').trim(),
        count: Math.max(0, Number(item.media_count) || 0)
      }));
  }

  function parseBiliFavResources(payload) {
    const medias = Array.isArray(payload?.data?.medias) ? payload.data.medias : [];
    const seen = new Set();
    const entries = [];
    for (const item of medias) {
      if (!item || typeof item !== 'object') continue;
      // attr === 9 或 title === '已失效视频' 跳过失效条目
      if (item.title === '已失效视频' || item.attr === 9) continue;
      const bvid = String(item.bvid || item.bv_id || '').trim();
      if (!/^BV[0-9A-Za-z]+$/.test(bvid)) continue;
      const url = `https://www.bilibili.com/video/${bvid}`;
      if (seen.has(url)) continue;
      seen.add(url);
      entries.push({
        bvid,
        url,
        title: String(item.title || bvid).trim(),
        author: String(item.upper?.name || '').trim(),
        duration: Math.max(0, Number(item.duration) || 0)
      });
    }
    return {
      title: String(payload?.data?.info?.title || 'B站收藏夹').trim(),
      hasMore: Boolean(payload?.data?.has_more),
      entries
    };
  }

  function filterFavEntries(entries, keyword) {
    const list = Array.isArray(entries) ? entries : [];
    const q = String(keyword || '').trim().toLowerCase();
    if (!q) return list;
    const terms = q.split(/\s+/).filter(Boolean);
    return list.filter(item => {
      const hay = `${item?.title || ''} ${item?.author || ''} ${item?.bvid || ''}`.toLowerCase();
      return terms.every(term => hay.includes(term));
    });
  }

  return {
    AI_PLATFORM_PRESETS,
    parseConnectionInput,
    classifyPageUrl,
    parseBatchUrls,
    buildCollectionViews,
    formatSseEvent,
    parseSseBuffer,
    parseTimestampToSeconds,
    splitTextWithTimestamps,
    seekVideoElement,
    formatSeconds,
    findActiveSegmentIndex,
    parseBiliFavFolders,
    parseBiliFavResources,
    filterFavEntries,
    createPiankeClient
  };
});
