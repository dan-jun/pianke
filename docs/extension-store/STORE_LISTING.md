# 片刻浏览器助手（Chrome Web Store / Microsoft Edge Add-ons 上架材料包）

> 说明：浏览器商店上架需要开发者本人账号提交审核。本文件与构建脚本生成的 `build/pianke-extension-0.2.0.zip` 已按 Chrome Web Store 与 Microsoft Edge Add-ons 规范整理完备，可直接复用填写。

---

## 1. 基本信息（Store Listing）

- **扩展名称（中文）**：片刻 · 视频笔记与字幕助手
- **Extension Name (English)**: Pianke — Local Video Notes & Subtitle Companion
- **版本**：`0.2.0`（Manifest V3）
- **分类（Category）**：Productivity（效率工具）
- **语言**：简体中文（主）、English（副）
- **主页（Homepage URL）**：`https://github.com/dan-jun/pianke`
- **支持页（Support URL）**：`https://github.com/dan-jun/pianke/issues`
- **隐私政策链接（Privacy Policy URL）**：`https://github.com/dan-jun/pianke/blob/main/docs/privacy.md`

### 简短描述（Short Description，≤ 132 字符）

- **中文**：配合片刻桌面端使用：B 站 / YouTube 页内悬浮总结、多 P 与收藏夹批量挑选、专注模式跟随字幕，以及已登录网页正文一键入库。
- **English**: Companion for Pianke desktop: floating video summarizer on Bilibili & YouTube, multi-part/favorites batch import, focus-mode synced captions, and local-first notes.

### 详细描述（Detailed Description）

```text
「片刻 · 浏览器助手」是本地优先 Windows 视频学习工作台「片刻 Pianke」（MIT 开源）的配套扩展。所有数据直接通过本机 127.0.0.1 回环接口（带随机访问令牌校验）发往你电脑上运行的片刻桌面端，无第三方云账号、无广告、无行为遥测。

核心功能：
1. B 站 / YouTube 页内自动悬浮助手
   - 打开 B 站视频页、合集页或 YouTube 视频页，右下角自动出现「片刻总结」悬浮球；
   - 一键秒拉字幕并生成带可点击 [MM:SS] 时间戳的 AI 总结，点击时间戳直接跳转页面播放器进度。

2. 专注模式（左视频 · 右字幕/总结）
   - 点击悬浮面板顶部的「专注」，切入右侧固定阅读栏；
   - 支持「AI 总结」与「跟随字幕」双标签，字幕随播放进度自动高亮滚动，点击任意一句立即跳回对应画面。

3. B 站多 P / 合集与收藏夹批量挑选
   - 在多 P 或合集页面自动探测分集目录与总集数，支持全选、反选或逐集勾选后批量导入或总结；
   - 在 B 站视频页/收藏夹页可读取个人收藏夹并按关键词筛选，挑选想看的视频批量送入片刻。

4. 已登录网页与播客导入
   - 在侧边栏一键导入小宇宙等播客单集、批量粘贴多个视频链接；
   - 在微信公众号、知乎、飞书文档、Substack 等需登录页面直接提取当前正文推送至片刻桌面端。

使用前提：
- 需在 Windows 电脑安装并运行「片刻 Pianke」桌面端；
- 在桌面端「设置 → 手机与浏览器扩展访问」复制本机连接地址（形如 http://127.0.0.1:7621/?t=...），粘贴到扩展即可完成鉴权连接。
```

---

## 2. 单一用途声明与权限审核说明（Chrome Web Store Privacy Practices）

### Single Purpose Description（单一用途说明）

> Send the active browser tab's video URL, multi-part playlist, Bilibili favorites selection, or readable article text to the user's locally running Pianke desktop application (`127.0.0.1`) for subtitle editing, timestamped note-taking, and AI summarization, and display synced summaries/subtitles alongside the video player.

### Permission Justifications（逐项权限依据）

| 权限 / Host Permission | 使用范围与必要性说明 |
| --- | --- |
| `sidePanel` | 在浏览器右侧边栏提供扩展主面板，用于管理连接状态、批量粘贴链接、读取 B 站收藏夹与导入已登录网页正文。 |
| `activeTab` | 仅在用户主动点击扩展操作按钮时读取当前标签页的 URL 与标题，用于判断当前页类型（视频/播客/文章）及发起导入。 |
| `scripting` | 仅在用户主动触发以下动作时向当前标签页注入一次性脚本：(1) 点击时间戳跳转 `<video>` 进度；(2) 在需登录文章页提取正文 DOM；(3) 在用户主动点击「读取收藏夹」时于当前 B 站标签页读取收藏夹目录或页面卡片。 |
| `storage` | 在 `chrome.storage.local` 仅保存用户手动填写的片刻本机连接地址与端口号，方便在悬浮窗与侧边栏之间同步连接配置。 |
| `http://127.0.0.1/*`、`http://localhost/*` | 仅用于与用户本机运行的片刻桌面端 HTTP + SSE 服务通信（以及可选探测本机回环 Ollama / llama.cpp 模型列表）；扩展后台代理严格拦截一切非回环地址请求。 |
| Content Script (`bilibili.com/video/*`, `bilibili.com/list/*`, `youtube.com/watch*`) | 仅在 B 站与 YouTube 视频播放页挂载 Shadow DOM 隔离的悬浮助手与专注模式阅读栏，不修改其他站点。 |

### Data Use Certification（数据使用声明）

- **Does this extension collect or transmit user data to developer servers?** **No.**
- 扩展不内置任何遥测、分析 SDK 或开发者服务器；所有数据仅发往用户本机 `127.0.0.1` 的片刻桌面端进程。
- 不收集或出售任何浏览历史、Cookie、健康/财务信息。

---

## 3. 图标与商店截图清单

### 已就绪资产

- 扩展图标（已包含在 `extension/icons/` 与上架 zip 中）：
  - `extension/icons/icon16.png`（16×16）
  - `extension/icons/icon48.png`（48×48）
  - `extension/icons/icon128.png`（128×128，可同时用作商店图标）
- 上传安装包：`build/pianke-extension-0.2.0.zip`（仅含 MV3 运行时文件，已剔除 README 与开发文件）

### 商店截图要求（1280×800 或 640×400 PNG/JPEG，24-bit 无透明通道）

上架前建议准备 3–5 张无个人账号/密钥/Cookie 的清晰截图：
1. **主图（1280×800）**：B 站视频页打开「专注模式」（左侧视频、右侧带可点击 `[MM:SS]` 时间戳的 AI 总结 / 跟随字幕）。
2. **多 P / 合集选集图（1280×800）**：B 站多 P 课程页展开「📚 选集批量」，展示分集勾选与批量总结标签页。
3. **收藏夹挑选与侧边栏图（1280×800）**：Chrome/Edge 侧边栏展示「B 站收藏夹挑选」筛选或「批量粘贴链接」+ 实时 SSE 进度条。
4. **片刻桌面端联动图（1280×800）**：复用项目真实界面截图 `docs/screenshots/workspace.png` 与 `docs/screenshots/subtitle-studio.png`（裁剪/缩放至 1280×800）。
5. **小型宣传图（440×280）**：Chrome Web Store 推荐尺寸，使用片刻图标 + 标语合成。

---

## 4. 打包与人工提交流程

1. 运行仓库打包验证（已生成 `build/pianke-extension-0.2.0.zip`）；
2. 登录 [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) 或 [Microsoft Edge Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/)；
3. 上传 `build/pianke-extension-0.2.0.zip`；
4. 按上方第 1、2 节内容填入名称、简介、单一用途说明、权限理由与隐私政策链接；
5. 上传第 3 节准备好的 1280×800 截图后提交审核。
