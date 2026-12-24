# 页面与路由约定

左栏条目切换的是**中间工作区**（`#page-host`），不是弹对话框。这份文档说明约定，新增页面照此办理。

## 地址形式

```
#/<页面>              例：#/library
#/<页面>/<id>         例：#/content/demo
#/<页面>/<id>?k=v     例：#/embed/demo?start=12&end=30&loop=1
```

- `#/` 与空地址都落到 `content`（项目工作区）。
- 未登记的页面名回落到 `content`，**并且不携带陌生 id**，避免误选项目。
- 地址不符合规范时会被 `history.replaceState` 改写成规范形式，链接可以直接分享。

## 页面清单

| 页面 | 地址 | 状态 |
|---|---|---|
| 项目工作区 | `#/content/:id` | 已实现（原有工作区） |
| 概览 | `#/home` | 已实现 |
| 新建导入 | `#/new` | 已实现 |
| 内容库 | `#/library` | 已实现 |
| 网页总结 | `#/webpage` | 已实现 |
| 文字润色 | `#/polish` | 已实现 |
| 照片故事 | `#/photostory` | 已实现 |
| 总结记录 | `#/history` | 已实现 |
| 产出物库 | `#/outputs` | 已实现 |
| 合集管理 | `#/collections` | 已实现 |
| 标签管理 | `#/tags` | 已实现 |
| 字幕工作室 | `#/studio` | 已实现 |
| 全库检索 | `#/search` | 已实现 |
| 频道订阅 | `#/channels` | 已实现 |
| 文件夹监控 | `#/folder` | 已实现 |
| 录音与录屏 | `#/record` | 已实现 |
| 提示词 | `#/market` | 已实现 |
| 设置 | `#/settings` | 已实现 |
| 用量 | `#/usage` | 已实现 |
| 环境自检 | `#/integration` | 已实现 |
| 嵌入播放 | `#/embed/:id` | 已实现 |
| 批量总结 | `#/batch` | 已实现 |
| 订阅动态 | `#/feed` | 已实现 |

## 新增一个页面

1. `router.js` 的 `PAGES` 加一条 `键: { label }`（键同时是地址段和容器 id 后缀）。
2. `index.html` 的 `#page-host` 里加 `<section id="page-<键>" class="page" data-page="<键>" hidden>`，结构固定为
   `<header class="page-header">` + `<div class="page-body">`。
3. 侧栏入口加 `data-route="<键>"`，`mountPage` 会自动做高亮与 `aria-current`。
4. 需要拉数据时在 `renderer.js` 的 `PAGE_LOADERS` 里注册加载器，加载器接收 `route`，可以读 `route.id` 与 `route.query`。

## 三条不能破的约束

1. **渲染函数不跳转。** `renderXxx()` 只画界面；`openXxx()` 才是「跳过去 + 画」。原因是同 hash 导航会重新 emit，渲染函数里再跳转就会自我循环。
2. **元素 id 不改名。** 迁移页面时只换外壳（`<dialog>` → `<section class="page">`），id 全部保留，测试和事件绑定才不会断。
3. **非工作区页面隐藏右栏。** `mountPage` 会给 `body` 加 `paged` 类，CSS 据此收起 `#assistant-drawer` 并把 `.shell` 收成两栏；沉浸布局（`body.immersive`）优先级更高。

## 相关测试

- `tests/router.test.cjs`：地址解析纯函数（不碰 DOM）。
- `tests/desktop.cjs` 的 `pageChecks`：逐页进入、关键元素存在、左栏高亮、未知地址回落。
