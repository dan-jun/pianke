---
name: pianke-local
description: 通过本机回环 CLI 或 MCP 操控运行中的「片刻 Pianke」桌面端：导入 B 站/YouTube 视频、生成 AI 总结、混合语义检索本地字幕库、跨项目 RAG 问答与导出 Markdown 笔记。
---

# 片刻 Pianke Agent Skill

本 Skill 允许 AI Agent 安全调用用户本机运行的「片刻 Pianke」桌面端。所有调用均走本机回环服务（`http://127.0.0.1:7621`），携带随机访问令牌 `X-Pianke-Token`，并严格遵守 `web-policy.cjs` 通道白名单，不暴露公网，不接触原生系统弹窗或密钥写入接口。

## 前置条件

1. 在 Windows 本机启动片刻桌面端（`Pianke.exe` 或 `npm start`）。
2. 如需显式传递令牌，在片刻桌面端打开 **「设置 → 手机与浏览器扩展访问」** 复制本机地址（形如 `http://127.0.0.1:7621/?t=...`），设置环境变量 `PIANKE_URL` 或 `PIANKE_TOKEN`；未设置时 CLI / MCP 会自动读取本机 `%APPDATA%\Pianke\lan-token.json`。

## 方式一：本地 CLI 调用

```powershell
# 1. 检查桌面端与模型状态
node cli/pianke-cli.cjs status

# 2. 列出本地项目库
node cli/pianke-cli.cjs list

# 3. 从 B 站 / YouTube 极速导入字幕
node cli/pianke-cli.cjs import "https://www.bilibili.com/video/BV1xx411c7mD" --subs-only

# 4. 为项目生成总结
node cli/pianke-cli.cjs summarize <projectId> --prompt "提炼核心公式与结论"

# 5. 全库混合语义 + BM25 检索
node cli/pianke-cli.cjs search "反向传播梯度消失" --mode hybrid --limit 10

# 6. 围绕单个项目提问
node cli/pianke-cli.cjs ask <projectId> "这段视频是如何推导注意力缩放因子的？"

# 7. 导出组合 Markdown 笔记
node cli/pianke-cli.cjs export <projectId> --out ./notes/lecture.md
```

## 方式二：MCP Server 接入（Claude Desktop / Codex / Antigravity / Cursor）

在支持 stdio MCP 的客户端配置文件中加入：

```json
{
  "mcpServers": {
    "pianke": {
      "command": "node",
      "args": ["<pianke仓库路径>/cli/pianke-mcp.cjs"],
      "env": {
        "PIANKE_URL": "http://127.0.0.1:7621/?t=<从片刻设置复制的令牌>"
      }
    }
  }
}
```

### 已暴露的 MCP 工具

- `pianke_list_projects`：列出项目库与字幕/总结状态
- `pianke_import_url`：导入 B 站 / YouTube / 播客链接
- `pianke_summarize_project`：为指定项目生成 AI 总结
- `pianke_ask_project`：围绕单项目字幕问答（返回时间引用）
- `pianke_search_library`：全库 BM25 / 语义 / 混合检索（返回时间戳与项目来源）
- `pianke_ask_library`：跨多项目 RAG 联合问答
- `pianke_export_markdown`：组合导出 Markdown 笔记
