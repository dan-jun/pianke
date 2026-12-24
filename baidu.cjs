'use strict';

// 百度网盘导入：走官方开放平台（pan.baidu.com/union）的 OAuth 2.0 + xpan 接口。
//
// 为什么不用 cookie 解析分享链接：
//   ① 那种做法依赖 BDUSS，账号随时会被百度风控，项目一旦开源就是给别人埋雷；
//   ② 分享链接的签名参数哪天一变就全废，维护成本比功能本身高。
// 官方这条路的代价是用户要自己申请一个「百度网盘应用」（免费），换来的是稳定和合规。
//
// 这里有意的取舍：所有网络调用都收在 request 参数里，单测可以注入假的 fetch，
// 不用联网也能验签名拼装、errno 翻译、分页和断点续传。

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// 官方是两个域名：授权走 openapi，网盘接口走 pan。允许覆盖是为了：
//   ① 端到端测试能指向本地假服务器（不联网也能验完整流程）；
//   ② 将来真要走中转/代理时不用改代码。
const DEFAULT_HOSTS = { openapi: 'https://openapi.baidu.com', pan: 'https://pan.baidu.com' };

function resolveHosts(input) {
  if (!input) return { ...DEFAULT_HOSTS };
  const trim = value => String(value || '').replace(/\/+$/, '');
  if (typeof input === 'string') {
    const one = trim(input);
    if (!one) return { ...DEFAULT_HOSTS };
    return { openapi: one, pan: one };
  }
  return {
    openapi: trim(input.openapi) || DEFAULT_HOSTS.openapi,
    pan: trim(input.pan) || DEFAULT_HOSTS.pan
  };
}

// 百度对 dlink 有防盗链：User-Agent 不是这几个之一会返回 403。
// 别改成浏览器 UA——浏览器 UA 一样被拒。
const PAN_UA = 'pan.baidu.com';

// xpan 的 errno 翻译成人话。没收录的走通用兜底，但把 errno 原样带出来，
// 免得用户只看到「下载失败」。
const ERRNO = {
  '-1': '百度网盘接口返回了未知错误。',
  '-6': '提取码不正确。',
  '-7': '文件或目录不存在，可能已被删除或改名。',
  '-8': '目录不存在。',
  '-9': '同名文件已存在。',
  '-10': '网盘容量不足。',
  '-62': '访问这个文件需要更高权限。',
  '3': '文件不存在。',
  '4': '目录里文件太多，先整理一下再试。',
  '12': '批量操作部分失败。',
  '110': '授权已过期，请重新授权百度网盘。',
  '111': '授权已失效（access_token 无效），请重新授权。',
  '31034': '设备校验失败，请在设置里重新授权。',
  '31066': '应用被限流，稍后再试。'
};

function describeErrno(errno, fallback) {
  const text = ERRNO[String(errno)];
  if (text) return text;
  return (fallback || '百度网盘操作失败') + '（errno ' + errno + '）';
}

// 百度把错误塞在 200 响应的 JSON 里（errno 非 0），也偶尔真给 4xx。
// 统一在这里翻译，调用方只看 throw 出来的 message。
// 注意先读 body 再判状态码：OAuth 的失败原因写在 400 的 body 里
// （error_description），先按状态码抛掉就把「授权码已被使用」这种关键信息吞了。
async function readJson(response, what) {
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (body && typeof body.errno === 'number' && body.errno !== 0) {
    throw new Error(describeErrno(body.errno, what));
  }
  if (!response.ok) {
    const raw = body && (body.error_description || body.error_zh || body.error);
    const detail = typeof raw === 'string' ? raw.trim() : '';
    throw new Error(detail ? what + '失败：' + detail : what + '失败（HTTP ' + response.status + '）。');
  }
  if (!body) throw new Error(what + '失败：百度网盘返回的不是 JSON。');
  return body;
}

function authorizeUrl({ appKey, redirect = 'oob', hosts } = {}) {
  const key = String(appKey || '').trim();
  if (!key) throw new Error('请先填写百度网盘应用的 AppKey。');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: key,
    redirect_uri: redirect,
    scope: 'basic,netdisk',
    display: 'page',
    // qrcode=1 让用户能扫码授权，省得在手机上敲账号密码。
    qrcode: '1'
  });
  return resolveHosts(hosts).openapi + '/oauth/2.0/authorize?' + query.toString();
}

// 授权页会显示一段 code；oob（out-of-band）模式下用户自己复制回来。
// 这一步容易踩的坑：code 只活几分钟，且只能用一次——所以换失败要提示「重新授权」而不是「再试一次」。
async function exchangeCode({ appKey, secretKey, code, redirect = 'oob', request = fetch, hosts } = {}) {
  const trimmed = String(code || '').trim();
  if (!trimmed) throw new Error('请粘贴授权页给出的授权码。');
  if (!appKey || !secretKey) throw new Error('请先填写百度网盘应用的 AppKey 和 SecretKey。');
  const query = new URLSearchParams({
    grant_type: 'authorization_code',
    code: trimmed,
    client_id: String(appKey).trim(),
    client_secret: String(secretKey).trim(),
    redirect_uri: redirect
  });
  const response = await request(resolveHosts(hosts).openapi + '/oauth/2.0/token?' + query.toString(), { method: 'GET' });
  const body = await readJson(response, '换取授权');
  if (!body.access_token) throw new Error(String(body.error_description || '授权码无效或已过期，请重新授权。'));
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : '',
    expiresAt: Date.now() + (Number(body.expires_in) || 2592000) * 1000,
    scope: String(body.scope || '')
  };
}

async function refreshAccessToken({ appKey, secretKey, refreshToken, request = fetch, hosts } = {}) {
  if (!refreshToken) throw new Error('没有可用的刷新令牌，请重新授权百度网盘。');
  const query = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken),
    client_id: String(appKey || '').trim(),
    client_secret: String(secretKey || '').trim()
  });
  const response = await request(resolveHosts(hosts).openapi + '/oauth/2.0/token?' + query.toString(), { method: 'GET' });
  const body = await readJson(response, '刷新授权');
  if (!body.access_token) throw new Error('刷新授权失败，请重新授权百度网盘。');
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : String(refreshToken),
    expiresAt: Date.now() + (Number(body.expires_in) || 2592000) * 1000
  };
}

// xpan list：一次最多 1000 条，用 start 翻页。
// 只留导入用得上的字段——百度返回的条目有二十多个键，原样往回传会让 IPC 白跑几 MB。
function normalizeEntry(item) {
  const isDir = Number(item.isdir) === 1;
  return {
    fsid: Number(item.fsid),
    name: String(item.server_filename || ''),
    isDir,
    size: Number(item.size) || 0,
    modifiedAt: Number(item.server_mtime) || 0,
    // 目录的 path 是它自己的路径；文件也能给（列表接口不带 path 时用 dir + 名字拼）。
    path: String(item.path || '')
  };
}

async function listDirectory({ token, dir = '/', request = fetch, hosts } = {}) {
  if (!token) throw new Error('请先授权百度网盘。');
  const target = normalizeDir(dir);
  const pan = resolveHosts(hosts).pan;
  const entries = [];
  let start = 0;
  while (true) {
    const query = new URLSearchParams({
      method: 'list',
      access_token: String(token),
      dir: target,
      order: 'name',
      start: String(start),
      limit: '1000',
      web: '1'
    });
    const response = await request(pan + '/rest/2.0/xpan/file?' + query.toString(), { method: 'GET' });
    const body = await readJson(response, '读取网盘目录');
    const list = Array.isArray(body.list) ? body.list : [];
    for (const item of list) entries.push(normalizeEntry(item));
    if (list.length < 1000) break;
    start += list.length;
    // 防御：真出现「每次都给满 1000 条」的异常数据时别死循环。
    if (start > 100000) break;
  }
  entries.sort((left, right) => (right.isDir - left.isDir) || left.name.localeCompare(right.name, 'zh'));
  return { dir: target, entries };
}

function normalizeDir(dir) {
  const text = String(dir ?? '/').trim() || '/';
  if (!text.startsWith('/')) return '/' + text;
  return text;
}

// filemetas 拿直链。dlink 带时效签名，不能缓存下来下次接着用。
async function fileMetas({ token, fsids, request = fetch, hosts, signal } = {}) {
  if (!token) throw new Error('请先授权百度网盘。');
  const ids = (Array.isArray(fsids) ? fsids : [fsids]).map(Number).filter(Number.isFinite);
  if (!ids.length) throw new Error('没有指定要导入的文件。');
  const query = new URLSearchParams({
    method: 'filemetas',
    access_token: String(token),
    fsids: JSON.stringify(ids),
    dlink: '1',
    thumb: '0',
    extra: '1'
  });
  const init = signal ? { method: 'GET', signal } : { method: 'GET' };
  const response = await request(resolveHosts(hosts).pan + '/rest/2.0/xpan/multimedia?' + query.toString(), init);
  const body = await readJson(response, '读取文件信息');
  const list = Array.isArray(body.list) ? body.list : [];
  return list.map(item => ({
    fsid: Number(item.fsid),
    name: String(item.filename || item.server_filename || ''),
    size: Number(item.size) || 0,
    dlink: String(item.dlink || '')
  }));
}

const CHUNK_BYTES = 4 * 1024 * 1024;

function buildDlinkUrl(dlink, token) {
  return dlink + (dlink.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(String(token));
}

async function readDownloadError(response) {
  let detail = '';
  try {
    const body = await response.json();
    if (body && typeof body.errno === 'number') detail = describeErrno(body.errno, '下载失败');
  } catch { /* 不是 JSON 就算了 */ }
  return detail || '百度网盘拒绝下载（HTTP ' + response.status + '）。直链可能已过期，重试一次。';
}

async function readChunkResumeState(partPath, statePath, fsid, totalSize) {
  try {
    const raw = await fsp.readFile(statePath, 'utf8');
    const saved = JSON.parse(raw);
    if (!saved || Number(saved.fsid) !== Number(fsid) || saved.size !== totalSize) return 0;
    const downloaded = Number(saved.downloaded);
    if (!Number.isInteger(downloaded) || downloaded <= 0 || downloaded >= totalSize) return 0;
    const stat = await fsp.stat(partPath);
    if (!stat.isFile() || stat.size < downloaded) return 0;
    if (stat.size > downloaded) await fsp.truncate(partPath, downloaded);
    return downloaded;
  } catch {
    return 0;
  }
}

async function cleanupChunkFiles(partPath, statePath) {
  await Promise.all([
    fsp.rm(partPath, { force: true }).catch(() => {}),
    fsp.rm(statePath, { force: true }).catch(() => {})
  ]);
}

// 下载：dlink 是直链，必须带 Referer/UA 才能过防盗链。
// 用流式落盘而不是 arrayBuffer——几十集的课程视频一次性读进内存会直接把主进程撑爆，
// 这正是这次「长视频低内存」要治的病，不能在新功能里再犯一次。
async function download({ token, fsid, name, destDir, onProgress, signal, request = fetch, userAgent = PAN_UA, hosts } = {}) {
  if (!token) throw new Error('请先授权百度网盘。');
  if (!destDir) throw new Error('请先设置下载目录。');
  if (signal?.aborted) throw new Error('已取消下载。');
  const pan = resolveHosts(hosts).pan;
  let metas;
  try {
    metas = await fileMetas({ token, fsids: [fsid], request, hosts, signal });
  } catch (error) {
    if (signal?.aborted) throw new Error('已取消下载。');
    throw error;
  }
  let meta = metas.find(item => item.fsid === Number(fsid)) || metas[0];
  if (!meta) throw new Error('找不到这个文件，可能已被删除。');
  if (!meta.dlink) throw new Error('百度网盘没有返回下载直链，可能是文件过大或权限不足。');
  const fileName = sanitizeName(String(name || meta.name || 'baidu-file'));
  await fsp.mkdir(destDir, { recursive: true });
  const target = await uniquePath(destDir, fileName);

  // 小于等于 4MB 的文件直接单次 GET，避免多发一次 Range 请求。
  if (!(meta.size > CHUNK_BYTES)) {
    const url = buildDlinkUrl(meta.dlink, token);
    const response = await request(url, {
      method: 'GET',
      headers: { 'User-Agent': userAgent, Referer: pan + '/' },
      signal
    });
    if (!response.ok) {
      throw new Error(await readDownloadError(response));
    }
    const total = Number(response.headers.get('content-length')) || meta.size || 0;
    let written = 0;
    // 取消或断线时不能留下半截 mp4：那东西下回看起来像个能播的文件，
    // 用户点开才发现坏了，比直接没有更坑。
    try {
      if (!response.body) throw new Error('下载响应体为空');
      const source = Readable.fromWeb(response.body);
      source.on('data', chunk => {
        written += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ written, total }); } catch { /* 进度回调不该影响下载 */ }
        }
      });
      await pipeline(source, fs.createWriteStream(target), { signal });
    } catch (error) {
      await fsp.rm(target, { force: true }).catch(() => {});
      throw signal?.aborted ? new Error('已取消下载。') : new Error('下载中断（' + (error.message || '连接断开') + '）。');
    }
    return { path: target, name: fileName, size: written || total };
  }

  // 大于 4MB：按 4MB 分片走 Range 断点续传，并兼容忽略 Range 直接回 200 整包的服务器。
  const partPath = target + '.part';
  const statePath = target + '.state';
  let offset = await readChunkResumeState(partPath, statePath, fsid, meta.size);
  if (offset === 0) await cleanupChunkFiles(partPath, statePath);

  let refreshedThisChunk = false;
  while (offset < meta.size) {
    if (signal?.aborted) {
      await cleanupChunkFiles(partPath, statePath);
      throw new Error('已取消下载。');
    }
    const end = Math.min(offset + CHUNK_BYTES - 1, meta.size - 1);
    const url = buildDlinkUrl(meta.dlink, token);
    let response;
    try {
      response = await request(url, {
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Referer: pan + '/',
          Range: 'bytes=' + offset + '-' + end
        },
        signal
      });
    } catch (error) {
      if (signal?.aborted || offset === 0) await cleanupChunkFiles(partPath, statePath);
      throw signal?.aborted ? new Error('已取消下载。') : new Error('下载中断（' + (error.message || '连接断开') + '）。');
    }

    if (!response.ok) {
      const detail = await readDownloadError(response);
      if ((response.status === 401 || response.status === 403) && offset > 0 && !refreshedThisChunk) {
        refreshedThisChunk = true;
        try {
          const freshMetas = await fileMetas({ token, fsids: [fsid], request, hosts, signal });
          const freshMeta = freshMetas.find(item => item.fsid === Number(fsid)) || freshMetas[0];
          if (freshMeta && freshMeta.dlink) {
            meta = freshMeta;
            continue;
          }
        } catch (refreshError) {
          if (signal?.aborted || /重新授权|不存在|权限|HTTP 40[134]/.test(String(refreshError?.message || ''))) {
            await cleanupChunkFiles(partPath, statePath);
          }
          if (signal?.aborted) throw new Error('已取消下载。');
          throw refreshError;
        }
      }
      const isTransient = (response.status === 429 || response.status >= 500) && offset > 0 && !signal?.aborted;
      if (!isTransient) await cleanupChunkFiles(partPath, statePath);
      throw new Error(detail);
    }

    if (response.status === 200) {
      const total = Number(response.headers.get('content-length')) || meta.size || 0;
      let written = 0;
      try {
        if (!response.body) throw new Error('下载响应体为空');
        const source = Readable.fromWeb(response.body);
        source.on('data', chunk => {
          written += chunk.length;
          if (typeof onProgress === 'function') {
            try { onProgress({ written, total }); } catch { /* 进度回调不该影响下载 */ }
          }
        });
        await pipeline(source, fs.createWriteStream(partPath, { flags: 'w' }), { signal });
      } catch (error) {
        await cleanupChunkFiles(partPath, statePath);
        throw signal?.aborted ? new Error('已取消下载。') : new Error('下载中断（' + (error.message || '连接断开') + '）。');
      }
      await fsp.rm(statePath, { force: true }).catch(() => {});
      await fsp.rename(partPath, target);
      return { path: target, name: fileName, size: written || total };
    }

    if (offset > 0) await fsp.truncate(partPath, offset);
    let chunkWritten = 0;
    try {
      if (!response.body) throw new Error('下载响应体为空');
      const source = Readable.fromWeb(response.body);
      source.on('data', chunk => {
        chunkWritten += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress({ written: offset + chunkWritten, total: meta.size }); } catch { /* 进度回调不该影响下载 */ }
        }
      });
      await pipeline(source, fs.createWriteStream(partPath, { flags: offset === 0 ? 'w' : 'a' }), { signal });
    } catch (error) {
      if (signal?.aborted || offset === 0) {
        await cleanupChunkFiles(partPath, statePath);
      } else {
        await fsp.truncate(partPath, offset).catch(() => {});
      }
      throw signal?.aborted ? new Error('已取消下载。') : new Error('下载中断（' + (error.message || '连接断开') + '）。');
    }
    if (chunkWritten === 0) {
      if (offset === 0) await cleanupChunkFiles(partPath, statePath);
      throw new Error('下载中断（服务器返回了空数据块）。');
    }
    offset += chunkWritten;
    refreshedThisChunk = false;
    await fsp.writeFile(statePath, JSON.stringify({ fsid: Number(fsid), size: meta.size, downloaded: offset }), 'utf8');
  }

  await fsp.rm(statePath, { force: true }).catch(() => {});
  await fsp.rename(partPath, target);
  return { path: target, name: fileName, size: offset };
}

// 文件名要过 Windows 的非法字符表；百度里的文件名带 emoji 和全角符号很正常。
function sanitizeName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return cleaned.slice(0, 180) || 'baidu-file';
}

async function uniquePath(dir, fileName) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  let candidate = path.join(dir, fileName);
  let index = 1;
  while (true) {
    try {
      await fsp.access(candidate);
      candidate = path.join(dir, base + '-' + index + ext);
      index += 1;
      if (index > 999) return path.join(dir, base + '-' + Date.now() + ext);
    } catch {
      return candidate;
    }
  }
}

// 百度网盘里什么都能放：mkv/mp4 视频、mp3 音频，还有 .srt/.ass 字幕。
// 导入时可视频和字幕一起挑，这样长视频不用再跑一遍语音转字幕。
const MEDIA_EXT = new Set(['.mp4', '.m4v', '.mkv', '.mov', '.avi', '.flv', '.wmv', '.webm', '.ts', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg']);
const SUBTITLE_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa']);

function classifyName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (MEDIA_EXT.has(ext)) return 'media';
  if (SUBTITLE_EXT.has(ext)) return 'subtitle';
  return 'other';
}

// 「第03讲.mp4」和「第03讲.srt」靠文件名主干配对。
// 只认完全相同的主干：差一个字就不配，宁可让用户手动挂字幕，
// 也不要把别的课的字幕贴到这一集上——那种错很难被发现。
function stemKey(name) {
  return path.parse(String(name || '')).name.trim().toLowerCase();
}

function matchSubtitle(mediaName, subtitles) {
  const key = stemKey(mediaName);
  if (!key) return null;
  const list = Array.isArray(subtitles) ? subtitles : [];
  const matches = list.filter(item => item && stemKey(item.name) === key);
  if (!matches.length) return null;
  const rank = name => {
    const ext = path.extname(String(name || '')).toLowerCase();
    if (ext === '.srt') return 0;
    if (ext === '.vtt') return 1;
    if (ext === '.ass') return 2;
    if (ext === '.ssa') return 3;
    return 4;
  };
  matches.sort((a, b) => rank(a.name) - rank(b.name));
  return matches[0];
}

function selectAutoSubtitles(entries, mediaFiles, checkedSubtitles) {
  const mediaList = Array.isArray(mediaFiles) ? mediaFiles : [];
  const checkedList = Array.isArray(checkedSubtitles) ? checkedSubtitles : [];
  const checkedFsids = new Set(checkedList.map(item => Number(item?.fsid)).filter(Number.isFinite));
  const coveredStems = new Set(
    checkedList
      .filter(item => ['.srt', '.vtt'].includes(path.extname(String(item?.name || '')).toLowerCase()))
      .map(item => stemKey(item.name))
      .filter(Boolean)
  );
  const entryList = Array.isArray(entries) ? entries : [];
  const candidatesByStem = new Map();
  for (const entry of entryList) {
    if (!entry || entry.isDir) continue;
    const ext = path.extname(String(entry.name || '')).toLowerCase();
    if (ext !== '.srt' && ext !== '.vtt') continue;
    if (checkedFsids.has(Number(entry.fsid))) continue;
    const key = stemKey(entry.name);
    if (!key || coveredStems.has(key)) continue;
    if (!candidatesByStem.has(key)) candidatesByStem.set(key, []);
    candidatesByStem.get(key).push(entry);
  }
  const picked = [];
  const pickedFsids = new Set();
  for (const media of mediaList) {
    const key = stemKey(media?.name);
    if (!key || coveredStems.has(key)) continue;
    const candidates = candidatesByStem.get(key);
    if (!candidates || !candidates.length) continue;
    const chosen = matchSubtitle(media.name, candidates);
    if (chosen && !pickedFsids.has(Number(chosen.fsid))) {
      picked.push(chosen);
      pickedFsids.add(Number(chosen.fsid));
      coveredStems.add(key);
    }
  }
  return picked;
}

module.exports = {
  authorizeUrl,
  exchangeCode,
  refreshAccessToken,
  listDirectory,
  fileMetas,
  download,
  classifyName,
  sanitizeName,
  normalizeDir,
  describeErrno,
  stemKey,
  matchSubtitle,
  selectAutoSubtitles,
  resolveHosts,
  DEFAULT_HOSTS,
  CHUNK_BYTES,
  MEDIA_EXT,
  SUBTITLE_EXT,
  PAN_UA
};
