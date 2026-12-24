# 架构说明

片刻是一个 Electron 桌面应用，同时提供一个由主进程启动的局域网 Web 入口。桌面端与 Web 端复用同一份页面代码，通过不同的桥接层调用主进程能力。

## 进程与入口

| 层 | 主要文件 | 说明 |
|---|---|---|
| Electron 主进程 | `main.cjs` | 窗口、协议处理、IPC 注册、本地持久化、媒体/网络/模型调用、`safeStorage`、局域网服务管理 |
| 预加载桥 | `preload.cjs`、`capture-preload.cjs` | 向渲染进程暴露经过白名单的 `window.desk` API；录制窗口使用独立预加载脚本 |
| 渲染进程 | `index.html`、`renderer.js`、`router.js`、`styles.css`、`ui/` | 单页多路由界面；`ui/` 下是逐渐拆出的视图辅助函数 |
| 局域网 Web | `web.cjs`、`bridge.js`、`web-policy.cjs` | 以 HTTP + SSE 提供同一套页面，`bridge.js` 用 HTTP 实现与 `window.desk` 对齐的接口；`web-policy.cjs` 是通道白名单 |
| 浏览器扩展 | `extension/` | Chrome/Edge MV3 扩展，支持页内悬浮总结、专注模式跟随字幕、多 P/收藏夹批量挑选与已登录网页正文导入 |
| 本地 CLI / MCP | `cli/pianke-cli.cjs`、`cli/pianke-mcp.cjs` | 本机回环 CLI 与零依赖 stdio MCP 服务，复用 `web.cjs` 令牌与 `web-policy.cjs` 白名单 |

## 领域模块

- **导入与媒体**：`online.cjs`、`baidu.cjs`、`baidu-share.cjs`、`quark.cjs`、`pan-cookies.cjs`、`podcast-import.cjs`、`pdf-import.cjs`、`media-stream.cjs`、`media-tools.cjs`、`recorder.cjs`、`watch.cjs`、`feed.cjs`。
- **转写与字幕**：`transcribe.cjs`、`transcribe_worker.py`、`studio.cjs`（含质量体检与术语校验）、`proofread.cjs`、`translation.cjs`（含术语表与断点续译）、`speakers.cjs`、`tracks.cjs`、`burn.cjs`、`clips.cjs`。
- **视觉与生成**：`vision.cjs`、`video-vision.cjs`（含 VLM 关键帧图注）、`ocr.cjs`、`imagegen.cjs`、`content.cjs`、`agent.cjs`、`chat-api.cjs`、`learning.cjs`、`deep-note.cjs`、`article.cjs`、`mindmap.cjs`、`slides.cjs`、`version-history.cjs`（笔记与学习卡版本历史/差异对比/恢复）、`production.cjs`、`production_worker.py`。
- **检索与数据结构**：`search.cjs`、`collection.cjs`、`collections.cjs`、`structures/`（区间索引、倒排索引/BM25、堆、并查集、图、LSH/MIH/时空间索引）。详见 [data-structures.md](data-structures.md)。
- **导出**：`exporters/deliver.cjs`、`exporters/xhs-cards.cjs`、`note-render.js`、`pptx.cjs`、`pptx_worker.py`、`slides.cjs` 等。
- **上下文与规则**：`presets.cjs`（内置示例提示词预设）、`web-search.cjs`、`web-policy.cjs`、`compose.cjs`。
- **IPC 分组**：`ipc/ai-ipc.cjs`、`ipc/project-ipc.cjs`、`ipc/pan-ipc.cjs`、`ipc/pan-folder-utils.cjs`、`ipc/studio-ipc.cjs`、`ipc/system-ipc.cjs`。

## 数据流

1. **导入**：渲染进程或浏览器扩展发起请求 → IPC/HTTP 白名单 → 主进程下载/读取/转写 → 生成或更新项目数据 → 通过事件通知界面。
2. **生成**：界面提交生成选项 → 主进程读取当前项目的字幕/画面 → 调用用户选择的模型服务 → 返回结果经渲染进程展示并写入项目。
3. **局域网 Web**：`web.cjs` 监听本地端口，使用随机令牌（Cookie 或 `X-Pianke-Token`）鉴权，按 `web-policy.cjs` 白名单分发通道，通过 SSE 推送进度。
4. **导出**：主进程统一处理本地路径与格式；导出文件写入用户选择的位置或应用默认导出目录。

## 本地持久化

数据默认位于 `app.getPath('userData')`（Windows 下通常是 `%APPDATA%\Pianke`）：

- 数据文件：`library.json`、`collections.json`、`jobs.json`、`exports.json`、`workspace.json`
- 配置与凭据：`model-settings.json`、`baidu-settings.json`、`lan-token.json`；密钥经 Electron `safeStorage` 加密后保存
- 媒体/中间产物目录：`downloads/`、`recordings/`、`captures/`、`frames/`、`exports/`、`production/`
- 站点 Cookie（如用户启用）：`site-cookies.txt`

`runs/` 是开发/手动测试产物目录，不属于应用数据，也不进入仓库。

## 测试

- `npm test`：Node 内置测试运行器执行 `tests/` 下所有测试（约 695 项）。
- `tests/verify.py`：完整桌面门禁，额外运行 Electron UI、录屏与手机会话测试。
- `tests/*.test.cjs`：多数是纯逻辑/集成测试；`tests/desktop.cjs`、`tests/web-electron.cjs`、`tests/recording.cjs` 与 `tests/real-*.cjs` 需要真实的 Electron、桌面环境或外部工具。
- `.github/workflows/verify.yml` 在 Windows runner 上安装 ffmpeg/PyMuPDF 后运行 `npm test`；不包含桌面 E2E。

## 安全边界

- 模型密钥只保存在本机，经 `safeStorage` 加密；密钥不应出现在日志、导出、截图或提交中。
- 局域网 Web 服务没有 TLS，也不是多用户权限系统；只在可信局域网使用，不要暴露到公网。
- 页面/桥接调用经过显式通道列表；修改通道时需同步 `preload.cjs`、`bridge.js`、`web-policy.cjs` 与结构测试。
- 链接/网页读取存在 SSRF 与解析风险，相关实现（如 `webtext.cjs`）包含公网地址校验；新增网络功能时请复用已有校验。

## 已知工程债

- `main.cjs`、`renderer.js`、`index.html`、`styles.css` 体积较大，仍是单体结构，缺少系统化的模块边界与 lint/类型检查。
- 不同平台/外部工具的可用性差异较大，部分 E2E 只能在本机桌面环境运行。
- 第三方视频/网盘/搜索接口变化会影响对应功能，需要以最新上游行为为准。
