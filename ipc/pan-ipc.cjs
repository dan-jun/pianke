'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const baiduShare = require('../baidu-share.cjs');
const quark = require('../quark.cjs');
const {
  MAX_PAN_BATCH_VIDEOS,
  collectPanEntriesRecursive,
  matchSubtitleForFile,
  applyFolderCollections
} = require('./pan-folder-utils.cjs');

const MAX_SHARE_SESSIONS = 20;
const CAPTCHA_TIMEOUT_MS = 180000;

function createPanHandlers(ctx) {
  const {
    app,
    safeStorage,
    getWin,
    getWebServer,
    getBaiduSettings,
    writeBaiduSettings,
    baiduStatus: baseBaiduStatus,
    downloadDirectory,
    parseSubtitles,
    decodeSubtitles,
    put,
    defaultPrompt,
    notifyProjects,
    baiduHosts,
    quarkHosts,
    fetchImpl,
    pollIntervalMs,
    getCollections,
    saveCollections,
    collectionTools
  } = ctx;

  const baiduQr = baiduShare.createQrClient();
  const quarkQr = quark.createQrClient();
  const shareSessions = new Map();
  const captchaWaiters = new Map();

  let quarkSettingsCache = null;
  let baiduShareController = null;
  let quarkShareController = null;
  let didSweepQuarkTemp = false;

  function quarkSettingsPath() {
    return path.join(app.getPath('userData'), 'quark-settings.json');
  }

  function readQuarkSettings() {
    if (quarkSettingsCache) return quarkSettingsCache;
    const file = quarkSettingsPath();
    let parsed = {};
    if (fs.existsSync(file)) {
      let raw = '';
      try {
        raw = fs.readFileSync(file, 'utf8');
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是对象');
        parsed = value;
      } catch (error) {
        const backup = file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
        try { fs.writeFileSync(backup, raw, 'utf8'); } catch { /* ignore */ }
        console.warn('夸克配置读不出来（' + (error?.message || error) + '），已备份到 ' + path.basename(backup) + '。');
        parsed = {};
      }
    }
    quarkSettingsCache = parsed;
    return parsed;
  }

  function writeQuarkSettings(next) {
    const file = quarkSettingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    quarkSettingsCache = next;
  }

  function encryptJson(value, label) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(`系统密钥加密不可用，无法保存${label}登录凭证。`);
    }
    return safeStorage.encryptString(JSON.stringify(value)).toString('base64');
  }

  function decryptJson(encoded) {
    if (!encoded || !safeStorage.isEncryptionAvailable()) return null;
    try {
      const text = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function readBaiduCookies() {
    const settings = getBaiduSettings();
    const cookies = decryptJson(settings.encryptedCookieAuth);
    return cookies && cookies.BDUSS ? cookies : null;
  }

  function saveBaiduCookieAuth(cookies, account) {
    const settings = getBaiduSettings();
    const encryptedCookieAuth = encryptJson(cookies, '百度网盘');
    writeBaiduSettings({
      ...settings,
      encryptedCookieAuth,
      cookieAccount: {
        uid: String(account?.uid || ''),
        nickname: String(account?.nickname || ''),
        isVIP: Boolean(account?.isVIP),
        vipLabel: String(account?.vipLabel || ''),
        hasStoken: Boolean(account?.hasStoken)
      }
    });
  }

  function clearBaiduCookieAuth() {
    const settings = getBaiduSettings();
    const next = { ...settings };
    delete next.encryptedCookieAuth;
    delete next.cookieAccount;
    writeBaiduSettings(next);
  }

  function readQuarkCookies() {
    const settings = readQuarkSettings();
    const cookies = decryptJson(settings.encryptedCookies);
    return cookies && Object.keys(cookies).length ? cookies : null;
  }

  function saveQuarkAuth(cookies, account) {
    const current = readQuarkSettings();
    const encryptedCookies = encryptJson(cookies, '夸克网盘');
    writeQuarkSettings({
      ...current,
      encryptedCookies,
      account: account ? {
        uid: String(account.uid || ''),
        nickname: String(account.nickname || ''),
        isVIP: Boolean(account.isVIP),
        vipLabel: String(account.vipLabel || ''),
        totalCapacity: Number(account.totalCapacity) || 0,
        useCapacity: Number(account.useCapacity) || 0,
        freeCapacity: Number(account.freeCapacity) || 0
      } : current.account
    });
  }

  function clearQuarkAuth() {
    writeQuarkSettings({});
  }

  function baiduStatus() {
    const base = baseBaiduStatus();
    const cookies = readBaiduCookies();
    const settings = getBaiduSettings();
    const acct = settings.cookieAccount && typeof settings.cookieAccount === 'object' ? settings.cookieAccount : null;
    return {
      ...base,
      cookieAuthorized: Boolean(cookies && cookies.BDUSS),
      cookieAccount: cookies && acct ? {
        uid: String(acct.uid || ''),
        nickname: String(acct.nickname || ''),
        isVIP: Boolean(acct.isVIP),
        vipLabel: String(acct.vipLabel || ''),
        hasStoken: Boolean(acct.hasStoken)
      } : null
    };
  }

  function quarkStatus() {
    const cookies = readQuarkCookies();
    const settings = readQuarkSettings();
    const acct = settings.account && typeof settings.account === 'object' ? settings.account : null;
    return {
      authorized: Boolean(cookies),
      account: cookies && acct ? {
        uid: String(acct.uid || ''),
        nickname: String(acct.nickname || ''),
        isVIP: Boolean(acct.isVIP),
        vipLabel: String(acct.vipLabel || ''),
        totalCapacity: Number(acct.totalCapacity) || 0,
        useCapacity: Number(acct.useCapacity) || 0,
        freeCapacity: Number(acct.freeCapacity) || 0
      } : null,
      encryptionAvailable: safeStorage.isEncryptionAvailable()
    };
  }

  function emitBaiduProgress(info) {
    const win = getWin();
    if (win && !win.isDestroyed()) win.webContents.send('desk:baidu-progress', info);
    getWebServer()?.broadcast('baidu', info);
  }

  function emitQuarkProgress(info) {
    const win = getWin();
    if (win && !win.isDestroyed()) win.webContents.send('desk:quark-progress', info);
    getWebServer()?.broadcast('quark', info);
  }

  function emitPanCaptcha(info) {
    const win = getWin();
    if (win && !win.isDestroyed()) win.webContents.send('desk:pan-captcha', info);
    getWebServer()?.broadcast('pan-captcha', info);
  }

  function requestCaptchaFromUi({ provider, stage, prompt, imageDataUrl, signal }) {
    if (signal?.aborted) return Promise.reject(new Error('已取消。'));
    const challengeId = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        captchaWaiters.delete(challengeId);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('已取消验证码输入。'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('验证码输入超时，请重试。'));
      }, CAPTCHA_TIMEOUT_MS);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      captchaWaiters.set(challengeId, {
        resolve: code => { cleanup(); resolve(code); },
        reject: err => { cleanup(); reject(err); }
      });
      emitPanCaptcha({ challengeId, provider, stage: stage || '', prompt, imageDataUrl });
    });
  }

  function panCaptchaSubmit(input) {
    const challengeId = String(input?.challengeId || '').trim();
    const waiter = captchaWaiters.get(challengeId);
    if (!waiter) return false;
    if (input?.cancel) {
      waiter.reject(new Error('已取消验证码验证。'));
      return true;
    }
    const code = String(input?.code || '').trim();
    if (!code) {
      waiter.reject(new Error('验证码不能为空。'));
      return true;
    }
    waiter.resolve(code);
    return true;
  }

  function storeShareSession(session) {
    const sessionId = randomUUID();
    if (shareSessions.size >= MAX_SHARE_SESSIONS) {
      const oldestKey = shareSessions.keys().next().value;
      if (oldestKey) shareSessions.delete(oldestKey);
    }
    shareSessions.set(sessionId, session);
    return sessionId;
  }

  function getShareSession(sessionId, expectedProvider) {
    const session = shareSessions.get(String(sessionId || ''));
    if (!session || (expectedProvider && session.provider !== expectedProvider)) {
      throw new Error('分享会话已过期，请重新解析链接。');
    }
    return session;
  }

  // ===== Baidu Cookie / QR & Share =====

  async function baiduQrStart() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统密钥加密不可用，无法保存百度网盘登录凭证。');
    }
    return baiduQr.startQr({ hosts: baiduHosts, fetchImpl });
  }

  async function baiduQrPoll(input) {
    const id = typeof input === 'string' ? input : String(input?.id || '');
    const res = await baiduQr.pollQr(id, { hosts: baiduHosts, fetchImpl });
    if (res.state === 'confirmed') {
      saveBaiduCookieAuth(res.cookies, res.account);
      return { state: 'confirmed', account: res.account, status: baiduStatus() };
    }
    return { state: res.state };
  }

  async function baiduCookieLogin(input) {
    const raw = typeof input === 'string' ? input : String(input?.cookie || '');
    const res = await baiduShare.loginWithCookie(raw, { hosts: baiduHosts, fetchImpl });
    saveBaiduCookieAuth(res.cookies, res.account);
    return { account: res.account, status: baiduStatus() };
  }

  function baiduCookieLogout() {
    clearBaiduCookieAuth();
    return baiduStatus();
  }

  async function baiduShareOpen(input) {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    const pwd = typeof input === 'object' && input !== null ? String(input.pwd || '') : '';
    const session = await baiduShare.openShare({
      url,
      pwd,
      hosts: baiduHosts,
      fetchImpl,
      onCaptcha: challenge => requestCaptchaFromUi(challenge)
    });
    const sessionId = storeShareSession(session);
    const status = baiduStatus();
    return {
      sessionId,
      surl: session.surlFull,
      title: session.title,
      dir: session.dir,
      entries: session.entries,
      needsLogin: !status.cookieAuthorized,
      account: status.cookieAccount
    };
  }

  async function baiduShareList(input) {
    const session = getShareSession(input?.sessionId, 'baidu-share');
    return baiduShare.listShareDir(session, String(input?.dir || '/'), { hosts: baiduHosts, fetchImpl });
  }

  async function baiduShareImport(input) {
    if (baiduShareController) throw new Error('正在从百度分享导入，请等这一批结束。');
    const session = getShareSession(input?.sessionId, 'baidu-share');
    const cookies = readBaiduCookies();
    if (!cookies?.BDUSS) {
      throw new Error('下载百度网盘分享文件需要先连接百度账号（在「设置 → 百度网盘」扫码或粘贴 Cookie）。');
    }
    const files = Array.isArray(input?.files) ? input.files : [];
    const dir = typeof input?.dir === 'string' && input.dir.trim() ? input.dir.trim() : '/';
    const groupByFolder = input?.groupByFolder !== false;
    if (!files.length) throw new Error('请先选择要导入的文件。');

    baiduShareController = new AbortController();
    const signal = baiduShareController.signal;
    const directory = downloadDirectory();
    const created = [];
    const createdItems = [];
    const failed = [];
    let cancelled = false;
    try {
      const { media, subtitles: allSubtitles } = await collectPanEntriesRecursive({
        items: files,
        baseDir: dir,
        listDir: async target => baiduShare.listShareDir(session, target.dir || '/', { hosts: baiduHosts, fetchImpl, signal }),
        classifyName: baiduShare.classifyName,
        selectAutoSubtitles: baiduShare.selectAutoSubtitles,
        maxMedia: MAX_PAN_BATCH_VIDEOS,
        signal
      });
      const savedSubtitles = [];
      let cookieExpired = false;
      for (const file of allSubtitles) {
        if (signal.aborted) { cancelled = true; break; }
        try {
          const saved = await baiduShare.downloadShareFile({
            cookies,
            surlFull: session.surlFull,
            pwd: session.pwd,
            shareId: session.shareId,
            uk: session.uk,
            fsid: file.fsid,
            name: file.name,
            size: Number(file.size) || 0,
            destDir: path.join(directory, 'baidu-subs'),
            hosts: baiduHosts,
            fetchImpl,
            onCaptcha: challenge => requestCaptchaFromUi({ ...challenge, signal }),
            signal
          });
          savedSubtitles.push({
            name: saved.name,
            origName: file.name,
            path: saved.path,
            parentDir: file.parentDir || ''
          });
        } catch (error) {
          if (signal.aborted) { cancelled = true; break; }
          failed.push({ name: file.name, reason: String(error?.message || error) });
          if (error?.code === 'COOKIE_EXPIRED') { cookieExpired = true; break; }
        }
      }
      const totalFiles = media.length;
      for (let i = 0; i < totalFiles && !cookieExpired; i += 1) {
        if (signal.aborted) { cancelled = true; break; }
        const file = media[i];
        const index = i + 1;
        emitBaiduProgress({
          index,
          totalFiles,
          name: String(file.name || ''),
          written: 0,
          total: Number(file.size) || 0
        });
        try {
          const saved = await baiduShare.downloadShareFile({
            cookies,
            surlFull: session.surlFull,
            pwd: session.pwd,
            shareId: session.shareId,
            uk: session.uk,
            fsid: file.fsid,
            name: file.name,
            size: Number(file.size) || 0,
            destDir: directory,
            hosts: baiduHosts,
            fetchImpl,
            onCaptcha: challenge => requestCaptchaFromUi({ ...challenge, signal }),
            onProgress: ({ written, total }) => {
              emitBaiduProgress({ index, totalFiles, name: String(file.name || ''), written, total });
            },
            signal
          });
          let segments = [];
          let importWarning = '';
          const matched = matchSubtitleForFile(file, savedSubtitles, baiduShare.matchSubtitle, saved.name);
          if (matched) {
            try { segments = parseSubtitles(decodeSubtitles(fs.readFileSync(matched.path))); }
            catch { importWarning = '视频已导入，但同名字幕读不出来。'; }
          } else if (path.extname(saved.name).toLowerCase() !== '.srt') {
            importWarning = '没有配套字幕，可以点击语音转字幕。';
          }
          const project = put({
            id: randomUUID(),
            title: path.parse(saved.name).name,
            mediaPath: saved.path,
            mediaRevision: randomUUID(),
            sourceUrl: `https://pan.baidu.com/s/${session.surlFull}`,
            sourceType: 'baidu',
            prompt: defaultPrompt,
            segments,
            notes: null,
            answers: [],
            learning: {}
          });
          created.push({
            ...project,
            importWarning
          });
          createdItems.push({ projectId: project.id, parentDir: file.parentDir || '' });
        } catch (error) {
          if (signal.aborted) { cancelled = true; break; }
          failed.push({ name: file.name, reason: String(error?.message || error) });
          if (error?.code === 'COOKIE_EXPIRED') break;
        }
      }
      if (!created.length && !cancelled) {
        throw new Error(failed.length ? '没有导入成功的文件：' + failed[0].reason : '没有导入成功的文件。');
      }
      const updatedCollections = groupByFolder && createdItems.length
        ? applyFolderCollections({ createdItems, getCollections, saveCollections, collectionTools, randomUUID })
        : [];
      return { created, failed, cancelled, collections: updatedCollections };
    } finally {
      baiduShareController = null;
      notifyProjects();
    }
  }

  function baiduShareCancel() {
    baiduShareController?.abort();
    return true;
  }

  // ===== Quark Cookie / QR & Share =====

  async function quarkQrStart() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统密钥加密不可用，无法保存夸克网盘登录凭证。');
    }
    return quarkQr.startQr({ hosts: quarkHosts, fetchImpl });
  }

  async function quarkQrPoll(input) {
    const id = typeof input === 'string' ? input : String(input?.id || '');
    const res = await quarkQr.pollQr(id, { hosts: quarkHosts, fetchImpl });
    if (res.state === 'confirmed') {
      saveQuarkAuth(res.cookies, res.account);
      return { state: 'confirmed', account: res.account, status: quarkStatus() };
    }
    return { state: res.state };
  }

  async function quarkCookieLogin(input) {
    const raw = typeof input === 'string' ? input : String(input?.cookie || '');
    const res = await quark.loginWithCookie(raw, { hosts: quarkHosts, fetchImpl });
    saveQuarkAuth(res.cookies, res.account);
    return { account: res.account, status: quarkStatus() };
  }

  function quarkCookieLogout() {
    clearQuarkAuth();
    return quarkStatus();
  }

  async function quarkShareOpen(input) {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    const pwd = typeof input === 'object' && input !== null ? String(input.pwd || '') : '';
    const session = await quark.openShare({ url, pwd, hosts: quarkHosts, fetchImpl });
    const sessionId = storeShareSession(session);
    const status = quarkStatus();
    return {
      sessionId,
      pwdId: session.pwdId,
      title: session.title,
      dir: session.dir,
      dirId: session.dirId,
      entries: session.entries,
      needsLogin: !status.authorized,
      account: status.account
    };
  }

  async function quarkShareList(input) {
    const session = getShareSession(input?.sessionId, 'quark-share');
    const target = input?.dirId || input?.dir || '0';
    return quark.listShareDir(session, String(target), { hosts: quarkHosts, fetchImpl });
  }

  async function quarkShareImport(input) {
    if (quarkShareController) throw new Error('正在从夸克网盘导入，请等这一批结束。');
    const session = getShareSession(input?.sessionId, 'quark-share');
    let cookies = readQuarkCookies();
    if (!cookies) {
      throw new Error('下载夸克网盘文件需要先登录夸克账号（夸克接口要求先临时转存到你的网盘，下载完自动删除）。');
    }
    const files = Array.isArray(input?.files) ? input.files : [];
    const dirTarget = input?.dirId || input?.dir || '0';
    const baseDirPath = typeof input?.dir === 'string' && input.dir.trim() ? input.dir.trim() : '/';
    const groupByFolder = input?.groupByFolder !== false;
    if (!files.length) throw new Error('请先选择要导入的文件。');

    quarkShareController = new AbortController();
    const signal = quarkShareController.signal;
    const directory = downloadDirectory();
    const created = [];
    const createdItems = [];
    const failed = [];
    const cleanupWarnings = [];
    let cancelled = false;
    const onCookiesUpdated = updated => {
      cookies = updated;
      try { saveQuarkAuth(updated, null); } catch { /* ignore */ }
    };

    try {
      if (!didSweepQuarkTemp) {
        didSweepQuarkTemp = true;
        try {
          await quark.cleanupTempFolder(cookies, { maxAgeMs: 2 * 3600 * 1000, hosts: quarkHosts, fetchImpl, signal });
        } catch {
          // Best-effort sweep for stale temp files from prior hard crashes.
        }
      }
      const { media, subtitles: allSubtitles } = await collectPanEntriesRecursive({
        items: files,
        baseDir: baseDirPath,
        baseDirId: String(dirTarget),
        listDir: async target => quark.listShareDir(session, String(target.dirId || target.dir || '0'), { hosts: quarkHosts, fetchImpl, signal }),
        classifyName: quark.classifyName,
        selectAutoSubtitles: quark.selectAutoSubtitles,
        maxMedia: MAX_PAN_BATCH_VIDEOS,
        signal
      });
      const savedSubtitles = [];
      let cookieExpired = false;
      for (const file of allSubtitles) {
        if (signal.aborted) { cancelled = true; break; }
        const fileInfo = session.files.get(String(file.fid || file.fsid || ''));
        try {
          const saved = await quark.downloadShareFile({
            cookies,
            onCookiesUpdated,
            pwdId: session.pwdId,
            passcode: session.passcode,
            fid: String(file.fid || file.fsid || ''),
            pdirFid: file.pdirFid || fileInfo?.pdirFid || '0',
            name: file.name,
            size: Number(file.size) || 0,
            destDir: path.join(directory, 'quark-subs'),
            hosts: quarkHosts,
            fetchImpl,
            pollIntervalMs,
            signal
          });
          if (saved.cleanupWarning) cleanupWarnings.push(saved.cleanupWarning);
          savedSubtitles.push({
            name: saved.name,
            origName: file.name,
            path: saved.path,
            parentDir: file.parentDir || ''
          });
        } catch (error) {
          if (signal.aborted) { cancelled = true; break; }
          failed.push({ name: file.name, reason: String(error?.message || error) });
          if (error?.code === 'COOKIE_EXPIRED') { cookieExpired = true; break; }
        }
      }

      const totalFiles = media.length;
      for (let i = 0; i < totalFiles && !cookieExpired; i += 1) {
        if (signal.aborted) { cancelled = true; break; }
        const file = media[i];
        const fileInfo = session.files.get(String(file.fid || file.fsid || ''));
        const index = i + 1;
        emitQuarkProgress({
          index,
          totalFiles,
          name: String(file.name || ''),
          phase: '正在准备临时转存…',
          written: 0,
          total: Number(file.size) || 0
        });
        try {
          const saved = await quark.downloadShareFile({
            cookies,
            onCookiesUpdated,
            pwdId: session.pwdId,
            passcode: session.passcode,
            fid: String(file.fid || file.fsid || ''),
            pdirFid: file.pdirFid || fileInfo?.pdirFid || '0',
            name: file.name,
            size: Number(file.size) || 0,
            destDir: directory,
            hosts: quarkHosts,
            fetchImpl,
            pollIntervalMs,
            onPhase: phase => {
              emitQuarkProgress({
                index,
                totalFiles,
                name: String(file.name || ''),
                phase,
                written: 0,
                total: Number(file.size) || 0
              });
            },
            onProgress: ({ written, total }) => {
              emitQuarkProgress({ index, totalFiles, name: String(file.name || ''), phase: '', written, total });
            },
            signal
          });
          if (saved.cleanupWarning) cleanupWarnings.push(saved.cleanupWarning);
          let segments = [];
          let importWarning = '';
          const matched = matchSubtitleForFile(file, savedSubtitles, quark.matchSubtitle, saved.name);
          if (matched) {
            try { segments = parseSubtitles(decodeSubtitles(fs.readFileSync(matched.path))); }
            catch { importWarning = '视频已导入，但同名字幕读不出来。'; }
          } else if (path.extname(saved.name).toLowerCase() !== '.srt') {
            importWarning = '没有配套字幕，可以点击语音转字幕。';
          }
          const project = put({
            id: randomUUID(),
            title: path.parse(saved.name).name,
            mediaPath: saved.path,
            mediaRevision: randomUUID(),
            sourceUrl: `https://pan.quark.cn/s/${session.pwdId}`,
            sourceType: 'quark',
            prompt: defaultPrompt,
            segments,
            notes: null,
            answers: [],
            learning: {}
          });
          created.push({
            ...project,
            importWarning
          });
          createdItems.push({ projectId: project.id, parentDir: file.parentDir || '' });
        } catch (error) {
          if (signal.aborted) { cancelled = true; break; }
          failed.push({ name: file.name, reason: String(error?.message || error) });
          if (error?.code === 'COOKIE_EXPIRED') break;
        }
      }
      if (!created.length && !cancelled) {
        throw new Error(failed.length ? '没有导入成功的文件：' + failed[0].reason : '没有导入成功的文件。');
      }
      const updatedCollections = groupByFolder && createdItems.length
        ? applyFolderCollections({ createdItems, getCollections, saveCollections, collectionTools, randomUUID })
        : [];
      return { created, failed, cancelled, cleanupWarnings, collections: updatedCollections };
    } finally {
      quarkShareController = null;
      notifyProjects();
    }
  }

  function quarkShareCancel() {
    quarkShareController?.abort();
    return true;
  }

  async function quarkCleanupTemp() {
    const cookies = readQuarkCookies();
    if (!cookies) throw new Error('请先登录夸克网盘账号后再清理临时转存目录。');
    return quark.cleanupTempFolder(cookies, { hosts: quarkHosts, fetchImpl });
  }

  return {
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
  };
}

module.exports = { createPanHandlers };
