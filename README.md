<div align="center">

<img src="extension/icons/icon128.png" width="112" alt="Pianke logo" />

# 片刻 · Pianke

**把视频、播客、网盘和网页，变成可检索、可对话、可导出的本地学习工作台**

[使用指南](docs/guide.md) · [架构说明](docs/architecture.md) · [隐私说明](docs/privacy.md) · [数据结构](docs/data-structures.md) · [下载 Release](https://github.com/dan-jun/pianke/releases)

[![License](https://img.shields.io/github/license/dan-jun/pianke?color=2ea44f)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/dan-jun/pianke?color=ff4f8b&display_name=tag)](https://github.com/dan-jun/pianke/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078d4)](#环境要求)
[![Node](https://img.shields.io/badge/node-%E2%89%A526-339933)](#环境要求)
[![Tests](https://img.shields.io/badge/tests-695-2ea44f)](.github/workflows/verify.yml)

</div>

![片刻主界面：视频、字幕、AI 笔记和导出](docs/screenshots/home.png)

> 🎉 **片刻（Pianke）** 是一个本地优先的 Windows 视频学习工作台：导入 B 站 / YouTube / 本地视频 / 播客 / 网盘 / PDF / 网页，自动整理字幕，生成带时间戳的 AI 总结、问答、学习卡和思维导图。项目数据保存在自己的电脑上，模型服务自己选择、API 密钥自己掌握。

**灵感与定位：** 产品形态参考了 BibiGPT 等 AI 音视频学习工具，但片刻把重点放在 **Windows 桌面端、本地数据、完整字幕工作流和可自由配置的模型服务** 上；一个不需要注册账号、不依赖本项目云端服务的本地学习工具。

---

## ✨ 为什么是片刻？

- **🔒 本地优先**：项目、字幕、笔记、导出记录和设置都在本机；不注册云端账号，密钥经 Electron `safeStorage` 加密保存。
- **🧰 不只是一个“总结”按钮**：从导入、转写、校对、翻译到总结、问答、学习卡、导图和成品导出，是一条完整链路。
- **🎛 模型自由**：DeepSeek、OpenAI 或任意兼容 Chat Completions / Responses 的服务；视觉模型可单独配置；也可以接本机兼容接口。
- **🎬 面向真实课程**：长字幕分段、少样本长文生成、时间戳回跳、版本化输出、字幕工作室、PPTX 与 HTML 课件。
- **🛠 可复现的工程**：695 项自动化测试、Windows CI、pre-commit 检查、开源 MIT 许可证。

## 🚀 本项目额外/更侧重的功能

与云端音视频总结工具相比，片刻把下面这些能力也做进了本地桌面应用：

| 方向 | 片刻的做法 |
|---|---|
| **本地数据与隐私** | 本地项目库、本地设置、本地导出；密钥经 `safeStorage` 加密；没有本项目账号体系，也不收集遥测 |
| **深度字幕工作流** | 字幕工作室支持校对、正则查找替换、批量改错、智能分段、按句数/间隔/字数分组、时间偏移、导入替换/补缺、撤销、五格式 × 原译文/双语导出、烧录预览 |
| **本地语音与视觉** | 本机 faster-whisper 转写、逐句翻译、硬字幕 OCR、画面问答、画面摘要、关键帧抽取 |
| **多来源采集** | 本地文件、批量导入、B 站多 P/合集（yt-dlp）、百度网盘开放平台、百度分享、夸克分享、播客、PDF、RSS、文件夹监控、麦克风/摄像头/屏幕录制 |
| **本地知识管理** | 内容库、合集、标签、全库 BM25 检索、时间笔记、高光、选题与自定义提示词；内置区间索引/倒排索引/堆/并查集/图等手写数据结构 |
| **视频与课件制作** | PPTX、HTML 课件、视频分镜与渲染、双人讲解、片段/音频导出、字幕烧录、照片故事、配图生成 |
| **模型接口自由** | DeepSeek / OpenAI / 自定义兼容地址，文本与视觉模型分开配置；联网搜索支持 DeepSeek / Tavily / SearXNG；按真实 token 记账，可自行填写单价估算费用 |
| **多端访问** | 桌面 Electron 应用 + 手机/平板通过局域网 Web 访问（随机令牌 + 接口白名单）+ Chrome/Edge 浏览器扩展 |

## 🧭 功能总览

### 🎬 导入与采集

- 本地视频 / 音频 / 字幕；批量导入；文件夹监控
- 链接导入：B 站（含多 P / 合集 / 分集）、YouTube 等 yt-dlp 支持的公开地址
- 百度网盘（开放平台授权）、百度分享、夸克分享
- 播客 / 小宇宙、PDF / 论文、RSS / Atom 订阅
- 麦克风、摄像头、屏幕录制
- Chrome / Edge 浏览器扩展：从视频页或网页直接导入片刻

### 📝 字幕与转写

- 本机语音转字幕（faster-whisper，模型与模式可选）
- 逐句翻译、双语字幕、硬字幕 OCR
- 字幕工作室：校对、查找替换、批量改错、智能分段、字幕分组、时间偏移、导入与合并、撤销/保存
- 导出 SRT / VTT / TXT / LRC / JSON（原字幕 / 译文 / 双语）
- 烧录字幕、字幕样式、片段导出、音频提取、截图

### 🤖 AI 学习

- 字幕总结、章节、全文细读、开头速览、深度笔记、文章
- 多轮问答、Agent 模式、联网搜索与引用
- 学习卡、思维导图、视觉化总结、画面摘要、画面问答
- 长视频分段生成、增量局部重算、引用校验
- 图片生成、照片故事、播客 / 双人讲解草稿
- 用量页显示真实 token 消耗与按自填单价估算的费用

### 🗂 知识库与检索

- 项目库、内容库、合集、标签、产出物库
- 全库检索（BM25，按库版本缓存索引）
- 播放时字幕定位（区间索引）
- 时间笔记、高光笔记、学习卡
- 数据结构的复杂度对照与真实基准：见 [docs/data-structures.md](docs/data-structures.md)

### 📤 导出与投递

- Markdown 笔记、自定义内容块、图片与引用
- 写入本地笔记库（如 Obsidian 目录）
- Notion / Obsidian / Webhook 投递（需自行配置 Token 或地址）
- PPTX、HTML 课件、视频片段、M4A 音频、烧录字幕视频
- 导出记录与产出物库

## 🧱 能力边界

- 支持本地文件和**公开可访问**的视频/音频链接；不支持私密、付费墙或 DRM 视频。
- **仅支持 Windows 10/11 x64**；macOS / Linux 尚未适配。
- 没有独立的手机 App；手机端通过局域网 Web 访问，需要电脑端保持运行。
- 字幕目前是“原字幕 + 一份译文”，没有多语言字幕轨；没有云同步、在线协作或云端账号。
- Notion / Obsidian / Webhook 投递需要用户自己提供 Token / 地址；部分第三方站点接口会随上游变化。
- 模型输出可能出错，请核对重要结论；本项目不保证生成内容的准确性。
- v0.1.0 Release 暂未附预编译 Windows 安装包，需从源码运行或自行打包。

## 💻 环境要求

- **系统**：Windows 10/11 x64
- **Node.js**：26 或更高版本（开发、测试与打包）
- **可选外部工具**（缺少时对应功能不可用）：
  - `ffmpeg` / `ffprobe`：截图、片段、烧录字幕、音频提取、视频制作等；可用 `PIANKE_FFMPEG` / `PIANKE_FFPROBE` 指定路径
  - `yt-dlp`：链接导入
  - Python 3.12+ 及语音/文档依赖：本机语音转字幕、PDF、PPTX、视频制作等
- 模型服务：在应用「设置」里填写自己账号的 API 密钥；支持 DeepSeek、OpenAI 或兼容接口

## ⚡ 快速开始

```powershell
git clone https://github.com/dan-jun/pianke.git
cd pianke
npm install
npm start          # 启动 Electron 桌面应用
npm test           # 运行自动化测试
npm run package    # 打包为 build/ 下的 Windows 应用
```

首次启动后，在设置里配置模型服务；没有模型密钥时，仍可使用本地项目、字幕编辑、导入和导出功能。

## ⚙️ 配置

| 配置 | 位置 | 说明 |
|---|---|---|
| 文本模型 | 设置 → 模型 | DeepSeek、OpenAI 或兼容接口；支持本机 loopback 服务 |
| 视觉模型 | 设置 → 模型 | 画面问答、画面摘要、硬字幕 OCR；可独立于文本模型 |
| 联网搜索 | 设置 → 联网搜索 | DeepSeek、Tavily 或自建 SearXNG |
| 百度网盘 | 设置 → 百度网盘 | 开放平台 AppKey / SecretKey，用 OAuth 授权 |
| 字幕 / 转写 | 设置 / 环境自检 | 本机转写模式、模型目录、下载目录、字幕样式等 |
| 笔记投递 | 设置 → 导出 | Notion Token、Obsidian 仓库、Webhook 地址与签名密钥 |

API 密钥由 Electron `safeStorage` 加密保存在 `%APPDATA%\Pianke`，不写入仓库；详见 [docs/privacy.md](docs/privacy.md)。

## 🧪 开发与测试

```powershell
npm test                    # Node 内置测试运行器：695 项（694 通过、1 项因 Windows 符号链接跳过）
node --check main.cjs       # 检查单个 JS 文件语法
python tests/verify.py      # 完整桌面门禁：Electron E2E / 录屏 / 手机 Web（需要真实桌面环境）
```

- CI 在 Windows runner 上安装 ffmpeg、PyMuPDF 后运行 `npm test`；工作流见 `.github/workflows/verify.yml`。
- 当前没有配置 ESLint / 类型检查；项目使用 CommonJS + 原生浏览器脚本，结构见 [docs/architecture.md](docs/architecture.md)。
- 可复现的数据结构基准：`node bench/run-bench.cjs`。

## 🗂 项目结构

```text
main.cjs / preload.cjs           Electron 主进程、预加载桥与 IPC
index.html / renderer.js        桌面界面与路由
bridge.js / web.cjs / web-policy.cjs  手机/局域网 Web 入口与白名单
ipc/                            按领域拆分的 IPC
content.cjs / agent.cjs         生成、问答、Agent 与模型接入
studio.cjs / proofread.cjs      字幕工作室与 AI 校对
structures/                     区间索引、倒排索引/BM25、堆、并查集、图、LSH/MIH
exporters/ / production.cjs     导出、课件与视频制作
extension/                      Chrome / Edge 扩展
vendor/                         KaTeX、jsMind、Mind Elixir 等第三方库
docs/                           使用指南、架构、隐私、数据结构与模块说明
tests/                          695 项测试与桌面实测脚本
```

## 🤝 贡献、反馈与许可证

- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全问题：[SECURITY.md](SECURITY.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 第三方组件与许可证：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 项目代码采用 [MIT License](LICENSE)；`vendor/` 中第三方组件保留各自许可证。

如果你发现了问题或有想增加的能力，欢迎在本仓库开 Issue 或提交 Pull Request。

## 🙏 致谢

- 灵感：BibiGPT 等 AI 音视频学习工具
- 前端库：KaTeX、jsMind、Mind Elixir、regenerator
- 视频制作：Video Knowledge Studio
- 所有为本项目提交代码、测试和反馈的贡献者
