# @sidleo3/dsh-plugins-plus

[English](README.md) | [中文](README.zh-CN.md)

One DeepSeek Harness (DSH) bundle that ships **independently switchable components**: built-in plugin replacements per **agent preset**, plus three global companion features. Configuration lives in **DSH Settings**.

| Component (Loader row id) | Replaces | What it does |
|---|---|---|
| `dsh-plugins-plus` | — | Core row: owns the single configuration schema, the takeover engine, and the read-only status API |
| `agent-instructions-plus` | `agent-instructions` | AGENTS.md injection: four scan layers (cwd / project / every ancestor / global) with editable file names and budgets |
| `skill-filesystem-plus` | `skill-filesystem` | Skill discovery (global augment): the built-in stays in charge and wins collisions when present; this bundle also scans the standard roots as a fallback (presets without the built-in row still get standard skills) plus editable parent roots — no preset selection needed |
| `notify-plus` | — (global) | System notifications when a turn ends, the model asks you to answer, or a tool call waits for approval; clicking jumps back to the session; mobile Web Push (iOS 16.4+ Home Screen web app, Android Chrome) reaches the lock screen and background |
| `browser-cookie-plus` | — (global) | Mirrors Chrome / Edge login cookies into the DSH built-in browser through a local CDP debugging bridge; settings, bridge status and manual inject live in Settings → Browser cookie sync |
| `session-file-copy-plus` | — (global) | Desktop only: right-click a session file link or use the delivered-file card button to put the file itself on the system clipboard |

Preset-replacing components follow the naming rule **built-in row id + `-plus`**; the three global features use their feature names plus `-plus`. Adding a component later means one more export, one more `cordis.patch.yml` row, one schema section and one UI section — no new package, nothing to install twice.

---

## Install

```bash
# from npm (recommended)
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus

# from a local checkout (development)
dsh plugin --profile <profile> add link:/path/to/dsh-plugins-plus
```

Restart DSH afterwards. Installation itself changes nothing: only the core row is enabled by default, all five component rows ship `disabled: true`.

> On the DSH desktop app the `desktop` profile belongs to Electron: `dsh plugin --profile desktop …` from an unrelated CLI is rejected. Use the CLI bundled with the app or the app's plugin-management UI, then restart the app so the Host half loads the new code.

## Switch components on

Sidebar **Plugins** → the `DSH Plugins Plus` card → flip the row switch of the component you want.

- Turning `skill-filesystem-plus` on registers the provider into the global skill registry: **every preset and every session** sees this bundle's skill roots, and no preset is touched (rows earlier releases inserted are cleaned up by the engine). The provider scans the standard roots (`.dsh` / `.agents` under cwd, project root and both homes) as a fallback too, so a preset that omits the built-in row still gets standard project and user skills. When the built-in `skill-filesystem` is present it lives in the nearer preset layer and wins same-name collisions by layer precedence, not by rank; within one layer the rank bands are cwd 100, project 200, parents 200+depth (clamped below 250, at most 24 layers) and user 400+ (below bundled 600). Editable parent directory names add further roots.
- Turning it off unloads the provider; the catalog falls back to the built-in and preset compositions stay unchanged.
- Turning `notify-plus` on starts the Host notification listeners and WebSocket channel; the browser half connects and shows clickable Web Notifications while the component row is mounted. Without a subscribed page the Host falls back to `osascript` / `notify-send`. On mobile (iOS 16.4+ Home Screen web app, Android Chrome) the page separately subscribes to Web Push after permission: the Host signs with VAPID and delivers through the push service, and the Service Worker calls `showNotification()` while the page is suspended or the phone is locked; clicking returns to the session. Before sending, the Host asks every connected page (phone or desktop, including pages without notification permission) over the notification WebSocket which session is focused: if any page is in the foreground on that same session, Web Push and the system-command fallback are skipped for this event (never dropped inside the Service Worker, because iOS revokes subscriptions after silent pushes). If the Host screen is unlocked and the Host has a usable desktop notification channel — a notifiable desktop page or the `osascript` / `notify-send` fallback — Web Push to phones is skipped for that event; a locked or undetected screen still pushes, so alerts are not missed while away. While a goal is active and armed (the harness will auto-continue), a completed turn does not send a "session complete" notification. Subagent sessions (`origin === 'subagent'`) stay silent for turn-end, user questions and approval requests alike. The push state file is re-read under a cross-process lock on every access; corrupt state or a mismatched VAPID key pair is backed up instead of silently discarded, and a page whose stored subscription disappeared or whose key rotated re-subscribes on the Host's `notify-push-sync` reply. When the Host has no stored subscription, a page-driven Service Worker notification still shows the alert, claimed once by event id across tabs and tagged so a page fallback and Web Push for the same event collapse into one.
- Turning `browser-cookie-plus` on starts cookie reading, the CDP bridge auto-injection loop, the `browser_plus` agent tool and `/api/dsh-plugins-plus/browser/{state,action}`. Its settings page also appears in Settings as **浏览器 Cookie 同步** / Browser cookie sync. Automatic relaunch of the app to enable the debugging bridge is **off by default**; enable "auto bridge" in that section if you want it, and the choice takes effect on the next DSH launch. The advanced CDP port and browser user-data directory are editable there as well.
- Turning `session-file-copy-plus` on adds the desktop context-menu item and delivered-file copy button. The browser half checks `dshDesktop`, so ordinary web pages do not show the entry. It uses the `contextMenus` client service, which DSH 0.3.0-rc.1+ and 0.4 provide; a client without it only logs a warning and leaves the copy entry points disabled. The Host copy route supports both the DSH 0.4 `WorkspaceLocation` and the older string path (DSH 0.3 and earlier), so file copy works on 0.3 as well as 0.4.

## Configure (Settings → DSH Plus)

One page, three entry points, the same UI:

| Entry point | Where |
|---|---|
| **Settings → DSH Plus** | a first-class settings section (recommended) |
| Sidebar **Plugins** → this bundle's card | `plugins.bundle.config` |
| Sidebar **Plugins** → a component row's **Configure** | `plugins.row.config`, keyed `<package>#<row id>` |

The page offers a **global** preset selection every component inherits, one card per component (inherit the global selection or pick its own, plus that component's parameters), and the live takeover state of every preset. The page carries no log: a **run log** opener at its foot shows the engine's record (effective configuration and component state, migration outcome, the last 20 passes with their reasons, writes, failures and notes) in an in-page overlay — never in a new tab, because the Desktop shell denies `window.open`. The same text answers `GET /api/dsh-plugins-plus/log`.

The browser cookie component has its own settings section, **Settings → 浏览器 Cookie 同步** (also reachable from its component row's Configure control). It edits `components['browser-cookie-plus']` through the same core config form: browser/profile, shared scope, auto-inject / auto-bridge / reload switches, refresh interval, advanced CDP port and user-data directory, plus bridge status and manual sync / inject actions.

The merged feature endpoints live under the bundle API prefix:

- notifications: `GET /api/dsh-plugins-plus/notify/status` (`pages` notifiable pages + `desktopPages` notifiable non-mobile pages + `pushSubscriptions` + `focusPages` focus-capable pages), WebSocket `/api/dsh-plugins-plus/notify/socket`; Web Push: `GET /api/dsh-plugins-plus/notify/push/key`, `POST /api/dsh-plugins-plus/notify/push/subscribe`, Service Worker `/api/dsh-plugins-plus/notify/sw.js` (sent with `Service-Worker-Allowed: /`); decision log: `$DSH_HOME/notify-plus/decisions.jsonl`
- browser cookies: `GET /api/dsh-plugins-plus/browser/state` and `POST /api/dsh-plugins-plus/browser/action`
- session file copy: `POST /api/dsh-plugins-plus/session-file-copy/copy` (bundle-authenticated)

Writes go through DSH's own pipeline (`ctx.configForms` → settings → config editor → the profile's `cordis.patch.yml`):

- configuration lives in the **profile patch** under the core row; this bundle keeps no settings file of its own;
- every field keeps inheritance semantics — "restore default" is an `unset`, falling back to the schema default;
- saving applies immediately; the core row is not remounted (its fields are volatile).

> A session fixes its preset composition when it is created, so takeover changes affect **sessions created afterwards**.

## Differences from the built-ins

| Dimension | Built-in | This bundle |
|---|---|---|
| Scope | every preset | instruction injection: only the presets you select; skill discovery: global (every preset) |
| Upward scan | stops at the project root (`.git`) | `scanProject` or `scanParents` (up to `/`), mutually exclusive |
| cwd / global layer | fixed | independent switches |
| Global instruction sources | `~/.dsh/AGENTS.md` and `~/.agents/AGENTS.md` (two homes since 0.3) | two homes (`dshHome` / `agentsHome`, defaults `~/.dsh` / `~/.agents`; the defaults follow `DSH_HOME` / `DSH_AGENTS_HOME`), editable candidate list shared by every layer; an empty candidate array disables that candidate layer, and `maxBytes` / `maxSourceBytes` set to `0` disables injection (defaults 64 KiB / 1 MiB) |
| Skill roots | fixed (`<projectRoot>/.dsh, .agents`, `~/.dsh, .agents`) | globally augmented: the built-in stays and wins when present; this bundle also scans the same standard roots as a fallback (so presets without the built-in row still get them) plus extra parent roots (add/edit/remove/reorder) |
| Configuration | a JSON file per plugin | DSH Settings (profile patch) |

Instruction discovery also follows `DSH_HOME` / `DSH_AGENTS_HOME` for the default homes, resolves the session directory through DSH 0.4's `workingDirectory` projection (`get` / `ensure`) with a header-cwd fallback on older hosts, and skips workspace instruction loading on non-local execution hosts instead of reading local files for them. Explicit `instructionFileCandidates` / `localInstructionFileCandidates` empty arrays disable that candidate layer; `maxBytes: 0` or `maxSourceBytes: 0` disables injection.

## Migrating from the standalone plugins

The old packages are `@sidleo3/agent-instructions-plus`, `@sidleo3/skill-filesystem-plus`, `@sidleo3/dsh-notify`, `@sidleo3/dsh-browser-plus` and `@local/session-file-copy` (remove whichever ones your profile installs).

```bash
dsh plugin --profile <profile> add @sidleo3/dsh-plugins-plus
dsh plugin --profile <profile> remove @sidleo3/agent-instructions-plus
dsh plugin --profile <profile> remove @sidleo3/skill-filesystem-plus
dsh plugin --profile <profile> remove @sidleo3/dsh-notify
dsh plugin --profile <profile> remove @sidleo3/dsh-browser-plus
dsh plugin --profile <profile> remove @local/session-file-copy
# restart DSH
```

On the next start the engine performs these steps once, recording each import in its own configuration as a `legacyImport` timestamp (preset components) or `legacyBrowserImport` (browser cookie settings; so profiles that already recorded the older import still pick up `~/.dsh/browser-plus/settings.json` once):

1. fields from `~/.dsh/dsh-instruction-scan.json`, `~/.dsh/dsh-skill-filesystem-plus.json` and `~/.dsh/browser-plus/settings.json` that the profile does not declare yet are imported into `components.*`;
2. presets the old wizards had already taken over are adopted as that component's preset selection (`useGlobalPresets: false` plus the list);
3. earlier releases' pipeline rows (`*-plus-pipeline` and their old module names) are rewritten in place, never duplicated.

> The legacy JSON files are **left untouched**: they live in the shared `~/.dsh`, where another profile may still run the old plugins. Delete them yourself once you are sure.

## Compatibility

| DSH version | Status |
|---|---|
| `0.4.0-alpha.1` | ✅ verified in 0.4.1: 0.4.0-alpha.1 typecheck; isolated-profile link install; all three merged rows mount and unmount; presets stay unchanged; unauthenticated feature HTTP and WebSocket requests are rejected; a signed-in WebSocket is admitted; unmounting withdraws all merged routes (15/15 E2E checks) |
| `0.3.0-rc.4` | ✅ verified: 0.3.0-rc.4 typecheck; link install; bundle load; all three merged host rows mount/unmount; browser settings mutate; same auth-fence and route-withdrawal E2E (15/15). Its client provides `contextMenus`/`deliverables.file.actions` and `connection.openWebSocket`; the file-copy Host route falls back to the 0.3 string `stat` path |
| `0.3.0-rc.1` | ✅ verified: install gate (DSH's own `evaluatePluginCompatibility`), bundle load, settings namespace live, takeover write + release on a real `0.3.0-rc.1` runtime, `presets[].broken` empty |
| `0.2.0-rc.2` – `0.2.2-rc.5` | ✅ typechecked against `0.2.0-rc.2`; install gate passes |
| `0.2.0-rc.1` | ✅ verified: install gate, bundle load, real-link E2E (install → takeover → release → cleanup), client module graph |
| `0.1.7-alpha.2` – `0.1.7-rc.2` | ✅ covered by the declared peer ranges; not re-verified in the 0.3.0 iteration |

The design target is the plugin API DSH grew in the `0.1.7` line — `settings.section`, `plugins.bundle.config`, `plugins.row.config`, `ctx.configForms`, `ctx.configEditor`, `agentPresets.compositionInventory`.

The three global features were added in 0.4.0. On 0.3 their Host rows and authenticated routes work; 0.3.0-rc.1+ clients provide the `contextMenus`/`deliverables.file.actions` slots and 0.3.0-rc.4 provides `connection.openWebSocket`, so the desktop experience works there too (the Host falls back to the 0.3 string `workspaceFiles.stat` path). Older clients without those services keep the client-side fallbacks/no-op.

DSH enforces a hard compatibility gate on `peerDependencies` whose names start with `@deepseek-ai/dsh`: a range that does not satisfy the running version makes the installer **refuse** the plugin, and makes DSH **skip the whole bundle** at load time (every row, the settings section and the read-only routes disappear — the symptom is "the plugin vanished after a DSH upgrade"). The declared ranges therefore always span every supported release line. Note `^0.2.0` does **not** match `0.2.0-rc.1`, because a prerelease sorts below its release; `^0.2.0-rc.1` does cover later prereleases such as `0.2.0-rc.2` and the 0.2.x line (as well as `0.3.0-rc.1`, which needed its own minor-line entry). One type-level break came with `0.3.0`: `ToolExecution.parent` is now `{ token, host }` instead of the parent token itself, so the injection pipeline resolves it through `parentToken()` and keeps working on both lines.

Everything version-sensitive is kept in `src/core/` (`composition.ts`, `takeover.ts`, `hmr.ts`, `rpc.ts`) so a future DSH change has one obvious place to look.

## Development

```bash
pnpm install --ignore-scripts
pnpm resolve-types     # resolve @deepseek-ai/* types from the explicit target (DSH_PROFILE_DIR typeenv → DSH_INSTALL_DIR → dsh on PATH; .dsh-types/, gitignored)
pnpm typecheck         # expect 0 errors
pnpm build             # tsdown → lib/{index,agent-instructions,skill-filesystem,notify-plus,browser-cookie-plus,session-file-copy-plus,*-preset,client}.js
pnpm smoke             # 69 smoke checks + 7 regression files (113 checks): schema, global feature components, inheritance, takeover planning, migration, client contract, merged semantics
pnpm regressions       # only scripts/regressions/run.mjs (7 files, 113 checks; imports src/*.ts directly, no build needed)

# Real isolated-profile E2E for auth, WebSocket admission, presets and route withdrawal.
node scripts/e2e/run-global-components.mjs                                   # the bundled desktop CLI (0.4)
DSH_CLI="$(command -v dsh)" node scripts/e2e/run-global-components.mjs      # a specific CLI, e.g. 0.3.0-rc.4
```

The E2E creates a temporary `DSH_HOME`; it points CDP at an unreachable port and disables auto-bridge/auto-inject **before** enabling the rows, so it never reads real browser cookies or relaunches the desktop app.

Release checklist:

```bash
pnpm typecheck && pnpm build && pnpm smoke
node scripts/e2e/run-global-components.mjs
grep -c 'plugins.bundle.config' lib/client.js            # >= 1: the bundle configuration page is registered
head -c 80 lib/client.js | grep -c '__ModuleLoader__'    # 1: the client half is a CJS factory
grep -rn 'from "\./.*\.d\.ts"' lib/*.js                  # 0 lines: no type file is imported at runtime
```

## License

MIT
