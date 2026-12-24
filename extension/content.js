(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./client.js'));
  } else {
    const api = factory(root.PiankeExtClient);
    root.PiankeExtContent = api;
    if (typeof document !== 'undefined') {
      api.mountFloatingWidget();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (extClient) {
  'use strict';

  const STORAGE_KEY = 'pianke_ext_connection';
  const HOST_ID = 'pianke-floating-root';

  const SHADOW_CSS = `
    :host {
      all: initial;
      font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #09090b;
      font-size: 13px;
      line-height: 1.5;
    }
    * { box-sizing: border-box; }
    .pk-trigger {
      position: fixed;
      right: 20px;
      bottom: 84px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 40px;
      padding: 0 14px;
      border: 1px solid rgba(251, 100, 182, 0.35);
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.96);
      color: #09090b;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(8px);
      transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
    }
    .pk-trigger:hover {
      transform: translateY(-1px);
      border-color: #f6339a;
      box-shadow: 0 10px 28px rgba(246, 51, 154, 0.22);
    }
    .pk-dot {
      width: 9px;
      height: 9px;
      border-radius: 3px;
      background: linear-gradient(135deg, #fb64b6, #f6339a);
      flex-shrink: 0;
    }
    .pk-panel {
      position: fixed;
      top: 20px;
      right: 20px;
      width: 390px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 40px);
      z-index: 2147483647;
      display: flex;
      flex-direction: column;
      background: #fafafa;
      border: 1px solid #e4e4e7;
      border-radius: 12px;
      box-shadow: 0 18px 48px rgba(15, 23, 42, 0.18);
      overflow: hidden;
    }
    .pk-panel.pk-focus {
      top: 0;
      right: 0;
      bottom: 0;
      width: 420px;
      max-height: 100vh;
      border-radius: 0;
      border-top: none;
      border-right: none;
      border-bottom: none;
      box-shadow: -8px 0 32px rgba(15, 23, 42, 0.16);
    }
    .pk-panel.pk-focus .pk-body {
      flex: 1;
      display: flex;
      flex-direction: column;
    }
    .pk-panel.pk-focus .pk-summary-output,
    .pk-panel.pk-focus .pk-sub-list {
      max-height: calc(100vh - 290px);
    }
    .pk-icon-btn.active {
      background: #fce7f3;
      border-color: #f6339a;
      color: #be185d;
      font-weight: 600;
    }
    .pk-view-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .pk-sub-list {
      max-height: 340px;
      overflow-y: auto;
      display: grid;
      gap: 4px;
      background: #fafafa;
      border: 1px solid #e4e4e7;
      border-radius: 6px;
      padding: 6px;
    }
    .pk-sub-row {
      display: grid;
      grid-template-columns: 52px minmax(0, 1fr);
      gap: 6px;
      align-items: start;
      padding: 5px 6px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: #ffffff;
      color: #18181b;
      font-size: 12px;
      text-align: left;
      cursor: pointer;
    }
    .pk-sub-row:hover {
      border-color: #f9a8d4;
      background: #fff1f7;
    }
    .pk-sub-row.active {
      border-color: #f6339a;
      background: #fce7f3;
      color: #831843;
      font-weight: 600;
    }
    .pk-sub-time {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: #be185d;
      font-variant-numeric: tabular-nums;
    }
    .pk-panel[hidden], .pk-trigger[hidden], [hidden] {
      display: none !important;
    }
    .pk-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: #ffffff;
      border-bottom: 1px solid #e4e4e7;
    }
    .pk-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 13.5px;
    }
    .pk-header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .pk-badge {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      background: #f4f4f5;
      color: #6c6c76;
    }
    .pk-badge.ok { background: #dcfce7; color: #166534; }
    .pk-badge.err { background: #fee2e2; color: #991b1b; }
    .pk-icon-btn {
      height: 26px;
      padding: 0 8px;
      border: 1px solid #e4e4e7;
      border-radius: 6px;
      background: #ffffff;
      color: #52525b;
      font-size: 12px;
      cursor: pointer;
    }
    .pk-icon-btn:hover {
      background: #fce7f3;
      border-color: #fb9fd0;
      color: #f6339a;
    }
    .pk-body {
      padding: 10px 12px;
      overflow-y: auto;
      display: grid;
      gap: 10px;
    }
    .pk-card {
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 8px;
      padding: 10px;
      display: grid;
      gap: 8px;
    }
    .pk-video-title {
      margin: 0;
      font-size: 12.5px;
      font-weight: 600;
      color: #09090b;
      word-break: break-word;
    }
    .pk-hint {
      margin: 0;
      font-size: 11.5px;
      color: #6c6c76;
      word-break: break-word;
    }
    .pk-field {
      display: grid;
      gap: 4px;
      font-size: 11.5px;
      color: #52525b;
    }
    .pk-field input {
      width: 100%;
      padding: 6px 8px;
      border: 1px solid #e4e4e7;
      border-radius: 6px;
      font-size: 12px;
      color: #09090b;
      background: #ffffff;
    }
    .pk-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .pk-btn {
      min-height: 32px;
      padding: 0 12px;
      border-radius: 6px;
      border: 1px solid #e4e4e7;
      background: #ffffff;
      color: #09090b;
      font-size: 12.5px;
      cursor: pointer;
    }
    .pk-btn.small {
      min-height: 26px;
      padding: 0 9px;
      font-size: 11.5px;
    }
    .pk-btn.primary {
      background: linear-gradient(135deg, #fb64b6, #f6339a);
      border-color: transparent;
      color: #ffffff;
      font-weight: 600;
      flex: 1;
    }
    .pk-btn.primary:hover {
      filter: brightness(0.96);
    }
    .pk-btn.secondary:hover {
      border-color: #fb9fd0;
      background: #fce7f3;
      color: #f6339a;
    }
    .pk-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .pk-progress-wrap {
      display: grid;
      gap: 4px;
    }
    .pk-progress-bar {
      height: 6px;
      background: #f4f4f5;
      border-radius: 999px;
      overflow: hidden;
    }
    .pk-progress-fill {
      height: 100%;
      width: 0%;
      background: #fb64b6;
      transition: width 0.2s ease;
    }
    .pk-progress-text {
      margin: 0;
      font-size: 11.5px;
      color: #f6339a;
    }
    .pk-summary-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .pk-summary-title {
      font-size: 12.5px;
      font-weight: 600;
    }
    .pk-summary-output {
      max-height: 340px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12.5px;
      line-height: 1.6;
      background: #fafafa;
      border: 1px solid #e4e4e7;
      border-radius: 6px;
      padding: 8px 10px;
      color: #18181b;
    }
    .pk-ts-chip {
      display: inline-flex;
      align-items: center;
      padding: 0 5px;
      margin: 0 2px;
      border: 1px solid #f9a8d4;
      border-radius: 4px;
      background: #fce7f3;
      color: #be185d;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.45;
      cursor: pointer;
      vertical-align: baseline;
    }
    .pk-ts-chip:hover {
      background: #fb64b6;
      border-color: #f6339a;
      color: #ffffff;
    }
    .pk-collection-box {
      display: grid;
      gap: 6px;
      padding-top: 8px;
      border-top: 1px solid #e4e4e7;
    }
    .pk-collection-list {
      max-height: 150px;
      overflow-y: auto;
      display: grid;
      gap: 4px;
    }
    .pk-collection-item {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      cursor: pointer;
      color: #18181b;
    }
    .pk-ep-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      max-height: 76px;
      overflow-y: auto;
    }
    .pk-ep-tab {
      padding: 2px 8px;
      border: 1px solid #e4e4e7;
      border-radius: 999px;
      background: #ffffff;
      color: #52525b;
      font-size: 11.5px;
      cursor: pointer;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .pk-ep-tab.active {
      background: #fce7f3;
      border-color: #f6339a;
      color: #be185d;
      font-weight: 600;
    }
  `;

  function renderSummaryNodes(container, markdown, onTimestampClick, doc = globalThis.document) {
    container.replaceChildren();
    const tokens = extClient.splitTextWithTimestamps(markdown);
    for (const tok of tokens) {
      if (tok.type === 'timestamp') {
        const chip = doc.createElement('button');
        chip.type = 'button';
        chip.className = 'pk-ts-chip';
        chip.dataset.seconds = String(tok.seconds);
        chip.textContent = tok.label;
        chip.title = `跳转到 ${tok.label}`;
        chip.addEventListener('click', () => onTimestampClick?.(tok.seconds));
        container.append(chip);
      } else {
        container.append(doc.createTextNode(tok.text));
      }
    }
  }

  function createRuntimeBridge(chromeApi = globalThis.chrome) {
    function sendMessage(payload) {
      return new Promise((resolve, reject) => {
        if (!chromeApi?.runtime?.sendMessage) {
          reject(new Error('扩展后台通道不可用。'));
          return;
        }
        chromeApi.runtime.sendMessage(payload, response => {
          const err = chromeApi.runtime?.lastError;
          if (err) {
            reject(new Error(err.message || '扩展通信失败。'));
            return;
          }
          resolve(response);
        });
      });
    }

    return {
      async ping(baseUrl) {
        const res = await sendMessage({ type: 'pianke:ping', baseUrl });
        if (!res?.ok) throw new Error(res?.error || '无法连接片刻本机服务。');
        return res.data;
      },
      async invoke(baseUrl, token, channel, ...args) {
        const res = await sendMessage({ type: 'pianke:invoke', baseUrl, token, channel, args });
        if (!res?.ok) throw new Error(res?.error || '请求片刻服务失败。');
        return res.value;
      },
      async openTab(url) {
        return sendMessage({ type: 'pianke:open-tab', url });
      },
      connectSse({ baseUrl, token, onOpen, onEvent, onError }) {
        if (!chromeApi?.runtime?.connect) return () => {};
        const port = chromeApi.runtime.connect({ name: 'pianke-sse' });
        let closed = false;
        port.onMessage?.addListener?.(msg => {
          if (closed || !msg) return;
          if (msg.type === 'open') onOpen?.();
          else if (msg.type === 'event') onEvent?.({ event: msg.event, data: msg.data });
          else if (msg.type === 'error') onError?.(new Error(msg.error || 'SSE 连接断开'));
        });
        port.onDisconnect?.addListener?.(() => {
          closed = true;
        });
        port.postMessage({ type: 'start', baseUrl, token });
        return () => {
          if (closed) return;
          closed = true;
          try { port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
          try { port.disconnect(); } catch { /* ignore */ }
        };
      }
    };
  }

  function mountFloatingWidget({ doc = globalThis.document, win = globalThis.window, chromeApi = globalThis.chrome } = {}) {
    if (!doc) return null;
    const existing = doc.getElementById(HOST_ID);
    if (existing) return existing;

    const host = doc.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });

    const style = doc.createElement('style');
    style.textContent = SHADOW_CSS;

    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.id = 'pk-trigger';
    trigger.className = 'pk-trigger';
    trigger.innerHTML = '<span class="pk-dot" aria-hidden="true"></span><span>片刻总结</span>';

    const panel = doc.createElement('section');
    panel.id = 'pk-panel';
    panel.className = 'pk-panel';
    panel.hidden = true;
    panel.innerHTML = `
      <header class="pk-header">
        <div class="pk-brand">
          <span class="pk-dot" aria-hidden="true"></span>
          <span>片刻视频助手</span>
        </div>
        <div class="pk-header-actions">
          <span id="pk-conn-badge" class="pk-badge">未连接</span>
          <button id="pk-focus-btn" class="pk-icon-btn" type="button" title="专注模式：左侧视频 + 右侧字幕/总结跟随">专注</button>
          <button id="pk-toggle-conn" class="pk-icon-btn" type="button">设置</button>
          <button id="pk-close" class="pk-icon-btn" type="button" title="收起">收起</button>
        </div>
      </header>
      <div class="pk-body">
        <div id="pk-conn-card" class="pk-card" hidden>
          <label class="pk-field">
            <span>片刻连接地址或令牌（设置 → 复制扩展/本机地址）</span>
            <input id="pk-conn-input" type="text" placeholder="http://127.0.0.1:7621/?t=…" autocomplete="off">
          </label>
          <div class="pk-row">
            <label class="pk-field" style="width: 84px;">
              <span>端口</span>
              <input id="pk-conn-port" type="number" min="1" max="65535" value="7621">
            </label>
            <button id="pk-conn-save" class="pk-btn primary" type="button">连接并保存</button>
            <button id="pk-conn-test" class="pk-btn secondary small" type="button">测试连接</button>
          </div>
          <p id="pk-conn-hint" class="pk-hint">连接后可直接在视频页一键拉取字幕并总结。</p>
        </div>

        <div class="pk-card">
          <p id="pk-video-title" class="pk-video-title"></p>
          <p id="pk-status-hint" class="pk-hint">点击下方按钮，自动拉取字幕并生成带时间戳的总结。</p>
          <div class="pk-row">
            <button id="pk-quick-btn" class="pk-btn primary" type="button">⚡ 秒拉字幕并总结</button>
            <button id="pk-cancel-btn" class="pk-btn secondary small" type="button" hidden>取消</button>
          </div>
          <div class="pk-row">
            <button id="pk-import-full-btn" class="pk-btn secondary small" type="button">导入完整视频</button>
            <button id="pk-probe-btn" class="pk-btn secondary small" type="button" hidden>📚 选集批量</button>
            <button id="pk-open-desktop-btn" class="pk-btn secondary small" type="button" hidden>打开片刻桌面端</button>
          </div>
          <div id="pk-collection-box" class="pk-collection-box" hidden>
            <div id="pk-collection-views" class="pk-ep-tabs" hidden></div>
            <p id="pk-collection-meta" class="pk-hint"></p>
            <div class="pk-row">
              <button id="pk-col-all" class="pk-btn secondary small" type="button">全选</button>
              <button id="pk-col-invert" class="pk-btn secondary small" type="button">反选</button>
            </div>
            <div id="pk-collection-list" class="pk-collection-list"></div>
            <div class="pk-row">
              <button id="pk-col-quick-btn" class="pk-btn primary small" type="button">⚡ 批量秒拉字幕并总结</button>
              <button id="pk-col-full-btn" class="pk-btn secondary small" type="button">批量导入完整视频</button>
            </div>
          </div>
          <div id="pk-progress-wrap" class="pk-progress-wrap" hidden>
            <div class="pk-progress-bar"><div id="pk-progress-fill" class="pk-progress-fill"></div></div>
            <p id="pk-progress-text" class="pk-progress-text"></p>
          </div>
        </div>

        <div id="pk-summary-card" class="pk-card" hidden>
          <div class="pk-summary-head">
            <div class="pk-view-tabs">
              <button id="pk-tab-summary" class="pk-ep-tab active" type="button">AI 总结</button>
              <button id="pk-tab-subs" class="pk-ep-tab" type="button">跟随字幕</button>
              <label class="pk-collection-item" style="font-size: 11px;">
                <input id="pk-follow-sub" type="checkbox" checked>
                <span>跟随播放</span>
              </label>
            </div>
            <button id="pk-copy-btn" class="pk-btn secondary small" type="button">复制</button>
          </div>
          <div id="pk-summary-tabs" class="pk-ep-tabs" hidden></div>
          <div id="pk-summary-output" class="pk-summary-output"></div>
          <div id="pk-sub-list" class="pk-sub-list" hidden></div>
        </div>
      </div>
    `;

    shadow.append(style, trigger, panel);
    (doc.body || doc.documentElement).append(host);

    const $ = id => shadow.getElementById(id);
    const bridge = createRuntimeBridge(chromeApi);

    let connection = null; // { baseUrl, port, token, rawInput }
    let busy = false;
    let stopSse = null;
    let lastMarkdown = '';
    let activeUrl = win?.location?.href || '';
    let navEpoch = 0;
    let probedCollection = null;
    let collectionViews = [];
    let activeCollectionView = null;
    let batchSummaries = [];
    let batchCancelled = false;
    let focusMode = false;
    let prevDocMarginRight = '';
    let activeSegments = [];
    let activeSubIndex = -1;
    let activeStudyTab = 'summary';
    let trackedVideo = null;

    function setFocusMode(enabled) {
      focusMode = Boolean(enabled);
      panel.classList.toggle('pk-focus', focusMode);
      $('pk-focus-btn')?.classList.toggle('active', focusMode);
      const docEl = doc.documentElement;
      if (docEl && docEl.style) {
        if (focusMode) {
          prevDocMarginRight = docEl.style.marginRight || '';
          docEl.style.marginRight = '420px';
        } else {
          docEl.style.marginRight = prevDocMarginRight;
        }
      }
    }

    function setStudyTab(tab) {
      activeStudyTab = tab === 'subs' ? 'subs' : 'summary';
      $('pk-tab-summary')?.classList.toggle('active', activeStudyTab === 'summary');
      $('pk-tab-subs')?.classList.toggle('active', activeStudyTab === 'subs');
      $('pk-summary-output').hidden = activeStudyTab !== 'summary';
      $('pk-sub-list').hidden = activeStudyTab !== 'subs';
    }

    function onVideoTimeUpdate() {
      if (!activeSegments.length || !trackedVideo) return;
      const idx = extClient.findActiveSegmentIndex(activeSegments, trackedVideo.currentTime);
      if (idx === activeSubIndex) return;
      activeSubIndex = idx;
      const rows = $('pk-sub-list').querySelectorAll('.pk-sub-row');
      rows.forEach((row, i) => {
        const isNow = i === idx;
        row.classList.toggle('active', isNow);
        if (isNow && $('pk-follow-sub')?.checked && activeStudyTab === 'subs' && typeof row.scrollIntoView === 'function') {
          try { row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* ignore in jsdom */ }
        }
      });
    }

    function detachVideoTracker() {
      if (trackedVideo) {
        try { trackedVideo.removeEventListener('timeupdate', onVideoTimeUpdate); } catch { /* ignore */ }
        trackedVideo = null;
      }
    }

    function attachVideoTracker() {
      detachVideoTracker();
      if (!doc || typeof doc.querySelectorAll !== 'function') return;
      const videos = [...doc.querySelectorAll('video')];
      const target = videos.find(v => (v.readyState > 0 || v.videoWidth > 0) && !v.ended) || videos[0];
      if (!target) return;
      trackedVideo = target;
      trackedVideo.addEventListener('timeupdate', onVideoTimeUpdate);
      onVideoTimeUpdate();
    }

    function renderSubtitleRows(segments) {
      activeSegments = Array.isArray(segments) ? segments : [];
      activeSubIndex = -1;
      const list = $('pk-sub-list');
      list.replaceChildren();
      if (!activeSegments.length) {
        const empty = doc.createElement('p');
        empty.className = 'pk-hint';
        empty.textContent = '拉取字幕后，这里会显示可跟随播放并点击跳转的逐句字幕。';
        list.append(empty);
        detachVideoTracker();
        return;
      }
      activeSegments.forEach((seg, index) => {
        const row = doc.createElement('button');
        row.type = 'button';
        row.className = 'pk-sub-row';
        row.dataset.index = String(index);
        row.dataset.start = String(seg.start || 0);
        const timeEl = doc.createElement('span');
        timeEl.className = 'pk-sub-time';
        timeEl.textContent = extClient.formatSeconds(seg.start);
        const textEl = doc.createElement('span');
        textEl.textContent = String(seg.text || '').trim();
        row.append(timeEl, textEl);
        row.addEventListener('click', () => {
          const ok = extClient.seekVideoElement(Number(seg.start) || 0, doc);
          if (!ok) $('pk-status-hint').textContent = '未找到页面播放器，无法跳转时间点。';
        });
        list.append(row);
      });
      attachVideoTracker();
    }

    function refreshPageMeta() {
      const nextUrl = win?.location?.href || '';
      if (nextUrl && nextUrl !== activeUrl) {
        activeUrl = nextUrl;
        navEpoch += 1;
        batchCancelled = true;
        probedCollection = null;
        collectionViews = [];
        activeCollectionView = null;
        batchSummaries = [];
        $('pk-collection-box').hidden = true;
        $('pk-collection-views').hidden = true;
        $('pk-collection-views').replaceChildren();
        $('pk-collection-list').replaceChildren();
        $('pk-summary-tabs').hidden = true;
        $('pk-summary-tabs').replaceChildren();
        lastMarkdown = '';
        $('pk-summary-card').hidden = true;
        $('pk-summary-output').replaceChildren();
        renderSubtitleRows([]);
        setStudyTab('summary');
        setProgress('', null, false);
        $('pk-status-hint').textContent = '已切换到新视频，点击下方按钮一键总结。';
      }
      const info = extClient.classifyPageUrl(activeUrl);
      $('pk-probe-btn').hidden = !info.isBilibili;
      $('pk-video-title').textContent = (doc.title || activeUrl || '当前视频').replace(/\s*[-_]\s*(YouTube|哔哩哔哩.*)?$/i, '').trim() || '当前视频';
    }

    function setProgress(text, percent = null, active = true) {
      const wrap = $('pk-progress-wrap');
      if (!active && !text) {
        wrap.hidden = true;
        return;
      }
      wrap.hidden = false;
      $('pk-progress-text').textContent = text || '';
      const fill = $('pk-progress-fill');
      if (Number.isFinite(percent)) {
        fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      } else if (active) {
        fill.style.width = '38%';
      }
    }

    function setBusy(nextBusy, cancellable = false) {
      busy = nextBusy;
      $('pk-quick-btn').disabled = nextBusy;
      $('pk-import-full-btn').disabled = nextBusy;
      $('pk-probe-btn').disabled = nextBusy;
      $('pk-col-all').disabled = nextBusy;
      $('pk-col-invert').disabled = nextBusy;
      for (const btn of $('pk-collection-views').querySelectorAll('button')) btn.disabled = nextBusy;
      $('pk-col-quick-btn').disabled = nextBusy;
      $('pk-col-full-btn').disabled = nextBusy;
      $('pk-cancel-btn').hidden = !cancellable;
    }

    function stopSseStream() {
      if (stopSse) {
        stopSse();
        stopSse = null;
      }
    }

    function startSseStream() {
      stopSseStream();
      if (!connection?.baseUrl || !connection?.token) return;
      stopSse = bridge.connectSse({
        baseUrl: connection.baseUrl,
        token: connection.token,
        onEvent: ({ event, data }) => {
          const formatted = extClient.formatSseEvent(event, data);
          if (event === 'online' || event === 'generate' || event === 'transcribe') {
            setProgress(formatted.text, formatted.percent, formatted.active);
          }
        },
        onError: () => { /* keep silent until next action */ }
      });
    }

    async function connectWith(rawInput, port, persist = true) {
      const badge = $('pk-conn-badge');
      const hint = $('pk-conn-hint');
      try {
        const parsed = extClient.parseConnectionInput(rawInput, port);
        if (!parsed.token) {
          throw new Error('请填写包含令牌（?t=…）的完整地址或直接粘贴令牌。');
        }
        await bridge.ping(parsed.baseUrl);
        await bridge.invoke(parsed.baseUrl, parsed.token, 'lanStatus');
        connection = { ...parsed, rawInput };
        $('pk-conn-port').value = String(parsed.port);
        badge.textContent = '已连接';
        badge.className = 'pk-badge ok';
        hint.textContent = `已连接片刻本机服务（端口 ${parsed.port}）`;
        $('pk-conn-card').hidden = true;
        $('pk-open-desktop-btn').hidden = false;
        if (persist && chromeApi?.storage?.local?.set) {
          await chromeApi.storage.local.set({ [STORAGE_KEY]: { rawInput, port: parsed.port } });
        }
        return true;
      } catch (err) {
        connection = null;
        stopSseStream();
        badge.textContent = '未连接';
        badge.className = 'pk-badge err';
        hint.textContent = err?.message || '无法连接片刻，请确认片刻桌面端正在运行。';
        $('pk-open-desktop-btn').hidden = true;
        return false;
      }
    }

    function showSummary(markdown) {
      if (!markdown) return;
      lastMarkdown = markdown;
      renderSummaryNodes(
        $('pk-summary-output'),
        markdown,
        seconds => {
          const ok = extClient.seekVideoElement(seconds, doc);
          if (!ok) {
            $('pk-status-hint').textContent = '未找到页面播放器，无法跳转时间点。';
          }
        },
        doc
      );
      $('pk-summary-card').hidden = false;
    }

    function showBatchSummaries(items) {
      batchSummaries = Array.isArray(items) ? items : [];
      const tabsEl = $('pk-summary-tabs');
      tabsEl.replaceChildren();
      if (!batchSummaries.length) {
        tabsEl.hidden = true;
        return;
      }
      if (batchSummaries.length > 1) {
        batchSummaries.forEach((item, index) => {
          const tab = doc.createElement('button');
          tab.type = 'button';
          tab.className = 'pk-ep-tab' + (index === 0 ? ' active' : '');
          tab.dataset.index = String(index);
          tab.textContent = item.title || `第 ${index + 1} 集`;
          tab.title = item.title || `第 ${index + 1} 集`;
          tab.addEventListener('click', () => {
            for (const btn of tabsEl.querySelectorAll('.pk-ep-tab')) {
              btn.classList.toggle('active', btn === tab);
            }
            showSummary(item.markdown);
          });
          tabsEl.append(tab);
        });
        tabsEl.hidden = false;
      } else {
        tabsEl.hidden = true;
      }
      showSummary(batchSummaries[0].markdown);
    }

    function renderCollectionView(view) {
      if (!view) return;
      activeCollectionView = view;
      const viewsEl = $('pk-collection-views');
      for (const btn of viewsEl.querySelectorAll('.pk-ep-tab')) {
        btn.classList.toggle('active', btn.dataset.viewKey === view.key);
      }
      const list = $('pk-collection-list');
      list.replaceChildren();
      const over50 = view.entries.length > 50 ? ' · 一次最多勾选 50 集，多于 50 集可分批勾选' : '';
      $('pk-collection-meta').textContent = `${view.kind || '合集'}：${view.title || '选集'}（共 ${view.entries.length} 集）${over50}`;
      const currentIdx = Number.isInteger(view.current) && view.current >= 0 && view.current < view.entries.length
        ? view.current
        : 0;
      view.entries.forEach((entry, index) => {
        const label = doc.createElement('label');
        label.className = 'pk-collection-item';
        const check = doc.createElement('input');
        check.type = 'checkbox';
        check.checked = index === currentIdx;
        check.dataset.index = String(index);
        const span = doc.createElement('span');
        span.textContent = entry.title || entry.url;
        label.append(check, span);
        list.append(label);
      });
    }

    function renderCollectionChecklist(probe) {
      probedCollection = probe;
      collectionViews = extClient.buildCollectionViews(probe);
      const viewsEl = $('pk-collection-views');
      viewsEl.replaceChildren();
      if (collectionViews.length > 1) {
        collectionViews.forEach((view, idx) => {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = idx === 0 ? 'pk-ep-tab active' : 'pk-ep-tab';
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
      $('pk-collection-box').hidden = false;
    }

    function getCheckedCollectionItems() {
      const entries = activeCollectionView?.entries || probedCollection?.entries;
      if (!entries?.length) return [];
      const boxes = [...$('pk-collection-list').querySelectorAll('input[type="checkbox"]')];
      return boxes
        .filter(box => box.checked)
        .map(box => entries[Number(box.dataset.index)])
        .filter(Boolean)
        .map(entry => ({ url: entry.url, title: entry.title || '' }));
    }

    trigger.addEventListener('click', () => {
      refreshPageMeta();
      trigger.hidden = true;
      panel.hidden = false;
      if (!connection) $('pk-conn-card').hidden = false;
    });

    $('pk-close').addEventListener('click', () => {
      if (focusMode) setFocusMode(false);
      panel.hidden = true;
      trigger.hidden = false;
    });

    $('pk-focus-btn')?.addEventListener('click', () => {
      setFocusMode(!focusMode);
    });

    $('pk-tab-summary')?.addEventListener('click', () => setStudyTab('summary'));
    $('pk-tab-subs')?.addEventListener('click', () => setStudyTab('subs'));

    $('pk-toggle-conn').addEventListener('click', () => {
      $('pk-conn-card').hidden = !$('pk-conn-card').hidden;
    });

    $('pk-conn-save').addEventListener('click', () => {
      void connectWith($('pk-conn-input').value, $('pk-conn-port').value, true);
    });

    $('pk-conn-test')?.addEventListener('click', async () => {
      const hint = $('pk-conn-hint');
      hint.textContent = '正在测试桌面端连接与模型状态…';
      try {
        const parsed = extClient.parseConnectionInput($('pk-conn-input').value, $('pk-conn-port').value);
        if (!parsed.token) throw new Error('请先粘贴包含令牌的地址。');
        const started = Date.now();
        await bridge.ping(parsed.baseUrl);
        await bridge.invoke(parsed.baseUrl, parsed.token, 'lanStatus');
        const ms = await bridge.invoke(parsed.baseUrl, parsed.token, 'modelStatus').catch(() => null);
        const latency = Math.max(1, Date.now() - started);
        const modelDesc = ms?.configured
          ? ` · 桌面模型就绪（${ms.provider} / ${ms.model || '默认'}）`
          : ' · 桌面端尚未配置 AI 模型密钥';
        hint.textContent = `✓ 连接正常（端口 ${parsed.port}，${latency} ms）${modelDesc}`;
      } catch (err) {
        hint.textContent = `✗ 测试失败：${err?.message || '无法连接片刻桌面端。'}`;
      }
    });

    $('pk-open-desktop-btn').addEventListener('click', () => {
      if (!connection) return;
      const url = `${connection.baseUrl}/?t=${encodeURIComponent(connection.token)}`;
      void bridge.openTab(url);
    });

    $('pk-quick-btn').addEventListener('click', async () => {
      if (!connection) {
        $('pk-conn-card').hidden = false;
        $('pk-status-hint').textContent = '请先粘贴片刻连接地址或令牌并保存。';
        return;
      }
      if (busy) return;
      refreshPageMeta();
      const targetUrl = activeUrl || win?.location?.href || '';
      if (!targetUrl) return;
      const epoch = navEpoch;

      setBusy(true, true);
      startSseStream();
      setProgress('正在极速拉取视频字幕…', null, true);
      $('pk-status-hint').textContent = '正在从片刻桌面端拉取字幕…';
      try {
        const project = await bridge.invoke(connection.baseUrl, connection.token, 'importOnline', {
          url: targetUrl,
          subtitlesOnly: true
        });
        if (epoch !== navEpoch) return;
        if (!project?.id) throw new Error('导入返回异常，未获取到项目 ID。');
        if (Array.isArray(project.segments) && project.segments.length === 0) {
          throw new Error(project.importWarning || '未提取到可用字幕，可尝试「导入完整视频」后在桌面端语音转字幕。');
        }
        renderSubtitleRows(project.segments || []);
        setProgress('字幕已就绪，正在生成 AI 总结…', null, true);
        $('pk-status-hint').textContent = `已导入「${project.title || '视频'}」，正在生成总结…`;
        const updated = await bridge.invoke(connection.baseUrl, connection.token, 'generate', project.id, {});
        if (epoch !== navEpoch) return;
        const markdown = updated?.notes?.text || '';
        if (!markdown) {
          throw new Error(project.importWarning || '总结生成完成，但未返回正文内容。');
        }
        setProgress('总结生成完成', 100, true);
        $('pk-status-hint').textContent = '总结已就绪，点击任意时间戳即可跳转播放。';
        showBatchSummaries([{ id: project.id, title: project.title || '当前视频', markdown }]);
      } catch (err) {
        if (epoch !== navEpoch) return;
        setProgress('', null, false);
        $('pk-status-hint').textContent = `处理失败：${err?.message || '未知错误'}`;
      } finally {
        stopSseStream();
        setBusy(false, false);
      }
    });

    $('pk-import-full-btn').addEventListener('click', async () => {
      if (!connection) {
        $('pk-conn-card').hidden = false;
        $('pk-status-hint').textContent = '请先连接片刻桌面端。';
        return;
      }
      if (busy) return;
      refreshPageMeta();
      const targetUrl = activeUrl || win?.location?.href || '';
      if (!targetUrl) return;
      const epoch = navEpoch;

      setBusy(true, true);
      startSseStream();
      setProgress('正在导入完整视频到片刻…', null, true);
      try {
        const project = await bridge.invoke(connection.baseUrl, connection.token, 'importOnline', {
          url: targetUrl,
          subtitlesOnly: false
        });
        if (epoch !== navEpoch) return;
        setProgress('完整视频导入完成', 100, true);
        $('pk-status-hint').textContent = `已导入完整视频：${project?.title || ''}`;
      } catch (err) {
        if (epoch !== navEpoch) return;
        setProgress('', null, false);
        $('pk-status-hint').textContent = `导入失败：${err?.message || '未知错误'}`;
      } finally {
        stopSseStream();
        setBusy(false, false);
      }
    });

    $('pk-probe-btn').addEventListener('click', async () => {
      if (!connection) {
        $('pk-conn-card').hidden = false;
        $('pk-status-hint').textContent = '请先连接片刻桌面端。';
        return;
      }
      if (busy) return;
      refreshPageMeta();
      const targetUrl = activeUrl || win?.location?.href || '';
      if (!targetUrl) return;
      const epoch = navEpoch;

      setBusy(true, false);
      setProgress('正在探测 B 站分P/合集…', null, true);
      $('pk-status-hint').textContent = '正在读取分P与合集目录…';
      try {
        const probe = await bridge.invoke(connection.baseUrl, connection.token, 'probeOnline', targetUrl);
        if (epoch !== navEpoch) return;
        if (!probe || !Array.isArray(probe.entries) || probe.entries.length <= 1) {
          probedCollection = null;
          collectionViews = [];
          activeCollectionView = null;
          $('pk-collection-box').hidden = true;
          $('pk-collection-views').hidden = true;
          $('pk-collection-views').replaceChildren();
          $('pk-collection-list').replaceChildren();
          setProgress('', null, false);
          $('pk-status-hint').textContent = '当前视频只有单集，请直接使用上方按钮导入或总结。';
          return;
        }
        renderCollectionChecklist(probe);
        setProgress('', null, false);
        $('pk-status-hint').textContent = `检测到${probe.kind || '合集'}（共 ${probe.entries.length} 集），勾选后可批量总结或导入。`;
      } catch (err) {
        if (epoch !== navEpoch) return;
        setProgress('', null, false);
        $('pk-status-hint').textContent = `探测选集失败：${err?.message || '未知错误'}`;
      } finally {
        setBusy(false, false);
      }
    });

    $('pk-col-all').addEventListener('click', () => {
      for (const box of $('pk-collection-list').querySelectorAll('input[type="checkbox"]')) box.checked = true;
    });

    $('pk-col-invert').addEventListener('click', () => {
      for (const box of $('pk-collection-list').querySelectorAll('input[type="checkbox"]')) box.checked = !box.checked;
    });

    $('pk-col-quick-btn').addEventListener('click', async () => {
      if (!connection || !probedCollection || busy) return;
      const items = getCheckedCollectionItems();
      if (!items.length) {
        $('pk-status-hint').textContent = '请至少选择 1 集。';
        return;
      }
      if (items.length > 50) {
        $('pk-status-hint').textContent = `一次最多批量处理 50 集，当前选了 ${items.length} 集。`;
        return;
      }
      const epoch = navEpoch;
      batchCancelled = false;
      setBusy(true, true);
      startSseStream();
      setProgress(`正在批量拉取 ${items.length} 集字幕…`, null, true);
      $('pk-status-hint').textContent = `正在批量拉取 ${items.length} 集字幕…`;
      try {
        const result = await bridge.invoke(connection.baseUrl, connection.token, 'importOnlineBatch', {
          items,
          collectionTitle: activeCollectionView?.title || probedCollection.title || '',
          subtitlesOnly: true
        });
        if (epoch !== navEpoch) return;
        const created = Array.isArray(result?.created) ? result.created : [];
        const withSubs = created.filter(proj => proj?.id && Array.isArray(proj.segments) && proj.segments.length > 0);
        if (!withSubs.length) {
          setProgress('', null, false);
          $('pk-status-hint').textContent = created.length
            ? '已导入项目，但未提取到可用字幕，无法自动生成总结。'
            : '批量导入未创建任何项目。';
          return;
        }
        const summaries = [];
        let genFailed = 0;
        for (let i = 0; i < withSubs.length; i += 1) {
          if (epoch !== navEpoch || batchCancelled) break;
          const proj = withSubs[i];
          const pct = Math.round((i / withSubs.length) * 100);
          setProgress(`正在总结第 ${i + 1}/${withSubs.length} 集：${proj.title || ''}`, pct, true);
          $('pk-status-hint').textContent = `正在生成第 ${i + 1}/${withSubs.length} 集总结…`;
          try {
            const updated = await bridge.invoke(connection.baseUrl, connection.token, 'generate', proj.id, {});
            if (epoch !== navEpoch) return;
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
        if (epoch !== navEpoch) return;
        if (!summaries.length) {
          setProgress('', null, false);
          $('pk-status-hint').textContent = batchCancelled ? '已取消批量总结。' : '字幕已导入，但 AI 总结未生成有效正文。';
          return;
        }
        const failTotal = (result?.failed?.length || 0) + genFailed;
        if (batchCancelled) {
          setProgress(`已取消（已完成 ${summaries.length}/${withSubs.length} 集）`, 100, true);
          $('pk-status-hint').textContent = `已取消批量总结，保留已完成 ${summaries.length} 集，可点击上方标签查看。`;
        } else {
          setProgress(`批量总结完成（${summaries.length}/${withSubs.length} 集）`, 100, true);
          $('pk-status-hint').textContent = failTotal
            ? `已完成 ${summaries.length} 集总结（${failTotal} 集失败），可点击上方标签切换查看。`
            : `已完成 ${summaries.length} 集总结，可点击上方标签切换查看。`;
        }
        showBatchSummaries(summaries);
      } catch (err) {
        if (epoch !== navEpoch) return;
        setProgress('', null, false);
        $('pk-status-hint').textContent = `批量总结失败：${err?.message || '未知错误'}`;
      } finally {
        stopSseStream();
        setBusy(false, false);
      }
    });

    $('pk-col-full-btn').addEventListener('click', async () => {
      if (!connection || !probedCollection || busy) return;
      const items = getCheckedCollectionItems();
      if (!items.length) {
        $('pk-status-hint').textContent = '请至少选择 1 集。';
        return;
      }
      if (items.length > 50) {
        $('pk-status-hint').textContent = `一次最多批量导入 50 集，当前选了 ${items.length} 集。`;
        return;
      }
      const epoch = navEpoch;
      batchCancelled = false;
      setBusy(true, true);
      startSseStream();
      setProgress(`正在批量导入 ${items.length} 集完整视频…`, null, true);
      try {
        const result = await bridge.invoke(connection.baseUrl, connection.token, 'importOnlineBatch', {
          items,
          collectionTitle: activeCollectionView?.title || probedCollection.title || '',
          subtitlesOnly: false
        });
        if (epoch !== navEpoch) return;
        const count = result?.created?.length || 0;
        const failed = result?.failed?.length || 0;
        setProgress(`批量导入完成（${count} 集）`, 100, true);
        $('pk-status-hint').textContent = `批量导入完成：成功 ${count} 集` + (failed ? `，失败 ${failed} 集` : '');
      } catch (err) {
        if (epoch !== navEpoch) return;
        setProgress('', null, false);
        $('pk-status-hint').textContent = `批量导入失败：${err?.message || '未知错误'}`;
      } finally {
        stopSseStream();
        setBusy(false, false);
      }
    });

    $('pk-cancel-btn').addEventListener('click', async () => {
      if (!connection) return;
      batchCancelled = true;
      try {
        await bridge.invoke(connection.baseUrl, connection.token, 'cancelOnline');
        $('pk-status-hint').textContent = '已请求取消当前导入。';
      } catch (err) {
        $('pk-status-hint').textContent = `取消失败：${err?.message || ''}`;
      }
    });

    $('pk-copy-btn').addEventListener('click', async () => {
      if (!lastMarkdown) return;
      try {
        await win?.navigator?.clipboard?.writeText(lastMarkdown);
        $('pk-status-hint').textContent = '已复制总结全文。';
      } catch {
        $('pk-status-hint').textContent = '复制失败，请手动选中复制。';
      }
    });

    chromeApi?.storage?.onChanged?.addListener?.((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue;
      if (next?.rawInput) {
        const nextPort = next.port || 7621;
        if (connection && connection.rawInput === next.rawInput && connection.port === nextPort) return;
        $('pk-conn-input').value = next.rawInput;
        if (next.port) $('pk-conn-port').value = String(next.port);
        void connectWith(next.rawInput, nextPort, false);
      }
    });

    win?.addEventListener?.('yt-navigate-finish', refreshPageMeta);
    win?.addEventListener?.('popstate', refreshPageMeta);
    let urlPoll = null;
    const cleanup = () => {
      stopSseStream();
      detachVideoTracker();
      if (focusMode) setFocusMode(false);
      if (urlPoll && win?.clearInterval) {
        win.clearInterval(urlPoll);
        urlPoll = null;
      }
    };
    urlPoll = win?.setInterval?.(() => {
      if (!host.isConnected || win?.closed) {
        cleanup();
        return;
      }
      if (win?.location?.href && win.location.href !== activeUrl) {
        refreshPageMeta();
      }
    }, 1000);
    if (urlPoll && typeof urlPoll.unref === 'function') urlPoll.unref();
    host.cleanup = cleanup;
    win?.addEventListener?.('beforeunload', cleanup);
    win?.addEventListener?.('pagehide', cleanup);

    refreshPageMeta();
    (async function initConnection() {
      try {
        const saved = await chromeApi?.storage?.local?.get?.(STORAGE_KEY);
        const record = saved?.[STORAGE_KEY];
        if (record?.rawInput) {
          $('pk-conn-input').value = record.rawInput;
          if (record.port) $('pk-conn-port').value = String(record.port);
          await connectWith(record.rawInput, record.port || 7621, false);
        }
      } catch { /* ignore storage errors */ }
    })();

    return host;
  }

  return {
    STORAGE_KEY,
    HOST_ID,
    renderSummaryNodes,
    createRuntimeBridge,
    mountFloatingWidget
  };
});
