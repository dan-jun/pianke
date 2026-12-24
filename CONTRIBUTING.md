# Contributing

感谢你愿意改进片刻。请先阅读以下约定。

## 开发环境

- Windows 10/11 x64（本项目尚未适配 macOS/Linux）
- Node.js 26+
- 运行 `npm install` 安装开发依赖
- 可选：ffmpeg/ffprobe、yt-dlp、Python 3.12+（用于转写、PDF、PPTX、视频制作）
- 可选：PyMuPDF（`python -m pip install pymupdf`，用于 PDF 相关测试）

## 常用命令

```powershell
npm test                  # Node 测试
node --check main.cjs     # 检查单个 JS 文件语法
python tests/verify.py    # 桌面 E2E / 录屏 / 手机 Web 完整门禁（需要桌面环境）
npm run package           # 打包到 build/
```

当前 `npm test` 为 695 项（1 项在 Windows 上因符号链接权限跳过）。新增功能请补相应测试；修复 bug 时优先写一个能复现问题的测试。

## 代码约定

- 主体是 CommonJS（`.cjs`）与浏览器脚本；修改涉及 `index.html`、`renderer.js`、`preload.cjs`、`main.cjs` 的契约时，注意保持现有元素 ID 与 IPC 通道兼容。
- 页面新增/修改请同时检查 `router.js`、`index.html`、侧栏与 `PAGE_LOADERS`，并更新 `tests/dom-ids.test.cjs`、`tests/wiring.test.cjs` 等结构测试。
- 字幕、内容处理等纯逻辑尽量放在不依赖 Electron 的模块里，方便测试。
- 运行到 UI 的改动需要真实的 Electron 验证，并在 PR 中说明验证方式；不要把 mock 结果当作 UI 已验收。
- 项目还未配置 ESLint/Prettier 或类型检查，提交前至少运行相关的 `node --test tests/<file>.test.cjs` 和 `node --check`。

## 安全与隐私

- 不要提交 API 密钥、Cookie、令牌、个人课程/视频数据、`runs/`、`build/`、`node_modules/` 或 `%APPDATA%\Pianke` 下的文件。
- 测试里使用占位密钥，例如 `sk-test` 风格；不要使用真实凭据。
- 调试日志、截图和提交信息不要包含用户字幕或账户信息。
- 发现凭据意外提交时，请立即在本地撤销/轮换，并联系维护者，不要在公开 Issue 中粘贴密钥。

## 提交 Pull Request

1. 从 `main` 新建分支，保持改动聚焦。
2. 补充或更新测试，并在本地运行 `npm test`。
3. 如涉及用户可见行为，更新 `README.md`、`docs/guide.md` 或相关文档。
4. 说明环境、验证命令、已知限制。

## 许可证

贡献的代码默认以 [MIT License](LICENSE) 提交。第三方组件请保留原许可证，并在 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 中登记。
