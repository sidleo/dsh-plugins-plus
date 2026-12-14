# @sidleo3/dsh-plugins-plus

一个 DSH bundle，内含**多个可单独开关的组件**，每个组件替代一个内置插件并按 **agent 预设**生效。配置页在 **DSH 设置**里。

| 组件（Loader 行 id） | 替代的内置行 | 作用 |
|---|---|---|
| `dsh-plugins-plus` | — | 核心行：唯一持有配置 schema、接管引擎、只读状态接口 |
| `agent-instructions-plus` | `agent-instructions` | AGENTS.md 注入：四层扫描（cwd / 项目 / 逐级上级 / 全局）+ 可编辑文件名与预算 |
| `skill-filesystem-plus` | `skill-filesystem` | 技能发现（全局增量）：内置保留并优先，只补内置未覆盖的根（可编辑上级目录名），无需选择预设 |

组件命名规则：**官方行 id + `-plus`**。以后新增组件 = 加一个 `exports`、加一行 `cordis.patch.yml`、加一处 schema、加一处 UI，无需新包、无需再装。

---

## 安装

```bash
# npm（推荐）
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus

# 本地 checkout（开发）
dsh plugin --profile <profile> add link:/path/to/dsh-plugins-plus
```

装完**重启 DSH**。安装本身零改动：三个组件行里只有核心行默认开启，两个组件行默认 `disabled: true`。

## 启用组件（按需）

侧栏「插件」页 → `DSH Plugins Plus` 卡片 → 打开要用的组件行开关。组件的启用状态就是那一行的开关：

- 打开 `skill-filesystem-plus` → 组件行直接向全局技能注册表注册 provider，**所有预设与所有会话**都使用本插件的技能根；不动任何预设（早期版本插在预设里的行会被引擎清掉）。内置 `skill-filesystem` 继续负责它的标准根，同名技能仍由内置优先；
- 关掉它 → provider 卸载，技能目录回到内置；预设组合不发生变化。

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

## 从旧的两个插件迁移

旧包：`@sidleo3/agent-instructions-plus`、`@sidleo3/skill-filesystem-plus`。

```bash
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus
dsh plugin --profile <profile> remove @sidleo3/agent-instructions-plus
dsh plugin --profile <profile> remove @sidleo3/skill-filesystem-plus
# 重启 DSH
```

重启后引擎自动做两件事（各一次，记录在配置的 `legacyImport` 时间戳里）：

1. 把 `~/.dsh/dsh-instruction-scan.json`、`~/.dsh/dsh-skill-filesystem-plus.json` 里**尚未在 profile 中声明**的字段导入到 `components.*`；
2. 把旧 wizard 已接管的预设，沿用为该组件的预设选择（`useGlobalPresets: false` + 勾选清单）。
3. 旧的 pipeline 行（`*-plus-pipeline` 与旧模块名）会被就地改写成新模块名，不会重复。

> **旧 JSON 文件不会被改名或删除**——它们位于共享的 `~/.dsh`，其他仍在跑旧插件的 profile 还要用。确认无用后自行删除即可。

## 兼容性

| DSH 版本 | 状态 |
|---|---|
| `0.3.0-rc.1` | ✅ 已实测：安装闸门（DSH 自己的 `evaluatePluginCompatibility`）、bundle 加载、设置命名空间在线、真实 `0.3.0-rc.1` 上的接管写盘与释放、`presets[].broken` 为空 |
| `0.2.0-rc.2` – `0.2.2-rc.5` | ✅ 已按 `0.2.0-rc.2` 类型校验；安装闸门通过 |
| `0.2.0-rc.1` | ✅ 已实测：安装闸门、bundle 加载、真实链路 E2E（安装 → 接管 → 释放 → 清理）、客户端模块图 |
| `0.1.7-alpha.2` – `0.1.7-rc.2` | ✅ 已声明的 peer 范围覆盖；本次 0.3.0 迭代未复测 |

设计目标是 DSH 在 `0.1.7` 线上长出来的插件 API：`settings.section`、`plugins.bundle.config`、`plugins.row.config`、`ctx.configForms`、`ctx.configEditor`、`agentPresets.compositionInventory`。

DSH 对名字以 `@deepseek-ai/dsh` 开头的 `peerDependencies` 有硬性兼容闸门：范围不满足运行版本时，安装器会**直接拒绝**，且加载时 DSH 会**跳过整个 bundle**（所有行、设置分区、只读路由一起消失——现象就是"DSH 升级后插件凭空不见了"）。所以声明的范围必须覆盖所有受支持的发行线。注意 `^0.2.0` **不匹配** `0.2.0-rc.1`，因为预发布版排序低于正式版；`0.3.0-rc.1` 需要单独写进范围也是同一个原因。0.3.0 带来一处类型变化：`ToolExecution.parent` 由父 token 本身改成 `{ token, host }`，注入管线通过 `parentToken()` 兼容两条线。

用到的 DSH 能力与版本敏感点集中在 `src/core/`（`composition.ts`、`takeover.ts`、`hmr.ts`、`rpc.ts`），DSH 再次改动时优先看这几个文件。

## 开发

```bash
pnpm install --ignore-scripts
pnpm resolve-types     # 从正在运行的 DSH 安装解析 @deepseek-ai/* 类型（.dsh-types/，gitignore）
pnpm typecheck         # 期望 0 错误
pnpm build             # tsdown → lib/{index,agent-instructions,skill-filesystem,*-preset,client}.js
pnpm smoke             # 28 项检查：schema / 继承 / 接管规划 / 迁移 / client 契约
```

改完代码要立即看效果：

```bash
dsh plugin --profile <p> remove @sidleo3/dsh-plugins-plus
dsh plugin --profile <p> add link:/path/to/dsh-plugins-plus
pnpm build && # 重启 DSH
```

发布前自检：

```bash
pnpm typecheck && pnpm build && pnpm smoke
grep -c 'plugins.bundle.config' lib/client.js            # ≥1：注册了 bundle 配置页
head -c 80 lib/client.js | grep -c '__ModuleLoader__'    # 1：client 是 CJS factory 包装
grep -rn 'from "\./.*\.d\.ts"' lib/*.js                  # 0 行：不得把类型当运行时模块
```

## 许可

MIT
