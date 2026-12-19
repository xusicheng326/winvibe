# WinVibe Agent Hub · Windows 灵动岛 AI Agent 控制台

Windows 桌面端专为 **Claude Code** 及各类 AI 编程 Agent 打造的原生悬浮“灵动岛”控制中心：屏幕顶栏一枚半透明胶囊，实时呈现多个终端会话的推理 / 执行工具 / 等待审批 / 完成 / 报错状态，并用全局快捷键与原生通知把审批与切回终端串成闭环。

---

## 一、功能概览

- **顶栏悬浮胶囊（灵动岛）**：始终置顶、透明无边框、Fluent 毛玻璃动效，微缩态仅占极小区域；展开后提供多标签面板。
- **动态鼠标穿透**：胶囊以外区域完全穿透，不遮挡下方窗口；移入交互区自动捕获鼠标。
- **多会话精准隔离**：以 `sessionId` 为唯一主键独立注册，同一 Agent 多开终端互不影响；同类多开会话按工作目录（`cwd`）区分，如 `Claude Code (frontend)` / `Claude Code (backend)`。
- **定向决策与 FIFO 审批队列**：多会话同时等待时顶栏多任务切换，高亮当前目标；`Alt+Y / Alt+N` 严格按先到先处理批准队首，无待处理会话时静默忽略，绝不盲目发键。
- **Hook 闭环直通**：来自 Hook 的审批通过本地 HTTP 协议直接回复终端决策，不注入控制台按键，避免输入缓冲区残留。
- **Claude Code 官方 Hooks 全生命周期接入**：`PreToolUse`（高危命令拦截）、`UserPromptSubmit`（实时推理感知）、`Stop`（完成捕获），支持安全备份与一键卸载。
- **主流 Agent 深度状态感知**：适配 Google Antigravity、OpenCode、Hermes Agent、Cursor、Claude Code。
- **Windows 原生 Toast 通知**：任务完成弹出系统通知，点击直达对应终端。
- **安全审计回溯**：记录每条拦截 / 放行 / 超时的 Bash 指令，支持一键清空。
- **全局快捷键**：`Alt+Y` 批准、`Alt+N` 拒绝/拦截、`Alt+V` / `Alt+Shift+V` 呼出 / 展开灵动岛。
- **系统托盘驻留**：显示 / 隐藏、免打扰（DND）、开机自启、重载、快捷操作。
- **单实例运行保护**：内置互斥锁与异常静默兜底，杜绝重复启动端口冲突。
- **一键切回终端（Jump-Back）**：点击卡片或通知直达 Windows Terminal / VS Code 对应窗口。

---

## 二、系统架构

Electron 三段式：**主进程（electron/）** + **preload 桥** + **渲染层（src/）**，配合本地 HTTP 控制中枢与各 Agent 适配器。

### 2.1 主进程 `electron/main.ts`
应用入口，负责装配各服务并建立“会话状态同步”闭环：
- 初始化 `WindowManager / SessionHub / HttpDaemon / TrayManager / ShortcutManager / ProcessWatcher` 及 `AuditService / TelemetryService / PlanService`。
- 创建各 Agent 适配器：`AntigravityAdapter / OpenCodeAdapter / HermesAdapter / CursorAdapter`。
- **先注册 `SessionHub.setCallbacks(...)`，再建窗口、`init()` 各适配器**，避免首次同步被丢弃；窗口 `did-finish-load` 时 `sessionHub.broadcastSessions()` 补发一次全量快照（绕过去重）。
- IPC 入口：`set-ignore-mouse-events`、`decision-response`、`focus-window`、`abort-session`、`get-active-plan`、`get-telemetry`、`get-active-agents` 等。

### 2.2 核心模块 `electron/core/`
| 模块 | 职责 |
| :--- | :--- |
| `WindowManager.ts` | 透明置顶无边框窗口；紧凑胶囊 / 展开面板切换、鼠标穿透、失焦收起、原生通知、`sendToRenderer`。 |
| `SessionHub.ts` | 会话状态中心（`Map<id, AgentInstance>`）：`upsertSession / removeSession / emitSessions / broadcastSessions`；FIFO 决策队列与目标会话。**推送层快照去重**（见第四节）。 |
| `TrayManager.ts` | 托盘图标与右键菜单（显示/隐藏、DND、自启、快捷操作），随会话变化刷新。 |
| `ShortcutManager.ts` | 全局快捷键 `Alt+Y / Alt+N / Alt+V` 注册与分发。 |
| `ProcessWatcher.ts` | 轻量进程感知：绑定会话 PID、清理已退出进程的会话。 |
| `Win32Bridge.ts` | 原生能力：窗口聚焦、按键注入（仅在无 Hook 回调时兜底）。 |
| `HttpDaemon.ts` | 本地控制中枢（`127.0.0.1:18989`，随机 token 鉴权）：接收 Hook / CLI 的审批与状态上报，返回决策；端口占用自动 +1 兜底。 |

### 2.3 会话注册表 `electron/sessionRegistry.ts`
以 `sessionId` 为唯一主键的独立会话注册表（来源 `hook | log | process`），供 Hook 流程与会话同步使用；提供 `upsert / list / remove / markDeadByPid / onChange`，按值合并字段并广播变更。

### 2.4 Agent 适配器 `electron/adapters/`
统一接口 `AgentAdapter`（`electron/adapters/types.ts` 定义 `AgentInstance / AgentStatus / DecisionPayload`），各适配器把对应 Agent 的日志 / 进程 / Hook 解析为统一的 `AgentInstance` 写入 `SessionHub`：
- `AntigravityAdapter.ts`、`OpenCodeAdapter.ts`、`HermesAdapter.ts`、`CursorAdapter.ts`。

### 2.5 服务 `electron/services/`
`AuditService`（审计历史）、`TelemetryService`（Token / 用量遥测）、`PlanService`（任务计划读取）。

### 2.6 preload 桥 `electron/preload.ts` / `preload.cjs`
通过 `contextBridge` 暴露 `window.winvibe`：事件订阅（`onActiveAgentsSync`、`onDecisionRequest`、`onDecisionResolved` 等）、`invoke`（`getActivePlan`、`getTelemetry`、`getAuditHistory`、`getActiveAgents`）、`send`（决策、窗口控制等）。

### 2.7 渲染层 `src/`（React 19 + framer-motion + Tailwind）
- `App.tsx`：订阅会话 / 决策 / 审计 / 遥测推送；挂载时拉取 `getActivePlan / getTelemetry / getAuditHistory / getActiveAgents` 初始化。
- 组件：`island/IslandPill`（灵动岛胶囊）、`island/AuraGlow`（流光）、`decision/DecisionDrawer`（审批面板）、`deck/CommandDeck`（会话列表）、`audit/AuditHistoryTab`、`telemetry/RateLimitRadar`。

### 2.8 状态同步数据流
```
适配器 / Hook ──> SessionHub.upsertSession
                        │
                        ▼
                 emitSessions（快照去重）
                        │  仅当可展示字段变化
                        ▼
      main 回调：sendToRenderer('active-agents-sync', sessions)
                  + trayManager.updateMenu() + 完成通知
                        │
                        ▼
                渲染层 setAgents(...) 整表刷新
```
- **初次 / 重载**：`App.tsx` 挂载拉取 `get-active-agents`（绕过去重）+ 主进程 `did-finish-load → broadcastSessions()` 补发全量。

---

## 三、启动方式

### 3.1 一键启动（推荐）
双击根目录 `start.bat`，按以下优先级启动（`start.bat:10-22`）：
1. `release\win-unpacked\WinVibe.exe`（原生解包，秒开）；
2. 便携单文件 `WinVibe.exe`；
3. 兜底 `npm start`（源码启动，**要求 `dist/` 已存在**）。

> ⚠️ 注意：`npm start` 只编译主进程（`tsc -p tsconfig.electron.json`）并拷贝 preload，**不会执行 `vite build`、不生成 `dist/`**；而 `WindowManager` 生产模式加载 `dist/index.html`。因此源码启动前必须先 `npm run build`，否则窗口空白。

### 3.2 源码开发启动（热更新）
```powershell
npm install
npm run dev      # concurrently: vite 开发服务器 + electron --dev（加载 http://localhost:5173）
```

### 3.3 源码生产启动（需先构建前端）
```powershell
npm install
npm run build    # 生成 dist/ 与 dist-electron/
npm start        # 或直接双击 start.bat（无 exe 时走此兜底）
```

### 3.4 打包发布
```powershell
npm run package       # 生成 release/win-unpacked（目录）
npm run package:exe   # 生成 release 下的 portable 单文件
```

---

## 四、本次性能优化特性（PR #1，已合入 `main`）

针对 **OpenCode 适配器 400ms 高频心跳的空转开销** 与 **会话状态未变也全量重推 IPC / 整表重渲染** 两项头号瓶颈，做了最小化改动：

1. **心跳签名门控 + 空跑零 IO（`OpenCodeAdapter.ts`）**
   - `computeSignature()` 用**一次** `statSync(..., { throwIfNoEntry: false })` 计算 `opencode.log / opencode.db / -wal / -shm` 的 `exists + mtimeMs + size` 联合签名（含 WAL/SHM；日志截断用 `!==` 容忍），同 tick 透传、消除重复 stat。
   - 签名未变 → `handleUnchanged()` 仅做**纯内存时间收敛**（45s `running→completed`、300s stale 清理、1.5s 阻尼），**零 SQLite 打开、零日志读取、零重复 upsert / 遥测**。
   - 深扫（`DatabaseSync` + 最多 64KB 日志尾部）仅在签名变化时执行；`DatabaseSync` 与日志 fd 均 `try/finally` 关闭；`init()` 防重入先释放旧 watcher / interval。
2. **SQLite 读取失败退避（M1）**：双层 `catch` 区分 `require('node:sqlite')` 永久降级（不计为可重试失败，避免每 1s 深扫破坏空闲零 IO）与 `DatabaseSync` 打开 / 查询异常（`dbReadFailed` → **不提交签名**、置 1s 退避、日志结果照常发布）；签名 / 缓存提交移到 `publish()` 之后。
3. **会话推送快照去重（`SessionHub.emitSessions`）**：`snapshotKey()` 按值序列化可展示字段（含 `metrics` 与顺序，**排除随 mtime 变化的 `startTime`**），未变化则不触发回调 → `active-agents-sync` / 托盘刷新 / 整表重渲染均归零；`previousStatuses` 随会话删除清理。
4. **初始快照入口（M2）**：新增 `get-active-agents` IPC（`main.ts` / `preload.ts` / `preload.cjs` / `vite-env.d.ts`），渲染层挂载拉取并加 `cancelled` + `hasReceivedSync` 守卫；主进程 `setCallbacks` 提前注册、`did-finish-load → broadcastSessions()` 绕过去重补发全量，避免窗口重载 / 冷启动空白。

**实测效果**（可复现 Node 打点，模拟流式写入但不改变状态 / 消息，60 tick）：
- 旧代码：推送 `active-agents-sync` **60/60** 次（并刷托盘、整表重渲染）；
- 新代码：**0/60** 次；真实状态变化时新旧都**精确推 1 次**。
- 空闲 tick 两边均 0 推送；常驻 RAM 基本持平（旧 ~542MB / 新 ~526MB，差异在噪声内）——**省下的是 CPU / GC 与重渲染抖动，不是常驻内存**。

---

## 五、构建与测试

```powershell
npm install
npm run build   # 渲染层 tsc 类型检查 + vite 打包(dist/) + 主进程 tsc(dist-electron/) + 拷贝 preload
npm test        # 编译主进程后运行 node:test 单测（sessionRegistry / SessionHub / OASP / adapters）
```

单测覆盖：会话注册与合并、SessionHub 状态机与 FIFO 队列、本地 HTTP 守护端点与鉴权、Antigravity / OpenCode 状态识别（含阻尼与目录感知）。

---

## 六、Agent 接入

| Agent | 接入方式 | 状态感知 |
| :--- | :--- | :--- |
| **Claude Code** | `node scripts/install-claude-hook.js` 注册 Hooks 后终端运行 `claude` | Hook 阻塞审批 + 协议上报 |
| **Google Antigravity** | 终端运行 `agy` | 日志深度嗅探 + 进程感知 |
| **OpenCode** | 终端运行 `opencode` | `opencode.log` 运行特征解析 |
| **Hermes Agent** | 终端运行 `hermes` / `hermes-agent` | `agent.log` 推理与工具调用解析 |

卸载 Claude Code Hooks：`node scripts/install-claude-hook.js --uninstall`（自动备份并保留用户原有配置）。

---

## 七、项目结构

```
D:\vibe\agent
├─ electron/                 # 主进程
│  ├─ main.ts                # 入口：装配服务/适配器、会话同步闭环
│  ├─ preload.ts / .cjs      # contextBridge → window.winvibe
│  ├─ sessionRegistry.ts     # sessionId 主键会话注册表
│  ├─ core/                  # WindowManager / SessionHub / TrayManager / ShortcutManager
│  │                         #   ProcessWatcher / Win32Bridge / HttpDaemon
│  ├─ adapters/              # Antigravity / OpenCode / Hermes / Cursor + types
│  └─ services/              # Audit / Telemetry / Plan
├─ src/                      # 渲染层（React 19 + framer-motion + Tailwind）
│  ├─ App.tsx
│  ├─ components/            # island / decision / deck / audit / telemetry
│  └─ utils/
├─ scripts/                  # 启动器、Hook 安装、SDK 等
├─ docs/AUDIT.md             # 架构演进与状态数据流审计
├─ start.bat / start.ps1     # 一键启动
├─ package.json
└─ README.md
```

---

## 八、已知遗留项（未在本批处理，供后续）

- `main.ts` 的 `setupIpcHandlers()` 仍在 `createWindow()` 之后，极快挂载时 `get-active-agents` 可能静默失败一次（由 `did-finish-load → broadcastSessions()` 补齐）。
- `OpenCodeAdapter` 的 `require('node:sqlite')` 在 ESM + Electron 34 下**实际运行态未实测**（当前已避免退避重试循环，建议后续核实；如不可用则 db 元数据走日志降级）。
- 深扫时 `recordSessionTokens` 仍为 `+=` 累加，`node:sqlite` 生效后可能双计。
- 签名未含 `ino` / `ctimeMs`；日志与库双文件消失时未清理残余 `lastEmitted*` / 阻尼计时器；`init()` 防重入未清 `refreshTimeout` / `dampingTimer`。
- 单测 `adapters.test.ts` 未覆盖真实 WAL / SQLite 锁冲突重试。
- `preload.ts` 与实际运行的 `preload.cjs` 存在轻微漂移。
- **嫌疑 #2 未处理**：`WindowManager` 的 `backgroundThrottling:false` + `AuraGlow` 无限循环动画，窗口隐藏时渲染进程仍满帧运行（本批只做嫌疑 #1，后续可单独优化）。

---

## 九、相关文档
- 架构演进与状态数据流审计：[docs/AUDIT.md](docs/AUDIT.md)
- 迭代与规划记录：`PROJECT_PLAN.md`、`VIBE_ISLAND_UPGRADE_PLAN.md`

*Created & Maintained by Vibe Coding in `D:\vibe\agent`*
