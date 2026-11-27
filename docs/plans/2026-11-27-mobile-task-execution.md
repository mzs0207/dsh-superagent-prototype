# 手机 App 任务执行面板实施计划

> 顺序在隔离 worktree 执行；使用 test-driven-development 和 single-flow-task-execution。仅操作隔离服务与数据。

**目标：** 在现有手机任务详情打开 Worker，会话顶部展示实时工单概况和最新已上报进度，并在任务详情重试或停止单个工单。

**约束：** 复用 Node HTTP 移动网关、DSH 工单引擎、原生 Android WebView；不新增依赖、入口、凭据、工单或全局操作。普通、主调度会话不显示工单概况。完整设计见同目录 `2026-11-27-mobile-task-execution-design.md`。

## 1. 网关与 Android 操作契约

- [x] 在 `tests/mobile.spec.ts` 用环回 upstream 验证任务详情只投影 `sessionId`、布尔 `actions` 及既有公开字段；验证 `POST /api/tickets/t1/{retry,stop}` 仅在已登录、同源、自定义请求标识、`application/json` 和空对象满足时转发。用拒绝的请求验证 upstream 未收到参数与管理路径。`ServerAddressTest.java` 验证同源两个工单 POST 允许，query、编码路径、其它主机与设置仍拒绝。先运行测试取得失败。
- [x] 在 `src/mobile/gateway.ts` 对这两条路径转发固定空对象，白名单投影成功回执或安全的错误提示。`ServerAddress.java` 同步 WebView 白名单；`apps/android/app/build.gradle` 升级到 `0.4.0`（versionCode 4）。
- [x] 移动网关、会话、核心工单和 HTTP 定向测试全部通过；用 JDK 17 编译 Android 全部源码和测试，10 项 JUnit 测试通过。

## 2. 页面与操作流程

- [x] 用隔离 Chromium 390px 视口和真实移动网关写临时流程冒烟：从任务列表进入详情并打开 Worker，验证标题、进度、状态及更新；切到普通会话检查不残留。验证空报告、断线过期、取消后无 POST、重试和停止后重读。先确认原页面无法进入该流程。
- [x] 在 `src/mobile/view.{html,js,css}` 升级既有页。用会话 SSE snapshot 的 `ticketId` 发 `GET /api/tickets/:id`；用现有读取周期约束并随会话生命周期取消。Worker 概况使用最近 `reports[0]` 和工单状态；不要把会话运行状态当工单状态。详情按 `actions` 控制二次确认与写入，失败保留提示，不自动重发。
- [x] 更新 `docs/009-mobile.md`，JavaScript 语法、类型检查、构建与 Chromium 冒烟通过。使用校验过的原生 SDK 36.0.0 工具生成 APK，校验版本、SDK 级别及签名证书；临时冒烟脚本已清除，未重启现用服务。
