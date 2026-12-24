"use strict";

const $ = (id) => document.getElementById(id);
const backend = window.desk;
// 媒体地址前缀：桌面版是自定义协议（主进程 serveMedia 处理），
// 网页版由 bridge.js 设成同源的 /media/。两边拼法一样，只换前缀。
const MEDIA_BASE = window.PIANKE_MEDIA || "pianke-media://";
function mediaSrc(rest) {
  return MEDIA_BASE + rest;
}
const media = $("media");
const position = $("media-position");
const segmentsElement = $("segments");
const search = $("subtitle-search");
const prompt = $("notes-prompt");
const question = $("qa-question");
const editDialog = $("edit-dialog");
const projects = new Map();
const drafts = new Map();
const jobs = new Map();
const notices = new Map();
const generationErrors = { answer: new Map(), notes: new Map() };
const MODEL_UNCONFIGURED = "模型未配置。请在模型设置中配置或连接本地模型后重试。";
let collections = [];
let watchFolders = [];
let vaultPath = "";
let feeds = [];
let imageReady = false;

let selectedId = null;
let configured = false;
let visionConfigured = false;
let lastModelStatus = null;
let markedOnly = false;
let followsPlayback = true;
let activeSegmentId = null;
let segmentRows = new Map();
// 字幕列表分页：一次只建一页的 DOM。300 句一页在 2 小时课程（1600+ 句）上
// 仍是一屏能读完的量，同时把渲染进程的节点数压回安全区。
const SEGMENT_PAGE_SIZE = 300;
let segmentPage = 0;
let segmentShowing = [];
// 用户手动翻过页之后，播放位置就不要再把列表拽回去——
// 否则「点下一页看后半段」会被正在播放的第 1 句立刻打回第 1 页。
// 只有点字幕跳转（seekTo）或换项目/换搜索词时才解锁。
let segmentPageLocked = false;
let subtitleTime = 0;
let mediaUnavailable = false;
let mediaLoadVersion = 0;
let fileDialogOpen = false;
let onlineImporting = false;
let onlineCancelling = false;
let onlineProgress = null;
let onlineSubmitButton = null;
let onlineSubmitIdleLabel = "";
let editAction = null;
let toastTimeout;
let productionView = null;
let productionJobId = null;
let productionOperation = false;
const productionDrafts = new Map();
const podcastDrafts = new Map();

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function icon(name) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const use = document.createElementNS(namespace, "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

function iconButton(name, label, action) {
  const button = element("button", "icon-button");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.append(icon(name));
  if (typeof action === "function") button.addEventListener("click", action);
  return button;
}

function clockText(seconds, precise = false) {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const millis = Math.round(total * 1000);
  const hours = Math.floor(millis / 3600000);
  const minutes = Math.floor(millis / 60000) % 60;
  const remainder = Math.floor(millis / 1000) % 60;
  const pair = (value) => String(value).padStart(2, "0");
  const time = (hours || precise ? pair(hours) + ":" : "") + pair(minutes) + ":" + pair(remainder);
  return precise ? time + "." + String(millis % 1000).padStart(3, "0") : time;
}

function errorText(error, fallback) {
  if (typeof error?.message !== "string" || !error.message) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
}

function toast(text, error = false) {
  const node = $("toast");
  clearTimeout(toastTimeout);
  node.textContent = text;
  node.classList.toggle("error", error);
  node.hidden = false;
  toastTimeout = setTimeout(() => { node.hidden = true; }, 4500);
}

// 左栏条目换页：页面还没接线的条目仍走各自的原逻辑。
function gotoPage(page, options) {
  if (window.PiankeRouter) window.PiankeRouter.navigate(page, options);
}

function selected() {
  return projects.get(selectedId);
}

function rememberSelection(id) {
  try {
    if (id) localStorage.setItem("lastProject", id);
  } catch {
    // The working session is still usable if storage is unavailable.
  }
}

function previousSelection() {
  try {
    return localStorage.getItem("lastProject");
  } catch {
    return null;
  }
}

function draftFor(id) {
  if (!drafts.has(id)) drafts.set(id, {});
  return drafts.get(id);
}

let projectStatusFilter = "all";

function projectSourceBadge(project) {
  const url = String(project?.sourceUrl || "");
  if (project?.sourceType === "baidu" || /pan\.baidu\.com/i.test(url)) return "百度网盘";
  if (project?.sourceType === "quark" || /pan\.quark\.cn/i.test(url)) return "夸克网盘";
  if (project?.sourceType === "podcast" || /xiaoyuzhoufm\.com/i.test(url)) return "小宇宙";
  if (project?.sourceType === "pdf") return "PDF";
  if (project?.sourceType === "webpage") return "网页";
  if (/bilibili\.com|b23\.tv/i.test(url)) return "B站";
  if (/youtube\.com|youtu\.be/i.test(url)) return "YouTube";
  return "";
}

function projectStatusSummary(project) {
  const source = projectSourceBadge(project);
  const prefix = source ? source + " · " : "";
  if (project.notes?.text) {
    return prefix + (project.segments.length ? "✓ 已总结 · " + project.segments.length + " 条" : "✓ 已总结");
  }
  if (project.segments.length) return prefix + project.segments.length + " 条字幕";
  if (project.media) return prefix + "有视频 · 待转写/总结";
  return prefix + "0 条字幕";
}

function syncProjectStatusTabs() {
  for (const btn of document.querySelectorAll("[data-status-filter]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.statusFilter === projectStatusFilter));
  }
}

for (const [id, status] of [
  ["project-filter-all", "all"],
  ["project-filter-subtitled", "subtitled"],
  ["project-filter-pending", "pending"]
]) {
  $(id)?.addEventListener("click", () => {
    projectStatusFilter = status;
    syncProjectStatusTabs();
    renderProjects();
  });
}

function renderProjects() {
  const list = $("projects");
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.project : null;
  const fragment = document.createDocumentFragment();
  const query = $("project-search").value.trim().toLowerCase();
  const collection = collections.find(item => item.id === $("collection-filter").value);
  let shownCount = 0;
  for (const project of projects.values()) {
    if (collection && !collection.projectIds.includes(project.id)) continue;
    if (projectStatusFilter === "subtitled" && !project.segments.length) continue;
    if (projectStatusFilter === "pending" && (project.segments.length || !project.media)) continue;
    if (query && ![project.title, projectSourceBadge(project), ...(project.tags || [])].some(text => text.toLowerCase().includes(query))) continue;
    shownCount += 1;
    const button = element("button", "project-item");
    button.type = "button";
    button.title = project.title;
    button.dataset.project = project.id;
    if (project.id === selectedId) button.setAttribute("aria-current", "true");
    const thumbnail = element("span", "project-icon");
    thumbnail.append(icon(project.media ? "film" : "text"));
    const copy = element("span", "project-entry");
    copy.append(element("strong", "", project.title), element("small", "", projectStatusSummary(project)));
    button.append(thumbnail, copy);
    button.addEventListener("click", () => selectProject(project.id));
    fragment.append(button);
  }
  if ($("rail-project-count")) {
    $("rail-project-count").textContent = shownCount !== projects.size ? shownCount + " / " + projects.size : String(projects.size);
  }
  if (!shownCount) {
    const empty = element("div", "projects-empty-state");
    const hasFilter = Boolean(query || collection || projectStatusFilter !== "all");
    empty.append(element("p", "", hasFilter
      ? "当前筛选条件下没有项目（共 " + projects.size + " 个项目）"
      : "还没有项目，点上方「新建项目」或「导入」开始。"));
    if (hasFilter) {
      const reset = element("button", "button secondary", "显示全部项目");
      reset.type = "button";
      reset.addEventListener("click", () => {
        $("project-search").value = "";
        $("collection-filter").value = "";
        projectStatusFilter = "all";
        syncProjectStatusTabs();
        renderCollections();
      });
      empty.append(reset);
    }
    fragment.append(empty);
  }
  list.replaceChildren(fragment);
  if (focusedId) Array.from(list.children).find((button) => button.dataset.project === focusedId)?.focus();
}

function renderCollections() {
  const select = $("collection-filter");
  const active = select.value;
  const options = [element("option", "", "全部项目")];
  options[0].value = "";
  for (const collection of collections) {
    const option = element("option", "", collection.name);
    option.value = collection.id;
    options.push(option);
  }
  select.replaceChildren(...options);
  select.value = collections.some(item => item.id === active) ? active : "";
  $("collection-manage").disabled = !select.value;
  renderRailCollections();
  renderCollectionChips();
  renderProjects();
}

// 左栏合集子列表：点一行等于选中该合集筛选。
let railCollectionsExpanded = false;

function renderRailCollections() {
  const host = $("rail-collections");
  if (!host) return;
  const activeId = $("collection-filter").value;
  const limit = 6;
  const shown = railCollectionsExpanded ? collections : collections.slice(0, limit);
  const rows = shown.map(collection => {
    const row = element("button", "rail-row rail-collection");
    row.type = "button";
    row.dataset.collectionId = collection.id;
    row.classList.toggle("active", collection.id === activeId);
    row.append(
      icon("folder"),
      element("span", "", collection.name),
      element("small", "rail-collection-count", String(collection.projectIds.length))
    );
    row.addEventListener("click", () => {
      $("collection-filter").value = collection.id === $("collection-filter").value ? "" : collection.id;
      renderCollections();
    });
    return row;
  });
  host.replaceChildren(...rows);
  const expand = $("rail-expand");
  expand.hidden = collections.length <= limit;
  expand.querySelector("span").textContent = railCollectionsExpanded ? "收起" : "展开显示";
  expand.querySelector("use").setAttribute("href", railCollectionsExpanded ? "#i-chevron" : "#i-down");
}

$("rail-expand").addEventListener("click", () => {
  railCollectionsExpanded = !railCollectionsExpanded;
  renderRailCollections();
});

// The right panel mirrors BibiGPT's collection chips above the prompt.
function renderCollectionChips() {
  const host = $("collection-chips");
  if (!host) return;
  const active = $("collection-filter").value;
  const chips = collections.map(collection => {
    const chip = element("button", "chip", collection.name);
    chip.type = "button";
    chip.title = collection.name;
    if (collection.id === active) chip.setAttribute("aria-current", "true");
    chip.addEventListener("click", () => {
      $("collection-filter").value = collection.id === active ? "" : collection.id;
      $("collection-filter").dispatchEvent(new Event("change"));
    });
    return chip;
  });
  const add = element("button", "chip", "+ 新建");
  add.type = "button";
  add.title = "新建合集";
  add.addEventListener("click", () => $("collection-create").click());
  host.replaceChildren(...chips, add);
  host.hidden = false;
}

let openTabs = [];

function renderTabs() {
  const rows = openTabs.map(id => {
    const project = projects.get(id);
    if (!project) return null;
    const tab = element("div", "tab-item");
    if (id === selectedId) tab.setAttribute("aria-current", "true");
    const jump = element("button", "tab-open");
    jump.type = "button";
    jump.title = project.title;
    jump.append(element("span", "tab-dot"), element("span", "tab-title", project.title));
    jump.addEventListener("click", () => selectProject(id));
    const close = element("button", "tab-close", "\u00d7");
    close.type = "button";
    close.title = "关闭标签";
    close.setAttribute("aria-label", "关闭 " + project.title);
    close.addEventListener("click", () => {
      openTabs = openTabs.filter(item => item !== id);
      renderTabs();
    });
    tab.append(jump, close);
    return tab;
  }).filter(Boolean);
  $("tab-list").replaceChildren(...rows);
  $("tab-list").hidden = !rows.length;
}

function selectProject(id) {
  if (id === selectedId) return;
  selectedId = id;
  if (!openTabs.includes(id)) openTabs = [...openTabs, id].slice(-12);
  renderTabs();
  rememberSelection(id);
  backend.setActiveProject(id).catch(() => {});
  search.value = "";
  markedOnly = false;
  subtitleTime = 0;
  activeSegmentId = null;
  // 换项目回第一页：上一个项目停在第 6 页，接着看新项目会一脸懵。
  segmentPage = 0;
  segmentPageLocked = false;
  $("export-menu").open = false;
  renderProjects();
  $("projects")?.querySelector('.project-item[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  renderProject(true);
  if ($("production-panel").open) loadProduction();
}

function storeProject(project) {
  const isNew = !projects.has(project.id);
  if (isNew) {
    const existing = [...projects.entries()];
    projects.clear();
    projects.set(project.id, project);
    for (const [key, value] of existing) projects.set(key, value);
  } else {
    projects.set(project.id, project);
  }
  const draft = drafts.get(project.id);
  if (draft?.prompt === (project.prompt ?? "")) delete draft.prompt;
  renderProjects();
  if (project.id === selectedId) renderProject();
}

function renderProject(resetPlayer = false) {
  const project = selected();
  $("project-workspace").hidden = !project;
  $("workspace-empty").hidden = Boolean(project);
  $("breadcrumb-project").textContent = project?.title ?? "";
  if (project) {
    $("project-title").textContent = project.title;
    const mediaLabel = project.media ? "已关联媒体" : "仅字幕";
    $("project-meta").textContent = mediaLabel + " · " + project.segments.length + " 条字幕";
    $("project-tags").textContent = (project.tags || []).map(tag => "#" + tag).join("  ");
    loadMedia(project, resetPlayer);
    renderSegments();
    renderAnnotations(project);
    renderHighlights(project);
    renderChapterCount(project);
    renderTrackSelector(project);
    if (!$("chapter-list").hidden) renderChapters(project);
    renderPodcast(project);
  } else {
    loadMedia(null, resetPlayer);
    $("annotations").replaceChildren();
    $("podcast-turns").replaceChildren();
  }
  const draft = project ? draftFor(project.id) : {};
  prompt.value = draft.prompt ?? project?.prompt ?? "";
  question.value = draft.question ?? "";
  bindSpeakerToggle();
  bindLayoutDrag();
  bindAgentChip();
renderResults();
  renderBusy();
}

// deepseek-reasoner / Qwen4 等推理模型会返回思考链，流式实时展示并在完成后保留。
const liveReasoning = new Map();
const THINKING_EFFORT_KEY = "pianke-thinking-effort";
const THINKING_EFFORT_LABELS = { low: "中文轻思考", high: "中文深思考", off: "极速无思考" };

function currentThinkingEffort() {
  const value = $("thinking-effort")?.value;
  return ["off", "low", "high"].includes(value) ? value : "low";
}

if ($("thinking-effort")) {
  try {
    const saved = localStorage.getItem(THINKING_EFFORT_KEY);
    if (saved && ["off", "low", "high"].includes(saved)) $("thinking-effort").value = saved;
  } catch { /* ignore storage error */ }
  $("thinking-effort").addEventListener("change", () => {
    const mode = currentThinkingEffort();
    try { localStorage.setItem(THINKING_EFFORT_KEY, mode); } catch { /* ignore */ }
    toast("已切换为「" + (THINKING_EFFORT_LABELS[mode] || mode) + "」模式");
  });
}

const AGENT_BUDGET_KEY = "pianke-agent-budget-mode";
const AGENT_BUDGET_PRESETS = {
  balanced: { maxTokens: 1600, maxLatencyMs: 450 },
  fast: { maxTokens: 400, maxLatencyMs: 60 },
  max: { maxTokens: 5000, maxLatencyMs: 1800 },
  unlimited: null
};
const AGENT_BUDGET_LABELS = {
  balanced: "均衡",
  fast: "省额度",
  max: "全量 OCR",
  unlimited: "不限预算"
};

function currentAgentBudgetMode() {
  const value = $("agent-budget-mode")?.value;
  return Object.hasOwn(AGENT_BUDGET_PRESETS, value) ? value : "balanced";
}

function currentAgentBudget() {
  const preset = AGENT_BUDGET_PRESETS[currentAgentBudgetMode()];
  return preset ? { ...preset } : null;
}

if ($("agent-budget-mode")) {
  try {
    const saved = localStorage.getItem(AGENT_BUDGET_KEY);
    if (saved && Object.hasOwn(AGENT_BUDGET_PRESETS, saved)) $("agent-budget-mode").value = saved;
  } catch { /* ignore storage error */ }
  $("agent-budget-mode").addEventListener("change", () => {
    const mode = currentAgentBudgetMode();
    try { localStorage.setItem(AGENT_BUDGET_KEY, mode); } catch { /* ignore storage error */ }
    toast("Agent 预算已切换为「" + (AGENT_BUDGET_LABELS[mode] || mode) + "」");
  });
}

function flashElement(node) {
  if (!node) return;
  node.classList.remove("flash-section");
  void node.offsetWidth;
  node.classList.add("flash-section");
  setTimeout(() => node.classList.remove("flash-section"), 1200);
}

function renderLiveSummary(project) {
  const host = $("notes-result");
  if (!host) return;
  const live = project ? liveReasoning.get(project.id) : null;
  if (!live || typeof live.content !== "string" || !live.content.trim()) {
    const existing = host.querySelector(".result-card.is-streaming");
    if (existing) existing.remove();
    return;
  }
  let card = host.querySelector(".result-card.is-streaming");
  if (!card) {
    card = element("article", "result-card is-streaming");
    const head = element("div", "result-card-head");
    head.append(element("h3", "", "笔记（实时生成中）"), element("span", "streaming-badge", "流式输出中…"));
    const body = element("div", "result-text");
    bindTimeChips(body);
    card.append(head, body);
    const empty = host.querySelector(".result-empty");
    if (empty) empty.remove();
    const failure = host.querySelector(".generation-error");
    if (failure) failure.after(card);
    else host.prepend(card);
  }
  const body = card.querySelector(".result-text");
  if (body) {
    body.innerHTML = noteHtml(live.content);
  }
}

if (typeof backend.onGenerateStream === "function") {
  backend.onGenerateStream((payload) => {
    if (!payload || !payload.id) return;
    if (payload.done) {
      liveReasoning.delete(payload.id);
      if (payload.id === selectedId) {
        renderReasoning(selected());
        renderLiveSummary(selected());
      }
      return;
    }
    const prev = liveReasoning.get(payload.id) || {};
    liveReasoning.set(payload.id, {
      phase: payload.phase || prev.phase || "reasoning",
      effort: prev.effort || currentThinkingEffort(),
      reasoning: typeof payload.reasoning === "string" ? payload.reasoning : (prev.reasoning || ""),
      content: typeof payload.content === "string" ? payload.content : (prev.content || ""),
      reasoningChars: Number.isFinite(payload.reasoningChars) ? payload.reasoningChars : (prev.reasoningChars || 0),
      contentChars: Number.isFinite(payload.contentChars) ? payload.contentChars : (prev.contentChars || 0),
      startedAt: prev.startedAt || (Date.now() - (Number(payload.elapsedMs) || 0)),
      elapsedMs: Number(payload.elapsedMs) || 0
    });
    if (payload.id === selectedId) {
      const current = selected();
      renderReasoning(current);
      renderLiveSummary(current);
    }
  });
}

function renderReasoning(project) {
  const panel = $("reasoning-panel");
  const text = $("reasoning-text");
  const labelEl = $("reasoning-summary-label");
  const metaEl = $("reasoning-meta");
  if (!panel || !text) return;
  const live = project ? liveReasoning.get(project.id) : null;
  if (live) {
    if (live.effort === "off") {
      panel.classList.remove("is-thinking");
      panel.hidden = false;
      panel.open = false;
      if (labelEl) labelEl.textContent = "深度思考过程";
      if (metaEl) metaEl.textContent = "极速模式（已跳过思考）";
      text.textContent = "当前处于「极速无思考」模式，跳过推理直接流式输出正文。";
      text.classList.add("panel-hint");
      return;
    }
    panel.classList.add("is-thinking");
    panel.hidden = false;
    panel.open = true;
    panel.title = "模型正在实时思考";
    const sec = Math.max(0, Math.round(((live.elapsedMs || (Date.now() - live.startedAt)) / 1000)));
    if (labelEl) labelEl.textContent = live.phase === "content" ? "思考完成，正在流式输出正文…" : "正在深度思考…";
    if (metaEl) {
      const chars = live.reasoningChars || live.reasoning.length;
      metaEl.textContent = sec + "s" + (chars ? " · " + chars + " 字" : "");
    }
    if (live.reasoning.trim()) {
      text.textContent = live.reasoning;
      text.classList.remove("panel-hint");
      text.scrollTop = text.scrollHeight;
    } else {
      text.textContent = "正在连接模型并启动中文思考，请稍候…";
      text.classList.add("panel-hint");
    }
    return;
  }
  panel.classList.remove("is-thinking");
  const reasoning = project?.notes?.reasoning;
  if (typeof reasoning === "string" && reasoning.trim()) {
    const cleaned = reasoning.trim();
    text.textContent = cleaned;
    text.classList.remove("panel-hint");
    panel.open = true;
    panel.hidden = false;
    panel.title = "模型返回的推理过程";
    if (labelEl) labelEl.textContent = "深度思考过程";
    if (metaEl) metaEl.textContent = "已思考 · " + cleaned.length + " 字";
  } else {
    text.textContent = "当前模型没有返回推理过程。切换至支持思考链的模型（如本地 Qwen4、DeepSeek-R1 / deepseek-reasoner）后，总结时会在此实时展示思考过程。";
    text.classList.add("panel-hint");
    panel.open = false;
    panel.hidden = false;
    if (labelEl) labelEl.textContent = "深度思考过程";
    if (metaEl) metaEl.textContent = "未返回";
  }
}

let progressTimer = 0;
let progressStarted = 0;

function paintProgress() {
  const line = $("job-progress");
  if (!line) return;
  const project = selected();
  const working = project && jobs.has(project.id);
  if (!working) {
    line.hidden = true;
    line.textContent = "";
    return;
  }
  if (!progressStarted) progressStarted = Date.now();
  line.hidden = false;
  line.textContent = "正在生成… " + Math.round((Date.now() - progressStarted) / 1000) + " 秒（可以切走，不阻塞）";
}

function renderBusy() {
  const project = selected();
  if (project && jobs.has(project.id)) {
    paintProgress();
    if (!progressTimer) progressTimer = setInterval(paintProgress, 1000);
  } else {
    progressStarted = 0;
    clearInterval(progressTimer);
    progressTimer = 0;
    paintProgress();
  }
  const job = jobs.get(selectedId);
  const working = Boolean(job);
  const hasSegments = Boolean(project?.segments.length);
  const canTranscribeToSummarize = Boolean(project?.media);
  const canSummarize = hasSegments || canTranscribeToSummarize;
  const frameQuestion = $("use-frame").checked && Boolean(project?.media);
  $("new-project").disabled = fileDialogOpen;
  $("batch-import").disabled = fileDialogOpen;
  $("empty-import").disabled = fileDialogOpen;
  $("hero-url").disabled = fileDialogOpen;
  $("new-url").disabled = fileDialogOpen;
  if ($("new-pdf")) $("new-pdf").disabled = fileDialogOpen;
  if ($("podcast-url")) $("podcast-url").disabled = fileDialogOpen;
  $("demo-project").disabled = fileDialogOpen;
  $("rename-project").disabled = working;
  $("import-project").disabled = working || fileDialogOpen;
  $("remove-project").disabled = working || fileDialogOpen;
  $("edit-tags").disabled = working;
  $("assign-collections").disabled = working || !collections.length;
  $("save-frame").disabled = working || !project?.media;
  $("podcast-create").disabled = working || !hasSegments;
  updatePodcastActions(project, working);
  $("podcast-voice").disabled = working;
  $("podcast-cancel").hidden = job !== "podcast-export";
  for (const input of $("podcast-turns").querySelectorAll("select, textarea")) input.disabled = working;
  $("add-annotation").disabled = working || !project;
  $("import-online").disabled = fileDialogOpen;
  $("watch-add").disabled = fileDialogOpen;
  $("vault-choose").disabled = fileDialogOpen;
  $("export-vault").disabled = !vaultPath;
  $("export-images").disabled = !imageReady;
  const chipIdleLabels = {
    "make-deep-note": ["deepNote", "深度笔记"],
    "make-article": ["article", "文章"],
    "make-chapters": ["chapters", "章节"],
    "make-mindmap": ["mindMap", "导图"],
    "make-cards": ["flashcards", "学习卡"]
  };
  for (const [id, [type, idleText]] of Object.entries(chipIdleLabels)) {
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = working || !canSummarize;
    btn.textContent = job === type ? "生成中…" : (job === "transcribe" && !hasSegments ? "转写中…" : idleText);
    btn.classList.toggle("is-loading", job === type);
    btn.title = !hasSegments && canTranscribeToSummarize ? "暂无字幕，点击将先自动语音转字幕再生成「" + idleText + "」" : "";
  }
  $("summarize-frames").disabled = working || !project?.media;
  $("summarize-frames").textContent = job === "visual" ? "正在分析画面…" : "画面摘要";
  $("ask-projects").disabled = working || ![...projects.values()].some(item => item.segments.length);
  // 有字幕时把「语音转字幕」换成「重新转写」（覆盖前会确认）。
  $("transcribe").hidden = hasSegments;
  $("transcribe").disabled = working || !project?.media;
  $("retranscribe").hidden = !hasSegments;
  $("retranscribe").disabled = working || !project?.media;
  $("retranscribe").textContent = job === "transcribe" ? "正在转写…" : "重新转写";
  $("ocr-subtitles").disabled = working || !project?.media || hasSegments;
  $("ocr-subtitles").textContent = job === "ocr" ? "正在识别…" : "识别硬字幕";
  $("ocr-subtitles").title = hasSegments ? "此项目已有字幕，新建项目后可识别硬字幕" : "从画面里识别已经烧进视频的字幕";
  $("translate").disabled = working || !hasSegments;
  $("translate").textContent = job === "translate" ? "正在翻译…" : "翻译字幕";
  const trackSel = $("subtitle-track-select");
  if (trackSel) trackSel.disabled = working || !hasSegments;
  const importTrackBtn = $("import-subtitle-track");
  if (importTrackBtn) importTrackBtn.disabled = working || !hasSegments;
  $("transcribe").textContent = job === "transcribe"
    ? (transcribeProgress && transcribeProgress.total > 0
      ? "正在转写 " + Math.min(99, Math.round(transcribeProgress.done / transcribeProgress.total * 100)) + "%"
      : "正在转写…")
    : "语音转字幕";
  $("transcribe").title = hasSegments ? "此项目已有字幕，新建项目后可重新转写" : "在本机将语音转成字幕";
  $("offset-subtitles").disabled = working || !hasSegments;
  for (const button of segmentsElement.querySelectorAll("[data-edit]")) button.disabled = working;
  for (const button of $("annotations").querySelectorAll("[data-annotation-action]")) button.disabled = working;
  prompt.disabled = !canSummarize || working;
  for (const id of ["summary-count", "summary-detail", "summary-outline", "summary-emoji", "summary-language"]) $(id).disabled = !canSummarize || working;
  question.disabled = (!hasSegments && !frameQuestion) || working;
  $("save-prompt").disabled = working;
  $("save-prompt").hidden = !project || prompt.value === (project.prompt ?? "");
  $("generate-notes").disabled = !canSummarize || working;
  $("incremental-recompute").disabled = !hasSegments || working;
  $("ask-question").disabled = (!hasSegments && !frameQuestion) || working;
  $("ask-question").title = configured ? "" : MODEL_UNCONFIGURED;
  $("use-frame").disabled = working || !project?.media;
  $("generate-notes").lastElementChild.textContent = job === "notes" ? "正在生成…" : (job === "transcribe" && !hasSegments ? "正在转写…" : (!hasSegments && canTranscribeToSummarize ? "一键转写并总结" : "生成笔记"));
  $("generate-notes").title = !hasSegments && canTranscribeToSummarize ? "检测到此视频暂无字幕，点击会先自动语音转字幕再生成笔记" : "";
  $("ask-question").lastElementChild.textContent = job === "answer" ? "正在回答…" : "发送问题";
  const onlineStatus = fileDialogOpen && onlineImporting
    ? (onlineCancelling ? "正在取消导入…" : formatOnlineProgress(onlineProgress))
    : "";
  if (onlineSubmitButton) {
    if (onlineStatus) {
      onlineSubmitButton.disabled = true;
      onlineSubmitButton.textContent = onlineStatus;
    } else if (onlineSubmitIdleLabel) {
      onlineSubmitButton.textContent = onlineSubmitIdleLabel;
      onlineSubmitButton.disabled = false;
    }
  }
  const saveState = $("save-state");
  saveState.classList.toggle("is-working", working || fileDialogOpen);
  saveState.lastElementChild.textContent = onlineStatus || (working ? "正在处理" : fileDialogOpen ? "正在打开文件" : (project ? "已保存在本机" : "本地工作区"));
  const notice = notices.get(selectedId);
  const message = $("assistant-notice");
  message.classList.toggle("error", Boolean(notice));
  message.textContent = notice || (configured ? "" : "请在模型设置中配置 API 密钥，即可生成笔记和回答。");
}

function setProjectJob(id, type = null) {
  const wasBusy = jobs.has(id);
  const busy = type !== null;
  if (busy) jobs.set(id, type);
  else jobs.delete(id);
  if (busy !== wasBusy && queueJobs.some(job => job.projectId === id && job.status === "fail")) paintQueue();
}

async function projectJob(id, type, action) {
  // 这里原来直接 return false，等于「点了没反应」，用户完全不知道发生了什么。
  // 同一个项目正在跑别的任务时必须明说。
  if (jobs.has(id)) {
    toast("这个项目正在处理，等当前任务跑完再点。", true);
    return false;
  }
  setProjectJob(id, type);
  renderBusy();
  try {
    const pending = action();
    if (isTrackedQueueJob(type)) renderQueue();
    const project = await pending;
    if (project) {
      if (generationErrors[type]) {
        generationErrors[type].delete(id);
        notices.delete(id);
      }
      storeProject(project);
    }
    return Boolean(project);
  } finally {
    setProjectJob(id);
    renderBusy();
    if (isTrackedQueueJob(type)) renderQueue();
  }
}

async function importFiles(id) {
  if (fileDialogOpen || jobs.has(id)) return;
  fileDialogOpen = true;
  if (id) setProjectJob(id, "import");
  renderBusy();
  try {
    const project = await backend.importFiles(id);
    if (!project) return;
    storeProject(project);
    if (!id) selectProject(project.id);
    toast("已导入文件");
  } catch (error) {
    toast(errorText(error, "导入失败。"), true);
  } finally {
    if (id) setProjectJob(id);
    fileDialogOpen = false;
    renderBusy();
  }
}

async function openDemo() {
  if (fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    const project = await backend.demo();
    storeProject(project);
    selectProject(project.id);
    gotoPage("content");
  } catch (error) {
    toast(errorText(error, "无法打开内置示例。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
}

async function exportProject(format) {
  const project = selected();
  $("export-menu").open = false;
  if (!project || fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    if (await backend.exportFile(project.id, format)) toast("已导出文件");
  } catch (error) {
    toast(errorText(error, "导出失败。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
}

function canDownloadProjectMedia(project) {
  return Boolean(
    project &&
    project.sourceUrl &&
    !project.media &&
    (project.subtitlesOnly || project.sourceType === "online" || project.sourceType === "podcast")
  );
}

function showMediaPlaceholder(title, hint, recovery = false) {
  $("media-placeholder-title").textContent = title;
  $("media-placeholder-hint").textContent = hint;
  $("media-placeholder-actions").hidden = !recovery;
  $("media-download-source").hidden = !(recovery && canDownloadProjectMedia(selected()));
  $("media-placeholder").classList.toggle("media-recovery", recovery);
  $("media-placeholder").hidden = false;
}

function showMediaRecovery(title, reason) {
  showMediaPlaceholder(title, reason + " 已有字幕和笔记仍可使用。", true);
}

function playbackAvailable() {
  return Boolean(selected()?.media) && !mediaUnavailable;
}

async function reportMediaFailure(error) {
  const source = media.getAttribute("src");
  if (!source || mediaUnavailable) return;
  const version = mediaLoadVersion;
  const message = String(error?.message || "");
  const missing = /(?:\b404\b|file.not.found|no such file)/i.test(message);
  const unsupported = error?.name === "NotSupportedError" || /not.supported|no.supported.streams|unsupported.codec/i.test(message);
  const damaged = /corrupt|truncat|invalid.data/i.test(message);
  const network = error?.code === 2 || /network|connection|\b5\d\d\b/i.test(message);
  const formats = ["媒体格式或编码不受支持", "请换用此设备可以播放的视频或音频。"];
  const missingFile = ["找不到媒体文件", "原文件可能已移动、删除或为空。"];
  const failedConnection = ["媒体加载遇到网络问题", "请检查与媒体来源的连接。"];
  const damagedFile = ["媒体文件可能已损坏", "读取到媒体，但解码过程中断。请检查原文件是否完整。"];
  mediaUnavailable = true;
  subtitleTime = media.currentTime || 0;
  setMediaControls(false);
  renderTime();
  if (missing) showMediaRecovery(...missingFile);
  else if (network) showMediaRecovery(...failedConnection);
  else if (damaged || (error?.code === 3 && !unsupported)) showMediaRecovery(...damagedFile);
  else if (unsupported || error?.code === 4) {
    showMediaRecovery(...formats);
    // 找不到文件也可能被播放器归为不支持。检查媒体端点以区分文件缺失和编码问题。
    if (error?.code === 4 && source.startsWith("/media/") && typeof fetch === "function") {
      try {
        const response = await fetch(source, { method: "HEAD" });
        if (version !== mediaLoadVersion || !mediaUnavailable) return;
        if (response.status === 404 || response.status === 410) showMediaRecovery(...missingFile);
        else if (!response.ok) showMediaRecovery("媒体来源不可用", "无法从媒体来源读取文件。");
      } catch {
        if (version === mediaLoadVersion && mediaUnavailable) {
          showMediaRecovery(...failedConnection);
        }
      }
    }
  } else if (error?.code === 1) showMediaRecovery("媒体加载已中断", "播放器没有完成加载。");
  else showMediaRecovery("无法打开媒体", "播放器未能读取文件。");
}

function loadMedia(project, force) {
  const source = project?.media || null;
  if (!force && media.getAttribute("src") === source) return;
  mediaLoadVersion += 1;
  mediaUnavailable = false;
  media.pause();
  if (source) {
    media.src = source;
    showMediaPlaceholder("正在打开媒体", "正在加载视频或音频");
  } else {
    media.removeAttribute("src");
    const downloadable = canDownloadProjectMedia(project);
    showMediaRecovery(
      downloadable ? "仅字幕模式（未下载视频）" : "暂无媒体",
      downloadable ? "此项目保留了原视频链接，可随时按需下载完整视频。" : "此项目没有媒体。"
    );
  }
  media.load();
  setMediaControls(Boolean(source));
  updatePlaybackStatus();
  renderTime();
}

function setMediaControls(enabled) {
  for (const id of ["play-toggle", "stage-play", "volume-toggle", "media-rate", "fullscreen"]) $(id).disabled = !enabled;
  $("stage-play").hidden = !enabled || !media.paused;
  position.disabled = !enabled || !Number.isFinite(media.duration) || media.duration <= 0;
}

function updatePlaybackStatus() {
  const paused = media.paused;
  const button = $("play-toggle");
  button.firstElementChild.firstElementChild.setAttribute("href", paused ? "#i-play" : "#i-pause");
  button.setAttribute("aria-label", paused ? "播放" : "暂停");
  button.title = paused ? "播放" : "暂停";
  $("stage-play").hidden = !paused || $("stage-play").disabled;
}


// 字幕叠加：把当前正在播放的那一句盖在画面上。
// 画面可播放时，切换项目、拖动进度条或播放都会更新字幕。
function syncSubtitleOverlay() {
  const box = $("subtitle-overlay");
  if (!box) return;
  const project = selected();
  if (!playbackAvailable()) {
    if (!box.hidden) { box.hidden = true; box.textContent = ""; box.dataset.text = ""; }
    return;
  }
  const time = media.currentTime;
  const segment = locateCue(project, project.segments, time);
  const text = segment ? String(segment.text || "").trim() : "";
  // 有译文时做中英对照：上面译文、下面原文
  // items 是 { 字幕id: 译文 } 的对象，不是数组
  const items = project.translation?.items;
  const translated = (items && segment && typeof items === "object")
    ? String(items[segment.id] || "").trim()
    : "";
  const key = translated + "\u0001" + text;
  if (box.dataset.text === key) return;
  box.dataset.text = key;
  // 译文和原文去掉空白后相同，说明是同一种语言，没必要显示两行
  const bare = (v) => String(v || "").replace(/\s+/g, "");
  const showBoth = !!translated && bare(translated) !== bare(text);
  if (showBoth) {
    box.innerHTML = "";
    const cn = document.createElement("div");
    cn.className = "subtitle-cn";
    cn.textContent = translated;
    const raw = document.createElement("div");
    raw.className = "subtitle-raw";
    raw.textContent = text;
    box.append(cn, raw);
    box.hidden = false;
  } else {
    box.textContent = text;
    box.hidden = !text;
  }
}


// 画面文字译文：拉一次、缓存到项目上，播放时按时间显示。
const visionCache = new Map();

function renderVisionLine() {
  const box = $("vision-line");
  if (!box) return;
  const project = selected();
  if (!playbackAvailable()) { box.hidden = true; box.dataset.text = ""; return; }
  const list = visionCache.get(project.id) || project.visionSubs || null;
  if (!list || !list.length) { box.hidden = true; return; }
  const t = media.currentTime;
  const hit = list.find((item) => item.start <= t && t < item.end);
  const text = hit ? hit.text : "";
  if (box.dataset.text === text) return;
  box.dataset.text = text;
  box.textContent = text;
  box.hidden = !text;
}

async function loadVisionSubtitles(force = false) {
  const project = selected();
  if (!project || !project.media) { toast("请先导入视频。", true); return; }
  if (!force && visionCache.has(project.id)) { renderVisionLine(); return; }
  if (!force && Array.isArray(project.visionSubs) && project.visionSubs.length) {
    visionCache.set(project.id, project.visionSubs);
    renderVisionLine();
    toast("已载入之前翻译好的 " + project.visionSubs.length + " 段画面译文");
    return;
  }
  const button = $("vision-translate");
  if (button) button.disabled = true;
  toast("正在翻译画面文字，可能要几分钟…");
  try {
    const duration = Number.isFinite(media.duration) ? media.duration : 0;
    const result = await window.desk.translateVision(project.id, { duration, interval: 30 });
    const segmentCount = result?.segments?.length || 0;
    const failedFrames = result?.failedFrames || 0;
    if (Array.isArray(result?.segments) && (segmentCount || result.failedFrames === 0)) {
      visionCache.set(project.id, result.segments);
    }
    const failedFrameMessage = `${failedFrames} 张画面识别失败`;
    if (failedFrames && !segmentCount) {
      toast(`${failedFrameMessage}，未生成新译文。`, true);
    } else {
      toast(`画面文字已翻译并保存：${segmentCount} 段（${result?.uniqueFrames || 0} 次识别，${failedFrameMessage}）`);
    }
    renderVisionLine();
  } catch (error) {
    toast(error?.message || "画面翻译失败。", true);
  } finally {
    if (button) button.disabled = false;
  }
}

function renderTime() {
  const time = playbackAvailable() ? media.currentTime : subtitleTime;
  const duration = Number.isFinite(media.duration) ? media.duration : 0;
  const timeDisplay = $("media-time");
  timeDisplay.firstChild.nodeValue = clockText(time) + " ";
  timeDisplay.lastElementChild.textContent = "/ " + clockText(duration);
  position.max = duration || 1;
  position.value = Math.min(time, duration);
  position.setAttribute("aria-valuetext", clockText(time));
  position.style.setProperty("--progress", (duration ? time / duration * 100 : 0) + "%");
  renderActiveSegment();
  syncSubtitleOverlay();
}

async function togglePlayback() {
  if ($("play-toggle").disabled) return;
  if (!media.paused) {
    media.pause();
    return;
  }
  const version = mediaLoadVersion;
  try {
    await media.play();
  } catch (error) {
    if (version !== mediaLoadVersion) return;
    if (media.error || error.name === "NotSupportedError") reportMediaFailure(media.error || error);
    else if (error.name !== "AbortError") toast(errorText(error, "无法开始播放。"), true);
  }
}

// 字幕列表的翻页条。和字幕工作室的翻页是一套思路：长项目不要一口气铺满。
function segmentPager(pages, total, from, count) {
  const bar = element("div", "segment-pager");
  const prev = element("button", "button secondary", "上一页");
  prev.type = "button";
  prev.disabled = segmentPage === 0;
  prev.addEventListener("click", () => {
    segmentPage = Math.max(0, segmentPage - 1);
    segmentPageLocked = true;
    renderSegments();
  });
  const next = element("button", "button secondary", "下一页");
  next.type = "button";
  next.disabled = segmentPage >= pages - 1;
  next.addEventListener("click", () => {
    segmentPage = Math.min(pages - 1, segmentPage + 1);
    segmentPageLocked = true;
    renderSegments();
  });
  bar.append(
    prev,
    element("span", "segment-pager-text", "第 " + (segmentPage + 1) + "/" + pages + " 页 · 本页第 " + (from + 1) + "–" + (from + count) + " 条，共 " + total + " 条"),
    next
  );
  return bar;
}

// 当前这页找不到某句时（播放追到别页、或搜索命中在别页），把列表翻到那一页。
// 只在「确实不在本页」时翻，否则两页来回跳会变成死循环。
function gotoSegmentIndex(index) {
  if (!Number.isInteger(index) || index < 0 || index >= segmentShowing.length) return false;
  const page = Math.floor(index / SEGMENT_PAGE_SIZE);
  if (page === segmentPage) return false;
  segmentPage = page;
  // 这条路是「跟着播放走」，不是用户手动翻页，所以不解锁就互相打架了。
  segmentPageLocked = false;
  renderSegments();
  return true;
}

function seekTo(time) {
  if (playbackAvailable()) {
    const duration = Number.isFinite(media.duration) ? media.duration : Infinity;
    media.currentTime = Math.min(time, duration);
  } else {
    subtitleTime = time;
  }
  renderTime();
}

function revealRow(id = activeSegmentId) {
  const row = segmentRows.get(id);
  if (!row) return;
  const bounds = segmentsElement.getBoundingClientRect();
  const rowBounds = row.getBoundingClientRect();
  if (rowBounds.top < bounds.top) segmentsElement.scrollTop -= bounds.top - rowBounds.top;
  if (rowBounds.bottom > bounds.bottom) segmentsElement.scrollTop += rowBounds.bottom - bounds.bottom;
}

function renderActiveSegment() {
  renderVisionLine();
  const project = selected();
  if (!project) return;
  const time = playbackAvailable() ? media.currentTime : subtitleTime;
  const active = locateCue(project, project.segments, time)?.id ?? null;
  if (activeSegmentId === active) {
    // 同一句：菜单重建过 DOM 也可能丢了高亮，这里补一次就好。
    // 关键是不要再"跟着播放翻天"——否则用户手动翻页会被立刻拽回播放位置那一页。
    segmentRows.get(active)?.classList.add("active");
    segmentRows.get(active)?.firstElementChild?.setAttribute("aria-current", "true");
    return;
  }
  segmentRows.get(activeSegmentId)?.classList.remove("active");
  segmentRows.get(activeSegmentId)?.firstElementChild?.removeAttribute("aria-current");
  activeSegmentId = active;
  // 分页之后，正在播放的这一句可能不在当前页：跟着播放翻页，否则高亮永远看不见。
  // 用户手动翻过页就不跟（segmentPageLocked），别把手动翻页打回去。
  if (active && followsPlayback && !segmentPageLocked && !search.value.trim() && !markedOnly && !segmentRows.has(active)) {
    const index = segmentShowing.findIndex(segment => segment.id === active);
    if (gotoSegmentIndex(index)) return;
  }
  segmentRows.get(active)?.classList.add("active");
  segmentRows.get(active)?.firstElementChild?.setAttribute("aria-current", "true");
  if (followsPlayback && !search.value.trim() && !markedOnly) revealRow();
}

function highlightTerms(node, content, expression) {
  if (!expression) {
    node.textContent = content;
    return;
  }
  let cursor = 0;
  for (const match of content.matchAll(expression)) {
    node.append(document.createTextNode(content.slice(cursor, match.index)), element("mark", "", match[0]));
    cursor = match.index + match[0].length;
  }
  node.append(document.createTextNode(content.slice(cursor)));
}

// 多面板布局：左栏 / 右栏 / 顶条各自可关，选择存在本机，下次打开还是这个布局。
// 「沉浸」= 三个一起收起的快捷方式，Esc 退出时恢复进来之前的布局。
const LAYOUT_DEFAULT = { sidebar: true, assistant: true, header: true };
const LAYOUT_CLASSES = { sidebar: "hide-sidebar", assistant: "hide-assistant", header: "hide-header" };
let layout = { ...LAYOUT_DEFAULT };
let layoutBeforeImmersive = null;

function readLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem("pianke-layout") || "null");
    // 三栏全关是个没用的坏状态（旧版本撞名 bug 会写进这种值），读到就直接用默认布局。
    if (raw && raw.sidebar === false && raw.assistant === false && raw.header === false) {
      return { ...LAYOUT_DEFAULT };
    }
    if (raw && typeof raw === "object") {
      const next = { ...LAYOUT_DEFAULT };
      for (const key of Object.keys(LAYOUT_DEFAULT)) if (typeof raw[key] === "boolean") next[key] = raw[key];
      return next;
    }
  } catch {
    // 读不出来就用默认布局，不影响使用。
  }
  return { ...LAYOUT_DEFAULT };
}

function syncLayoutMenu() {
  for (const [key, id] of [["sidebar", "layout-sidebar"], ["assistant", "layout-assistant"], ["header", "layout-header"]]) {
    const box = $(id);
    if (box) box.checked = layout[key];
  }
}

function applyLayout(remember = true) {
  for (const [key, className] of Object.entries(LAYOUT_CLASSES)) {
    document.body.classList.toggle(className, !layout[key]);
  }
  if (remember) {
    try { localStorage.setItem("pianke-layout", JSON.stringify(layout)); } catch { /* storage may be blocked */ }
  }
  syncLayoutMenu();
}

function setImmersive(on) {
  const next = Boolean(on);
  document.body.classList.toggle("immersive", next);
  if (next) {
    if (!layoutBeforeImmersive) layoutBeforeImmersive = { ...layout };
    layout = { sidebar: false, assistant: false, header: false };
    applyLayout(false);
  } else {
    layout = layoutBeforeImmersive || readLayout();
    layoutBeforeImmersive = null;
    applyLayout(true);
  }
  const button = $("immersive");
  button.setAttribute("aria-pressed", String(next));
  button.title = next ? "退出沉浸布局（Esc）" : "沉浸布局（隐藏两侧）";
}

$("immersive").addEventListener("click", () => setImmersive(!document.body.classList.contains("immersive")));
for (const [key, id] of [["sidebar", "layout-sidebar"], ["assistant", "layout-assistant"], ["header", "layout-header"]]) {
  $(id).addEventListener("change", () => {
    layout = { ...layout, [key]: $(id).checked };
    // 单独动面板就退出「沉浸」，免得 Esc 把用户刚改的布局一起吞掉。
    document.body.classList.remove("immersive");
    $("immersive").setAttribute("aria-pressed", "false");
    layoutBeforeImmersive = null;
    applyLayout(true);
  });
}
$("layout-reset").addEventListener("click", () => {
  layout = { ...LAYOUT_DEFAULT };
  document.body.classList.remove("immersive");
  $("immersive").setAttribute("aria-pressed", "false");
  layoutBeforeImmersive = null;
  applyLayout(true);
  toast("已恢复默认布局");
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && document.body.classList.contains("immersive")) setImmersive(false);
});

$("toolbar-collection").addEventListener("click", () => $("assign-collections").click());
$("download-note").addEventListener("click", async () => {
  const project = selected();
  if (!project?.notes?.text) { toast("先生成笔记再下载。", true); return; }
  try {
    const saved = await backend.saveText({ text: "# " + project.title + "\n\n" + project.notes.text + "\n", name: project.title + "-笔记" });
    if (saved) toast("笔记已存为 Markdown");
  } catch (error) { toast(errorText(error, "下载失败。"), true); }
});
$("share-note").addEventListener("click", async () => {
  const project = selected();
  const text = project?.notes?.text;
  if (!text) { toast("先生成笔记再分享。", true); return; }
  try {
    await navigator.clipboard.writeText("# " + project.title + "\n\n" + text);
    toast("笔记已复制，可直接粘贴分享");
  } catch { toast("复制失败，请用「复制」按钮。", true); }
});

$("jump-script").addEventListener("click", () => {
  const heading = $("transcript-heading");
  if (!heading) { toast("当前未加载字幕区域。", true); return; }
  heading.scrollIntoView({ block: "start", behavior: "smooth" });
  flashElement(heading);
  toast("已定位到字幕原文");
});
$("make-visual").addEventListener("click", () => previewVisual("infographic"));

$("capture-open").addEventListener("click", async () => {
  try { await backend.openCapture(); }
  catch (error) { toast(errorText(error, "无法打开闪念录音。"), true); }
});

async function refreshPptxStatus() {
  try {
    const status = await backend.pptxStatus();
    const button = $("feature-ppt");
    button.disabled = false;
    button.dataset.pptxReady = status.ready ? "1" : "0";
    button.classList.toggle("is-unavailable", !status.ready);
    button.title = status.ready ? "把每页截图和讲稿导出成 PPTX" : "还没有 PPTX 环境（python-pptx），点击查看说明";
  } catch { /* keep default state */ }
}

$("feature-anim").addEventListener("click", async () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  if (fileDialogOpen) { toast("正在导出其他文件，请稍候。", true); return; }
  const button = $("feature-anim");
  fileDialogOpen = true;
  button.classList.add("is-loading");
  renderBusy();
  toast("正在合成一图小动画并准备保存…");
  try {
    const result = await backend.exportAnim(project.id);
    if (result) toast("小动画已导出：" + result.seconds + " 秒");
  } catch (error) {
    toast(errorText(error, "小动画导出失败。"), true);
  } finally {
    button.classList.remove("is-loading");
    fileDialogOpen = false;
    renderBusy();
  }
});

$("feature-infographic").addEventListener("click", async () => {
  const project = selected();
  if (!project) { toast("请先选择一个项目。", true); return; }
  if (fileDialogOpen) { toast("正在导出其他文件，请稍候。", true); return; }
  const button = $("feature-infographic");
  fileDialogOpen = true;
  button.classList.add("is-loading");
  renderBusy();
  toast("正在生成「一图胜千言」长图…");
  try {
    if (await backend.exportInfographic(project.id)) toast("一图胜千言已导出");
  } catch (error) {
    toast(errorText(error, "长图导出失败。"), true);
  } finally {
    button.classList.remove("is-loading");
    fileDialogOpen = false;
    renderBusy();
  }
});

$("feature-chart").addEventListener("click", async () => {
  previewVisual("chart");
  const project = selected();
  if (!project) { toast("请先选择一个项目。", true); return; }
  if (fileDialogOpen) { toast("正在导出其他文件，请稍候。", true); return; }
  const button = $("feature-chart");
  fileDialogOpen = true;
  button.classList.add("is-loading");
  renderBusy();
  try {
    if (await backend.exportChart(project.id)) toast("时间轴图表已导出");
  } catch (error) {
    toast(errorText(error, "图表导出失败。"), true);
  } finally {
    button.classList.remove("is-loading");
    fileDialogOpen = false;
    renderBusy();
  }
});

$("feature-ppt").addEventListener("click", async () => {
  const button = $("feature-ppt");
  if (button.dataset.pptxReady === "0") {
    toast("当前本机未检测到 python-pptx 环境，暂无法导出 PPTX。", true);
    return;
  }
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  if (fileDialogOpen) { toast("正在导出其他文件，请稍候。", true); return; }
  fileDialogOpen = true;
  button.classList.add("is-loading");
  renderBusy();
  toast("正在提取幻灯片并导出 PPTX…");
  try {
    const result = await backend.exportPptx(project.id);
    if (result) toast("PPT 已导出：" + result.slides + " 页");
  } catch (error) {
    toast(errorText(error, "PPT 导出失败。"), true);
  } finally {
    button.classList.remove("is-loading");
    fileDialogOpen = false;
    renderBusy();
  }
});

let lastQualityKey = "";

async function renderQuality() {
  const project = selected();
  const chip = $("subtitle-quality");
  if (!project || !project.segments.length || !project.media || !Number.isFinite(media.duration) || media.duration <= 0) {
    lastQualityKey = "";
    chip.hidden = true;
    return;
  }
  const id = project.id;
  const key = id + ":" + project.segments.length + ":" + Math.round(media.duration);
  if (key === lastQualityKey) return;
  lastQualityKey = key;
  try {
    const result = await backend.subtitleCoverage(id, media.duration);
    if (selectedId !== id) return;
    chip.textContent = result.warning || "";
    chip.hidden = !result.warning;
  } catch {
    lastQualityKey = "";
    chip.hidden = true;
  }
}

// 目录·章节：真列表，点一条就跳。没有章节时用字幕时间点兜底。
function chapterRows(project) {
  const chapters = Array.isArray(project?.learning?.chapters) ? project.learning.chapters : [];
  if (chapters.length) {
    const byId = new Map((project.segments || []).map(segment => [segment.id, segment]));
    return chapters.map((chapter, index) => {
      const cited = (chapter.citations || []).map(id => byId.get(id)).filter(Boolean);
      const start = cited.length ? Math.min(...cited.map(segment => segment.start)) : 0;
      return { index: index + 1, title: chapter.title, start, summary: chapter.summary || "" };
    });
  }
  return (project?.segments || []).slice(0, 200).map((segment, index) => ({
    index: index + 1, title: (segment.text || "").slice(0, 40), start: segment.start, summary: ""
  }));
}

function renderChapters(project) {
  const host = $("chapter-list");
  if (!host) return;
  const rows = chapterRows(project);
  $("chapter-count").textContent = String(rows.length);
  if (!rows.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有章节。点「章节」生成，或先导入带字幕的视频。"));
    return;
  }
  host.replaceChildren(...rows.map(row => {
    const item = element("button", "chapter-item");
    item.type = "button";
    item.title = row.title;
    item.append(
      element("span", "chapter-index", String(row.index)),
      element("span", "chapter-title", row.title || "（无标题）"),
      element("span", "chapter-time", clockText(row.start))
    );
    item.addEventListener("click", () => {
      seekTo(row.start);
      host.hidden = true;
      $("chapter-toggle").setAttribute("aria-expanded", "false");
    });
    return item;
  }));
}

$("chapter-toggle").addEventListener("click", () => {
  const host = $("chapter-list");
  const open = host.hidden;
  host.hidden = !open;
  $("chapter-toggle").setAttribute("aria-expanded", String(open));
  if (open) renderChapters(selected());
});

// 一图胜千言 / 动态图表：先在面板里看，再决定要不要导出。
async function previewVisual(kind) {
  const project = selected();
  if (!project) return;
  const host = $("visual-preview");
  host.hidden = false;
  host.replaceChildren(element("p", "panel-hint", "正在生成预览…"));
  try {
    const result = await backend.visualPreview(project.id);
    if (kind === "chart") {
      const frame = element("img", "visual-image");
      frame.alt = "章节时间轴";
      frame.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(result.chart);
      host.replaceChildren(frame);
    } else {
      const frame = element("iframe", "visual-frame");
      frame.setAttribute("sandbox", "");
      frame.srcdoc = result.infographic;
      host.replaceChildren(frame);
    }
    const hint = element("p", "panel-hint", kind === "chart" ? "点「动态图表」可导出 SVG" : "点「一图胜千言」可导出 HTML");
    host.append(hint);
  } catch (error) {
    host.replaceChildren(element("p", "panel-hint", errorText(error, "预览失败，先生成笔记或字幕。")));
  }
}

function renderChapterCount(project) {
  const count = Array.isArray(project?.learning?.chapters) && project.learning.chapters.length
    ? project.learning.chapters.length
    : (project?.segments?.length || 0);
  const chip = $("chapter-count");
  if (chip) chip.textContent = String(count);
}

// Rebuild the cue index on every render to handle in-place changes.
function buildCueIndex(project) {
  try {
    const builder = window.PiankeCueIndex;
    const index = builder && project && Array.isArray(project.segments) ? builder.build(project.segments) : null;
    Object.defineProperty(project || {}, '__cueIndex', { value: index, writable: true, configurable: true, enumerable: false });
    return index;
  } catch (_) { return null; }
}

// Locate a cue with the index, falling back to a linear scan.
function locateCue(project, cues, t) {
  if (!project || !Array.isArray(cues) || !cues.length) return null;
  const index = cues === project.segments ? project.__cueIndex : null;
  if (index) {
    try { return index.locate(t); } catch (_) { /* Fall back to linear scan. */ }
  }
  // 兜底：索引不可用时退回线性扫描（坏条目直接跳过，不炸播放）。
  return cues.find(item => item && item.start <= t && t < item.end) || null;
}

let visibleSegmentById = new Map();
segmentsElement.addEventListener("click", (event) => {
  const control = event.target.closest("[data-row-role]");
  if (!control || !segmentsElement.contains(control)) return;
  const row = control.closest(".segment");
  const segId = row?.dataset?.segment;
  if (!segId) return;
  const segment = visibleSegmentById.get(segId);
  if (!segment) return;
  const role = control.dataset.rowRole;
  if (role === "jump") seekTo(segment.start);
  else if (role === "edit") editSegment(segment.id);
  else if (role === "mark") {
    const project = selected();
    if (project) toggleMark(project.id, segment.id);
  }
});

function renderSegments() {
  const project = selected();
  buildCueIndex(project);
  if (!project) return;
  const term = search.value.trim();
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expression = term ? new RegExp(escaped, "giu") : null;
  const lowered = term.toLocaleLowerCase();
  const showing = project.segments.filter((segment) => {
    const translated = project.translation?.items?.[segment.id] || "";
    return (!markedOnly || segment.marked) && (!term || segment.text.toLocaleLowerCase().includes(lowered) || translated.toLocaleLowerCase().includes(lowered));
  });
  segmentShowing = showing;
  $("segment-count").textContent = (showing.length === project.segments.length ? showing.length : showing.length + " / " + project.segments.length) + " 条";
  $("filter-all").setAttribute("aria-pressed", String(!markedOnly));
  $("filter-marked").setAttribute("aria-pressed", String(markedOnly));
  const focused = segmentsElement.contains(document.activeElement) ? document.activeElement : null;
  const focusedId = focused?.closest(".segment")?.dataset.segment;
  const focusRole = focused?.dataset.rowRole;
  const fragment = document.createDocumentFragment();
  segmentRows = new Map();
  visibleSegmentById = new Map();
  // 只渲染当前这一页：1673 句的字幕全量建 DOM 会建出上万个节点，
  // 渲染进程会被系统当内存黑洞杀掉（这正是长视频生成时"窗口直接没了"的来源之一）。
  const pages = Math.max(1, Math.ceil(showing.length / SEGMENT_PAGE_SIZE));
  if (segmentPage > pages - 1) segmentPage = pages - 1;
  if (segmentPage < 0) segmentPage = 0;
  const from = segmentPage * SEGMENT_PAGE_SIZE;
  const visible = showing.slice(from, from + SEGMENT_PAGE_SIZE);
  if (pages > 1) fragment.append(segmentPager(pages, showing.length, from, visible.length));
  if (!showing.length) {
    const message = project.segments.length
      ? "没有符合条件的字幕"
      : (project.media
        ? "当前视频暂无字幕，可点击上方「语音转字幕」或右侧「一键语音转写并总结」。"
        : "导入 SRT 或 VTT 字幕后，可搜索、编辑和校时。");
    fragment.append(element("p", "segment-empty", message));
  }
  for (const segment of visible) {
    visibleSegmentById.set(segment.id, segment);
    const row = element("div", "segment");
    row.dataset.segment = segment.id;
    const jump = element("button", "segment-main");
    jump.type = "button";
    jump.dataset.rowRole = "jump";
    jump.title = "跳转到 " + clockText(segment.start, true);
    const content = element("span", "segment-text");
    highlightTerms(content, segment.text, expression);
    const translated = project.translation?.items?.[segment.id];
    if (translated) content.append(element("span", "translation-text", translated));
    jump.append(element("span", "segment-time", clockText(segment.start)), content);
    const edit = iconButton("edit", "编辑字幕");
    edit.dataset.edit = "";
    edit.dataset.rowRole = "edit";
    const mark = iconButton("mark", segment.marked ? "取消标记" : "标记字幕");
    mark.dataset.edit = "";
    mark.dataset.rowRole = "mark";
    mark.setAttribute("aria-pressed", String(segment.marked));
    mark.classList.toggle("marked", segment.marked);
    row.append(jump, edit, mark);
    segmentRows.set(segment.id, row);
    fragment.append(row);
  }
  segmentsElement.replaceChildren(fragment);
  // 不在这里清 activeSegmentId：清了就等于「每次重渲染都当成换了句」，
  // 于是 renderActiveSegment 会把列表翻回播放位置那一页，手动翻页白点了。
  // 真正换项目时 selectProject 会清。
  renderActiveSegment();
  renderQuality();
  if (focusedId && focusRole) {
    const row = segmentRows.get(focusedId);
    row?.querySelector('[data-row-role="' + focusRole + '"]')?.focus({ preventScroll: true });
  }
}

// Highlights are the marked subtitles: the quickest path back into a video.
function renderHighlights(project) {
  const host = $("highlights");
  if (!host) return;
  const marked = (project.segments || []).filter(segment => segment && segment.marked);
  if (!marked.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有高光。点字幕右侧的「标记」按钮，把关键句收进这里。"));
    return;
  }
  const rows = marked.map(segment => {
    const row = element("article", "annotation-row");
    const time = element("button", "text-button", clockText(segment.start));
    time.type = "button";
    time.title = "跳到 " + clockText(segment.start, true);
    time.addEventListener("click", () => seekTo(segment.start));
    const body = element("p", "", segment.text);
    const remove = element("button", "text-button", "取消标记");
    remove.type = "button";
    remove.addEventListener("click", () => toggleMark(project.id, segment.id));
    row.append(time, body, remove);
    return row;
  });
  host.replaceChildren(...rows);
}

function selectCenterTab(name) {
  const chat = name === "chat";
  const highlights = name === "highlights";
  const annotations = name === "annotations";
  $("qa-tab").setAttribute("aria-selected", String(chat));
  $("tab-highlights").setAttribute("aria-selected", String(highlights));
  $("tab-annotations").setAttribute("aria-selected", String(annotations));
  $("chat-panel").hidden = !chat;
  $("highlights-panel").hidden = !highlights;
  $("annotations-panel").hidden = !annotations;
  $("add-annotation").hidden = !annotations;
}

$("qa-tab").addEventListener("click", () => {
  selectCenterTab("chat");
  $("qa-question").focus();
});

$("tab-highlights").addEventListener("click", () => selectCenterTab("highlights"));
$("tab-annotations").addEventListener("click", () => selectCenterTab("annotations"));
selectCenterTab("highlights");

async function toggleMark(id, segmentId) {
  const project = projects.get(id);
  const segments = project.segments.map((segment) => segment.id === segmentId ? { ...segment, marked: !segment.marked } : segment);
  try {
    const updated = await projectJob(id, "edit", () => backend.update(id, { segments }));
    if (updated && projects.get(id)) renderHighlights(projects.get(id));
  } catch (error) {
    toast(errorText(error, "无法保存标记。"), true);
  }
}

function openEdit(heading, fields, action, label = "保存") {
  $("edit-heading").textContent = heading;
  $("edit-fields").replaceChildren(...fields);
  $("apply-edit").textContent = label;
  $("apply-edit").disabled = false;
  $("edit-error").textContent = "";
  editAction = action;
  if (!editDialog.open) editDialog.showModal();
  $("edit-fields").querySelector("input, textarea")?.focus();
}

function editField(label, initial, options = {}) {
  const field = element("label", "", label);
  const input = element(options.multiline ? "textarea" : "input");
  Object.assign(input, { value: initial, required: true }, options.properties);
  field.append(input);
  return { field, input };
}

function renderAnnotations(project) {
  const rows = [];
  for (const note of project.annotations || []) {
    const row = element("article", "annotation-row");
    const time = element("button", "text-button", clockText(note.time));
    time.type = "button";
    time.addEventListener("click", () => seekTo(note.time));
    const body = element("p", "", note.text);
    if (note.audioPath) {
      const player = element("audio", "annotation-audio");
      player.controls = true;
      player.preload = "none";
      player.src = mediaSrc("captures/" + note.id);
      body.append(player);
    }
    if (note.frameId) {
      const image = element("img", "annotation-image");
      image.src = mediaSrc("frames/" + note.frameId);
      image.alt = "笔记对应的视频画面";
      body.prepend(image);
    }
    const edit = iconButton("edit", "编辑笔记", () => editAnnotation(note));
    edit.dataset.annotationAction = "edit";
    const remove = element("button", "text-button", "删除");
    remove.type = "button";
    remove.dataset.annotationAction = "delete";
    remove.disabled = jobs.has(project.id);
    remove.addEventListener("click", async () => {
      try { await projectJob(project.id, "edit", () => backend.annotation(project.id, { action: "delete", noteId: note.id })); }
      catch (error) { toast(errorText(error, "无法删除笔记。"), true); }
    });
    row.append(time, body, edit, remove);
    rows.push(row);
  }
  if (!rows.length) rows.push(element("p", "annotation-empty", "在播放时记录想法，点击时间可回到对应画面。"));
  $("annotations").replaceChildren(...rows);
}

function editAnnotation(note = null) {
  const project = selected();
  if (!project) return;
  const time = note?.time ?? (playbackAvailable() ? media.currentTime : subtitleTime);
  const field = editField("笔记内容", note?.text ?? "", { multiline: true, properties: { rows: 4, maxLength: 50000 } });
  const hint = element("p", "", "对应时间 " + clockText(time, true));
  const captureLabel = element("label", "frame-question");
  const capture = element("input");
  capture.type = "checkbox";
  capture.disabled = !playbackAvailable();
  captureLabel.append(capture, document.createTextNode(" 保存对应画面"));
  openEdit(note ? "编辑时间笔记" : "添加时间笔记", [field.field, hint, captureLabel], () =>
    projectJob(project.id, "edit", () => backend.annotation(project.id, { noteId: note?.id, time, text: field.input.value, capture: capture.checked })));
}

function podcastTurns() {
  return [...$("podcast-turns").querySelectorAll(".podcast-turn")].map(row => ({
    speaker: row.querySelector("select").value, text: row.querySelector("textarea").value
  }));
}

function completePodcastDraft(turns) {
  return Boolean(turns?.length && turns.every(turn => turn.text.trim() && turn.text.length <= 10000));
}

function updatePodcastActions(project, working) {
  const draft = podcastDrafts.get(project?.id);
  const ready = draft ? completePodcastDraft(draft) : Boolean(project?.podcast?.turns?.length);
  $("podcast-save").disabled = working || !ready;
  $("podcast-export").disabled = working || !ready;
}

function renderPodcast(project) {
  const player = $("podcast-audio");
  const label = $("podcast-audio-label");
  player.hidden = !project.podcastAudio;
  label.hidden = !project.podcastAudio;
  const audioLabel = project.podcastAudioStale ? "上次生成的音频（讲稿已更改）" : "双人音频";
  label.textContent = audioLabel + (project.podcastAudioSharedVoice ? " · A / B 使用同一中文音色，语速不同" : "");
  if (player.getAttribute("src") !== (project.podcastAudio || null)) {
    if (project.podcastAudio) player.src = project.podcastAudio;
    else { player.removeAttribute("src"); player.load(); }
  }
  const turns = podcastDrafts.get(project.id) ?? project.podcast?.turns ?? [
    { speaker: "A", text: "" }, { speaker: "B", text: "" }
  ];
  const rows = turns.map(turn => {
    const row = element("div", "production-page podcast-turn");
    const speaker = element("select");
    for (const [value, label] of [["A", "讲解者 A"], ["B", "讲解者 B"]]) {
      const option = element("option", "", label);
      option.value = value;
      speaker.append(option);
    }
    speaker.value = turn.speaker;
    speaker.setAttribute("aria-label", "讲解者");
    const text = element("textarea");
    text.rows = 3;
    text.value = turn.text;
    text.setAttribute("aria-label", "讲稿内容");
    row.append(speaker, text);
    for (const input of [speaker, text]) input.addEventListener("input", () => {
      podcastDrafts.set(project.id, podcastTurns());
      updatePodcastActions(project, jobs.has(project.id));
    });
    return row;
  });
  $("podcast-turns").replaceChildren(...rows);
}

async function podcastAction(action) {
  const project = selected();
  if (!project) return;
  if (jobs.has(project.id)) { toast("这个项目正在处理，等当前任务跑完再点。", true); return; }
  const turns = podcastTurns();
  const voice = $("podcast-voice").value;
  setProjectJob(project.id, "podcast");
  renderBusy();
  try {
    let savedDraft = false;
    if (podcastDrafts.has(project.id) && completePodcastDraft(turns)) {
      const saved = await backend.savePodcast(project.id, turns);
      podcastDrafts.delete(project.id);
      storeProject(saved);
      savedDraft = true;
    }
    if (action === "create") {
      const result = await backend.createPodcast(project.id);
      podcastDrafts.delete(project.id);
      storeProject(result);
      toast("双人讲稿已生成");
    } else if (action === "save") {
      if (!savedDraft) {
        const result = await backend.savePodcast(project.id, turns);
        podcastDrafts.delete(project.id);
        storeProject(result);
      }
      toast("双人讲稿已保存");
    } else {
      setProjectJob(project.id, "podcast-export");
      renderBusy();
      const result = await backend.exportPodcast(project.id, voice);
      if (result) {
        storeProject(result);
        toast(result.podcastAudioSharedVoice ? "双人音频已保存。A 和 B 使用同一中文音色，语速不同。" : "双人音频已保存");
      }
    }
  } catch (error) { toast(errorText(error, "双人讲解处理失败。"), true); }
  finally { setProjectJob(project.id); renderBusy(); }
}

$("podcast-create").addEventListener("click", () => podcastAction("create"));
$("podcast-save").addEventListener("click", () => podcastAction("save"));
$("podcast-export").addEventListener("click", () => podcastAction("export"));
$("podcast-voice").addEventListener("change", () => {
  $("podcast-voice-hint").hidden = $("podcast-voice").value !== "windows";
});
$("podcast-cancel").addEventListener("click", () => {
  if (selectedId) backend.cancelPodcast(selectedId).catch(error => toast(errorText(error, "无法停止合成。"), true));
});

function readTime(input) {
  const raw = input.value.trim().replace(",", ".");
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (!/^(?:\d+:)?[0-5]?\d:[0-5]?\d(?:\.\d+)?$/.test(raw)) return NaN;
  return raw.split(":").reduce((total, component) => total * 60 + Number(component), 0);
}

function renameProject() {
  const project = selected();
  if (!project) return;
  const { field, input } = editField("项目名称", project.title, { properties: { maxLength: 300 } });
  openEdit("重命名项目", [field], () => {
    const title = input.value.trim();
    if (!title) throw new Error("请输入项目名称。");
    return projectJob(project.id, "edit", () => backend.update(project.id, { title }));
  });
  input.select();
}

function editSegment(segmentId) {
  const project = selected();
  const segment = project?.segments.find((item) => item.id === segmentId);
  if (!segment) return;
  const startField = editField("开始时间", clockText(segment.start, true));
  const endField = editField("结束时间", clockText(segment.end, true));
  const bodyField = editField("字幕文字", segment.text, { multiline: true, properties: { rows: 4, maxLength: 50000 } });
  const times = element("div", "time-fields");
  times.append(startField.field, endField.field);
  const hint = element("p", "", "可输入时间码（00:01:23.450）或秒数（83.450）。");
  openEdit("编辑字幕", [times, bodyField.field, hint], () => {
    const start = readTime(startField.input);
    const end = readTime(endField.input);
    const text = bodyField.input.value.trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("请填写有效时间，结束时间需晚于开始时间。");
    if (!text) throw new Error("请输入字幕文字。");
    const segments = projects.get(project.id).segments.map((item) => item.id === segmentId ? { ...item, start, end, text } : item);
    segments.sort((left, right) => left.start - right.start);
    return projectJob(project.id, "edit", () => backend.update(project.id, { segments }));
  });
}

function offsetSubtitles() {
  const project = selected();
  if (!project?.segments.length) return;
  const { field, input } = editField("偏移秒数", "", { properties: { type: "number", step: "0.001", placeholder: "-0.500" } });
  const hint = element("p", "", "正数让字幕延后，负数让字幕提前。偏移会应用到本项目的所有字幕。");
  openEdit("整体校时", [field, hint], () => {
    const shift = input.valueAsNumber;
    if (!Number.isFinite(shift)) throw new Error("请输入有效秒数。");
    const shifted = (time) => Math.round((time + shift) * 1000) / 1000;
    const segments = projects.get(project.id).segments.map((segment) => {
      return { ...segment, start: shifted(segment.start), end: shifted(segment.end) };
    });
    if (segments.some((segment) => segment.start < 0)) throw new Error("偏移后有字幕早于 00:00。请减小提前的时间。");
    return projectJob(project.id, "edit", () => backend.update(project.id, { segments }));
  }, "应用偏移");
}

editDialog.setAttribute("aria-labelledby", "edit-heading");
for (const button of editDialog.querySelectorAll("[data-close-dialog]")) {
  button.addEventListener("click", () => editDialog.close());
}
$("edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!editAction) return;
  const currentAction = editAction;
  const submit = $("apply-edit");
  submit.disabled = true;
  $("edit-error").textContent = "";
  try {
    if (await currentAction() && editAction === currentAction) editDialog.close();
  } catch (error) {
    if (editAction === currentAction) $("edit-error").textContent = errorText(error, "无法保存修改。");
  } finally {
    if (editAction === currentAction) submit.disabled = false;
  }
});

function resultPlaceholder(kind, project = null) {
  const block = element("div", "result-empty");
  const badge = element("span", "result-empty-icon");
  badge.append(icon(kind === "notes" ? "text" : "spark"));
  if (kind === "notes" && project && !project.segments?.length && project.media) {
    block.append(
      badge,
      element("strong", "", "这个视频还没有字幕"),
      element("p", "", "从百度/夸克网盘或本地导入的视频若未附带外挂字幕，可点击下方按钮自动语音转写后立即生成总结，或直接分析画面。")
    );
    const actions = element("div", "result-empty-actions");
    const autoBtn = element("button", "button primary", "一键语音转写并总结");
    autoBtn.type = "button";
    autoBtn.addEventListener("click", () => generate(false));
    const transcribeBtn = element("button", "button secondary", "只语音转字幕");
    transcribeBtn.type = "button";
    transcribeBtn.addEventListener("click", () => $("transcribe")?.click());
    const ocrBtn = element("button", "button secondary", "识别硬字幕");
    ocrBtn.type = "button";
    ocrBtn.addEventListener("click", () => $("ocr-subtitles")?.click());
    const frameBtn = element("button", "button secondary", "画面摘要");
    frameBtn.type = "button";
    frameBtn.addEventListener("click", () => $("summarize-frames")?.click());
    const importSubBtn = element("button", "button secondary", "导入本地字幕");
    importSubBtn.type = "button";
    importSubBtn.addEventListener("click", () => $("import-project")?.click());
    actions.append(autoBtn, transcribeBtn, ocrBtn, frameBtn, importSubBtn);
    block.append(actions);
    return block;
  }
  const heading = kind === "notes" ? "还没有笔记" : "还没有回答";
  const text = kind === "notes" ? "生成后，笔记和可跳转的字幕引用会显示在这里。" : "问一个字幕里能找到答案的问题。";
  block.append(badge, element("strong", "", heading), element("p", "", text));
  return block;
}

// 轻量 Markdown：先转义，再只认标题/列表/加粗，避免注入。
function noteHtml(text) {
  // Markdown + LaTeX 真渲染（KaTeX），排版见 styles.css 的 .result-text。
  // 关键画面在文本里是相对路径 frames/<id>.jpg，渲染时换成媒体协议地址。
  if (window.PiankeNote && typeof window.PiankeNote.render === "function") {
    return String(window.PiankeNote.render(String(text || ""), { katex: window.katex }))
      .replace(/(src=")frames\/([0-9a-f-]{36})\.jpg"/gi, "$1" + MEDIA_BASE + "frames/$2\"");
  }
  return "<p>" + String(text || "").replace(/[&<>]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch])) + "</p>";
}

// 把正文里的 [1] 变成可点引用（BibiGPT 的引用就在原文里）。
// 笔记里的时间片：点一下跳到那一刻。
function bindTimeChips(host) {
  if (!host || host.dataset.timeChipsBound === "1") return;
  host.dataset.timeChipsBound = "1";
  host.addEventListener("click", event => {
    const chip = event.target.closest(".time-chip, .note-figure[data-time]");
    if (!chip) return;
    const seconds = Number(chip.dataset.time);
    if (Number.isFinite(seconds)) seekTo(seconds);
  });
  host.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const figure = event.target.closest(".note-figure[data-time]");
    if (!figure) return;
    event.preventDefault();
    const seconds = Number(figure.dataset.time);
    if (Number.isFinite(seconds)) seekTo(seconds);
  });
}
function linkInlineCitations(body, result, project) {
  const ids = [...new Set(result.citations || [])];
  if (!ids.length) return;
  const cues = new Map((project?.segments || []).map(segment => [segment.id, segment]));
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const targets = [];
  while (walker.nextNode()) {
    if (/\[\d+\]/.test(walker.currentNode.nodeValue)) targets.push(walker.currentNode);
  }
  for (const node of targets) {
    const parts = node.nodeValue.split(/(\[\d+\])/);
    if (parts.length < 2) continue;
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      const matched = /^\[(\d+)\]$/.exec(part);
      const segment = matched ? cues.get(ids[Number(matched[1]) - 1]) : null;
      if (!segment) { frag.append(document.createTextNode(part)); continue; }
      const chip = element("button", "inline-citation", part);
      chip.type = "button";
      chip.title = segment.text;
      chip.addEventListener("click", () => seekTo(segment.start));
      frag.append(chip);
    }
    node.replaceWith(frag);
  }
}
// ===== 思维导图 =====
// 布局参数不是拍脑袋：REA 逆向 mind-elixir（Evidence ev_7797cdec…）和 markmap 的
// 打包产物后取的实测值——同级垂直 25px、层间水平 65px、连线内缩 15px、
// 折线圆角 8px、根到一级用曲线其余用折线。这里用纯 DOM 还原成竖向树：
// 导图面板只有右栏 34–40vw，横向铺开会把标题压成竖排。
const MIND_PALETTE = ['#e0518f', '#3d7eb8', '#2f8f6b', '#b07b1e', '#7a5aa8', '#c0504d'];

function mindChips(project, citations) {
  const cues = new Map(project.segments.map(segment => [segment.id, segment]));
  const box = element("div", "mind-chips");
  const seen = new Set();
  for (const id of citations || []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const segment = cues.get(id);
    if (!segment) continue;
    const chip = element("button", "mind-chip", clockText(segment.start));
    chip.type = "button";
    chip.title = segment.text;
    chip.addEventListener("click", event => {
      // 芯片可能落在折叠按钮旁边，不拦一下会连带触发折叠。
      event.preventDefault();
      event.stopPropagation();
      if (!segmentRows.has(id)) { search.value = ""; markedOnly = false; renderSegments(); }
      seekTo(segment.start);
      revealRow(id);
    });
    box.append(chip);
  }
  return box;
}

// 双击改节点标题：AI 生成的导图不可能次次都对，就地修比反复重新生成省 token。
// path 是节点在一级分支下的索引路径，用来在副本里定位同一个节点。
async function editMindNode(project, node, path, titleEl) {
  if (!titleEl || titleEl.isContentEditable) return;
  const original = node.title;
  let settled = false;
  // 用 attribute 而不是 contentEditable 属性：两者在浏览器里等价，
  // 但 attribute 在 jsdom 里也留得下来，测试才验得到。
  titleEl.setAttribute("contenteditable", "true");
  titleEl.classList.add("mind-editing");
  titleEl.focus();
  const range = document.createRange();
  range.selectNodeContents(titleEl);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);

  const finish = async save => {
    if (settled) return;
    settled = true;
    titleEl.setAttribute("contenteditable", "false");
    titleEl.classList.remove("mind-editing");
    const next = (titleEl.textContent || "").trim().replace(/\s+/g, " ");
    if (!save || !next || next === original) {
      titleEl.textContent = original;
      return;
    }
    try {
      const learning = JSON.parse(JSON.stringify(project.learning || {}));
      let cursor = learning.mindMap;
      for (const index of path) cursor = cursor?.children?.[index];
      if (!cursor) throw new Error("找不到这个节点。");
      cursor.title = next;
      await backend.update(project.id, { learning });
      node.title = next;
      toast("节点已改名");
    } catch (error) {
      titleEl.textContent = original;
      toast(errorText(error, "这次改名没存上。"), true);
    }
  };

  titleEl.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  });
  titleEl.addEventListener("blur", () => finish(true), { once: true });
}

function mindNode(project, node, level, index, path) {
  const item = element("li", "mind-node");
  item.dataset.level = String(Math.min(level, 4));
  // 一级分支按序号取色，不同分支在灰底上一眼能分开。
  if (level === 1) item.style.setProperty("--mind-accent", MIND_PALETTE[index % MIND_PALETTE.length]);
  const head = element("div", "mind-head");
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length) {
    const toggle = element("button", "mind-toggle", "▾");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "true");
    toggle.setAttribute("aria-label", "折叠 " + node.title);
    toggle.addEventListener("click", () => {
      const collapsed = item.classList.toggle("collapsed");
      toggle.textContent = collapsed ? "▸" : "▾";
      toggle.setAttribute("aria-expanded", String(!collapsed));
    });
    head.append(toggle);
  } else {
    head.append(element("span", "mind-dot"));
  }
  const title = element("span", "mind-title", node.title);
  title.title = "双击改名";
  title.addEventListener("dblclick", event => {
    event.preventDefault();
    event.stopPropagation();
    editMindNode(project, node, path, title);
  });
  head.append(title);
  const chips = mindChips(project, node.citations);
  if (chips.childElementCount) head.append(chips);
  item.append(head);
  if (children.length) {
    const list = element("ul", "mind-children");
    children.forEach((child, position) => list.append(mindNode(project, child, level + 1, position, [...path, position])));
    item.append(list);
  }
  return item;
}

// 导图转 Markdown：mind-elixir 的 getAllDataMd 是同样的思路（前 6 层用标题，
// 再深用缩进列表）。导出成 MD 才能进 Obsidian / 笔记库，只留在界面上就只是张图。
function mindMapMarkdown(root) {
  const lines = ['# ' + String(root?.title || '思维导图'), ''];
  const walk = (node, depth) => {
    const title = String(node.title || '').trim();
    if (!title) return;
    if (depth <= 5) {
      lines.push('#'.repeat(depth + 1) + ' ' + title, '');
      for (const child of node.children || []) walk(child, depth + 1);
    } else {
      // 第六层往后用列表，再多的 # 会被 Markdown 当正文
      const indent = '  '.repeat(depth - 6);
      lines.push(indent + '- ' + title);
      for (const child of node.children || []) walk(child, depth + 1);
    }
  };
  for (const child of root?.children || []) walk(child, 1);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// 老导图是改提示词之前生成的，质量可能很差（按讲述顺序抄）。
// 这里做一次轻量检查，让用户知道「不是显示问题，是内容没提炼好」——
// 主进程那边有完整校验（learning.cjs 的 mindMapIssues），这边只是给旧数据兜底。
const MIND_FLOW = /第[一二三四五六七八九十\d]+[趟轮步]|然后|接着|最后|首先|其次/;
const MIND_EMPTY = /^因此|^所以|^得名|^如水|^像水|^比如|^例如|到.*完成$|^排序完成$/;

function mindMapLooksWeak(root) {
  let flow = 0;
  let empty = 0;
  const walk = node => {
    const title = String(node.title || '');
    if (MIND_FLOW.test(title)) flow += 1;
    if (MIND_EMPTY.test(title)) empty += 1;
    (node.children || []).forEach(walk);
  };
  if (root) walk(root);
  return flow + empty >= 2;
}

// ===== 思维导图：两个第三方引擎，用户按内容自己选 =====
// A) mind-elixir 左右脑图（中心居中、左右放射）  B) jsMind 单侧展开（线条风）
// 选哪个存 localStorage，不跟项目绑定——同一个用户偏好一个默认风格。
const MIND_LAYOUTS = { elixir: '左右脑图', jsmind: '单侧展开' };

function currentMindLayout() {
  // 默认「单侧展开」：右栏只有 34–40vw，左右脑图的两端节点放不下会出界。
  try {
    return localStorage.getItem('pianke:mindmap-layout') === 'elixir' ? 'elixir' : 'jsmind';
  } catch {
    return 'jsmind';
  }
}

function storeMindLayout(id) {
  try { localStorage.setItem('pianke:mindmap-layout', id); } catch { /* 隐私模式下写不了，忽略 */ }
}

// 片刻的导图数据 → mind-elixir 的 nodeData
function toElixirData(node, counter, depth, side) {
  const item = { id: 'me' + (counter.value += 1), topic: String(node.title || '') };
  if (depth === 1) item.direction = side;
  const kids = Array.isArray(node.children) ? node.children : [];
  if (kids.length) item.children = kids.map(child => toElixirData(child, counter, depth + 1, side));
  return item;
}

// 片刻的导图数据 → jsMind 的 node_tree
function toJsMindData(node, counter) {
  const item = { id: 'jm' + (counter.value += 1), topic: String(node.title || '') };
  const kids = Array.isArray(node.children) ? node.children : [];
  if (kids.length) item.children = kids.map(child => toJsMindData(child, counter));
  return item;
}

let mindMountSeq = 0;

function mountMindEngine(stage, layoutId, root) {
  stage.replaceChildren();
  stage.dataset.layout = layoutId;
  const title = String(root?.title || '思维导图');
  const host = element('div', 'mindmap-canvas');
  // mind-elixir 内部走 document.querySelector(el)，只认选择器字符串，
  // 直接传 DOM 元素会报 "is not a valid selector"。
  const hostId = 'mind-host-' + (mindMountSeq += 1);
  host.id = hostId;
  stage.append(host);

  if (layoutId === 'jsmind') {
    const api = window.jsMind;
    if (!api) { host.append(element('p', 'panel-hint', 'jsMind 没加载起来，先重开一次窗口试试。')); return; }
    try {
      const mind = new api({
        container: host,
        theme: 'primary',
        mode: 'side',
        editable: false,
        view: { hmargin: 80, vmargin: 24, line_width: 2 }
      });
      mind.show({
        meta: { name: title, author: '', version: '1' },
        format: 'node_tree',
        data: toJsMindData({ ...root, title }, { value: 0 })
      });
    } catch (error) {
      host.append(element('p', 'panel-hint', '导图渲染失败：' + error.message));
    }
    return;
  }

  const api = window.MindElixir && (window.MindElixir.default || window.MindElixir);
  if (!api) { host.append(element('p', 'panel-hint', 'mind-elixir 没加载起来，先重开一次窗口试试。')); return; }
  try {
    const nodeData = toElixirData({ ...root, title }, { value: 0 }, 0, 0);
    nodeData.root = true;
    // 一级分支左右交替，和真软件的分布一样
    (nodeData.children || []).forEach((child, index) => { child.direction = index % 2; });
    const mind = new api({
      el: '#' + hostId,
      data: { nodeData, linkData: {} },
      direction: api.SIDE,
      draggable: false,
      contextMenu: false,
      toolBar: false,
      nodeMenu: false,
      keypress: false,
      allowUndo: false
    });
    mind.init();
    // 内容通常比容器大：按容器实际尺寸算缩放比再居中。
    // 固定 0.75 试过不行——四层展开的脑图宽度远超右栏，左右两端会被裁掉。
    setTimeout(() => {
      try {
        const canvas = mind.map;          // .map-canvas，offsetWidth 不受 transform 影响
        const wrap = mind.container;      // .map-container
        if (canvas && wrap && canvas.offsetWidth && canvas.offsetHeight) {
          const ratio = Math.min(
            wrap.clientWidth / canvas.offsetWidth,
            wrap.clientHeight / canvas.offsetHeight,
            1
          ) * 0.94;
          if (Number.isFinite(ratio) && ratio > 0.2) mind.scale(ratio);
        }
      } catch { /* 空图时忽略 */ }
      try { mind.toCenter(); } catch { /* 空图时忽略 */ }
    }, 220);
  } catch (error) {
    host.append(element('p', 'panel-hint', '导图渲染失败：' + error.message));
  }
}

// 右栏只有 34–40vw，一张完整的脑图塞不进去。全屏看是唯一能「一屏看全」的办法，
// 而且引擎在大容器里会自动把整棵树摆开，不用左右拖。
function openMindFullscreen(root, layoutId) {
  const overlay = element("div", "mindmap-overlay");
  const panel = element("div", "mindmap-overlay-panel");
  const bar = element("div", "mindmap-overlay-bar");
  bar.append(element("span", "mindmap-overlay-title", String(root?.title || "思维导图")));
  const close = element("button", "button secondary", "关闭");
  close.type = "button";
  bar.append(close);
  const stage = element("div", "mindmap-stage mindmap-stage-full");
  panel.append(bar, stage);
  overlay.append(panel);
  document.body.append(overlay);

  const dismiss = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = event => { if (event.key === "Escape") dismiss(); };
  document.addEventListener("keydown", onKey);
  close.addEventListener("click", dismiss);
  overlay.addEventListener("click", event => { if (event.target === overlay) dismiss(); });

  const next = typeof requestAnimationFrame === "function"
    ? callback => requestAnimationFrame(callback)
    : callback => setTimeout(callback, 0);
  next(() => mountMindEngine(stage, layoutId, root));
}

function renderMindMap(project, root) {
  const panel = element('div', 'mindmap');
  let total = 0;
  const walk = node => {
    if (!node) return;
    total += 1;
    (node.children || []).forEach(walk);
  };
  walk(root);

  const bar = element('div', 'mindmap-bar');
  const switcher = element('div', 'mindmap-switch');
  for (const [id, label] of Object.entries(MIND_LAYOUTS)) {
    const button = element('button', 'mindmap-switch-item', label);
    button.type = 'button';
    button.dataset.layout = id;
    switcher.append(button);
  }
  const copy = element('button', 'button secondary', '复制大纲');
  copy.type = 'button';
  copy.title = '把导图复制成 Markdown 大纲，可直接贴进 Obsidian';
  bar.append(switcher, copy, element('span', 'mindmap-count', total + ' 个节点'));

  const full = element('button', 'button secondary', '放大看');
  full.type = 'button';
  full.title = '全屏查看，右栏太窄时用它';
  full.addEventListener('click', () => openMindFullscreen(root, currentMindLayout()));
  bar.insertBefore(full, bar.querySelector('.mindmap-count'));

  const stage = element('div', 'mindmap-stage');
  panel.append(bar, stage);

  const markActive = layout => {
    switcher.querySelectorAll('.mindmap-switch-item').forEach(button => {
      const on = button.dataset.layout === layout;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    });
  };

  const mount = layout => {
    markActive(layout);
    // 等这一帧把 stage 插进文档，引擎才量得到宽高。
    // jsdom 里没有全局 requestAnimationFrame，退回 setTimeout，否则测试直接抛。
    const next = typeof requestAnimationFrame === 'function'
      ? callback => requestAnimationFrame(callback)
      : callback => setTimeout(callback, 0);
    next(() => mountMindEngine(stage, layout, root));
  };

  switcher.addEventListener('click', event => {
    const button = event.target.closest('.mindmap-switch-item');
    if (!button) return;
    const layout = button.dataset.layout;
    storeMindLayout(layout);
    mount(layout);
  });

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(mindMapMarkdown(root));
      toast('导图大纲已复制（Markdown）');
    } catch {
      toast('无法写入剪贴板。', true);
    }
  });

  // 内容明显是按讲述顺序抄的：告诉用户能重来，而不是让他以为界面坏了
  if (mindMapLooksWeak(root)) {
    const warn = element('div', 'mindmap-warn');
    warn.append(element('span', '', '这张图更像按讲述顺序抄的，知识密度偏低。'));
    const again = element('button', 'button secondary', '重新生成');
    again.type = 'button';
    again.addEventListener('click', () => $('make-mindmap').click());
    warn.append(again);
    panel.append(warn);
  }

  mount(currentMindLayout());
  return panel;
}

function resultCard(project, result, title, variant = "") {
  const article = element("article", "result-card" + (variant ? " " + variant : ""));
  const body = element("div", "result-text");
  body.innerHTML = noteHtml(result.text);
  linkInlineCitations(body, result, project);
  bindTimeChips(body);
  article.append(element("h3", "", title), body);
  const cues = new Map(project.segments.map((segment) => [segment.id, segment]));
  const citations = element("div", "citations");
  if (Number.isFinite(result.frameTime)) {
    const chip = element("button", "citation", "画面 " + clockText(result.frameTime));
    chip.type = "button";
    chip.addEventListener("click", () => seekTo(result.frameTime));
    citations.append(chip);
  }
  if (Array.isArray(result.frames) && result.frames.length) {
    for (const frame of result.frames) {
      if (!Number.isFinite(frame?.time)) continue;
      const chip = element("button", "citation frame-citation", "画面 " + clockText(frame.time));
      chip.type = "button";
      chip.title = frame.caption || ("跳转到 " + clockText(frame.time));
      chip.addEventListener("click", () => seekTo(frame.time));
      citations.append(chip);
    }
  }
  for (const id of new Set(result.citations || [])) {
    const segment = cues.get(id);
    if (!segment) continue;
    const chip = element("button", "citation");
    chip.type = "button";
    chip.title = segment.text;
    chip.setAttribute("aria-label", "跳转到引用 " + clockText(segment.start, true));
    chip.append(icon("external"), element("span", "", clockText(segment.start)));
    chip.addEventListener("click", () => {
      if (!segmentRows.has(id)) {
        search.value = "";
        markedOnly = false;
        renderSegments();
      }
      seekTo(segment.start);
      revealRow(id);
    });
    citations.append(chip);
  }
  if (Array.isArray(result.steps) && result.steps.length) {
    const box = element("details", "agent-steps");
    box.append(element("summary", "", "Agent 执行了 " + result.steps.length + " 步（点开看过程）"));
    const list = element("ol", "agent-step-list");
    for (const step of result.steps) {
      const item = element("li", "agent-step");
      item.append(element("span", "agent-action", step.action + " " + JSON.stringify(step.args || {})));
      if (step.thought) item.append(element("p", "agent-thought", step.thought));
      item.append(element("pre", "agent-observation", String(step.observation || "").slice(0, 600)));
      list.append(item);
    }
    box.append(list);
    article.append(box);
  }
  if (citations.childElementCount) article.append(citations);
  if (variant === "qa" && result?.usage && (Number(result.usage.input) || Number(result.usage.output) || Number(result.usage.total))) {
    const u = result.usage;
    const inputTok = Number(u.input) || 0;
    const outputTok = Number(u.output) || 0;
    const totalTok = Number(u.total) || (inputTok + outputTok);
    const fmt = typeof formatTokens === "function" ? formatTokens : n => String(Math.round(Number(n) || 0));
    article.append(element("p", "result-usage",
      "本次用量：" + fmt(totalTok) + " token（输入 " + fmt(inputTok) + " / 输出 " + fmt(outputTok) + "）"));
  }
  return article;
}

function renderGenerationError(type, projectId) {
  const host = $(type === "answer" ? "qa-result" : "notes-result");
  host.querySelector(".generation-error")?.remove();
  const failure = generationErrors[type].get(projectId);
  if (!failure) return;

  const card = element("article", "generation-error");
  const message = element("div");
  message.setAttribute("role", "alert");
  message.append(element("strong", "", "这次没有生成成功"), element("p", "edit-error", failure.message));
  card.append(message);
  const actions = element("div", "record-controls");
  if (/请在模型设置中配置|密钥|还没选择联网检索服务|联网检索需要先/.test(failure.message)) {
    if (failure.webSearch) {
      message.append(element("p", "panel-hint", "去设置 → 联网检索里挑一个服务：SearXNG 地址、Tavily 密钥，或直接用模型设置里已配好的 DeepSeek。"));
    }
    const settings = element("button", "chip-btn accent", "去设置");
    settings.type = "button";
    settings.addEventListener("click", () => {
      $("model-settings").click();
      if (failure.webSearch) {
        const panel = $("search-panel");
        panel.open = true;
        panel.scrollIntoView({ block: "nearest" });
      }
    });
    actions.append(settings);
  }
  const close = element("button", "chip-btn", "关闭");
  close.type = "button";
  close.addEventListener("click", () => {
    generationErrors[type].delete(projectId);
    notices.delete(projectId);
    card.remove();
    renderBusy();
  });
  actions.append(close);
  card.append(actions);
  host.prepend(card);
  if (projectId === selectedId && !card.closest('[hidden], [aria-hidden="true"]') &&
    !(document.body.classList.contains("paged") && card.closest("#assistant-drawer"))) {
    notices.delete(projectId);
  }
  return card;
}

function showGenerationError(projectId, type, message, webSearch = false) {
  generationErrors[type].set(projectId, { message, webSearch });
  if (projectId === selectedId) {
    notices.delete(projectId);
    const card = renderGenerationError(type, projectId);
    renderBusy();
    const cardVisible = Boolean(card && !card.closest('[hidden], [aria-hidden="true"]') &&
      !(document.body.classList.contains("paged") && card.closest("#assistant-drawer")));
    if (!cardVisible) toast(message, true);
    if (card && card.getClientRects().length) card.scrollIntoView({ block: "nearest" });
  } else {
    notices.set(projectId, message);
    toast(message, true);
  }
}

function refreshDagBadge(project) {
  const badge = $("dag-dirty-badge");
  if (!badge) return;
  if (!project?.id || typeof backend.dagStatus !== "function") {
    badge.hidden = true;
    badge.textContent = "待重算 0";
    return;
  }
  const targetId = project.id;
  Promise.resolve(backend.dagStatus(targetId)).then(status => {
    if (selectedId !== targetId) return;
    const count = Number(status?.dirtyCount || 0);
    badge.hidden = count <= 0;
    badge.textContent = "待重算 " + count;
    badge.title = count > 0 && Array.isArray(status?.dirtyNodes)
      ? "待重算节点：" + status.dirtyNodes.join("、")
      : "";
  }).catch(() => {});
}

function renderResults() {
  const project = selected();
  refreshDagBadge(project);
  // 状态行：有正文显示「总结完成」，否则「待生成」。
  const hasNotes = Boolean(project?.notes?.text);
  const needsTranscribe = Boolean(project && !project.segments?.length && project.media);
  $("status-text").textContent = hasNotes ? "总结完成" : (needsTranscribe ? "暂无字幕 · 可转写" : "待生成");
  $("status-mark").textContent = hasNotes ? "✓" : "·";
  $("summary-status").classList.toggle("ready", hasNotes);
  const regenBtn = $("status-regenerate");
  if (regenBtn) {
    if (regenBtn.lastElementChild) regenBtn.lastElementChild.textContent = needsTranscribe ? "一键转写并总结" : "重新总结";
    regenBtn.classList.toggle("is-cta", needsTranscribe);
    regenBtn.title = needsTranscribe ? "点击将自动先语音转字幕，再生成总结" : "";
  }
  $("notes-result").replaceChildren(project?.notes ? resultCard(project, project.notes, "笔记") : resultPlaceholder("notes", project));
  renderCustomSummaries(project);
  renderReasoning(project);
  renderGenerationError("notes", project?.id);
  const learning = project?.learning ?? {};
  const materials = [];
  if (learning.deepNote?.sections?.length) materials.push(element("h3", "learning-heading", "深度知识笔记"));
  for (const section of learning.deepNote?.sections || []) materials.push(resultCard(project, { text: section.text, citations: section.citations }, section.title));
  if (learning.article) {
    materials.push(element("h3", "learning-heading", "文章"));
    materials.push(resultCard(project, learning.article, learning.article.title));
  }
  if (learning.visual) {
    materials.push(element("h3", "learning-heading", "画面摘要"));
    const visual = resultCard(project, learning.visual, "六个抽样画面");
    const times = element("div", "citations");
    for (const time of learning.visual.frameTimes || []) {
      const chip = element("button", "citation", clockText(time));
      chip.type = "button";
      chip.addEventListener("click", () => seekTo(time));
      times.append(chip);
    }
    visual.append(times);
    materials.push(visual);
  }
  if (learning.chapters?.length) materials.push(element("h3", "learning-heading", "章节"));
  for (const chapter of learning.chapters || []) materials.push(resultCard(project, { text: chapter.summary, citations: chapter.citations }, chapter.title));
  if (learning.mindMap) {
    materials.push(element("h3", "learning-heading", "思维导图"));
    materials.push(renderMindMap(project, learning.mindMap));
  }
  if (learning.flashcards?.length) materials.push(element("h3", "learning-heading", "学习卡"));
  for (const [index, card] of (learning.flashcards || []).entries()) {
    const flashcard = element("details", "flashcard");
    // The select lives inside <summary>: a summary outside <details> is not rendered.
    const head = element("summary", "card-summary");
    head.append(element("span", "card-question", card.question));
    const level = element("select", "card-difficulty");
    level.title = "难度：导出 Anki/CSV 时会带上这一列";
    for (const option of ["简单", "中等", "困难"]) {
      const node = element("option", "", option);
      node.value = option;
      if ((card.difficulty || "中等") === option) node.selected = true;
      level.append(node);
    }
    level.addEventListener("click", event => event.stopPropagation());
    level.addEventListener("change", async () => {
      try {
        const updated = await backend.updateFlashcard({ id: project.id, index, difficulty: level.value });
        if (updated) toast("难度已记为「" + level.value + "」");
      } catch (error) {
        toast(errorText(error, "无法更新难度。"), true);
      }
    });
    head.append(level);
    flashcard.append(head, resultCard(project, { text: card.answer, citations: card.citations }, "答案"));
    materials.push(flashcard);
  }
  $("learning-results").replaceChildren(...materials);
  const answers = project?.answers ?? [];
  const collectionAnswers = project?.collectionAnswers ?? [];
  const cards = [...answers].reverse().map((answer) => resultCard(project, answer, answer.question, "qa"));
  for (const answer of [...collectionAnswers].reverse()) {
    const card = resultCard(project, { text: answer.text, citations: [] }, answer.question);
    const refs = element("div", "citations");
    for (const source of answer.citations || []) {
      const sourceProject = projects.get(source.projectId);
      const segment = sourceProject?.segments.find(item => item.id === source.segmentId);
      if (!segment) continue;
      const button = element("button", "citation", sourceProject.title + " · " + clockText(segment.start));
      button.type = "button";
      button.addEventListener("click", () => {
        selectProject(sourceProject.id);
        if (media.readyState >= 1 || !sourceProject.media) seekTo(segment.start);
        else media.addEventListener("loadedmetadata", () => { if (selectedId === sourceProject.id) seekTo(segment.start); }, { once: true });
      });
      refs.append(button);
    }
    card.append(refs);
    cards.push(card);
  }
  if (!cards.length) cards.push(resultPlaceholder("qa"));
  $("qa-result").replaceChildren(...cards);
  renderGenerationError("answer", project?.id);
}

function selectTab(key, focus = false) {
  // 问答已搬到中栏；右栏始终显示总结面板。
  $("notes-panel").hidden = false;
  selectCenterTab(key === "qa" ? "chat" : "highlights");
  if (focus) $(key === "qa" ? "qa-tab" : "notes-tab").focus();
}

let presets = [];

function renderPresets(list) {
  if (Array.isArray(list)) presets = list;
  const select = $("preset-select");
  const current = select.value;
  const options = [element("option", "", "选择预设…")];
  options[0].value = "";
  for (const preset of presets) {
    const option = element("option", "", preset.name);
    option.value = preset.id;
    options.push(option);
  }
  select.replaceChildren(...options);
  if (presets.some(preset => preset.id === current)) select.value = current;
  $("preset-delete").hidden = !select.value;
}

$("preset-select").addEventListener("change", () => {
  $("preset-delete").hidden = !$("preset-select").value;
});
$("preset-apply").addEventListener("click", () => {
  const preset = presets.find(item => item.id === $("preset-select").value);
  if (!preset) { toast("请先选择一个预设。", true); return; }
  prompt.value = preset.text;
  if (selectedId) draftFor(selectedId).prompt = preset.text;
  renderBusy();
  toast("已套用预设：" + preset.name);
});
$("preset-save").addEventListener("click", () => {
  const text = prompt.value.trim();
  if (!text) { toast("先写好提示词再存为预设。", true); return; }
  const suggested = $("preset-select").selectedOptions[0]?.textContent || "";
  const field = editField("预设名称", suggested === "选择预设…" ? "" : suggested, { properties: { maxLength: 60 } });
  openEdit("存为提示词预设", [field.field], async () => {
    renderPresets(await backend.savePromptPreset({ name: field.input.value, text }));
    toast("预设已保存");
    return true;
  });
});
$("preset-delete").addEventListener("click", async () => {
  const id = $("preset-select").value;
  if (!id) return;
  try {
    renderPresets(await backend.deletePromptPreset(id));
    toast("预设已删除");
  } catch (error) {
    toast(errorText(error, "无法删除预设。"), true);
  }
});

let rememberedRules = "";

function renderRules(state) {
  if (state && typeof state.rules === "string") rememberedRules = state.rules;
  const text = $("rules-text");
  text.textContent = rememberedRules ? "已记住要求：" + rememberedRules : "还没有记住任何要求。";
  text.title = rememberedRules;
  $("clear-rules").hidden = !rememberedRules;
  $("rules-text").classList.toggle("active", Boolean(rememberedRules));
}

$("save-rules").addEventListener("click", async () => {
  const value = $("notes-prompt").value.trim();
  if (!value) { toast("先写下要记住的要求。", true); return; }
  try {
    renderRules(await backend.savePromptRules(value));
    toast("已记住这条要求，之后的生成都会遵守");
  } catch (error) {
    toast(errorText(error, "无法保存要求。"), true);
  }
});
$("clear-rules").addEventListener("click", async () => {
  try {
    renderRules(await backend.savePromptRules(""));
    toast("已清除记住的要求");
  } catch (error) {
    toast(errorText(error, "无法清除要求。"), true);
  }
});

function summaryOptions() {
  return {
    sentenceCount: Math.trunc($("summary-count").valueAsNumber),
    detailLevel: $("summary-detail").value,
    outlineLevel: Number($("summary-outline").value),
    showEmoji: $("summary-emoji").checked,
    language: $("summary-language").value.trim()
  };
}

// 联网检索：把资料拼成带编号的上下文，并把来源列在回答上方。
let webSources = [];

function renderWebSources(results) {
  const host = $("web-sources");
  if (!host) return;
  if (!results.length) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const rows = results.map((item, index) => {
    const row = element("div", "web-source");
    const label = element("span", "web-source-index", String(index + 1));
    const link = element("button", "web-source-title", item.title);
    link.type = "button";
    link.addEventListener("click", async () => {
      try { await backend.openExternal(item.url); }
      catch (error) { toast(errorText(error, "无法打开链接。"), true); }
    });
    const url = element("span", "web-source-url", item.url);
    row.append(label, link, url);
    return row;
  });
  host.replaceChildren(...rows);
  host.hidden = false;
}

async function collectWebContext(question) {
  const results = await backend.webSearch(question);
  webSources = results.slice(0, 5);
  renderWebSources(webSources);
  const material = webSources.map((item, index) =>
    `[${index + 1}] ${item.title}\n${item.url}\n${item.snippet || "（无摘要）"}`).join("\n\n");
  return `${question}\n\n以下是从网络检索到的资料，请在回答中用 [编号] 标注引用：\n\n${material}`;
}

async function ensureProjectSubtitles(project, actionLabel = "生成总结") {
  if (!project) return null;
  if (project.segments?.length) return project;
  if (!project.media) {
    toast("这个项目还没有字幕或视频，请先导入字幕或媒体。", true);
    return null;
  }
  if (!configured) {
    throw new Error(MODEL_UNCONFIGURED);
  }
  if (jobs.has(project.id)) {
    toast("这个项目正在处理，等当前任务跑完再点。", true);
    return null;
  }
  transcribeProgress = null;
  notices.set(project.id, "检测到此视频暂无字幕，正在自动语音转字幕…完成后将" + actionLabel);
  toast("检测到暂无字幕，正在自动语音转字幕…");
  let ok = false;
  try {
    ok = await projectJob(project.id, "transcribe", () => backend.transcribe(project.id));
  } finally {
    transcribeProgress = null;
  }
  const updated = projects.get(project.id);
  if (!ok || !updated?.segments?.length) {
    const emptyMsg = "语音转写未提取到有效字幕；可点「识别硬字幕」或「画面摘要」继续总结。";
    toast(emptyMsg, true);
    notices.set(project.id, emptyMsg);
    renderBusy();
    return null;
  }
  toast("语音转写完成（" + updated.segments.length + " 条字幕），正在继续" + actionLabel + "…");
  return updated;
}

async function generate(isAnswer) {
  let project = selected();
  const useFrame = isAnswer && $("use-frame").checked && Boolean(project?.media);
  if (!project) return;
  if (jobs.has(project.id)) { toast("这个项目正在处理，等当前任务跑完再点。", true); return; }
  const id = project.id;
  if (!project.segments.length && !useFrame) {
    if (isAnswer || !project.media) {
      toast("这个项目还没有字幕，先导入字幕或点语音转字幕。", true);
      return;
    }
    try {
      project = await ensureProjectSubtitles(project, "生成笔记");
    } catch (error) {
      showGenerationError(id, "notes", errorText(error, "自动转写失败，请重试。"));
      return;
    }
    if (!project) return;
  }
  const requestedPrompt = prompt.value;
  const asked = question.value.trim();
  if (isAnswer && !asked) {
    question.setCustomValidity("请输入问题。");
    question.reportValidity();
    return;
  }
  const request = isAnswer
    ? { prompt: requestedPrompt, question: asked, model: $("run-model").value, thinkingEffort: currentThinkingEffort() }
    : { prompt: requestedPrompt, summary: summaryOptions(), model: $("run-model").value, thinkingEffort: currentThinkingEffort() };
  if (!isAnswer && !$("custom-summary")?.hidden) {
    const presetSel = $("preset-select");
    const presetOpt = presetSel?.selectedOptions?.[0];
    const presetTitle = presetSel?.value && presetOpt ? presetOpt.textContent.trim() : "";
    request.customGroup = true;
    request.presetId = presetSel?.value || "";
    request.customTitle = presetTitle || requestedPrompt.replace(/\s+/g, " ").trim().slice(0, 24) || "自定义总结";
  }
  // 追问带上最近两轮问答，模型才有上下文（对齐 BibiGPT 的多轮对话）。
  if (isAnswer) {
    const previous = (project.answers || []).slice(-2);
    if (previous.length) {
      const history = previous
        .map(item => "问：" + item.question + "\n答：" + String(item.text || "").slice(0, 800))
        .join("\n\n");
      request.question = "此前的问答（供参考）：\n" + history + "\n\n现在的问题：\n" + request.question;
    }
  }
  let collectingWebContext = isAnswer && $("web-search-toggle").checked;
  const type = isAnswer ? "answer" : "notes";
  notices.delete(id);
  if (!isAnswer) {
    liveReasoning.set(id, { phase: "connecting", effort: currentThinkingEffort(), reasoning: "", content: "", reasoningChars: 0, contentChars: 0, startedAt: Date.now(), elapsedMs: 0 });
    markDocTab("notes-tab");
    selectTab("notes");
    setAssistantView("full");
    if (id === selectedId) renderReasoning(project);
  }
  let failure;
  try {
    const agentMode = isAnswer && $("agent-mode")?.getAttribute("aria-pressed") === "true";
    const action = useFrame
      ? () => backend.askFrame(id, { question: asked, time: media.currentTime })
      : agentMode
        ? () => backend.agent(id, { question: asked, anytimeBudget: currentAgentBudget() })
        : () => backend.generate(id, request);
    const updated = await projectJob(id, type, async () => {
      // 先看模型配没配：没配就别先去打检索服务，省一次外发和一段等待。
      if (isAnswer && !(useFrame ? (visionConfigured || configured) : configured)) throw new Error(MODEL_UNCONFIGURED);
      if (collectingWebContext) {
        request.question = await collectWebContext(asked);
        collectingWebContext = false;
      }
      return action();
    });
    if (updated && isAnswer) {
      delete draftFor(id).question;
      if (id === selectedId) $("qa-question").value = "";
    }
  } catch (error) {
    const fallback = collectingWebContext ? "联网检索失败。" : "生成失败，请重试。";
    failure = errorText(error, fallback);
  } finally {
    if (!isAnswer) {
      liveReasoning.delete(id);
      if (id === selectedId) renderResults();
    }
  }
  if (failure) showGenerationError(id, type, failure, collectingWebContext);
}

async function savePrompt() {
  const project = selected();
  if (!project) return;
  const value = prompt.value;
  try {
    if (await projectJob(project.id, "edit", () => backend.update(project.id, { prompt: value }))) toast("提示词已保存");
  } catch (error) {
    toast(errorText(error, "无法保存提示词。"), true);
  }
}

$("new-project").addEventListener("click", () => importFiles(null));
let storyImages = [];

$("story-open").addEventListener("click", () => {
  storyImages = [];
  $("story-count").textContent = "还没有选择照片";
  $("story-text").value = "";
  $("story-title").value = "";
  gotoPage("photostory");
});
$("story-close").addEventListener("click", () => gotoPage("content"));
$("story-pick").addEventListener("click", async () => {
  try {
    const files = await backend.pickImages();
    if (Array.isArray(files) && files.length) {
      storyImages = files;
      $("story-count").textContent = "已选 " + files.length + " 张";
    }
  } catch (error) {
    toast(errorText(error, "无法选择照片。"), true);
  }
});
function updateStoryVoice() {
  $("story-voice-engine").disabled = $("story-run").disabled || !$("story-voice").checked;
  $("story-voice-hint").hidden = !$("story-voice").checked || $("story-voice-engine").value !== "windows";
}
$("story-voice").addEventListener("change", updateStoryVoice);
$("story-voice-engine").addEventListener("change", updateStoryVoice);
$("story-cancel").addEventListener("click", () => {
  $("story-cancel").disabled = true;
  $("story-cancel").textContent = "正在停止…";
  backend.createPhotoStory({ cancel: true }).catch(error => {
    $("story-cancel").disabled = false;
    $("story-cancel").textContent = "停止生成";
    toast(errorText(error, "无法停止生成。"), true);
  });
});
$("story-run").addEventListener("click", async () => {
  if (!storyImages.length) { toast("先选择照片。", true); return; }
  const text = $("story-text").value.trim();
  if (text.length < 20) { toast("讲稿至少写 20 个字。", true); return; }
  const button = $("story-run");
  const input = {
    images: storyImages, text, title: $("story-title").value,
    voice: $("story-voice").checked, voiceEngine: $("story-voice-engine").value
  };
  button.disabled = true;
  button.textContent = "生成中…";
  $("story-voice").disabled = true;
  $("story-cancel").hidden = false;
  updateStoryVoice();
  try {
    const result = await backend.createPhotoStory(input);
    if (result) {
      toast("照片故事已导出：" + result.seconds + " 秒" + (result.audio ? "" : "（没有配音）"));
    }
  } catch (error) {
    toast(errorText(error, "照片故事失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = "生成短片";
    $("story-voice").disabled = false;
    $("story-cancel").hidden = true;
    $("story-cancel").disabled = false;
    $("story-cancel").textContent = "停止生成";
    updateStoryVoice();
  }
});

// ===== 右栏：50px 图标条 + 悬浮抽屉 + 处理队列卡（对齐 BibiGPT 结构） =====
function setDrawer(open, activeButton = $("rail-ai")) {
  const drawer = $("assistant-drawer");
  drawer.setAttribute("aria-hidden", String(!open));
  document.body.classList.toggle("drawer-open", open);
  if (!open) {
    for (const rail of document.querySelectorAll(".edge-button")) rail.classList.remove("active");
  } else if (activeButton) {
    for (const rail of document.querySelectorAll(".edge-button")) rail.classList.toggle("active", rail === activeButton);
  }
  // 手机上两个抽屉不该叠着开。
  if (open) setMobileRail(false);
}

function openDrawerSection(button) {
  setDrawer(true, button);
}

function ensureWorkspaceView() {
  if (document.body.classList.contains("paged") && typeof gotoPage === "function") {
    gotoPage("content");
  }
}

$("rail-ai").addEventListener("click", () => {
  const drawerOpen = $("assistant-drawer").getAttribute("aria-hidden") !== "true";
  const alreadySummary = !document.body.classList.contains("paged") &&
    drawerOpen &&
    $("rail-ai").classList.contains("active") &&
    !$("summary-view").hidden;
  if (alreadySummary) {
    setDrawer(false);
    return;
  }
  ensureWorkspaceView();
  openDrawerSection($("rail-ai"));
  markDocTab("notes-tab");
  selectTab("notes");
  setAssistantView("full");
  $("notes-panel")?.scrollTo({ top: 0, behavior: "smooth" });
});
$("rail-custom").addEventListener("click", () => {
  ensureWorkspaceView();
  openDrawerSection($("rail-custom"));
  markDocTab("tab-custom-summary");
  selectTab("notes");
  setAssistantView("custom");
  const form = $("notes-form");
  if (form) {
    form.scrollIntoView({ block: "nearest", behavior: "smooth" });
    flashElement(form);
  }
  $("notes-prompt")?.focus();
  toast("已切换到自定义总结");
});
$("rail-learn").addEventListener("click", () => {
  ensureWorkspaceView();
  openDrawerSection($("rail-learn"));
  markDocTab("notes-tab");
  selectTab("notes");
  setAssistantView("full");
  const host = $("learning-results");
  const existing = host?.querySelector(".learning-heading, .result-card");
  if (existing) {
    host.scrollIntoView({ block: "start", behavior: "smooth" });
    flashElement(host);
    toast("已定位到学习资料");
    return;
  }
  const chips = document.querySelector(".panel-chips");
  if (chips) {
    chips.scrollIntoView({ block: "center", behavior: "smooth" });
    flashElement(chips);
  }
  const project = selected();
  if (project?.segments?.length) {
    toast("暂无学习资料，可点击上方「深度笔记 / 导图 / 学习卡」生成");
  } else {
    toast("请先导入字幕，再点击「深度笔记 / 导图 / 学习卡」生成学习资料", true);
  }
});
$("rail-make").addEventListener("click", () => {
  ensureWorkspaceView();
  for (const rail of document.querySelectorAll(".edge-button")) rail.classList.toggle("active", rail === $("rail-make"));
  const panel = $("production-panel");
  if (!panel) { toast("请先选择一个项目再打开视频制作。", true); return; }
  panel.open = true;
  if (typeof loadProduction === "function") loadProduction().catch(() => {});
  panel.scrollIntoView({ block: "center", behavior: "smooth" });
  flashElement(panel);
  toast("已打开「视频制作」面板");
});
$("rail-help").addEventListener("click", () => {
  toast("正在打开内置示例…");
  openDemo();
});

// ===== 手机：项目栏改成从左边滑出的抽屉 =====
// 窄屏下项目栏要是还占 256px，内容区只剩几十像素，等于打不开。
// 这里只管开合；布局本身在 styles.css 的手机媒体查询里。
// 判定条件必须和 CSS 那条一致，否则会出现「CSS 是单列、JS 以为还在桌面」的分裂：
// 竖屏看宽度，横屏看「矮且宽」（横过来有 844px 宽，光看宽度会掉回桌面布局）。
const PHONE_QUERY = "(max-width: 640px), (max-width: 1000px) and (max-height: 500px) and (orientation: landscape)";
const phoneQuery = window.matchMedia(PHONE_QUERY);

function isPhone() {
  return phoneQuery.matches;
}

function setMobileScrim(show) {
  const scrim = $("mobile-scrim");
  if (scrim) scrim.hidden = !show;
}

function setMobileRail(open) {
  const next = Boolean(open) && isPhone();
  document.body.classList.toggle("mobile-rail", next);
  $("mobile-rail-toggle").setAttribute("aria-expanded", String(next));
  // 助手抽屉是全屏浮层，不需要遮罩；项目抽屉要。
  setMobileScrim(next && $("assistant-drawer").getAttribute("aria-hidden") === "true");
}

$("mobile-rail-toggle").addEventListener("click", () => {
  setMobileRail(!document.body.classList.contains("mobile-rail"));
});
$("mobile-scrim").addEventListener("click", () => setMobileRail(false));

// 抽屉里点出去就收起，不然换了页面它还盖着。
$("assistant-drawer").addEventListener("click", () => setMobileRail(false));
document.querySelector(".project-sidebar").addEventListener("click", event => {
  if (!isPhone()) return;
  if (!event.target.closest("button, [data-route]")) return;
  setMobileRail(false);
});

// 窗口被拉宽（转屏、改窗口大小）时别留一个卡住的抽屉。
const onPhoneChange = event => {
  if (!event.matches) setMobileRail(false);
};
if (typeof phoneQuery.addEventListener === "function") phoneQuery.addEventListener("change", onPhoneChange);
else if (typeof phoneQuery.addListener === "function") phoneQuery.addListener(onPhoneChange);

document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (document.body.classList.contains("mobile-rail")) setMobileRail(false);
});

const QUEUE_LEARNING_LABELS = {
  chapters: "章节", mindMap: "导图", flashcards: "学习卡", deepNote: "深度笔记", article: "文章"
};
let queueJobs = [];
let queueLoadError = "";
let queueRequest = 0;
let queueRenderedRequest = 0;
let queuePollTimer = 0;
let queueFailedOnly = false;
let queueRetryActive = false;
let queueRetryScope = [];
let queueBatchesRunning = 0;
const queueRetriedIds = new Set();

function isTrackedQueueJob(type) {
  return type === "notes" || type === "answer" || Object.hasOwn(QUEUE_LEARNING_LABELS, type);
}

function queueKind(job) {
  if (job.kind === "notes") return job.payload?.question ? "问答" : "生成笔记";
  if (job.kind === "answer") return "Agent 问答";
  if (job.kind === "learning") {
    const type = job.payload?.type;
    return Object.hasOwn(QUEUE_LEARNING_LABELS, type) ? QUEUE_LEARNING_LABELS[type] : "学习内容";
  }
  return job.kind || "未知类型";
}

function queueJobName(job) {
  const timestamp = job.startedAt && new Date(job.startedAt);
  const time = timestamp && !Number.isNaN(timestamp.getTime()) ? " · " + timestamp.toLocaleString() : "";
  return (projects.get(job.projectId)?.title || job.projectTitle || "未命名项目") + " · " + queueKind(job) + time;
}

function queueEntries(list) {
  // 记录按创建时间倒序保存。旧记录没有重试来源，保留完整历史，只允许重试同一请求的最新记录。
  const newerRequests = new Set();
  const runningProjects = new Set(list.filter(job => job.status === "running").map(job => job.projectId));
  return list.map(job => {
    const supported = job.kind === "notes" || job.kind === "answer" ||
      (job.kind === "learning" && Object.hasOwn(QUEUE_LEARNING_LABELS, job.payload?.type));
    const key = JSON.stringify([job.projectId, job.kind, job.payload || {}], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(field => [field, value[field]]));
    });
    const superseded = job.status === "fail" && (newerRequests.has(key) || queueRetriedIds.has(job.id));
    newerRequests.add(key);
    let blocked = "";
    if (superseded || job.status === "retried") blocked = "已有后续尝试";
    else if (job.status !== "fail") blocked = "任务当前不是失败状态";
    else if (!projects.has(job.projectId)) blocked = "原项目已删除或不可用";
    else if (!supported) blocked = "此类任务不支持重试";
    else if (jobs.has(job.projectId) || runningProjects.has(job.projectId)) blocked = "项目正在处理";
    const status = superseded || job.status === "retried" ? "已有后续尝试"
      : ({ fail: "失败", ok: "已完成", running: "进行中" }[job.status] || "状态未知");
    return { job, status, blocked, failed: job.status === "fail" && !superseded };
  });
}

async function renderQueue(showHistory = false) {
  const request = ++queueRequest;
  let list = null;
  let errorMessage = "";
  try {
    list = await backend.jobList();
    if (!Array.isArray(list)) throw new Error("任务记录格式无效。");
  } catch (error) {
    list = null;
    errorMessage = errorText(error, "读取任务记录失败。");
  }
  if (request < queueRenderedRequest) return queueLoadError ? null : queueJobs;
  queueRenderedRequest = request;
  const changed = errorMessage !== queueLoadError ||
    (list && JSON.stringify(list) !== JSON.stringify(queueJobs));
  queueLoadError = errorMessage;
  if (list) {
    queueJobs = list;
    const ids = new Set(list.map(job => job.id));
    for (const id of queueRetriedIds) if (!ids.has(id)) queueRetriedIds.delete(id);
  }
  if (changed || showHistory) paintQueue(showHistory);
  if (!queuePollTimer && (queueRetryActive || queueBatchesRunning || queueJobs.some(job => job.status === "running") ||
      [...jobs.values()].some(isTrackedQueueJob))) {
    queuePollTimer = setTimeout(() => {
      queuePollTimer = 0;
      renderQueue();
    }, 1000);
  }
  return list;
}

function paintQueue(showHistory = false) {
  const body = $("queue-body");
  const scrollTop = body.scrollTop;
  const entries = queueEntries(queueJobs);
  const running = queueJobs.filter(job => job.status === "running").length;
  const done = queueJobs.filter(job => job.status === "ok").length;
  const failed = entries.filter(entry => entry.failed).length;
  const card = $("queue-card");
  card.hidden = !entries.length && !queueLoadError && $("queue-results").hidden;
  const summary = "运行中 " + running + " · 共 " + entries.length + " · 完成 " + done + " · 失败 " + failed +
    (queueLoadError ? " · 刷新失败" : "");
  if ($("queue-summary").textContent !== summary) $("queue-summary").textContent = summary;
  const remembered = sessionStorage.getItem("queue-user-toggled");
  setQueueCollapsed(remembered ? remembered === "1" : (!running && !queueLoadError || isPhone()), false);
  const recoverable = entries.filter(entry => !entry.blocked).length;
  const batch = $("queue-retry-all");
  batch.hidden = !recoverable;
  batch.disabled = queueRetryActive || Boolean(queueLoadError);
  batch.textContent = "批量重试（" + recoverable + "）";
  $("queue-load-message").textContent = queueLoadError ? "读取任务记录失败。 " + queueLoadError : "";
  $("queue-load-error").hidden = !queueLoadError;
  $("queue-filter-all").setAttribute("aria-pressed", String(!queueFailedOnly));
  $("queue-filter-failed").setAttribute("aria-pressed", String(queueFailedOnly));
  const visible = queueFailedOnly ? entries.filter(entry => entry.failed) : entries;
  const rows = visible.map(entry => queueRow(entry));
  if (!rows.length && !queueLoadError) {
    rows.push(element("p", "queue-meta", queueFailedOnly ? "暂无待处理的失败任务。" : "暂无任务记录。"));
  }
  $("queue-list").replaceChildren(...rows);
  body.scrollTop = scrollTop;
  if (showHistory || !$("page-history").hidden) paintJobHistory(entries);
}

function queueRetryButton(entry, className) {
  const button = element("button", className, "重试");
  button.type = "button";
  button.disabled = queueRetryActive || Boolean(queueLoadError);
  button.addEventListener("click", () => retryQueueJobs([entry.job]));
  return button;
}

function queueRow(entry) {
  const { job, status, blocked } = entry;
  const row = element("article", "queue-item " + (entry.failed ? "failed" : job.status === "running" ? "running" : job.status === "ok" ? "ok" : ""));
  const head = element("div", "queue-item-head");
  head.append(element("span", "queue-badge", status), element("span", "queue-meta", queueKind(job)));
  row.append(head, element("p", "queue-name", projects.get(job.projectId)?.title || job.projectTitle || "未命名项目"));
  if (job.status === "fail") row.append(element("p", "queue-meta", job.error || "任务未记录失败原因。"));
  if (entry.failed && blocked) row.append(element("p", "queue-meta", blocked));
  const actions = element("div", "queue-actions");
  if (!blocked) actions.append(queueRetryButton(entry, "queue-action primary"));
  if (projects.has(job.projectId)) {
    const open = element("button", "queue-action", "查看项目");
    open.type = "button";
    open.addEventListener("click", () => selectProject(job.projectId));
    actions.append(open);
  }
  if (actions.childElementCount) row.append(actions);
  return row;
}

function paintQueueResults(results, total) {
  const count = status => results.filter(result => result.status === status).length;
  $("queue-results").hidden = false;
  $("queue-result-summary").textContent = "本次重试 " + results.length + "/" + total + " 项 · 成功 " +
    count("成功") + " · 失败 " + count("失败") + " · 跳过 " + count("跳过");
  $("queue-result-list").replaceChildren(...results.map(({ job, status, detail }) =>
    element("li", "", status + " · " + queueJobName(job) + (detail ? " · " + detail : ""))
  ));
}

async function retryQueueJobs(scope) {
  if (!scope.length || queueRetryActive || $("queue-retry-dialog").open) return;
  queueRetryActive = true;
  const results = [];
  paintQueueResults(results, scope.length);
  paintQueue();
  try {
    for (const job of scope) {
      const list = await renderQueue();
      const current = list && queueEntries(list).find(entry => entry.job.id === job.id);
      if (!list) results.push({ job, status: "跳过", detail: "无法核实最新任务状态。 " + queueLoadError });
      else if (!current || current.blocked) {
        results.push({ job, status: "跳过", detail: current?.blocked || "任务记录已不存在" });
      } else {
        setProjectJob(job.projectId, "queue-retry");
        try {
          renderBusy();
          const pending = backend.jobRetry(job.id);
          renderQueue();
          const project = await pending;
          if (!project || project.id !== job.projectId) throw new Error("未收到重试完成的项目。");
          queueRetriedIds.add(job.id);
          const result = { job, status: "成功" };
          results.push(result);
          try { storeProject(project); }
          catch (error) { result.detail = "刷新项目失败。 " + errorText(error, "请重新打开项目查看。"); }
        } catch (error) {
          results.push({ job, status: "失败", detail: errorText(error, "重试失败。") });
        } finally {
          setProjectJob(job.projectId);
          renderBusy();
        }
      }
      paintQueueResults(results, scope.length);
    }
  } finally {
    queueRetryActive = false;
    await renderQueue();
    paintQueue();
  }
  if (scope.length === 1) {
    const [{ status, detail }] = results;
    toast(status === "成功" ? "重试成功" : "重试" + status + "。 " + detail, status !== "成功");
  } else {
    toast($("queue-result-summary").textContent, results.some(result => result.status !== "成功"));
  }
}

const queueRetryDialog = $("queue-retry-dialog");
$("queue-retry-all").addEventListener("click", () => {
  if (queueRetryActive || queueLoadError || queueRetryDialog.open) return;
  queueRetryScope = queueEntries(queueJobs).filter(entry => !entry.blocked).map(entry => entry.job);
  if (!queueRetryScope.length) return;
  const subtitleLength = queueRetryScope.reduce((total, job) => {
    const segments = projects.get(job.projectId)?.segments || [];
    return segments.reduce((count, segment) => count + String(segment.text || "").length, total);
  }, 0);
  const inputSize = subtitleLength ? "，涉及约 " + subtitleLength.toLocaleString() + " 个字幕字符" : "";
  $("queue-retry-scope").textContent = "将按下列顺序重试 " + queueRetryScope.length + " 项。状态变化的任务会跳过。";
  $("queue-retry-cost").textContent = "预计重新执行 " + queueRetryScope.length +
    " 次生成" + inputSize + "。每项可能调用模型多次，实际用量取决于模型、提示词和输出长度。";
  $("queue-retry-items").replaceChildren(...queueRetryScope.map(job => element("li", "", queueJobName(job))));
  queueRetryDialog.showModal();
});
$("queue-retry-cancel").addEventListener("click", () => queueRetryDialog.close());
$("queue-retry-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!queueRetryDialog.open) return;
  const scope = queueRetryScope;
  queueRetryScope = [];
  queueRetryDialog.close();
  retryQueueJobs(scope);
});
for (const [id, failedOnly] of [["queue-filter-all", false], ["queue-filter-failed", true]]) {
  $(id).addEventListener("click", () => {
    queueFailedOnly = failedOnly;
    paintQueue();
  });
}
$("queue-history").addEventListener("click", () => $("jobs-open").click());
$("queue-add").addEventListener("click", () => $("tab-add").click());
$("queue-refresh").addEventListener("click", () => renderQueue());

async function generateQueueBatch(input) {
  queueBatchesRunning += 1;
  try {
    const pending = backend.batchGenerate(input);
    renderQueue();
    return await pending;
  } finally {
    queueBatchesRunning -= 1;
    renderQueue();
  }
}

function setQueueCollapsed(collapsed, remember = true) {
  const card = $("queue-card");
  card.classList.toggle("collapsed", collapsed);
  $("queue-body").hidden = collapsed;
  $("queue-toggle").textContent = collapsed ? "+" : "–";
  $("queue-toggle").setAttribute("aria-expanded", String(!collapsed));
  $("queue-toggle").setAttribute("aria-label", collapsed ? "展开处理队列" : "收起处理队列");
  if (remember) sessionStorage.setItem("queue-user-toggled", collapsed ? "1" : "0");
}

$("queue-toggle").addEventListener("click", () => {
  setQueueCollapsed(!$("queue-card").classList.contains("collapsed"));
});

const ARTIFACT_LABELS = { srt: '字幕', vtt: 'VTT 字幕', txt: 'TXT 字幕', lrc: 'LRC 歌词', json: 'JSON 字幕', md: '笔记', 'translated-srt': '译文字幕', 'bilingual-srt': '双语字幕', 'cards-csv': '学习卡', clip: '视频片段', frame: '截图', burn: '烧录视频', podcast: '双人音频', courseware: '课件', image: '配图', vault: '笔记库' };

// 字幕工作室：逐句改字（Enter 分割 / 退格合并）、校对（通过 / 待改）、查找替换、
// 批量改错、智能分段、带预览的时间偏移、按语言导出与烧录前预览。
// 规矩同别处：renderStudio 只画，openStudio 才重置草稿；所有预览都走 IPC 调 studio.cjs，
// 保证「预览看到的」就是「保存下来的」。
let studioSegments = [];
let studioOriginal = [];
let studioReview = {};
let studioReviewOnly = false;
let studioMatches = [];
let studioMatchCursor = -1;
let studioRules = [{ find: "", replace: "" }];
let studioSuggestions = [];
let studioProofLog = [];
let studioHistory = [];
let studioFocusIndex = -1;
const STUDIO_HISTORY_LIMIT = 20;

// 工作室的撤销栈：只记批量操作（删句/分割/合并/替换/分段/分组/偏移/采纳/导入），
// 逐字输入交给输入框自己的撤销。
function studioSnapshot(label) {
  return { label, segments: studioSegments.map(segment => ({ ...segment })), review: { ...studioReview } };
}

function pushStudioHistory(label) {
  studioHistory.push(studioSnapshot(label));
  if (studioHistory.length > STUDIO_HISTORY_LIMIT) studioHistory.shift();
  syncStudioUndo();
}

function syncStudioUndo() {
  const button = $("studio-undo");
  if (!button) return;
  button.disabled = studioHistory.length === 0;
  button.title = studioHistory.length
    ? "撤销：" + studioHistory[studioHistory.length - 1].label + "（Ctrl+Z）"
    : "没有可撤销的操作（Ctrl+Z）";
}

function undoStudio() {
  const last = studioHistory.pop();
  if (!last) { toast("没有可撤销的操作。"); return; }
  studioSegments = last.segments.map(segment => ({ ...segment }));
  studioReview = { ...last.review };
  studioDirty = true;
  renderStudio();
  syncStudioUndo();
  toast("已撤销：" + last.label);
}
let studioIncoming = null;
let studioFindToken = 0;
let studioSplitTimer = 0;
let studioGroupTimer = 0;
let studioOffsetTimer = 0;
let studioDirty = false;
let studioPage = 0;
const STUDIO_PAGE_SIZE = 300;

const STUDIO_REVIEW_LABELS = { ok: "已通过", fix: "待改" };

function studioDirection() {
  return document.querySelector('input[name="studio-shift-direction"]:checked')?.value || "later";
}

function studioStats() {
  let ok = 0;
  let fix = 0;
  for (const segment of studioSegments) {
    if (studioReview[segment.id] === "ok") ok += 1;
    else if (studioReview[segment.id] === "fix") fix += 1;
  }
  const total = studioSegments.length;
  return { total, ok, fix, todo: Math.max(0, total - ok - fix) };
}

function studioClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) * 10) / 10);
  const minutes = Math.floor(total / 60);
  const rest = (total - minutes * 60).toFixed(1);
  return String(minutes).padStart(2, "0") + ":" + rest.padStart(4, "0");
}

function renderStudioProgress() {
  const stats = studioStats();
  const parts = ["已审 " + (stats.ok + stats.fix) + "/" + stats.total + " 句"];
  if (stats.fix) parts.push("待改 " + stats.fix);
  if (stats.todo) parts.push("待审 " + stats.todo);
  $("studio-review-progress").textContent = parts.join(" · ");
  $("studio-review-progress").classList.toggle("done", stats.total > 0 && stats.todo === 0 && stats.fix === 0);
}

function markStudioRow(index, extraClass) {
  const row = document.querySelector('#studio-list .studio-row[data-index="' + index + '"]');
  if (row && extraClass) row.classList.add(extraClass);
  return row;
}

function setStudioState(id, state) {
  if (studioReview[id] === state) delete studioReview[id];
  else studioReview[id] = state;
  studioDirty = true;
  renderStudio();
}

function studioRow(segment, index) {
  const row = element("div", "studio-row");
  row.dataset.index = String(index);
  const state = studioReview[segment.id] || "";
  if (state) row.classList.add("review-" + state);

  const badge = element("button", "studio-index", String(index + 1));
  badge.type = "button";
  badge.title = "跳到这一句";
  badge.addEventListener("click", () => { studioFocusIndex = index; seekStudio(segment.start, segment.id); });
  badge.addEventListener("dblclick", () => { seekStudio(segment.start, segment.id); const player = $("studio-media"); if (player && !player.hidden) player.play().catch(() => {}); });

  const start = element("input", "studio-time");
  start.type = "number";
  start.step = "0.1";
  start.min = "0";
  start.value = String(segment.start);
  start.title = "开始秒数";
  const end = element("input", "studio-time");
  end.type = "number";
  end.step = "0.1";
  end.min = "0";
  end.value = String(segment.end);
  end.title = "结束秒数";

  const text = element("input", "studio-text");
  text.value = segment.text;
  text.title = "改字：Enter 从光标分割，光标在句首按退格并入上一句";

  const pass = element("button", "studio-review", "✓");
  pass.type = "button";
  pass.title = state === "ok" ? "取消「已通过」" : "校对通过";
  pass.setAttribute("aria-pressed", String(state === "ok"));
  pass.addEventListener("click", () => setStudioState(segment.id, "ok"));

  const fix = element("button", "studio-review", "✗");
  fix.type = "button";
  fix.title = state === "fix" ? "取消「待改」" : "标为待改";
  fix.setAttribute("aria-pressed", String(state === "fix"));
  fix.addEventListener("click", () => setStudioState(segment.id, "fix"));

  const jump = element("button", "text-button", "跳转");
  jump.type = "button";
  jump.addEventListener("click", () => { studioFocusIndex = index; seekStudio(Number(start.value) || segment.start, segment.id); });
  // 漏了一句时不用去拆相邻句：在这句后面插一条空句子，再改字和时间。
  const insert = element("button", "text-button", "插入");
  insert.type = "button";
  insert.title = "在这一句后面插入一句";
  insert.addEventListener("click", () => insertStudioRow(index));
  const remove = element("button", "text-button", "删除");
  remove.type = "button";
  remove.addEventListener("click", () => {
    if (studioSegments.length === 1) { toast("至少留一句字幕，不能全删。", true); return; }
    pushStudioHistory("删除第 " + (index + 1) + " 句");
    studioSegments.splice(index, 1);
    delete studioReview[segment.id];
    studioDirty = true;
    renderStudio();
  });

  start.addEventListener("change", () => { studioSegments[index].start = Number(start.value); studioDirty = true; renderStudioPreview(); });
  end.addEventListener("change", () => { studioSegments[index].end = Number(end.value); studioDirty = true; renderStudioPreview(); });
  text.addEventListener("input", () => { studioSegments[index].text = text.value; studioDirty = true; });
  text.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      splitStudioRow(index, text.selectionStart);
      return;
    }
    if (event.key === "Backspace" && text.selectionStart === 0 && text.selectionEnd === 0 && index > 0) {
      event.preventDefault();
      mergeStudioRow(index, "up");
    }
  });

  row.append(badge, start, end, text, pass, fix, jump, insert, remove);
  return row;
}

/**
 * 在某一句后面插入一条空句子：时间从这句结束开始，最多占到下一句开始，
 * 默认 1.5 秒；新的句子编号是新的 uuid，校对状态留空等着审。
 */
function insertStudioRow(index) {
  const current = studioSegments[index];
  if (!current) return;
  const next = studioSegments[index + 1];
  const start = Number(current.end) || 0;
  const limit = next && Number.isFinite(next.start) && next.start > start ? next.start : start + 1.5;
  const end = Math.min(start + 1.5, limit);
  if (!(end > start)) { toast("这句后面没有空档，先调一下时间再插入。", true); return; }
  pushStudioHistory("插入句子");
  studioSegments.splice(index + 1, 0, {
    id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()),
    start: Math.round(start * 1000) / 1000,
    end: Math.round(end * 1000) / 1000,
    text: "（新句子）",
    marked: false
  });
  studioDirty = true;
  renderStudio();
  // 插完直接把光标放到新句子那一行，改字不用再找。
  const row = document.querySelector('#studio-list .studio-row[data-index="' + (index + 1) + '"] input.studio-text');
  if (row) {
    row.focus();
    row.select?.();
    row.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function visibleStudioRows() {
  const rows = [];
  studioSegments.forEach((segment, index) => {
    if (studioReviewOnly && studioReview[segment.id] === "ok") return;
    rows.push([segment, index]);
  });
  return rows;
}

function renderStudio() {
  const host = $("studio-list");
  const visible = visibleStudioRows();
  // 长项目分页显示：一次最多画 300 行，免得几千句一起进 DOM 卡住窗口。
  const pages = Math.max(1, Math.ceil(visible.length / STUDIO_PAGE_SIZE));
  if (studioPage > pages - 1) studioPage = pages - 1;
  if (studioPage < 0) studioPage = 0;
  const from = studioPage * STUDIO_PAGE_SIZE;
  const slice = visible.slice(from, from + STUDIO_PAGE_SIZE);
  const rows = slice.map(([segment, index]) => studioRow(segment, index));
  if (!rows.length) {
    rows.push(element("p", "panel-hint", studioReviewOnly ? "没有待审的句子了，全部审完。" : "这个项目没有字幕。"));
  }
  host.replaceChildren(...rows);
  $("studio-count").textContent = "共 " + studioSegments.length + " 句" +
    (studioReviewOnly ? "，待审 " + visible.length + " 句" : "") +
    (visible.length > STUDIO_PAGE_SIZE ? "（第 " + (from + 1) + "–" + (from + slice.length) + " 句）" : "");
  $("studio-pager").hidden = visible.length <= STUDIO_PAGE_SIZE;
  $("studio-page-info").textContent = "第 " + (from + 1) + "–" + (from + slice.length) + " 句 / 共 " + visible.length + " 句";
  $("studio-page-prev").disabled = studioPage === 0;
  $("studio-page-next").disabled = studioPage >= pages - 1;
  renderStudioProgress();
  syncStudioExportLayers();
  $("studio-review-only").checked = studioReviewOnly;
  renderStudioPreview();
}

function goStudioPage(next) {
  const total = visibleStudioRows().length;
  const pages = Math.max(1, Math.ceil(total / STUDIO_PAGE_SIZE));
  studioPage = Math.min(Math.max(0, next), pages - 1);
  renderStudio();
  $("studio-list").scrollIntoView({ block: "start", behavior: "smooth" });
}

// 时间偏移与智能分段的预览都从这里刷新，参数一改就重算。
function renderStudioPreview() {
  clearTimeout(studioOffsetTimer);
  studioOffsetTimer = setTimeout(previewStudioOffset, 220);
  clearTimeout(studioSplitTimer);
  studioSplitTimer = setTimeout(previewStudioSplit, 220);
  clearTimeout(studioGroupTimer);
  studioGroupTimer = setTimeout(previewStudioGroup, 220);
}

async function previewStudioOffset() {
  const node = $("studio-offset-preview");
  const seconds = Number($("studio-shift").value);
  if (!Number.isFinite(seconds) || seconds <= 0) { node.textContent = ""; return; }
  try {
    const result = await backend.studioCompute("offset", { segments: studioSegments, seconds, direction: studioDirection() });
    if (!result.first) { node.textContent = ""; return; }
    let text = "第 1 句：" + studioClock(result.first.before) + " → " + studioClock(result.first.after);
    if (result.clamped.length) text += "；有 " + result.clamped.length + " 句会被截到 00:00";
    node.textContent = text;
  } catch (error) {
    node.textContent = errorText(error, "无法预览偏移。");
  }
}

async function previewStudioSplit() {
  // 面板没打开就不用每画一次都算一遍。
  if ($("studio-panel-split").hidden) return;
  const node = $("studio-split-preview");
  try {
    const result = await backend.studioCompute("split", {
      segments: studioSegments,
      maxChars: Number($("studio-split-chars").value),
      maxWords: Number($("studio-split-words").value),
      maxDuration: Number($("studio-split-seconds").value)
    });
    const delta = result.after - result.before;
    node.textContent = result.before + " 句 → " + result.after + " 句" + (delta ? "（" + (delta > 0 ? "+" : "") + delta + "）" : "（这次参数下不用拆）");
  } catch (error) {
    node.textContent = errorText(error, "无法预览分段。");
  }
}

// 工作室自带一个小播放器：改字幕时能边听边看，「跳转」才有意义。
function prepareStudioMedia(project) {
  const player = $("studio-media");
  const hint = $("studio-watch-hint");
  if (project?.media) {
    if (player.getAttribute("src") !== project.media) player.setAttribute("src", project.media);
    player.hidden = false;
    hint.hidden = true;
  } else {
    player.removeAttribute("src");
    player.hidden = true;
    hint.hidden = false;
    hint.textContent = "这个项目没有关联媒体，只能改字幕。";
  }
}

// 逐句复听：记住「当前句」，开了循环就只在这一句里转。
let studioLoopId = null;

function seekStudio(time, segmentId = null) {
  const player = $("studio-media");
  if (segmentId) studioLoopId = segmentId;
  if (player && !player.hidden && player.getAttribute("src")) {
    const duration = Number.isFinite(player.duration) ? player.duration : Infinity;
    player.currentTime = Math.min(Number(time) || 0, duration);
  }
  seekTo(Number(time) || 0);
}

// 播到当前句结尾就回到句首；拖动/跳过头也算（暂停时同样生效）。
function loopStudioCue() {
  if (!$("studio-loop").checked || !studioLoopId) return;
  const segment = studioSegments.find(item => item.id === studioLoopId);
  const player = $("studio-media");
  if (!segment || !player) return;
  if (player.currentTime >= segment.end - 0.02) player.currentTime = segment.start;
}
$("studio-media").addEventListener("timeupdate", loopStudioCue);
$("studio-media").addEventListener("seeked", loopStudioCue);
$("studio-loop").addEventListener("change", () => {
  const player = $("studio-media");
  if ($("studio-loop").checked && player) player.play().catch(() => {});
});

function openStudio() {
  const project = selected();
  if (!project) return;
  if (!project.segments.length) { toast("这个项目没有字幕。", true); return; }
  prepareStudioMedia(project);
  studioOriginal = project.segments.map(segment => ({ ...segment }));
  studioSegments = project.segments.map(segment => ({ ...segment }));
  studioReview = { ...(project.review || {}) };
  studioReviewOnly = false;
  studioPage = 0;
  studioMatches = [];
  studioMatchCursor = -1;
  $("studio-shift").value = "0";
  document.querySelector('input[name="studio-shift-direction"][value="later"]').checked = true;
  $("studio-find-query").value = "";
  $("studio-find-replacement").value = "";
  $("studio-find-case").checked = false;
  $("studio-find-regex").checked = false;
  $("studio-find-status").textContent = "输入内容后会自动定位并标出该行。";
  $("studio-rule-status").textContent = "";
  studioRules = [{ find: "", replace: "" }];
  studioSuggestions = [];
  studioHistory = [];
  studioFocusIndex = -1;
  renderStudio();
  syncStudioUndo();
  studioProofLog = (project.proofread || []).filter(entry => studioSegments.some(segment => segment.id === entry.id));
  studioIncoming = null;
  renderStudioRules();
  renderStudioProof();
  renderStudioProofLog();
  $("studio-proof-status").textContent = "";
  for (const id of ["studio-panel-find", "studio-panel-rules", "studio-panel-split", "studio-panel-burn", "studio-panel-proof", "studio-panel-group", "studio-panel-import", "studio-panel-qc"]) $(id).hidden = true;
  $("studio-export-format").value = "srt";
  $("studio-export-layer").value = "plain";
  studioDirty = false;
  renderStudio();
}

async function splitStudioRow(index, offset) {
  const segment = studioSegments[index];
  if (!segment) return;
  const cut = Number(offset);
  if (!Number.isFinite(cut) || cut < 1 || cut >= String(segment.text).length) {
    toast("把光标放到句子里再按 Enter 分割。", true);
    return;
  }
  try {
    const result = await backend.studioCompute("split-cue", { segments: studioSegments, index, offset: cut });
    pushStudioHistory("分割第 " + (index + 1) + " 句");
    studioSegments.splice(index, 1, ...result.pieces.map(piece => ({ start: piece.start, end: piece.end, text: piece.text, id: piece.id, marked: piece.marked })));
    studioDirty = true;
    renderStudio();
    toast("已从光标处分割，记得保存");
  } catch (error) {
    toast(errorText(error, "无法分割这一句。"), true);
  }
}

async function mergeStudioRow(index, direction) {
  try {
    const result = await backend.studioCompute("merge", { segments: studioSegments, index, direction });
    pushStudioHistory("合并句子");
    studioSegments = result.segments.map(segment => ({ ...segment }));
    studioDirty = true;
    renderStudio();
    toast("已合并，记得保存");
  } catch (error) {
    toast(errorText(error, "无法合并这一句。"), true);
  }
}

async function saveStudio(options = {}) {
  const project = selected();
  if (!project) return;
  const invalidIndex = studioSegments.findIndex(segment => !Number.isFinite(segment.start) || !Number.isFinite(segment.end) ||
    segment.start < 0 || segment.end <= segment.start || !String(segment.text || "").trim());
  if (invalidIndex !== -1) {
    const segment = studioSegments[invalidIndex];
    const reason = !String(segment.text || "").trim() ? "文字为空"
      : segment.end <= segment.start ? "结束时间不晚于开始时间"
      : "时间无效";
    // 指出是哪一句、什么原因，并把那一行标出来、滚到眼前。
    const row = markStudioRow(invalidIndex, "invalid");
    if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
    for (const other of document.querySelectorAll('#studio-list .studio-row.invalid')) {
      if (other !== row) other.classList.remove("invalid");
    }
    toast("第 " + (invalidIndex + 1) + " 句" + reason + "，改好后再保存。", true);
    return;
  }
  try {
    const segments = studioSegments.map(segment => ({ start: segment.start, end: segment.end, text: segment.text, id: segment.id, marked: segment.marked }));
    const hadTranslation = Boolean(project.translation);
    const updated = await projectJob(project.id, "edit", () => backend.update(project.id, { segments, review: studioReview, proofread: studioProofLog }));
    if (updated) {
      studioDirty = false;
      studioOriginal = studioSegments.map(segment => ({ ...segment }));
      // 改字/拆并句会让逐句译文失去对应关系，主进程会把译文置空——这里说清楚。
      if (hadTranslation && !updated.translation) {
        toast("字幕文字改了，原来的译文已失效，需要重新翻译。", true);
      } else {
        toast("字幕已保存");
      }
    }
    // Ctrl+S 原地保存，不把人踢回工作区。
    if (!options.stay) gotoPage("content");
  } catch (error) {
    toast(errorText(error, "无法保存字幕。"), true);
  }
}

// ---------------------------------------------------------------- 查找替换

async function runStudioFind(jump = true) {
  const query = $("studio-find-query").value;
  const token = (studioFindToken += 1);
  if (!query) {
    studioMatches = [];
    studioMatchCursor = -1;
    for (const row of document.querySelectorAll("#studio-list .studio-row.hit")) row.classList.remove("hit");
    $("studio-find-status").textContent = "输入内容后会自动定位并标出该行。";
    return;
  }
  try {
    const result = await backend.studioCompute("find", {
      segments: studioSegments,
      query,
      caseSensitive: $("studio-find-case").checked,
      regex: $("studio-find-regex").checked
    });
    if (token !== studioFindToken) return;
    studioMatches = result.matches;
    studioMatchCursor = 0;
    for (const row of document.querySelectorAll("#studio-list .studio-row.hit")) row.classList.remove("hit");
    if (!studioMatches.length) {
      $("studio-find-status").textContent = "没有找到「" + query + "」。";
      return;
    }
    $("studio-find-status").textContent = "找到 " + studioMatches.length + " 处" + (result.truncated ? "（只列表前 500 处）" : "") + "，第 1 处。";
    for (const match of studioMatches) {
      markStudioRow(match.index, "hit");
    }
    if (jump) focusStudioMatch(0);
  } catch (error) {
    if (token !== studioFindToken) return;
    studioMatches = [];
    $("studio-find-status").textContent = errorText(error, "查找失败。");
  }
}

function focusStudioMatch(at) {
  if (!studioMatches.length) return;
  studioMatchCursor = (at + studioMatches.length) % studioMatches.length;
  const match = studioMatches[studioMatchCursor];
  const selector = '#studio-list .studio-row[data-index="' + match.index + '"]';
  let row = document.querySelector(selector);
  $("studio-find-status").textContent = "找到 " + studioMatches.length + " 处，第 " + (studioMatchCursor + 1) + " 处（第 " + (match.index + 1) + " 句）。";
  if (!row) {
    // 命中可能在别的页上（长项目每页 300 句），先翻过去再找。
    const visibleIndex = visibleStudioRows().findIndex(pair => pair[1] === match.index);
    if (visibleIndex >= 0) {
      const page = Math.floor(visibleIndex / STUDIO_PAGE_SIZE);
      if (page !== studioPage) {
        studioPage = page;
        renderStudio();
        row = document.querySelector(selector);
      }
    }
  }
  if (!row) {
    // 真被「只看待审」筛掉了才这么说。
    $("studio-find-status").textContent += " 这一句被「只看待审」筛掉了，取消筛选后才看得到。";
    return;
  }
  row.classList.add("hit-current");
  for (const other of document.querySelectorAll("#studio-list .studio-row.hit-current")) {
    if (other !== row) other.classList.remove("hit-current");
  }
  row.scrollIntoView({ block: "center", behavior: "smooth" });
}

async function replaceStudioMatches(only) {
  const query = $("studio-find-query").value;
  if (!query) { toast("先输入要查找的内容。", true); return; }
  const target = only && studioMatches.length ? studioMatches[studioMatchCursor] : undefined;
  try {
    const result = await backend.studioCompute("replace", {
      segments: studioSegments,
      query,
      replacement: $("studio-find-replacement").value,
      caseSensitive: $("studio-find-case").checked,
      regex: $("studio-find-regex").checked,
      only: target
    });
    if (!result.count) { toast("没有可替换的内容。", true); return; }
    pushStudioHistory("替换文字");
    studioSegments = result.segments.map(segment => ({ ...segment }));
    studioDirty = true;
    renderStudio();
    toast(only ? "替换了 1 处，记得保存" : "替换了 " + result.count + " 处，记得保存");
    await runStudioFind(false);
  } catch (error) {
    toast(errorText(error, "替换失败。"), true);
  }
}

// ---------------------------------------------------------------- 批量改错

function renderStudioRules() {
  const host = $("studio-rules-list");
  host.replaceChildren(...studioRules.map((rule, index) => {
    const row = element("div", "studio-rule");
    const find = element("input", "studio-rule-find");
    find.value = rule.find;
    find.placeholder = "查找（多个词用空格分隔）";
    find.addEventListener("input", () => { studioRules[index].find = find.value; });
    const replace = element("input", "studio-rule-replace");
    replace.value = rule.replace;
    replace.placeholder = "替换为";
    replace.addEventListener("input", () => { studioRules[index].replace = replace.value; });
    const remove = element("button", "text-button", "删除");
    remove.type = "button";
    remove.addEventListener("click", () => {
      studioRules.splice(index, 1);
      if (!studioRules.length) studioRules.push({ find: "", replace: "" });
      renderStudioRules();
    });
    row.append(find, element("span", "studio-rule-arrow", "→"), replace, remove);
    return row;
  }));
}

async function applyStudioRules() {
  const filled = studioRules.filter(rule => String(rule.find || "").trim());
  if (!filled.length) { toast("先填一条查找词。", true); return; }
  try {
    const result = await backend.studioCompute("rules", { segments: studioSegments, rules: filled });
    if (!result.count) { $("studio-rule-status").textContent = "这些规则一条也没命中。"; toast("没有命中的规则。", true); return; }
    pushStudioHistory("套用改错规则");
    studioSegments = result.segments.map(segment => ({ ...segment }));
    studioDirty = true;
    renderStudio();
    $("studio-rule-status").textContent = "共替换 " + result.count + " 处：" +
      result.detail.map(item => item.find + " → " + (item.replace || "（删除）") + " " + item.hits + " 处").join("；");
    toast("替换了 " + result.count + " 处，记得保存");
  } catch (error) {
    toast(errorText(error, "套用规则失败。"), true);
  }
}

// ---------------------------------------------------------------- 分段 / 导出 / 烧录预览

async function applyStudioSplit() {
  try {
    const result = await backend.studioCompute("split", {
      segments: studioSegments,
      maxChars: Number($("studio-split-chars").value),
      maxWords: Number($("studio-split-words").value),
      maxDuration: Number($("studio-split-seconds").value)
    });
    if (!result.changed) { toast("按当前参数不需要拆分。"); return; }
    pushStudioHistory("智能分段");
    studioSegments = result.segments.map(segment => ({
      id: segment.id, start: segment.start, end: segment.end, text: segment.text, marked: segment.marked
    }));
    studioDirty = true;
    renderStudio();
    toast("已拆成 " + result.after + " 句，记得保存");
  } catch (error) {
    toast(errorText(error, "分段失败。"), true);
  }
}

// 长项目校对：从当前位置往后找第一条还没通过（或标了待改）的句子，
// 需要时自动翻页，并把光标放进那一句的输入框。
function jumpNextUnreviewed() {
  const total = studioSegments.length;
  if (!total) return;
  const start = studioFocusIndex >= 0 ? studioFocusIndex + 1 : 0;
  let target = -1;
  for (let step = 0; step < total; step += 1) {
    const index = (start + step) % total;
    if (studioReview[studioSegments[index].id] !== "ok") { target = index; break; }
  }
  if (target === -1) { toast("没有待审的句子了，全部审完。"); return; }
  studioFocusIndex = target;
  const visibleIndex = visibleStudioRows().findIndex(pair => pair[1] === target);
  if (visibleIndex >= 0) studioPage = Math.floor(visibleIndex / STUDIO_PAGE_SIZE);
  renderStudio();
  const row = document.querySelector('#studio-list .studio-row[data-index="' + target + '"]');
  if (!row) {
    toast("这一条在「只看待审」的筛选之外，取消筛选后再跳。", true);
    return;
  }
  for (const other of document.querySelectorAll("#studio-list .studio-row.hit-current")) other.classList.remove("hit-current");
  row.classList.add("hit-current");
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.querySelector("input.studio-text")?.focus();
  seekStudio(studioSegments[target].start, studioSegments[target].id);
}

// ---------------------------------------------------------------- 字幕分组

function studioGroupOptions() {
  return {
    mode: $("studio-group-mode").value,
    size: Number($("studio-group-size").value),
    gap: Number($("studio-group-gap").value),
    maxChars: Number($("studio-group-chars").value)
  };
}

function syncStudioGroupInputs() {
  const mode = $("studio-group-mode").value;
  $("studio-group-size").disabled = mode !== "size";
  $("studio-group-gap").disabled = mode !== "gap";
  $("studio-group-chars").disabled = mode !== "chars";
}

async function previewStudioGroup() {
  if ($("studio-panel-group").hidden) return;
  try {
    const result = await backend.studioCompute("group", { segments: studioSegments, ...studioGroupOptions() });
    const delta = result.after - result.before;
    $("studio-group-preview").textContent = result.before + " 句 → " + result.after + " 句" +
      (delta ? "（" + (delta > 0 ? "+" : "") + delta + "）" : "（这样分组不变）");
  } catch (error) {
    $("studio-group-preview").textContent = errorText(error, "无法预览分组。");
  }
}

async function applyStudioGroup() {
  try {
    const result = await backend.studioCompute("group", { segments: studioSegments, ...studioGroupOptions() });
    if (!result.after || result.after === result.before) { toast("按当前方式不用分组。"); return; }
    pushStudioHistory("字幕分组");
    studioSegments = result.segments.map(segment => ({
      id: segment.id, start: segment.start, end: segment.end, text: segment.text, marked: segment.marked
    }));
    studioDirty = true;
    renderStudio();
    toast("已并成 " + result.after + " 条，记得保存");
  } catch (error) {
    toast(errorText(error, "分组失败。"), true);
  }
}

// ---------------------------------------------------------------- 导入字幕

async function renderStudioImport() {
  if (!studioIncoming) return;
  const mode = $("studio-import-mode").value;
  let report;
  let merged = null;
  try {
    report = await backend.studioCompute("align", { segments: studioSegments, incoming: studioIncoming.segments });
    if (mode === "fill") {
      merged = await backend.studioCompute("merge-subtitles", {
        segments: studioSegments, incoming: studioIncoming.segments, mode
      });
    }
  } catch (error) {
    $("studio-import-summary").textContent = errorText(error, "无法读入这份字幕。");
    return;
  }
  const notes = ["「" + studioIncoming.name + "」共 " + report.incomingCount + " 句"];
  if (report.overlap) {
    notes.push(report.overlap + " 句和现有时间重叠，整体偏差中位数 " + report.medianShift + " 秒");
  } else {
    notes.push("一条都没和现有时间对上，可能是别的片子");
  }
  if (report.beyond) notes.push(report.beyond + " 句超出原片时长");
  if (merged) {
    notes.push("只补空缺：会新增 " + merged.added + " 条，跳过 " + merged.skipped + " 条重叠的");
  } else {
    notes.push("现有 " + report.currentCount + " 句会被整份替换");
  }
  $("studio-import-summary").textContent = notes.join("；") + "。开头几句是：";
  const skippedIds = new Set((merged?.skippedCues || []).map(cue => cue.id));
  $("studio-import-list").replaceChildren(...studioIncoming.segments.slice(0, 8).map((segment, index) => {
    const row = element("div", "studio-burn-row studio-import-row");
    row.append(
      element("span", "studio-burn-index", String(index + 1)),
      element("span", "studio-burn-time", studioClock(segment.start)),
      element("span", "studio-burn-text", segment.text)
    );
    // 只补空缺时，逐句标出「这一条会补进去」还是「和现有时间撞了、会跳过」。
    if (merged) {
      const skipped = skippedIds.has(segment.id);
      row.classList.toggle("missing", skipped);
      row.append(element("span", "studio-import-badge " + (skipped ? "skip" : "add"), skipped ? "跳过" : "补入"));
    }
    return row;
  }));
}

async function importStudioSubtitles() {
  try {
    const picked = await backend.subtitleFile();
    if (!picked) return;
    studioIncoming = picked;
    $("studio-import-mode").value = "replace";
    await renderStudioImport();
    toggleStudioPanel("studio-panel-import", true);
  } catch (error) {
    toast(errorText(error, "无法导入字幕。"), true);
  }
}

// ---------------------------------------------------------------- AI 校对

function renderStudioProof() {
  const host = $("studio-proof-list");
  $("studio-proof-adopt-all").hidden = studioSuggestions.length === 0;
  $("studio-proof-clear").hidden = studioSuggestions.length === 0;
  if (!studioSuggestions.length) { host.replaceChildren(); return; }
  host.replaceChildren(...studioSuggestions.map((item, index) => {
    const segment = studioSegments.find(entry => entry.id === item.id);
    const row = element("div", "studio-proof-row");
    row.append(
      element("span", "studio-proof-time", segment ? clockText(segment.start) : ""),
      element("span", "studio-proof-before", item.before),
      element("span", "studio-rule-arrow", "→"),
      element("span", "studio-proof-after", item.after)
    );
    const adopt = element("button", "text-button", "采纳");
    adopt.type = "button";
    adopt.addEventListener("click", () => adoptStudioSuggestion(index));
    const skip = element("button", "text-button", "忽略");
    skip.type = "button";
    skip.addEventListener("click", () => {
      studioSuggestions.splice(index, 1);
      renderStudioProof();
    });
    row.append(adopt, skip);
    return row;
  }));
}

function adoptStudioSuggestion(index) {
  const item = studioSuggestions[index];
  if (!item) return;
  const segment = studioSegments.find(entry => entry.id === item.id);
  if (segment) {
    pushStudioHistory("采纳 AI 建议");
    segment.text = item.after;
    studioDirty = true;
    studioProofLog.unshift({ id: item.id, before: item.before, after: item.after, at: new Date().toISOString() });
  }
  studioSuggestions.splice(index, 1);
  renderStudio();
  renderStudioProof();
  renderStudioProofLog();
  $("studio-proof-status").textContent = studioSuggestions.length
    ? "已采纳 1 条，还剩 " + studioSuggestions.length + " 条建议"
    : "已采纳 1 条，建议都处理完了，记得保存";
}

// 采纳记录：回看「AI 改了什么」，也能一键撤回。
function renderStudioProofLog() {
  const host = $("studio-proof-log");
  const hint = $("studio-proof-log-hint");
  const entries = studioProofLog.filter(entry => studioSegments.some(segment => segment.id === entry.id)).slice(0, 20);
  hint.hidden = entries.length === 0;
  if (!entries.length) { host.replaceChildren(); return; }
  host.replaceChildren(...entries.map(entry => {
    const segment = studioSegments.find(item => item.id === entry.id);
    const row = element("div", "studio-proof-row");
    row.append(
      element("span", "studio-proof-time", segment ? clockText(segment.start) : ""),
      element("span", "studio-proof-before", entry.before),
      element("span", "studio-rule-arrow", "→"),
      element("span", "studio-proof-after", entry.after)
    );
    const undo = element("button", "text-button", "撤回");
    undo.type = "button";
    undo.title = "把这一句改回采纳前的样子";
    undo.addEventListener("click", () => {
      const target = studioSegments.find(item => item.id === entry.id);
      const at = studioProofLog.indexOf(entry);
      if (!target) { toast("这一句已经不在了。", true); return; }
      // 只在「这一句还是 AI 改完的样子」时允许撤回，免得覆盖用户后来手改的内容。
      if (target.text !== entry.after) { toast("这一句后来又改过，撤不回 AI 那一次了。", true); return; }
      target.text = entry.before;
      if (at !== -1) studioProofLog.splice(at, 1);
      studioDirty = true;
      renderStudio();
      renderStudioProofLog();
      toast("已撤回这一句的 AI 修改");
    });
    row.append(undo);
    return row;
  }));
}

async function runStudioProof() {
  const project = selected();
  if (!project) return;
  const status = $("studio-proof-status");
  const button = $("studio-proof-run");
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = "正在校对 " + studioSegments.length + " 句…（会调用模型，按你的模型设置计费）";
  // 分批校对时主进程会推进度；订阅只活这一次，收尾一定退订。
  const stopProgress = typeof backend.onProofreadProgress === "function"
    ? backend.onProofreadProgress(({ done, total }) => {
      if (done < total) status.textContent = "正在校对第 " + done + "/" + total + " 批…";
    })
    : () => {};
  try {
    const result = await backend.proofread(project.id, { segments: studioSegments });
    studioSuggestions = result.items || [];
    renderStudioProof();
    status.textContent = studioSuggestions.length
      ? "校对 " + result.checked + " 句，建议改 " + studioSuggestions.length + " 句（分 " + result.batches + " 批）"
      : "校对 " + result.checked + " 句，没发现要改的地方。";
  } catch (error) {
    status.textContent = errorText(error, "校对失败。");
  } finally {
    stopProgress();
    button.disabled = false;
  }
}

// 没有译文时，导出层的「译文字幕 / 双语」应该是灰的，别让人点了才吃一个报错。
function syncStudioExportLayers() {
  const project = selected();
  const hasTranslation = Boolean(project?.translation);
  for (const option of $("studio-export-layer").options) {
    if (option.value === "plain") continue;
    option.disabled = !hasTranslation;
  }
  if (!hasTranslation && $("studio-export-layer").value !== "plain") $("studio-export-layer").value = "plain";
}

async function exportStudioSubtitles(all) {
  const project = selected();
  if (!project) return;
  const layer = $("studio-export-layer").value;
  if (layer !== "plain" && !project.translation) { toast("这个项目还没有译文，先翻译字幕。", true); return; }
  // 一次写五个文件是同步循环，句子多时点下去会停一下，给个按钮态免得以为没反应。
  const button = all ? $("studio-export-all") : $("studio-export");
  if (button.disabled) return;
  // 导出译文层时先数一数缺译文的句子，导完在提示里说清楚，别让人以为文件是完整的。
  const missing = layer === "plain" ? 0 : project.segments.filter(segment =>
    !String(project.translation?.items?.[segment.id] || "").trim()).length;
  const missingNote = missing ? "，但有 " + missing + " 句缺译文" : "";
  const label = button.textContent;
  button.disabled = true;
  button.textContent = all ? "正在导出 5 种…" : "正在导出…";
  try {
    if (all) {
      const result = await backend.exportAllSubtitles(project.id, { layer });
      if (result) toast("五种格式已导出到 " + result.folder + missingNote, Boolean(missing));
      return;
    }
    const saved = await backend.exportFile(project.id, $("studio-export-format").value, { layer });
    if (saved) toast("字幕已导出" + missingNote, Boolean(missing));
  } catch (error) {
    toast(errorText(error, "导出失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function previewStudioBurn() {
  const project = selected();
  if (!project) return;
  toggleStudioPanel("studio-panel-burn", true);
  const summary = $("studio-burn-summary");
  const host = $("studio-burn-list");
  try {
    const preview = await backend.studioCompute("burn", {
      segments: studioSegments,
      layer: $("studio-export-layer").value,
      translation: project.translation?.items || null
    });
    const notes = ["将烧录 " + preview.burnable + " 句"];
    if (preview.missing.length) notes.push("缺译文 " + preview.missing.length + " 句（先翻译再烧）");
    if (preview.skipped.length) notes.push("空句子跳过 " + preview.skipped.length + " 处");
    if (preview.tooLong.length) notes.push("超过两行 " + preview.tooLong.length + " 句");
    summary.textContent = notes.join(" · ");
    host.replaceChildren(...preview.rows.slice(0, 120).map(row => {
      const line = element("div", "studio-burn-row");
      line.classList.toggle("missing", row.missing);
      line.append(
        element("span", "studio-burn-index", String(row.index)),
        element("span", "studio-burn-time", studioClock(row.start)),
        element("span", "studio-burn-text", row.text || "（空）")
      );
      return line;
    }));
  } catch (error) {
    summary.textContent = errorText(error, "无法预览烧录内容。");
    host.replaceChildren();
  }
}

function toggleStudioPanel(id, force) {
  const panel = $(id);
  const next = force === undefined ? panel.hidden : force;
  for (const other of ["studio-panel-find", "studio-panel-rules", "studio-panel-split", "studio-panel-burn", "studio-panel-proof", "studio-panel-group", "studio-panel-import", "studio-panel-qc"]) {
    if (other !== id) $(other).hidden = true;
  }
  panel.hidden = !next;
  if (!panel.hidden && id === "studio-panel-split") previewStudioSplit();
  if (!panel.hidden && id === "studio-panel-group") { syncStudioGroupInputs(); previewStudioGroup(); }
  return !panel.hidden;
}

$("studio-open").addEventListener("click", () => { gotoPage("studio"); openStudio(); });
$("studio-close").addEventListener("click", () => {
  // 直接走人不保存时至少提醒一句，别让人以为改的已经落盘了。
  if (studioDirty) toast("字幕工作室里还有没保存的改动", true);
  studioDirty = false;
  gotoPage("content");
});
$("studio-save").addEventListener("click", () => saveStudio());
$("studio-undo").addEventListener("click", undoStudio);
document.addEventListener("keydown", event => {
  if (activePage !== "studio") return;
  const key = event.key.toLowerCase();
  const inField = /^(input|textarea|select)$/i.test(event.target?.tagName || "");
  // Ctrl/⌘+Z 撤销批量操作；输入框里交给浏览器自己的文字撤销。
  if ((event.ctrlKey || event.metaKey) && key === "z" && !event.shiftKey && !inField) {
    event.preventDefault();
    undoStudio();
    return;
  }
  // Ctrl/⌘+S 原地保存，不跳回工作区。
  if ((event.ctrlKey || event.metaKey) && key === "s") {
    event.preventDefault();
    saveStudio({ stay: true });
    return;
  }
  // Esc 先收面板，再不管。
  if (event.key === "Escape") {
    for (const id of ["studio-panel-find", "studio-panel-rules", "studio-panel-split", "studio-panel-burn", "studio-panel-proof", "studio-panel-group", "studio-panel-import", "studio-panel-qc"]) {
      if (!$(id).hidden) { $(id).hidden = true; return; }
    }
  }
});
$("studio-reset").addEventListener("click", () => {
  if (!studioOriginal.length) return;
  studioSegments = studioOriginal.map(segment => ({ ...segment }));
  studioReview = { ...(selected()?.review || {}) };
  renderStudio();
  toast("已放弃这次的改动");
});
$("studio-review-only").addEventListener("change", () => {
  studioReviewOnly = $("studio-review-only").checked;
  studioPage = 0;
  renderStudio();
});
$("studio-page-prev").addEventListener("click", () => goStudioPage(studioPage - 1));
$("studio-page-next").addEventListener("click", () => goStudioPage(studioPage + 1));
$("studio-page-go").addEventListener("click", () => {
  const target = Number($("studio-page-jump").value);
  if (!Number.isFinite(target) || target < 1) { toast("填一个句号再跳。", true); return; }
  goStudioPage(Math.floor((target - 1) / STUDIO_PAGE_SIZE));
});
$("studio-review-next").addEventListener("click", jumpNextUnreviewed);
$("studio-review-all").addEventListener("click", () => {
  for (const segment of studioSegments) studioReview[segment.id] = "ok";
  studioDirty = true;
  renderStudio();
  toast("已把 " + studioSegments.length + " 句都标为通过，记得保存");
});
$("studio-shift-apply").addEventListener("click", async () => {
  const seconds = Number($("studio-shift").value);
  if (!Number.isFinite(seconds) || seconds <= 0) { toast("请输入要偏移的秒数。", true); return; }
  try {
    const result = await backend.studioCompute("offset", { segments: studioSegments, seconds, direction: studioDirection() });
    pushStudioHistory("时间偏移 " + seconds + " 秒");
    studioSegments = result.segments.map(segment => ({ ...segment }));
    studioDirty = true;
    renderStudio();
    toast("已" + (studioDirection() === "later" ? "延后" : "提前") + seconds + " 秒" +
      (result.clamped.length ? "，" + result.clamped.length + " 句被截到 00:00" : "") + "，记得保存");
  } catch (error) {
    toast(errorText(error, "偏移失败。"), true);
  }
});
$("studio-tool-find").addEventListener("click", () => {
  if (toggleStudioPanel("studio-panel-find")) $("studio-find-query").focus();
});
$("studio-tool-rules").addEventListener("click", () => toggleStudioPanel("studio-panel-rules"));
// 并成整句：转写常把一句话切成几段（英文尤其明显），这里按句末标点并回去。
$("studio-join").addEventListener("click", async () => {
  if (!studioSegments.length) return;
  try {
    const result = await backend.studioCompute("merge-sentences", { segments: studioSegments, maxChars: 90 });
    if (!result?.merged) { toast("没有需要合并的句子。"); return; }
    pushStudioHistory("并成整句（" + result.merged + " 处）");
    studioSegments = result.segments;
    studioDirty = true;
    studioFocusIndex = -1;
    renderStudio();
    renderStudioPreview();
    toast("并了 " + result.merged + " 处，现在 " + studioSegments.length + " 句");
  } catch (error) {
    toast(errorText(error, "并成整句失败。"), true);
  }
});

$("studio-tool-split").addEventListener("click", () => toggleStudioPanel("studio-panel-split"));
$("studio-tool-proof").addEventListener("click", () => toggleStudioPanel("studio-panel-proof"));
$("studio-tool-qc")?.addEventListener("click", () => toggleStudioPanel("studio-panel-qc"));
$("studio-qc-run")?.addEventListener("click", async () => {
  const project = selected();
  const listEl = $("studio-qc-list");
  const summaryEl = $("studio-qc-summary");
  if (!studioSegments.length) {
    if (summaryEl) summaryEl.textContent = "当前没有可体检的字幕。";
    return;
  }
  if (summaryEl) summaryEl.textContent = "正在体检…";
  try {
    const translation = project?.translation?.items || null;
    const glossary = $("studio-qc-glossary")?.value || "";
    const report = await backend.studioCompute("lint", {
      segments: studioSegments,
      translation,
      glossary
    });
    const issues = Array.isArray(report?.issues) ? report.issues : [];
    const c = report?.counts || {};
    if (summaryEl) {
      summaryEl.textContent = issues.length
        ? `共发现 ${issues.length} 处问题（重叠 ${c.overlap || 0} · 时长 ${c.duration || 0} · 行宽 ${c.length || 0} · 缺译 ${c.missingTranslation || 0} · 术语 ${c.glossary || 0}）`
        : `体检通过：已检查 ${report?.checked || studioSegments.length} 句，未发现明显问题。`;
    }
    if (listEl) {
      listEl.replaceChildren(...issues.slice(0, 120).map(item => {
        const btn = element("button", "qc-issue-row");
        btn.type = "button";
        const tag = element("span", item.severity === "error" ? "qc-issue-err" : "qc-issue-warn", `#${item.cueNumber} · ${clockText(item.start)}`);
        const msg = element("span", "", item.message);
        btn.append(tag, msg);
        btn.addEventListener("click", () => {
          studioFocusIndex = item.index;
          studioPage = Math.floor(item.index / STUDIO_PAGE_SIZE);
          renderStudio();
          if (selected()?.media) {
            const media = $("studio-media");
            if (media) media.currentTime = Math.max(0, Number(item.start) || 0);
          }
        });
        return btn;
      }));
    }
  } catch (error) {
    if (summaryEl) summaryEl.textContent = errorText(error, "字幕体检失败。");
  }
});
$("studio-tool-group").addEventListener("click", () => toggleStudioPanel("studio-panel-group"));
$("studio-tool-import").addEventListener("click", importStudioSubtitles);
$("studio-import-cancel").addEventListener("click", () => { studioIncoming = null; toggleStudioPanel("studio-panel-import", false); });
$("studio-import-apply").addEventListener("click", async () => {
  if (!studioIncoming) return;
  const mode = $("studio-import-mode").value;
  try {
    const merged = await backend.studioCompute("merge-subtitles", {
      segments: studioSegments, incoming: studioIncoming.segments, mode
    });
    pushStudioHistory(mode === "replace" ? "导入字幕（替换）" : "导入字幕（补空缺）");
    studioSegments = merged.segments.map(segment => ({ ...segment }));
    // 整份替换会换掉全部编号，旧的校对结论对不上；只补空缺则原句子还在，结论留着。
    if (mode === "replace") studioReview = {};
    studioDirty = true;
    studioIncoming = null;
    toggleStudioPanel("studio-panel-import", false);
    renderStudio();
    toast(mode === "replace" ? "已换成导入的字幕，记得保存" : "补进 " + merged.added + " 条，记得保存");
  } catch (error) {
    toast(errorText(error, "导入失败。"), true);
  }
});
$("studio-import-mode").addEventListener("change", () => { renderStudioImport(); });
$("studio-group-mode").addEventListener("change", () => { syncStudioGroupInputs(); previewStudioGroup(); });
for (const id of ["studio-group-size", "studio-group-gap", "studio-group-chars"]) {
  $(id).addEventListener("input", previewStudioGroup);
}
$("studio-group-apply").addEventListener("click", applyStudioGroup);
$("studio-group-reset").addEventListener("click", () => {
  if (!studioOriginal.length) return;
  studioSegments = studioOriginal.map(segment => ({ ...segment }));
  studioDirty = true;
  renderStudio();
  toast("已恢复到进入工作室时的字幕");
});
$("studio-proof-run").addEventListener("click", runStudioProof);
$("studio-proof-clear").addEventListener("click", () => {
  studioSuggestions = [];
  renderStudioProof();
  $("studio-proof-status").textContent = "已清空建议，字幕没有改动。";
});
$("studio-proof-adopt-all").addEventListener("click", () => {
  let adopted = 0;
  if (studioSuggestions.length) pushStudioHistory("全部采纳 AI 建议");
  for (const item of studioSuggestions) {
    const segment = studioSegments.find(entry => entry.id === item.id);
    if (!segment) continue;
    segment.text = item.after;
    studioProofLog.unshift({ id: item.id, before: item.before, after: item.after, at: new Date().toISOString() });
    adopted += 1;
  }
  studioSuggestions = [];
  if (adopted) studioDirty = true;
  renderStudio();
  renderStudioProof();
  renderStudioProofLog();
  $("studio-proof-status").textContent = "已采纳 " + adopted + " 条，记得保存";
});
$("studio-find-query").addEventListener("input", () => runStudioFind(true));
$("studio-find-query").addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  focusStudioMatch(studioMatchCursor + (event.shiftKey ? -1 : 1));
});
document.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" || activePage !== "studio") return;
  event.preventDefault();
  if (toggleStudioPanel("studio-panel-find", true)) $("studio-find-query").focus();
});
$("studio-find-case").addEventListener("change", () => runStudioFind(true));
$("studio-find-regex").addEventListener("change", () => runStudioFind(true));
$("studio-find-prev").addEventListener("click", () => focusStudioMatch(studioMatchCursor - 1));
$("studio-find-next").addEventListener("click", () => focusStudioMatch(studioMatchCursor + 1));
$("studio-find-one").addEventListener("click", () => replaceStudioMatches(true));
$("studio-find-all").addEventListener("click", () => replaceStudioMatches(false));
$("studio-rule-add").addEventListener("click", () => { studioRules.push({ find: "", replace: "" }); renderStudioRules(); });
$("studio-rule-apply").addEventListener("click", applyStudioRules);
$("studio-split-chars").addEventListener("input", renderStudioPreview);
$("studio-split-words").addEventListener("input", renderStudioPreview);
$("studio-split-seconds").addEventListener("input", renderStudioPreview);
$("studio-split-apply").addEventListener("click", applyStudioSplit);
$("studio-split-reset").addEventListener("click", () => {
  if (!studioOriginal.length) return;
  studioSegments = studioOriginal.map(segment => ({ ...segment }));
  renderStudio();
  toast("已恢复到进入工作室时的字幕");
});
$("studio-export").addEventListener("click", () => exportStudioSubtitles(false));
$("studio-export-all").addEventListener("click", () => exportStudioSubtitles(true));
$("studio-burn-preview").addEventListener("click", previewStudioBurn);
$("studio-translate").addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  // 译文是按「已保存的字幕」逐句生成的，草稿没落盘就翻译会对不上。
  if (studioDirty) { toast("先把工作室里的改动保存，再翻译字幕。", true); return; }
  if (!studioSegments.length) { toast("这个项目还没有字幕。", true); return; }
  const field = editField("目标语言", project.translation?.language || "英语", { properties: { maxLength: 100 } });
  openEdit("翻译字幕", [field.field], async () => {
    const saved = await projectJob(project.id, "translate", () => backend.translate(project.id, field.input.value));
    // 翻完立刻让「译文字幕 / 双语」两个导出层可选，不用重进工作室。
    if (saved) syncStudioExportLayers();
    return saved;
  }, "开始翻译");
});
$("studio-shift").addEventListener("input", renderStudioPreview);
for (const radio of document.querySelectorAll('input[name="studio-shift-direction"]')) {
  radio.addEventListener("change", renderStudioPreview);
}
for (const button of document.querySelectorAll(".studio-quick button[data-shift]")) {
  button.addEventListener("click", () => {
    $("studio-shift").value = button.dataset.shift;
    renderStudioPreview();
  });
}

async function openJobs() {
  await renderQueue(true);
}

function paintJobHistory(entries) {
  const host = $("jobs-list");
  const scrollTop = host.scrollTop;
  const rows = entries.map(entry => {
    const { job, status, blocked } = entry;
    const row = element("div", "artifact-row job-history-row");
    const title = element("span", "artifact-title", job.projectTitle || "未命名项目");
    row.append(element("span", "artifact-kind", queueKind(job)), title, element("span", "artifact-time", status));
    if (!blocked) row.append(queueRetryButton(entry, "text-button"));
    if (job.status === "fail") {
      const reason = job.error || "任务未记录失败原因。";
      row.append(element("p", "queue-meta job-history-reason", entry.failed && blocked ? reason + " · " + blocked : reason));
    }
    return row;
  });
  if (queueLoadError) {
    const warning = element("p", "panel-hint", "读取任务记录失败。 " + queueLoadError);
    warning.setAttribute("role", "alert");
    rows.unshift(warning);
  } else if (!rows.length) {
    rows.push(element("p", "panel-hint", "还没有任务记录。生成笔记或学习内容后会出现在这里。"));
  }
  host.replaceChildren(...rows);
  host.scrollTop = scrollTop;
}

$("jobs-open").addEventListener("click", () => gotoPage("history"));
$("jobs-close").addEventListener("click", () => gotoPage("content"));

let webSummary = "";

$("web-open").addEventListener("click", () => {
  $("web-url").value = "";
  $("web-output").textContent = "";
  $("web-output").hidden = true;
  $("web-save").hidden = true;
  webSummary = "";
  gotoPage("webpage");
  setTimeout(() => $("web-url").focus(), 0);
});
$("web-close").addEventListener("click", () => gotoPage("content"));
$("web-run").addEventListener("click", async () => {
  const url = $("web-url").value.trim();
  if (!url) { toast("先粘贴网页地址。", true); return; }
  const button = $("web-run");
  button.disabled = true;
  button.textContent = "抓取中…";
  try {
    const result = await backend.summarizeWeb({ url });
    webSummary = result.markdown;
    $("web-output").textContent = result.markdown;
    $("web-output").hidden = false;
    $("web-save").hidden = false;
    toast("网页已整理，可以保存了");
  } catch (error) {
    toast(errorText(error, "网页总结失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = "总结网页";
  }
});
$("web-save").addEventListener("click", async () => {
  if (!webSummary) return;
  try {
    if (await backend.saveText({ text: webSummary, name: "网页总结" })) toast("已保存");
  } catch (error) {
    toast(errorText(error, "保存失败。"), true);
  }
});

let polished = "";

$("write-open").addEventListener("click", () => {
  $("write-input").value = "";
  $("write-output").textContent = "";
  $("write-output").hidden = true;
  $("write-save").hidden = true;
  polished = "";
  gotoPage("polish");
  setTimeout(() => $("write-input").focus(), 0);
});
$("write-close").addEventListener("click", () => gotoPage("content"));
$("write-run").addEventListener("click", async () => {
  const text = $("write-input").value.trim();
  if (text.length < 10) { toast("至少写 10 个字再润色。", true); return; }
  const button = $("write-run");
  button.disabled = true;
  button.textContent = "生成中…";
  try {
    const result = await backend.polishText({ text, mode: $("write-mode").value });
    polished = result.markdown;
    $("write-output").textContent = result.markdown;
    $("write-output").hidden = false;
    $("write-save").hidden = false;
    toast("已生成，可以保存了");
  } catch (error) {
    toast(errorText(error, "生成失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = "生成";
  }
});
$("write-save").addEventListener("click", async () => {
  if (!polished) return;
  try {
    if (await backend.saveText({ text: polished, name: $("write-mode").value + "文稿" })) toast("已保存");
  } catch (error) {
    toast(errorText(error, "保存失败。"), true);
  }
});

$("merge-open").addEventListener("click", () => {
  const candidates = [...projects.values()].filter(project => project.media);
  if (candidates.length < 2) { toast("至少要有两个带媒体的项目。", true); return; }
  const list = element("div", "collection-choices");
  const options = candidates.map(project => {
    const label = element("label");
    const check = element("input");
    check.type = "checkbox";
    label.append(check, document.createTextNode(" " + project.title));
    list.append(label);
    return { project, check };
  });
  const hint = element("p", "", "按勾选顺序把这些视频拼成一个新项目，字幕时间会整体顺延。");
  const titleField = editField("合并后的标题", "", { properties: { maxLength: 120 } });
  openEdit("合并视频", [hint, list, titleField.field], async () => {
    const ids = options.filter(option => option.check.checked).map(option => option.project.id);
    if (ids.length < 2) throw new Error("至少勾选两个项目。");
    const merged = await backend.mergeProjects({ ids, title: titleField.input.value });
    await refreshProjects();
    if (merged?.id) await selectProject(merged.id);
    toast("已合并为「" + merged.title + "」");
    return true;
  }, "开始合并");
});

let librarySearchTimer = 0;
let librarySearchRequest = 0;
let transcribeProgress = null;

function isLibrarySearchPage() {
  return activePage === "search" && (!pageRouter || pageRouter.current().page === "search");
}

let lastSearchHitProjectIds = [];

async function runLibrarySearch() {
  clearTimeout(librarySearchTimer);
  if (!isLibrarySearchPage()) return;
  const request = ++librarySearchRequest;
  const query = $("library-query").value.trim();
  const scope = $("search-scope").value;
  const mode = $("search-mode")?.value || "bm25";
  const host = $("library-results");
  if (!query) {
    lastSearchHitProjectIds = [];
    host.replaceChildren(element("p", "panel-hint", "输入关键词，搜索所有项目的字幕。"));
    return;
  }
  const isCurrent = () => request === librarySearchRequest && isLibrarySearchPage() &&
    $("library-query").value.trim() === query && $("search-scope").value === scope &&
    ($("search-mode")?.value || "bm25") === mode;
  host.replaceChildren(element("p", "panel-hint", "正在搜索字幕…"));
  let results;
  try {
    const response = mode === "bm25"
      ? (scope ? await backend.searchLibrary(query, scope) : await backend.searchLibrary(query))
      : await backend.searchLibrary(query, scope || undefined, { mode, limit: 30 });
    results = response.results;
  } catch (error) {
    if (isCurrent()) {
      host.replaceChildren(element("p", "panel-hint", "搜索失败。" + errorText(error, "请稍后重试。")));
    }
    return;
  }
  if (!isCurrent()) return;
  lastSearchHitProjectIds = [...new Set(results.map(hit => hit.projectId).filter(Boolean))];
  if (!results.length) {
    host.replaceChildren(element("p", "panel-hint", "没有找到匹配的字幕。"));
    return;
  }
  host.replaceChildren(...results.map(hit => {
    const row = element("button", "artifact-row search-row");
    row.type = "button";
    row.title = hit.projectTitle + " · " + clockText(hit.start);
    const where = element("span", "artifact-kind", clockText(hit.start));
    const text = element("span", "artifact-title", hit.snippet);
    const score = element("span", "artifact-time", hit.score.toFixed(2));
    row.append(where, text, score);
    row.addEventListener("click", async () => {
      gotoPage("content");
      await selectProject(hit.projectId);
      seekTo(hit.start);
    });
    return row;
  }));
}

$("search-mode")?.addEventListener("change", () => runLibrarySearch());
$("search-rag-ask")?.addEventListener("click", async () => {
  const question = ($("search-rag-question")?.value || "").trim();
  const out = $("search-rag-answer");
  if (!question) {
    toast("请先输入跨库提问内容。", true);
    return;
  }
  const scope = $("search-scope")?.value || "";
  const candidateIds = scope
    ? [scope]
    : (lastSearchHitProjectIds.length
        ? lastSearchHitProjectIds.slice(0, 12)
        : [...projects.values()].filter(p => p.segments?.length).map(p => p.id).slice(0, 12));
  if (!candidateIds.length) {
    toast("当前没有带字幕的项目可用于跨库问答。", true);
    return;
  }
  if ($("search-rag-ask")) $("search-rag-ask").disabled = true;
  if (out) {
    out.hidden = false;
    out.textContent = `正在对 ${candidateIds.length} 个项目执行跨库 RAG 检索与回答…`;
  }
  try {
    const updated = await backend.askProjects(candidateIds[0], { projectIds: candidateIds, question });
    if (updated?.id) storeProject(updated);
    const answers = Array.isArray(updated?.collectionAnswers) ? updated.collectionAnswers : [];
    const latest = answers[answers.length - 1];
    if (out) {
      out.replaceChildren();
      out.append(element("div", "result-text", latest?.text || "未返回回答内容。"));
      if (Array.isArray(latest?.citations) && latest.citations.length) {
        const citeBar = element("div", "citations");
        for (const c of latest.citations.slice(0, 12)) {
          const proj = projects.get(c.projectId);
          const btn = element("button", "citation", `${proj?.title || c.projectId} [${clockText(c.time)}]`);
          btn.type = "button";
          btn.addEventListener("click", async () => {
            gotoPage("content");
            await selectProject(c.projectId);
            seekTo(c.time);
          });
          citeBar.append(btn);
        }
        out.append(citeBar);
      }
    }
  } catch (error) {
    if (out) out.textContent = errorText(error, "跨库问答失败。");
  } finally {
    if ($("search-rag-ask")) $("search-rag-ask").disabled = false;
  }
});

function prepareSearch() {
  if (!isLibrarySearchPage()) return;
  clearTimeout(librarySearchTimer);
  ++librarySearchRequest;
  $("library-query").value = "";
  const scope = $("search-scope");
  if (scope) {
    const all = element("option", "", "全部项目");
    all.value = "";
    scope.replaceChildren(all, ...[...projects.values()].map(project => {
      const option = element("option", "", project.title || "（无标题）");
      option.value = project.id;
      return option;
    }));
    scope.value = "";
  }
  $("library-results").replaceChildren(element("p", "panel-hint", "输入关键词，搜索所有项目的字幕。"));
  $("library-query").focus();
}

$("search-scope").addEventListener("change", () => runLibrarySearch());

$("search-open").addEventListener("click", () => gotoPage("search"));
$("library-query").addEventListener("input", () => {
  ++librarySearchRequest;
  clearTimeout(librarySearchTimer);
  if ($("library-query").value.trim()) librarySearchTimer = setTimeout(runLibrarySearch, 220);
  else runLibrarySearch();
});
$("library-query").addEventListener("keydown", event => {
  if (event.key === "Enter") { event.preventDefault(); runLibrarySearch(); }
});
$("search-close").addEventListener("click", () => gotoPage("content"));

async function openCollectionManager() {
  const host = $("collection-list");
  if (!collections.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有合集。用左栏合集栏的「+」新建。"));
  } else {
    host.replaceChildren(...collections.map(collection => {
      const row = element("div", "artifact-row");
      const name = element("span", "artifact-title", collection.name);
      const count = element("span", "artifact-kind", collection.projectIds.length + " 个项目");
      const rename = element("button", "text-button", "重命名");
      rename.type = "button";
      rename.addEventListener("click", () => {
        const field = editField("合集名称", collection.name, { properties: { maxLength: 100 } });
        openEdit("重命名合集", [field.field], async () => {
          await backend.collections({ action: "rename", id: collection.id, name: field.input.value });
          await refreshProjects();
          await openCollectionManager();
          toast("合集已重命名");
          return true;
        });
      });
      const remove = element("button", "text-button", "删除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        try {
          await backend.collections({ action: "delete", id: collection.id });
          await refreshProjects();
          await openCollectionManager();
        } catch (error) { toast(errorText(error, "无法删除合集。"), true); }
      });
      row.append(name, count, rename, remove);
      return row;
    }));
  }
}

$("collection-open").addEventListener("click", async () => {
  gotoPage("collections");
  await refreshProjects();
  await openCollectionManager();
});
$("collection-close").addEventListener("click", () => gotoPage("content"));

async function openTagManager() {
  let tags = [];
  try { tags = await backend.tagList(); } catch { tags = []; }
  const host = $("tag-list");
  if (!tags.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有标签。在项目头部的「标签」里添加，之后可以在这里统一改名或删除。"));
  } else {
    host.replaceChildren(...tags.map(entry => {
      const row = element("div", "artifact-row");
      const name = element("span", "artifact-title", entry.tag);
      const count = element("span", "artifact-kind", entry.count + " 个项目");
      const rename = element("button", "text-button", "重命名");
      rename.type = "button";
      rename.addEventListener("click", () => {
        const field = editField("新的标签名", entry.tag, { properties: { maxLength: 50 } });
        openEdit("重命名标签", [field.field], async () => {
          await backend.tagRename({ from: entry.tag, to: field.input.value });
          await refreshProjects();
          toast("标签已重命名");
          return true;
        });
      });
      const remove = element("button", "text-button", "删除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        try {
          await backend.tagDelete(entry.tag);
          await refreshProjects();
          await openTagManager();
          toast("标签已删除");
        } catch (error) { toast(errorText(error, "无法删除标签。"), true); }
      });
      row.append(name, count, rename, remove);
      return row;
    }));
  }
}

$("tag-open").addEventListener("click", () => { gotoPage("tags"); openTagManager(); });
$("tag-close").addEventListener("click", () => gotoPage("content"));

async function openArtifacts() {
  let list = [];
  try { list = await backend.exportList(); } catch { list = []; }
  const host = $("artifact-list");
  if (!list.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有导出过任何东西。导出笔记、片段、课件后会出现在这里。"));
  } else {
    const rows = list.slice(0, 200).map(entry => {
      const row = element("div", "artifact-row");
      const label = element("span", "artifact-kind", ARTIFACT_LABELS[entry.kind] || entry.kind);
      const name = element("span", "artifact-title", entry.projectTitle || entry.path.split(/[\\/]/).pop());
      name.title = entry.path;
      const when = element("span", "artifact-time", new Date(entry.at).toLocaleString("zh-CN", { hour12: false }));
      const open = element("button", "text-button", "打开");
      open.type = "button";
      open.addEventListener("click", async () => {
        try { await backend.exportOpen(entry.id); }
        catch (error) { toast(errorText(error, "无法打开这个文件。"), true); }
      });
      row.append(label, name, when, open);
      return row;
    });
    host.replaceChildren(...rows);
  }
}

$("artifact-open").addEventListener("click", () => { gotoPage("outputs"); openArtifacts(); });
$("artifact-close").addEventListener("click", () => gotoPage("content"));

$("tab-add").addEventListener("click", () => importFiles(null));

// 批量总结页：勾选项目 → 按当前提示词与参数依次生成。
function renderBatchPage() {
  const candidates = [...projects.values()].filter(project => project.segments.length || project.media);
  const rows = candidates.map(project => {
    const row = element("label", "batch-row");
    const check = element("input");
    check.type = "checkbox";
    check.dataset.projectId = project.id;
    check.dataset.hasSubtitles = project.segments.length ? "1" : "0";
    const statusText = project.segments.length
      ? project.segments.length + " 条字幕"
      : "待转写（生成时自动转字幕）";
    row.append(
      check,
      element("span", "artifact-title", project.title),
      element("span", "artifact-kind", statusText)
    );
    return row;
  });
  $("batch-checks").replaceChildren(...(rows.length ? rows : [element("p", "panel-hint", "还没有可总结的项目（需包含字幕或音视频）。")]));
  $("batch-prompt").value = prompt.value || "";
}

// 批量导出的结果：导出的列文件名，跳过的列原因（鼠标悬停看详情）。
// 单独一个容器，不和批量总结的结果互相覆盖（总结结果里还有「重试」按钮）。
function renderBatchExportResult(result) {
  const host = $("batch-export-result");
  if (!host) return;
  const rows = [];
  for (const file of result.files) {
    const row = element("div", "artifact-row library-row");
    row.append(
      element("span", "artifact-title", String(file).split(/[\\/]/).pop()),
      element("span", "artifact-kind ok", "已导出")
    );
    rows.push(row);
  }
  for (const item of result.skipped) {
    const row = element("div", "artifact-row library-row");
    const state = element("span", "artifact-kind bad", "跳过");
    state.title = item.reason || "";
    row.append(element("span", "artifact-title", item.title), state);
    rows.push(row);
  }
  host.replaceChildren(...(rows.length ? rows : [element("p", "panel-hint", "这一批没有可导出的字幕。")]));
}

// 设置页：转写模式与模型目录
let transcribeSettings = { transcribeProvider: "local", transcribeSize: "small", whisperModelDir: "" };

function renderTranscribeSettings(state) {
  const updated = window.PiankeUI?.renderTranscribePanel?.(state, $);
  if (updated) transcribeSettings = updated;
}

$("transcribe-save").addEventListener("click", async () => {
  try {
    const state = await backend.setTranscribeOptions({
      provider: $("transcribe-provider")?.value || "local",
      size: $("transcribe-size").value,
      modelDir: transcribeSettings.whisperModelDir
    });
    renderTranscribeSettings(state);
    toast("转写设置已保存");
  } catch (error) {
    toast(errorText(error, "保存转写设置失败。"), true);
  }
});
$("transcribe-dir").addEventListener("click", async () => {
  try {
    const picked = await backend.pickWhisperDir();
    if (!picked) return;
    renderTranscribeSettings(await backend.setTranscribeOptions({
      provider: $("transcribe-provider")?.value || "local",
      size: $("transcribe-size").value,
      modelDir: picked
    }));
    toast("模型目录已更新");
  } catch (error) {
    toast(errorText(error, "选择模型目录失败。"), true);
  }
});

// ---------------------------------------------------------------- 导出内容（自选组合）
// 对标 BibiGPT 的「导出内容」：勾选块 → 复制 Markdown / 预览 / 存成 .md。
let composeAvailable = {};

function renderComposeBlocks(state) {
  composeAvailable = state.available || {};
  const labels = state.labels || {};
  const host = $("compose-blocks");
  host.replaceChildren(...Object.keys(labels).map(key => {
    const meta = labels[key];
    const box = element("label", composeAvailable[key] ? "" : "disabled");
    const input = element("input");
    input.type = "checkbox";
    input.dataset.block = key;
    input.checked = Boolean(state.blocks?.[key]) && Boolean(composeAvailable[key]);
    input.disabled = !composeAvailable[key];
    box.append(input, element("span", "", meta.label));
    box.title = meta.hint || "";
    return box;
  }));
}

function composeSelection() {
  const blocks = {};
  for (const input of $("compose-blocks").querySelectorAll('input[type="checkbox"]')) {
    blocks[input.dataset.block] = input.checked;
  }
  return {
    blocks,
    stripTimestamps: $("compose-strip").checked,
    transcriptTimestamps: $("compose-transcript-time").checked
  };
}

async function composeNow() {
  const project = selected();
  if (!project) return null;
  return backend.composeProject(project.id, { ...composeSelection(), absoluteFrames: true });
}

$("export-compose").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  $("export-menu").open = false;
  try {
    const state = await backend.composeProject(project.id, {});
    renderComposeBlocks(state);
    $("compose-preview").hidden = true;
    $("compose-preview").textContent = "";
    $("compose-status").textContent = state.available && Object.values(state.available).some(Boolean)
      ? "这个项目里现在能导出的块都列在上面，勾完点「预览」看看是什么样。"
      : "这个项目还没有可导出的内容（先生成笔记或高光）。";
    $("compose-dialog").showModal();
  } catch (error) {
    toast(errorText(error, "无法准备导出内容。"), true);
  }
});

$("compose-close").addEventListener("click", () => $("compose-dialog").close());

$("compose-preview-toggle").addEventListener("click", async () => {
  const box = $("compose-preview");
  if (!box.hidden) { box.hidden = true; return; }
  try {
    const result = await composeNow();
    box.textContent = result?.markdown || "（没有勾选任何有内容的块）";
    box.hidden = false;
    $("compose-status").textContent = result?.sections?.length
      ? "预览 " + result.sections.length + " 块：" + result.sections.join(" / ")
      : "没有勾选任何有内容的块。";
  } catch (error) {
    $("compose-status").textContent = errorText(error, "无法预览。");
  }
});

$("compose-copy").addEventListener("click", async () => {
  try {
    const result = await composeNow();
    if (!result?.markdown) { toast("没有勾选任何有内容的块。", true); return; }
    await navigator.clipboard.writeText(result.markdown);
    toast("已复制 " + result.sections.length + " 块 Markdown");
  } catch (error) {
    toast(errorText(error, "复制失败。"), true);
  }
});

$("compose-save").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  try {
    const saved = await backend.saveComposed(project.id, composeSelection());
    if (!saved) return;
    $("compose-dialog").close();
    toast("已保存 " + saved.sections.length + " 块内容" +
      (saved.frames ? "（含 " + saved.frames + " 张截图）" : "") + "：" + (saved.folder || saved.file));
  } catch (error) {
    toast(errorText(error, "保存失败。"), true);
  }
});

let obsidianRequest = 0;

function resetComposedObsidian() {
  obsidianRequest += 1;
  $("compose-obsidian-link").hidden = true;
  $("compose-obsidian-uri").value = "";
  $("compose-obsidian-status").textContent = "";
  return obsidianRequest;
}

async function deliverComposed(target) {
  const project = selected();
  if (!project) return;
  const request = target === "obsidian" ? resetComposedObsidian() : null;
  try {
    const result = await backend.deliverNote(project.id, { target, ...composeSelection() });
    if (target === "obsidian") {
      if (request !== obsidianRequest || !$("compose-dialog").open) return;
      if (!result?.uri?.startsWith("obsidian://new?")) throw new Error("未能生成 Obsidian 链接。");
      const field = $("compose-obsidian-uri");
      field.value = result.uri;
      $("compose-obsidian-status").textContent = (result.truncated
        ? "链接中的正文已截断；需要全文请复制 Markdown 或保存 .md。"
        : "链接已生成。") + "请复制后在浏览器地址栏打开；此处不会启动 Obsidian 或写入笔记。";
      $("compose-obsidian-link").hidden = false;
      field.focus();
      field.select();
      return;
    }
    if (target === "notion") {
      toast("已投递到 Notion（" + (result?.blocks || 0) + " 个区块）");
      return;
    }
    toast("已发送 Webhook（HTTP " + (result?.status || 200) + "）");
  } catch (error) {
    if (request !== null && request !== obsidianRequest) return;
    toast(errorText(error, "投递失败。"), true);
  }
}
$("compose-dialog").addEventListener("close", resetComposedObsidian);
$("compose-obsidian-copy").addEventListener("click", async () => {
  const field = $("compose-obsidian-uri");
  const request = obsidianRequest;
  if (!field.value) return;
  try {
    await navigator.clipboard.writeText(field.value);
    if (request === obsidianRequest) toast("Obsidian 链接已复制。");
  } catch {
    if (request !== obsidianRequest) return;
    field.focus();
    field.select();
    toast("无法自动复制，链接已选中，请手动复制。", true);
  }
});
$("compose-deliver-notion").addEventListener("click", () => deliverComposed("notion"));
$("compose-deliver-obsidian").addEventListener("click", () => deliverComposed("obsidian"));
$("compose-deliver-webhook").addEventListener("click", () => deliverComposed("webhook"));

// 批量总结的逐项结果：成功/失败 + 单项重试（失败项不用整批重跑）。
function renderBatchResult(done) {
  const host = $("batch-result");
  if (!host) return;
  if (!done || !done.length) { host.replaceChildren(); return; }
  const ids = new Map([...projects.values()].map(project => [project.id, project.title]));
  host.replaceChildren(...done.map(item => {
    const row = element("div", "artifact-row library-row");
    const title = element("span", "artifact-title", ids.get(item.id) || item.id);
    const state = element("span", "artifact-kind " + (item.ok ? "ok" : "bad"), item.ok ? "成功" : "失败");
    row.append(title, state);
    if (!item.ok) {
      if (item.error) row.title = String(item.error);
      const retry = element("button", "text-button", "重试");
      retry.type = "button";
      retry.addEventListener("click", async () => {
        retry.disabled = true;
        try {
          const result = await generateQueueBatch({
            ids: [item.id], prompt: $("batch-prompt").value, summary: summaryOptions(), model: $("run-model").value
          });
          renderBatchResult(result.done.map(one => one.id === item.id ? one : item));
          await refreshProjects();
          toast(result.done[0] && result.done[0].ok ? "重试成功" : "重试仍失败", !(result.done[0] && result.done[0].ok));
        } catch (error) {
          retry.disabled = false;
          toast(errorText(error, "重试失败。"), true);
        }
      });
      row.append(retry);
    }
    return row;
  }));
}
$("batch-summary").addEventListener("click", () => { gotoPage("batch"); renderBatchPage(); });
$("batch-close").addEventListener("click", () => gotoPage("content"));

// 批量导出字幕：勾中的项目各导一份到同一个目录，缺字幕/缺译文的不中断整批。
$("batch-export").addEventListener("click", async () => {
  const ids = [...$("batch-checks").querySelectorAll('input[type="checkbox"]:checked')].map(input => input.dataset.projectId);
  if (!ids.length) { toast("请至少选择一个项目。", true); return; }
  const button = $("batch-export");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "正在导出…";
  try {
    const result = await backend.exportSubtitlesBatch({
      ids,
      format: $("batch-export-format").value,
      layer: $("batch-export-layer").value
    });
    if (!result) return;
    renderBatchExportResult(result);
    const skipped = result.skipped.length;
    toast("已导出 " + result.files.length + " 份字幕" + (skipped ? "，跳过 " + skipped + " 个" : "") +
      "：" + result.folder, skipped > 0);
  } catch (error) {
    toast(errorText(error, "批量导出字幕失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});
$("batch-run").addEventListener("click", async () => {
  const ids = [...$("batch-checks").querySelectorAll('input[type="checkbox"]:checked')].map(input => input.dataset.projectId);
  if (!ids.length) { toast("请至少选择一个项目。", true); return; }
  const button = $("batch-run");
  button.disabled = true;
  try {
    const result = await generateQueueBatch({
      ids, prompt: $("batch-prompt").value, summary: summaryOptions(), model: $("run-model").value
    });
    const ok = result.done.filter(item => item.ok).length;
    const failed = result.done.length - ok;
    renderBatchResult(result.done);
    toast("批量总结完成：" + ok + " 个成功" + (failed ? "，" + failed + " 个失败" : ""), failed > 0);
    await refreshProjects();
  } catch (error) {
    toast(errorText(error, "批量总结失败。"), true);
  } finally {
    button.disabled = false;
  }
});
$("project-search").addEventListener("input", renderProjects);
$("collection-filter").addEventListener("change", renderCollections);
$("collection-create").addEventListener("click", () => {
  const field = editField("合集名称", "", { properties: { maxLength: 100 } });
  openEdit("新建合集", [field.field], async () => {
    collections = await backend.collections({ action: "create", name: field.input.value });
    renderCollections();
    renderBusy();
    return true;
  }, "创建");
});
$("collection-manage").addEventListener("click", () => {
  const collection = collections.find(item => item.id === $("collection-filter").value);
  if (!collection) return;
  const field = editField("合集名称", collection.name, { properties: { maxLength: 100 } });
  const remove = element("button", "text-button", "删除这个合集");
  remove.type = "button";
  remove.addEventListener("click", async () => {
    try {
      collections = await backend.collections({ action: "delete", id: collection.id });
      if (!collections.some(item => item.id === collection.id)) editDialog.close();
      renderCollections();
      renderBusy();
    } catch (error) { $("edit-error").textContent = errorText(error, "无法删除合集。"); }
  });
  openEdit("管理合集", [field.field, remove], async () => {
    collections = await backend.collections({ action: "rename", id: collection.id, name: field.input.value });
    renderCollections();
    return true;
  });
});
$("edit-tags").addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  const field = editField("标签（用逗号分隔）", (project.tags || []).join("，"), { properties: { required: false } });
  openEdit("编辑标签", [field.field], () => projectJob(project.id, "edit", () =>
    backend.update(project.id, { tags: field.input.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) })));
});
$("assign-collections").addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  const list = element("div", "collection-choices");
  const choices = collections.map(collection => {
    const label = element("label");
    const check = element("input");
    check.type = "checkbox";
    check.checked = collection.projectIds.includes(project.id);
    label.append(check, document.createTextNode(" " + collection.name));
    list.append(label);
    return { check, collection };
  });
  openEdit("加入合集", [list], async () => {
    collections = await backend.collections({ action: "assign", projectId: project.id,
      collectionIds: choices.filter(choice => choice.check.checked).map(choice => choice.collection.id) });
    renderCollections();
    return true;
  });
});
$("batch-import").addEventListener("click", async () => {
  if (fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    const imported = await backend.importBatch();
    for (const project of imported) projects.set(project.id, project);
    if (imported.length) {
      renderProjects();
      selectProject(imported[0].id);
      toast("已导入 " + imported.length + " 个视频或音频");
    }
  } catch (error) {
    toast(errorText(error, "批量导入失败。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
});
function formatOnlineProgress(info) {
  if (!info || typeof info.stage !== "string") return "正在连接并解析…";
  const prefix = Number.isFinite(info.index) && Number.isFinite(info.total) && info.total > 1
    ? "第 " + info.index + "/" + info.total + " 集 · "
    : "";
  if (info.stage === "connecting") return prefix + (info.speedText || "正在连接并解析…");
  if (info.stage === "postprocessing") {
    return prefix + (/merger/i.test(info.postprocessor || "") ? "正在合并音视频…" : "正在处理媒体…");
  }
  const parts = [];
  if (Number.isFinite(info.percent)) {
    const pct = Math.max(0, Math.min(100, Math.round(info.percent)));
    parts.push("正在下载 " + pct + "%");
  } else {
    parts.push("正在下载…");
  }
  if (typeof info.speedText === "string" && info.speedText.trim()) {
    parts.push(info.speedText.trim());
  }
  return prefix + parts.join(" · ");
}

const ONLINE_VIDEO_HOSTS = [
  "youtube.com", "youtu.be",
  "bilibili.com", "b23.tv",
  "xiaoyuzhoufm.com",
  "douyin.com", "v.douyin.com", "iesdouyin.com",
  "xiaohongshu.com", "xhslink.com", "rednote.com",
  "tiktok.com", "vm.tiktok.com",
  "weibo.com",
  "iqiyi.com",
  "youku.com",
  "v.qq.com",
  "vimeo.com", "dailymotion.com", "dai.ly", "soundcloud.com"
];

function extractBatchVideoUrls(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return [];
  const rawTokens = text.match(/https?:\/\/[^\s"'<>()（）【】「」《》，。、；：！？]+/gi) || [];
  const seen = new Set();
  const urls = [];
  for (const token of rawTokens) {
    for (const raw of token.split(/(?<!=)(?=https?:\/\/)/i)) {
      const cleaned = raw.replace(/[.,;:!?]+$/, "");
      if (!cleaned) continue;
      try {
        const parsed = new URL(cleaned);
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) continue;
        if (!ONLINE_VIDEO_HOSTS.some(h => host === h || host.endsWith("." + h))) continue;
        if (!seen.has(parsed.href)) {
          seen.add(parsed.href);
          urls.push(parsed.href);
        }
      } catch { /* ignore invalid URL */ }
    }
  }
  return urls;
}
window.extractBatchVideoUrls = extractBatchVideoUrls;

function attachMultilinePasteNormalizer(input) {
  if (!input || input.dataset.pkPasteNormalized) return;
  input.dataset.pkPasteNormalized = "1";
  input.addEventListener("paste", event => {
    const raw = event.clipboardData?.getData("text/plain") ?? event.clipboardData?.getData("text");
    if (typeof raw !== "string" || !/[\r\n]/.test(raw)) return;
    event.preventDefault();
    const normalized = raw.replace(/\r?\n+/g, " ");
    const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === "number" ? input.selectionEnd : input.value.length;
    if (typeof input.setRangeText === "function") {
      input.setRangeText(normalized, start, end, "end");
    } else {
      input.value = input.value.slice(0, start) + normalized + input.value.slice(end);
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function isBilibiliInput(input) {
  const text = String(input || "").trim();
  if (!text) return false;
  const match = text.match(/https?:\/\/[^\s"'<>()（）【】「」《》，。、；：！？]+/i);
  const candidate = match ? match[0].replace(/[.,;:!?]+$/, "") : text;
  try {
    const host = new URL(candidate).hostname.toLowerCase();
    return host === "bilibili.com" || host.endsWith(".bilibili.com") || host === "b23.tv" || host.endsWith(".b23.tv");
  } catch {
    return false;
  }
}

function beginOnlineImport(button) {
  fileDialogOpen = true;
  onlineImporting = true;
  onlineCancelling = false;
  onlineProgress = null;
  onlineSubmitButton = button || null;
  onlineSubmitIdleLabel = button ? button.textContent : "";
  renderBusy();
}

function finishOnlineImport() {
  fileDialogOpen = false;
  onlineImporting = false;
  onlineCancelling = false;
  onlineProgress = null;
  if (onlineSubmitButton) {
    if (onlineSubmitIdleLabel) onlineSubmitButton.textContent = onlineSubmitIdleLabel;
    onlineSubmitButton.disabled = false;
  }
  onlineSubmitButton = null;
  onlineSubmitIdleLabel = "";
  renderBusy();
}

function buildOnlineCollectionViews(probe) {
  const entries = Array.isArray(probe?.entries) ? probe.entries : [];
  const views = [];
  if (entries.length) {
    views.push({
      key: "default",
      label: `${probe.kind || "合集"} (${entries.length} 集)`,
      kind: probe.kind || "合集",
      title: probe.title || "",
      current: Number.isInteger(probe.current) && probe.current >= 0 && probe.current < entries.length ? probe.current : -1,
      entries
    });
  }
  const altPages = probe?.altPages;
  if (altPages && Array.isArray(altPages.entries) && altPages.entries.length > 1) {
    const pEntries = altPages.entries;
    views.push({
      key: "pages",
      label: `当前视频分P (${pEntries.length} 集)`,
      kind: altPages.kind || "分P",
      title: altPages.title || probe.title || "",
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
      expCurrent = expanded.findIndex(e => e.id === activeEpId || (typeof e.id === "string" && e.id.startsWith(activeEpId + "_p")));
    }
    views.push({
      key: "expanded",
      label: `全部展开 (${expanded.length} 集)`,
      kind: probe.kind || "合集",
      title: probe.title || "",
      current: expCurrent >= 0 ? expCurrent : -1,
      entries: expanded
    });
  }
  return views;
}

function openOnlineCollectionDialog(probe, options = {}) {
  const views = buildOnlineCollectionViews(probe);
  if (!views.length) return;
  let activeView = views[0];

  let viewTabs = null;
  const viewTabButtons = [];
  if (views.length > 1) {
    viewTabs = element("div", "online-collection-views");
    for (const view of views) {
      const btn = element("button", "online-collection-view-tab" + (view === activeView ? " active" : ""), view.label);
      btn.type = "button";
      btn.dataset.viewKey = view.key;
      btn.setAttribute("aria-pressed", view === activeView ? "true" : "false");
      btn.addEventListener("click", () => renderView(view));
      viewTabButtons.push(btn);
      viewTabs.append(btn);
    }
  }

  const meta = element("p", "online-collection-meta", "");

  const actions = element("div", "online-collection-actions");
  const selectAllBtn = element("button", "button secondary", "全选");
  selectAllBtn.type = "button";
  const invertBtn = element("button", "button secondary", "反选");
  invertBtn.type = "button";
  const countText = element("span", "online-collection-count", "");
  actions.append(selectAllBtn, invertBtn, countText);

  const selectAllByDefault = Boolean(probe?.selectAll);
  const list = element("div", "online-collection-list");
  let rows = [];

  const syncSelectionUI = () => {
    const count = rows.filter(row => row.check.checked).length;
    countText.textContent = count > 50 ? `已选 ${count} 集（超出 50 集上限）` : `已选 ${count} 集`;
    $("apply-edit").textContent = count > 0 ? `导入选中的（${count} 集）` : "导入选中的";
    if (count >= 1 && count <= 50 && /请至少选择|最多导入/.test($("edit-error").textContent)) {
      $("edit-error").textContent = "";
    }
  };

  function renderView(view) {
    activeView = view;
    for (const btn of viewTabButtons) {
      const isActive = btn.dataset.viewKey === view.key;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    }
    const entries = view.entries;
    const currentIndex = Number.isInteger(view.current) && view.current >= 0 && view.current < entries.length
      ? view.current
      : -1;
    const metaParts = [];
    if (view.title) metaParts.push(view.title);
    metaParts.push("共 " + entries.length + " 集" + (entries.length >= 200 ? "（最多显示前 200 集）" : ""));
    metaParts.push(entries.length > 50 ? "一次最多勾选 50 集，多于 50 集可分批勾选" : "单次最多导入 50 集");
    meta.textContent = metaParts.join(" · ");

    list.replaceChildren();
    rows = entries.map((entry, index) => {
      const row = element("label", "online-collection-row");
      const check = element("input");
      check.type = "checkbox";
      check.checked = selectAllByDefault || (currentIndex >= 0 && index === currentIndex);
      check.addEventListener("change", syncSelectionUI);
      const titleSpan = element("span", "online-collection-title", entry.title || entry.url || ("第 " + (index + 1) + " 集"));
      titleSpan.title = entry.title || entry.url || "";
      row.append(check, titleSpan);
      if (!selectAllByDefault && index === currentIndex) row.append(element("span", "online-collection-current", "当前"));
      if (Number.isFinite(entry.duration) && entry.duration > 0) {
        row.append(element("span", "online-collection-duration", clockText(entry.duration)));
      }
      list.append(row);
      return { entry, check };
    });
    syncSelectionUI();
  }

  const setControlsDisabled = disabled => {
    selectAllBtn.disabled = disabled;
    invertBtn.disabled = disabled;
    for (const btn of viewTabButtons) btn.disabled = disabled;
    for (const row of rows) row.check.disabled = disabled;
  };

  selectAllBtn.addEventListener("click", () => {
    for (const row of rows) row.check.checked = true;
    syncSelectionUI();
  });
  invertBtn.addEventListener("click", () => {
    for (const row of rows) row.check.checked = !row.check.checked;
    syncSelectionUI();
  });

  const heading = probe.dialogTitle || ((probe.kind || "合集") + "选集导入");
  const fields = viewTabs ? [viewTabs, meta, actions, list] : [meta, actions, list];
  openEdit(heading, fields, async () => {
    if (fileDialogOpen) throw new Error("正在处理其他导入任务，请稍候。");
    const picked = rows.filter(row => row.check.checked).map(row => row.entry);
    if (!picked.length) throw new Error("请至少选择 1 集。");
    if (picked.length > 50) throw new Error(`一次最多导入 50 集，当前选了 ${picked.length} 集。`);

    const batchAction = editAction;
    beginOnlineImport($("apply-edit"));
    setControlsDisabled(true);
    try {
      const batchPayload = {
        items: picked.map(entry => ({ url: entry.url, title: entry.title })),
        collectionTitle: activeView.title || probe.title || "",
        ...(options.subtitlesOnly ? { subtitlesOnly: true } : {})
      };
      const result = await backend.importOnlineBatch(batchPayload);
      const created = Array.isArray(result?.created) ? result.created : [];
      const failed = Array.isArray(result?.failed) ? result.failed : [];
      const cancelled = Boolean(result?.cancelled);
      for (const project of created) storeProject(project);
      if (result?.collection?.id) {
        const idx = collections.findIndex(item => item.id === result.collection.id);
        if (idx >= 0) collections[idx] = result.collection;
        else collections.push(result.collection);
        renderCollections();
      }
      if (created.length) {
        selectProject(created[0].id);
        if (options.clearInput) options.clearInput.value = "";
        if (options.gotoContent) gotoPage("content");
      }
      if (cancelled) {
        toast(created.length ? `已取消导入，保留已完成的 ${created.length} 集` : "已取消在线导入");
        return false;
      }
      if (!created.length) {
        const reason = failed[0]?.reason || "批量导入失败。";
        if (editAction === batchAction) throw new Error(reason);
        toast(reason, true);
        return false;
      }
      const parts = [`已导入 ${created.length} 集`];
      if (failed.length) parts.push(`${failed.length} 集失败`);
      if (result?.collection?.name) parts.push(`已加入合集「${result.collection.name}」`);
      toast(parts.join("，"), failed.length > 0);
      return true;
    } finally {
      finishOnlineImport();
      if (editAction === batchAction) {
        setControlsDisabled(false);
        syncSelectionUI();
      }
    }
  }, "导入选中的");
  renderView(activeView);
}

function isPanShareUrl(raw) {
  return /(?:pan|yun)\.baidu\.com\/(?:s\/|(?:share|wap)\/init)|pan\.quark\.cn\/s\//i.test(String(raw || ""));
}

async function submitOnlineUrl(url, button, options = {}) {
  const batchUrls = extractBatchVideoUrls(url);
  if (batchUrls.length >= 2) {
    if (fileDialogOpen) {
      if (options.fromEditDialog) throw new Error("正在处理其他导入任务，请稍候。");
      toast("正在处理其他导入任务，请稍候。", true);
      return false;
    }
    openOnlineCollectionDialog({
      kind: "批量链接",
      dialogTitle: "批量链接导入",
      title: `批量导入（${batchUrls.length} 个视频）`,
      selectAll: true,
      current: -1,
      entries: batchUrls.map((itemUrl, index) => ({
        url: itemUrl,
        id: `batch-${index + 1}`,
        title: itemUrl
      }))
    }, options);
    return false;
  }
  if (isPanShareUrl(url)) {
    if (options.fromEditDialog && editDialog?.open) editDialog.close();
    if (options.clearInput) options.clearInput.value = "";
    gotoPage("new");
    if ($("pan-share-url")) $("pan-share-url").value = String(url || "").trim();
    if ($("pan-share-pwd")) $("pan-share-pwd").value = "";
    $("pan-share-card")?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    await openPanShareFromUI();
    return false;
  }
  if (fileDialogOpen) {
    if (options.fromEditDialog) throw new Error("正在处理其他导入任务，请稍候。");
    toast("正在处理其他导入任务，请稍候。", true);
    return false;
  }
  beginOnlineImport(button);
  let handoffToChecklist = false;
  try {
    let probe = null;
    if (isBilibiliInput(url) && typeof backend.probeOnline === "function") {
      try { probe = await backend.probeOnline(url); } catch { probe = null; }
    }
    if (onlineCancelling || !onlineImporting) return false;
    if (probe && Array.isArray(probe.entries) && probe.entries.length > 1) {
      handoffToChecklist = true;
      finishOnlineImport();
      openOnlineCollectionDialog(probe, options);
      return false;
    }
    const project = options.subtitlesOnly
      ? await backend.importOnline({ url, subtitlesOnly: true })
      : await backend.importOnline(url);
    storeProject(project);
    selectProject(project.id);
    if (options.clearInput) options.clearInput.value = "";
    if (options.gotoContent) gotoPage("content");
    toast(project.importWarning || (options.successPrefix ? options.successPrefix + project.title : "导入完成"), Boolean(project.importWarning));
    return true;
  } finally {
    if (!handoffToChecklist) finishOnlineImport();
  }
}

function importOnlineDialog(initial = "") {
  if (fileDialogOpen) {
    toast("正在处理其他导入任务，请稍候。", true);
    return;
  }
  const field = editField("视频链接", initial, { properties: { type: "text", inputMode: "url", placeholder: "https://…（支持粘贴多个视频链接）" } });
  attachMultilinePasteNormalizer(field.input);
  const subsLabel = element("label", "online-subs-toggle");
  const subsCheck = element("input");
  subsCheck.type = "checkbox";
  subsLabel.append(subsCheck, document.createTextNode(" 仅导入字幕（极速，可稍后按需下载视频）"));
  const hint = element("p", "", "下载公开视频、小宇宙播客及可用字幕到本机。支持 B 站分P/合集选集导入，或一次粘贴多个视频链接批量导入。");
  openEdit("链接导入", [field.field, subsLabel, hint], () =>
    submitOnlineUrl(field.input.value, $("apply-edit"), { fromEditDialog: true, subtitlesOnly: subsCheck.checked }),
  "下载并导入");
}
$("import-online").addEventListener("click", () => importOnlineDialog());
editDialog.addEventListener("close", () => {
  if (fileDialogOpen && onlineImporting && onlineSubmitButton === $("apply-edit")) {
    onlineCancelling = true;
    onlineProgress = null;
    if (onlineSubmitIdleLabel) onlineSubmitButton.textContent = onlineSubmitIdleLabel;
    onlineSubmitButton.disabled = false;
    onlineSubmitButton = null;
    onlineSubmitIdleLabel = "";
    editAction = null;
    renderBusy();
    backend.cancelOnline().catch(() => {});
  }
});
for (const [button, type, label] of [
  ["make-deep-note", "deepNote", "深度笔记"],
  ["make-article", "article", "文章"],
  ["make-chapters", "chapters", "章节"],
  ["make-mindmap", "mindMap", "导图"],
  ["make-cards", "flashcards", "学习卡"]
]) {
  $(button).addEventListener("click", async () => {
    let project = selected();
    if (!project) { toast("请先选择一个项目。", true); return; }
    if (!project.segments?.length) {
      if (!project.media) { toast("请先导入字幕，再生成「" + label + "」。", true); return; }
      try {
        project = await ensureProjectSubtitles(project, "生成「" + label + "」");
      } catch (error) {
        toast(errorText(error, "自动转写失败，无法生成「" + label + "」。"), true);
        return;
      }
      if (!project) return;
    }
    toast("正在生成「" + label + "」…");
    try {
      if (await projectJob(project.id, type, () => backend.generateLearning(project.id, type))) {
        toast("「" + label + "」已生成");
        const host = $("learning-results");
        if (host) {
          host.scrollIntoView({ block: "nearest", behavior: "smooth" });
          flashElement(host);
        }
      }
    } catch (error) {
      toast(errorText(error, "「" + label + "」生成失败。"), true);
    }
  });
}
$("summarize-frames").addEventListener("click", async () => {
  const project = selected();
  if (!project || !Number.isFinite(media.duration) || media.duration <= 0) { toast("请等待视频加载。", true); return; }
  try {
    if (await projectJob(project.id, "visual", () => backend.summarizeFrames(project.id, media.duration))) toast("画面摘要已生成");
  } catch (error) { toast(errorText(error, "画面摘要生成失败。"), true); }
});
$("ask-projects").addEventListener("click", () => {
  const anchor = selected();
  if (!anchor) return;
  const list = element("div", "collection-choices");
  const options = [];
  const collection = collections.find(item => item.id === $("collection-filter").value);
  for (const project of projects.values()) {
    if (!project.segments.length) continue;
    const label = element("label");
    const check = element("input");
    check.type = "checkbox";
    check.checked = collection ? collection.projectIds.includes(project.id) : project.id === anchor.id;
    label.append(check, document.createTextNode(" " + project.title));
    list.append(label);
    options.push({ project, check });
  }
  const field = editField("问题", "", { multiline: true, properties: { rows: 3, maxLength: 8000 } });
  openEdit("跨项目问答", [list, field.field], async () => {
    const projectIds = options.filter(option => option.check.checked).map(option => option.project.id);
    try {
      const updated = await projectJob(anchor.id, "answer", () => backend.askProjects(anchor.id, { projectIds, question: field.input.value }));
      if (updated && selectedId === anchor.id) selectTab("qa");
      return updated;
    } catch (error) {
      showGenerationError(anchor.id, "answer", errorText(error, "跨项目问答失败。"));
      throw error;
    }
  }, "提问");
});
$("empty-import").addEventListener("click", () => importFiles(null));
attachMultilinePasteNormalizer($("hero-url"));
$("hero-import").addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = $("hero-url").value.trim();
  if (!url || fileDialogOpen) return;
  try {
    await submitOnlineUrl(url, $("hero-import").querySelector("button[type=submit]"), {
      clearInput: $("hero-url"),
      subtitlesOnly: Boolean($("hero-subtitles-only")?.checked)
    });
  } catch (error) {
    toast(errorText(error, "链接导入失败。"), true);
  }
});
$("import-project").addEventListener("click", () => importFiles(selectedId));
$("remove-project").addEventListener("click", async () => {
  const project = selected();
  if (!project || fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    if (await backend.removeProject(project.id)) {
      projects.delete(project.id);
      drafts.delete(project.id);
      generationErrors.answer.delete(project.id);
      generationErrors.notes.delete(project.id);
      notices.delete(project.id);
      openTabs = openTabs.filter(item => item !== project.id);
      renderTabs();
      selectedId = null;
      const next = projects.keys().next().value;
      if (next) selectProject(next);
      else { renderProjects(); renderProject(true); }
      paintQueue();
      toast("项目已删除");
    }
  } catch (error) { toast(errorText(error, "无法删除项目。"), true); }
  finally { fileDialogOpen = false; renderBusy(); }
});
$("add-annotation").addEventListener("click", () => editAnnotation());
$("save-frame").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  try {
    if (await backend.saveFrame(project.id, media.currentTime)) toast("已保存当前画面");
  } catch (error) { toast(errorText(error, "无法保存画面。"), true); }
});
if (typeof backend.onTranscribeProgress === "function") {
  backend.onTranscribeProgress(info => {
    if (!info || !Number.isFinite(info.done)) return;
    transcribeProgress = { done: info.done, total: Number(info.total) || 0 };
    try { renderBusy(); } catch { /* 界面还没准备好就算了 */ }
  });
}
if (typeof backend.onOnlineProgress === "function") {
  backend.onOnlineProgress(info => {
    if (!info || typeof info.stage !== "string") return;
    if (!onlineImporting || !fileDialogOpen || onlineCancelling) return;
    onlineProgress = info;
    try { renderBusy(); } catch { /* 界面还没准备好就算了 */ }
  });
}
$("retranscribe").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  transcribeProgress = null;
  try {
    const saved = await projectJob(project.id, "transcribe", () => backend.transcribe(project.id, { force: true }));
    if (saved === false) toast("已取消重新转写");
    else if (saved) toast("已重新转写");
  } catch (error) {
    toast(errorText(error, "重新转写失败。"), true);
  } finally {
    transcribeProgress = null;
  }
});
$("transcribe").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  transcribeProgress = null;
  try {
    if (await projectJob(project.id, "transcribe", () => backend.transcribe(project.id))) toast("语音转写完成");
  } catch (error) {
    toast(errorText(error, "语音转写失败。"), true);
  } finally {
    transcribeProgress = null;
  }
});
$("ocr-subtitles").addEventListener("click", () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  if (project.segments.length) { toast("这个项目已有字幕，请新建项目后再识别。", true); return; }
  const fields = [
    editField("左边界 %", "0", { properties: { type: "number", min: "0", max: "100", step: "1" } }),
    editField("上边界 %", "70", { properties: { type: "number", min: "0", max: "100", step: "1" } }),
    editField("宽度 %", "100", { properties: { type: "number", min: "1", max: "100", step: "1" } }),
    editField("高度 %", "30", { properties: { type: "number", min: "1", max: "100", step: "1" } }),
    editField("采样间隔（秒）", "2", { properties: { type: "number", min: "0.5", step: "0.5" } })
  ];
  const hint = element("p", "", "从画面里识别已经烧进视频的文字。默认取画面底部 30%，也就是字幕常见的位置。逐帧识别会消耗模型额度，间隔越大越快。");
  openEdit("识别硬字幕", [...fields.map(field => field.field), hint], () => {
    const [x, y, width, height, interval] = fields.map(field => field.input.valueAsNumber);
    if (![x, y, width, height, interval].every(Number.isFinite)) throw new Error("请填写有效的区域和间隔。");
    if (interval < 0.5) throw new Error("采样间隔至少 0.5 秒。");
    return projectJob(project.id, "ocr", () => backend.ocrSubtitles(project.id, {
      region: { x: x / 100, y: y / 100, width: width / 100, height: height / 100 },
      interval,
      duration: Number.isFinite(media.duration) ? media.duration : 0
    }));
  }, "开始识别");
});
$("export-courseware").addEventListener("click", async () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  if (fileDialogOpen) return;
  $("export-menu").open = false;
  fileDialogOpen = true;
  renderBusy();
  try {
    const result = await backend.courseware(project.id);
    if (result) toast("课件已导出：" + result.slides + " 页");
  } catch (error) {
    toast(errorText(error, "课件导出失败。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
});

function renderVault(state) {
  if (state && typeof state.path === "string") vaultPath = state.path;
  const status = $("vault-status");
  status.textContent = vaultPath
    ? (state && state.exists === false ? "目录已不存在：" : "写入目录：") + vaultPath
    : "还没有选择笔记库目录。";
  $("vault-clear").disabled = !vaultPath;
  renderBusy();
}

// 链接导入的下载位置：显示当前目录，可改到别的盘。
function renderDownloadDir(state) {
  if (!state) return;
  const target = $("download-dir-path");
  if (!target) return;
  target.textContent = (state.custom ? "当前目录：" : "默认目录（应用数据里）：") + state.downloadDir;
  $("download-dir-reset").disabled = !state.custom;
  const cookies = $("cookies-path");
  if (cookies) {
    cookies.textContent = state.cookiesMissing
      ? "之前选的 cookies.txt 已经不在了，请重新选一份。"
      : (state.cookiesFile ? "cookies.txt：" + state.cookiesFile : "还没有选 cookies.txt（不要也行）。");
    $("cookies-clear").disabled = !state.cookiesFile && !state.cookiesMissing;
  }
}

$("download-dir-choose").addEventListener("click", async () => {
  try { renderDownloadDir(await backend.chooseDownloadDir()); }
  catch (error) { toast(errorText(error, "无法选择下载目录。"), true); }
});
$("cookies-choose").addEventListener("click", async () => {
  try { renderDownloadDir(await backend.chooseCookiesFile()); }
  catch (error) { toast(errorText(error, "无法选择 cookies.txt。"), true); }
});
$("cookies-clear").addEventListener("click", async () => {
  try { renderDownloadDir(await backend.clearCookiesFile()); }
  catch (error) { toast(errorText(error, "无法清除 cookies.txt。"), true); }
});
$("cookies-login").addEventListener("click", async () => {
  const button = $("cookies-login");
  const site = $("cookies-login-site")?.value || "bilibili";
  const idle = button.textContent;
  button.disabled = true;
  button.textContent = "请在登录窗口完成后关闭…";
  try {
    const state = await backend.loginSiteCookies(site);
    renderDownloadDir(state);
    if (state?.cookiesFile) toast("已保存登录 Cookies");
  } catch (error) {
    toast(errorText(error, "网页登录获取 Cookies 失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = idle;
  }
});
$("download-dir-reset").addEventListener("click", async () => {
  try { renderDownloadDir(await backend.resetDownloadDir()); }
  catch (error) { toast(errorText(error, "无法恢复默认目录。"), true); }
});

$("vault-choose").addEventListener("click", async () => {
  try { renderVault(await backend.vaultChoose()); }
  catch (error) { toast(errorText(error, "无法选择笔记库目录。"), true); }
});
$("vault-clear").addEventListener("click", async () => {
  try { renderVault(await backend.vaultClear()); }
  catch (error) { toast(errorText(error, "无法清除笔记库目录。"), true); }
});
$("export-vault").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  $("export-menu").open = false;
  if (!vaultPath) { toast("请先在侧栏「笔记库」里选择目录。", true); return; }
  try {
    const result = await backend.exportVault(project.id);
    toast("已写入笔记库：" + result.file.split(/[\\/]/).pop());
  } catch (error) {
    toast(errorText(error, "写入笔记库失败。"), true);
  }
});

function renderImageStatus(state) {
  if (state && typeof state.endpoint === "string") {
    $("image-endpoint").value = state.endpoint;
    $("image-model").value = state.model || "";
    imageReady = Boolean(state.configured);
  }
  $("image-status").textContent = imageReady
    ? "已配置，可以生成配图。"
    : "还没有配置完整；密钥" + (state && state.hasSavedKey ? "已保存" : "未保存") + "。";
  renderBusy();
}

$("image-save").addEventListener("click", async () => {
  try {
    const status = await backend.saveImageSettings({
      endpoint: $("image-endpoint").value,
      model: $("image-model").value,
      key: $("image-key").value,
      clearKey: false
    });
    $("image-key").value = "";
    renderImageStatus(status);
    toast("配图设置已保存。");
  } catch (error) {
    toast(errorText(error, "无法保存配图设置。"), true);
  }
});

$("export-xhs").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  $("export-menu").open = false;
  const themeField = editField("配色主题（cream / ink / mint / sunset）", "cream", { properties: { maxLength: 20 } });
  openEdit("导出小红书图文卡片", [themeField.field], async () => {
    const result = await backend.exportXhsCards(project.id, { theme: themeField.input.value.trim() || "cream" });
    if (result) {
      toast("已生成 " + result.cards + " 张 3:4 图文卡片：" + result.file);
      return true;
    }
    return false;
  }, "导出卡片");
});

$("export-images").addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  $("export-menu").open = false;
  if (!imageReady) { toast("请先在侧栏「配图生成」里填接口、模型和密钥。", true); return; }
  const promptField = editField("画面要求", (project.notes?.text || project.title || "").slice(0, 300),
    { multiline: true, properties: { rows: 3, maxLength: 2000 } });
  const countField = editField("张数", "1", { properties: { type: "number", min: "1", max: "4", step: "1" } });
  const sizeField = editField("画幅", "1024x1024", { properties: { maxLength: 20 } });
  const hint = element("p", "", "调用你在侧栏配置的图片接口，生成后保存到选定的文件夹。");
  openEdit("生成配图", [promptField.field, countField.field, sizeField.field, hint], async () => {
    const result = await backend.generateImages(project.id, {
      prompt: promptField.input.value,
      count: countField.input.valueAsNumber,
      size: sizeField.input.value
    });
    if (!result) return false;
    toast("已生成 " + result.files.length + " 张配图");
    return true;
  }, "生成");
});

function renderFeeds(state) {
  if (Array.isArray(state)) feeds = state;
  const rows = feeds.map(entry => {
    const row = element("div", "watch-row");
    const name = element("span", "", entry.title || entry.url);
    name.title = entry.url;
    if (entry.checkedAt) name.append(element("small", "", " · " + new Date(entry.checkedAt).toLocaleString("zh-CN", { hour12: false })));
    const remove = element("button", "text-button", "移除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try { renderFeeds(await backend.feedRemove(entry.url)); }
      catch (error) { toast(errorText(error, "无法移除订阅。"), true); }
    });
    row.append(name, remove);
    return row;
  });
  if (!rows.length) rows.push(element("p", "panel-hint", "还没有订阅。"));
  $("feed-list").replaceChildren(...rows);
}

function renderFreshFeed(results, hostId = "feed-fresh") {
  const rows = [];
  for (const result of results || []) {
    if (result.error) {
      rows.push(element("p", "panel-hint", (result.title || result.url) + "：读取失败，" + result.error));
      continue;
    }
    for (const item of result.fresh || []) {
      const row = element("div", "watch-row");
      const label = element("span", "", item.title);
      label.title = item.link || item.title;
      const open = element("button", "text-button", "导入");
      open.type = "button";
      open.addEventListener("click", () => importOnlineDialog(item.link || ""));
      row.append(label, open);
      rows.push(row);
    }
  }
  if (!rows.length) rows.push(element("p", "panel-hint", "没有新的条目。"));
  $(hostId).replaceChildren(...rows);
}

$("feed-add").addEventListener("click", () => {
  const field = editField("订阅地址", "", { properties: { type: "url", placeholder: "https://…/feed.xml" } });
  const hint = element("p", "", "支持 RSS 和 Atom。YouTube 频道、播客、论坛都可以；只在你点「检查更新」时读取。");
  openEdit("添加订阅", [field.field, hint], async () => {
    renderFeeds(await backend.feedAdd(field.input.value));
    renderFreshFeed([]);
    return true;
  }, "添加");
});
$("feed-check").addEventListener("click", async () => {
  if (!feeds.length) { toast("请先添加一个订阅。", true); return; }
  if ($("feed-check").disabled) return;
  $("feed-check").disabled = true;
  $("feed-check").textContent = "正在检查…";
  try {
    const results = await backend.feedCheck();
    renderFeeds(await backend.feedList());
    renderFreshFeed(results);
    const fresh = results.reduce((total, result) => total + (result.fresh || []).length, 0);
    toast(fresh ? "发现 " + fresh + " 个新条目" : "没有新的条目");
  } catch (error) {
    toast(errorText(error, "检查订阅失败。"), true);
  } finally {
    $("feed-check").disabled = false;
    $("feed-check").textContent = "检查更新";
  }
});
$("translate").addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  const field = editField("目标语言", project.translation?.language || "英语", { properties: { maxLength: 100 } });
  openEdit("翻译字幕", [field.field], () =>
    projectJob(project.id, "translate", () => backend.translate(project.id, field.input.value)), "开始翻译");
});

const activeCustomSummaryByProject = new Map();

function renderTrackSelector(project) {
  window.PiankeUI?.renderSubtitleTrackSelect?.({ project, select: $("subtitle-track-select") });
}

function renderCustomSummaries(project) {
  window.PiankeUI?.renderCustomSummariesPanel?.({
    project,
    activeMap: activeCustomSummaryByProject,
    chipsHost: $("custom-summary-chips"),
    outputHost: $("custom-summary-output"),
    resultCard,
    element,
    onDelete: async (proj, item) => {
      try {
        const updated = await backend.deleteCustomSummary(proj.id, item.id);
        if (updated) {
          projects.set(updated.id, updated);
          renderProject();
        }
      } catch (error) {
        toast(errorText(error, "删除自定义总结失败。"), true);
      }
    }
  });
}

$("subtitle-track-select")?.addEventListener("change", async event => {
  const project = selected();
  if (!project) return;
  try {
    const updated = await backend.setTranslationTrack(project.id, event.target.value);
    if (updated) {
      projects.set(updated.id, updated);
      renderProject();
      toast(event.target.value ? "已切换字幕语言轨" : "已切回原字幕");
    }
  } catch (error) {
    toast(errorText(error, "切换字幕轨失败。"), true);
  }
});

$("import-subtitle-track")?.addEventListener("click", () => {
  const project = selected();
  if (!project) return;
  const field = editField("轨道语言名称", "中文", { properties: { maxLength: 100 } });
  openEdit("导入外部字幕轨", [field.field], async () => {
    const updated = await backend.importSubtitleTrack(project.id, field.input.value);
    if (updated) {
      projects.set(updated.id, updated);
      renderProject();
      toast("已挂载外部字幕轨");
      return true;
    }
    return false;
  }, "选择 SRT / VTT 文件");
});
$("demo-project").addEventListener("click", openDemo);
$("rename-project").addEventListener("click", renameProject);
$("export-srt").addEventListener("click", () => exportProject("srt"));
$("export-vtt").addEventListener("click", () => exportProject("vtt"));
$("export-txt").addEventListener("click", () => exportProject("txt"));
$("export-translated").addEventListener("click", () => exportProject("translated-srt"));
$("export-bilingual").addEventListener("click", () => exportProject("bilingual-srt"));
$("export-cards").addEventListener("click", () => exportProject("cards-csv"));
$("export-md").addEventListener("click", () => exportProject("md"));
$("copy-note").addEventListener("click", async () => {
  const project = selected();
  if (!project?.notes?.text) { toast("这个项目还没有笔记。", true); return; }
  try {
    await navigator.clipboard.writeText(project.notes.text);
    toast("笔记已复制到剪贴板");
  } catch {
    toast("无法写入剪贴板。", true);
  }
});
$("export-note").addEventListener("click", () => exportProject("md"));
$("export-audio").addEventListener("click", async () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  $("export-menu").open = false;
  if (fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    if (await backend.exportAudio(project.id)) toast("已导出音频（只有声音，没有画面）");
  } catch (error) {
    toast(errorText(error, "导出音频失败。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
});
$("export-clip").addEventListener("click", () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  $("export-menu").open = false;
  const start = editField("开始时间", clockText(media.currentTime, true));
  const end = editField("结束时间", clockText(Number.isFinite(media.duration) ? media.duration : media.currentTime, true));
  const hint = element("p", "", "输入时间码或秒数，片段会保存为 MP4。");
  openEdit("导出视频片段", [start.field, end.field, hint], async () => {
    const from = readTime(start.input);
    const to = readTime(end.input);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) throw new Error("请填写有效的片段起止时间。");
    const saved = await backend.saveClip(project.id, from, to);
    if (saved) toast("视频片段已导出");
    return saved;
  }, "导出");
});
$("export-burn").addEventListener("click", () => {
  const project = selected();
  if (!project?.media) { toast("请先导入视频。", true); return; }
  if (!project.segments.length) { toast("这个项目还没有字幕。", true); return; }
  $("export-menu").open = false;
  const select = element("select");
  for (const [value, label] of [["plain", "原字幕"], ["translated", "译文字幕"], ["bilingual", "双语"]]) {
    const option = element("option", "", label);
    option.value = value;
    if (value !== "plain" && !project.translation) option.disabled = true;
    select.append(option);
  }
  const field = element("label", "", "烧录哪一层字幕");
  field.append(select);
  // 烧录前先合计一下：会画进去多少句、哪几句缺译文、哪几句会被折成三行以上。
  const preview = element("p", "panel-hint burn-preview", "正在合计要烧录的字幕…");
  const refreshPreview = async () => {
    try {
      const result = await backend.studioCompute("burn", {
        segments: project.segments,
        layer: select.value,
        translation: project.translation?.items || null
      });
      const notes = ["将烧录 " + result.burnable + " 句"];
      if (result.missing.length) notes.push("缺译文 " + result.missing.length + " 句（这几句会用原文）");
      if (result.skipped.length) notes.push("空白句跳过 " + result.skipped.length + " 处");
      if (result.tooLong.length) notes.push("超过两行 " + result.tooLong.length + " 句（画面里会挤）");
      const first = result.rows.slice(0, 3).map(row => "[" + clockText(row.start) + "] " + row.text.replace(/\n/g, " / "));
      preview.textContent = notes.join("；") + (first.length ? "。开头几句：" + first.join("　") : "");
    } catch (error) {
      preview.textContent = errorText(error, "无法预览烧录内容。");
    }
  };
  select.addEventListener("change", refreshPreview);
  // 字幕样式：字号 / 位置 / 描边，上次选的记在本机，下次打开沿用。
  let savedStyle = { fontSize: 16, position: "bottom", outline: 1 };
  try { savedStyle = { ...savedStyle, ...(JSON.parse(localStorage.getItem("pianke-burn-style") || "null") || {}) }; } catch { /* 存储不可用就用默认 */ }
  const sizeLabel = element("label", "", "字号");
  const sizeInput = element("input");
  sizeInput.type = "number";
  sizeInput.min = "10";
  sizeInput.max = "60";
  sizeInput.step = "1";
  sizeInput.value = String(savedStyle.fontSize ?? 16);
  sizeLabel.append(sizeInput);
  const positionLabel = element("label", "", "位置");
  const positionSelect = element("select");
  for (const [value, label] of [["bottom", "底部"], ["middle", "画面中间"], ["top", "顶部"]]) {
    const option = element("option", "", label);
    option.value = value;
    positionSelect.append(option);
  }
  positionSelect.value = savedStyle.position || "bottom";
  positionLabel.append(positionSelect);
  const outlineLabel = element("label", "", "描边");
  const outlineSelect = element("select");
  for (const [value, label] of [["0", "无"], ["1", "细"], ["2", "中等"], ["3", "粗"]]) {
    const option = element("option", "", label);
    option.value = value;
    outlineSelect.append(option);
  }
  outlineSelect.value = String(savedStyle.outline ?? 1);
  outlineLabel.append(outlineSelect);
  const styleRow = element("div", "burn-style-row");
  styleRow.append(sizeLabel, positionLabel, outlineLabel);
  const styleHint = element("p", "panel-hint burn-style-hint", "");
  const syncStyleHint = () => {
    const at = positionSelect.selectedOptions[0]?.textContent || "底部";
    styleHint.textContent = "字幕样式：字号 " + sizeInput.value + " · " + at + " · 描边" + (outlineSelect.selectedOptions[0]?.textContent || "细");
  };
  for (const node of [sizeInput, positionSelect, outlineSelect]) node.addEventListener("input", syncStyleHint);
  syncStyleHint();
  const hint = element("p", "", "字幕会画进新视频并保存为 MP4。原视频不会被修改，耗时取决于视频长度。");
  // 真实视频踩过：源视频自带硬字幕时，烧进去会和原来的字叠在一起。
  const hardSubHint = element("p", "burn-hard-hint",
    "注意：如果这个视频画面里本来就有硬字幕，烧进去会叠在一起——可以先用「识别硬字幕」把原来的字幕抠成文本，再决定要不要烧。");
  openEdit("烧录字幕到视频", [field, preview, styleRow, styleHint, hardSubHint, hint], async () => {
    const style = {
      fontSize: Number(sizeInput.value),
      position: positionSelect.value,
      outline: Number(outlineSelect.value)
    };
    const saved = await backend.burnSubtitles(project.id, { mode: select.value, style });
    if (saved) {
      try { localStorage.setItem("pianke-burn-style", JSON.stringify(style)); } catch { /* 记不住也不影响这次烧录 */ }
      toast(saved.fallback
        ? "字幕视频已导出，有 " + saved.fallback + " 句缺译文用了原文"
        : "字幕视频已导出", Boolean(saved.fallback));
    }
    return saved;
  }, "开始烧录");
  refreshPreview();
});
document.addEventListener("click", (event) => {
  const menu = $("export-menu");
  if (menu.open && !menu.contains(event.target)) menu.open = false;
  const layoutMenu = $("layout-menu");
  if (layoutMenu.open && !layoutMenu.contains(event.target)) layoutMenu.open = false;
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if ($("export-menu").open) {
    $("export-menu").open = false;
    $("export-menu").querySelector("summary").focus();
  }
  if ($("layout-menu").open) $("layout-menu").open = false;
});

// 换搜索词要回第一页：否则搜出 5 条时还停在第 3 页，看起来像「没搜到」；长字幕（>300 句）防抖避免连续按键重建 DOM。
let searchDebounceTimer = 0;
search.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  const run = () => { segmentPage = 0; segmentPageLocked = false; renderSegments(); };
  const total = selected()?.segments?.length || 0;
  if (!search.value.trim() || total <= SEGMENT_PAGE_SIZE) run();
  else searchDebounceTimer = setTimeout(run, 100);
});
for (const id of ["filter-all", "filter-marked"]) {
  $(id).addEventListener("click", () => {
    markedOnly = id === "filter-marked";
    renderSegments();
  });
}
$("follow-toggle").addEventListener("click", () => {
  followsPlayback = !followsPlayback;
  $("follow-toggle").setAttribute("aria-pressed", String(followsPlayback));
  if (followsPlayback) revealRow();
});
$("offset-subtitles").addEventListener("click", offsetSubtitles);

$("play-toggle").addEventListener("click", togglePlayback);
$("stage-play").addEventListener("click", togglePlayback);
$("media-go-subtitles").addEventListener("click", () => {
  const heading = $("transcript-heading");
  heading.focus({ preventScroll: true });
  heading.scrollIntoView?.({ block: "start" });
});
$("media-reimport").addEventListener("click", () => $("new-open").click());
$("media-download-source").addEventListener("click", async () => {
  const project = selected();
  if (!project || !project.sourceUrl || fileDialogOpen) return;
  const button = $("media-download-source");
  beginOnlineImport(button);
  try {
    const updated = await backend.downloadProjectMedia(project.id);
    storeProject(updated);
    if (selectedId === updated.id) loadMedia(updated, true);
    toast("原视频已下载并关联到项目");
  } catch (error) {
    toast(errorText(error, "下载原视频失败。"), true);
  } finally {
    finishOnlineImport();
  }
});
media.addEventListener("loadedmetadata", () => {
  if (!media.hasAttribute("src") || media.error) return;
  mediaUnavailable = false;
  if (media.videoWidth) $("media-placeholder").hidden = true;
  else showMediaPlaceholder("音频", selected()?.title ?? "");
  media.playbackRate = Number($("media-rate").value);
  setMediaControls(true);
  renderTime();
  renderQuality();
});
media.addEventListener("error", () => reportMediaFailure(media.error));
for (const event of ["timeupdate", "durationchange", "seeked"]) media.addEventListener(event, renderTime);
for (const event of ["play", "pause", "ended"]) media.addEventListener(event, updatePlaybackStatus);
position.addEventListener("input", () => seekTo(Number(position.value)));
$("volume-toggle").addEventListener("click", () => { media.muted = !media.muted; });
media.addEventListener("volumechange", () => {
  const volume = $("volume-toggle");
  const label = media.muted ? "取消静音" : "静音";
  volume.firstElementChild.firstElementChild.setAttribute("href", media.muted ? "#i-muted" : "#i-volume");
  volume.setAttribute("aria-label", label);
  volume.setAttribute("aria-pressed", String(media.muted));
  volume.title = label;
});
$("media-rate").addEventListener("change", (event) => { media.playbackRate = Number(event.target.value); });
$("fullscreen").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $("player").requestFullscreen();
  } catch {
    toast("无法进入全屏。", true);
  }
});
document.addEventListener("fullscreenchange", () => {
  const label = document.fullscreenElement ? "退出全屏" : "全屏";
  $("fullscreen").setAttribute("aria-label", label);
  $("fullscreen").title = label;
});

// 右栏分四种视图：全文总结 / 自定义总结 / 原文细读 / 字幕脚本。
function setAssistantView(view) {
  $("summary-view").hidden = view !== "full";
  $("custom-summary").hidden = view !== "custom";
  $("source-view").hidden = view !== "source";
  $("script-view").hidden = view !== "script";
  $("highlights-view").hidden = view !== "highlights";
  $("visualize-view").hidden = view !== "visualize";
  if (view === "source") renderSourceView();
  if (view === "script") renderScriptView();
  if (view === "highlights") renderHighlightView();
}

// 高光笔记：被标记的句子，可跳转、可单条取消，也可以勾几条批量复制 / 导出 / 取消。
let highlightPicked = new Set();

function highlightSegments(project) {
  return (project?.segments || []).filter(segment => segment && segment.marked);
}

function updateHighlightToolbar(marked) {
  // 句子被取消标记后，选中集合里不能留幽灵 id。
  const ids = new Set(marked.map(segment => segment.id));
  for (const id of [...highlightPicked]) if (!ids.has(id)) highlightPicked.delete(id);
  const meta = [];
  if (marked.length) meta.push(marked.length + " 条");
  if (highlightPicked.size) meta.push("选中 " + highlightPicked.size);
  $("highlight-meta").textContent = meta.join(" · ");
  const picked = highlightPicked.size > 0;
  $("highlight-picked-tools").hidden = !picked;
  const all = $("highlight-select-all");
  all.disabled = !marked.length;
  all.checked = Boolean(marked.length) && highlightPicked.size === marked.length;
  all.indeterminate = picked && highlightPicked.size < marked.length;
}

function renderHighlightView() {
  const project = selected();
  const host = $("highlight-body");
  const marked = highlightSegments(project);
  updateHighlightToolbar(marked);
  if (!marked.length) {
    host.replaceChildren(element("p", "panel-hint", "还没有高光。点字幕右侧的「标记」按钮收进来。"));
    return;
  }
  host.replaceChildren(...marked.map(segment => {
    const row = element("div", "script-row highlight-row");
    row.classList.toggle("picked", highlightPicked.has(segment.id));
    const pick = element("input", "highlight-pick");
    pick.type = "checkbox";
    pick.checked = highlightPicked.has(segment.id);
    pick.setAttribute("aria-label", "选中这一条高光");
    pick.addEventListener("change", () => {
      if (pick.checked) highlightPicked.add(segment.id);
      else highlightPicked.delete(segment.id);
      row.classList.toggle("picked", pick.checked);
      updateHighlightToolbar(marked);
    });
    const time = element("button", "script-time", clockText(segment.start));
    time.type = "button";
    time.addEventListener("click", () => seekTo(segment.start));
    const text = element("span", "script-text", segment.text);
    const remove = element("button", "text-button", "取消");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try {
        await toggleMark(project.id, segment.id);
        highlightPicked.delete(segment.id);
        renderHighlightView();
      } catch (error) {
        toast(errorText(error, "无法取消标记。"), true);
      }
    });
    row.append(pick, time, text, remove);
    return row;
  }));
}

function highlightText(segments) {
  return segments.map(segment => `[${clockText(segment.start)}] ${segment.text.trim()}`).join("\n");
}

function pickedHighlights() {
  const marked = highlightSegments(selected());
  return marked.filter(segment => highlightPicked.has(segment.id));
}

$("highlight-select-all").addEventListener("change", () => {
  const marked = highlightSegments(selected());
  if ($("highlight-select-all").checked) for (const segment of marked) highlightPicked.add(segment.id);
  else highlightPicked.clear();
  renderHighlightView();
});

$("highlight-copy-picked").addEventListener("click", async () => {
  const picked = pickedHighlights();
  if (!picked.length) { toast("先勾几条高光。", true); return; }
  try {
    await navigator.clipboard.writeText(highlightText(picked));
    toast("已复制选中的 " + picked.length + " 条高光");
  } catch {
    toast("无法写入剪贴板。", true);
  }
});

$("highlight-export-picked").addEventListener("click", async () => {
  const project = selected();
  const picked = pickedHighlights();
  if (!project || !picked.length) { toast("先勾几条高光。", true); return; }
  try {
    const body = "# " + project.title + " · 高光笔记\n\n" + picked.map(segment => "## " + clockText(segment.start) + "\n\n" + segment.text.trim()).join("\n\n") + "\n";
    const saved = await backend.saveText({ text: body, name: project.title + "-高光" });
    if (saved) toast("选中的 " + picked.length + " 条高光已存为 Markdown");
  } catch (error) {
    toast(errorText(error, "导出高光失败。"), true);
  }
});

$("highlight-drop-picked").addEventListener("click", async () => {
  const project = selected();
  const picked = pickedHighlights();
  if (!project || !picked.length) { toast("先勾几条高光。", true); return; }
  try {
    const ids = new Set(picked.map(segment => segment.id));
    const segments = project.segments.map(segment => ids.has(segment.id) ? { ...segment, marked: false } : segment);
    await backend.update(project.id, { segments });
    project.segments = segments;
    highlightPicked.clear();
    renderHighlightView();
    renderSegments();
    toast("已取消 " + picked.length + " 条高光");
  } catch (error) {
    toast(errorText(error, "无法取消高光。"), true);
  }
});

$("highlight-clear").addEventListener("click", async () => {
  const project = selected();
  const marked = (project?.segments || []).filter(segment => segment.marked);
  if (!marked.length) { toast("还没有高光。", true); return; }
  try {
    const segments = project.segments.map(segment => ({ ...segment, marked: false }));
    await backend.update(project.id, { segments });
    project.segments = segments;
    renderHighlightView();
    renderSegments();
    toast("已取消 " + marked.length + " 条高光");
  } catch (error) {
    toast(errorText(error, "无法取消高光。"), true);
  }
});

$("visualize-run").addEventListener("click", () => $("make-visual").click());
$("visualize-chart").addEventListener("click", () => $("feature-chart").click());
$("highlight-copy").addEventListener("click", async () => {
  const project = selected();
  const marked = (project?.segments || []).filter(segment => segment.marked);
  if (!marked.length) { toast("还没有高光。", true); return; }
  const text = marked.map(segment => `[${clockText(segment.start)}] ${segment.text.trim()}`).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("高光已复制");
  } catch {
    toast("无法写入剪贴板。", true);
  }
});

// 原文细读：把逐句字幕并成可读段落。
function renderSourceView() {
  const project = selected();
  const host = $("source-body");
  if (!project || !project.segments.length) {
    host.replaceChildren(element("p", "panel-hint", "这个项目还没有原文。"));
    $("source-meta").textContent = "";
    return;
  }
  const paragraphs = [];
  let current = "";
  let start = 0;
  const push = () => {
    if (current.trim()) paragraphs.push({ start, text: current.trim() });
    current = "";
  };
  for (let index = 0; index < project.segments.length; index += 1) {
    const segment = project.segments[index];
    if (!current) start = segment.start;
    current += segment.text.trim();
    const longEnough = current.length >= 180;
    // 用下标取下一句，别用 indexOf——长字幕下那是 O(n²)。
    const next = project.segments[index + 1];
    const gap = Boolean(next) && (next.start - segment.end) > 2;
    if (longEnough || /[。！？!?]$/.test(current.trim()) || gap) push();
  }
  push();
  $("source-meta").textContent = paragraphs.length + " 段 · " + project.segments.length + " 句";
  host.replaceChildren(...paragraphs.map((paragraph, index) => {
    const block = element("p", "source-paragraph");
    const mark = element("button", "source-time", clockText(paragraph.start));
    mark.type = "button";
    mark.title = "跳到这一段";
    mark.addEventListener("click", () => seekTo(paragraph.start));
    block.append(mark, element("span", "", paragraph.text));
    block.dataset.index = String(index);
    return block;
  }));
}

// 字幕脚本：逐句「时间戳 + 文本」，点时间戳跳转。
let speakerMode = false;

// ---- 三栏宽度：可拖拽、可记住、双击复位 ----
const PANEL_WIDTH_KEY = "pianke:layout";
const PANEL_WIDTH_DEFAULT = { rail: 268, assistant: 440 };
const PANEL_WIDTH_LIMITS = { rail: [236, 380], assistant: [320, 780], center: 380 };

function readPanelWidths() {
  try {
    const saved = JSON.parse(localStorage.getItem(PANEL_WIDTH_KEY) || "{}");
    return {
      rail: clampWidth(saved.rail, PANEL_WIDTH_LIMITS.rail, PANEL_WIDTH_DEFAULT.rail),
      assistant: clampWidth(saved.assistant, PANEL_WIDTH_LIMITS.assistant, PANEL_WIDTH_DEFAULT.assistant)
    };
  } catch { return { ...PANEL_WIDTH_DEFAULT }; }
}

function clampWidth(value, range, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(range[1], Math.max(range[0], Math.round(number)));
}

function applyLayoutWidths(widths) {
  const root = document.documentElement;
  root.style.setProperty("--rail-width", widths.rail + "px");
  root.style.setProperty("--assistant-width", widths.assistant + "px");
  root.style.setProperty("--drawer-width", widths.assistant + "px");
  positionLayoutHandles();
}

function positionLayoutHandles() {
  const rail = $("drag-rail");
  const assistant = $("drag-assistant");
  const sidebar = document.querySelector(".project-sidebar");
  const drawer = $("assistant-drawer");
  if (rail && sidebar) rail.style.left = Math.round(sidebar.getBoundingClientRect().right - 3) + "px";
  if (assistant && drawer) {
    const box = drawer.getBoundingClientRect();
    const visible = !drawer.hidden && box.width > 0;
    assistant.hidden = !visible;
    if (visible) assistant.style.left = Math.round(box.left - 3) + "px";
  }
}

function savePanelWidths(widths) {
  try { localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(widths)); } catch { /* 隐私模式写不了就算了 */ }
}

// Agent 模式：工具条芯片，按下就是开着（和 BibiGPT 一样是按钮不是开关）。
let agentChipBound = false;
function bindAgentChip() {
  if (agentChipBound) return;
  const chip = $("agent-mode");
  if (!chip) return;
  agentChipBound = true;
  chip.addEventListener("click", () => {
    const next = chip.getAttribute("aria-pressed") !== "true";
    chip.setAttribute("aria-pressed", String(next));
  });
}
let layoutDragBound = false;
function bindLayoutDrag() {
  if (layoutDragBound) return;
  layoutDragBound = true;
  let widths = readPanelWidths();
  applyLayoutWidths(widths);
  const startDrag = (event, which) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = which === "rail" ? widths.rail : widths.assistant;
    document.body.classList.add("resizing");
    const move = moveEvent => {
      const delta = moveEvent.clientX - startX;
      const range = PANEL_WIDTH_LIMITS[which];
      // 右栏是左侧往左拖变宽，方向相反
      const raw = which === "rail" ? startWidth + delta : startWidth - delta;
      const maxByCenter = which === "assistant"
        ? Math.min(range[1], window.innerWidth - widths.rail - PANEL_WIDTH_LIMITS.center)
        : range[1];
      const next = clampWidth(raw, [range[0], Math.max(range[0], maxByCenter)], startWidth);
      if (which === "rail") widths.rail = next; else widths.assistant = next;
      applyLayoutWidths(widths);
    };
    const end = () => {
      document.body.classList.remove("resizing");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      savePanelWidths(widths);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
  };
  $("drag-rail")?.addEventListener("pointerdown", event => startDrag(event, "rail"));
  $("drag-assistant")?.addEventListener("pointerdown", event => startDrag(event, "assistant"));
  const reset = () => {
    widths = { ...PANEL_WIDTH_DEFAULT };
    applyLayoutWidths(widths);
    savePanelWidths(widths);
  };
  $("drag-rail")?.addEventListener("dblclick", reset);
  $("drag-assistant")?.addEventListener("dblclick", reset);
  window.addEventListener("resize", positionLayoutHandles);
}

let speakerToggleBound = false;
function bindSpeakerToggle() {
  if (speakerToggleBound) return;
  speakerToggleBound = true;
  $("script-speakers")?.addEventListener("click", () => { speakerMode = !speakerMode; renderScriptView(); });
}

function renderScriptView() {
  const project = selected();
  const host = $("script-body");
  if (!project || !project.segments.length) {
    host.replaceChildren(element("p", "panel-hint", "这个项目还没有字幕。"));
    $("script-meta").textContent = "";
    return;
  }
  const listen = $("script-speakers");
  if (listen) {
    listen.textContent = speakerMode ? "按句显示" : "按说话人分组";
    listen.title = speakerMode ? "回到逐句编辑" : "字幕里带 A: / 主持人：这类标记时，按说话人分组看";
  }
  if (speakerMode) renderScriptBySpeaker(project, host);
  else renderScriptRows(project, host);
}

async function renderScriptBySpeaker(project, host) {
  let groups;
  try {
    groups = await backend.speakerGroups(project.id);
  } catch (error) {
    host.replaceChildren(element("p", "panel-hint", errorText(error, "读不出说话人分组。")));
    return;
  }
  const turns = (groups && groups.turns) || [];
  if (!groups || !groups.hasLabels) {
    host.replaceChildren(element("p", "panel-hint", "这份字幕没有说话人标记；导入带「A: / 主持人：」这类前缀的字幕才会分组显示。"));
    return;
  }
  const nodes = [];
  for (const turn of turns) {
    const card = element("div", "speaker-turn");
    const head = element("div", "speaker-head");
    head.append(element("span", "speaker-name", turn.speaker || "未标注"), element("span", "speaker-meta", turn.cues.length + " 句 · " + clockText(turn.start) + "–" + clockText(turn.end)));
    card.append(head);
    for (const cue of turn.cues) {
      const row = element("div", "script-row");
      const time = element("button", "script-time", clockText(cue.start));
      time.type = "button";
      time.addEventListener("click", () => seekTo(cue.start));
      row.append(time, element("span", "speaker-line", cue.text));
      card.append(row);
    }
    nodes.push(card);
  }
  host.replaceChildren(...nodes);
}

function renderScriptRows(project, host) {
  // 脚本视图也封顶：它每句还要建一个 input，比主列表更吃内存。
  // 超出的部分让用户去字幕工作室改（那边本来就分页）。
  const rows = project.segments.slice(0, SEGMENT_PAGE_SIZE);
  const nodes = rows.map(segment => {
    const row = element("div", "script-row");
    const time = element("button", "script-time", clockText(segment.start));
    time.type = "button";
    time.addEventListener("click", () => seekTo(segment.start));
    const input = element("input", "script-input");
    input.value = segment.text;
    input.maxLength = 5000;
    input.addEventListener("change", async () => {
      const text = input.value.trim();
      if (!text || text === segment.text) { input.value = segment.text; return; }
      try {
        const segments = project.segments.map(item => item.id === segment.id ? { ...item, text } : { ...item });
        await backend.update(project.id, { segments });
        segment.text = text;
        toast("已保存这一句");
        renderSegments();
        refreshDagBadge(project);
      } catch (error) {
        input.value = segment.text;
        toast(errorText(error, "无法保存这一句。"), true);
      }
    });
    row.append(time, input);
    return row;
  });
  if (project.segments.length > rows.length) {
    nodes.push(element("p", "panel-hint",
      "这份字幕共 " + project.segments.length + " 句，脚本视图只列出前 " + rows.length + " 句（再多会把窗口拖崩）。整份改动用「字幕工作室」，那边分页。"));
  }
  host.replaceChildren(...nodes);
}

$("source-copy").addEventListener("click", async () => {
  const project = selected();
  if (!project?.segments.length) { toast("这个项目还没有原文。", true); return; }
  try {
    await navigator.clipboard.writeText(project.segments.map(segment => segment.text.trim()).join("\n"));
    toast("原文已复制");
  } catch {
    toast("无法写入剪贴板。", true);
  }
});
$("source-editor").addEventListener("click", () => gotoPage("studio"));

function markDocTab(id) {
  for (const tab of document.querySelectorAll(".doc-tab")) {
    tab.classList.toggle("active", tab.id === id);
    tab.setAttribute("aria-selected", String(tab.id === id));
  }
}

$("notes-tab").addEventListener("click", () => {
  markDocTab("notes-tab");
  setAssistantView("full");
  $("notes-panel").hidden = false;
});
$("notes-tab").addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  selectCenterTab("chat");
});

$("tab-custom-summary").addEventListener("click", () => {
  markDocTab("tab-custom-summary");
  selectTab("notes");
  setAssistantView("custom");
  $("notes-prompt").focus();
});
$("tab-source").addEventListener("click", () => {
  markDocTab("tab-source");
  selectTab("notes");
  setAssistantView("source");
});
$("tab-script").addEventListener("click", () => {
  markDocTab("tab-script");
  selectTab("notes");
  setAssistantView("script");
});
$("tab-doc-highlights").addEventListener("click", () => {
  markDocTab("tab-doc-highlights");
  selectTab("notes");
  setAssistantView("highlights");
});
$("tab-visualize").addEventListener("click", () => {
  markDocTab("tab-visualize");
  selectTab("notes");
  setAssistantView("visualize");
});

// 状态行三个动作：编辑需求 / 出导图 / 重新总结
$("status-edit").addEventListener("click", () => $("tab-custom-summary").click());
$("status-mindmap").addEventListener("click", () => $("make-mindmap").click());
async function renderVersionHistoryPanel() {
  const project = selected();
  const panel = $("version-history-panel");
  const listEl = $("version-history-list");
  const diffEl = $("version-diff-view");
  if (!panel || !listEl || !project) return;
  if (diffEl) { diffEl.hidden = true; diffEl.textContent = ""; }
  listEl.replaceChildren(element("p", "panel-hint", "正在读取版本历史…"));
  try {
    const versions = await backend.listVersions(project.id);
    if (!Array.isArray(versions) || !versions.length) {
      listEl.replaceChildren(element("p", "panel-hint", "还没有旧版本。重新生成笔记或学习卡时，旧结果会自动保存在这里。"));
      return;
    }
    listEl.replaceChildren(...versions.map(v => {
      const row = element("div", "env-item-row");
      const main = element("div", "env-item-main");
      const kindLabel = v.kind === "flashcards" ? "学习卡" : "笔记";
      const timeLabel = v.createdAt ? new Date(v.createdAt).toLocaleString("zh-CN", { hour12: false }) : "";
      const headText = `[${kindLabel}] ${v.label || v.model || "历史版本"} · ${timeLabel}`;
      main.append(
        element("strong", "artifact-title", headText),
        element("span", "env-item-meta", v.preview || "")
      );
      const actions = element("div", "env-item-actions");
      const diffBtn = element("button", "chip-btn", "对比当前");
      diffBtn.type = "button";
      diffBtn.addEventListener("click", async () => {
        try {
          const diff = await backend.diffVersion(project.id, v.id);
          if (diffEl) {
            const summary = `与当前版本对比：+${diff.added} 行 / -${diff.removed} 行（未变 ${diff.unchanged} 行）\n\n`;
            const body = (diff.lines || []).slice(0, 120).map(l => (l.type === "add" ? "+ " : l.type === "del" ? "- " : "  ") + l.text).join("\n");
            diffEl.textContent = summary + body;
            diffEl.hidden = false;
          }
        } catch (err) {
          toast(errorText(err, "无法对比版本。"), true);
        }
      });
      const restoreBtn = element("button", "chip-btn accent", "恢复");
      restoreBtn.type = "button";
      restoreBtn.addEventListener("click", async () => {
        try {
          const updated = await backend.restoreVersion(project.id, v.id);
          storeProject(updated);
          renderProject();
          toast("已恢复所选历史版本（原当前版本已自动备份）。");
          void renderVersionHistoryPanel();
        } catch (err) {
          toast(errorText(err, "恢复版本失败。"), true);
        }
      });
      const delBtn = element("button", "chip-btn", "删除");
      delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        try {
          const updated = await backend.deleteVersion(project.id, v.id);
          storeProject(updated);
          void renderVersionHistoryPanel();
        } catch (err) {
          toast(errorText(err, "删除历史版本失败。"), true);
        }
      });
      actions.append(diffBtn, restoreBtn, delBtn);
      row.append(main, actions);
      return row;
    }));
  } catch (error) {
    listEl.replaceChildren(element("p", "panel-hint", "无法读取版本历史：" + errorText(error, "")));
  }
}

$("status-history")?.addEventListener("click", () => {
  const panel = $("version-history-panel");
  if (!panel) return;
  panel.hidden = !panel.hidden;
  if (!panel.hidden) void renderVersionHistoryPanel();
});
$("version-history-close")?.addEventListener("click", () => {
  if ($("version-history-panel")) $("version-history-panel").hidden = true;
});

$("status-regenerate").addEventListener("click", () => generate(false));
$("incremental-recompute").addEventListener("click", async () => {
  const project = selected();
  if (!project) return;
  let recomputeResult = null;
  try {
    await projectJob(project.id, "notes", async () => {
      recomputeResult = await backend.incrementalRecompute(project.id);
      return recomputeResult?.project || null;
    });
    if (recomputeResult) {
      const skippedN = Array.isArray(recomputeResult.skippedNodes) ? recomputeResult.skippedNodes.length : Number(recomputeResult.skippedNodes || 0);
      const recomputedN = Array.isArray(recomputeResult.recomputedNodes) ? recomputeResult.recomputedNodes.length : Number(recomputeResult.recomputedNodes || 0);
      const skippedS = Number(recomputeResult.skippedSubitems || 0);
      const recomputedS = Number(recomputeResult.recomputedSubitems || 0);
      const badge = $("dag-dirty-badge");
      if (badge) {
        badge.hidden = true;
        badge.textContent = "待重算 0";
      }
      toast(`增量局部重算完成：重算 ${recomputedN} 个节点（${recomputedS} 项），跳过 ${skippedN} 个节点（${skippedS} 项）`);
    }
  } catch (error) {
    toast(errorText(error, "增量局部重算失败。"), true);
  }
});
prompt.addEventListener("input", () => {
  if (selectedId) draftFor(selectedId).prompt = prompt.value;
  renderBusy();
});
question.addEventListener("input", () => {
  if (selectedId) draftFor(selectedId).question = question.value;
  question.setCustomValidity("");
});
$("use-frame").addEventListener("change", renderBusy);
$("save-prompt").addEventListener("click", savePrompt);
$("followup-send").addEventListener("click", async () => {
  let project = selected();
  const followup = $("followup-input").value.trim();
  if (!project || !followup) { toast("先写下要追加的要求。", true); return; }
  if (!project.segments?.length) {
    try {
      project = await ensureProjectSubtitles(project, "重新生成笔记");
    } catch (error) {
      showGenerationError(project.id, "notes", errorText(error, "自动转写失败，请重试。"));
      return;
    }
    if (!project) return;
  }
  // 这一行的静默 return 是「点了没反应」的另一个源头，交给 projectJob 统一提示。
  liveReasoning.set(project.id, { phase: "connecting", effort: currentThinkingEffort(), reasoning: "", content: "", reasoningChars: 0, contentChars: 0, startedAt: Date.now(), elapsedMs: 0 });
  markDocTab("notes-tab");
  selectTab("notes");
  setAssistantView("full");
  if (project.id === selectedId) renderReasoning(project);
  let failure;
  try {
    const updated = await projectJob(project.id, "notes", () => backend.generate(project.id, {
      prompt: prompt.value, summary: summaryOptions(), followup, model: $("run-model").value, thinkingEffort: currentThinkingEffort()
    }));
    if (updated) {
      $("followup-input").value = "";
      toast("已按追加要求重新生成");
    }
  } catch (error) {
    failure = errorText(error, "重新生成失败。");
  } finally {
    liveReasoning.delete(project.id);
    if (project.id === selectedId) renderResults();
  }
  if (failure) showGenerationError(project.id, "notes", failure);
});
$("notes-form").addEventListener("submit", (event) => { event.preventDefault(); generate(false); });
$("qa-form").addEventListener("submit", (event) => { event.preventDefault(); generate(true); });

// 模型 id 可能是本机 gguf 的完整路径：徽标和下拉只显示文件名，完整值留在 title 里。
function modelDisplayName(name) {
  const text = String(name || "").trim();
  if (!text) return "";
  const base = text.split(/[\\/]/).pop().replace(/\.gguf$/i, "");
  return base.length > 24 ? base.slice(0, 23) + "…" : base;
}

// 模型刚配好时把「未配置」留下的错误卡片和底部提示一起清掉，
// 否则会出现「已配置」与「这次没有生成成功 / 模型未配置」并存的矛盾画面。
function clearConfigurationErrors() {
  // 只清「缺配置」这一类错误：真正的生成失败（没有字幕、401、超时）必须留在卡片上。
  const stale = /未配置|请在模型设置|密钥|联网检索/;
  for (const map of [generationErrors.answer, generationErrors.notes]) {
    for (const [id, failure] of [...map]) if (stale.test(String(failure?.message || ""))) map.delete(id);
  }
  for (const [id, text] of [...notices]) {
    if (stale.test(String(text))) notices.delete(id);
  }
  renderBusy();
  if (selectedId) renderResults();
}

function updateModelStatus(status) {
  const wasConfigured = configured;
  configured = status.configured;
  visionConfigured = Boolean(status.visionConfigured ?? status.configured);
  lastModelStatus = status;
  const badge = $("model-state");
  badge.textContent = configured ? modelDisplayName(status.model) || "已配置" : "模型未配置 · 去设置";
  badge.title = configured ? status.model || badge.textContent : MODEL_UNCONFIGURED;
  badge.disabled = configured;
  badge.classList.toggle("configured", configured);
  renderModelPicker(status.model || "", status.provider);
  if (configured) {
    $("local-model-offer").hidden = true;
    if (!wasConfigured) clearConfigurationErrors();
  } else if (wasConfigured) {
    // 密钥被清空或换了 provider：重新给一次「检测到本机模型」的入口。
    $("local-model-offer").hidden = true;
    clearConfigurationErrors();
    offerLocalModel();
  }
}

// The per-run model defaults to the configured one; the user can switch to the
// other DeepSeek tiers for a single generation. 兼容接口只有它自己配的那个模型。
function renderModelPicker(configuredModel, provider) {
  const picker = $("run-model");
  const options = [];
  const tiers = provider === "deepseek" ? ["deepseek-chat", "deepseek-reasoner"] : [];
  picker.disabled = !configured;
  for (const name of configured ? [configuredModel, ...tiers] : []) {
    if (!name || options.some(option => option.value === name)) continue;
    const option = element("option", "", modelDisplayName(name) || name);
    option.title = name;
    option.value = name;
    options.push(option);
  }
  if (!options.length) {
    const option = element("option", "", "未配置模型");
    option.value = "";
    options.push(option);
  }
  const current = picker.value || configuredModel;
  picker.replaceChildren(...options);
  picker.value = options.some(option => option.value === current) ? current : options[0].value;
}

function syncVisionHint(status = lastModelStatus) {
  const hint = $("vision-hint");
  if (!hint) return;
  const mode = $("vision-mode")?.value || "follow";
  if (mode !== "custom") {
    hint.textContent = "跟随文本模型或兼容接口里的「视觉模型」处理画面问答、硬字幕识别和画面摘要。";
    return;
  }
  const baseUrl = ($("vision-base")?.value || "").trim();
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
  const keyText = isLocal && !status?.hasSavedVisionKey
    ? "本机回环地址无需填写 API 密钥。"
    : (status?.hasSavedVisionKey ? "已保存视觉密钥；留空可保留。" : "请填写视觉服务的 API 密钥。");
  hint.textContent = keyText + (status?.encryptionAvailable ? " 密钥由系统加密保存在本机。" : "") + " 画面分析会发送至独立视觉接口，文本总结仍走上方主模型。";
}

function syncModelClearAndHint(status) {
  if (!status) return;
  $("model-clear").checked = false;
  $("model-clear").disabled = !status.hasSavedKey;
  const service = status.provider === "deepseek" ? "DeepSeek" : status.provider === "openai" ? "OpenAI" : (status.isLocal ? "本机兼容服务（免密钥）" : "你填的兼容接口");
  const keyText = status.isLocal && !status.hasSavedKey
    ? "本机回环地址无需填写 API 密钥。"
    : (status.hasSavedKey ? "已保存密钥；留空可保留。" : status.environmentKey ? "正在使用环境变量中的密钥。" : "尚未配置密钥。");
  $("model-hint").textContent = keyText + (status.encryptionAvailable ? " 密钥由系统加密保存在本机。" : "") + ` 生成时字幕会发送至 ${service}。`;
}

async function showProviderSettings(provider, { preserveVision = false } = {}) {
  const status = await backend.modelStatus(provider);
  lastModelStatus = status;
  const compat = status.provider === "compat";
  $("model-provider").value = status.provider;
  $("model-name").value = status.model;
  $("model-key").value = "";
  $("model-base").value = status.baseUrl || "";
  $("model-vision").value = status.visionModel || "";
  $("compat-base").hidden = !compat;
  $("compat-vision").hidden = !compat;
  syncModelClearAndHint(status);
  if ($("compat-probe-status")) $("compat-probe-status").textContent = "";
  if ($("text-test-status")) { $("text-test-status").textContent = ""; $("text-test-status").className = "panel-hint"; }
  if (!preserveVision) {
    const visionMode = status.visionMode === "custom" ? "custom" : "follow";
    if ($("vision-mode")) $("vision-mode").value = visionMode;
    if ($("vision-custom")) $("vision-custom").hidden = visionMode !== "custom";
    if ($("vision-base")) $("vision-base").value = status.visionBaseUrl || "";
    if ($("vision-model")) $("vision-model").value = status.visionServiceModel || "";
    if ($("vision-key")) $("vision-key").value = "";
    if ($("vision-clear")) {
      $("vision-clear").checked = false;
      $("vision-clear").disabled = !status.hasSavedVisionKey;
    }
    if ($("vision-probe-status")) $("vision-probe-status").textContent = "";
    if ($("vision-test-status")) { $("vision-test-status").textContent = ""; $("vision-test-status").className = "panel-hint"; }
    syncVisionHint(status);
  }
}
async function loadModelSettingsPage() {
  try {
    await showProviderSettings();
    $("model-error").textContent = "";
  } catch (error) {
    toast(errorText(error, "无法读取模型设置。"), true);
  }
}

let searchSettingsRead = 0;

function renderSearchStatus(status) {
  const { provider } = status;
  const searxng = provider === "searxng";
  const tavily = provider === "tavily";
  $("search-provider").value = provider;
  $("search-endpoint").value = status.endpoint || "";
  $("search-key").value = "";
  $("search-endpoint").disabled = !searxng && !tavily;
  $("search-key").disabled = !tavily;
  $("search-clear-key").checked = false;
  $("search-key-options").hidden = !tavily || !(status.hasKey || status.keyUnavailable || status.requiresKeyReentry);
  $("search-endpoint").placeholder = searxng ? "填写 SearXNG 站点地址" : tavily ? "留空用 Tavily 官方地址"
    : provider === "deepseek" ? "固定使用 DeepSeek 官方地址" : "无需填写";
  $("search-key").placeholder = tavily ? (status.hasKey ? "留空保留已保存的 Tavily 密钥" : "填写 Tavily 密钥")
    : provider === "deepseek" ? "使用「模型服务」里的 DeepSeek 密钥" : "无需填写";
  let message = "未启用联网搜索。";
  if (provider === "deepseek") {
    message = status.hasKey
      ? "DeepSeek 密钥已配置：搜索和网页抓取均使用官方地址。"
      : "DeepSeek 检索需要先在「模型服务」里配置 DeepSeek 密钥。";
  } else if (status.invalidEndpoint) {
    message = "已保存的检索地址无效，请修改后再使用。";
  } else if (searxng) {
    message = status.endpoint ? "已配置 SearXNG：" + status.endpoint : "SearXNG 还没填地址。";
  } else if (tavily) {
    if (status.requiresKeyReentry) message = "旧版 Tavily 自定义地址的密钥归属无法确认。请核对地址并重新填写 Tavily 密钥。";
    else if (status.keyUnavailable) message = "保存的 Tavily 密钥无法解密，请重新填写。";
    else message = status.hasKey ? "已配置 Tavily。" : "Tavily 需要密钥，尚未填写。";
  }
  if (status.legacyUnassigned && ((searxng && !status.endpoint) || (tavily && !status.hasKey && !status.requiresKeyReentry))) {
    message += "旧版有归属不明的设置，未自动复用。";
  }
  if (provider !== status.activeProvider) message += "切换服务将在保存后生效。";
  $("search-status").textContent = message;
  $("search-save").disabled = false;
}

async function loadSearchSettings(provider) {
  const request = ++searchSettingsRead;
  $("search-endpoint").value = "";
  $("search-key").value = "";
  $("search-endpoint").disabled = true;
  $("search-key").disabled = true;
  $("search-key-options").hidden = true;
  $("search-save").disabled = true;
  $("search-status").textContent = "正在读取检索设置…";
  try {
    const status = provider === undefined ? await backend.searchStatus() : await backend.searchStatus(provider);
    if (request === searchSettingsRead) renderSearchStatus(status);
  } catch (error) {
    if (request === searchSettingsRead) $("search-status").textContent = errorText(error, "无法读取检索设置。");
  }
}

$("search-provider").addEventListener("change", () => loadSearchSettings($("search-provider").value));
$("search-clear-key").addEventListener("change", () => {
  $("search-key").disabled = $("search-clear-key").checked;
  if ($("search-clear-key").checked) $("search-key").value = "";
});

$("search-save").addEventListener("click", async () => {
  const select = $("search-provider");
  const provider = select.value;
  const input = { provider };
  if (provider === "searxng" || provider === "tavily") input.endpoint = $("search-endpoint").value;
  if (provider === "tavily") {
    input.key = $("search-key").value;
    input.clearKey = $("search-clear-key").checked;
  }
  const request = ++searchSettingsRead;
  select.disabled = true;
  $("search-endpoint").disabled = true;
  $("search-key").disabled = true;
  $("search-clear-key").disabled = true;
  $("search-save").disabled = true;
  try {
    const status = await backend.saveSearchSettings(input);
    if (request === searchSettingsRead) renderSearchStatus(status);
    toast("联网搜索设置已保存");
  } catch (error) {
    toast(errorText(error, "无法保存联网搜索设置。"), true);
    if (request === searchSettingsRead) {
      $("search-endpoint").disabled = provider !== "searxng" && provider !== "tavily";
      $("search-key").disabled = provider !== "tavily" || $("search-clear-key").checked;
    }
  } finally {
    select.disabled = false;
    $("search-clear-key").disabled = false;
    if (request === searchSettingsRead) $("search-save").disabled = false;
  }
});

async function loadSettingsPage() {
  const searchSettings = loadSearchSettings();
  await loadModelSettingsPage();
  try {
    renderImageStatus(await backend.imageStatus());
    await searchSettings;
    renderDeliveryStatus(await backend.deliveryStatus());
    renderVault(await backend.vaultStatus());
    renderDownloadDir(await backend.workspaceSettings());
    renderTranscribeSettings(await backend.workspaceSettings());
  } catch (error) {
    toast(errorText(error, "无法读取本机设置。"), true);
  }
}

function renderDeliveryStatus(status) {
  window.PiankeUI?.renderDeliveryPanel?.(status, $);
}

$("delivery-save")?.addEventListener("click", () => {
  window.PiankeUI?.saveDeliveryFromUI?.({ backend, $, toast, errorText });
});

$("model-settings").addEventListener("click", async () => {
  gotoPage("settings");
  await loadModelSettingsPage();
});
$("model-state").addEventListener("click", () => $("model-settings").click());
$("top-new").addEventListener("click", () => gotoPage("new"));
$("top-search").addEventListener("click", () => gotoPage("search"));
$("settings-open").addEventListener("click", () => gotoPage("settings"));
$("record-open").addEventListener("click", () => gotoPage("record"));
$("folder-open").addEventListener("click", () => gotoPage("folder"));
$("channels-open").addEventListener("click", () => gotoPage("channels"));
for (const [button, page] of [["record-close", "content"], ["folder-close", "content"], ["channels-close", "content"]]) {
  $(button).addEventListener("click", () => gotoPage(page));
}
$("model-provider").addEventListener("change", async () => {
  try { await showProviderSettings($("model-provider").value, { preserveVision: true }); }
  catch (error) { $("model-error").textContent = errorText(error, "无法读取模型设置。"); }
});

function applyVisionPreset(url, suggestedModel, hintText) {
  if ($("vision-base")) $("vision-base").value = url;
  if (suggestedModel && $("vision-model") && !$("vision-model").value.trim()) $("vision-model").value = suggestedModel;
  if ($("model-error")) $("model-error").textContent = "";
  if ($("vision-probe-status")) $("vision-probe-status").textContent = hintText;
  syncVisionHint();
}
$("vision-mode").addEventListener("change", () => {
  const custom = $("vision-mode").value === "custom";
  if ($("vision-custom")) $("vision-custom").hidden = !custom;
  if ($("model-error")) $("model-error").textContent = "";
  syncVisionHint();
});
$("vision-base").addEventListener("input", () => syncVisionHint());
$("vision-preset-siliconflow").addEventListener("click", () => applyVisionPreset(
  "https://api.siliconflow.cn/v1",
  "Qwen/Qwen2.5-VL-72B-Instruct",
  "已填入 SiliconFlow 地址，请填写 API 密钥并确认视觉模型名称。"
));
$("vision-preset-local").addEventListener("click", () => applyVisionPreset(
  "http://127.0.0.1:8080/v1",
  "",
  "已填入本地服务地址（8080），无需 API 密钥；可点「探测视觉模型」自动读取。"
));
$("vision-probe-models").addEventListener("click", async () => {
  const statusEl = $("vision-probe-status");
  if (statusEl) statusEl.textContent = "正在探测视觉模型列表…";
  try {
    const res = await backend.probeModels({
      baseUrl: $("vision-base")?.value || "",
      key: $("vision-key")?.value || "",
      useSavedVisionKey: !$("vision-clear")?.checked
    });
    const models = Array.isArray(res?.models) ? res.models : [];
    if (!models.length) {
      if (statusEl) statusEl.textContent = "连接成功，但接口没有返回模型列表，请手动填写视觉模型名称。";
      return;
    }
    const preferred = models.find(name => /vl|vision|multimodal/i.test(name)) || models.find(name => /qwen/i.test(name)) || models[0];
    if ($("vision-model")) $("vision-model").value = preferred;
    if (statusEl) {
      statusEl.textContent = "发现 " + models.length + " 个模型：" + models.slice(0, 6).join("、") + (models.length > 6 ? "…" : "") +
        ($("vision-model")?.value === preferred ? "（已自动填入 " + preferred + "）" : "");
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = errorText(error, "探测视觉模型失败。");
  }
});

function applyLocalEndpointPreset(url, defaultHint, suggestedModel = "") {
  if ($("model-base")) $("model-base").value = url;
  if (suggestedModel && $("model-name") && !$("model-name").value.trim()) $("model-name").value = suggestedModel;
  if ($("model-error")) $("model-error").textContent = "";
  if ($("compat-probe-status")) $("compat-probe-status").textContent = defaultHint;
  if ($("text-test-status")) { $("text-test-status").textContent = ""; $("text-test-status").className = "panel-hint"; }
}
$("preset-compat-siliconflow")?.addEventListener("click", () => applyLocalEndpointPreset("https://api.siliconflow.cn/v1", "已填入硅基流动地址，请填写 API 密钥与模型名。", "Qwen/Qwen2.5-72B-Instruct"));
$("preset-compat-zhipu")?.addEventListener("click", () => applyLocalEndpointPreset("https://open.bigmodel.cn/api/paas/v4", "已填入智谱 GLM 地址，请填写 API 密钥与模型名。", "glm-4-flash"));
$("preset-compat-dashscope")?.addEventListener("click", () => applyLocalEndpointPreset("https://dashscope.aliyuncs.com/compatible-mode/v1", "已填入阿里百炼兼容地址，请填写 API 密钥与模型名。", "qwen-plus"));
$("preset-compat-ark")?.addEventListener("click", () => applyLocalEndpointPreset("https://ark.cn-beijing.volces.com/api/v3", "已填入火山方舟兼容地址，请填写 API 密钥与推理接入点/模型名。"));
$("preset-compat-openrouter")?.addEventListener("click", () => applyLocalEndpointPreset("https://openrouter.ai/api/v1", "已填入 OpenRouter 地址，请填写 API 密钥与模型名。", "deepseek/deepseek-chat"));
$("preset-local-llamacpp")?.addEventListener("click", () => applyLocalEndpointPreset("http://127.0.0.1:8080/v1", "已填入 llama.cpp 默认地址，无需 API 密钥；可点「探测本地模型」自动读取。"));
$("preset-local-ollama")?.addEventListener("click", () => applyLocalEndpointPreset("http://127.0.0.1:11434/v1", "已填入 Ollama 默认地址，无需 API 密钥；可点「探测本地模型」自动读取。"));
$("preset-local-vllm")?.addEventListener("click", () => applyLocalEndpointPreset("http://127.0.0.1:8000/v1", "已填入 vLLM / SGLang 默认地址，无需 API 密钥；可点「探测本地模型」自动读取。"));
$("preset-local-lmstudio")?.addEventListener("click", () => applyLocalEndpointPreset("http://127.0.0.1:1234/v1", "已填入 LM Studio 默认地址，无需 API 密钥；可点「探测本地模型」自动读取。"));

async function runModelConnectionTest(target, statusEl, buttonEl, { useSavedOnly = false } = {}) {
  if (!statusEl) return;
  if (buttonEl) buttonEl.disabled = true;
  statusEl.className = "panel-hint";
  statusEl.textContent = target === "vision" ? "正在测试视觉模型连接（发送 1×1 测试图）…" : "正在测试文本模型连接…";
  try {
    const payload = useSavedOnly
      ? { target, useSavedOnly: true }
      : {
          target,
          provider: $("model-provider")?.value || "deepseek",
          baseUrl: $("model-base")?.value || "",
          model: $("model-name")?.value || "",
          visionModel: $("model-vision")?.value || "",
          key: $("model-key")?.value || "",
          clearKey: Boolean($("model-clear")?.checked),
          visionMode: $("vision-mode")?.value || "follow",
          visionBaseUrl: $("vision-base")?.value || "",
          visionServiceModel: $("vision-model")?.value || "",
          visionKey: $("vision-key")?.value || "",
          clearVisionKey: Boolean($("vision-clear")?.checked)
        };
    const res = await backend.testModelConnection(payload);
    statusEl.className = "panel-hint test-status-ok";
    statusEl.textContent = "✓ " + (res?.detail || "连接成功");
  } catch (error) {
    statusEl.className = "panel-hint test-status-err";
    statusEl.textContent = "✗ " + errorText(error, "连接测试失败。");
  } finally {
    if (buttonEl) buttonEl.disabled = false;
  }
}
$("test-text-model")?.addEventListener("click", () => runModelConnectionTest("text", $("text-test-status"), $("test-text-model")));
$("test-vision-model")?.addEventListener("click", () => runModelConnectionTest("vision", $("vision-test-status"), $("test-vision-model")));
$("probe-compat-models")?.addEventListener("click", async () => {
  const statusEl = $("compat-probe-status");
  if (statusEl) statusEl.textContent = "正在探测模型列表…";
  try {
    const res = await backend.probeModels({ baseUrl: $("model-base")?.value || "", key: $("model-key")?.value || "" });
    const models = Array.isArray(res?.models) ? res.models : [];
    if (!models.length) {
      if (statusEl) statusEl.textContent = "连接成功，但接口没有返回模型列表，请手动填写模型名称。";
      return;
    }
    const preferred = models.find(name => /qwen/i.test(name)) || models[0];
    if ($("model-name")) $("model-name").value = preferred;
    if (statusEl) {
      statusEl.textContent = "发现 " + models.length + " 个模型：" + models.slice(0, 6).join("、") + (models.length > 6 ? "…" : "") +
        ($("model-name")?.value === preferred ? "（已自动填入 " + preferred + "）" : "");
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = errorText(error, "探测模型失败。");
  }
});
$("model-cancel").addEventListener("click", () => gotoPage("content"));
$("model-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const status = await backend.saveModelSettings({
      provider: $("model-provider").value,
      model: $("model-name").value,
      key: $("model-key").value,
      clearKey: $("model-clear").checked,
      baseUrl: $("model-base").value,
      visionModel: $("model-vision").value,
      visionMode: $("vision-mode")?.value || "follow",
      visionBaseUrl: $("vision-base")?.value || "",
      visionServiceModel: $("vision-model")?.value || "",
      visionKey: $("vision-key")?.value || "",
      clearVisionKey: Boolean($("vision-clear")?.checked)
    });
    $("model-key").value = "";
    if ($("vision-key")) $("vision-key").value = "";
    if ($("vision-clear")) {
      $("vision-clear").checked = false;
      $("vision-clear").disabled = !status.hasSavedVisionKey;
    }
    if ($("model-error")) $("model-error").textContent = "";
    syncModelClearAndHint(status);
    syncVisionHint(status);
    updateModelStatus(status);
    renderBusy();
    toast("模型设置已保存。");
  } catch (error) { $("model-error").textContent = errorText(error, "无法保存模型设置。"); }
});

async function offerLocalModel() {
  if (configured || window.PIANKE_WEB) return;
  try {
    const local = await backend.probeModels({ startup: true });
    if (!local || configured) return;
    const { baseUrl, service, port, model } = local;
    const banner = $("local-model-offer");
    const message = element("span", "", "检测到本机模型 · " + service + " " + port + " · " + model);
    message.setAttribute("role", "status");
    const use = element("button", "chip-btn accent", "使用这个模型");
    use.type = "button";
    use.addEventListener("click", async () => {
      use.disabled = true;
      try {
        const status = await backend.saveModelSettings(
          { provider: "compat", baseUrl, model, visionModel: model, key: "", clearKey: false },
          { onlyIfUnconfigured: true }
        );
        updateModelStatus(status);
        renderBusy();
      } catch {
        // 保留提示条，允许再次点击。
      } finally {
        use.disabled = false;
      }
    });
    const close = element("button", "chip-btn", "关闭");
    close.type = "button";
    close.addEventListener("click", () => { banner.hidden = true; });
    banner.replaceChildren(message, use, close);
    banner.hidden = false;
  } catch {
    // 本机服务未启动时继续正常打开工作区。
  }
}

async function refreshOnboardingBanner() {
  const banner = $("onboarding-banner");
  if (!banner) return;
  if (window.PIANKE_WEB) {
    banner.hidden = true;
    return;
  }
  try {
    const state = await backend.onboardingStatus();
    banner.hidden = Boolean(state?.completed);
  } catch {
    banner.hidden = true;
  }
}

$("onboarding-open-wizard")?.addEventListener("click", () => {
  gotoPage("integration");
  renderIntegrationPage();
});
$("onboarding-try-demo")?.addEventListener("click", () => openDemo());
$("onboarding-dismiss")?.addEventListener("click", async () => {
  try {
    await backend.saveOnboardingState({ completed: true });
    if ($("onboarding-banner")) $("onboarding-banner").hidden = true;
  } catch (error) {
    toast(errorText(error, "无法保存引导状态。"), true);
  }
});

let startupWarningShown = false;

// ===== 设置页：手机访问 =====
// 手机和电脑连同一个 WiFi，浏览器打开这条地址就能用网页版。
// 地址结尾的令牌等于密码，所以只在这台电脑的设置里摊开，手机上不显示这块。
let lastLanUrl = "";
let lastLocalLanUrl = "";

async function renderLan() {
  const card = $("lan-panel");
  if (!card) return;
  if (window.PIANKE_WEB) {
    card.hidden = true;
    return;
  }
  const summary = $("lan-summary");
  const list = $("lan-urls");
  const copyButton = $("lan-copy");
  const copyLocalButton = $("lan-copy-local");
  card.hidden = false;
  lastLanUrl = "";
  lastLocalLanUrl = "";
  copyButton.disabled = true;
  if (copyLocalButton) copyLocalButton.disabled = true;
  let status;
  try {
    status = await backend.lanStatus();
  } catch (error) {
    summary.textContent = errorText(error, "读不到手机访问的状态。");
    list.replaceChildren();
    return;
  }
  if (!status || !status.enabled) {
    summary.textContent = "没开起来。多半是端口被占用了：把片刻完全退出（任务栏也退出）再打开一次。";
    list.replaceChildren();
    return;
  }
  if (status.port && status.token) {
    lastLocalLanUrl = "http://127.0.0.1:" + status.port + "/?t=" + status.token;
    if (copyLocalButton) copyLocalButton.disabled = false;
  }
  const urls = Array.isArray(status.urls) ? status.urls : [];
  if (!urls.length) {
    summary.textContent = lastLocalLanUrl
      ? "已开启本机服务（端口 " + status.port + "），扩展可直接连接；当前未检测到局域网网卡。"
      : "这台电脑现在没有局域网地址——连上 WiFi 或网线再回来看。";
    list.replaceChildren();
    return;
  }
  const primary = status.primary || urls[0];
  lastLanUrl = primary.url;
  copyButton.disabled = false;
  summary.textContent = "已开启 · 端口 " + status.port +
    (status.clientCount ? " · 现在有 " + status.clientCount + " 台设备连着" : " · 还没有设备连上来");
  list.replaceChildren();
  for (const item of urls) {
    const row = element("div", "lan-url");
    row.append(element("span", "lan-url-nic", item.name || "网卡"), element("code", "lan-url-text", item.url));
    list.append(row);
  }
}

async function copyTextWithFallback(value, successMsg, failPrefix) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    toast(successMsg);
  } catch {
    const box = document.createElement("textarea");
    box.value = value;
    box.setAttribute("readonly", "");
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.append(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    box.remove();
    if (ok) toast(successMsg);
    else toast(failPrefix + value, true);
  }
}

$("lan-copy").addEventListener("click", () =>
  copyTextWithFallback(lastLanUrl, "地址已复制，用手机浏览器打开就行。", "复制不了，手动抄一下这个地址：\n"));
$("lan-copy-local").addEventListener("click", () =>
  copyTextWithFallback(lastLocalLanUrl, "本机/扩展地址已复制，可粘贴到 Chrome/Edge 扩展侧边栏。", "复制不了，手动抄一下这个地址：\n"));

async function start() {
  try {
    const response = await backend.list();
    // 库文件坏过：主进程已经备份原文件并从空库启动。只在首次拉列表时说一次。
    if (response.libraryWarning && !startupWarningShown) {
      startupWarningShown = true;
      toast(response.libraryWarning, true);
    }
    collections = response.collections || [];
    renderCollections();
    updateModelStatus(response);
    if (!configured) void offerLocalModel();
    void refreshOnboardingBanner();
    for (const project of response.projects) projects.set(project.id, project);
    const previous = previousSelection();
    const initialId = projects.has(previous) ? previous : projects.keys().next().value;
    if (initialId) selectProject(initialId);
    else renderProject(true);
    renderWatch(await backend.watchList());
    renderVault(await backend.vaultStatus());
    renderFeeds(await backend.feedList());
    renderImageStatus(await backend.imageStatus());
    renderRules(await backend.promptRules());
    renderPresets(await backend.promptPresets());
    refreshPptxStatus();
    renderLan();
    // 手机上右栏铺满整屏，默认打开会把内容全挡住；先看内容，要笔记再点底部的按钮。
    setDrawer(!isPhone());
    renderQueue();
    restoreLastPage();
    layout = readLayout();
    applyLayout(false);
  } catch (error) {
    renderProject(true);
    $("model-state").textContent = "加载失败";
    $("model-state").disabled = true;
    $("save-state").lastElementChild.textContent = "打开失败";
    toast(errorText(error, "无法加载项目。"), true);
  }
}

// ------------------------------------------------------------------ *
// 页面容器：左栏条目切换中间工作区。
// P0 只接通项目工作区，其余页先给占位容器，P1 逐条接线。
// ------------------------------------------------------------------ *
// 内容库：把左栏的项目列表摊成一页，可按状态筛。
let libraryFilter = "all";

function renderLibraryPage() {
  const filters = {
    all: () => true,
    notes: project => Boolean(project.notes && project.notes.text),
    todo: project => !(project.notes && project.notes.text),
    subs: project => project.segments.length > 0
  };
  const keep = filters[libraryFilter] || filters.all;
  const all = [...projects.values()];
  const shown = all.filter(keep);
  const rows = shown.map(project => {
    const row = element("button", "artifact-row library-row");
    row.type = "button";
    row.title = project.title || "";
    row.addEventListener("click", () => gotoPage("content", { id: project.id }));
    const title = element("span", "artifact-title", project.title || "（无标题）");
    const meta = element("span", "artifact-kind",
      (project.segments.length ? project.segments.length + " 条字幕" : "无字幕") +
      (project.media ? " · 已关联媒体" : " · 仅字幕"));
    const state = element("span", "artifact-time", project.notes && project.notes.text ? "已总结" : "待总结");
    row.append(title, meta, state);
    if ((project.tags || []).length) row.append(element("span", "artifact-kind", project.tags.map(tag => "#" + tag).join(" ")));
    if (project.id === selectedId) row.classList.add("active");
    return row;
  });
  $("library-count").textContent = all.length ? shown.length + " / " + all.length + " 个项目" : "";
  if (!rows.length) {
    rows.push(element("p", "panel-hint", all.length ? "这个筛选下没有项目。" : "还没有项目，先导入视频或粘贴链接。"));
  }
  $("library-rows").replaceChildren(...rows);
}

$("library-filters").addEventListener("click", event => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  libraryFilter = button.dataset.filter;
  for (const chip of $("library-filters").querySelectorAll("[data-filter]")) {
    chip.setAttribute("aria-pressed", String(chip === button));
  }
  renderLibraryPage();
});
$("library-open").addEventListener("click", () => { gotoPage("library"); renderLibraryPage(); });
$("library-import").addEventListener("click", () => $("batch-import").click());
$("library-close").addEventListener("click", () => gotoPage("content"));

// 提示词页：列出预设，可套用、回填编辑或删除。
async function renderMarketPage() {
  let list = [];
  try {
    list = await backend.promptPresets();
  } catch {
    list = presets;
  }
  presets = list;
  renderPresets(list);
  const rows = list.map(preset => {
    const row = element("div", "artifact-row library-row");
    const name = element("span", "artifact-title", preset.name);
    const size = element("span", "artifact-kind", preset.text.length + " 字");
    const actions = element("span", "row-actions");
    const apply = element("button", "text-button", "套用");
    apply.type = "button";
    apply.addEventListener("click", () => {
      prompt.value = preset.text;
      if (selectedId) draftFor(selectedId).prompt = preset.text;
      renderBusy();
      toast("已套用预设：" + preset.name);
    });
    const edit = element("button", "text-button", "编辑");
    edit.type = "button";
    edit.addEventListener("click", () => {
      $("market-name").value = preset.name;
      $("market-text").value = preset.text;
      $("market-text").focus();
    });
    const remove = element("button", "text-button", "删除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try {
        await backend.deletePromptPreset(preset.id);
        await renderMarketPage();
        toast("已删除预设");
      } catch (error) {
        toast(errorText(error, "无法删除预设。"), true);
      }
    });
    actions.append(apply, edit, remove);
    row.append(name, size, actions);
    return row;
  });
  if (!rows.length) rows.push(element("p", "panel-hint", "还没有预设，在下面写一条并保存。"));
  $("market-list").replaceChildren(...rows);
}

$("market-form").addEventListener("submit", async event => {
  event.preventDefault();
  const name = $("market-name").value.trim();
  const text = $("market-text").value.trim();
  if (!name || !text) {
    toast("名称和内容都要填。", true);
    return;
  }
  try {
    await backend.savePromptPreset({ name, text });
    await renderMarketPage();
    $("market-name").value = "";
    $("market-text").value = "";
    toast("预设已保存");
  } catch (error) {
    toast(errorText(error, "无法保存预设。"), true);
  }
});

// 用量页：只用本机已有数据，不假装有云端额度。
function formatTokens(value) {
  const number = Number(value) || 0;
  if (number >= 1e8) return (number / 1e8).toFixed(2) + " 亿";
  if (number >= 1e4) return (number / 1e4).toFixed(1) + " 万";
  return String(Math.round(number));
}

function formatMoney(value) {
  if (value === null || value === undefined) return "—";
  const number = Number(value) || 0;
  return "¥" + (number >= 100 ? number.toFixed(0) : number.toFixed(2));
}

function statCard(label, value) {
  const card = element("div", "stat-card");
  card.append(element("span", "stat-label", label), element("strong", "stat-value", String(value)));
  return card;
}

async function renderUsagePage() {
  const all = [...projects.values()];
  let jobs = [];
  let exports = [];
  let usage = null;
  try { jobs = await backend.jobList(); } catch { jobs = []; }
  try { exports = await backend.exportList(); } catch { exports = []; }
  try { usage = await backend.usageSummary(); } catch { usage = null; }

  // 上半页：真实 token 与估出来的钱。单价没填就只报 token，不给假账单。
  if (usage) {
    const month = usage.thisMonth || { input: 0, output: 0, calls: 0 };
    const everything = usage.all || { input: 0, output: 0, calls: 0 };
    $("usage-token-stats").replaceChildren(
      statCard("本月输入", formatTokens(month.input)),
      statCard("本月输出", formatTokens(month.output)),
      statCard("本月调用", month.calls),
      statCard("本月估算", formatMoney(usage.monthEstimate)),
      statCard("累计输入", formatTokens(everything.input)),
      statCard("累计输出", formatTokens(everything.output)),
      statCard("累计调用", everything.calls),
      statCard("累计估算", formatMoney(usage.allEstimate))
    );
    $("usage-price-input").value = usage.prices?.input ? String(usage.prices.input) : "";
    $("usage-price-output").value = usage.prices?.output ? String(usage.prices.output) : "";
    $("usage-price-status").textContent = usage.monthEstimate === null
      ? "还没填单价，所以只显示 token 数。"
      : "按输入 " + usage.prices.input + " / 输出 " + usage.prices.output + " 元每百万 token 估算。";
    const modelRows = (usage.models || []).slice(0, 12).map(item => {
      const row = element("div", "artifact-row library-row");
      row.append(
        element("span", "artifact-title", item.model),
        element("span", "artifact-kind", item.calls + " 次"),
        element("span", "artifact-time", formatTokens(item.input) + " / " + formatTokens(item.output) + (item.estimate === null ? "" : " · " + formatMoney(item.estimate)))
      );
      return row;
    });
    $("usage-models").replaceChildren(...(modelRows.length ? modelRows : [element("p", "panel-hint", "还没调过模型。")]));
  } else {
    $("usage-token-stats").replaceChildren(element("p", "panel-hint", "读不出用量记账。"));
  }

  const cues = all.reduce((sum, project) => sum + (project.segments?.length || 0), 0);
  const noted = all.filter(project => project.notes && project.notes.text).length;
  const stats = [
    ["项目", all.length],
    ["字幕条数", cues],
    ["已总结", noted],
    ["任务成功", jobs.filter(entry => entry.status === 'ok').length],
    ["任务失败", jobs.filter(entry => entry.status === 'fail').length],
    ["导出文件", exports.length]
  ];
  $("usage-stats").replaceChildren(...stats.map(([label, value]) => statCard(label, value)));
  const recent = jobs.slice(0, 20).map(entry => {
    const row = element("div", "artifact-row library-row");
    const kind = element("span", "artifact-kind", entry.kind === 'notes' ? (entry.payload?.question ? "问答" : "笔记") : entry.kind === 'answer' ? "Agent 问答" : entry.kind === 'learning' ? "学习" : entry.kind);
    const title = element("span", "artifact-title", entry.projectTitle || "（项目已删除）");
    const state = element("span", "artifact-time", entry.status === 'ok' ? "成功" : entry.status === 'fail' ? "失败" : "进行中");
    row.append(title, kind, state);
    return row;
  });
  $("usage-recent").replaceChildren(...(recent.length ? recent : [element("p", "panel-hint", "还没有任务记录。")]));
}

$("usage-price-save").addEventListener("click", async () => {
  try {
    await backend.saveUsagePrices({ input: $("usage-price-input").value || 0, output: $("usage-price-output").value || 0 });
    await renderUsagePage();
    toast("单价已保存");
  } catch (error) {
    toast(errorText(error, "保存单价失败。"), true);
  }
});

$("market-open").addEventListener("click", () => { gotoPage("market"); renderMarketPage(); });
$("usage-open").addEventListener("click", () => { gotoPage("usage"); renderUsagePage(); });
for (const [button, page] of [["market-close", "content"], ["usage-close", "content"]]) {
  $(button).addEventListener("click", () => gotoPage(page));
}

// 环境自检与首次引导：主进程真实执行版本命令后回填，并联动模型、示例与浏览器插件。
function highlightWizardStep(stepNumber) {
  const step = Math.max(1, Math.min(4, Number(stepNumber) || 1));
  for (const pill of document.querySelectorAll("#onboarding-stepper [data-wizard-step]")) {
    pill.classList.toggle("active", Number(pill.dataset.wizardStep) === step);
  }
  const target = $("wizard-step-" + step);
  if (target && typeof target.scrollIntoView === "function") {
    try { target.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch { /* ignore in jsdom */ }
  }
}

async function renderIntegrationPage() {
  const host = $("env-list");
  const summaryEl = $("env-summary");
  host.replaceChildren(element("p", "panel-hint", "正在检测…"));
  if (summaryEl) summaryEl.textContent = "正在检测本机工具…";

  try {
    const [{ items = [], summary }, status, ob, lan] = await Promise.all([
      backend.envStatus(),
      backend.modelStatus().catch(() => null),
      backend.onboardingStatus().catch(() => ({ completed: false, skippedModel: false, lastStep: 1 })),
      backend.lanStatus().catch(() => null)
    ]);

    if (summaryEl) {
      const readyCount = summary?.ready ?? items.filter(i => i.ok).length;
      const missingReq = summary?.missingRequired || [];
      summaryEl.textContent = `已就绪 ${readyCount} / ${items.length} 项` +
        (missingReq.length ? ` · 建议优先安装核心媒体工具（${missingReq.join("、")}）` : " · 核心媒体工具已就绪，其余按需安装即可");
    }

    host.replaceChildren(...items.map(item => {
      const row = element("div", "env-item-row");
      const main = element("div", "env-item-main");
      const head = element("div", "env-item-head");
      const title = element("strong", "artifact-title", item.label);
      const state = element("span", "artifact-kind", item.ok ? "可用" : (item.required ? "建议安装" : "未安装（可选）"));
      state.classList.add(item.ok ? "ok" : "bad");
      head.append(title, state);
      if (item.envVar) {
        head.append(element("span", "env-item-meta", "环境变量：" + item.envVar));
      }
      const desc = element("span", "env-item-meta", item.hint + (item.detail ? " · " + item.detail : ""));
      main.append(head, desc);
      if (item.ok && item.resolvedPath) {
        main.append(element("span", "env-item-meta", "定位路径：" + item.resolvedPath));
      }
      const actions = element("div", "env-item-actions");
      if (!item.ok && item.installCmd) {
        const copyBtn = element("button", "chip-btn", "复制安装命令");
        copyBtn.type = "button";
        copyBtn.title = item.installCmd;
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(item.installCmd);
            toast("已复制安装命令：" + item.installCmd);
          } catch {
            toast("安装命令：" + item.installCmd);
          }
        });
        actions.append(copyBtn);
      }
      if (!item.ok && item.installUrl && !window.PIANKE_WEB) {
        const openBtn = element("button", "chip-btn", "安装说明");
        openBtn.type = "button";
        openBtn.addEventListener("click", () => {
          void backend.openExternal(item.installUrl).catch(err => toast(errorText(err, "无法打开链接。"), true));
        });
        actions.append(openBtn);
      }
      row.append(main, actions);
      return row;
    }));

    const modelSummaryEl = $("wizard-model-summary");
    if (modelSummaryEl) {
      if (status?.configured) {
        const serviceName = status.provider === "deepseek" ? "DeepSeek" : status.provider === "openai" ? "OpenAI" : (status.isLocal ? "本机兼容服务" : "兼容接口");
        const visionDesc = status.visionMode === "custom"
          ? `独立视觉服务（${status.visionServiceModel || "未填模型"}）`
          : (status.visionModel ? `兼容视觉模型（${status.visionModel}）` : "跟随文本模型");
        modelSummaryEl.textContent = `文本模型已配置：${serviceName} · ${status.model || "默认"} ｜ 视觉服务：${visionDesc}`;
      } else if (ob?.skippedModel) {
        modelSummaryEl.textContent = "当前已跳过模型配置（离线播放、字幕校对、搜索和导出均可直接使用；随时可到设置补充模型）。";
      } else {
        modelSummaryEl.textContent = "尚未配置 AI 模型密钥。你可以点击「前往模型设置」配置 DeepSeek / OpenAI / 本机模型，或先点「跳过」。";
      }
    }

    const extStatusEl = $("wizard-ext-status");
    if (extStatusEl && lan) {
      const localUrl = lan.port && lan.token ? `http://127.0.0.1:${lan.port}/?t=${lan.token}` : "";
      extStatusEl.dataset.localUrl = localUrl;
      if (localUrl) {
        extStatusEl.textContent = `本机扩展服务已就绪（端口 ${lan.port}）。在 Chrome / Edge 打开扩展管理页 → 开启开发人员模式 → 加载仓库中的 extension/ 目录 → 点下方按钮复制连接地址粘贴即可。`;
      }
    }

    const progressEl = $("onboarding-progress");
    if (progressEl) {
      progressEl.textContent = ob?.completed ? "已完成首次引导（随时可回来复检）" : "未完成首次引导";
    }
  } catch (error) {
    host.replaceChildren(element("p", "panel-hint", "无法读取环境状态：" + errorText(error, "")));
    if (summaryEl) summaryEl.textContent = "检测失败：" + errorText(error, "");
  }
}

for (const pill of document.querySelectorAll("#onboarding-stepper [data-wizard-step]")) {
  pill.addEventListener("click", () => {
    const step = Number(pill.dataset.wizardStep) || 1;
    highlightWizardStep(step);
    if (!window.PIANKE_WEB) void backend.saveOnboardingState({ lastStep: step }).catch(() => {});
  });
}
$("wizard-open-settings")?.addEventListener("click", () => { gotoPage("settings"); void loadSettingsPage(); });
$("wizard-test-text")?.addEventListener("click", () => runModelConnectionTest("text", $("wizard-model-test-status"), $("wizard-test-text"), { useSavedOnly: true }));
$("wizard-test-vision")?.addEventListener("click", () => runModelConnectionTest("vision", $("wizard-model-test-status"), $("wizard-test-vision"), { useSavedOnly: true }));
$("wizard-skip-model")?.addEventListener("click", async () => {
  try {
    await backend.saveOnboardingState({ skippedModel: true, lastStep: 3 });
    toast("已跳过模型配置，可先体验本地视频、字幕校对和全库搜索。");
    highlightWizardStep(3);
    void renderIntegrationPage();
  } catch (error) {
    toast(errorText(error, "无法保存跳过状态。"), true);
  }
});
$("wizard-open-demo")?.addEventListener("click", () => openDemo());
$("wizard-import-local")?.addEventListener("click", () => $("new-project")?.click());
$("wizard-open-new")?.addEventListener("click", () => gotoPage("new"));
$("wizard-copy-ext-url")?.addEventListener("click", async () => {
  try {
    const lan = await backend.lanStatus();
    if (!lan?.port || !lan?.token) {
      toast("本机扩展服务暂未启动，请在桌面端重启片刻后再试。", true);
      return;
    }
    const localUrl = `http://127.0.0.1:${lan.port}/?t=${lan.token}`;
    await navigator.clipboard.writeText(localUrl);
    toast("已复制扩展/本机连接地址");
  } catch (error) {
    toast(errorText(error, "复制扩展地址失败。"), true);
  }
});
$("wizard-complete")?.addEventListener("click", async () => {
  try {
    await backend.saveOnboardingState({ completed: true, lastStep: 4 });
    if ($("onboarding-banner")) $("onboarding-banner").hidden = true;
    toast("首次引导已完成，祝学习愉快！");
    gotoPage("content");
  } catch (error) {
    toast(errorText(error, "无法保存引导完成状态。"), true);
  }
});

$("integration-open").addEventListener("click", () => { gotoPage("integration"); renderIntegrationPage(); });
$("integration-refresh").addEventListener("click", () => renderIntegrationPage());
$("integration-close").addEventListener("click", () => gotoPage("content"));

// 嵌入播放：地址里的 start / end / loop 决定只播哪一段。
let embedBounds = { start: 0, end: 0 };

function renderEmbedPage(route) {
  const project = (route.id && projects.get(route.id)) || selected();
  const media = $("embed-media");
  const query = route.query || {};
  embedBounds = {
    start: Math.max(0, Number(query.start) || 0),
    end: Math.max(0, Number(query.end) || 0)
  };
  if (!project || !project.media) {
    media.removeAttribute("src");
    $("embed-info").textContent = "这个项目没有可播放的媒体。";
    return;
  }
  $("embed-loop").checked = query.loop === "1";
  media.src = project.media;
  $("embed-info").textContent = project.title +
    (embedBounds.end ? " · 只播 " + clockText(embedBounds.start) + " – " + clockText(embedBounds.end) : "");
  media.addEventListener("loadedmetadata", () => {
    media.currentTime = Math.min(embedBounds.start, Math.max(0, media.duration - 0.1));
  }, { once: true });
}

$("embed-media").addEventListener("timeupdate", () => {
  const media = $("embed-media");
  if (!embedBounds.end || media.currentTime < embedBounds.end) return;
  if ($("embed-loop").checked) media.currentTime = embedBounds.start;
  else media.pause();
});
$("embed-close").addEventListener("click", () => gotoPage("content"));

// 概览页：最近项目与产出，加上本机统计。
async function renderHomePage() {
  const all = [...projects.values()];
  let exports = [];
  try { exports = await backend.exportList(); } catch { exports = []; }
  const cues = all.reduce((sum, project) => sum + (project.segments?.length || 0), 0);
  const stats = [
    ["项目", all.length],
    ["字幕条数", cues],
    ["已总结", all.filter(project => project.notes && project.notes.text).length],
    ["导出文件", exports.length]
  ];
  $("home-stats").replaceChildren(...stats.map(([label, value]) => {
    const card = element("div", "stat-card");
    card.append(element("span", "stat-label", label), element("strong", "stat-value", String(value)));
    return card;
  }));

  const recent = all.slice(0, 6).map(project => {
    const row = element("button", "artifact-row library-row");
    row.type = "button";
    row.addEventListener("click", () => gotoPage("content", { id: project.id }));
    row.append(
      element("span", "artifact-title", project.title || "（无标题）"),
      element("span", "artifact-kind", project.segments.length + " 条字幕"),
      element("span", "artifact-time", project.notes && project.notes.text ? "已总结" : "待总结")
    );
    return row;
  });
  $("home-recent").replaceChildren(...(recent.length ? recent : [element("p", "panel-hint", "还没有项目，先去导入一个视频。")]));

  const outputs = exports.slice(0, 6).map(entry => {
    const row = element("div", "artifact-row library-row");
    const open = element("button", "text-button", "打开");
    open.type = "button";
    open.addEventListener("click", async () => {
      try { await backend.exportOpen(entry.id); }
      catch (error) { toast(errorText(error, "无法打开这个文件。"), true); }
    });
    row.append(
      element("span", "artifact-title", entry.projectTitle || entry.kind),
      element("span", "artifact-kind", entry.kind),
      open
    );
    return row;
  });
  $("home-outputs").replaceChildren(...(outputs.length ? outputs : [element("p", "panel-hint", "还没有导出过文件。")]));
}

$("home-open").addEventListener("click", () => { gotoPage("home"); renderHomePage(); });
$("home-close").addEventListener("click", () => gotoPage("content"));

// 新建导入页：链接导入与本地导入共用同一批后端通道。
$("new-open").addEventListener("click", () => gotoPage("new"));
$("new-close").addEventListener("click", () => gotoPage("content"));
attachMultilinePasteNormalizer($("new-url"));
$("new-form").addEventListener("submit", async event => {
  event.preventDefault();
  const url = $("new-url").value.trim();
  if (!url || fileDialogOpen) return;
  try {
    await submitOnlineUrl(url, $("new-form").querySelector("button[type=submit]"), {
      clearInput: $("new-url"),
      gotoContent: true,
      successPrefix: "已导入：",
      subtitlesOnly: Boolean($("new-subtitles-only")?.checked)
    });
  } catch (error) {
    toast(errorText(error, "无法导入这个链接。"), true);
  }
});
$("new-import").addEventListener("click", () => importFiles(null));
$("new-batch").addEventListener("click", () => $("batch-import").click());
$("new-pdf").addEventListener("click", async () => {
  if (fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try {
    const project = await backend.importPdf();
    if (!project) return;
    storeProject(project);
    selectProject(project.id);
    gotoPage("content");
    toast(project.importWarning || "已提取 PDF 文字，可直接生成笔记、导图或跨项目问答", Boolean(project.importWarning));
  } catch (error) {
    toast(errorText(error, "PDF 导入失败。"), true);
  } finally {
    fileDialogOpen = false;
    renderBusy();
  }
});
$("podcast-form").addEventListener("submit", async event => {
  event.preventDefault();
  const url = $("podcast-url").value.trim();
  if (!url || fileDialogOpen) return;
  const button = $("podcast-import-btn");
  beginOnlineImport(button);
  try {
    const project = await backend.importPodcast({ url });
    storeProject(project);
    selectProject(project.id);
    $("podcast-url").value = "";
    gotoPage("content");
    toast(project.importWarning || ("已导入播客：" + project.title), Boolean(project.importWarning));
  } catch (error) {
    toast(errorText(error, "播客导入失败。"), true);
  } finally {
    finishOnlineImport();
  }
});

// ===== 百度网盘：浏览 + 多选导入 =====
// 目录状态只留在这里：用户切页面回来还想接着上次的位置。
const baiduBrowser = { dir: "/", entries: [], picked: new Set(), busy: false, cancelling: false };
const panShare = {
  provider: "",
  sessionId: "",
  title: "",
  dir: "/",
  dirId: "0",
  history: [],
  entries: [],
  picked: new Set(),
  busy: false,
  cancelling: false,
  needsLogin: false
};

function formatPanProgress(info) {
  if (!info || typeof info.name !== "string") return "";
  const idx = Number.isFinite(info.index) ? info.index : 0;
  const totalFiles = Number.isFinite(info.totalFiles) ? info.totalFiles : 0;
  const prefix = totalFiles > 0 && idx > 0 ? "第 " + idx + "/" + totalFiles + " 个 · " : "";
  if (info.phase) return prefix + info.name + " · " + info.phase;
  if (!Number.isFinite(info.written)) return "";
  const pct = info.total > 0
    ? Math.min(100, Math.round((info.written / info.total) * 100)) + "%（" + sizeText(info.written) + " / " + sizeText(info.total) + "）"
    : sizeText(info.written);
  return "正在下载 " + prefix + info.name + " · " + pct;
}

if (typeof backend.onBaiduProgress === "function") {
  backend.onBaiduProgress(info => {
    const text = formatPanProgress(info);
    if (!text) return;
    if (baiduBrowser.busy && !baiduBrowser.cancelling) {
      $("baidu-progress").textContent = text;
    }
    if (panShare.busy && !panShare.cancelling && panShare.provider === "baidu") {
      $("pan-share-progress").textContent = text;
    }
  });
}

if (typeof backend.onQuarkProgress === "function") {
  backend.onQuarkProgress(info => {
    if (!panShare.busy || panShare.cancelling || panShare.provider !== "quark") return;
    const text = formatPanProgress(info);
    if (text) $("pan-share-progress").textContent = text;
  });
}

let activeCaptchaChallengeId = "";
const panCaptchaDialog = $("pan-captcha-dialog");

function closeCaptchaDialogWithCancel() {
  const id = activeCaptchaChallengeId;
  activeCaptchaChallengeId = "";
  if (panCaptchaDialog?.open) panCaptchaDialog.close();
  if (id && typeof backend.panCaptchaSubmit === "function") {
    backend.panCaptchaSubmit({ challengeId: id, cancel: true }).catch(() => {});
  }
}

if (typeof backend.onPanCaptcha === "function") {
  backend.onPanCaptcha(info => {
    if (!info || typeof info.challengeId !== "string" || !info.challengeId || typeof info.imageDataUrl !== "string") return;
    if (!/^data:image\/(?:png|jpeg|gif|svg\+xml|webp);base64,[A-Za-z0-9+/=]+$/i.test(info.imageDataUrl)) return;
    activeCaptchaChallengeId = info.challengeId;
    $("pan-captcha-prompt").textContent = info.prompt || "请输入图片中的验证码字符";
    $("pan-captcha-img").src = info.imageDataUrl;
    $("pan-captcha-input").value = "";
    if (panCaptchaDialog && typeof panCaptchaDialog.showModal === "function" && !panCaptchaDialog.open) {
      panCaptchaDialog.showModal();
    }
    $("pan-captcha-input").focus();
  });
}

function submitPanCaptchaFromUI() {
  const id = activeCaptchaChallengeId;
  const code = $("pan-captcha-input").value.trim();
  if (!id) return;
  if (!code) { toast("请输入验证码字符。", true); $("pan-captcha-input").focus(); return; }
  activeCaptchaChallengeId = "";
  if (panCaptchaDialog?.open) panCaptchaDialog.close();
  backend.panCaptchaSubmit({ challengeId: id, code }).catch(error => {
    toast(errorText(error, "提交验证码失败。"), true);
  });
}

$("pan-captcha-submit").addEventListener("click", submitPanCaptchaFromUI);
$("pan-captcha-cancel").addEventListener("click", closeCaptchaDialogWithCancel);
$("pan-captcha-form").addEventListener("submit", event => {
  event.preventDefault();
  submitPanCaptchaFromUI();
});
if (panCaptchaDialog) {
  panCaptchaDialog.addEventListener("cancel", event => {
    event.preventDefault();
    closeCaptchaDialogWithCancel();
  });
}

function baiduSelected() {
  return baiduBrowser.entries.filter(entry => baiduBrowser.picked.has(String(entry.fsid)));
}

function renderBaiduBrowser() {
  const host = $("baidu-list");
  const rows = baiduBrowser.entries.map(entry => {
    const row = element("div", "artifact-row library-row");
    const entryId = String(entry.fsid);
    if (entry.isDir) {
      const check = element("input");
      check.type = "checkbox";
      check.checked = baiduBrowser.picked.has(entryId);
      check.addEventListener("change", () => {
        if (check.checked) baiduBrowser.picked.add(entryId);
        else baiduBrowser.picked.delete(entryId);
        renderBaiduProgress();
      });
      const open = element("button", "artifact-title", "📁 " + entry.name);
      open.type = "button";
      open.addEventListener("click", () => loadBaiduDir(entry.path || (baiduBrowser.dir.replace(/\/$/, "") + "/" + entry.name)));
      row.append(check, open, element("span", "artifact-kind", "目录"));
      return row;
    }
    const kind = entry.name.match(/\.(srt|vtt|ass|ssa)$/i) ? "字幕" : /\.(mp4|mkv|mov|avi|flv|wmv|webm|ts|m4v)$/i.test(entry.name) ? "视频" : /\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(entry.name) ? "音频" : "其他";
    const check = element("input");
    check.type = "checkbox";
    check.checked = baiduBrowser.picked.has(entryId);
    check.disabled = kind === "其他";
    check.addEventListener("change", () => {
      if (check.checked) baiduBrowser.picked.add(entryId);
      else baiduBrowser.picked.delete(entryId);
      renderBaiduProgress();
    });
    const label = element("span", "artifact-title", (kind === "视频" ? "🎬 " : kind === "字幕" ? "💬 " : kind === "音频" ? "🎧 " : "📄 ") + entry.name);
    label.title = entry.name;
    row.append(check, label, element("span", "artifact-kind", kind === "其他" ? "不支持" : kind + " · " + sizeText(entry.size)));
    return row;
  });
  host.replaceChildren(...(rows.length ? rows : [element("p", "panel-hint", "这个目录是空的。")]));
  $("baidu-path").textContent = baiduBrowser.dir;
  renderBaiduProgress();
}

function renderBaiduProgress() {
  const picked = baiduSelected();
  const importable = picked.filter(entry => entry.isDir || !/\.(srt|vtt|ass|ssa)$/i.test(entry.name));
  const dirCount = importable.filter(entry => entry.isDir).length;
  const fileCount = importable.length - dirCount;
  const overLimit = importable.length > 200;
  if (overLimit) {
    $("baidu-import").textContent = "导入选中的（超出 200 上限）";
    if (!baiduBrowser.busy) $("baidu-progress").textContent = `已选 ${importable.length} 项（超出 200 上限），单次最多导入 200 个视频，请减少勾选。`;
  } else {
    if (dirCount > 0 && fileCount > 0) $("baidu-import").textContent = `导入选中的（${fileCount} 个文件 + ${dirCount} 个文件夹）`;
    else if (dirCount > 0) $("baidu-import").textContent = `导入选中的（${dirCount} 个文件夹）`;
    else if (fileCount > 0) $("baidu-import").textContent = "导入选中的（" + fileCount + " 个）";
    else $("baidu-import").textContent = "导入选中的";
    if (!baiduBrowser.busy && /超出 200 上限/.test($("baidu-progress").textContent)) $("baidu-progress").textContent = "";
  }
  $("baidu-import").disabled = importable.length === 0 || overLimit || baiduBrowser.busy;
  $("baidu-stop").hidden = !baiduBrowser.busy;
}

function sizeText(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1048576000) return (value / 1073741824).toFixed(1) + " GB";
  if (value >= 1024000) return (value / 1048576).toFixed(0) + " MB";
  return Math.max(0, Math.round(value / 1024)) + " KB";
}

async function loadBaiduDir(dir) {
  const target = String(dir || "/");
  $("baidu-list").replaceChildren(element("p", "panel-hint", "正在读取…"));
  try {
    const result = await backend.baiduList(target);
    baiduBrowser.dir = result.dir || target;
    baiduBrowser.entries = result.entries || [];
    // 换目录时丢掉不可见的勾选，避免「勾了但看不见」偷偷导入一堆。
    const visible = new Set(baiduBrowser.entries.map(entry => entry.fsid));
    for (const fsid of [...baiduBrowser.picked]) if (!visible.has(fsid)) baiduBrowser.picked.delete(fsid);
    renderBaiduBrowser();
  } catch (error) {
    baiduBrowser.entries = [];
    $("baidu-list").replaceChildren(element("p", "panel-hint", errorText(error, "读不出网盘目录。")));
    renderBaiduProgress();
  }
}

// 状态一变就把入口的条件改掉：没授权时点「浏览」应该直接告诉他去设置，而不是弹一个 401。
async function refreshBaiduHint() {
  try {
    const status = await backend.baiduStatus();
    const ready = status.authorized && !status.expiring;
    $("baidu-browse").disabled = !ready;
    $("baidu-hint").textContent = ready
      ? "网盘已授权。挑视频时同名的 .srt / .vtt 字幕会自动配对。"
      : status.hasApp
        ? "应用信息已保存，但还没完成授权：去「设置 → 百度网盘」点「打开授权页」，把授权码粘回来。"
        : "先在「设置 → 百度网盘」里填好应用信息并授权，这里就能直接挑网盘里的课程视频。";
  } catch {
    $("baidu-browse").disabled = true;
  }
}

$("baidu-browse").addEventListener("click", async () => {
  $("baidu-browser").hidden = false;
  await loadBaiduDir(baiduBrowser.dir);
});
$("baidu-close").addEventListener("click", () => { $("baidu-browser").hidden = true; });
$("baidu-up").addEventListener("click", () => {
  const parent = baiduBrowser.dir.replace(/\/+$/, "");
  const cut = parent.slice(0, parent.lastIndexOf("/"));
  loadBaiduDir(cut || "/");
});
$("baidu-stop").addEventListener("click", async () => {
  baiduBrowser.cancelling = true;
  if (baiduBrowser.busy) $("baidu-progress").textContent = "正在取消…";
  try { await backend.baiduCancel(); } catch { /* 已经结束了 */ }
});
$("baidu-import").addEventListener("click", async () => {
  const picked = baiduSelected();
  const importable = picked.filter(entry => entry.isDir || !/\.(srt|vtt|ass|ssa)$/i.test(entry.name));
  if (!importable.length) return;
  if (importable.length > 200) {
    toast("单次最多导入 200 个视频，请减少勾选。", true);
    return;
  }
  const hasDirs = importable.some(entry => entry.isDir);
  const groupByFolder = $("baidu-group-folder") ? Boolean($("baidu-group-folder").checked) : true;
  baiduBrowser.busy = true;
  baiduBrowser.cancelling = false;
  renderBaiduProgress();
  $("baidu-progress").textContent = hasDirs
    ? "正在扫描文件夹并准备导入（大文件会慢，别关窗口）…"
    : "正在下载 " + picked.length + " 个文件（大文件会慢，别关窗口）…";
  try {
    const result = await backend.baiduImport({
      files: picked.map(entry => ({
        fsid: entry.fsid,
        name: entry.name,
        isDir: Boolean(entry.isDir),
        path: entry.path || (baiduBrowser.dir.replace(/\/$/, "") + "/" + entry.name)
      })),
      dir: baiduBrowser.dir,
      groupByFolder
    });
    for (const project of [...(result.created || [])].reverse()) storeProject(project);
    if (Array.isArray(result.collections) && result.collections.length) {
      for (const col of result.collections) {
        if (!col?.id) continue;
        const idx = collections.findIndex(item => item.id === col.id);
        if (idx >= 0) collections[idx] = col;
        else collections.push(col);
      }
      renderCollections();
    }
    const first = (result.created || [])[0];
    if (first) selectProject(first.id);
    const failed = result.failed || [];
    $("baidu-progress").textContent = "导入了 " + (result.created || []).length + " 个"
      + (failed.length ? "，" + failed.length + " 个失败：" + failed[0].name + "（" + failed[0].reason + "）" : "");
    baiduBrowser.picked.clear();
    toast("已导入 " + (result.created || []).length + " 个文件");
    if (first) gotoPage("content");
  } catch (error) {
    const msg = errorText(error, "百度网盘导入失败。");
    $("baidu-progress").textContent = baiduBrowser.cancelling ? "" : ("导入失败：" + msg);
    if (baiduBrowser.cancelling) baiduBrowser.picked.clear();
    toast(msg, true);
  } finally {
    baiduBrowser.busy = false;
    baiduBrowser.cancelling = false;
    renderBaiduProgress();
  }
});

// ===== 百度网盘：设置页里的应用信息与授权 =====
async function renderBaiduSettings() {
  try {
    const status = await backend.baiduStatus();
    $("baidu-app-key").value = status.appKey || "";
    const lines = [];
    if (!status.encryptionAvailable) lines.push("这台机器拿不到系统加密，密钥无法保存。");
    if (!status.hasApp) lines.push("还没填应用信息。");
    else lines.push(status.hasToken ? (status.expiring ? "授权已过期，需要重新授权。" : "已授权，可以导入。") : "应用信息已保存，等授权码。");
    if (status.authorized) {
      lines.push("令牌到期：" + new Date(status.expiresAt).toLocaleString("zh-CN", { hour12: false }));
    }
    $("baidu-status").textContent = lines.join(" · ");
    const cookieLines = [];
    if (status.cookieAuthorized && status.cookieAccount) {
      const acct = status.cookieAccount;
      cookieLines.push("已连接：" + (acct.nickname || "百度网盘用户"));
      if (acct.vipLabel) cookieLines.push(acct.vipLabel);
    } else {
      cookieLines.push("未连接 Cookie 账号（解析分享链接免登录，下载前需扫码或粘贴 Cookie）");
    }
    $("baidu-cookie-status").textContent = cookieLines.join(" · ");
    $("baidu-cookie-logout").hidden = !status.cookieAuthorized;
  } catch (error) {
    $("baidu-status").textContent = errorText(error, "读不出百度网盘状态。");
  }
}

async function renderQuarkSettings() {
  try {
    const status = await backend.quarkStatus();
    const lines = [];
    if (!status.encryptionAvailable) lines.push("这台机器拿不到系统加密，凭证无法保存。");
    if (status.authorized && status.account) {
      const acct = status.account;
      lines.push("已登录：" + (acct.nickname || "夸克用户"));
      if (acct.vipLabel) lines.push(acct.vipLabel);
      if (acct.totalCapacity > 0) lines.push("剩余空间 " + sizeText(acct.freeCapacity));
    } else {
      lines.push("未登录（解析夸克分享免登录，下载前需扫码或粘贴 Cookie）");
    }
    $("quark-status").textContent = lines.join(" · ");
    $("quark-cookie-logout").hidden = !status.authorized;
  } catch (error) {
    $("quark-status").textContent = errorText(error, "读不出夸克网盘状态。");
  }
}

let baiduQrRunId = 0;
let quarkQrRunId = 0;

function stopBaiduQr() {
  baiduQrRunId += 1;
  $("baidu-qr-box").hidden = true;
  $("baidu-qr-img").hidden = true;
  $("baidu-qr-img").removeAttribute("src");
  $("baidu-qr-state").textContent = "";
}

function stopQuarkQr() {
  quarkQrRunId += 1;
  $("quark-qr-box").hidden = true;
  $("quark-qr-img").hidden = true;
  $("quark-qr-img").removeAttribute("src");
  $("quark-qr-state").textContent = "";
}

$("baidu-qr-start").addEventListener("click", async () => {
  const runId = ++baiduQrRunId;
  $("baidu-qr-box").hidden = false;
  $("baidu-qr-img").hidden = true;
  $("baidu-qr-img").removeAttribute("src");
  $("baidu-qr-state").textContent = "正在获取百度登录二维码…";
  try {
    const qr = await backend.baiduQrStart();
    if (runId !== baiduQrRunId) return;
    $("baidu-qr-img").src = qr.imageDataUrl;
    $("baidu-qr-img").hidden = false;
    $("baidu-qr-state").textContent = qr.hint || "请用百度网盘 App 扫码";
    while (runId === baiduQrRunId) {
      const res = await backend.baiduQrPoll({ id: qr.id });
      if (runId !== baiduQrRunId) return;
      if (res.state === "scanned") {
        $("baidu-qr-state").textContent = "已扫码，请在手机上点击确认登录…";
      } else if (res.state === "confirmed") {
        stopBaiduQr();
        await renderBaiduSettings();
        await refreshPanShareAuthBanner();
        toast("百度网盘扫码登录成功");
        return;
      } else if (res.state === "rejected") {
        stopBaiduQr();
        toast("已取消手机端扫码确认。", true);
        return;
      } else if (res.state === "expired") {
        $("baidu-qr-state").textContent = "二维码已过期，请重新点击「扫码登录百度网盘」。";
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  } catch (error) {
    if (runId !== baiduQrRunId) return;
    $("baidu-qr-state").textContent = errorText(error, "扫码登录失败。");
    toast(errorText(error, "扫码登录失败。"), true);
  }
});
$("baidu-qr-cancel").addEventListener("click", stopBaiduQr);
$("baidu-cookie-save").addEventListener("click", async () => {
  const raw = $("baidu-cookie-input").value.trim();
  if (!raw) { toast("请粘贴 Cookie 或 BDUSS。", true); return; }
  try {
    await backend.baiduCookieLogin({ cookie: raw });
    $("baidu-cookie-input").value = "";
    stopBaiduQr();
    await renderBaiduSettings();
    await refreshPanShareAuthBanner();
    toast("百度网盘 Cookie 登录成功");
  } catch (error) {
    toast(errorText(error, "Cookie 登录失败。"), true);
  }
});
$("baidu-cookie-logout").addEventListener("click", async () => {
  try {
    await backend.baiduCookieLogout();
    await renderBaiduSettings();
    await refreshPanShareAuthBanner();
    toast("已退出百度网盘 Cookie 账号");
  } catch (error) {
    toast(errorText(error, "退出失败。"), true);
  }
});

$("quark-qr-start").addEventListener("click", async () => {
  const runId = ++quarkQrRunId;
  $("quark-qr-box").hidden = false;
  $("quark-qr-img").hidden = true;
  $("quark-qr-img").removeAttribute("src");
  $("quark-qr-state").textContent = "正在生成夸克登录二维码…";
  try {
    const qr = await backend.quarkQrStart();
    if (runId !== quarkQrRunId) return;
    $("quark-qr-img").src = qr.imageDataUrl;
    $("quark-qr-img").hidden = false;
    $("quark-qr-state").textContent = qr.hint || "请用夸克 App 扫码";
    while (runId === quarkQrRunId) {
      const res = await backend.quarkQrPoll({ id: qr.id });
      if (runId !== quarkQrRunId) return;
      if (res.state === "confirmed") {
        stopQuarkQr();
        await renderQuarkSettings();
        await refreshPanShareAuthBanner();
        toast("夸克网盘扫码登录成功");
        return;
      }
      if (res.state === "expired") {
        $("quark-qr-state").textContent = "二维码已过期，请重新点击「扫码登录夸克网盘」。";
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } catch (error) {
    if (runId !== quarkQrRunId) return;
    $("quark-qr-state").textContent = errorText(error, "夸克扫码登录失败。");
    toast(errorText(error, "夸克扫码登录失败。"), true);
  }
});
$("quark-qr-cancel").addEventListener("click", stopQuarkQr);
$("quark-cookie-save").addEventListener("click", async () => {
  const raw = $("quark-cookie-input").value.trim();
  if (!raw) { toast("请粘贴夸克 Cookie。", true); return; }
  try {
    await backend.quarkCookieLogin({ cookie: raw });
    $("quark-cookie-input").value = "";
    stopQuarkQr();
    await renderQuarkSettings();
    await refreshPanShareAuthBanner();
    toast("夸克网盘 Cookie 登录成功");
  } catch (error) {
    toast(errorText(error, "夸克 Cookie 登录失败。"), true);
  }
});
$("quark-cookie-logout").addEventListener("click", async () => {
  try {
    await backend.quarkCookieLogout();
    await renderQuarkSettings();
    await refreshPanShareAuthBanner();
    toast("已退出夸克网盘账号");
  } catch (error) {
    toast(errorText(error, "退出失败。"), true);
  }
});
$("quark-cleanup-temp").addEventListener("click", async () => {
  try {
    const res = await backend.quarkCleanupTemp();
    toast(res?.message || "清理完成");
  } catch (error) {
    toast(errorText(error, "清理临时转存失败。"), true);
  }
});

// ===== 百度 / 夸克分享链接浏览器（免 AppKey） =====
function detectPanShareProvider(raw) {
  const text = String(raw || "");
  if (/pan\.quark\.cn\/s\//i.test(text)) return "quark";
  if (/(?:pan|yun)\.baidu\.com\/(?:s\/|(?:share|wap)\/init)/i.test(text)) return "baidu";
  return "";
}

function panShareSelected() {
  return panShare.entries.filter(entry => panShare.picked.has(String(entry.fsid)));
}

function renderPanShareProgress() {
  const picked = panShareSelected();
  const importable = picked.filter(entry => entry.isDir || !/\.(srt|vtt|ass|ssa)$/i.test(entry.name));
  const dirCount = importable.filter(entry => entry.isDir).length;
  const fileCount = importable.length - dirCount;
  const overLimit = importable.length > 200;
  if (overLimit) {
    $("pan-share-import").textContent = "导入选中的（超出 200 上限）";
    if (!panShare.busy) $("pan-share-progress").textContent = `已选 ${importable.length} 项（超出 200 上限），单次最多导入 200 个视频，请减少勾选。`;
  } else {
    if (dirCount > 0 && fileCount > 0) $("pan-share-import").textContent = `导入选中的（${fileCount} 个文件 + ${dirCount} 个文件夹）`;
    else if (dirCount > 0) $("pan-share-import").textContent = `导入选中的（${dirCount} 个文件夹）`;
    else if (fileCount > 0) $("pan-share-import").textContent = "导入选中的（" + fileCount + " 个）";
    else $("pan-share-import").textContent = "导入选中的";
    if (!panShare.busy && /超出 200 上限/.test($("pan-share-progress").textContent)) $("pan-share-progress").textContent = "";
  }
  $("pan-share-import").disabled = importable.length === 0 || overLimit || panShare.busy;
  $("pan-share-stop").hidden = !panShare.busy;
  $("pan-share-up").disabled = panShare.busy || panShare.history.length <= 1;
}

function renderPanShareBrowser() {
  const host = $("pan-share-list");
  const rows = panShare.entries.map(entry => {
    const row = element("div", "artifact-row library-row");
    const entryId = String(entry.fsid);
    if (entry.isDir) {
      const check = element("input");
      check.type = "checkbox";
      check.checked = panShare.picked.has(entryId);
      check.addEventListener("change", () => {
        if (check.checked) panShare.picked.add(entryId);
        else panShare.picked.delete(entryId);
        renderPanShareProgress();
      });
      const open = element("button", "artifact-title", "📁 " + entry.name);
      open.type = "button";
      open.addEventListener("click", () => loadPanShareDir({
        dir: entry.path || (panShare.dir.replace(/\/$/, "") + "/" + entry.name),
        dirId: entryId
      }));
      row.append(check, open, element("span", "artifact-kind", "目录"));
      return row;
    }
    const kind = entry.name.match(/\.(srt|vtt|ass|ssa)$/i) ? "字幕" : /\.(mp4|mkv|mov|avi|flv|wmv|webm|ts|m4v)$/i.test(entry.name) ? "视频" : /\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(entry.name) ? "音频" : "其他";
    const check = element("input");
    check.type = "checkbox";
    check.checked = panShare.picked.has(entryId);
    check.disabled = kind === "其他";
    check.addEventListener("change", () => {
      if (check.checked) panShare.picked.add(entryId);
      else panShare.picked.delete(entryId);
      renderPanShareProgress();
    });
    const label = element("span", "artifact-title", (kind === "视频" ? "🎬 " : kind === "字幕" ? "💬 " : kind === "音频" ? "🎧 " : "📄 ") + entry.name);
    label.title = entry.name;
    row.append(check, label, element("span", "artifact-kind", kind === "其他" ? "不支持" : kind + " · " + sizeText(entry.size)));
    return row;
  });
  host.replaceChildren(...(rows.length ? rows : [element("p", "panel-hint", "这个目录是空的。")]));
  $("pan-share-meta").textContent = (panShare.provider === "quark" ? "夸克分享" : "百度分享") + (panShare.title ? " · " + panShare.title : "");
  $("pan-share-path").textContent = panShare.dir || "/";
  renderPanShareProgress();
}

async function refreshPanShareAuthBanner() {
  const banner = $("pan-share-auth-banner");
  if (!banner) return;
  if (!panShare.sessionId || !panShare.provider) {
    banner.hidden = true;
    return;
  }
  try {
    if (panShare.provider === "baidu") {
      const st = await backend.baiduStatus();
      panShare.needsLogin = !st.cookieAuthorized;
      if (panShare.needsLogin) {
        $("pan-share-auth-text").textContent = "浏览免登录，但下载百度网盘文件需要先扫码或粘贴 Cookie 连接百度账号。";
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    } else if (panShare.provider === "quark") {
      const st = await backend.quarkStatus();
      panShare.needsLogin = !st.authorized;
      if (panShare.needsLogin) {
        $("pan-share-auth-text").textContent = "浏览免登录，但下载夸克网盘文件需要先登录夸克账号（会先临时转存到你的网盘，下载完自动删除）。";
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    }
  } catch {
    banner.hidden = true;
  }
}

async function openPanShareFromUI() {
  if (panShare.busy) {
    toast("正在导入网盘文件，请先等这一批结束或取消。", true);
    return;
  }
  const url = $("pan-share-url").value.trim();
  const pwd = $("pan-share-pwd").value.trim();
  const provider = detectPanShareProvider(url);
  if (!provider) {
    toast("请粘贴百度网盘（pan.baidu.com/s/...）或夸克网盘（pan.quark.cn/s/...）分享链接。", true);
    return;
  }
  $("pan-share-open").disabled = true;
  $("pan-share-progress").textContent = "正在解析分享链接…";
  try {
    const res = provider === "quark"
      ? await backend.quarkShareOpen({ url, pwd })
      : await backend.baiduShareOpen({ url, pwd });
    panShare.provider = provider;
    panShare.sessionId = res.sessionId;
    panShare.title = res.title || "";
    panShare.dir = res.dir || "/";
    panShare.dirId = res.dirId || "0";
    panShare.history = [{ dir: panShare.dir, dirId: panShare.dirId }];
    panShare.entries = res.entries || [];
    panShare.picked.clear();
    panShare.needsLogin = Boolean(res.needsLogin);
    $("pan-share-browser").hidden = false;
    $("pan-share-progress").textContent = "";
    renderPanShareBrowser();
    await refreshPanShareAuthBanner();
  } catch (error) {
    const msg = errorText(error, "解析分享链接失败。");
    $("pan-share-progress").textContent = msg;
    if (/提取码/.test(msg)) $("pan-share-pwd").focus();
    $("pan-share-auth-banner").hidden = true;
    toast(msg, true);
  } finally {
    $("pan-share-open").disabled = false;
  }
}

async function loadPanShareDir(target, { pushHistory = true } = {}) {
  if (!panShare.sessionId) return;
  $("pan-share-list").replaceChildren(element("p", "panel-hint", "正在读取目录…"));
  try {
    const res = panShare.provider === "quark"
      ? await backend.quarkShareList({ sessionId: panShare.sessionId, dirId: target.dirId || target.dir })
      : await backend.baiduShareList({ sessionId: panShare.sessionId, dir: target.dir });
    panShare.dir = res.dir || target.dir || "/";
    panShare.dirId = res.dirId || target.dirId || "0";
    if (pushHistory) panShare.history.push({ dir: panShare.dir, dirId: panShare.dirId });
    panShare.entries = res.entries || [];
    const visible = new Set(panShare.entries.map(entry => String(entry.fsid)));
    for (const id of [...panShare.picked]) if (!visible.has(id)) panShare.picked.delete(id);
    renderPanShareBrowser();
  } catch (error) {
    panShare.entries = [];
    $("pan-share-list").replaceChildren(element("p", "panel-hint", errorText(error, "读取目录失败。")));
    renderPanShareProgress();
  }
}

$("pan-share-open").addEventListener("click", openPanShareFromUI);
$("pan-share-form").addEventListener("submit", event => {
  event.preventDefault();
  openPanShareFromUI();
});
$("pan-share-connect").addEventListener("click", async () => {
  const targetProvider = panShare.provider || detectPanShareProvider($("pan-share-url").value);
  await gotoPage("settings");
  const panel = $(targetProvider === "quark" ? "quark-panel" : "baidu-panel");
  if (panel) {
    panel.open = true;
    panel.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }
});
$("pan-share-close").addEventListener("click", () => { $("pan-share-browser").hidden = true; });
$("pan-share-up").addEventListener("click", () => {
  if (panShare.history.length <= 1) return;
  panShare.history.pop();
  const prev = panShare.history[panShare.history.length - 1];
  loadPanShareDir(prev, { pushHistory: false });
});
$("pan-share-stop").addEventListener("click", async () => {
  panShare.cancelling = true;
  if (panShare.busy) $("pan-share-progress").textContent = "正在取消…";
  try {
    if (panShare.provider === "quark") await backend.quarkShareCancel();
    else await backend.baiduShareCancel();
  } catch { /* ignore */ }
});
$("pan-share-import").addEventListener("click", async () => {
  const picked = panShareSelected();
  const importable = picked.filter(entry => entry.isDir || !/\.(srt|vtt|ass|ssa)$/i.test(entry.name));
  if (!importable.length || !panShare.sessionId) return;
  if (importable.length > 200) {
    toast("单次最多导入 200 个视频，请减少勾选。", true);
    return;
  }
  await refreshPanShareAuthBanner();
  if (panShare.needsLogin) {
    const label = panShare.provider === "quark" ? "夸克网盘" : "百度网盘";
    const needMsg = "下载前请先连接" + label + "账号，点击上方「去连接账号」。";
    $("pan-share-progress").textContent = needMsg;
    toast(needMsg, true);
    $("pan-share-connect")?.focus();
    return;
  }
  const hasDirs = importable.some(entry => entry.isDir);
  const groupByFolder = $("pan-share-group-folder") ? Boolean($("pan-share-group-folder").checked) : true;
  panShare.busy = true;
  panShare.cancelling = false;
  renderPanShareProgress();
  $("pan-share-progress").textContent = hasDirs
    ? "正在扫描文件夹并准备导入…"
    : "正在准备导入 " + picked.length + " 个文件…";
  try {
    const payload = {
      sessionId: panShare.sessionId,
      dir: panShare.dir,
      dirId: panShare.dirId,
      groupByFolder,
      files: picked.map(entry => ({
        fsid: entry.fsid,
        fid: entry.fid || entry.fsid,
        pdirFid: entry.pdirFid,
        isDir: Boolean(entry.isDir),
        path: entry.path || (panShare.dir.replace(/\/$/, "") + "/" + entry.name),
        name: entry.name,
        size: entry.size
      }))
    };
    const result = panShare.provider === "quark"
      ? await backend.quarkShareImport(payload)
      : await backend.baiduShareImport(payload);
    for (const project of [...(result.created || [])].reverse()) storeProject(project);
    if (Array.isArray(result.collections) && result.collections.length) {
      for (const col of result.collections) {
        if (!col?.id) continue;
        const idx = collections.findIndex(item => item.id === col.id);
        if (idx >= 0) collections[idx] = col;
        else collections.push(col);
      }
      renderCollections();
    }
    const first = (result.created || [])[0];
    if (first) selectProject(first.id);
    const failed = result.failed || [];
    const warnings = result.cleanupWarnings || [];
    if (result.cancelled && !(result.created || []).length) {
      $("pan-share-progress").textContent = "已取消分享导入。";
      toast("已取消分享导入");
    } else {
      const msg = (result.cancelled ? "已取消，已保留已完成 " : "导入了 ") + (result.created || []).length + " 个"
        + (failed.length ? "，" + failed.length + " 个失败：" + failed[0].name + "（" + failed[0].reason + "）" : "")
        + (warnings.length ? "；提示：" + warnings[0] : "");
      $("pan-share-progress").textContent = msg;
      const toastMsg = "已导入 " + (result.created || []).length + " 个文件"
        + (failed.length ? "（" + failed[0].name + " 失败：" + failed[0].reason + "）" : warnings.length ? "（" + warnings[0] + "）" : "");
      panShare.picked.clear();
      toast(toastMsg, failed.length > 0 || warnings.length > 0);
    }
    if (first) gotoPage("content");
  } catch (error) {
    const msg = errorText(error, "分享链接导入失败。");
    $("pan-share-progress").textContent = panShare.cancelling ? "" : ("导入失败：" + msg);
    if (panShare.cancelling) panShare.picked.clear();
    toast(msg, true);
  } finally {
    if (panCaptchaDialog?.open) closeCaptchaDialogWithCancel();
    panShare.busy = false;
    panShare.cancelling = false;
    renderPanShareProgress();
  }
});

$("baidu-save-app").addEventListener("click", async () => {
  try {
    await backend.baiduSaveApp({ appKey: $("baidu-app-key").value, secretKey: $("baidu-secret-key").value });
    $("baidu-secret-key").value = "";
    await renderBaiduSettings();
    await refreshBaiduHint();
    toast("百度网盘应用信息已保存");
  } catch (error) {
    toast(errorText(error, "保存失败。"), true);
  }
});
$("baidu-auth-open").addEventListener("click", async () => {
  try {
    const { url } = await backend.baiduAuthUrl();
    await backend.openExternal(url);
    toast("已打开授权页：登录后点授权，把页面给的 code 粘回来");
  } catch (error) {
    toast(errorText(error, "打不开授权页。"), true);
  }
});
$("baidu-exchange").addEventListener("click", async () => {
  try {
    await backend.baiduAuthorize({ code: $("baidu-code").value });
    $("baidu-code").value = "";
    await renderBaiduSettings();
    await refreshBaiduHint();
    toast("百度网盘授权完成");
  } catch (error) {
    toast(errorText(error, "授权失败。"), true);
  }
});
$("baidu-clear").addEventListener("click", async () => {
  try {
    await backend.baiduSaveApp({ appKey: "", secretKey: "", clearApp: true });
    await renderBaiduSettings();
    await refreshBaiduHint();
    toast("已清除百度网盘配置");
  } catch (error) {
    toast(errorText(error, "清除失败。"), true);
  }
});

// 订阅动态页：按上次检查时间排序，检查结果落在本页。
function renderFeedPage() {
  const sorted = [...feeds].sort((a, b) => String(b.checkedAt || "").localeCompare(String(a.checkedAt || "")));
  const rows = sorted.map(entry => {
    const row = element("div", "artifact-row library-row");
    const title = element("span", "artifact-title", entry.title || entry.url);
    title.title = entry.url;
    const when = element("span", "artifact-kind",
      entry.checkedAt ? new Date(entry.checkedAt).toLocaleString("zh-CN", { hour12: false }) : "还没检查过");
    row.append(title, when);
    return row;
  });
  $("feed-page-list").replaceChildren(...(rows.length ? rows : [element("p", "panel-hint", "还没有订阅，先去「频道订阅」添加。")]));
  if (!feeds.length) $("feed-page-fresh").replaceChildren(element("p", "panel-hint", "没有新的条目。"));
}

$("feed-page-check").addEventListener("click", async () => {
  const button = $("feed-page-check");
  if (!feeds.length) { toast("请先添加一个订阅。", true); return; }
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "正在检查…";
  try {
    const results = await backend.feedCheck();
    feeds = await backend.feedList();
    renderFeedPage();
    renderFreshFeed(results, "feed-page-fresh");
    renderFeeds(feeds);
    const fresh = results.reduce((total, result) => total + (result.fresh || []).length, 0);
    toast(fresh ? "发现 " + fresh + " 个新条目" : "没有新的条目");
  } catch (error) {
    toast(errorText(error, "检查订阅失败。"), true);
  } finally {
    button.disabled = false;
    button.textContent = "检查更新";
  }
});

$("feed-open").addEventListener("click", () => { gotoPage("feed"); renderFeedPage(); });
$("feed-close").addEventListener("click", () => gotoPage("content"));

const pageRouter = window.PiankeRouter;
// 启动时的地址要在 router 规范化之前记下来，否则永远是 #/content。
const bootHash = window.location.hash;
// 记忆也要在挂载第一个页面之前读出来：挂到 content 会把它清掉。
const bootRestore = (() => {
  try { return localStorage.getItem("pianke-page"); } catch { return null; }
})();
let activePage = pageRouter ? pageRouter.DEFAULT_PAGE : "content";

// 只恢复「浏览类」页面；工作室、录音、润色这类临时工作界面一律回到工作区。
const RESTORE_PAGES = new Set([
  "home", "library", "history", "outputs", "market", "usage", "integration",
  "settings", "collections", "tags", "feed", "channels", "folder"
]);

function rememberPage(page) {
  try {
    if (RESTORE_PAGES.has(page)) localStorage.setItem("pianke-page", page);
    else localStorage.removeItem("pianke-page");
  } catch {
    // 存储不可用时只是不记忆，不影响使用。
  }
}

function restoreLastPage() {
  if (bootHash) return;
  if (bootRestore && RESTORE_PAGES.has(bootRestore)) pageRouter.navigate(bootRestore, { replace: true });
}

// 进入页面时把内容渲染出来；渲染函数本身不再负责跳转。
function loadStudioPage() {
  const project = selected();
  if (!project || !project.segments.length) {
    $("studio-count").textContent = "";
    $("studio-list").replaceChildren(element("p", "panel-hint", "这个项目没有字幕，先导入或识别字幕。"));
    return;
  }
  openStudio();
}

const PAGE_LOADERS = {
  library: () => renderLibraryPage(),
  home: () => renderHomePage(),
  market: () => renderMarketPage(),
  usage: () => renderUsagePage(),
  integration: () => renderIntegrationPage(),
  embed: route => renderEmbedPage(route),
  folder: async () => renderWatch(await backend.watchList()),
  channels: async () => renderFeeds(await backend.feedList()),
  feed: async () => { feeds = await backend.feedList(); renderFeedPage(); },
  batch: () => renderBatchPage(),
  settings: () => { loadSettingsPage(); renderBaiduSettings(); renderQuarkSettings(); },
  webpage: () => {},
  polish: () => {},
  photostory: () => {},
  history: () => openJobs(),
  outputs: () => openArtifacts(),
  collections: () => openCollectionManager(),
  tags: () => openTagManager(),
  studio: () => loadStudioPage(),
  search: () => prepareSearch(),
  // 新建页要不要点亮「浏览网盘」，取决于授权状态，所以进页面就查一次。
  new: () => { refreshBaiduHint(); refreshPanShareAuthBanner(); }
};

function pagePanel(page) {
  const existing = document.getElementById("page-" + page);
  if (existing) return existing;
  const host = $("page-host");
  const meta = (pageRouter && pageRouter.pages()[page]) || { label: page };
  const panel = element("section", "page");
  panel.id = "page-" + page;
  panel.dataset.page = page;
  const header = element("header", "page-header");
  header.append(element("h1", "page-title", meta.label));
  const body = element("div", "page-body");
  body.append(element("p", "page-empty", "这个页面还在迁移中。"));
  panel.append(header, body);
  host.append(panel);
  return panel;
}

function mountPage(route) {
  const host = $("page-host");
  if (!host) return;
  // 未知或省略的地址统一改写成规范形式，链接可以直接分享/收藏。
  if (pageRouter && window.location.hash !== route.hash) pageRouter.navigate(route.hash, { replace: true });
  const panel = pagePanel(route.page);
  for (const child of host.children) child.hidden = child !== panel;
  activePage = route.page;
  for (const button of document.querySelectorAll("[data-route]")) {
    const on = button.dataset.route === route.page;
    button.classList.toggle("active", on);
    if (on) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (route.page === "content") {
    if (route.id && projects.has(route.id) && route.id !== selectedId) selectProject(route.id);
    $("breadcrumb-project").textContent = selected()?.title ?? "";
  } else {
    $("breadcrumb-project").textContent = (pageRouter.pages()[route.page] || {}).label || "";
  }
  // 非工作区页面不占右栏，把宽度让给列表。
  document.body.classList.toggle("paged", route.page !== "content");
  rememberPage(route.page);
  const loader = PAGE_LOADERS[route.page];
  if (loader) {
    Promise.resolve()
      .then(() => loader(route))
      .catch(error => toast(errorText(error, "页面加载失败。"), true));
  }
}

if (pageRouter) pageRouter.on(mountPage);

if (pageRouter) pageRouter.start();
start();


function showProduction(state) {
  productionView = state;
  const draft = state.draft;
  const busy = Boolean(productionJobId) || productionOperation;
  const versionSelect = $("production-version");
  versionSelect.replaceChildren(...state.versions.map((version, index) => {
    const option = element("option", "", "版本 " + (index + 1) + (version.hasStoryboard ? " · 已生成分镜" : " · 脚本"));
    option.value = version.id;
    return option;
  }));
  if (draft) versionSelect.value = draft.id;
  versionSelect.disabled = busy || state.versions.length < 2;
  $("production-clone").disabled = busy || !draft;
  if (draft?.mode) $("production-mode").value = draft.mode;
  $("production-mode").disabled = busy || Boolean(draft);
  $("production-create").disabled = busy || state.canCreate === false || !selected()?.segments.length;
  $("production-save").disabled = busy || !draft || draft.hasStoryboard;
  $("production-generate").disabled = busy || !draft || draft.hasStoryboard;
  $("production-check").disabled = busy || !draft?.hasStoryboard || !state.modes.dependencies.ready;
  $("production-render").disabled = busy || !draft?.hasStoryboard || !state.modes.dependencies.ready;
  $("production-render-voice").disabled = $("production-render").disabled;
  $("production-export").disabled = busy || !draft?.hasVideo;
  $("production-cancel").hidden = !busy;
  $("production-cancel").disabled = !productionJobId;
  const deps = state.modes.dependencies;
  const draftNotice = draft?.hasStoryboard ? " 分镜已生成，脚本已锁定。"
    : state.hasDraft && !draft ? " 当前脚本版本已不可用，可以重新创建脚本。" : "";
  $("production-status").textContent = (deps.ready ? "制作环境已就绪。" : "渲染依赖未就绪：" + deps.missing.join("、") + "。仍可编辑脚本和生成分镜。") + draftNotice;
  const pages = [];
  const savedDraft = productionDrafts.get(draft?.id);
  for (const [index, page] of (draft?.spec?.pages || []).entries()) {
    const card = element("label", "production-page", "第 " + (index + 1) + " 页");
    const title = element("input");
    title.value = savedDraft?.[index]?.title ?? page.title ?? "";
    title.disabled = busy || Boolean(draft.hasStoryboard);
    title.setAttribute("aria-label", "页面标题");
    const narration = element("textarea");
    narration.rows = 3;
    narration.value = savedDraft?.[index]?.narration ?? page.narration ?? "";
    narration.disabled = busy || Boolean(draft.hasStoryboard);
    narration.setAttribute("aria-label", "页面讲稿");
    card.append(title, narration);
    for (const field of [title, narration]) field.addEventListener("input", () => productionDrafts.set(draft.id, productionPages()));
    pages.push(card);
  }
  $("production-pages").replaceChildren(...pages);
}

async function loadProduction(message = "") {
  const project = selected();
  if (!project) return;
  productionView = null;
  for (const id of ["production-create", "production-version", "production-clone", "production-save", "production-generate", "production-check", "production-render", "production-render-voice", "production-export"]) $(id).disabled = true;
  $("production-pages").replaceChildren();
  $("production-status").textContent = "正在读取制作项目…";
  try {
    const state = await backend.productionOpen(project.id);
    if (selectedId === project.id && $("production-panel").open) {
      showProduction(state);
      if (message) $("production-status").textContent = message;
    }
  } catch (error) {
    if (selectedId === project.id) $("production-status").textContent = errorText(error, "无法读取制作项目。");
  }
}

function productionPages() {
  return [...$("production-pages").querySelectorAll(".production-page")].map(page => ({
    title: page.querySelector("input").value,
    narration: page.querySelector("textarea").value
  }));
}

function lockProduction() {
  productionOperation = true;
  for (const field of $("production-panel").querySelectorAll("button, input, textarea, select")) field.disabled = true;
}

$("production-panel").addEventListener("toggle", () => { if ($("production-panel").open) loadProduction(); });
$("production-create").addEventListener("click", async () => {
  const project = selected();
  if (!project || productionOperation || productionJobId) return;
  const mode = $("production-mode").value;
  lockProduction();
  let message = "";
  try {
    await backend.productionCreate(project.id, mode);
  } catch (error) {
    message = errorText(error, "无法创建脚本。");
  } finally {
    productionOperation = false;
    if ($("production-panel").open) await loadProduction(selectedId === project.id ? message : "");
  }
});
$("production-save").addEventListener("click", async () => {
  const project = selected();
  if (!project || !productionView?.draft || productionOperation || productionJobId) return;
  const draftId = productionView.draft.id;
  const pages = productionPages();
  lockProduction();
  let message = "";
  try {
    await backend.productionSave(project.id, pages);
    productionDrafts.delete(draftId);
    toast("制作脚本已保存");
  } catch (error) {
    message = errorText(error, "无法保存脚本。");
  } finally {
    productionOperation = false;
    if ($("production-panel").open) await loadProduction(selectedId === project.id ? message : "");
  }
});
$("production-clone").addEventListener("click", async () => {
  const project = selected();
  if (!project || !productionView?.draft || productionOperation || productionJobId) return;
  const draftId = productionView.draft.id;
  const pages = productionPages();
  lockProduction();
  let message = "";
  try {
    await backend.productionSave(project.id, pages);
    productionDrafts.delete(draftId);
    await backend.productionClone(project.id);
  } catch (error) {
    message = errorText(error, "无法复制脚本。");
  } finally {
    productionOperation = false;
    if ($("production-panel").open) await loadProduction(selectedId === project.id ? message : "");
  }
});
$("production-version").addEventListener("change", async event => {
  const project = selected();
  if (!project || productionOperation || productionJobId) return;
  const version = event.target.value;
  lockProduction();
  let message = "";
  try {
    await backend.productionSelect(project.id, version);
  } catch (error) {
    message = errorText(error, "无法切换版本。");
  } finally {
    productionOperation = false;
    if ($("production-panel").open) await loadProduction(selectedId === project.id ? message : "");
  }
});

async function runProduction(action) {
  const project = selected();
  if (!project || !productionView?.draft || productionJobId || productionOperation) return;
  const draftId = productionView.draft.id;
  const pages = productionPages();
  const useWindowsVoice = action === "render" && $("production-render-voice").value === "windows";
  lockProduction();
  try {
    await backend.productionSave(project.id, pages);
    productionDrafts.delete(draftId);
    const job = useWindowsVoice
      ? await backend.productionStart(project.id, action, "windows")
      : await backend.productionStart(project.id, action);
    productionJobId = { id: job.id, projectId: project.id };
    productionOperation = false;
    if ($("production-panel").open) await loadProduction();
    const poll = async () => {
      try {
        const state = await backend.productionJob(project.id, job.id, false);
        const message = state.status === "running" ? "正在处理…" : state.status === "done" ? "处理完成。"
          : state.status === "cancelled" ? "已停止。" : (state.logs?.slice(-1)[0] || "处理失败。");
        if (selectedId === project.id) $("production-status").textContent = message;
        if (state.status === "running") return setTimeout(poll, 1000);
        productionJobId = null;
        if ($("production-panel").open) await loadProduction(selectedId === project.id ? message : "");
      } catch (error) {
        productionJobId = null;
        if (selectedId === project.id) $("production-status").textContent = errorText(error, "制作任务失败。");
      }
    };
    poll();
  } catch (error) {
    productionOperation = false;
    if ($("production-panel").open) await loadProduction(selectedId === project.id ? errorText(error, "无法开始制作。") : "");
  }
}
for (const [button, action] of [["production-generate", "generate"], ["production-check", "gates"], ["production-render", "render"]]) {
  $(button).addEventListener("click", () => runProduction(action));
}
$("production-cancel").addEventListener("click", async () => {
  if (!productionJobId) return;
  try { await backend.productionJob(productionJobId.projectId, productionJobId.id, true); }
  catch (error) { $("production-status").textContent = errorText(error, "无法停止任务。"); }
});
$("production-export").addEventListener("click", async () => {
  if (!selectedId) return;
  try { if (await backend.productionExport(selectedId)) toast("成片已保存"); }
  catch (error) { $("production-status").textContent = errorText(error, "无法保存成片。"); }
});

let activeRecorder = null;
let recordingStream = null;
let recordingWrites = Promise.resolve();
let recordingError = null;

async function loadDisplaySources() {
  const select = $("record-screen-source");
  try {
    const sources = await backend.displaySources();
    select.replaceChildren(...(sources.length
      ? sources.map(source => {
        const option = element("option", "", (source.screen ? "屏幕 · " : "窗口 · ") + source.name);
        option.value = source.id;
        return option;
      })
      : [element("option", "", "没有可录制的内容")]));
  } catch (error) {
    select.replaceChildren(element("option", "", "无法读取可录制内容"));
  }
}

async function beginScreenStream() {
  const select = $("record-screen-source");
  if (!select.value) throw new Error("请选择要录制的屏幕或窗口。");
  await backend.selectDisplaySource(select.value);
  try {
    return await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch {
    // System audio is optional; the picture still has to be recorded.
    try {
      return await navigator.mediaDevices.getDisplayMedia({ video: true });
    } catch {
      throw new Error("无法开始录屏：所选屏幕或窗口可能已经关闭，请重新选择来源。");
    }
  }
}

function recordingControls(active, message) {
  $("record-start").disabled = active;
  $("record-stop").disabled = !active;
  $("record-kind").disabled = active;
  $("record-screen-source").disabled = active;
  $("record-status").textContent = message;
}

$("record-start").addEventListener("click", async () => {
  if (activeRecorder) return;
  const kind = $("record-kind").value;
  recordingControls(true, "正在请求设备权限…");
  let started = false;
  try {
    await backend.beginRecording(kind);
    started = true;
    recordingStream = kind === "screen"
      ? await beginScreenStream()
      : await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === "camera" });
    const preferred = kind === "audio" ? "audio/webm;codecs=opus" : "video/webm;codecs=vp8,opus";
    const options = MediaRecorder.isTypeSupported(preferred) ? { mimeType: preferred } : {};
    activeRecorder = new MediaRecorder(recordingStream, options);
    recordingWrites = Promise.resolve();
    recordingError = null;
    const preview = $("record-preview");
    preview.hidden = kind === "audio";
    preview.srcObject = kind === "audio" ? null : recordingStream;
    activeRecorder.addEventListener("dataavailable", event => {
      if (!event.data.size) return;
      recordingWrites = recordingWrites.then(async () => {
        const chunk = new Uint8Array(await event.data.arrayBuffer());
        await backend.appendRecording(chunk);
      }).catch(error => {
        recordingError = error;
        if (activeRecorder?.state === "recording") activeRecorder.stop();
      });
    });
    activeRecorder.addEventListener("error", event => {
      recordingError = event.error || new Error("录制失败。");
      // Leaving the recorder running would never reach the save path.
      if (activeRecorder?.state === "recording") activeRecorder.stop();
    });
    activeRecorder.addEventListener("stop", async () => {
      const stream = recordingStream;
      activeRecorder = null;
      recordingStream = null;
      stream?.getTracks().forEach(track => track.stop());
      preview.srcObject = null;
      preview.hidden = true;
      $("record-stop").disabled = true;
      $("record-status").textContent = "正在保存…";
      try {
        await recordingWrites;
        if (recordingError) {
          await backend.finishRecording(true);
          throw recordingError;
        }
        const project = await backend.finishRecording(false);
        if (project) {
          storeProject(project);
          selectProject(project.id);
        }
        recordingControls(false, "录制已保存到项目。");
      } catch (error) {
        recordingControls(false, errorText(error, "无法保存录制。"));
      }
    }, { once: true });
    activeRecorder.start(1000);
    for (const track of recordingStream.getVideoTracks()) {
      // Stopping the shared screen from the system UI still saves what was captured.
      track.addEventListener("ended", () => { if (activeRecorder?.state === "recording") activeRecorder.stop(); });
    }
    recordingControls(true, "正在录制，内容保存在本机。");
  } catch (error) {
    recordingStream?.getTracks().forEach(track => track.stop());
    recordingStream = null;
    activeRecorder = null;
    if (started) await backend.finishRecording(true).catch(() => {});
    recordingControls(false, errorText(error, "无法开始录制，请检查设备权限。"));
  }
});

$("record-stop").addEventListener("click", () => {
  if (activeRecorder?.state === "recording") {
    $("record-stop").disabled = true;
    activeRecorder.stop();
  }
});

// Release the microphone or camera when the window goes away; the main process
// discards the unfinished recording.
window.addEventListener("beforeunload", () => {
  recordingStream?.getTracks().forEach(track => track.stop());
});

$("record-kind").addEventListener("change", async () => {
  const screen = $("record-kind").value === "screen";
  $("record-screen-field").hidden = !screen;
  if (screen) await loadDisplaySources();
});

function renderWatch(state) {
  if (Array.isArray(state)) watchFolders = state;
  const rows = watchFolders.map(entry => {
    const row = element("div", "watch-row");
    const name = element("span", "", entry.folder);
    name.title = entry.folder;
    if (!entry.exists) name.append(element("small", "", " 目录已不存在"));
    else if (!entry.active) name.append(element("small", "", " 未监控"));
    const remove = element("button", "text-button", "移除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try { renderWatch(await backend.watchRemove(entry.folder)); }
      catch (error) { toast(errorText(error, "无法移除监控目录。"), true); }
    });
    row.append(name, remove);
    return row;
  });
  if (!rows.length) rows.push(element("p", "panel-hint", "还没有监控目录。"));
  $("watch-list").replaceChildren(...rows);
}

$("watch-add").addEventListener("click", async () => {
  if (fileDialogOpen) return;
  fileDialogOpen = true;
  renderBusy();
  try { renderWatch(await backend.watchAdd()); }
  catch (error) { toast(errorText(error, "无法添加监控目录。"), true); }
  finally { fileDialogOpen = false; renderBusy(); }
});

async function refreshProjects() {
  try {
    const response = await backend.list();
    collections = response.collections || [];
    projects.clear();
    for (const project of response.projects) projects.set(project.id, project);
    if (!projects.has(selectedId)) selectedId = projects.keys().next().value ?? null;
    renderCollections();
    renderProject();
    renderBusy();
    paintQueue();
  } catch {
    // The next refresh will pick the change up.
  }
}

backend.onProjects(() => {
  renderQueue();
  refreshProjects();
  toast("监控目录里新增了项目");
});

// 画面翻译：暴露到 window，并保证按钮绑上（DOM 可能晚于脚本）
window.loadVisionSubtitles = loadVisionSubtitles;
window.renderVisionLine = renderVisionLine;
(function bindVisionButton() {
  const btn = $("vision-translate");
  if (!btn) { setTimeout(bindVisionButton, 500); return; }
  if (btn.dataset.bound) return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", () => loadVisionSubtitles(false));
})();
