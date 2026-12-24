/* 片刻页面路由
 * 把左栏条目从「开对话框」改成「换中间工作区」，地址栏可回到任一页。
 * 浏览器里是经典脚本（defer），node --test 里可直接 require 只测纯解析。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PiankeRouter = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_PAGE = "content";

  // 键同时是地址段（#/<键>）和容器 id（page-<键>）。
  // 标签用左栏现有措辞，P1 逐条接线时不改文案。
  const PAGES = {
    content: { label: "项目工作区" },
    home: { label: "概览" },
    new: { label: "新建导入" },
    library: { label: "内容库" },
    webpage: { label: "网页总结" },
    polish: { label: "文字润色" },
    photostory: { label: "照片故事" },
    history: { label: "总结记录" },
    collections: { label: "合集管理" },
    tags: { label: "标签管理" },
    folder: { label: "自动导入" },
    studio: { label: "字幕工作室" },
    batch: { label: "批量总结" },
    outputs: { label: "产出物库" },
    feed: { label: "订阅动态" },
    channels: { label: "频道订阅" },
    market: { label: "提示词" },
    search: { label: "全库检索" },
    record: { label: "录音与录屏" },
    settings: { label: "设置" },
    usage: { label: "用量" },
    integration: { label: "环境自检" },
    embed: { label: "嵌入播放" }
  };

  function isPage(name) {
    return Object.prototype.hasOwnProperty.call(PAGES, name);
  }

  function decodePart(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  // '#/a/b' → 'a/b'；'a/b'、'/a/b'、'' 都收。
  function normalize(input) {
    let text = typeof input === "string" ? input.trim() : "";
    if (text.startsWith("#")) text = text.slice(1);
    while (text.startsWith("/")) text = text.slice(1);
    return text;
  }

  function parseQuery(search) {
    const query = {};
    if (!search) return query;
    for (const part of search.split("&")) {
      if (!part) continue;
      const cut = part.indexOf("=");
      const key = decodePart(cut === -1 ? part : part.slice(0, cut));
      if (!key) continue;
      query[key] = cut === -1 ? "" : decodePart(part.slice(cut + 1));
    }
    return query;
  }

  function encodeQuery(query) {
    if (!query || typeof query !== "object") return "";
    const parts = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
    return parts.join("&");
  }

  function href(page, id, query) {
    const key = isPage(page) ? page : DEFAULT_PAGE;
    const parts = [key];
    if (id) parts.push(encodeURIComponent(String(id)));
    const search = encodeQuery(query);
    return "#/" + parts.join("/") + (search ? "?" + search : "");
  }

  // 纯解析：不读 location，不碰 DOM，方便单测。
  function parse(input) {
    const text = normalize(input);
    const mark = text.indexOf("?");
    const pathPart = mark === -1 ? text : text.slice(0, mark);
    const search = mark === -1 ? "" : text.slice(mark + 1);
    const segments = pathPart.split("/").filter(Boolean).map(decodePart);
    const requested = segments[0] || DEFAULT_PAGE;
    const known = isPage(requested);
    const page = known ? requested : DEFAULT_PAGE;
    // 未知页面回落到 content 时不带着陌生的 id 过去，避免误选中项目。
    const id = known ? segments[1] || null : null;
    const query = parseQuery(search);
    return {
      page: page,
      requested: requested,
      known: known,
      id: id,
      extra: known ? segments.slice(2) : [],
      query: query,
      hash: href(page, id, query)
    };
  }

  const listeners = [];
  let started = false;

  function current() {
    return parse(typeof location !== "undefined" ? location.hash : "");
  }

  function emit() {
    const route = current();
    for (const listener of listeners.slice()) {
      try {
        listener(route);
      } catch (error) {
        console.error("页面挂载失败：" + route.page, error);
      }
    }
  }

  // 接受页面键（配 id/query）或完整地址两种写法。
  function navigate(target, options) {
    const settings = options && typeof options === "object" ? options : {};
    const next = isPage(String(target))
      ? href(String(target), settings.id, settings.query)
      : parse(target).hash;
    if (typeof location === "undefined") return next;
    // 地址没变就不重新挂载；渲染函数一律不负责跳转，避免自我循环。
    if (location.hash === next) return next;
    if (settings.replace && typeof history !== "undefined") {
      history.replaceState(null, "", next);
      emit();
      return next;
    }
    location.hash = next;
    return next;
  }

  function on(listener) {
    if (typeof listener !== "function") return function () {};
    listeners.push(listener);
    return function () {
      const index = listeners.indexOf(listener);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  function start() {
    if (started || typeof window === "undefined") return;
    started = true;
    window.addEventListener("hashchange", emit);
    emit();
  }

  function pages() {
    return PAGES;
  }

  return {
    DEFAULT_PAGE: DEFAULT_PAGE,
    pages: pages,
    isPage: isPage,
    parse: parse,
    href: href,
    current: current,
    navigate: navigate,
    on: on,
    start: start
  };
});
