# @sidleo3/dsh-plugins-plus

一个 DSH bundle，内含**多个可单独开关的组件**：既有按 **agent 预设**替代内置插件的组件，也有三个全局配套功能。配置页在 **DSH 设置**里。

| 组件（Loader 行 id） | 替代的内置行 | 作用 |
|---|---|---|
| `dsh-plugins-plus` | — | 核心行：唯一持有配置 schema、接管引擎、只读状态接口 |
| `agent-instructions-plus` | `agent-instructions` | AGENTS.md 注入：四层扫描（cwd / 项目 / 逐级上级 / 全局）+ 可编辑文件名与预算 |
| `skill-filesystem-plus` | `skill-filesystem` | 技能发现（全局增量）：内置保留并优先，只补内置未覆盖的根（可编辑上级目录名），无需选择预设 |
| `notify-plus` | —（全局） | 系统通知：一轮对话结束、模型要求你回答、工具调用等你确认时发通知；页面开着时可点击跳回对应会话，无页面订阅时退回系统命令；手机端（iOS 16.4+ 主屏幕 Web App、Android Chrome）可用 Web Push 在锁屏/后台收到通知 |
| `browser-cookie-plus` | —（全局） | 把本机 Chrome / Edge 的登录 Cookie 通过本机 CDP 调试桥写入 DSH 内置浏览器；在「设置 → 浏览器 Cookie 同步」配置来源、共享范围、查看桥接状态并手动同步/注入 |
| `session-file-copy-plus` | —（全局） | 仅桌面端：在会话文件链接右键或交付文件卡片点复制按钮，把文件本体放进系统剪贴板 |

替代内置插件的组件行遵循**官方行 id + `-plus`**；三个全局功能按功能名加 `-plus`。以后新增组件 = 加一个 `exports`、加一行 `cordis.patch.yml`、加一处 schema、加一处 UI，无需新包、无需再装。

---

## 安装

```bash
# npm（推荐）
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus

# 本地 checkout（开发）
dsh plugin --profile <profile> add link:/path/to/dsh-plugins-plus
```

装完**重启 DSH**。安装本身零改动：六个行里只有核心行默认开启，五个组件行默认 `disabled: true`。

> 桌面 App 的 `desktop` profile 由 Electron 独占管理：用其他 `dsh` CLI 执行 `dsh plugin --profile desktop …` 会被拒绝。请用 App 自带的 CLI 或 App 的插件管理界面，安装/替换后重启 App，让 Host 半边加载新代码。

## 启用组件（按需）

侧栏「插件」页 → `DSH Plugins Plus` 卡片 → 打开要用的组件行开关。组件的启用状态就是那一行的开关：

- 打开 `skill-filesystem-plus` → 组件行直接向全局技能注册表注册 provider，**所有预设与所有会话**都使用本插件的技能根；不动任何预设（早期版本插在预设里的行会被引擎清掉）。内置 `skill-filesystem` 继续负责它的标准根，同名技能仍由内置优先；
- 关掉它 → provider 卸载，技能目录回到内置；预设组合不发生变化。
- 打开 `notify-plus` → Host 开始监听会话结束、提问、审批事件并开启 WebSocket 通道；浏览器半在组件行挂载期间连接通道并弹可点击的页面通知。没有页面订阅时退回 `osascript` / `notify-send`。手机端（iOS 16.4+ 主屏幕 Web App、Android Chrome）在授权后会单独订阅 Web Push：Host 用 VAPID 签名并经推送服务下发，页面挂起或锁屏时由 Service Worker 调 `showNotification()` 弹系统通知，点击回到对应会话。发送前 Host 会经通知 WebSocket 向所有已连接的页面（手机或电脑，未授权通知的页面也会连接并应答）询问「当前焦点会话」：只要有任一页面在前台且正看着该会话，这次通知就跳过 Web Push 与系统命令兜底（不在 Service Worker 里静默丢弃，避免 iOS 撤销订阅）。如果宿主端屏幕处于解锁状态，并且宿主这边有可用的桌面通知通道（可弹通知的电脑页面，或 `osascript` / `notify-send` 兜底），Host 还会跳过推给手机的 Web Push；宿主锁屏或探测不到锁屏状态时照常推送，避免人不在电脑前漏提醒。若会话存在处于 active 且 armed 状态的目标（goal），说明 agent 会自动继续下一轮，此时 `turn/end` 不发送「会话完成」通知。
- 打开 `browser-cookie-plus` → 开始读取 Cookie、自动注入循环、注册 `browser_plus` agent 工具与 `/api/dsh-plugins-plus/browser/{state,action}`；设置里同时出现「浏览器 Cookie 同步」分区。为桥接而**自动重启 App 默认关闭**，需要时在分区里勾选「自动启用桥接」，下次启动 DSH 生效。高级设置里的 CDP 端口与浏览器用户数据目录也可编辑。
- 打开 `session-file-copy-plus` → 桌面端出现文件链接右键「复制文件本体」和交付文件卡片复制按钮；浏览器半检查 `dshDesktop`，普通网页端不显示。该界面需要 DSH 0.4 及以上（使用其 `contextMenus` 客户端服务）；旧 Host 仍会挂载 Host 行并提供复制路由，但不显示复制菜单。

## 配置（设置 → DSH Plus）

一个页面，三处入口，同一套 UI：

| 入口 | 位置 |
|---|---|
| **设置 → DSH Plus** | 一级设置分区（推荐） |
| 侧栏「插件」→ 本 bundle 卡片 | `plugins.bundle.config` |
| 侧栏「插件」→ 组件行「配置」 | `plugins.row.config`（key 为 `<包名>#<行 id>`） |

页面内容：

- **全局配置**：接管哪些 agent 预设（勾选 / 全部 / 不接管）。所有组件默认继承它。
- **每个组件卡片**：生效范围（继承全局 / 单独指定）、组件参数（扫描层、上级目录、文件名、字节预算…）、当前每个预设的接管状态。

浏览器 Cookie 同步有独立设置分区 **设置 → 浏览器 Cookie 同步**（也可从组件行的「配置」进入），读写的仍是核心行的 `components['browser-cookie-plus']`：来源浏览器 / profile、共享范围、自动注入 / 自动桥接 / 注入后刷新、检查间隔、高级 CDP 端口与浏览器用户数据目录，以及桥接状态与「立即同步并注入 / 仅注入 / 重新扫描」操作。

并入功能的接口都在本 bundle 前缀下：

- 系统通知：`GET /api/dsh-plugins-plus/notify/status`（`pages` 可弹页面通知的页数 + `desktopPages` 其中可作桌面通知通道的非移动端页面数 + `pushSubscriptions` + `focusPages` 已登记可应答焦点查询的页数）、WebSocket `/api/dsh-plugins-plus/notify/socket`；Web Push：`GET /api/dsh-plugins-plus/notify/push/key`、`POST /api/dsh-plugins-plus/notify/push/subscribe`、Service Worker `/api/dsh-plugins-plus/notify/sw.js`（响应头 `Service-Worker-Allowed: /`）；通知决策日志：`$DSH_HOME/notify-plus/decisions.jsonl`
- 浏览器 Cookie：`GET /api/dsh-plugins-plus/browser/state`、`POST /api/dsh-plugins-plus/browser/action`
- 会话文件复制：`POST /api/dsh-plugins-plus/session-file-copy/copy`（bundle 认证范围内）

页面底部只有一个 **运行日志** 入口：点击后在**页面内浮层**里显示接管引擎的运行记录（当前生效配置与组件状态、迁移结果、最近 20 次接管的原因/写入/失败/提示），不占配置页面、也不开新标签（DSH 桌面端拒绝 `window.open`）；同样的文本可以直接 `GET /api/dsh-plugins-plus/log`。

写入走 DSH 官方管线（`ctx.configForms` → settings → config editor → profile 的 `cordis.patch.yml`）：

- 配置落在**当前 profile 的 patch**里（核心行的 `config`），本插件不再写自己的 JSON 文件；
- 每个字段都有继承语义：「恢复默认」= `unset`，回落 schema 默认值；
- 保存即时生效（核心行只在组件参数/接管清单变化时重算，不会重挂插件）。

> 会话创建时固定预设组合，所以接管改动影响**之后新建**的会话；已运行的会话不受影响。

## 与内置实现的差异

| 维度 | 内置 | 本插件 |
|---|---|---|
| 生效范围 | 所有预设 | 指令注入：只在勾选的预设里；技能发现：全局（所有预设） |
| 向上扫描 | 只到项目根（`.git`） | `scanProject` 或 `scanParents`（一路到 `/`）二选一 |
| cwd / 全局层 | 固定 | 独立开关 |
| 全局指令源 | `~/.dsh/AGENTS.md`（0.3 起两个 home） | 两个 home（`dshHome` / `agentsHome`）+ 可编辑文件名，所有层共用一份候选列表 |
| 技能根 | 固定（`<项目根>/.dsh|.agents`、`~/.dsh|.agents`） | 全局增量：内置保留并优先，本插件扫内置未覆盖的根（上级目录名可增删改 + 排序） |
| 配置位置 | 各自 JSON 文件 | DSH 设置（profile patch） |

## 从旧插件迁移

旧包：`@sidleo3/agent-instructions-plus`、`@sidleo3/skill-filesystem-plus`、`@sidleo3/dsh-notify`、`@sidleo3/dsh-browser-plus`、`@local/session-file-copy`（按 profile 里实际装过的删除）。

```bash
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus
dsh plugin --profile <profile> remove @sidleo3/agent-instructions-plus
dsh plugin --profile <profile> remove @sidleo3/skill-filesystem-plus
dsh plugin --profile <profile> remove @sidleo3/dsh-notify
dsh plugin --profile <profile> remove @sidleo3/dsh-browser-plus
dsh plugin --profile <profile> remove @local/session-file-copy
# 重启 DSH
```

重启后引擎自动做两件事（各一次；两个预设组件记录在 `legacyImport`，浏览器设置单独记录在 `legacyBrowserImport`，已记过旧迁移的 profile 仍会导入一次 `~/.dsh/browser-plus/settings.json`）：

1. 把 `~/.dsh/dsh-instruction-scan.json`、`~/.dsh/dsh-skill-filesystem-plus.json`、`~/.dsh/browser-plus/settings.json` 里**尚未在 profile 中声明**的字段导入到 `components.*`；
2. 把旧 wizard 已接管的预设，沿用为该组件的预设选择（`useGlobalPresets: false` + 勾选清单）。
3. 旧的 pipeline 行（`*-plus-pipeline` 与旧模块名）会被就地改写成新模块名，不会重复。

> **旧 JSON 文件不会被改名或删除**——它们位于共享的 `~/.dsh`，其他仍在跑旧插件的 profile 还要用。确认无用后自行删除即可。

## 兼容性

| DSH 版本 | 状态 |
|---|---|
| `0.4.0-alpha.1` | ✅ 0.4.1 已实测：按 0.4.0-alpha.1 类型校验；隔离 profile link 安装；三个并入组件挂载/卸载；预设不变；未认证的功能 HTTP 与 WebSocket 请求被拒；已登录 WebSocket 可建立；卸载后并入路由全部撤回（E2E 12/12） |
| `0.3.0-rc.4` | ✅ 已实测：按 0.3.0-rc.4 类型校验；link 安装；bundle 加载；三个并入组件的 Host 行挂载/卸载；浏览器设置写入；同一套认证与路由撤回 E2E（12/12）。客户端没有 `contextMenus`，`session-file-copy-plus` 的桌面 UI 需要 0.4；通知页面在该版本回退为同源 WebSocket |
| `0.3.0-rc.1` | ✅ 已实测：安装闸门（DSH 自己的 `evaluatePluginCompatibility`）、bundle 加载、设置命名空间在线、真实 `0.3.0-rc.1` 上的接管写盘与释放、`presets[].broken` 为空 |
| `0.2.0-rc.2` – `0.2.2-rc.5` | ✅ 已按 `0.2.0-rc.2` 类型校验；安装闸门通过 |
| `0.2.0-rc.1` | ✅ 已实测：安装闸门、bundle 加载、真实链路 E2E（安装 → 接管 → 释放 → 清理）、客户端模块图 |
| `0.1.7-alpha.2` – `0.1.7-rc.2` | ✅ 已声明的 peer 范围覆盖；本次 0.3.0 迭代未复测 |

设计目标是 DSH 在 `0.1.7` 线上长出来的插件 API：`settings.section`、`plugins.bundle.config`、`plugins.row.config`、`ctx.configForms`、`ctx.configEditor`、`agentPresets.compositionInventory`。

三个全局功能是 0.4.0 引入的。在 0.3 上 Host 行与认证路由可用，但完整桌面体验（文件复制菜单、connection 提供的 WebSocket）需要 0.4。

DSH 对名字以 `@deepseek-ai/dsh` 开头的 `peerDependencies` 有硬性兼容闸门：范围不满足运行版本时，安装器会**直接拒绝**，且加载时 DSH 会**跳过整个 bundle**（所有行、设置分区、只读路由一起消失——现象就是"DSH 升级后插件凭空不见了"）。所以声明的范围必须覆盖所有受支持的发行线。注意 `^0.2.0` **不匹配** `0.2.0-rc.1`，因为预发布版排序低于正式版；`0.3.0-rc.1` 需要单独写进范围也是同一个原因。0.3.0 带来一处类型变化：`ToolExecution.parent` 由父 token 本身改成 `{ token, host }`，注入管线通过 `parentToken()` 兼容两条线。

用到的 DSH 能力与版本敏感点集中在 `src/core/`（`composition.ts`、`takeover.ts`、`hmr.ts`、`rpc.ts`），DSH 再次改动时优先看这几个文件。

## 开发

```bash
pnpm install --ignore-scripts
pnpm resolve-types     # 从正在运行的 DSH 安装解析 @deepseek-ai/* 类型（.dsh-types/，gitignore）
pnpm typecheck         # 期望 0 错误
pnpm build             # tsdown → lib/{index,agent-instructions,skill-filesystem,notify-plus,browser-cookie-plus,session-file-copy-plus,*-preset,client}.js
pnpm smoke             # 63 项检查：schema / 全局功能组件 / 继承 / 接管规划 / 迁移 / client 契约 / 并入组件语义

# 真实隔离 profile 的 E2E：认证、WebSocket 准入、预设不变、路由撤回
node scripts/e2e/run-global-components.mjs                                   # App 自带 CLI（0.4）
DSH_CLI="$(command -v dsh)" node scripts/e2e/run-global-components.mjs      # 指定 CLI，例如 0.3.0-rc.4
```

E2E 自建临时 `DSH_HOME`；启用组件前就把 CDP 指向不可达端口并关闭自动注入 / 自动桥接，不读真实浏览器 Cookie，也不会重启桌面 App。

改完代码要立即看效果：

```bash
dsh plugin --profile <p> remove @sidleo3/dsh-plugins-plus
dsh plugin --profile <p> add link:/path/to/dsh-plugins-plus
pnpm build && # 重启 DSH
```

发布前自检：

```bash
pnpm typecheck && pnpm build && pnpm smoke
node scripts/e2e/run-global-components.mjs
grep -c 'plugins.bundle.config' lib/client.js            # ≥1：注册了 bundle 配置页
head -c 80 lib/client.js | grep -c '__ModuleLoader__'    # 1：client 是 CJS factory 包装
grep -rn 'from "\./.*\.d\.ts"' lib/*.js                  # 0 行：不得把类型当运行时模块
```

## 许可

MIT
