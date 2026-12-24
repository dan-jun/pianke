<div align="center">

<img src="extension/icons/icon128.png" width="96" alt="片刻图标">

# 片刻 · Pianke ▶

**把一堂课整理成笔记，点时间戳回到原片。**

本地优先的 Windows 视频学习与字幕工作台

*Edit subtitles, take timestamped notes, and search across your video library on Windows.*

[English README](README.en.md) · [快速开始](#快速开始) · [使用指南](docs/guide.md) · [浏览器扩展](extension/README.md) · [CLI 与 MCP](docs/agent-skill/SKILL.md) · [文档](docs/) · [v0.2.0](https://github.com/dan-jun/pianke/releases/tag/v0.2.0) · [参与贡献](CONTRIBUTING.md)

[![MIT License](https://img.shields.io/badge/license-MIT-238636)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/dan-jun/pianke?display_name=tag&color=d94675)](https://github.com/dan-jun/pianke/releases)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4)](#快速开始)
[![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-33803D)](package.json)
[![708 tests](https://img.shields.io/badge/tests-708-5263B6)](#开发与测试)

</div>

![片刻桌面端主界面：视频、字幕、AI 笔记与学习卡](docs/screenshots/workspace.png)

### 36 秒功能速览（真实界面演示）

![片刻 36 秒功能演示：首次引导、多源导入、工作区、字幕体检、AI 问答、学习卡、全库检索与导出](docs/assets/pianke-demo.gif)

*以上动图与截图均来自片刻 Windows 桌面端的实际界面，使用干净本地项目数据截取。*

> **第一次使用？** 源码启动或解压预编译 Windows x64 包（发布说明见 [docs/release-notes-draft.md](docs/release-notes-draft.md)）后，首次打开可通过顶部「首次引导」4 步完成 8 项环境自检、模型连接测试（可跳过）、加载内置示例和连接浏览器插件，无需注册或配置模型即可先体验播放、字幕校对、检索和导出。

## 为什么用片刻

- **复习一门课** · 只记得老师说过的一个词？在全库搜索字幕，点中结果，播放器就跳到那一集、那一句。
- **整理一份双语字幕** · 先对齐声音和字幕，再统一改正人名、术语，逐句审译。交付前可以预览哪些句子缺译文、哪些会超过两行。
- **把录课变成讲义** · 按幻灯片换页提取画面，配上对应时段的字幕作为讲者备注，导出能在浏览器里翻阅的课件。
- **在 B 站页面直接总结** · Chrome / Edge 插件会在 B 站视频页右下角自动悬浮；自动读取分 P / 合集目录，勾选分集后即可批量总结或导入。

### 从一键总结到自己的资料库

片刻把总结前的素材整理、字幕校对，以及总结后的复习和课件制作，都放在同一个本地项目里。

| 你想做什么 | 片刻提供的工具 |
| --- | --- |
| 自己保管资料 | Windows 桌面端在本机保存项目、笔记和设置，无项目账号、无遥测 |
| 收齐整套课程 | 分集选取、百度网盘文件夹批量导入（单次最多 200 个视频）、订阅、目录监控、录音录屏和网页采集 |
| 从声音和画面找线索 | 本机语音转写、关键帧提取，以及借助视觉模型识别硬字幕、解读画面 |
| 精修到可以交付 | 字幕工作室支持逐句审核、批量改错、校时、补缺、质量体检（重叠/行宽/缺译/术语一致性）、断点续译、双语导出和烧录 |
| 跨项目复习 | 合集、标签、BM25 / 本地语义融合全文检索、跨项目 RAG 问答、时间笔记、高光、学习卡与笔记版本历史对比恢复 |
| 继续创作 | VLM 图文笔记（关键帧与画面要点交错排入）、PPTX、HTML 课件、双人讲解、视频分镜与渲染 |
| 选择模型和控制费用 | 文本与视觉模型可分开配置并分别「测试连接」，内置主流平台与本机回环预设，按实际用量和自填单价估算费用 |
| 换个屏幕与自动化 | Chrome / Edge 插件支持自动悬浮、专注模式跟随字幕、多 P/收藏夹批量挑选；手机平板局域网回看；提供本地 CLI 与零依赖 MCP Server |
| 检查实现 | MIT 开源，提供 708 项测试、Windows 持续集成、提交前检查和索引基准 |

![概览页：本机项目、字幕、总结与产出统计](docs/screenshots/home.png)

## 快速开始

准备 **Windows 10/11 x64、Git 和 Node.js 26+**。在 PowerShell 中运行以下命令，项目会安装 Electron 44.13.3。

```powershell
git clone https://github.com/dan-jun/pianke.git
cd pianke
npm install
npm start
```

**试一次时间戳回跳**

1. 点击「新建项目」，选择本地视频并导入对应的 SRT 或 VTT 字幕。
2. 播放到想复习的位置，写一条「时间笔记」。拖动播放进度，再点击笔记的时间戳回到原处。
3. 打开「搜索」，输入一句字幕里的关键词，点击结果回看上下文。要带走字幕，可在「字幕工作室」选择格式导出。

### 按需安装外部工具

打开「环境自检」查看本机哪些工具已就绪。涉及 Python 的功能建议使用 **Python 3.12+**，并按用途安装依赖。

| 用途 | 需要准备 |
| --- | --- |
| 截图、抽帧、剪片段、提取音频、烧录 | `ffmpeg` 和 `ffprobe`，可用 `PIANKE_FFMPEG`、`PIANKE_FFPROBE` 指定路径 |
| 导入公开视频链接 | 本机可执行的 `yt-dlp` |
| 本机语音转字幕 | Python、`faster-whisper` 和语音模型，可用 `PIANKE_PYTHON` 指定解释器 |
| 读取 PDF、生成 PPTX | 分别需要 `PyMuPDF` 和 `python-pptx` |
| 生成分镜、渲染视频 | 独立的[视频制作环境](docs/guide.md#外部依赖)，未就绪时仍可编辑脚本 |

![环境自检：ffmpeg、yt-dlp、Python、语音环境与制作环境](docs/screenshots/integration.png)

## 从素材到成品

### 01 · 导入课程、播客和文献

| 来源 | 怎么导入 |
| --- | --- |
| 本地与现场 | 添加视频、音频或字幕，批量导入视频，或监控文件夹自动收取新素材。也可录制麦克风、摄像头或屏幕 |
| 视频网站 | 粘贴 B 站、YouTube 等受 yt-dlp 支持的公开链接。B 站多 P 和合集可按分集选择；也可用浏览器插件在网页上直接一键导入 |
| 网盘 | 授权百度网盘后浏览自己的目录：**勾选文件夹会递归导入其中的全部视频（单次最多 200 个）**，同目录同名 SRT / VTT 自动配对。也可粘贴百度、夸克分享链接 |
| 播客与阅读 | 导入小宇宙等播客、网页正文、PDF 论文。添加 RSS / Atom 订阅后，手动检查更新并选择条目导入 |

**📁 百度网盘文件夹导入** · 在「新建导入 → 百度网盘」授权后，进入目录直接勾选文件夹；片刻会递归扫描子目录，一次导入其中的全部视频（以及同目录同名的 SRT / VTT 字幕），**单次最多 200 个视频**，超过会提示分批选择。

#### 🧩 像 BibiGPT 一样的网页悬浮插件（Chrome / Edge）

- **B 站自动悬浮与专注模式** · 安装扩展后打开 B 站视频页或合集页，页面右下角会**自动出现「片刻总结」悬浮球**；展开可秒拉字幕并总结，点击右上角「专注」可切入右侧固定阅读栏，在「AI 总结」与「跟随字幕」间切换（字幕随播放高亮滚动，点句直跳）。
- **自动读取多 P / 合集与收藏夹挑选** · 点击「📚 选集批量」读取分 P 与合集目录并勾选批量总结或导入；在侧边栏「⭐ B 站收藏夹挑选」可读取个人收藏夹并按关键词筛选后批量送入片刻。
- **连接测试与更多页面** · 扩展内置「测试连接」（检查桌面服务与模型就绪状态）及常用 AI 平台预设参考；同样支持 YouTube 视频页，侧边栏还可从抖音、小红书、小宇宙、微信公众号、知乎、飞书文档、Substack 等页面导入或提取正文。
- 安装、使用与商店上架材料见 [扩展安装指南](extension/README.md) 与 [商店上架材料包](docs/extension-store/STORE_LISTING.md)；桌面端在「设置 → 手机与浏览器扩展访问」里复制连接地址。

![新建导入：链接、本地文件、播客与网盘](docs/screenshots/import.png)

### 02 · 校好字幕，再开始翻译

有字幕就直接编辑。没有字幕时，可选模型和转写模式，用 **faster-whisper** 在本机把语音转成文字。如果字幕已经嵌进画面，可在无字幕的项目中指定识别区域，按间隔抽帧，交给视觉模型识别文字（OCR）。识别结果带时间信息，可以继续校对和逐句翻译。

<details>
<summary><strong>展开字幕工作室操作清单</strong> · 从校时、审校到五种格式导出</summary>

| 操作 | 细节 |
| --- | --- |
| 导入与补缺 | 导入 SRT / VTT，预览时间重叠、整体偏差和超出片长的句子，再整份替换或只补空缺 |
| 整体校时 | 提前或延后 0.5、1、2、5 秒，先看首句新时间和会被截到零点的句数 |
| 统一术语 | `Ctrl+F` 查找，支持区分大小写、正则表达式、上一个 / 下一个、仅替换当前或全部替换。可一次应用多条改错规则 |
| 调整断句 | 长句按字符数、词数或时长拆分，短句按句数、相邻间隔或字数合并 |
| 逐句审核 | ✓ 通过、✗ 待改，筛选待审或全部通过。AI 校对建议可逐条采纳、忽略或撤回 |
| 长项目编辑 | 每页 300 句，可跳到指定句。`Ctrl+Z` 撤销批量操作，`Ctrl+S` 原地保存 |
| 导出字幕 | SRT、VTT、TXT、LRC、JSON 均可选原字幕、译文或双语，也可一次导出五种格式 |
| 烧录到视频 | 预览开头三句、缺译和长行情况，调整字号、位置与描边，再将字幕写入画面 |

详见[字幕工作室说明](docs/subtitle-studio.md)。

</details>

![字幕工作室：逐句校对、校时、导出与烧录](docs/screenshots/subtitle-studio.png)

### 03 · 从总结追问到原片

- **先看结构**。用开头速览、字幕总结和章节定位重点，选中多个项目可批量总结。长内容支持分段生成，部分任务可在修改后只重算受影响的部分。
- **再查证据**。围绕字幕多轮追问，点击时间引用回放原句。需要外部资料时可启用联网搜索，查看编号对应的来源。也可使用 Agent 模式处理多步问题。
- **看懂没说出口的内容**。遇到板书、图表或演示操作，可结合当前画面和附近字幕提问，或从关键帧生成画面摘要。
- **留给下次复习**。生成全文细读、深度笔记、文章、学习卡、思维导图或视觉化总结；配置视觉模型时自动为关键帧补充画面要点（VLM 图文笔记），无视觉模型时优雅降级。重新生成笔记或学习卡时自动保留「版本历史」，支持行级对比与无损恢复。按合集和标签整理项目，用时间笔记和高光标出值得重看的片段。

![AI 对话：围绕字幕追问并点击时间戳回看](docs/screenshots/qa.png)

![思维导图：从课程内容生成的结构化导图](docs/screenshots/mindmap.png)

![学习卡：按难度复习的问题卡与答案](docs/screenshots/learning-cards.png)

### 04 · 导出到日常使用的工具

| 成品 | 去向与格式 |
| --- | --- |
| 图文笔记 | 自选内容块、图片与引用，导出 Markdown，或直接写入本地笔记库（如 Obsidian 目录） |
| 第三方投递 | 在「导出内容」中投递到 Notion、生成 Obsidian 链接，或向 Webhook 地址发送内容 |
| 演示课件 | 用「PPT 演示」生成 PPTX，或用「课件（截图+备注）」导出 HTML 和配套图片 |
| 音视频素材 | 保存截图、截取视频片段、提取 M4A 音频，或导出烧录字幕的视频 |
| 图文卡片 | 导出小红书风格图文卡片（HTML，含封面与分页） |
| 讲解与创作 | 生成配图、照片故事、播客或双人讲解草稿，编辑讲解脚本后生成分镜并渲染视频 |

在「记录」里查看生成历史，在「产出物库」里重新打开导出的文件。

![导出菜单：字幕、笔记、课件、视频与图文卡片](docs/screenshots/export-menu.png)

### 05 · 把整门课变成可检索的资料库（含 CLI / MCP 接入）

本地项目库支持合集、标签与状态筛选；全库搜索支持 **BM25 精确检索**、**本地 SimHash LSH 语义检索** 与 **关键词+语义融合模式**，并可直接围绕命中项目发起**跨项目 RAG 问答**（点击时间戳回跳原片）。播放定位使用区间索引，全文检索使用倒排索引 + BM25 + LSH，实现与基准见 [docs/data-structures.md](docs/data-structures.md)。

对于希望把片刻接入脚本或 AI Agent 工作流的技术用户，仓库提供本机回环 CLI（`cli/pianke-cli.cjs`）和零依赖 stdio MCP Server（`cli/pianke-mcp.cjs`），严格复用 `127.0.0.1` 随机令牌与 `web-policy.cjs` 白名单，用法见 [docs/agent-skill/SKILL.md](docs/agent-skill/SKILL.md)。

![内容库：全部项目、字幕与总结状态](docs/screenshots/library.png)

![全库检索：按关键词找到字幕并跳回原片](docs/screenshots/search.png)

## 配置与隐私

在「设置」里按需连接服务。**项目默认保存在 `%APPDATA%\Pianke`，模型 API 密钥由 Electron `safeStorage` 使用当前 Windows 账户加密保存。** 密钥无需写入仓库，换电脑或账户后需重新填写。

![设置：模型、视觉服务与手机/浏览器扩展访问](docs/screenshots/settings.png)

| 功能 | 配置方法 |
| --- | --- |
| 文本生成 | 选择 DeepSeek、OpenAI 或自定义 OpenAI 兼容接口。也可连接本机回环地址上的兼容服务，如 `http://127.0.0.1:8080/v1` |
| 视觉分析与配图 | 视觉模型可独立配置，负责画面问答、摘要与硬字幕识别。生成配图需另配兼容的图片生成接口 |
| 联网搜索 | DeepSeek 可复用密钥，Tavily 需填写密钥，自建 SearXNG 需填写服务地址 |
| 字幕与转写 | 检查本机语音环境，选择转写模型和模式。字幕样式在烧录对话框里调整 |
| 百度网盘开放平台 | 填写 AppKey 和 SecretKey，打开授权页完成授权；在新建页勾选文件或文件夹即可导入（文件夹递归扫描，单次最多 200 个视频） |
| 百度 / 夸克分享 | 无需开放平台 AppKey，下载前需连接对应网盘账号。夸克下载还需预留临时转存空间 |
| 第三方笔记投递 | Notion 需集成令牌和目标页面 ID，Obsidian 链接需仓库名，Webhook 需接收地址，可选签名密钥 |

**哪些数据会离开电脑？** 使用远程模型时，相关字幕、提示词或画面会发送到所选服务。联网搜索会发送查询词，链接导入、网盘和第三方投递也会访问相应站点。详见[隐私与数据说明](docs/privacy.md)。

**模型费用怎么算？** 「用量」按模型记录服务商返回的 token 数（模型处理文本的计量单位）。填入每百万 token 的输入和输出单价后才会估算费用，实际扣费以服务商账单为准。

![用量：真实 token 统计与自填单价估算](docs/screenshots/usage.png)

## 能力边界与常见问题

**不注册、没有模型密钥，能做什么？**

片刻没有账号体系，也不提供云同步或在线协作。本地项目、字幕编辑、检索和常规导出可独立使用。AI 功能需要自行配置可用的模型服务，片刻不附送模型额度。

**能在手机上看吗？**

桌面端仅支持 Windows 10/11 x64，没有独立手机 App。电脑保持运行，手机或平板连入同一可信局域网，在「设置 → 手机与浏览器扩展访问」复制地址，用移动浏览器打开即可回看和触发部分任务。选择本地文件、录屏、修改密钥等操作留在电脑端。

> 局域网入口使用随机令牌和接口白名单，HTTP 传输没有 TLS 加密。请勿公开带令牌的地址，也不要把服务暴露到公网。

**什么内容适合导入？**

使用有权处理的本地素材、授权网盘文件和公开可访问的链接。请遵守版权和平台条款。第三方接口可能变化，不支持私密、付费墙或受数字版权保护的视频。

**能保留几种译文？**

每个项目支持原字幕和一份译文，可双语导出，暂不支持多语言字幕轨。

**总结会覆盖每一句吗？**

超长字幕在部分生成任务中会按时间抽样。引用校验也无法保证模型理解正确，重要结论请点击时间戳核对原片，联网答案请查阅原始来源。

## 工作原理与项目结构

桌面端和局域网网页共用同一套界面。两者通过不同入口调用电脑上的 Electron 主进程，由它读写项目、调度本机工具并连接已配置的服务。

```text
Electron 主进程 (main.cjs)
├── 桌面界面       ← preload.cjs
├── 本地 Web 服务  ← web.cjs
│   ├── 手机 / 平板浏览器 (bridge.js)
│   └── Chrome / Edge 扩展
├── 本地项目库与媒体文件
├── 媒体工具与 Python
└── 模型、搜索与投递服务
```

| 从哪里读代码 | 相关文件 |
| --- | --- |
| 界面与导航 | [index.html](index.html) · [router.js](router.js) · [renderer.js](renderer.js) · [ui/](ui/) · 共 23 个页面，含嵌入播放 |
| 主进程与访问权限 | [main.cjs](main.cjs) · [preload.cjs](preload.cjs) · [ipc/](ipc/) · [web-policy.cjs](web-policy.cjs) |
| 字幕与生成 | [studio.cjs](studio.cjs) · [transcribe.cjs](transcribe.cjs) · [content.cjs](content.cjs) · [agent.cjs](agent.cjs) |
| 检索与制作 | [search.cjs](search.cjs) · [structures/](structures/) · [exporters/](exporters/) · [production.cjs](production.cjs) |

播放时，区间索引按当前时间定位字幕。全库搜索用倒排索引找出包含关键词的字幕，再用 BM25 按相关性排序，索引按库版本缓存。仓库还提供手写的二叉堆、并查集、邻接表图、SimHash 局部敏感哈希（LSH）、多索引哈希（MIH）和时空索引实现。

[架构说明](docs/architecture.md) · [数据结构与基准](docs/data-structures.md) · [浏览器扩展源码](extension/)

## 开发与测试

安装依赖后，在仓库根目录按需运行：

```powershell
npm test                  # 运行 Node.js 自动化测试
npm run bench             # 比较数据结构性能
python tests/verify.py    # 完整桌面验证，需要真实 Windows 桌面
npm run package           # 打包 Windows x64 应用，输出到 build/
```

- **当前测试记录** · 共 708 项，707 通过，0 失败，1 项因 Windows 无法创建符号链接而跳过。
- **[Windows CI](.github/workflows/verify.yml)** · 安装 ffmpeg、ffprobe 和 PyMuPDF 后运行 `npm test`。完整桌面验证另行覆盖 Electron 交互、录屏和局域网 Web。
- **[提交前检查](.githooks/pre-commit)** · 运行 `git config core.hooksPath .githooks` 启用，对暂存内容检查敏感文件、疑似密钥和 JavaScript 语法。

## 贡献与支持

欢迎在 [Issues](https://github.com/dan-jun/pianke/issues) 报告问题、提出建议，或阅读[贡献指南](CONTRIBUTING.md)后提交 Pull Request。复现问题时请提供系统版本、操作步骤和脱敏后的报错。安全漏洞请按[安全政策](SECURITY.md)私下报告。

## 致谢

- 感谢 [BibiGPT](https://github.com/JimmyLv/BibiGPT-v1) 等同类产品带来的产品灵感；本项目未使用其代码或资源。
- 感谢 [KaTeX](https://katex.org/)、[jsMind](https://github.com/hizzgdev/jsmind)、[Mind Elixir](https://github.com/SSShooter/mind-elixir-core)、regenerator 与 Video Knowledge Studio 等开源项目。
- 感谢每一位贡献代码、测试、反馈和建议的朋友，以及在开发、测试和文档整理过程中提供帮助的 AI 工具（DeepSeek Harness、OpenAI Codex / GPT-6.3 Astra）。

[MIT 许可证](LICENSE) · [第三方组件与许可](THIRD_PARTY_NOTICES.md) · [行为准则](CODE_OF_CONDUCT.md) · [Star 历史](https://star-history.com/#dan-jun/pianke&Date)
