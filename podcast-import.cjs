'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { decodeEntities, isPrivateHost } = require('./webtext.cjs');

const AUDIO_EXTENSIONS = new Set(['.m4a', '.mp3', '.wav', '.ogg', '.aac', '.opus', '.flac']);
const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};
const MAX_HTML_CHARS = 4_000_000;
const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 25000;

function pickHttpUrl(input) {
  const text = String(input ?? '').trim();
  if (!text) return '';
  const match = text.match(/https?:\/\/[^\s"'<>()（）【】「」《》，。、；：！？]+/i);
  if (match) return match[0].replace(/[.,;:!?]+$/, '');
  return text;
}

function assertPublicHttpUrl(input) {
  const picked = pickHttpUrl(input);
  let parsed;
  try {
    parsed = new URL(picked);
  } catch {
    throw new Error('请输入有效的播客或音频链接。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('只支持 http 或 https 播客链接。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('链接不能包含用户名或密码。');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('出于安全考虑，不能访问本机或内网地址。');
  }
  return parsed.href;
}

function isXiaoyuzhouHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'xiaoyuzhoufm.com' || host.endsWith('.xiaoyuzhoufm.com');
}

function isDirectAudioUrl(urlString) {
  try {
    const ext = path.extname(new URL(urlString).pathname).toLowerCase();
    return AUDIO_EXTENSIONS.has(ext);
  } catch {
    return false;
  }
}

function extFromAudioUrlOrType(audioUrl, contentType = '') {
  try {
    const ext = path.extname(new URL(audioUrl).pathname).toLowerCase();
    if (AUDIO_EXTENSIONS.has(ext)) return ext;
  } catch { /* ignore */ }
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('audio/mpeg') || ct.includes('audio/mp3')) return '.mp3';
  if (ct.includes('audio/mp4') || ct.includes('audio/x-m4a') || ct.includes('audio/aac')) return '.m4a';
  if (ct.includes('audio/ogg') || ct.includes('audio/opus')) return '.ogg';
  if (ct.includes('audio/wav') || ct.includes('audio/wave')) return '.wav';
  if (ct.includes('audio/flac')) return '.flac';
  return '.m4a';
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

function readMetaTag(html, names) {
  const wanted = new Set(names.map(n => n.toLowerCase()));
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const attrName = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    if (!attrName || !wanted.has(attrName)) continue;
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (content && content.trim()) return decodeEntities(content.trim());
  }
  return '';
}

function extractNextDataEpisode(html) {
  const match = /<script\b[^>]*\bid\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const ep = data?.props?.pageProps?.episode || data?.props?.pageProps?.initialState?.episode;
  if (ep && typeof ep === 'object') {
    const audioUrl = ep.enclosure?.url || ep.media?.source?.url || ep.mediaUrl || ep.audioUrl || '';
    if (typeof audioUrl === 'string' && audioUrl.trim()) {
      return {
        audioUrl: audioUrl.trim(),
        title: typeof ep.title === 'string' ? ep.title.trim() : '',
        shownotes: typeof ep.shownotes === 'string' ? ep.shownotes.trim() : (typeof ep.description === 'string' ? ep.description.trim() : ''),
        duration: Number.isFinite(ep.duration) ? ep.duration : null
      };
    }
  }
  // Shallow fallback walk in __NEXT_DATA__ for enclosure.url
  const queue = [data];
  const seen = new Set();
  while (queue.length && seen.size < 400) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (typeof cur.enclosure?.url === 'string' && cur.enclosure.url.trim()) {
      return {
        audioUrl: cur.enclosure.url.trim(),
        title: typeof cur.title === 'string' ? cur.title.trim() : '',
        shownotes: typeof cur.shownotes === 'string' ? cur.shownotes.trim() : '',
        duration: Number.isFinite(cur.duration) ? cur.duration : null
      };
    }
    for (const val of Object.values(cur)) {
      if (val && typeof val === 'object') queue.push(val);
    }
  }
  return null;
}

function extractJsonLdAudio(html) {
  const matches = String(html || '').matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of matches) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    const queue = Array.isArray(data) ? [...data] : [data];
    while (queue.length) {
      const node = queue.shift();
      if (!node || typeof node !== 'object') continue;
      for (const candidate of [node.contentUrl, node.associatedMedia?.contentUrl, node.audio?.contentUrl]) {
        if (typeof candidate === 'string' && candidate.trim()) {
          return {
            audioUrl: candidate.trim(),
            title: typeof node.name === 'string' ? node.name.trim() : ''
          };
        }
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') queue.push(val);
      }
    }
  }
  return null;
}

function extractPodcastEpisode(html, pageUrl) {
  const source = String(html || '');
  const nextEpisode = extractNextDataEpisode(source);
  const ogAudio = readMetaTag(source, ['og:audio', 'og:audio:secure_url', 'og:audio:url', 'twitter:player:stream']);
  const jsonLd = extractJsonLdAudio(source);
  const audioTag = /<(?:audio|source)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(source)?.[1] || '';
  const rawRegex = /https?:\/\/[^\s"'<>\\]+\.(?:m4a|mp3|aac|ogg|opus|wav)(?:\?[^\s"'<>\\]*)?/i.exec(source)?.[0] || '';

  const rawAudioUrl = nextEpisode?.audioUrl || ogAudio || jsonLd?.audioUrl || (audioTag ? decodeEntities(audioTag) : '') || rawRegex;
  if (!rawAudioUrl) {
    throw new Error('未在页面中找到可下载的播客音频地址（.m4a / .mp3）。请确认这是公开的单集页面。');
  }
  let resolvedAudio;
  try {
    resolvedAudio = new URL(rawAudioUrl, pageUrl).href;
  } catch {
    throw new Error('解析播客音频地址失败。');
  }
  const audioUrl = assertPublicHttpUrl(resolvedAudio);

  const ogTitle = readMetaTag(source, ['og:title', 'twitter:title']);
  const htmlTitle = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const h1Title = decodeEntities((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(source)?.[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const title = (nextEpisode?.title || ogTitle || jsonLd?.title || h1Title || htmlTitle || '播客音频')
    .replace(/\s*[-|｜]\s*小宇宙.*$/i, '')
    .trim();

  return {
    audioUrl,
    title: title || '播客音频',
    shownotes: nextEpisode?.shownotes || '',
    duration: nextEpisode?.duration ?? null
  };
}

async function fetchWithBudget(targetUrl, { fetchImpl, signal, timeoutMs = FETCH_TIMEOUT_MS, headers = DEFAULT_HEADERS } = {}) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let current = assertPublicHttpUrl(targetUrl);
  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: reqSignal
    });
    const status = Number(response?.status || 0);
    const location = response?.headers?.get?.('location');
    if (status >= 300 && status < 400 && location) {
      try { await response?.body?.cancel?.(); } catch { /* ignore */ }
      if (hop === 5) throw new Error('播客链接重定向次数过多。');
      let nextHref;
      try { nextHref = new URL(location, current).href; } catch { throw new Error('播客重定向地址无效。'); }
      current = assertPublicHttpUrl(nextHref);
      continue;
    }
    if (!response || !response.ok) {
      throw new Error(`获取播客页面失败（HTTP ${response?.status || '网络错误'}）。`);
    }
    if (response.url) assertPublicHttpUrl(response.url);
    return response;
  }
  throw new Error('播客链接重定向次数过多。');
}

async function importPodcastEpisode(input, {
  directory,
  signal,
  fetchImpl = globalThis.fetch,
  onProgress = null,
  maxBytes = MAX_AUDIO_BYTES
} = {}) {
  const validUrl = assertPublicHttpUrl(input);
  if (!directory) throw new Error('请选择本地下载目录。');
  if (signal?.aborted) throw new Error('已取消播客导入。');
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持网络请求。');

  await fs.mkdir(directory, { recursive: true });
  const outputDir = await fs.mkdtemp(path.join(directory, 'podcast-'));
  const emit = info => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(info); } catch { /* ignore */ }
  };

  try {
    let audioUrl = '';
    let title = '播客音频';
    let shownotes = '';
    let audioResponse = null;

    emit({ stage: 'connecting', percent: null, speedText: '正在解析播客页面…' });

    if (isDirectAudioUrl(validUrl)) {
      audioUrl = validUrl;
      const base = path.parse(new URL(validUrl).pathname).name;
      title = decodeURIComponent(base || '') || '播客音频';
    } else {
      const pageRes = await fetchWithBudget(validUrl, { fetchImpl, signal });
      const ct = String(pageRes.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.startsWith('audio/')) {
        audioUrl = pageRes.url || validUrl;
        audioResponse = pageRes;
        title = decodeURIComponent(path.parse(new URL(audioUrl).pathname).name || '') || '播客音频';
      } else {
        const html = await pageRes.text();
        if (html.length > MAX_HTML_CHARS) throw new Error('播客页面体积过大，无法解析。');
        const extracted = extractPodcastEpisode(html, pageRes.url || validUrl);
        audioUrl = extracted.audioUrl;
        title = extracted.title;
        shownotes = extracted.shownotes;
      }
    }

    if (signal?.aborted) throw new Error('已取消播客导入。');
    if (!audioResponse) {
      audioResponse = await fetchWithBudget(audioUrl, {
        fetchImpl,
        signal,
        timeoutMs: 10 * 60 * 1000,
        headers: {
          'User-Agent': DEFAULT_HEADERS['User-Agent'],
          Accept: 'audio/*,*/*;q=0.8'
        }
      });
    }

    const contentType = String(audioResponse.headers?.get?.('content-type') || '');
    const ext = extFromAudioUrlOrType(audioResponse.url || audioUrl, contentType);
    const destPath = path.join(outputDir, 'media' + ext);
    const totalHeader = Number(audioResponse.headers?.get?.('content-length') || 0);
    const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;
    if (totalBytes && totalBytes > maxBytes) {
      throw new Error('播客音频文件过大，超过 500MB 限制。');
    }

    let downloadedBytes = 0;
    const startedAt = Date.now();
    if (audioResponse.body?.getReader) {
      const handle = await fs.open(destPath, 'w');
      const reader = audioResponse.body.getReader();
      try {
        let lastReportAt = 0;
        while (true) {
          if (signal?.aborted) throw new Error('已取消播客导入。');
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          downloadedBytes += value.byteLength;
          if (downloadedBytes > maxBytes) {
            throw new Error('播客音频文件过大，超过 500MB 限制。');
          }
          await handle.write(value);
          const now = Date.now();
          if (now - lastReportAt >= 150) {
            lastReportAt = now;
            const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
            const speedBytes = downloadedBytes / elapsedSec;
            const percent = totalBytes ? Math.max(0, Math.min(100, (downloadedBytes / totalBytes) * 100)) : null;
            emit({
              stage: 'downloading',
              status: 'downloading',
              percent,
              downloadedBytes,
              totalBytes,
              speedBytes,
              speedText: formatSpeed(speedBytes)
            });
          }
        }
      } finally {
        await handle.close().catch(() => {});
        try { await reader.cancel(); } catch { /* ignore */ }
      }
    } else {
      const buf = Buffer.from(await audioResponse.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('播客音频文件过大，超过 500MB 限制。');
      downloadedBytes = buf.length;
      await fs.writeFile(destPath, buf);
    }

    if (downloadedBytes <= 0) {
      throw new Error('下载的播客音频为空文件。');
    }
    emit({
      stage: 'downloading',
      status: 'finished',
      percent: 100,
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      speedBytes: null,
      speedText: ''
    });

    return {
      mediaPath: destPath,
      subtitlePath: null,
      title,
      sourceUrl: validUrl,
      audioUrl,
      shownotes
    };
  } catch (error) {
    await fs.rm(outputDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    if (error?.name === 'AbortError' || signal?.aborted) {
      throw new Error('已取消播客导入。');
    }
    throw error;
  }
}

module.exports = {
  assertPublicHttpUrl,
  isXiaoyuzhouHost,
  isDirectAudioUrl,
  extractPodcastEpisode,
  importPodcastEpisode
};
