(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./client.js'));
  } else {
    if (typeof importScripts === 'function' && !root.PiankeExtClient) {
      try { importScripts('client.js'); } catch { /* ignore */ }
    }
    const api = factory(root.PiankeExtClient);
    root.PiankeExtBackground = api;
    api.attachListeners(root.chrome);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (extClient) {
  'use strict';

  function isAllowedLocalBaseUrl(raw) {
    try {
      const parsed = new URL(String(raw || '').trim());
      return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    } catch {
      return false;
    }
  }

  function createBackgroundProxy({ chromeApi = globalThis.chrome, fetchImpl = globalThis.fetch, parseSseBuffer = extClient?.parseSseBuffer } = {}) {
    async function handleMessage(msg, sender) {
      if (!msg || typeof msg !== 'object') return { ok: false, error: '无效请求。' };

      if (msg.type === 'pianke:ping') {
        const baseUrl = String(msg.baseUrl || '').replace(/\/+$/, '');
        if (!isAllowedLocalBaseUrl(baseUrl)) {
          return { ok: false, error: '仅允许连接本机 127.0.0.1 或 localhost 服务。' };
        }
        try {
          const res = await fetchImpl(baseUrl + '/ping', { method: 'GET' });
          if (!res.ok) return { ok: false, error: `片刻服务返回 HTTP ${res.status}` };
          const data = await res.json();
          return { ok: true, data };
        } catch (err) {
          return { ok: false, error: err?.message || '无法连接片刻本机服务。' };
        }
      }

      if (msg.type === 'pianke:invoke') {
        const baseUrl = String(msg.baseUrl || '').replace(/\/+$/, '');
        const token = String(msg.token || '').trim();
        const channel = String(msg.channel || '').trim();
        const args = Array.isArray(msg.args) ? msg.args : [];
        if (!isAllowedLocalBaseUrl(baseUrl)) {
          return { ok: false, error: '仅允许连接本机 127.0.0.1 或 localhost 服务。' };
        }
        if (!token) {
          return { ok: false, error: '请先填写访问令牌（从片刻「设置 → 手机与浏览器扩展访问」复制）。' };
        }
        if (!channel) {
          return { ok: false, error: '通道名不能为空。' };
        }
        try {
          const res = await fetchImpl(baseUrl + '/desk/' + encodeURIComponent(channel), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Pianke-Token': token
            },
            body: JSON.stringify(args)
          });
          if (res.status === 401) {
            return { ok: false, error: '令牌无效，请在片刻「设置」重新复制地址或令牌。' };
          }
          let reply;
          try {
            reply = await res.json();
          } catch {
            return { ok: false, error: `后台响应异常（HTTP ${res.status}）` };
          }
          if (!res.ok || reply?.error) {
            return { ok: false, error: reply?.error || `请求失败（HTTP ${res.status}）` };
          }
          return { ok: true, value: reply.value };
        } catch (err) {
          return { ok: false, error: err?.message || '请求片刻服务失败。' };
        }
      }

      if (msg.type === 'pianke:open-tab') {
        const url = String(msg.url || '').trim();
        if (!isAllowedLocalBaseUrl(url)) {
          return { ok: false, error: '仅允许打开片刻本机网页地址。' };
        }
        try {
          await chromeApi?.tabs?.create?.({ url });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err?.message || '打开标签页失败。' };
        }
      }

      if (msg.type === 'pianke:open-sidepanel') {
        if (chromeApi?.sidePanel?.open && sender?.tab?.windowId) {
          try {
            await chromeApi.sidePanel.open({ windowId: sender.tab.windowId });
            return { ok: true };
          } catch (err) {
            return { ok: false, error: err?.message || '无法打开侧边栏。' };
          }
        }
        return { ok: false, error: '当前环境不支持程序化打开侧边栏。' };
      }

      return null;
    }

    function handlePortConnect(port) {
      if (!port || port.name !== 'pianke-sse') return;
      let controller = null;
      let activeReader = null;
      let disconnected = false;

      const stopStream = () => {
        if (controller) {
          controller.abort();
          controller = null;
        }
        if (activeReader) {
          const r = activeReader;
          activeReader = null;
          try { r.cancel().catch(() => {}); } catch { /* ignore */ }
        }
      };

      const safePost = payload => {
        if (disconnected) return;
        try { port.postMessage(payload); } catch { /* port closed */ }
      };

      port.onDisconnect?.addListener?.(() => {
        disconnected = true;
        stopStream();
      });

      port.onMessage?.addListener?.(async msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'stop') {
          stopStream();
          return;
        }
        if (msg.type !== 'start') return;

        stopStream();
        const baseUrl = String(msg.baseUrl || '').replace(/\/+$/, '');
        const token = String(msg.token || '').trim();
        if (!isAllowedLocalBaseUrl(baseUrl) || !token) {
          safePost({ type: 'error', error: '缺少有效的本机服务地址或令牌。' });
          return;
        }

        const current = new AbortController();
        controller = current;
        let reader = null;
        try {
          const res = await fetchImpl(baseUrl + '/events', {
            method: 'GET',
            headers: { 'X-Pianke-Token': token },
            signal: current.signal
          });
          if (!res.ok) {
            throw new Error(res.status === 401 ? 'SSE 鉴权失败（令牌无效）' : `SSE 连接失败（HTTP ${res.status}）`);
          }
          if (!res.body?.getReader) {
            throw new Error('当前环境不支持流式读取。');
          }
          safePost({ type: 'open' });
          reader = res.body.getReader();
          activeReader = reader;
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            buffer = parseSseBuffer(buffer, packet => {
              safePost({ type: 'event', event: packet.event, data: packet.data });
            });
          }
          buffer += decoder.decode();
          if (buffer.trim()) {
            parseSseBuffer(buffer + '\n\n', packet => {
              safePost({ type: 'event', event: packet.event, data: packet.data });
            });
          }
          if (!current.signal.aborted) {
            safePost({ type: 'error', error: '实时流已断开' });
          }
        } catch (err) {
          if (!current.signal.aborted) {
            safePost({ type: 'error', error: err?.message || 'SSE 连接失败' });
          }
        } finally {
          if (reader) {
            try { await reader.cancel(); } catch { /* ignore */ }
          }
          if (controller === current) controller = null;
        }
      });
    }

    return { handleMessage, handlePortConnect };
  }

  function attachListeners(chromeApi) {
    if (!chromeApi) return;

    function enableSidePanelOnClick() {
      if (chromeApi?.sidePanel?.setPanelBehavior) {
        chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
      }
    }

    chromeApi.runtime?.onInstalled?.addListener(enableSidePanelOnClick);
    chromeApi.runtime?.onStartup?.addListener(enableSidePanelOnClick);
    enableSidePanelOnClick();

    chromeApi.action?.onClicked?.addListener(async tab => {
      if (chromeApi?.sidePanel?.open && tab?.windowId) {
        try {
          await chromeApi.sidePanel.open({ windowId: tab.windowId });
        } catch { /* ignore if handled by setPanelBehavior */ }
      }
    });

    const proxy = createBackgroundProxy({ chromeApi });
    chromeApi.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object' || !String(msg.type || '').startsWith('pianke:')) {
        return false;
      }
      Promise.resolve(proxy.handleMessage(msg, sender))
        .then(res => sendResponse(res))
        .catch(err => sendResponse({ ok: false, error: err?.message || '后台代理异常' }));
      return true;
    });

    chromeApi.runtime?.onConnect?.addListener(port => {
      proxy.handlePortConnect(port);
    });
  }

  return {
    isAllowedLocalBaseUrl,
    createBackgroundProxy,
    attachListeners
  };
});
