# dsh-plugins-plus 项目规范

> DSH（DeepSeek Harness）单包多组件增强插件：一个 bundle 里若干**可单独开关的组件**——既有按 agent 预设替代内置插件的组件，也有全局配套功能；配置在 **DSH 设置**里。
>
> 本文件是本仓库的唯一指令来源，CLAUDE.md / CODEBUDDY.md 是指向它的软链接。本仓库位于用户项目根 `/Users/zhang3/yh_zhang3/` 的 AGENTS.md 作用域内；冲突时**本仓库 AGENTS.md 优先**。

## 项目是什么

- **包名**：`@sidleo3/dsh-plugins-plus`（v0.4.1）
- **仓库**：GitHub `sidleo/dsh-plugins-plus`（分支 `main`）
- **组件**：`agent-instructions-plus`（替代 `agent-instructions`，`takeover: replace`）、`skill-filesystem-plus`（全局增量补充 `skill-filesystem`，`takeover: none`）、`notify-plus`（系统通知，全局）、`browser-cookie-plus`（浏览器 Cookie 同步，全局）、`session-file-copy-plus`（会话文件复制，全局，仅桌面端）；替代内置插件的行命名 = 官方行 id + `-plus`，三个全局功能按功能名加 `-plus`
- **核心行**：`dsh-plugins-plus` — 唯一常开行，持有配置 schema、接管引擎、只读状态接口
- **取代**：`@sidleo3/agent-instructions-plus@0.3.4`、`@sidleo3/skill-filesystem-plus@0.2.5`、`@sidleo3/dsh-notify`、`@sidleo3/dsh-browser-plus`、`@local/session-file-copy`（旧包保留但停止更新）

## 目录结构

| 路径 | 职责 |
|---|---|
| `src/index.ts` | 核心行：`Config` schema、服务、引擎装配（挂载 / volatile 更新 / settings 写入 → 去抖重算）、迁移、只读 RPC |
| `src/core/config.ts` | 唯一配置 schema（含 `.volatile()` 布局）+ 归一化 + 全局/组件继承解析 |
| `src/core/components.ts` | 组件表：行 id、内置行 id、pipeline 行 id/模块名、旧版 id/模块名 |
| `src/core/composition.ts` | 通过 `configEditor.configuration()` + `agentPresets.compositionInventory()` 读预设组合（不解析 YAML） |
| `src/core/takeover.ts` | **纯函数规划器** `planPreset`/`mergeRows` + `reconcile`（写盘走 `configEditor.edit`） |
| `src/core/registry.ts` | `dshPluginsPlus` 服务：配置快照、组件注册表、引擎钩子 |
| `src/core/legacy.ts` | 旧插件 JSON 配置一次性导入 + 旧接管选择沿用（**只读，不改名不删除**） |
| `src/core/hmr.ts` | 在 HMR 事务之外执行写盘（`hmr.executing.exit`，特性探测） |
| `src/core/rpc.ts` | 只读 HTTP：`/api/dsh-plugins-plus/{status,log,reconcile}`（`log` 返回 text/plain） |
| `src/components/<组件>/index.ts` | 组件行：挂载即向核心注册自己（= 组件启用） |
| `src/components/<组件>/preset.ts` | 会话平面：真正替代内置实现（技能 provider / 指令注入管线） |
| `src/components/agent-instructions/{discovery,files,state,render,digest,config}.ts` | 从旧包移植的注入管线实现 |
| `src/components/skill-filesystem/{provider,watcher,config}.ts` | 从旧包移植的发现实现 |
| `src/components/notify/index.ts` | 从 `dsh-notify` 移植：会话结束 / 提问 / 审批通知；WebSocket 页面通道（`/api/dsh-plugins-plus/notify/{socket,status}`）+ 系统命令兜底 + 手机 Web Push（`push.ts` 的 VAPID/aes128gcm 发送与 `$DSH_HOME/notify-plus/push.json` 状态、`desktop-state.ts` 的宿主屏幕锁探测、`service-worker.ts` 的 SW 脚本、`ws-frames.ts` 的客户端掩码帧解析、`/notify/push/{key,subscribe}` 与 `/notify/sw.js` 路由、前台焦点会话抑制、宿主解锁时手机推送抑制） |
| `src/components/browser-cookie-plus/{index,cookie-source,cdp,auto-bridge,relaunch-shell}.ts` | 从 `dsh-browser-plus` 移植：读 Chrome/Edge Cookie、CDP 注入、自动桥接重启、`browser_plus` 工具与 `/api/dsh-plugins-plus/browser/{state,action}`；设置来自核心 `Config` |
| `src/components/session-file-copy/index.ts` | 从「会话文件复制」移植：`/api/dsh-plugins-plus/session-file-copy/copy` 解析会话文件并写系统剪贴板 |
| `src/client/{index,notify,browser-cookie-plus,session-file-copy}.ts` | 浏览器半：DSH Plus 配置页 + 浏览器 Cookie 设置分区；通知通道与会话文件复制入口按组件行挂载状态动态启停；读写走 `ctx.configForms` |
| `scripts/smoke.mjs` | 68 项自检：schema / 全局功能组件 / 继承 / 规划器（替换与增量两种接管、幂等、还原、外来编辑、旧行改写）/ 迁移 / client 契约 / first-party 语义 / 并入组件语义（含 RFC 8291 测试向量、SW 行为、宿主屏幕锁探测、前台焦点与宿主解锁推送抑制）/ **产物裸导入 ⊆ manifest**（坑 20 的回归防线） |
| `scripts/e2e/run-global-components.mjs` | 真实隔离 profile E2E（0.4 与 0.3 均可跑）：三个并入组件的挂载/卸载、鉴权栅栏、WebSocket 准入、预设不变、核心行重载后的路由重建、功能路由撤回；自建临时 `DSH_HOME`，先关自动注入/自动桥接并把 CDP 指到不可达端口 |
| `locale/` + `locale/<组件>/` | 插件页卡片与组件行的本地化标题/描述（`{"meta":{title,description}}`） |

## 常用命令

```bash
pnpm install --ignore-scripts
pnpm resolve-types   # 从正在运行的 DSH 安装解析类型 → .dsh-types/tsconfig.paths.json
pnpm typecheck       # 必须 0 错误
pnpm build           # tsdown：8 个 ESM host/preset 入口 + 1 个 CJS client
pnpm smoke           # 68 项检查，改规划器/迁移/client/依赖声明/并入组件后必跑（读 lib/，先 build）

# 真实隔离 profile E2E；默认用 macOS App 自带 CLI（0.4），DSH_CLI 可指定其他 CLI
node scripts/e2e/run-global-components.mjs
DSH_CLI="$(command -v dsh)" node scripts/e2e/run-global-components.mjs
```

**DSH 升级后必做**（顺序不能反，否则会得到假绿）：

```bash
dsh --version                        # 先确认运行版本（桌面 App 的版本另算：看 Info.plist 或 /status 里的 runtimeVersion）
# 1) 改 package.json 的 peer/dev 范围（见坑 18）
pnpm install --ignore-scripts
pnpm resolve-types                   # 输出必须显示目标 runtime 版本，且无 version skew 警告；解析到旧安装的坑见坑 19
pnpm typecheck && pnpm build && pnpm smoke
dsh --profile <scratch> add link:$PWD   # 安装闸门必须在真实 DSH 上过
```

只验静态面时，把类型包按目标版本装到临时目录再指过去（`DSH_PROFILE_DIR` 必须显式覆盖，见坑 19）：

```bash
npm i --prefix /tmp/typeenv --legacy-peer-deps @deepseek-ai/dsh-agent@<v> ...   # 13 个类型包，见脚本 PACKAGES
DSH_PROFILE_DIR=/tmp/typeenv node scripts/resolve-dsh-types.mjs                  # 应 13/13 resolved；runtime 行可能误报本机旧 CLI，见坑 19
npx tsc --noEmit
```

## 架构要点

- **一个包六个行**：`cordis.patch.yml` 里核心行常开、五个组件行 `disabled: true`。加组件 = 组件表加一项 + `exports` 加一个 + patch 加一行 + schema/UI 各加一段（无配置的组件也给空 object schema，UI 才可读写 `components.<id>`）。
- **配置只有一处**：核心行的 `Config`。组件行不持配置，所以组件可以在启用前先配置；被禁用的行其 namespace 不再被服务，配置也就写不了。
- **全局功能组件**：`notify-plus` / `browser-cookie-plus` / `session-file-copy-plus` 是 `takeover: 'none'` 且没有 `builtinRowId`；引擎对它们不产生任何预设行。Host 路由全部挂在 `/api/dsh-plugins-plus/` 下，避免与仍安装的旧独立插件同名路由冲突。浏览器半的能力（通知 socket、文件复制入口）通过 `/status` 的 `mounted` 与 `plugin-manager/changed` 动态挂载/卸载。
- **浏览器 Cookie 设置不再写 JSON**：设置存放在核心行 `Config.components['browser-cookie-plus']`，浏览器页通过 `ctx.configForms` 读写；`$DSH_HOME/browser-plus/` 只留自动桥接标记、重启结果与日志。旧的 `browser-plus/settings.json` 由 `legacy.ts` 一次性导入后原样保留。
- **配置 → 接管是声明式的**：配置里写「接管哪些预设」→ 引擎把 shipped 组合 + 本次编辑算成新组合 → `configEditor.edit()` 落盘。撤到与 shipped 等价时，DSH 自己删掉覆盖行，无需我们做字节级还原。
- **行按 shipped 重算**：`mergeRows` 从 shipped 行出发，保留 override 的外来改动（别的插件改过的行、加过的行），所以 DSH 升级新增的预设行会自动生效（旧实现会把整表固化）。
- **组件启用状态 = 那一行的挂载状态**。引擎对「本进程从未挂载过」的组件不动它的行（避免启动序列中把接管误删）。

## 改代码前必读的坑

1. **externals 必须与 loader 模块表一致**（`tsdown.config.ts:RUNTIME_EXTERNALS`）。漏掉 `@deepseek-ai/dsh-llm` 这类运行时包会把它的副本 inline 进产物（身份重复、体积暴涨）；反过来把 `@deepseek-ai/schemastery` 当 external 会 `ERR_MODULE_NOT_FOUND`——它必须 inline。
2. **`resolve-dsh-types.mjs` 不能映射「值导入」的包**。曾经把 `@deepseek-ai/schemastery` 也映射到运行安装的 `lib/types/index.d.ts`，打包器于是把 `import z from '@deepseek-ai/schemastery'` 解析成声明文件，产物里出现 `import ... from "./chunk.d.ts"`（运行时必挂）。只映射纯类型导入或 external 的包。
3. **schemastery volatile 布局**：volatile 字段必须落在固定对象路径上，且**不能嵌套在另一个 volatile 字段内部**（`volatile fields require a fixed object path without an enclosing volatile field`）。本包只标三个节点：`presetsMode`、`presets`、整个 `components` 子树。
4. **`configEditor.edit` 的语义**：profile patch 对某行是**整份 `config` 替换**（不是深合并），所以每次都要写完整 config（`{...base, plugins}`）；`next` 与 inherited 深度相等时会**删掉覆盖行**；注释与 `!!js`（`{__jsExpr}`）由它往返保留；home patch/CLI overlay 更高层时会拒绝写入。
5. **HMR 事务不可嵌套**：`hmr.runExclusive` 用 `AsyncLocalStorage` 标记事务，「从 settings 写入回调 / plugin-manager 安装回调里 setTimeout 出来」的代码会**永久继承**该标记，于是 `configEditor.edit` 永远报 `HMR transactions cannot be nested`——首次尝试和后续重试都会失败。解法见 `src/core/hmr.ts`（`hmr.executing.exit`，特性探测 + 回退）。**必须包住整个 pass（迁移 + 接管），而不是只包 `reconcile`**：0.1.0 只包了后者，结果「运行中安装」时旧配置永远导不进来（0.1.1 修复；桌面 profile 就是这样复现的）。
6. **`settings.configure({auto:false}, fiber)` 的第二个参数必须是「行自己的 fiber」**（`ctx.fiber`）。传 `ctx.inject` 子 fiber 会注册到没人读的 key 上，现象是 `settings/describe` 里 `autoGenerate` 仍是 `true`。
7. **组件行开关只能用 loader entry id**：`pluginManager.setPluginEnabled('include:<row id>', enabled)`；传 patch id 会返回 `unknown-plugin`。我们自己的 UI 若要内嵌开关，注意这一点。
8. **不要动共享 DSH home 里的旧配置文件**。`~/.dsh/dsh-*.json` 与 `~/.dsh/browser-plus/settings.json` 属于整个 DSH，其他 profile 可能仍在用；导入只在配置里记 `legacyImport`（两个预设组件）或 `legacyBrowserImport`（浏览器设置，独立标记，避免旧 profile 升级后跳过浏览器设置）时间戳，文件保持原样。合并迁移种子时必须按组件深合并（`mergeMigrationComponents`）——种子只带缺失字段，顶层 `...` 展开会把同一组件里用户已声明的字段冲掉；合并时 `{ ...values, ...base }` 的当前值优先顺序见坑 9。
9. **`mergeRows` 必须把自己的行也带出来**（早期版本把自有行当「引擎会重加」而丢弃，结果所有停用/未挂载路径都静默少行，`action` 判成 `none`）。自有行的去留只由激活/停用两段决定。`mergeMigrationComponents` 的合并顺序必须是 `{ ...values, ...base }`——种子里只有缺失字段，现有 profile 值优先；写成 `{ ...base, ...values }` 会让种子计算与 `configEditor.edit` 之间刚写入的用户值被旧种子覆盖。
10. **停用时要精确还原 `disabled`**：从 shipped 行取该键（shipped 没有就删键，而不是写 `false`）；若「内置行被 gate 住但没有我们的行」（手工编辑/半途状态），也要还原，否则该预设会同时失去两个实现。
11. **手改 `cordis.patch.yml` 不一定触发重载**（实测 0.1.7-rc.2 的 HMR 没反应）：验证接管逻辑请走设置页（settings remote / configForms）或重启，别手改文件后等热更新。
12. **验证必须看真实链路**：`settings/describe` 能确认 namespace 被服务（`applies: live`、`autoGenerate: false`），`settings/mutate` 能确认写入即时生效；只用单元测试或只看 patch 文件都会漏掉接线问题（本项目就是靠这条抓出「通知没接引擎」和「HMR 嵌套」两个 bug）。
13. **实心按钮的 hover 不能复用 `.dppBtn` 的 hover 颜色**：`dppBtnPrimary` 的背景就是 `label-primary`，而通用 hover 规则把文字也刷成 `label-primary`——同特异性下后写的规则才生效，所以实心按钮自己的 `:hover` 规则必须排在通用规则之后（否则悬停时整个按钮变成一块纯色，0.1.1 的现象）。`scripts/smoke.mjs` 有对应检查，别把顺序调回去。
14. **启用状态靠 Host 事件刷新，且事件早于挂载**：客户端必须注入 `remote` 并 `ctx.remote.$on('plugin-manager/changed', …)` 重读 `/status`（0.1.1 只在 mount 时读一次，开关动了标签不跟着走）。事件发出时组件行**还没**完成 mount，紧跟的那次读取可能仍答 `mounted: false`（实测 activator 行在管理调用返回后约 80ms 才注册），所以 0.1.2 在 500ms / 1600ms 各补读一次——只读一次会偶发停在旧状态。
15. **Desktop shell 拒绝一切 `window.open`**：`app.asar/lib/main.js` 的 `setWindowOpenHandler` 只把 **https** 交给系统浏览器，其余一律 `{action:'deny'}`——所以 `target="_blank"` 指向 `http://127.0.0.1:…/api/…` 的链接点下去毫无反应（0.1.4 的现象）。日志这类内容一律**在页面内用浮层渲染**，不要开新标签。
16. **host 半边只在启动时加载**：浏览器半边按请求从磁盘读（刷新即新），host 半边是启动时 import 的（改路由/引擎必须重启 DSH）。所以新增 host 路由的功能要能容忍旧 host：0.1.5 的日志浮层在 `/log` 404 时回落到 `/status` 里的最近一次接管与迁移结果，并提示重启。
17. **卡片展开/收起必须用同一个图标旋转**：`⌃`(U+2303) 与 `⌄`(U+2304) 是两个不同字形，字重与基线都不同，展开/收起看起来不对称（0.1.2 的现象）。改成单个 SVG chevron + `.dppChevronOpen{transform:rotate(180deg)}`，两态才是严格镜像；`scripts/smoke.mjs` 有对应检查。
18. **DSH 有硬性 peer 兼容闸门，peer 范围必须覆盖运行版本**。`dsh-app-boot` 的 `evaluatePluginCompatibility`（`~/.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:251-315`）遍历 `peerDependencies` 里**名字为 `@deepseek-ai/dsh` 或以 `@deepseek-ai/dsh-` 开头**的项，用 `semver.satisfies(runtimeVersion, range, {includePrerelease:true})` 校验。两种失败面，都要防：**(1) 安装期** —— `dsh plugin add` 直接拒绝（"installation rejected … nothing was installed"）；**(2) 加载期** —— 对**已经装好**的插件，DSH 在 profile 组装时把**整个 bundle 层**跳过：stderr 打 `dsh: skipping profile bundle "<pkg>": Error: Plugin <pkg>@<ver> is incompatible with dsh <runtime> …`。这一步发生在行级 preflight 之前，所以**不是**"某些行被 disable"，而是注入引擎、设置分区、只读路由、组件行**一起消失**（`/api/dsh-plugins-plus/status` 变 404，`settings/describe` 里没有该 namespace）。**升级 DSH 后如果整套功能凭空不见，先查这个**。复现脚本：`node scripts/e2e/run-deny-check.mjs`（9 项断言，含"豁免生效时不会 deny，必须先撤销豁免再启动"这个坑）。
    三个易错点：**(a)** `^0.2.0` **不匹配** `0.2.0-rc.1`（rc < 0.2.0），要写 `^0.2.0-rc.1`；**(c)** 预发布版之间不互相覆盖——`^0.2.0-rc.1` 只接受 `>=0.2.0-rc.1 <0.2.0` 的预发布版，**不含** `0.2.0-rc.2`（rc.2 > rc.1，超出上界）。运行版本升到 `rc.N`，peer/dev 必须同步改成 `^0.2.0-rc.N`，实测 `semver.satisfies('0.2.0-rc.2','^0.1.7-alpha.2 || ^0.2.0-rc.1',{includePrerelease:true})` 为 **false**；**(b)** `@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 不以 `dsh-` 开头，不参与判定，别指望它们挡住版本错配。0.1.5 → 0.2.0-rc.1 的迭代就是栽在这里（peer 还写着 `^0.1.7-alpha.2`）。另外 `@deepseek-ai/dsh-client-runtime` **没有 0.2.0 线的版本**（npm 上最新只到 0.1.1-rc.2，且不在 0.2.0-rc.1 的运行时依赖树里），别再往 peer/dev/`dsh.client.inject` 里写；注意闸门只校验**范围**、不校验包是否存在，所以写回一个不存在的包不会报错，只会让行静默失效。豁免（`dsh plugin allow-version` / `compatibility.json`）能救急，但等于放弃保护，正式发布必须靠改范围解决。
    现行范围是 `^0.1.7-alpha.2 || ^0.2.0-rc.2 || ^0.3.0-rc.1 || ^0.4.0-alpha.1`（0.4 线起）。`^0.3.0-rc.1` 覆盖 `0.3.0-rc.2`、`0.3.0`、`0.3.x`；`^0.4.0-alpha.1` 覆盖 0.4.0-alpha.1 及后续 0.4.x。注意 **桌面 App 0.4.0-alpha.1 与 `~/.local` CLI 可能是两个版本**：本机实测 App 为 `0.4.0-alpha.1` 而 CLI `dsh --version` 仍为 `0.3.0-rc.4`。桌面 profile 由 Electron 独占管理，`dsh plugin --profile desktop ...`（`~/.local` 版本）会报 `profile "desktop" is managed exclusively by the Electron application`；改用 App 自带 CLI `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，或在当前会话直接用 `plugin_manager` 工具（`list_bundles` / `remove_bundle` / `install_bundle` / `set_bundle` / `set_plugin`）。运行中替换同名已安装包要 `remove_bundle` 后再 `install_bundle`（`hmr` 存在时 `install_bundle` 对已安装同名包回 `already-installed`）；停用旧独立插件用 `set_bundle(enabled:false)`（保留依赖），启用新组件行用 `set_plugin('include:<row id>', true)`。

    0.4.1 起，非 `dsh-*` 的依赖版本也对齐 0.4 运行时：peer 范围 `@deepseek-ai/cordis`: `^4.0.4 || ^4.2.2-alpha.3`、`@deepseek-ai/schemastery`: `^3.18.4 || ^3.20.2-alpha.3`；devDependencies 固定 `cordis ^4.2.2-alpha.3`、`schemastery ^3.20.2-alpha.3`、`dsh-llm ^0.4.0-alpha.1`（最后一个新增，并重装锁文件）。0.4 的 Cordis 是 4.2.2-alpha.3，事件 `on` 的第三个参数改成 options 对象（坑 30）；旧 4.0.4 类型查不出来。升级 `cordis` / `schemastery` 时同时看 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 是否有对应版本，否则 pnpm 的供应链等待会挡住预发布包。
19. **`resolve-dsh-types.mjs` 的解析顺序决定 typecheck 是不是假绿**：旧顺序把本包 `package.json` 排在 DSH 安装**之前**，于是 devDependency 钉在 `^0.1.7` 时 `tsc` 一直拿 0.1.7 的类型对着 0.2.0 运行时校验，报 0 错误——升级完全没被发现。现在顺序是 **profile → DSH 安装 → 本包（兜底）**，并打印 `dsh runtime: <版本>` 与 `version skew` 警告。**`pnpm typecheck` 前务必确认输出里的 runtime 版本等于 `dsh --version`**。注意 TS 的 `paths` 映射失败会**静默回退**到 node_modules，所以「映射写错」不会报错，要查就得用 `tsc --traceResolution` 看它实际解析到了哪个文件。
    **桌面 App 场景下这条仍会假绿**：App 会注入 `DSH_PROFILE_DIR=<desktop profile>`，而 profile 排在第一位、自己又不带 `@deepseek-ai/dsh-*`，解析就顺着 `~/node_modules` 落到 `~/.local` 那份**旧安装**——输出会老实写 `dsh runtime: 0.2.0-rc.2`，但人往往只看"0 错误"就放过（0.3.0-rc.1 升级时实测如此）。要验某个版本，就把该版本的 13 个类型包（脚本里的 `PACKAGES`）`npm i --prefix <临时目录>` 装齐，然后 `DSH_PROFILE_DIR=<临时目录> node scripts/resolve-dsh-types.mjs` 覆盖掉 profile 那一层。**判据是"`dsh runtime:` 等于目标版本且没有 version skew 行"**，不是退出码。另：`app.asar` 里**没有 `.d.ts`**（发布产物剥掉了，`readdir` 里一个都没有），所以别指望从桌面 App 取类型，只能走 npm。
    **例外（实测）**：`runtimeVersion` 的探测只读 `dshInstallRoots()`，**不读 `DSH_PROFILE_DIR`**。用临时类型环境验证时，`resolve-dsh-types` 即使 13/13 都解析到 `/tmp/typeenv`，仍会按本机旧 CLI 打印 `dsh runtime: 0.2.0-rc.2` 和一串 `version skew`；这是探测口径的误报。此时判据是 `.dsh-types/tsconfig.paths.json` 的 13 个路径全部指向目标临时目录，再加 `tsc --noEmit` 0 错误（`playbooks/versioned-typecheck` 记录了同一事实）。
    顺带两个解析细节：`createRequire(base).resolve('<pkg>/package.json')` 依赖包自己导出 `./package.json`，漏导出的包会静默降到下一个 base（这也会造成假绿）；`dshInstallRoots()` 只认 `~/.local`、`/usr/local`、`~/.npm-global`、`/opt/homebrew` 四处，桌面 App 内置的那份不在其中。
20. **构建产物里 external 的每个裸导入，都必须在 `peerDependencies` 里点名，否则 `link:` 安装的插件会静默失效**。机制在 `dsh-app-boot`：`routeLinked`（0.2.0-rc.1 约 1469-1481 行，**0.1.7-rc.1 起就有且逐字节相同**）对 linked 插件逐级看祖先 `node_modules`，只有 `readPeerNames(directory).has(name)`（1224-1231，**读的就是 `peerDependencies`**）成立才给 `kind:'interception'` 交给 DSH 安装；否则退 native 解析——而从插件的 `lib/` 往上根本找不到 `@deepseek-ai/dsh-*`。**注意作用范围**：走 **profile 层**（registry 安装，`node_modules` 里是真目录）的插件不受影响——那条路径下 `routeLocalPackage` 只要本层没有本地候选就直接用安装提供；只有 `link:`（symlink）安装才会踩到。后果是**静默**的：preset 平面那行永远不启动，`compositionInventory()` 把它报成 `broken: "…: never started"`，引擎于是跳过该预设（→ 坑 22） → **接管永远释放不掉**；更糟的是内置行已被 gate 成 `disabled: true`，于是那个预设**一个指令注入源都没有**。自检命令：
    ```bash
    # 构建产物里所有裸导入（不含 node: 与相对路径）
    grep -ho 'from "[^".][^"]*"' lib/*.js | sed 's/from "//;s/"//' | grep -v '^node:' | sort -u
    # 逐个确认：是 peerDependencies 的 key，或是 dependencies（能原生解析）
    ```
    **判据落在产物上，不在 `RUNTIME_EXTERNALS` 表上**：该表 12 项里只有 3 项（`dsh-llm`/`chokidar`/`yaml`）真出现在 `lib/*.js`，其余是 `import type`、构建时被擦除（`cordis` 由 `CLIENT_EXTERNALS` 展开进来）。按表核会得到一堆假阳性，只看表又会漏掉缺声明——「表里有、manifest 里没有」正是坑 20 的形态。这条已固化进 `pnpm smoke`（`manifest coverage of built imports`），改完依赖声明跑一次即可。**另一个方向的红线：别在 profile 里单独装 `@deepseek-ai/dsh-llm`**——profile 层的 `localPackageCandidate` 优先于 interception，装了就换成那份副本，`createUserMessage`/`Message` 的运行时身份与 DSH 内部不再是同一份（即坑 1 的复制身份问题）。profile 模板默认 `autoInstallPeers: false`，正常路径不会自动触发。
21. **`presets[].broken` 是"替代实现到底有没有真的起来"的唯一信号**。`@deepseek-ai/dsh-agent-preset-registry` 的 `compositionInventory()` 会挂载预设子树并审计每一行；`fiber === undefined` 就报 `never started`（该严重情况**不**区分"导入失败"与"依赖未满足"，因为只有拿到 fiber 的行才会继续等 `inject`）。它同时是引擎的门：`reconcile` 见到 `broken !== undefined` 就 `continue`（坑 22 说明为什么不能无条件跳过）。所以**改完 preset 平面必须查它**：`GET /api/dsh-plugins-plus/status` 的 `presets[].broken` 必须是 undefined。单元测试、`settings/describe`、甚至"接管写盘成功"全都不会发现这一类失败——0.2.0-rc.1 的迭代就是靠它才抓到坑 20。
22. **引擎不能无条件跳过 broken 预设，否则自己的旧行永远修不掉**。0.1.7 及更早的 `reconcile` 是 `if (broken !== undefined || rows.length === 0) continue`：只要预设 broken 就整条略过。而「旧版遗留的 pipeline 行指向已下架的旧包」恰恰**就是**某些自有预设 broken 的原因——`@sidleo3/skill-filesystem-plus/preset`、`@sidleo3/agent-instructions-plus/preset` 在旧包被移除后 import 必失败，`compositionInventory()` 报 `never started`。于是形成死锁：预设 broken → 引擎跳过 → 旧行没人改 → 预设永远 broken。现象是用户在 DSH Plus 里**勾不上自己的预设**（列表显示"预设不可用：…never started"），而 DSH 自带的 preset 一切正常。0.1.8 起改为：`rows.length === 0` 仍然跳过；`broken` 只在**预设里没有任何本插件拥有的行**（`ownsRow` 命中 `pipelineRowId`/`legacyPipelineRowIds`/`legacyPipelineModules`）时才跳过。判据是"这条 broken 是不是我造成的"，不是"这条预设坏没坏"。`pnpm smoke` 有两条回归用例（修复与本插件无关的 broken 预设保持不动）。注意前提：组件必须**已挂载**（`manageable`）引擎才会动它的行，所以用户侧的修复步骤是「启用组件 → 勾选预设」，只勾选不启用不会生效。
23. **`ToolExecution.parent` 在 0.3.0 换了形状，必须同时吃两种**：0.2 的 `exec.parent` 就是父执行的 token（branded `symbol`），0.3 换成 `{ token, host }`（`ToolCallParent`，让嵌套调用继承外层 host）。直接 `executionTouches.get(exec.parent)` 在 0.3 下会拿对象当 Map key，`tsc` 报 `Argument of type 'ToolCallParent' is not assignable to parameter of type 'ToolExecutionToken'`。解法是 `parentToken()`（`src/components/agent-instructions/preset.ts`）：`typeof parent === 'symbol'` 时原样返回，否则读 `.token`——因为 peer 范围还跨着 0.2 线。**这类失败只有在真的解析到目标版本的类型时才看得见**（坑 19），0.2 类型下这段代码本来就绿。
24. **指令渲染顺序是契约，不是展示偏好**：`scanDirectories()` 必须返回 **宽泛 → 具体**（两个全局 home → 项目根链 → cwd），因为 `renderInstructionContext()` 超预算时从**前端**丢文件、从末尾截断。把 cwd 放回第一位（0.2.x 及更早的 plus 实现就是这样）会让超预算时先丢掉最具体的 cwd/项目指令、保留全局 `~/.dsh/AGENTS.md`，与原版和直觉相反。`baselineIdentity` 存的是这个顺序的目录串，改顺序会触发一次 baseline 重注入（可接受）。`pnpm smoke` 有「instruction layers are ordered broadest → most specific」断言。
25. **技能 frontmatter 必须严格解析**：第一行必须是 `---`、必须有整行闭合的 `---`、YAML 必须合法，正文取闭合行之后（**不要**用 `split('---')` / `parseDocument(整份文件)`——前者会在正文第一个 Markdown 分隔线处截断，后者会把没有 frontmatter 的说明文件当技能收、把坏 YAML 当合法）。调用策略布尔按原版认 `true/false/yes/no/on/off` 与数字 `1`/`0`；遗留驼峰键（`disableModelInvocation`/`modelInvocable`/`userInvocable`）与非法值必须**丢弃整个技能**，不能静默放行——放行的后果是作者以为已对模型隐藏、实际没隐藏。回归断言在 `pnpm smoke` 的「skill parsing keeps the body and rejects malformed frontmatter」。
26. **技能 rank 必须低于 `@deepseek-ai/dsh-skill` 的 `RUNTIME_RANK = 250`**：项目层用 100/200（cwd / 项目根，`parents` 用 200+depth 保证 24 层也不越界），用户层 400+。写成 300 会让项目技能在同名时输给 `ctx.skills.register()` 的内嵌技能——原版项目层是 100/200，项目技能赢。改 rank 前先看 `dsh-skill/src/index.ts` 的 `RUNTIME_RANK` 与 `BUNDLED_SKILL_RANK`。
27. **全局指令有两个 home，不是一个；候选文件名与项目层共用同一份配置**：`instructionFileCandidates` / `localInstructionFileCandidates` 对 `~/.dsh`（`dshHome`）、`~/.agents`（`agentsHome`）和被扫目录同时生效（默认 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`）。两个 home 同属一个 candidate group，按 trimmedDigest 去重（先 `~/.dsh`）。**注意 `scopeForDisplayPath` 只认固定 `~/.dsh/AGENTS.md` 形态**：全局层有多个候选时，`LoadedInstructionFile` 必须带 `scope`（loader 填 `user-global`/`agents-global`），消费方用 `scopeKeyForFile()` 而不是从 `displayPath` 反推——否则 `~/.dsh/CLAUDE.md` 会被当成项目路径、每次 reconcile 重复注入。展示文案对全局链写 "These user-global instructions apply to all work."（写成 `apply to work under \`user-global\`` 会让模型以为全局指令只在某个目录生效）。项目目录名撞上这两个 scope 名时，`escapeProjectDisplayPath` 给相对路径加 `./` 前缀。
28. **组件的 `takeover` 语义：`replace` / `augment` / `none`，取决于内置插件的接入方式**。`replace`（默认）禁用内置行并插入本插件的行，用于独占注入器（`agent-instructions`）。`augment` 保留内置行、在同一个预设里再插入本插件的行，靠 rank 竞争同名——目前没有组件用它，但引擎与 smoke 保留了这条路径。`none` 表示组件**不进任何预设**：组件行本身就是全局 Loader 行，挂载时直接向全局层服务注册（`skill-filesystem-plus` 向 `ctx.skills` 注册 provider），所有预设与所有会话可见；引擎只负责清理早期版本插进预设的旧行。写 `none` 组件时必须同时做到：**(a)** `planPreset` 的激活阶段对该组件直接 `continue`（不插入行、不改 `disabled`），清理阶段仍要移除 legacy 行并恢复被置 `disabled` 的内置行；**(b)** 配置里不能有 `useGlobalPresets`/`presetsMode`/`presets`（schema、`normalizeComponents`、`effectivePresetSelection` 都要收窄到 instructions），否则读取配置会崩；**(c)** 同名优先级由**层**决定——全局层 provider 天然输给预设层内置 provider，这正是增量语义，rank 只在同层内比较。真实链路判据：`GET /api/dsh-plugins-plus/status` 里该组件 `global: true`（无 `selection`），预设的 `components[<id>].pipeline === false`。`pnpm smoke` 有断言覆盖：全局组件不产生 preset 行、清理旧行并恢复内置行、全局组件无 selection。**纯全局功能行（没有 preset 归属）不在 `manageable` 范围**：`reconcile` 的 `none` 分支要求组件有 `builtinRowId` 或 legacy pipeline 归属，`notify-plus` / `browser-cookie-plus` / `session-file-copy-plus` 挂载后不能触发 `mergeRows` 重写用户预设（否则用户删掉的 shipped 行会被加回来）；`skill-filesystem-plus` 有 `builtinRowId`，仍保留清理旧行能力。回归用例：`a pure global feature does not trigger preset rewrites`。
29. **三个并入的全局功能组件**：`notify-plus` / `browser-cookie-plus` / `session-file-copy-plus` 都是 `takeover: 'none'` 且**没有** `builtinRowId`/`pipelineRowId`（`planPreset` 对这类组件不参与激活）。Host 接口统一在 `/api/dsh-plugins-plus/` 下（`notify/{socket,status}`、`notify/push/{key,subscribe}`、`notify/sw.js`、`browser/{state,action}`、`session-file-copy/copy`），不要改回旧插件的 `/api/dsh-notify`、`/api/browser-plus`、`/api/session-file-copy`：旧独立插件若仍启用会因同名路由冲突。鉴权与客户端回退见坑 31；纯全局功能不触发预设重写见坑 28；Cookie 注入状态见坑 32。客户端能力（通知 WebSocket、文件复制菜单/交付卡按钮）由 `watchMountedFeatures()` 依据 `/status.components[].mounted` 动态启停，同样要吃 `plugin-manager/changed` 的 500/1600ms 补读；`/status` 读取失败或 `feature.start()` 抛错会退避重试（最多 5 次 / 20 次），首次成功后清零。**手机 Web Push**：`notify-plus` 用 VAPID ES256 + RFC 8291 `aes128gcm` 自实现（无新依赖），VAPID 密钥和设备订阅以 0600 权限存 `$DSH_HOME/notify-plus/push.json`（订阅绑定公钥，不可随意换钥）；SW 路由 `auth: 'anonymous'` 且返回 `Service-Worker-Allowed: /`，客户端只在移动端（iOS 主屏幕 Web App / Android Chrome）注册 SW 并 `pushManager.subscribe`，授权由 pointerdown/click/keydown 手势触发；`push` 事件显示通知、点击用 Cache Storage 的待处理会话 + focus/postMessage 让页面调 `uiWorkspace.openSession`。Host 每个通知事件都会检查全部 push 订阅（不因 `pages.size > 0` 跳过），404/410 清理失效订阅；发送前经通知 WebSocket 向**所有**已 `notify-hello` 的页面（手机/电脑，未授权通知的页面也连接并应答，`canNotify` 仅决定是否计入页面通知/系统命令兜底的 `pages`）发 `notify-focus-query`，页面先用 `visibilityState === 'hidden'` 直接回 foreground=false，否则要连续收到 2 个 `requestAnimationFrame`（150ms 超时）确认页面真的在渲染，才回 `notify-focus-state {foreground:true, sessionId: 当前 mainView 会话（ctx.sessions.list.byId[].retainedBy.mainView）}`（**不能用 `visibilityState`/`hasFocus` 判定前台**：iOS 主屏幕 Web App 切后台或锁屏时仍可能是 visible，WebKit bug 180523；rAF 停了就回 false）；只要任一页面回包 `foreground:true` 且匹配该会话，就跳过本次事件的 Web Push 与系统命令兜底（**绝不把丢弃放在 Service Worker 里**：WebKit 对 3 次不发 `showNotification` 的静默推送撤销订阅；无回复/超时 1200ms 照常推）。客户端在 WS `open`、订阅成功、权限变化后发 `notify-hello {endpoint?, canNotify, mobile, client}`（`mobile` 缺省时按有没有 push endpoint 兜底判断）；Host 用 `ws-frames.ts:parseClientFrames` 解析掩码文本帧；`/notify/status` 返回 `{pages, desktopPages, pushSubscriptions, focusPages}`，`$DSH_HOME/notify-plus/decisions.jsonl` 记录每次推送决策（标题/会话/焦点回复/宿主屏幕状态/结果，超过 128 KiB 截断留 100 行）。**宿主解锁跳过手机推送**：`desktop-state.ts:readHostScreenState()` 探测宿主锁屏状态（macOS `ioreg -n Root -d1` 的 `IOConsoleLocked` / `CGSSessionScreenIsLocked`，Windows `tasklist` 的 `LogonUI.exe`，Linux `loginctl` 的 `LockedHint`；任何失败都返回 `unknown`）；只有存在可用的桌面通知通道（`desktopPages > 0` 或系统命令兜底）且宿主为 `unlocked` 时才跳过本次 Web Push，命中日志 `action: 'skipped-host-unlocked'`。宿主锁屏、状态未知或没有桌面通知通道时照常推送，避免漏提醒。**会话未完成不通知**：`turn/end` 的 reason=completed 时若 `ctx.get('goals').get(ctx.get('agents').get(sessionId))` 显示 `phase==='active' && activation==='armed'`（goal 会自动继续下一轮），跳过通知并记 `skipped-active-goal`。订阅接口必须走 `connection.fetch.register`（鉴权），不要用匿名 webServer 路由。桌面浏览器不订阅 Web Push，但会连接通知 WS 参与焦点查询。浏览器 Cookie 设置是核心行 `Config.components['browser-cookie-plus']`（`normalizeBrowserConfig` 归一化），页面通过 `ctx.configForms` 整节 `set` 保存。**`cdpPort` / `userDataDir` 现在在高级设置里可见可编辑**，保存必须发送完整 patch（`buildPatch`，测试别名 `buildBrowserSettingsPatch`），不要再用旧的 `savedSettings` 覆盖字段；页面轮询 `/state` 只读缓存、仅 reload/save 用 `?refresh=1`，并靠请求序号丢弃旧响应。`autoInject` 仍默认开；**`autoBridge` 默认关闭（opt-in）**，schema、`BROWSER_COOKIE_DEFAULTS`、`normalizeBrowserConfig` 与客户端 draft 都要 `=== true` 才算开启，启动时 `autoBridge` 为 false 时直接跳过探测；运行中刚打开只回 `skip/restart-required`（下次启动生效），不要显示“等待自检”。`$DSH_HOME/browser-plus/` 只放防循环标记、重启结果与日志，不再写 `settings.json`（旧文件只由迁移只读导入）。验证新组件时必须像 skill 一样走真实 scratch profile（`scripts/e2e/run-global-components.mjs`）：启用行用 `include:<row id>`，`/status` 要看到三个组件挂载，路由 200/预期 4xx；开启 `browser-cookie-plus` 时先通过 `settings/mutate` 把 `cdpPort` 指到一个不可达端口，避免测试机去读真实 Cookie 或自动重启桌面 App，也不要随手调 `GET /api/dsh-plugins-plus/browser/state`（它会读取并解密本机浏览器 Cookie 库）。

30. **Cordis 4.2 的事件 `on` 第三个参数是 options 对象，不是 boolean**：0.4 运行时的 `EventsService.on(name, listener, options)` 只认 `{ prepend: true }`；传 `true` 不会把监听器前置（`notify-plus` 的 `user-questions/request`、`approval/request` waterfall 必须抢在内置处理器前面，否则通知/审批挂不上）。`scripts/smoke.mjs` 的通知 fake `ctx.on` 也按 `options?.prepend === true` 断言。升级 Cordis 后要跑 smoke 的 “notify host ... prepends the waterfalls ...”。

31. **0.4 与 0.3 的 webServer 鉴权边界不同**：0.4 的 `dsh-host-webserver` 默认 `auth: required`，会在路由和 upgrade 前验签；0.3 的 `host-webserver@0.2` 不执行 route auth，只靠 `dsh-client-connection` 的 `/api` 前缀 handler 验。因此：
    - 浏览器与文件复制的普通 HTTP 路由走 `ctx.inject(['connection'], …)` → `connection.fetch.register`（不是 `webServer.register`），在 0.3/0.4 都经过同一认证栅栏；owner-scoped，随组件行卸载自动撤回。浏览器 action/state 用 `requestBody: 'buffered'`，请求体上限在 handler 里流式累计检查（`readTextLimited`，16 KiB；文件复制 8 KiB），不要恢复“先 `request.text()` 再查长度”。
    - `notify-plus` 的 WebSocket 必须走 `webServer.registerUpgrade`（原始 upgrade）。0.4 在调用 handler 前已验签并传第 4 个参数 `peer`；0.3 不传，所以 handler 在 `peer === undefined` 时调用 `connection.admit(req)`，拿不到准入结果或 `admission.rejection !== undefined` 就 `socket.destroy()`。不要在 0.4 已验签时再重复 admit，也不要移除 0.3 的 admit。`/notify/status` 仍是匿名只读路由，返回订阅页数与推送订阅数。
    - 客户端在 0.3 没有 `connection.openWebSocket`：`src/client/notify.ts` 回退到同源原生 WebSocket（https 用 wss，靠会话 Cookie 过 `connection.admit`）；没有 connection 才重试。`src/client/session-file-copy.ts` 需要 0.4 的 `contextMenus`，缺失时只 `console.warn` 并返回 no-op；不要在 0.3 上给用户承诺复制菜单。`pnpm smoke` 与 `scripts/e2e/run-global-components.mjs` 覆盖这些路径。

32. **Cookie 注入必须按配置代际做，失败与空集都不能当成功**：`settingsChanged` 改变 filterKey（browser/profile/scope/domains 等）时，把旧 `runtime.jar` 里已注入的 Cookie、目标 ID 和旧 bridge 端口放入 `staleInjections`，重置 `jar`、递增 `jarSeq`、清 `lastInject`，随后用旧端口 `deleteCookiesFromTarget` best-effort 删除本插件写入的 Cookie（卸载时也入队清理；只删本插件写过的，不碰用户在内置浏览器里的其他登录）。`ensureJar(false)` 的 freshness 取 `Math.max(jar.loadedAt, jarAttemptAt)`，失败后按 `refreshSeconds` 冷却；`seq` 防止旧读取回写新状态；同 filterKey 的 in-flight 才复用。`syncAndInject` / `tick` / `inject` action 只在 `jar.loaded && !jar.error && jar.filterKey === 当前 filterKey && jar.cdpCookies.length > 0` 时注入；失败时若旧数据属于同一 filterKey 才保留并标 error，否则 `emptyJar`。`injectToTarget` 空列表不连接并返回失败；批量失败后逐条回退，部分失败返回 `ok: false` 和 `部分 Cookie 写入失败：failed/total`。部分成功（`result.count > 0`）也要写 `runtime.injected` 并标 `partial: true`：这样改 filter/卸载时能清理已写入的那部分，`tick` 也会把该目标视为 fresh 继续重试；全成功后清掉 `partial`。`tick` 有并发锁（`tickRunning`），先 flush stale 再注入。CDP 目标必须通过 `validCdpWebSocketUrl`（`ws:`、loopback、同端口、`/devtools/…`）且只接受 `dsh-app://` 的 renderer；`browser_plus` 工具不再接受 `cdpPort` 覆盖参数。

33. **核心行路由必须绑定 Cordis 生命周期，组件挂载状态必须按引用计数**：`webServer.register()` / `registerUpgrade()` 只返回 disposer，不会自动跟随调用方 fiber 卸载；`connection.fetch.register` 才是 owner-scoped 自动撤回。`src/core/rpc.ts:registerRoutes` 必须把 `/status`、`/log`、`/reconcile` 的 disposer 包进 `ctx.effect`，否则核心行在 DSH 升级、插件安装更新或 profile reconcile 触发重载后，旧路由仍由已释放的旧 `PluginsPlusService` 闭包持有：`/status` 一直返回旧的 `mounted: false` 快照（新核心行的同名路由还会因 duplicate route 注册失败），浏览器半因此不连通知 WebSocket（`/notify/status` 的 `pages` 为 0），Host 退回没有点击回调的 `osascript` / `notify-send`，现象就是「系统通知又能弹但不能跳回会话」。同时 `registerComponent` 必须用 `mountCounts` 引用计数，旧 fiber 迟到的 disposer 只能释放自己那一份，不能删掉新 fiber 的挂载标记。判据：隔离 profile 里关闭/重开 `include:dsh-plugins-plus` 后旧路由应立即 401/404，重开后 `/status.report.at` 必须更新、三个组件重新 `mounted: true`；`scripts/e2e/run-global-components.mjs` 的 “reloading the core row releases and re-registers the bundle routes” 与 `scripts/smoke.mjs` 的两条注册/路由释放用例覆盖这两条。桌面 App 的 Host 模块只在启动时加载，改完 `lib/` 必须重启 App 才会清掉进程内遗留的旧路由。

## 本地验证（一次性 scratch profile，不碰真实 profile）

```bash
dsh --profile smoke --from-default-profile web --dump-config
dsh plugin --profile smoke add link:$PWD
dsh --profile smoke --port 5399 --no-open     # 后台起，日志里取 token
# 取 cookie 后即可调真实 remote：
#   POST /api/settings/describe      {"args":{}}
#   POST /api/settings/mutate        {"args":{"ns":"dsh-plugins-plus","ops":[{"op":"set","path":["presets"],"value":["standard"]}],"expectedRevision":N}}
#     ops 每项是 {op,path,value}（path 是数组）；只传 key/value 会被 wire 校验拒为 input-invalid
#   POST /api/pluginManager/setPluginEnabled {"args":{"id":"include:skill-filesystem-plus","enabled":false}}
#   GET  /api/dsh-plugins-plus/status|log        POST /api/dsh-plugins-plus/reconcile
#   GET  /api/dsh-plugins-plus/notify/status     GET /api/dsh-plugins-plus/browser/state?refresh=1
#   POST /api/dsh-plugins-plus/browser/action    POST /api/dsh-plugins-plus/session-file-copy/copy
```

请求体信封：`{"type":"client-request","rpcId":"…","method":"<ns>/<method>","payload":{"args":{…}}}`；先用 `?token=` 打开首页拿 cookie，否则 401。

## 发布

```bash
npm version minor --no-git-tag-version
npm publish --ignore-scripts      # prepack 会跑 pnpm build
```

发布后照 `README.md` 的自检清单核一遍产物，再按「一次 scratch profile 验证」跑通安装与接管。
