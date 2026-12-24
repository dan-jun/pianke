# 片刻（Pianke）

一个本地优先的 Windows 视频学习与字幕工作台：把本地视频、课程链接、播客、PDF 和网页内容整理成可检索的项目，用字幕、AI 笔记、思维导图、学习卡和导出功能把“看过”变成“学明白”。

应用界面与文档以简体中文为主。这是一款面向个人使用的桌面工具，不是云端服务；模型调用使用你自己配置的 API 密钥。

## 功能概览

- **项目与媒体**：本地视频/音频、批量导入、链接导入（yt-dlp）、百度网盘、百度分享/夸克、播客、PDF、RSS 订阅、文件夹监控、录音/录屏。
- **字幕**：本机语音转字幕、云端转写、逐句翻译、硬字幕 OCR、字幕工作室（校对、查找替换、批量替换、智能分段、合并、时间偏移、导入、撤销、多格式导出）、烧录字幕、片段导出、音频提取、课件与 PPTX。
- **AI 辅助**：字幕总结、深度笔记、问答、Agent、学习卡、思维导图、文章、播客、配图、联网搜索和用量统计；支持 DeepSeek、OpenAI 兼容接口和视觉模型。
- **组织与检索**：内容库、合集、标签、全库 BM25 检索、时间笔记、高光，以及手写的区间索引、倒排索引、堆、并查集和图结构。
- **其他入口**：手机/局域网 Web 访问、浏览器扩展（Chrome/Edge MV3）。
- **本地数据**：项目、字幕、设置与导出记录保存在本机；设置中的 API 密钥通过 Electron `safeStorage` 加密保存。

完整使用说明见 [docs/guide.md](docs/guide.md)。

## 环境要求

- **操作系统**：Windows 10/11 x64。部分能力依赖 Windows 的路径、桌面捕获与 `safeStorage`，macOS/Linux 尚未适配。
- **Node.js**：26 或更高版本（开发与测试）。
- **可选外部工具**（缺少时对应功能不可用，其余功能仍可使用）：
  - `ffmpeg` / `ffprobe`：截图、片段、烧录字幕、音频提取、视频制作等；可用 `PIANKE_FFMPEG` / `PIANKE_FFPROBE` 指定路径。
  - `yt-dlp`：链接导入。
  - Python 3.12+ 及语音/文档依赖：本机语音转字幕、PDF 导入、PPTX、视频制作等。
  - 一个兼容 OpenAI Chat Completions / Responses 的模型接口（可选）；联网搜索可选 Tavily 或自建 SearXNG。

## 快速开始

```powershell
npm install
npm start          # 启动 Electron 桌面应用
npm test           # 运行测试（Node 内置测试运行器）
npm run package    # 打包为 build/ 下的 Windows 应用
```

`npm test` 需要 Node 26 和已安装的开发依赖；在当前工作区中为 **695 项（694 通过、1 项因 Windows 无法创建符号链接而跳过）**。CI 会在 Windows 上安装 ffmpeg 和 PyMuPDF 后运行测试，工作流见 `.github/workflows/verify.yml`。

完整的桌面 E2E/录屏门禁是：

```powershell
python tests/verify.py
```

它需要真实的 Electron 桌面环境、ffmpeg 和 PyMuPDF，耗时也明显更长，不包含在 CI 中。

## 配置与数据

首次启动后在应用「设置」中配置：

- 文本/视觉模型服务商与 API 密钥（DeepSeek、OpenAI 或自定义兼容地址）。
- 联网搜索（DeepSeek、Tavily 或 SearXNG）。
- 百度网盘开放平台 AppKey/SecretKey（如使用网盘导入）。
- 语音转写、下载目录、字幕样式等本地选项。

密钥保存在 `%APPDATA%\Pianke` 下，经 Electron `safeStorage` 加密，不会写入仓库或导出内容。模型生成时，你选择的服务商将收到当前项目的字幕、提示词以及（启用时）视频画面；具体取决于你配置的服务与功能。更多说明见 [docs/privacy.md](docs/privacy.md) 和 [SECURITY.md](SECURITY.md)。

## 项目结构

| 路径 | 说明 |
|---|---|
| `main.cjs` | Electron 主进程、窗口、IPC、持久化与远端服务调用 |
| `preload.cjs`、`capture-preload.cjs` | 预加载脚本与受控的 `window.desk` 桥 |
| `index.html`、`renderer.js`、`router.js`、`styles.css` | 桌面界面与路由 |
| `bridge.js`、`web.cjs`、`web-policy.cjs` | 手机/局域网 Web 版及其白名单 |
| `ipc/` | 按领域拆分的 IPC 处理器 |
| `content.cjs`、`agent.cjs`、`chat-api.cjs` 等 | AI 生成、问答、Agent 与模型接入 |
| `transcribe.cjs`、`ocr.cjs`、`vision.cjs`、`video-vision.cjs` | 语音转写、OCR 与视觉能力 |
| `studio.cjs`、`proofread.cjs` | 字幕工作室与 AI 校对 |
| `exporters/`、`production.cjs`、`pptx_worker.py` | Markdown/字幕/媒体/PPTX 等导出与视频制作 |
| `structures/` | 手写数据结构（区间索引、倒排/BM25、堆、并查集、图等） |
| `vendor/` | 第三方前端库（KaTeX、jsMind、Mind Elixir 等）及许可证 |
| `extension/` | Chrome/Edge 浏览器扩展 |
| `tests/` | Node 测试与 Windows/Electron 实测脚本 |

更完整的模块关系见 [docs/architecture.md](docs/architecture.md)。

## 已知限制

- Windows 专用，尚未验证 macOS/Linux。
- 没有配置模型密钥时，AI 生成/问答不可用；外部服务（Tavily、SearXNG、百度网盘等）需要自备账号或密钥。
- 本机转写、视频制作与 PDF/PPTX 能力依赖外部 Python 环境和相关依赖。
- 第三方平台（视频站、网盘等）的接口与页面可能变化；链接导入/分享导入可能因上游变化而失效，请遵守对应平台条款与版权要求。
- 字幕翻译目前只有“原字幕 + 一份译文”，未提供多语言字幕轨；没有 Notion/Logseq/flomo/飞书等第三方笔记投递；手机端是局域网 Web，不是独立 App。
- AI 输出可能出错，重要结论请自行核对；本项目不提供任何形式的准确性保证。
- 代码注释中可能仍保留开发阶段对同类产品的比较性说明，仅用于记录实现背景，不代表本项目与其存在关联或获得其认可。

## 贡献与安全

- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全问题报告：[SECURITY.md](SECURITY.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 第三方组件与许可证：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## 许可证

项目代码采用 [MIT License](LICENSE)。`vendor/` 中第三方组件的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及各目录下的 LICENSE 文件。
