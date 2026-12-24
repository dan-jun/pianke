'use strict';

(function () {
  const {
    AI_PLATFORM_PRESETS = [],
    parseConnectionInput, classifyPageUrl, parseBatchUrls, buildCollectionViews,
    formatSseEvent, splitTextWithTimestamps, formatSeconds,
    parseBiliFavFolders, parseBiliFavResources, filterFavEntries,
    createPiankeClient
  } = window.PiankeExtClient;
  const STORAGE_KEY = 'pianke_ext_connection';

  const $ = id => document.getElementById(id);

  let client = null;
  let sseController = null;
  let sseRetryTimer = null;
  let currentTab = { id: null, url: '', title: '', info: { kind: 'unsupported', isBilibili: false, label: '未知' } };
  let probedCollection = null;
  let collectionViews = [];
  let activeCollectionView = null;
  let busy = false;
  let lastResultMarkdown = '';
  let tabEpoch = 0;
  let lastSavedConn = null;
  let batchCancelled = false;
  let favFolders = [];
  let favEntries = [];
  let activeFavFolderTitle = 'B站收藏夹';

  function appendLog(text) {
    const host = $('log-list');
    const row = document.createElement('div');
    row.className = 'log-item';
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    row.textContent = `[${stamp}] ${text}`;
    host.prepend(row);
    while (host.children.length > 25) host.lastElementChild.remove();
  }

  function setProgress(text, percent = null, active = true) {
    const wrap = $('progress-wrap');
    if (!active && !text) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    $('progress-text').textContent = text || '';
    const fill = $('progress-fill');
    if (Number.isFinite(percent)) {
      fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    } else if (active) {
      fill.style.width = '35%';
    }
  }

  function setBusy(nextBusy, cancellable = false) {
    busy = nextBusy;
    if ($('quick-summary-btn')) $('quick-summary-btn').disabled = nextBusy;
    $('import-media-btn').disabled = nextBusy;
    $('col-import').disabled = nextBusy;
    if ($('col-quick-summary')) $('col-quick-summary').disabled = nextBusy;
    $('col-all').disabled = nextBusy;
    $('col-invert').disabled = nextBusy;
    for (const btn of $('collection-views').querySelectorAll('button')) btn.disabled = nextBusy;
    if ($('batch-paste-btn')) $('batch-paste-btn').disabled = nextBusy;
    if ($('fav-load-btn')) $('fav-load-btn').disabled = nextBusy;
    if ($('fav-import-btn')) $('fav-import-btn').disabled = nextBusy;
    if ($('fav-summary-btn')) $('fav-summary-btn').disabled = nextBusy;
    $('web-url-summarize').disabled = nextBusy;
    $('push-dom-project').disabled = nextBusy;
    $('push-dom-summarize').disabled = nextBusy;
    $('cancel-import-btn').hidden = !cancellable;
  }

  async function seekActiveTabVideo(seconds) {
    if (!currentTab.id || !chrome?.scripting?.executeScript) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: currentTab.id },
        args: [seconds],
        func: sec => {
          const videos = [...document.querySelectorAll('video')];
          const target = videos.find(v => (v.readyState > 0 || v.videoWidth > 0) && !v.ended) || videos[0];
          if (!target) return false;
          target.currentTime = Number(sec);
          const p = typeof target.play === 'function' ? target.play() : null;
          if (p && typeof p.catch === 'function') p.catch(() => {});
          return true;
        }
      });
    } catch { /* ignore seek errors on restricted pages */ }
  }

  function showResult(markdown, { keepTabs = false } = {}) {
    if (!markdown) return;
    if (!keepTabs && $('result-ep-tabs')) {
      $('result-ep-tabs').hidden = true;
      $('result-ep-tabs').replaceChildren();
    }
    lastResultMarkdown = markdown;
    const out = $('result-output');
    out.replaceChildren();
    const tokens = splitTextWithTimestamps(markdown);
    for (const tok of tokens) {
      if (tok.type === 'timestamp') {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ts-chip';
        chip.dataset.seconds = String(tok.seconds);
        chip.textContent = tok.label;
        chip.title = `跳转到 ${tok.label}`;
        chip.addEventListener('click', () => { void seekActiveTabVideo(tok.seconds); });
        out.append(chip);
      } else {
        out.append(document.createTextNode(tok.text));
      }
    }
    $('result-card').hidden = false;
  }

  function showBatchResults(items) {
    const list = Array.isArray(items) ? items : [];
    const tabsEl = $('result-ep-tabs');
    if (tabsEl) tabsEl.replaceChildren();
    if (!list.length) {
      if (tabsEl) tabsEl.hidden = true;
      return;
    }
    if (tabsEl && list.length > 1) {
      list.forEach((item, index) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'ep-tab' + (index === 0 ? ' active' : '');
        tab.dataset.index = String(index);
        tab.textContent = item.title || `第 ${index + 1} 集`;
        tab.title = item.title || `第 ${index + 1} 集`;
        tab.addEventListener('click', () => {
          for (const btn of tabsEl.querySelectorAll('.ep-tab')) {
            btn.classList.toggle('active', btn === tab);
          }
          showResult(item.markdown, { keepTabs: true });
        });
        tabsEl.append(tab);
      });
      tabsEl.hidden = false;
    } else if (tabsEl) {
      tabsEl.hidden = true;
    }
    showResult(list[0].markdown, { keepTabs: list.length > 1 });
  }

  async function summarizeCreatedProjects(created, { epoch = null, checkEpoch = false } = {}) {
    const withSubs = (Array.isArray(created) ? created : [])
      .filter(proj => proj?.id && Array.isArray(proj.segments) && proj.segments.length > 0);
    if (!withSubs.length) return { summaries: [], withSubsCount: 0, genFailed: 0 };
    const summaries = [];
    let genFailed = 0;
    for (let i = 0; i < withSubs.length; i += 1) {
      if (batchCancelled || (checkEpoch && epoch !== tabEpoch)) break;
      const proj = withSubs[i];
      const pct = Math.round((i / withSubs.length) * 100);
      setProgress(`正在总结第 ${i + 1}/${withSubs.length} 集：${proj.title || ''}`, pct, true);
      try {
        const updated = await client.invoke('generate', proj.id, {});
        if (checkEpoch && epoch !== tabEpoch) return { summaries, withSubsCount: withSubs.length, genFailed, aborted: true };
        const md = updated?.notes?.text || '';
        if (md) {
          summaries.push({
            id: proj.id,
            title: proj.title || updated?.title || `第 ${i + 1} 集`,
            markdown: md
          });
        } else {
          genFailed += 1;
        }
      } catch {
        genFailed += 1;
      }
    }
    return { summaries, withSubsCount: withSubs.length, genFailed, aborted: false };
  }

  function stopSse() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (sseController) {
      sseController.abort();
      sseController = null;
    }
    $('sse-state').textContent = '未订阅';
  }

  async function startSse() {
    stopSse();
    if (!client || !client.token) return;
    const controller = new AbortController();
    sseController = controller;
    $('sse-state').textContent = '连接实时流…';
    let retryScheduled = false;
    const scheduleReconnect = () => {
      if (retryScheduled || sseController !== controller || controller.signal.aborted) return;
      retryScheduled = true;
      $('sse-state').textContent = '推送已断开（将重试）';
      sseRetryTimer = setTimeout(() => {
        sseRetryTimer = null;
        if (sseController === controller && !controller.signal.aborted) {
          void startSse();
        }
      }, 4000);
    };
    try {
      await client.streamEvents({
        signal: controller.signal,
        onOpen: () => {
          $('sse-state').textContent = '已订阅实时进度';
        },
        onEvent: ({ event, data }) => {
          const formatted = formatSseEvent(event, data);
          if (event === 'online' || event === 'generate' || event === 'transcribe') {
            setProgress(formatted.text, formatted.percent, formatted.active);
          }
          if (event === 'projects' || (event === 'generate' && data?.done)) {
            appendLog(formatted.text);
          }
        },
        onError: scheduleReconnect
      });
    } catch {
      scheduleReconnect();
    }
    scheduleReconnect();
  }

  async function connectWith(rawInput, port, persist = true) {
    const connBadge = $('conn-badge');
    const connHint = $('conn-hint');
    try {
      const parsed = parseConnectionInput(rawInput, port);
      if (!parsed.token) {
        throw new Error('请填写包含令牌（?t=…）的完整地址或直接粘贴令牌。');
      }
      const nextClient = createPiankeClient({
        baseUrl: parsed.baseUrl,
        token: parsed.token,
        fetchImpl: (...args) => window.fetch(...args)
      });
      await nextClient.ping();
      // Validate token via a light read channel
      await nextClient.invoke('lanStatus');
      client = nextClient;
      lastSavedConn = { rawInput, port: parsed.port };
      $('conn-port').value = String(parsed.port);
      connBadge.textContent = '已连接';
      connBadge.className = 'badge ok';
      connHint.textContent = `已连接片刻本机服务（端口 ${parsed.port}）`;
      $('open-web').hidden = false;
      if ($('open-desktop-settings')) $('open-desktop-settings').hidden = false;
      $('conn-card').open = false;
      if (persist) {
        await chrome.storage.local.set({ [STORAGE_KEY]: { rawInput, port: parsed.port } });
      }
      appendLog('已连接片刻桌面端');
      void startSse();
      return true;
    } catch (error) {
      client = null;
      lastSavedConn = null;
      stopSse();
      connBadge.textContent = '未连接';
      connBadge.className = 'badge err';
      connHint.textContent = error.message || '无法连接片刻，请确认片刻已打开。';
      $('open-web').hidden = true;
      if ($('open-desktop-settings')) $('open-desktop-settings').hidden = true;
      return false;
    }
  }

  async function refreshActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url || '';
    if (url !== currentTab.url) tabEpoch += 1;
    const title = tab?.title || url || '未知页面';
    const info = classifyPageUrl(url);
    currentTab = { id: tab?.id ?? null, url, title, info };
    probedCollection = null;
    collectionViews = [];
    activeCollectionView = null;
    $('collection-box').hidden = true;
    $('collection-views').hidden = true;
    $('collection-views').replaceChildren();
    $('collection-list').replaceChildren();

    $('tab-title').textContent = title;
    $('tab-url').textContent = url || '（无网址）';
    $('tab-kind').textContent = info.label;

    const isHttp = info.kind !== 'unsupported';
    $('media-actions').hidden = !(info.kind === 'video' || info.kind === 'podcast');
    if ($('quick-summary-btn')) $('quick-summary-btn').hidden = info.kind !== 'video';
    $('subs-only-row').hidden = info.kind === 'podcast';
    $('web-actions').hidden = !isHttp;
    $('import-media-btn').textContent = info.kind === 'podcast' ? '导入播客音频' : '导入完整视频';
    if ($('fav-card')) {
      $('fav-card').hidden = !info.isBilibili;
      if (!info.isBilibili && $('fav-body')) $('fav-body').hidden = true;
    }
  }

  function renderCollectionView(view) {
    if (!view) return;
    activeCollectionView = view;
    const viewsEl = $('collection-views');
    for (const btn of viewsEl.querySelectorAll('.ep-tab')) {
      btn.classList.toggle('active', btn.dataset.viewKey === view.key);
    }
    const list = $('collection-list');
    list.replaceChildren();
    const over50 = view.entries.length > 50 ? ' · 一次最多勾选 50 集，多于 50 集可分批勾选' : '';
    $('collection-meta').textContent = `${view.kind || '合集'}：${view.title || '选集'}（共 ${view.entries.length} 集）${over50}`;
    view.entries.forEach((entry, index) => {
      const label = document.createElement('label');
      label.className = 'collection-item';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = index === (Number.isInteger(view.current) ? view.current : 0);
      check.dataset.index = String(index);
      const span = document.createElement('span');
      span.textContent = entry.title || entry.url;
      label.append(check, span);
      list.append(label);
    });
  }

  function renderCollectionChecklist(probe) {
    probedCollection = probe;
    collectionViews = buildCollectionViews(probe);
    const viewsEl = $('collection-views');
    viewsEl.replaceChildren();
    if (collectionViews.length > 1) {
      collectionViews.forEach((view, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = idx === 0 ? 'ep-tab active' : 'ep-tab';
        btn.dataset.viewKey = view.key;
        btn.textContent = view.label;
        btn.disabled = busy;
        btn.addEventListener('click', () => {
          if (busy) return;
          renderCollectionView(view);
        });
        viewsEl.append(btn);
      });
      viewsEl.hidden = false;
    } else {
      viewsEl.hidden = true;
    }
    renderCollectionView(collectionViews[0]);
    $('collection-box').hidden = false;
  }

  async function extractTabDomText() {
    if (!currentTab.id) throw new Error('找不到当前标签页。');
    const results = await chrome.scripting.executeScript({
      target: { tabId: currentTab.id },
      func: () => {
        const title = document.title || '';
        const url = location.href;
        let root = null;
        for (const sel of ['#js_content', 'article', 'main']) {
          const el = document.querySelector(sel);
          if (el && (el.textContent || '').trim().length >= 80) { root = el; break; }
        }
        if (!root) root = document.body || document.documentElement;
        const clone = root.cloneNode(true);
        for (const el of clone.querySelectorAll('script,style,noscript,nav,footer,aside,svg,[hidden],[aria-hidden="true"]')) {
          el.remove();
        }
        const blockTags = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'TR', 'DT', 'DD', 'FIGCAPTION']);
        const parts = [];
        const walk = (node, inPre) => {
          if (!node) return;
          if (node.nodeType === 3) {
            if (inPre) {
              const raw = node.nodeValue.replace(/\r\n?/g, '\n');
              if (raw) parts.push(raw);
              return;
            }
            const clean = node.nodeValue.replace(/[ \t\r\n]+/g, ' ');
            if (clean.trim()) {
              parts.push(clean);
            } else if (clean && parts.length && !/\s$/.test(parts[parts.length - 1])) {
              parts.push(' ');
            }
            return;
          }
          if (node.nodeType !== 1) return;
          if (node.tagName === 'BR') { parts.push('\n'); return; }
          const nextPre = inPre || node.tagName === 'PRE';
          const isBlock = blockTags.has(node.tagName);
          if (isBlock && parts.length && parts[parts.length - 1] !== '\n') parts.push('\n');
          for (const child of node.childNodes) walk(child, nextPre);
          if (isBlock && parts.length && parts[parts.length - 1] !== '\n') parts.push('\n');
        };
        walk(clone, false);
        const text = parts.join('')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n[ \t]+/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        return { title, url, text };
      }
    });
    const payload = results?.[0]?.result;
    if (!payload || typeof payload.text !== 'string' || payload.text.trim().length < 20) {
      throw new Error('当前页面没有提取到足够的正文文本。');
    }
    return payload;
  }

  $('conn-save').addEventListener('click', () => {
    void connectWith($('conn-input').value, $('conn-port').value);
  });

  $('conn-test')?.addEventListener('click', async () => {
    const hint = $('conn-hint');
    hint.textContent = '正在测试片刻桌面端连接与模型配置…';
    try {
      const parsed = parseConnectionInput($('conn-input').value, $('conn-port').value);
      if (!parsed.token) throw new Error('请填写包含令牌（?t=…）的完整地址。');
      const probeClient = createPiankeClient({
        baseUrl: parsed.baseUrl,
        token: parsed.token,
        fetchImpl: (...args) => window.fetch(...args)
      });
      const started = Date.now();
      await probeClient.ping();
      await probeClient.invoke('lanStatus');
      const ms = await probeClient.invoke('modelStatus').catch(() => null);
      const latency = Math.max(1, Date.now() - started);
      const modelDesc = ms?.configured
        ? ` · 桌面模型已就绪（${ms.provider} / ${ms.model || '默认'}）`
        : ' · 桌面端尚未配置 AI 模型密钥';
      hint.textContent = `✓ 连接正常（端口 ${parsed.port}，${latency} ms）${modelDesc}`;
      appendLog(hint.textContent);
    } catch (error) {
      hint.textContent = `✗ 连接测试失败：${error.message || '请确认片刻桌面端正在运行。'}`;
      appendLog(hint.textContent);
    }
  });

  function renderAiPresetDetail() {
    const sel = $('ai-preset-select');
    const detail = $('ai-preset-detail');
    const localBtn = $('ai-preset-test-local');
    if (!sel || !detail) return;
    const preset = AI_PLATFORM_PRESETS.find(item => item.id === sel.value) || AI_PLATFORM_PRESETS[0];
    if (!preset) return;
    detail.textContent = `地址：${preset.baseUrl} ｜ 推荐文本：${preset.textModel} ｜ 视觉：${preset.visionModel}。${preset.note}`;
    if (localBtn) localBtn.hidden = !preset.local;
  }

  if ($('ai-preset-select') && AI_PLATFORM_PRESETS.length) {
    for (const preset of AI_PLATFORM_PRESETS) {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name;
      $('ai-preset-select').append(opt);
    }
    $('ai-preset-select').addEventListener('change', renderAiPresetDetail);
    renderAiPresetDetail();
  }

  $('ai-preset-test-local')?.addEventListener('click', async () => {
    const preset = AI_PLATFORM_PRESETS.find(item => item.id === $('ai-preset-select')?.value);
    if (!preset?.local) return;
    const detail = $('ai-preset-detail');
    detail.textContent = `正在探测本机接口 ${preset.baseUrl}/models …`;
    try {
      const res = await window.fetch(preset.baseUrl + '/models', { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      const names = [
        ...(Array.isArray(payload?.data) ? payload.data.map(x => x?.id) : []),
        ...(Array.isArray(payload?.models) ? payload.models.map(x => x?.name || x?.model) : [])
      ].filter(Boolean);
      detail.textContent = names.length
        ? `✓ 本机服务在线，发现 ${names.length} 个模型：${names.slice(0, 4).join('、')}`
        : '✓ 本机服务在线（未列出模型名，请在桌面端手动填写）';
    } catch (error) {
      detail.textContent = `✗ 无法连接本机模型服务（${preset.baseUrl}）：${error.message || '请确认服务已启动'}`;
    }
  });

  $('open-desktop-settings')?.addEventListener('click', () => {
    if (!client) return;
    const url = `${client.baseUrl}/?t=${encodeURIComponent(client.token)}#/settings`;
    chrome.tabs.create({ url });
  });

  function renderFavList() {
    const list = $('fav-list');
    if (!list) return;
    list.replaceChildren();
    const filtered = filterFavEntries(favEntries, $('fav-filter-input')?.value || '');
    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = favEntries.length ? '没有匹配筛选条件的视频。' : '当前收藏夹暂无可导入视频。';
      list.append(empty);
      return;
    }
    filtered.forEach((entry, index) => {
      const label = document.createElement('label');
      label.className = 'collection-item';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.dataset.url = entry.url;
      check.dataset.title = entry.title;
      check.checked = index < 3;
      const span = document.createElement('span');
      const dur = entry.duration ? ` · ${formatSeconds(entry.duration)}` : '';
      const up = entry.author ? ` · ${entry.author}` : '';
      span.textContent = `${entry.title}${up}${dur}`;
      label.append(check, span);
      list.append(label);
    });
  }

  async function readBiliFavInTab(mediaId = '') {
    if (!currentTab.id || !chrome?.scripting?.executeScript) {
      throw new Error('当前标签页无法读取收藏夹。');
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: currentTab.id },
      args: [mediaId],
      func: async requestedMediaId => {
        const out = { foldersPayload: null, resourcesPayload: null, domEntries: [], error: '' };
        try {
          const urlParams = new URLSearchParams(location.search);
          const fidFromUrl = requestedMediaId || urlParams.get('fid') || '';
          const midMatch = /^\/(\d+)/.exec(location.pathname);
          let uid = midMatch ? midMatch[1] : '';
          if (!uid) {
            const navRes = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
            const navJson = await navRes.json().catch(() => null);
            if (navJson?.code === 0 && navJson?.data?.mid) uid = String(navJson.data.mid);
          }
          if (uid) {
            const fRes = await fetch(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(uid)}`, { credentials: 'include' });
            out.foldersPayload = await fRes.json().catch(() => null);
          }
          const targetFid = fidFromUrl || String(out.foldersPayload?.data?.list?.[0]?.id || '');
          if (targetFid) {
            const rRes = await fetch(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(targetFid)}&pn=1&ps=40`, { credentials: 'include' });
            out.resourcesPayload = await rRes.json().catch(() => null);
          }
        } catch (err) {
          out.error = err?.message || '读取 B 站收藏夹接口失败';
        }
        // DOM 兜底：若接口受限或未登录，直接从当前已打开的收藏夹页面提取视频卡片
        const seen = new Set();
        for (const a of document.querySelectorAll('a[href*="/video/BV"]')) {
          const m = /(BV[0-9A-Za-z]+)/.exec(a.getAttribute('href') || '');
          if (!m) continue;
          const bvid = m[1];
          const url = `https://www.bilibili.com/video/${bvid}`;
          if (seen.has(url)) continue;
          const title = (a.getAttribute('title') || a.textContent || '').trim();
          if (!title || title.length < 2) continue;
          seen.add(url);
          out.domEntries.push({ bvid, url, title, author: '', duration: 0 });
        }
        return out;
      }
    });
    return results?.[0]?.result || { foldersPayload: null, resourcesPayload: null, domEntries: [], error: '' };
  }

  async function loadBiliFavorites(mediaId = '') {
    if (!currentTab.info.isBilibili) return;
    $('fav-status').textContent = '正在读取 B 站收藏夹…';
    try {
      const raw = await readBiliFavInTab(mediaId);
      const folders = parseBiliFavFolders(raw.foldersPayload);
      if (folders.length && !mediaId) {
        favFolders = folders;
        const sel = $('fav-folder-select');
        sel.replaceChildren();
        for (const folder of folders) {
          const opt = document.createElement('option');
          opt.value = folder.id;
          opt.textContent = `${folder.title} (${folder.count})`;
          sel.append(opt);
        }
      }
      const parsed = parseBiliFavResources(raw.resourcesPayload);
      if (parsed.entries.length) {
        favEntries = parsed.entries;
        activeFavFolderTitle = parsed.title || 'B站收藏夹';
        $('fav-status').textContent = `已读取「${activeFavFolderTitle}」共 ${favEntries.length} 个视频${parsed.hasMore ? '（当前展示前 40 个）' : ''}`;
      } else if (raw.domEntries?.length) {
        favEntries = raw.domEntries;
        activeFavFolderTitle = 'B站收藏夹';
        $('fav-status').textContent = `已从当前页面提取 ${favEntries.length} 个收藏视频（接口未返回列表时自动走页面提取）`;
      } else {
        favEntries = [];
        const apiCode = raw.resourcesPayload?.code ?? raw.foldersPayload?.code;
        $('fav-status').textContent = apiCode === -101
          ? '请先在浏览器登录 B 站账号后再读取收藏夹。'
          : (raw.error || '未读取到收藏夹视频，请先打开你的 B 站收藏夹页面再点读取。');
      }
      $('fav-body').hidden = !favEntries.length && !favFolders.length;
      renderFavList();
    } catch (error) {
      $('fav-status').textContent = `读取收藏夹失败：${error.message}`;
    }
  }

  $('fav-load-btn')?.addEventListener('click', () => { void loadBiliFavorites(''); });
  $('fav-folder-select')?.addEventListener('change', () => {
    const fid = $('fav-folder-select').value;
    if (fid) void loadBiliFavorites(fid);
  });
  $('fav-filter-input')?.addEventListener('input', renderFavList);
  $('fav-all')?.addEventListener('click', () => {
    for (const box of $('fav-list').querySelectorAll('input[type="checkbox"]')) box.checked = true;
  });
  $('fav-invert')?.addEventListener('click', () => {
    for (const box of $('fav-list').querySelectorAll('input[type="checkbox"]')) box.checked = !box.checked;
  });

  function getCheckedFavItems() {
    return [...$('fav-list').querySelectorAll('input[type="checkbox"]')]
      .filter(box => box.checked && box.dataset.url)
      .map(box => ({ url: box.dataset.url, title: box.dataset.title || '' }));
  }

  async function runFavBatch({ autoSummary = false } = {}) {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy) return;
    const items = getCheckedFavItems();
    if (!items.length) { appendLog('请至少勾选 1 个收藏视频'); return; }
    if (items.length > 50) { appendLog(`单次最多处理 50 个收藏视频，当前选了 ${items.length} 个`); return; }
    batchCancelled = false;
    setBusy(true, true);
    setProgress(autoSummary ? `正在批量拉取 ${items.length} 个收藏视频字幕…` : `正在批量导入 ${items.length} 个收藏视频…`, null, true);
    try {
      const result = await client.invoke('importOnlineBatch', {
        items,
        collectionTitle: activeFavFolderTitle || 'B站收藏夹',
        subtitlesOnly: autoSummary ? true : Boolean($('subs-only')?.checked)
      });
      const created = Array.isArray(result?.created) ? result.created : [];
      const failedCount = result?.failed?.length || 0;
      appendLog(`收藏夹导入完成：成功 ${created.length} 个` + (failedCount ? `，失败 ${failedCount} 个` : ''));
      if (autoSummary && created.length) {
        const { summaries, withSubsCount, genFailed } = await summarizeCreatedProjects(created, { checkEpoch: false });
        if (summaries.length) {
          setProgress(`收藏夹批量总结完成（${summaries.length}/${withSubsCount} 个）`, 100, true);
          appendLog(`收藏夹总结完成：${summaries.length} 个` + (genFailed ? `，${genFailed} 个失败` : ''));
          showBatchResults(summaries);
        } else {
          setProgress(`收藏夹导入完成（${created.length} 个）`, 100, true);
          appendLog('已导入项目，但未提取到可用字幕');
        }
      } else {
        setProgress(`收藏夹导入完成（${created.length} 个）`, 100, true);
      }
    } catch (error) {
      setProgress('', null, false);
      appendLog(`收藏夹处理失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  }

  $('fav-import-btn')?.addEventListener('click', () => { void runFavBatch({ autoSummary: false }); });
  $('fav-summary-btn')?.addEventListener('click', () => { void runFavBatch({ autoSummary: true }); });

  $('open-web').addEventListener('click', () => {
    if (!client) return;
    const url = `${client.baseUrl}/?t=${encodeURIComponent(client.token)}`;
    chrome.tabs.create({ url });
  });

  $('tab-refresh').addEventListener('click', () => {
    void refreshActiveTab();
  });

  $('quick-summary-btn')?.addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy || !currentTab.url) return;
    const targetUrl = currentTab.url;
    const epoch = tabEpoch;
    setBusy(true, true);
    try {
      setProgress('正在极速拉取视频字幕…', null, true);
      const project = await client.invoke('importOnline', { url: targetUrl, subtitlesOnly: true });
      if (epoch !== tabEpoch) return;
      if (!project?.id) throw new Error('导入返回异常，未获取到项目 ID。');
      if (Array.isArray(project.segments) && project.segments.length === 0) {
        throw new Error(project.importWarning || '未提取到可用字幕，请尝试「导入完整视频」后语音转字幕。');
      }
      setProgress('字幕已就绪，正在生成 AI 总结…', null, true);
      appendLog(`已拉取字幕：${project.title}`);
      const updated = await client.invoke('generate', project.id, {});
      if (epoch !== tabEpoch) return;
      const markdown = updated?.notes?.text || '';
      if (!markdown) throw new Error(project.importWarning || '总结生成完成，但未返回正文内容。');
      setProgress('总结生成完成', 100, true);
      appendLog(`已完成总结：${project.title}`);
      showResult(markdown);
    } catch (error) {
      if (epoch !== tabEpoch) return;
      setProgress('', null, false);
      appendLog(`秒拉总结失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('import-media-btn').addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy || !currentTab.url) return;
    const subtitlesOnly = currentTab.info.kind === 'video' && Boolean($('subs-only').checked);
    setBusy(true, true);
    try {
      if (currentTab.info.kind === 'podcast') {
        setProgress('正在解析并导入播客音频…', null, true);
        const project = await client.invoke('importPodcast', { url: currentTab.url });
        setProgress('导入完成', 100, true);
        appendLog(`已导入播客：${project.title}${project.importWarning ? '（' + project.importWarning + '）' : ''}`);
        return;
      }
      if (currentTab.info.isBilibili) {
        setProgress('正在探测 B 站分P/合集…', null, true);
        const probe = await client.invoke('probeOnline', currentTab.url).catch(() => null);
        if (probe && Array.isArray(probe.entries) && probe.entries.length > 1) {
          renderCollectionChecklist(probe);
          appendLog(`检测到${probe.kind}，请勾选要导入的剧集`);
          setProgress('', null, false);
          return;
        }
      }
      setProgress(subtitlesOnly ? '正在极速导入字幕…' : '正在导入媒体…', null, true);
      const project = subtitlesOnly
        ? await client.invoke('importOnline', { url: currentTab.url, subtitlesOnly: true })
        : await client.invoke('importOnline', currentTab.url);
      setProgress('导入完成', 100, true);
      appendLog(`已导入：${project.title}${project.importWarning ? '（' + project.importWarning + '）' : ''}`);
    } catch (error) {
      setProgress('', null, false);
      appendLog(`导入失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('col-all').addEventListener('click', () => {
    for (const box of $('collection-list').querySelectorAll('input[type="checkbox"]')) box.checked = true;
  });

  $('col-invert').addEventListener('click', () => {
    for (const box of $('collection-list').querySelectorAll('input[type="checkbox"]')) box.checked = !box.checked;
  });

  $('col-import').addEventListener('click', async () => {
    if (!client || !probedCollection || busy) return;
    const entries = activeCollectionView?.entries || probedCollection.entries;
    const boxes = [...$('collection-list').querySelectorAll('input[type="checkbox"]')];
    const items = boxes
      .filter(box => box.checked)
      .map(box => entries[Number(box.dataset.index)])
      .filter(Boolean)
      .map(entry => ({ url: entry.url, title: entry.title }));
    if (!items.length) { appendLog('请至少选择 1 集'); return; }
    if (items.length > 50) { appendLog(`单次最多导入 50 集，当前选了 ${items.length} 集`); return; }
    const subtitlesOnly = Boolean($('subs-only').checked);
    batchCancelled = false;
    setBusy(true, true);
    try {
      const result = await client.invoke('importOnlineBatch', {
        items,
        collectionTitle: activeCollectionView?.title || probedCollection.title || '',
        ...(subtitlesOnly ? { subtitlesOnly: true } : {})
      });
      const count = result?.created?.length || 0;
      setProgress(`批量导入完成（${count} 集）`, 100, true);
      appendLog(`批量导入完成：成功 ${count} 集` + (result?.failed?.length ? `，失败 ${result.failed.length} 集` : ''));
      $('collection-box').hidden = true;
    } catch (error) {
      setProgress('', null, false);
      appendLog(`批量导入失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('col-quick-summary')?.addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (!probedCollection || busy) return;
    const entries = activeCollectionView?.entries || probedCollection.entries;
    const boxes = [...$('collection-list').querySelectorAll('input[type="checkbox"]')];
    const items = boxes
      .filter(box => box.checked)
      .map(box => entries[Number(box.dataset.index)])
      .filter(Boolean)
      .map(entry => ({ url: entry.url, title: entry.title }));
    if (!items.length) { appendLog('请至少选择 1 集'); return; }
    if (items.length > 50) { appendLog(`单次最多批量处理 50 集，当前选了 ${items.length} 集`); return; }
    const epoch = tabEpoch;
    batchCancelled = false;
    setBusy(true, true);
    setProgress(`正在批量拉取 ${items.length} 集字幕…`, null, true);
    try {
      const result = await client.invoke('importOnlineBatch', {
        items,
        collectionTitle: activeCollectionView?.title || probedCollection.title || '',
        subtitlesOnly: true
      });
      if (epoch !== tabEpoch) return;
      const created = Array.isArray(result?.created) ? result.created : [];
      const { summaries, withSubsCount, genFailed, aborted } = await summarizeCreatedProjects(created, { epoch, checkEpoch: true });
      if (aborted || epoch !== tabEpoch) return;
      if (!summaries.length) {
        setProgress('', null, false);
        appendLog(created.length ? '已导入项目，但未提取到可用字幕或生成总结失败' : '批量导入未创建项目');
        return;
      }
      const failTotal = (result?.failed?.length || 0) + genFailed;
      if (batchCancelled) {
        setProgress(`已取消（已完成 ${summaries.length}/${withSubsCount} 集）`, 100, true);
        appendLog(`已取消批量总结，保留已完成 ${summaries.length} 集`);
      } else {
        setProgress(`批量总结完成（${summaries.length}/${withSubsCount} 集）`, 100, true);
        appendLog(`批量总结完成：成功 ${summaries.length} 集` + (failTotal ? `，失败 ${failTotal} 集` : ''));
      }
      showBatchResults(summaries);
    } catch (error) {
      if (epoch !== tabEpoch) return;
      setProgress('', null, false);
      appendLog(`批量总结失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('batch-urls-input')?.addEventListener('input', () => {
    const urls = parseBatchUrls($('batch-urls-input').value);
    if ($('batch-url-count')) {
      $('batch-url-count').textContent = urls.length ? `已识别 ${urls.length} 个有效视频链接` : '';
    }
  });

  $('batch-paste-btn')?.addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy) return;
    const urls = parseBatchUrls($('batch-urls-input')?.value || '');
    if (!urls.length) {
      appendLog('未检测到有效的视频链接（支持 B站、YouTube、抖音等 HTTPS 链接）');
      return;
    }
    if (urls.length > 50) {
      appendLog(`单次最多批量导入 50 个视频，当前识别到 ${urls.length} 个`);
      return;
    }
    const subtitlesOnly = Boolean($('batch-subs-only')?.checked);
    const autoSummary = Boolean($('batch-auto-summary')?.checked);
    const items = urls.map(url => ({ url, title: '' }));
    batchCancelled = false;
    setBusy(true, true);
    setProgress(`正在批量导入 ${items.length} 个视频…`, null, true);
    try {
      const result = await client.invoke('importOnlineBatch', {
        items,
        collectionTitle: items.length >= 2 ? '批量导入' : '',
        ...(subtitlesOnly ? { subtitlesOnly: true } : {})
      });
      const created = Array.isArray(result?.created) ? result.created : [];
      const failedCount = result?.failed?.length || 0;
      appendLog(`批量导入完成：成功 ${created.length} 个` + (failedCount ? `，失败 ${failedCount} 个` : ''));
      if (autoSummary && created.length) {
        const { summaries, withSubsCount, genFailed } = await summarizeCreatedProjects(created, { checkEpoch: false });
        if (summaries.length) {
          if (batchCancelled) {
            setProgress(`已取消（已完成 ${summaries.length}/${withSubsCount} 个）`, 100, true);
            appendLog(`已取消自动总结，保留已完成 ${summaries.length} 个`);
          } else {
            setProgress(`批量总结完成（${summaries.length}/${withSubsCount} 个）`, 100, true);
            appendLog(`自动总结完成：${summaries.length} 个` + (genFailed ? `，${genFailed} 个失败` : ''));
          }
          showBatchResults(summaries);
        } else {
          setProgress(`批量导入完成（${created.length} 个）`, 100, true);
          appendLog('已导入项目，但未提取到可用字幕，无法自动生成总结');
        }
      } else {
        setProgress(`批量导入完成（${created.length} 个）`, 100, true);
      }
    } catch (error) {
      setProgress('', null, false);
      appendLog(`批量导入失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('cancel-import-btn').addEventListener('click', async () => {
    if (!client) return;
    batchCancelled = true;
    try {
      await client.invoke('cancelOnline');
      appendLog('已请求取消当前导入');
    } catch (error) {
      appendLog(`取消失败：${error.message}`);
    }
  });

  $('web-url-summarize').addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy || !currentTab.url) return;
    setBusy(true, false);
    setProgress('正在抓取网页并总结…', null, true);
    try {
      const res = await client.invoke('summarizeWeb', { url: currentTab.url });
      setProgress('网页总结完成', 100, true);
      appendLog(`已总结网页：${res.title}`);
      showResult(res.markdown);
    } catch (error) {
      setProgress('', null, false);
      appendLog(`网页总结失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('push-dom-project').addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy) return;
    setBusy(true, false);
    setProgress('正在提取页面正文并创建项目…', null, true);
    try {
      const extracted = await extractTabDomText();
      const project = await client.invoke('importTextProject', {
        title: extracted.title,
        url: extracted.url,
        text: extracted.text,
        sourceType: 'webpage'
      });
      setProgress('已导入片刻项目', 100, true);
      appendLog(`已导入项目「${project.title}」（${project.segments?.length || 0} 段）`);
    } catch (error) {
      setProgress('', null, false);
      appendLog(`推送正文失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('push-dom-summarize').addEventListener('click', async () => {
    if (!client) { appendLog('请先连接片刻桌面端'); $('conn-card').open = true; return; }
    if (busy) return;
    setBusy(true, false);
    setProgress('正在推送正文并生成总结…', null, true);
    try {
      const extracted = await extractTabDomText();
      const res = await client.invoke('summarizeWeb', {
        url: extracted.url,
        title: extracted.title,
        text: extracted.text
      });
      setProgress('网页总结完成', 100, true);
      appendLog(`已总结已登录页面：${res.title}`);
      showResult(res.markdown);
    } catch (error) {
      setProgress('', null, false);
      appendLog(`总结失败：${error.message}`);
    } finally {
      setBusy(false, false);
    }
  });

  $('copy-result').addEventListener('click', async () => {
    const text = lastResultMarkdown || $('result-output').textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      appendLog('已复制总结内容');
    } catch {
      appendLog('复制失败，请手动选中复制');
    }
  });

  window.addEventListener('unload', stopSse);

  chrome.tabs.onActivated?.addListener(() => { void refreshActiveTab(); });
  chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
    if (tabId === currentTab.id && (changeInfo.url || changeInfo.title || changeInfo.status === 'complete')) {
      void refreshActiveTab();
    }
  });

  chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== 'local' || !changes?.[STORAGE_KEY]) return;
    const next = changes[STORAGE_KEY].newValue;
    if (next?.rawInput) {
      const nextPort = next.port || 7621;
      if (lastSavedConn && lastSavedConn.rawInput === next.rawInput && lastSavedConn.port === nextPort) return;
      $('conn-input').value = next.rawInput;
      if (next.port) $('conn-port').value = String(next.port);
      void connectWith(next.rawInput, nextPort, false);
    }
  });

  (async function init() {
    await refreshActiveTab();
    try {
      const saved = await chrome.storage.local.get(STORAGE_KEY);
      const record = saved?.[STORAGE_KEY];
      if (record?.rawInput) {
        $('conn-input').value = record.rawInput;
        if (record.port) $('conn-port').value = String(record.port);
        await connectWith(record.rawInput, record.port || 7621);
      }
    } catch { /* ignore storage errors */ }
  })();
})();
