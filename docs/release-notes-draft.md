# 片刻 Pianke v0.2.0 — Windows 预编译包发布说明

> 版本号：`v0.2.0`（保留原 `v0.1.0` tag 不变）。

## 交付附件与校验和（SHA-256）

| 文件 | 大小 | SHA-256 | 说明 |
| --- | ---: | --- | --- |
| `Pianke-0.2.0-win32-x64.zip` | 152.8 MB（160,264,845 字节） | `fd1f844e0aa426a3abe6cf3e54614b9c16540e04cf9a3a90d99318a156592b23` | Windows 10/11 x64 免安装绿色预编译包（由干净开源仓库构建，Electron 44.13.3） |
| `pianke-extension-0.2.0.zip` | 35.8 KB（36,624 字节） | `4e7b9d1bb49e52aee8439a29cb9931628d07af89193f96f2145c125a1f08995f` | Chrome / Edge MV3 浏览器助手扩展包（可直接解压加载或用于商店审核上传） |
| `SHA256SUMS.txt` | — | — | 上述附件的 SHA-256 校验清单 |

验证校验和（PowerShell）：

```powershell
Get-FileHash .\Pianke-0.2.0-win32-x64.zip -Algorithm SHA256
```

## 系统要求

- **操作系统**：Windows 10 / Windows 11（64 位 x64）
- **无需 Node.js / Git**：解压即可直接运行 `Pianke.exe`
- **本地存储**：项目、字幕与加密密钥默认保存在 `%APPDATA%\Pianke`；无云端账号，无遥测

## 安装与首次上手步骤

1. 下载 `Pianke-0.2.0-win32-x64.zip` 并解压到任意可写目录（例如 `D:\Apps\Pianke-win32-x64`，避免直接放进需要管理员权限的 `C:\Program Files`）。
2. 如之前开过旧版本，先完全退出旧进程（含托盘），再双击运行 `Pianke.exe`。
3. 首次启动会弹出非阻塞的**「首次引导」**提示条，按 4 步引导完成：
   - **步骤 1 · 环境自检**：一次性检测 8 项本机外部依赖（`ffmpeg`、`ffprobe`、`yt-dlp`、`Python`、`faster-whisper + zhconv`、`PyMuPDF`、`python-pptx`、视频制作环境），缺失项附一键复制安装命令与自定义环境变量提示；
   - **步骤 2 · 模型配置与连接测试（可跳过）**：支持文本模型与视觉模型分别点击「测试连接」实测连通性（不暴露已保存密钥）；不填密钥也可直接体验本地播放、字幕校对、检索与导出；
   - **步骤 3 · 体验内置示例或导入本地视频**：点击「打开内置示例项目」即可零配置体验时间戳回跳、字幕工作室与全库搜索；
   - **步骤 4 · 连接 Chrome / Edge 浏览器插件**：在「设置 → 手机与浏览器扩展访问」复制本机地址，加载扩展后即可在 B 站 / YouTube 页内悬浮总结。

## 可选外部依赖说明（本包未捆绑）

为保持压缩包体积合理并遵守各外部工具的许可证与分发条款，以下外部工具**未内置在预编译包中**，请按实际需要自行安装（未安装仅影响对应功能，其他功能正常可用）：

| 外部工具 | 对应功能 | Windows 快速安装方式 | 自定义路径环境变量 |
| --- | --- | --- | --- |
| `ffmpeg` + `ffprobe` | 截图、抽关键帧、视频片段、提取 M4A、字幕烧录 | `winget install Gyan.FFmpeg` | `PIANKE_FFMPEG` / `PIANKE_FFPROBE` |
| `yt-dlp` | 在线链接导入（B 站、YouTube 等公开视频） | `winget install yt-dlp.yt-dlp` | `PIANKE_YTDLP` |
| Python 3.12+ & `faster-whisper zhconv` | 本机离线语音转字幕 | `pip install faster-whisper zhconv` | `PIANKE_PYTHON` |
| `PyMuPDF` | 导入 PDF / 学术论文提取文本 | `pip install pymupdf` | `PIANKE_PDF_PYTHON` |
| `python-pptx` | 导出 `.pptx` 演示课件 | `pip install python-pptx` | `PIANKE_PPTX_PYTHON` |
| 视频制作环境（`%LOCALAPPDATA%\Pianke\production-python`） | 讲解脚本分镜与视频渲染 | 参见 `docs/guide.md#外部依赖` | — |

## 本次主要更新亮点

- **引导式首次上手与 8 项环境自检**：新增非阻塞首次引导条与 4 步向导，扩展至 8 项外部工具探测，支持复制安装命令与自定义环境变量。
- **文本 / 视觉模型分离「测试连接」与常用 AI 平台预设**：支持对文本模型和视觉模型（1×1 测试图多模态实测）分别验证连通性，内置硅基流动、智谱 GLM、阿里百炼、火山方舟、OpenRouter 及本地 Ollama / llama.cpp / vLLM / LM Studio 预设，严格保护已保存密钥不泄漏。
- **Chrome / Edge 浏览器助手升级**：新增页内「专注模式」（左侧视频 + 右侧 AI 总结/跟随滚动字幕，点句跳转）、「B 站收藏夹挑选」批量导入/总结、连接与模型就绪测试，以及完整的商店上架说明材料（`docs/extension-store/STORE_LISTING.md`）。
- **本地 CLI + 零依赖 MCP Server + Agent Skill**：新增 `cli/pianke-cli.cjs` 与 `cli/pianke-mcp.cjs`（`docs/agent-skill/SKILL.md`），严格复用本机 `127.0.0.1` 回环服务、随机令牌与 `web-policy.cjs` 白名单。
- **知识库混合检索与跨项目 RAG**：全库检索新增 BM25 / 关键词+本地语义融合 / SimHash LSH 语义模式与「跨库提问」入口；大型多项目问答自动走 RAG 召回并保留精准时间戳来源。
- **VLM 图文笔记增强**：配置视觉模型时自动为关键帧补充画面要点图注并交错写入 Markdown/HTML，无视觉模型时优雅降级。
- **笔记与学习卡版本历史**：重新生成前自动保存旧版本，支持列表查看、行级差异对比与无损恢复（兼容旧版 `library.json`）。
- **字幕质量体检与术语一致续译**：字幕工作室新增「质量体检」（重叠、时长、行宽、缺译文、术语不一致检查），翻译支持术语表注入与长任务暂停/断点续译。

## 已知限制

- 仅支持 **Windows 10/11 x64**（暂未提供 macOS / Linux 预编译包）。
- Windows SmartScreen 首次运行未签名开源二进制时可能提示「Windows 已保护你的电脑」，点击「更多信息 → 仍要运行」即可，或对比上方 SHA-256 / 自行源码构建验证。
- 局域网手机访问使用明文 HTTP + 随机令牌，仅建议在家庭/个人可信局域网内使用，请勿暴露到公网。
- 第三方视频站点与网盘接口可能随上游策略变化；不支持私密、付费墙或受 DRM 保护的视频。
