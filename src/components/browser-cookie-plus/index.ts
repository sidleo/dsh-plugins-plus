/**
 * browser-cookie-plus activator row — @sidleo3/dsh-plugins-plus/browser-cookie-plus
 *
 * Host half of the browser cookie bridge, merged from the standalone
 * `@sidleo3/dsh-browser-plus` plugin. It reads the user's Chrome/Edge cookies
 * (decrypted in memory), injects them through the local DevTools debugging
 * bridge into the DSH built-in browser's webview partitions, and exposes the
 * settings page HTTP API plus the `browser_plus` agent tool.
 *
 * Settings live in the core row's configuration schema (single source of truth);
 * this row reads them through the bundle service and reacts when they change.
 * Only append-only runtime state (auto-bridge markers and the relaunch log)
 * remains under `$DSH_HOME/browser-plus/`.
 *
 * Security: cookie names and values stay inside the Host process until written
 * into the webview partition; they are never logged, returned by the tool, or
 * included in an error message.
 *
 * @module @sidleo3/dsh-plugins-plus/browser-cookie-plus
 */

import { execFile, spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, platform } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { BROWSER_COOKIE_DEFAULTS, type BrowserCookieConfig } from '../../core/config.ts'
import { pluginsPlusService } from '../../core/registry.ts'
import {
  deleteCookiesFromTarget,
  discoverBridge,
  injectToTarget,
  listWebviews,
  type WebviewTarget,
} from './cdp.ts'
import type { CdpCookie, CookieRecord, CookieSummary, BrowserCatalogEntry } from './cookie-source.ts'
import { filterCookies, listBrowserCatalog, readCookies, summarize, toCdpCookie } from './cookie-source.ts'
import { buildRelaunchScript } from './relaunch-shell.ts'
import {
  AUTO_BRIDGE_GUARD_MS,
  AUTO_BRIDGE_MAX_ATTEMPTS,
  clearAutoBridgeMarker,
  clearRelaunchResult,
  parseHostParentCommand,
  planAutoBridge,
  readAutoBridgeMarker,
  readRelaunchResult,
  RELAUNCH_RESULT_FILE,
  writeAutoBridgeMarker,
  type AutoBridgeMarker,
} from './auto-bridge.ts'

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'browser-cookie-plus'

export const name = 'browser-cookie-plus'

const API_PREFIX = '/api/dsh-plugins-plus/browser'
/** Auto-injection polling interval. */
const POLL_MS = 1500
/** Delay before the auto-bridge startup check (early, before the window settles). */
const AUTO_BRIDGE_DELAY_MS = 700
/** Retry interval for bridge discovery while unavailable (avoids scan storms). */
const DISCOVER_RETRY_MS = 15000
/** Browser catalog cache lifetime. */
const CATALOG_TTL_MS = 30000

interface WebviewSummary {
  id: string
  url: string
  title: string
}

interface BrowserJar {
  loaded: boolean
  cookies: CookieRecord[]
  cdpCookies: CdpCookie[]
  summary: CookieSummary | null
  loadedAt: number
  durationMs: number
  browser: string | null
  profile: string | null
  profileName: string | null
  filterKey: string
  error: string | null
}

function emptyJar(error: string | null = null): BrowserJar {
  return {
    loaded: false,
    cookies: [],
    cdpCookies: [],
    summary: null,
    loadedAt: 0,
    durationMs: 0,
    browser: null,
    profile: null,
    profileName: null,
    filterKey: '',
    error,
  }
}

interface BrowserBridge {
  available: boolean
  port: number | null
  source: string | null
  version: string | null
  userDataDir: string | null
  targets: WebviewSummary[]
  checkedAt: number
  error: string | null
  hint: string
}

interface AutoBridgeState {
  enabled: boolean | null
  action: string
  reason: string | null
  attempts: number
  lastAt: number | null
  port: number | null
  error: string | null
  checked: boolean
  lastOutcome?: string | null
  maxAttempts?: number
}

interface LastInjectState {
  at: number
  ok: boolean | null
  count: number
  targets: any[]
  error: string | null
}

interface Runtime {
  settings: BrowserCookieConfig | null
  settingsKey: string
  settingsDir: string
  catalog: { at: number; browsers: BrowserCatalogEntry[]; error: string | null }
  jar: BrowserJar
  bridge: BrowserBridge
  lastInject: LastInjectState
  autoBridge: AutoBridgeState
  parentInfo: any
  injected: Map<string, { url: string; at: number; partial?: boolean }>
  lastDiscoverAt: number
  jarBusy: Promise<BrowserJar> | null
  jarBusyKey: string
  jarSeq: number
  jarAttemptAt: number
  injecting: boolean
}

function browserStateDir(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured && configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'browser-plus')
}

/** Expand a leading `~` in the Electron userDataDir setting. */
function expandHomePath(value: string): string {
  const text = value.trim()
  if (text === '~') return homedir()
  if (text.startsWith('~/')) return join(homedir(), text.slice(2))
  return text
}

/**
 * Register the browser cookie component while this row is loaded.
 * @param ctx - the row's context.
 */
export function apply(ctx: Context): void {
  ctx.inject(['dshPluginsPlus'], sctx => {
    const service = pluginsPlusService(sctx)
    if (service === undefined) return
    const dispose = service.registerComponent(COMPONENT_ID)
    sctx.effect(() => () => {
      dispose()
    })
    ctx.logger?.info?.(`[dsh-plugins-plus] 组件已启用：${COMPONENT_ID}`)
  })

  const runtime: Runtime = {
    settings: null,
    settingsKey: '',
    settingsDir: browserStateDir(),
    catalog: { at: 0, browsers: [], error: null },
    jar: emptyJar(),
    bridge: {
      available: false,
      port: null,
      source: null,
      version: null,
      userDataDir: null,
      targets: [],
      checkedAt: 0,
      error: null,
      hint: '',
    },
    lastInject: { at: 0, ok: null, count: 0, targets: [], error: null },
    autoBridge: {
      enabled: null,
      action: 'pending',
      reason: null,
      attempts: 0,
      lastAt: null,
      port: null,
      error: null,
      checked: false,
    },
    parentInfo: null,
    injected: new Map(),
    lastDiscoverAt: 0,
    jarBusy: null,
    jarBusyKey: '',
    jarSeq: 0,
    jarAttemptAt: 0,
    injecting: false,
  }

  const log = (message: string): void => {
    try {
      console.error(`[browser-cookie-plus] ${message}`)
    } catch {
      // Logging failure must not break the feature.
    }
  }

  function readSettings(): BrowserCookieConfig {
    const service = pluginsPlusService(ctx)
    return service?.browserConfig() ?? BROWSER_COOKIE_DEFAULTS
  }

  /** Cookies already present in target partitions that must be revoked after a filter/source change. */
  const staleInjections: { cookies: CdpCookie[]; targetIds: Set<string>; port: number | null }[] = []
  let tickRunning = false

  /** Apply the cache-reset side effects when the settings actually changed. */
  function settingsChanged(previous: BrowserCookieConfig | null, next: BrowserCookieConfig): void {
    const autoBridgeOn = next.autoBridge === true
    runtime.autoBridge = { ...runtime.autoBridge, enabled: autoBridgeOn }
    if (previous === null) return
    if (JSON.stringify(previous) === JSON.stringify(next)) return
    const filterChanged = filterKeyOf(previous) !== filterKeyOf(next)
    if (filterChanged) {
      const staleCookies = runtime.jar.loaded ? runtime.jar.cdpCookies.slice() : []
      const targetIds = new Set(runtime.injected.keys())
      if (staleCookies.length > 0 && targetIds.size > 0) {
        staleInjections.push({ cookies: staleCookies, targetIds, port: runtime.bridge.port })
      } else if (staleInjections.length === 0) {
        runtime.injected.clear()
      }
      // Invalidate both the cached jar and any in-flight read for the old
      // filter. An old promise finishing later must not repopulate runtime.jar.
      runtime.jarSeq += 1
      runtime.jar = emptyJar()
      runtime.jarAttemptAt = 0
      runtime.jarBusyKey = ''
      runtime.lastInject = { at: 0, ok: null, count: 0, targets: [], error: null }
    }
    // The bridge target or connection settings may have changed: rediscover.
    runtime.bridge = {
      available: false,
      port: null,
      source: null,
      version: null,
      userDataDir: null,
      targets: [],
      checkedAt: 0,
      error: null,
      hint: runtime.bridge.hint,
    }
    runtime.lastDiscoverAt = 0
    if (!autoBridgeOn) {
      runtime.autoBridge = { ...runtime.autoBridge, action: 'skip', reason: 'disabled' }
    } else if (runtime.autoBridge.reason === 'disabled') {
      // The startup self-check already ran (or was intentionally skipped) in
      // this process. Enabling the option later applies on the next start.
      runtime.autoBridge = { ...runtime.autoBridge, action: 'skip', reason: 'restart-required' }
    }
  }

  /** Read the current settings and notice a change. */
  function ensureSettings(): BrowserCookieConfig {
    const next = readSettings()
    const key = JSON.stringify(next)
    if (runtime.settingsKey !== key) {
      const previous = runtime.settings
      runtime.settings = next
      runtime.settingsKey = key
      settingsChanged(previous, next)
    }
    return runtime.settings ?? next
  }

  function filterKeyOf(settings: BrowserCookieConfig): string {
    return JSON.stringify([
      settings.browser,
      settings.profile,
      settings.scope,
      settings.domains,
      settings.includeSessionCookies,
    ])
  }

  interface BrowserSource {
    browser: string
    profile: string
    label: string
    browserName: string
    profileName: string
  }

  /** Pick the browser/profile to share from the catalog. */
  function pickSource(settings: BrowserCookieConfig, browsers: BrowserCatalogEntry[]): BrowserSource | null {
    const installed = browsers.filter(item => item && item.installed)
    if (installed.length === 0) return null
    let browser: BrowserCatalogEntry | null = null
    if (settings.browser === 'auto') {
      browser =
        installed.find(item => item.id === 'edge') ||
        installed.find(item => item.id === 'chrome') ||
        installed[0]
    } else {
      browser = installed.find(item => item.id === settings.browser) || null
    }
    if (browser === null) return null
    const profiles = Array.isArray(browser.profiles) ? browser.profiles : []
    const wanted = settings.profile || 'Default'
    const profile =
      profiles.find(item => item.id === wanted) ||
      profiles.find(item => item.id === 'Default') ||
      profiles[0] ||
      null
    if (profile === null) {
      return {
        browser: browser.id,
        profile: wanted,
        label: browser.name,
        browserName: browser.name,
        profileName: wanted,
      }
    }
    return {
      browser: browser.id,
      profile: profile.id,
      label: `${browser.name} · ${profile.name || profile.id}`,
      browserName: browser.name,
      profileName: profile.name || profile.id,
    }
  }

  async function ensureCatalog(force = false): Promise<BrowserCatalogEntry[]> {
    const now = Date.now()
    if (
      !force &&
      now - runtime.catalog.at < CATALOG_TTL_MS &&
      runtime.catalog.browsers.length > 0
    ) {
      return runtime.catalog.browsers
    }
    try {
      runtime.catalog.browsers = await listBrowserCatalog()
      runtime.catalog.at = Date.now()
      runtime.catalog.error = null
    } catch (error) {
      runtime.catalog.error = error instanceof Error ? error.message : String(error)
    }
    return runtime.catalog.browsers
  }

  /** Read (or reuse) the cookie jar; `force` re-reads the browser database. */
  async function ensureJar(force = false): Promise<BrowserJar> {
    const settings = ensureSettings()
    const filterKey = filterKeyOf(settings)
    const lastAttempt = Math.max(runtime.jar.loadedAt, runtime.jarAttemptAt)
    const fresh =
      runtime.jar.filterKey === filterKey &&
      lastAttempt > 0 &&
      Date.now() - lastAttempt < Math.max(10, settings.refreshSeconds) * 1000
    if (runtime.jarBusy !== null && runtime.jarBusyKey === filterKey) return runtime.jarBusy
    if (!force && fresh) return runtime.jar
    const seq = ++runtime.jarSeq
    const busy = (async (): Promise<BrowserJar> => {
      const started = Date.now()
      const previous = runtime.jar
      try {
        const browsers = await ensureCatalog(false)
        const source = pickSource(settings, browsers)
        if (source === null) {
          throw new Error('未找到可用的浏览器数据目录（Chrome / Edge 未安装或从未使用？）')
        }
        const payload = await readCookies({ browserId: source.browser, profileId: source.profile })
        const cookies = filterCookies(payload.cookies, settings)
        if (seq !== runtime.jarSeq) return runtime.jar
        runtime.jar = {
          loaded: true,
          cookies,
          cdpCookies: cookies.map(toCdpCookie).filter((cookie): cookie is CdpCookie => cookie !== null),
          summary: summarize(cookies),
          loadedAt: Date.now(),
          durationMs: Date.now() - started,
          browser: payload.browser,
          profile: payload.profile,
          profileName: payload.profileName || source.profileName,
          filterKey,
          error: null,
        }
        runtime.jarAttemptAt = Date.now()
      } catch (error) {
        if (seq !== runtime.jarSeq) return runtime.jar
        const message = error instanceof Error ? error.message : String(error)
        // Never reuse a jar from a different filter. For the same filter, keep
        // the displayable cookie counts but mark the read failed; injection
        // paths check `jar.error` and refuse to treat cached data as fresh.
        runtime.jar =
          previous.filterKey === filterKey && previous.loaded
            ? { ...previous, error: message }
            : emptyJar(message)
        runtime.jarAttemptAt = Date.now()
      }
      return runtime.jar
    })()
    runtime.jarBusy = busy
    runtime.jarBusyKey = filterKey
    try {
      return await busy
    } finally {
      if (runtime.jarBusy === busy) {
        runtime.jarBusy = null
        runtime.jarBusyKey = ''
      }
    }
  }

  /**
   * Best-effort revocation of cookies injected before a filter/source change.
   * The old bridge port is retained because the settings change may already
   * have invalidated the current bridge discovery state.
   */
  async function flushStaleInjection(): Promise<void> {
    while (staleInjections.length > 0) {
      const pending = staleInjections[0]
      const port = pending.port ?? runtime.bridge.port
      let webviews: WebviewTarget[] = []
      if (port !== null) {
        try {
          webviews = await listWebviews(port)
        } catch (error) {
          log(`清理旧 Cookie 时读取标签失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const byId = new Map(webviews.map(target => [target.id, target]))
      for (const id of pending.targetIds) {
        const target = byId.get(id)
        if (target !== undefined) {
          try {
            const result = await deleteCookiesFromTarget({ target, cookies: pending.cookies })
            if (result.failed > 0) log(`清理旧 Cookie：${result.failed} 条未能删除`)
          } catch (error) {
            log(`清理旧 Cookie 失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        runtime.injected.delete(id)
      }
      staleInjections.shift()
    }
  }

  function webviewSummaries(targets: any[]): WebviewSummary[] {
    return (Array.isArray(targets) ? targets : []).map(target => ({
      id: String(target?.id || ''),
      url: String(target?.url || ''),
      title: String(target?.title || ''),
    }))
  }

  /** Discover the CDP bridge (reuse the known one and refresh targets when possible). */
  async function refreshBridge(force = false): Promise<BrowserBridge> {
    const settings = ensureSettings()
    // While unavailable, the UI polls status every few seconds: reuse the last
    // probe for 5s to avoid repeatedly scanning.
    if (
      !force &&
      !runtime.bridge.available &&
      runtime.lastDiscoverAt > 0 &&
      Date.now() - runtime.lastDiscoverAt < 5000
    ) {
      return runtime.bridge
    }
    if (!force && runtime.bridge.available) {
      try {
        const webviews = await listWebviews(runtime.bridge.port as number)
        runtime.bridge.targets = webviewSummaries(webviews)
        runtime.bridge.checkedAt = Date.now()
        return runtime.bridge
      } catch (error) {
        runtime.bridge.available = false
        runtime.bridge.error = error instanceof Error ? error.message : String(error)
      }
    }
    const discovered = await discoverBridge({
      port: settings.cdpPort,
      userDataDir: expandHomePath(settings.userDataDir),
    })
    runtime.bridge = {
      available: discovered.available,
      port: discovered.port,
      source: discovered.source,
      version: discovered.version,
      userDataDir: discovered.userDataDir,
      targets: webviewSummaries(discovered.targets),
      checkedAt: Date.now(),
      error: discovered.error,
      hint: discovered.hint,
    }
    runtime.lastDiscoverAt = Date.now()
    return runtime.bridge
  }

  /** Inject the current jar into the given webview targets; reload rules are set by the caller. */
  async function injectTargets(
    webviews: WebviewTarget[],
    settings: BrowserCookieConfig,
  ): Promise<any[]> {
    const jar = runtime.jar
    const results: any[] = []
    if (jar.cdpCookies.length === 0) return results
    for (const target of webviews) {
      const firstTime = !runtime.injected.has(target.id)
      const realUrl =
        Boolean(target.url) && target.url !== 'about:blank' && !target.url.startsWith('about:')
      // target.url may already be DSH's pending navigation address; injectToTarget
      // waits until the guest has really loaded before reloading, so DSH's
      // first loadURL is never interrupted.
      const reload = firstTime && settings.reloadAfterInject && realUrl
      const result = await injectToTarget({ target, cookies: jar.cdpCookies as any, reload })
      results.push(result)
      if (result.ok && result.count > 0) {
        runtime.injected.set(target.id, { url: target.url, at: Date.now() })
      } else if (result.count > 0) {
        // Some cookies reached the partition even though the batch reported
        // failures. Keep the target tracked so a later filter change/unmount
        // revokes them, and leave it fresh so the next tick retries.
        runtime.injected.set(target.id, { url: target.url, at: Date.now(), partial: true })
      }
    }
    return results
  }

  function summarizeInjectResults(results: any[]): LastInjectState {
    const ok = results.length > 0 && results.every(result => result.ok)
    runtime.lastInject = {
      at: Date.now(),
      ok,
      count: runtime.jar.cdpCookies.length,
      targets: results,
      error: ok ? null : results.find(result => !result.ok)?.error || '注入失败',
    }
    return runtime.lastInject
  }

  /** Manual "sync and inject": force a cookie database read, then inject every existing webview. */
  async function syncAndInject(): Promise<{ ok: boolean; error?: string | null; targets: any[] }> {
    const settings = ensureSettings()
    const jar = await ensureJar(true)
    const currentFilterKey = filterKeyOf(ensureSettings())
    if (!jar.loaded || jar.error || jar.filterKey !== currentFilterKey || jar.cdpCookies.length === 0) {
      const error = jar.error
        || (jar.filterKey !== currentFilterKey
          ? '共享设置已变化，请重试。'
          : '没有可注入的 Cookie（请检查来源、共享范围或会话 Cookie 开关）。')
      runtime.lastInject = {
        at: Date.now(),
        ok: false,
        count: jar.cdpCookies.length,
        targets: [],
        error,
      }
      return { ok: false, error, targets: [] }
    }
    if (staleInjections.length > 0) await flushStaleInjection()
    const bridge = await refreshBridge(runtime.bridge.available ? false : true)
    if (!bridge.available) {
      runtime.lastInject = {
        at: Date.now(),
        ok: false,
        count: runtime.jar.cdpCookies.length,
        targets: [],
        error: bridge.error,
      }
      return { ok: false, error: bridge.error, targets: [] }
    }
    let webviews: WebviewTarget[] = []
    try {
      webviews = await listWebviews(bridge.port as number)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), targets: [] }
    }
    runtime.injecting = true
    let results: any[] = []
    try {
      results = await injectTargets(webviews, settings)
    } finally {
      runtime.injecting = false
    }
    const summary = summarizeInjectResults(results)
    return { ok: summary.ok === true, error: summary.error, targets: results }
  }

  /** Auto-injection loop: when the bridge is available, inject each new webview once. */
  async function tick(): Promise<void> {
    if (tickRunning) return
    tickRunning = true
    try {
    const settings = ensureSettings()
    if (!settings.autoInject || runtime.injecting) return
    if (staleInjections.length > 0) await flushStaleInjection()
    if (!runtime.bridge.available) {
      if (Date.now() - runtime.lastDiscoverAt < DISCOVER_RETRY_MS) return
      await refreshBridge(true)
      if (!runtime.bridge.available) return
    }
    let webviews: WebviewTarget[] = []
    try {
      webviews = await listWebviews(runtime.bridge.port as number)
    } catch (error) {
      runtime.bridge.available = false
      runtime.bridge.error = error instanceof Error ? error.message : String(error)
      return
    }
    runtime.bridge.targets = webviewSummaries(webviews)
    runtime.bridge.checkedAt = Date.now()
    const alive = new Set(webviews.map(target => target.id))
    for (const id of [...runtime.injected.keys()]) if (!alive.has(id)) runtime.injected.delete(id)
    const freshTargets = webviews.filter(target => {
      const injected = runtime.injected.get(target.id)
      return injected === undefined || injected.partial === true
    })
    if (freshTargets.length === 0) return
    const jar = await ensureJar(false)
    if (!jar.loaded || jar.error || jar.cdpCookies.length === 0) return
    runtime.injecting = true
    try {
      const results = await injectTargets(freshTargets, settings)
      summarizeInjectResults(results)
    } finally {
      runtime.injecting = false
    }
    } finally {
      tickRunning = false
    }
  }

  /** Build the auto-bridge relaunch script (body lives in relaunch-shell.ts, unit-testable). */
  function relaunchShell(input: {
    logFile: string
    port: number
    appBundle?: string
    executableName?: string
  }): string {
    return buildRelaunchScript({
      appBundle: input.appBundle || '/Applications/DeepSeek Harness.app',
      executableName: input.executableName || 'DeepSeek Harness',
      port: input.port,
      logFile: input.logFile,
      resultFile: join(runtime.settingsDir, RELAUNCH_RESULT_FILE),
    })
  }

  /** Relaunch DSH with a debugging port (detached; survives the app exit). */
  async function relaunchWithBridge(overrides: {
    appBundle?: string
    executableName?: string
  } = {}): Promise<{ ok: boolean; port: number; logPath: string; error?: string }> {
    const settings = ensureSettings()
    const port = settings.cdpPort > 0 ? settings.cdpPort : 9222
    const logFile = join(runtime.settingsDir, 'relaunch.log')
    // Clear the old result so the next startup does not treat last round's
    // success/failure as this round's.
    await clearRelaunchResult(runtime.settingsDir).catch(() => {})
    const script = relaunchShell({
      logFile,
      port,
      appBundle: overrides.appBundle,
      executableName: overrides.executableName,
    })
    try {
      const child = spawn('/bin/zsh', ['-c', script], {
        detached: true,
        stdio: 'ignore',
        cwd: homedir(),
      })
      child.unref()
      return { ok: true, port, logPath: logFile }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, port, logPath: logFile, error: message }
    }
  }

  /**
   * Read the host parent (Electron main process) command line to recognise
   * whether it is the DSH desktop app and whether it was started with a
   * debugging port. This is the only criterion for an automatic relaunch:
   * only a confirmed desktop app without the port is relaunched.
   */
  async function detectHostParent(): Promise<any> {
    if (runtime.parentInfo !== null) return runtime.parentInfo
    const pid = Number(process.ppid)
    const command = await new Promise<string>(resolve => {
      if (!Number.isInteger(pid) || pid <= 1) return resolve('')
      execFile(
        '/bin/ps',
        ['-ww', '-o', 'command=', '-p', String(pid)],
        { timeout: 2000, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          resolve(error ? '' : String(stdout || ''))
        },
      )
    })
    runtime.parentInfo = {
      ...parseHostParentCommand(command),
      command: String(command).trim().slice(0, 500),
    }
    return runtime.parentInfo
  }

  /**
   * Startup self-check: when the DSH desktop app was not started with
   * `--remote-debugging-port`, relaunch it with the port once, so normal startup
   * works without manual steps. `$DSH_HOME/browser-plus/auto-bridge.json` is the
   * debounce marker that prevents restart loops.
   */
  async function runAutoBridge(): Promise<void> {
    if (runtime.autoBridge.checked === true) return
    runtime.autoBridge.checked = true
    try {
      const settings = ensureSettings()
      if (settings.autoBridge !== true) {
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: false,
          action: 'skip',
          reason: 'disabled',
        }
        return
      }
      const parent = await detectHostParent()
      const storedMarker = await readAutoBridgeMarker(runtime.settingsDir)
      // The relaunch shell writes a result file (ok/failed): when it is newer
      // than the marker, merge it in so "last attempt failed" can retry after a
      // minute instead of waiting for the full guard window.
      const lastResult = await readRelaunchResult(runtime.settingsDir)
      const marker: AutoBridgeMarker | null =
        lastResult !== null && (storedMarker === null || lastResult.at >= (storedMarker.lastAt || 0))
          ? {
              ...(storedMarker || { attempts: 0, lastAt: 0, port: null }),
              outcome: lastResult.outcome,
              resultAt: lastResult.at,
            }
          : storedMarker
      const outcome = marker && marker.outcome ? marker.outcome : null
      const plan = planAutoBridge({
        platform: platform(),
        settings,
        parent,
        marker,
        now: Date.now(),
      })
      if (plan.action === 'reset') {
        await clearAutoBridgeMarker(runtime.settingsDir)
        await clearRelaunchResult(runtime.settingsDir).catch(() => {})
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: settings.autoBridge === true,
          action: 'already-ported',
          reason: plan.reason,
          attempts: 0,
          lastAt: plan.lastAt,
          lastOutcome: outcome,
          maxAttempts: AUTO_BRIDGE_MAX_ATTEMPTS,
        }
        log('调试端口已在启动参数中，自动桥接无需重启')
        return
      }
      if (plan.action === 'skip') {
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: settings.autoBridge === true,
          action: 'skip',
          reason: plan.reason,
          attempts: plan.attempts,
          lastAt: plan.lastAt,
          lastOutcome: outcome,
          maxAttempts: AUTO_BRIDGE_MAX_ATTEMPTS,
        }
        if (plan.reason === 'recent-attempt') {
          const failed = outcome === 'failed'
          log(
            failed
              ? `自动桥接：上次自动重启未把调试端口带起来（${Math.round((Date.now() - (plan.lastAt || 0)) / 1000)}s 前）；本实例保持现状，下次启动会自动重试`
              : `自动桥接：最近 ${Math.round(AUTO_BRIDGE_GUARD_MS / 60000)} 分钟内已尝试过重启，跳过以避免循环`,
          )
        }
        if (plan.reason === 'max-attempts') {
          log(`自动桥接：连续 ${AUTO_BRIDGE_MAX_ATTEMPTS} 次未成功，进入长冷却；之后的下一次启动会再自动尝试`)
        }
        return
      }
      // relaunch: make sure the parent path can be relaunched (otherwise exit without reopening).
      const appBundle = parent.appBundle
      const executableName = parent.executableName
      if (typeof appBundle !== 'string' || typeof executableName !== 'string') {
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: true,
          action: 'skip',
          reason: 'no-app-path',
          attempts: plan.attempts,
          lastAt: plan.lastAt,
        }
        log('自动桥接：无法从父进程识别 DSH 应用路径，跳过自动重启')
        return
      }
      try {
        await stat(join(appBundle, 'Contents', 'MacOS', executableName))
      } catch {
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: true,
          action: 'skip',
          reason: 'app-path-missing',
          attempts: plan.attempts,
          lastAt: plan.lastAt,
        }
        log(`自动桥接：应用路径不存在（${appBundle}），跳过自动重启`)
        return
      }
      const port = settings.cdpPort > 0 ? settings.cdpPort : 9222
      const marked = await writeAutoBridgeMarker(runtime.settingsDir, {
        attempts: plan.attempts,
        lastAt: plan.lastAt,
        port,
        outcome: null,
      })
      if (!marked) {
        // Without a marker we would restart on every startup: skip instead.
        runtime.autoBridge = {
          ...runtime.autoBridge,
          enabled: true,
          action: 'skip',
          reason: 'marker-write-failed',
          attempts: plan.attempts,
          lastAt: plan.lastAt,
        }
        log('自动桥接：无法写入防循环标记，跳过自动重启')
        return
      }
      runtime.autoBridge = {
        ...runtime.autoBridge,
        enabled: true,
        action: 'relaunching',
        reason: plan.reason,
        attempts: plan.attempts,
        lastAt: plan.lastAt,
        port,
        lastOutcome: outcome,
        maxAttempts: AUTO_BRIDGE_MAX_ATTEMPTS,
        error: null,
      }
      log(`未检测到调试端口：自动以 --remote-debugging-port=${port} 重启 DSH（第 ${plan.attempts} 次）`)
      const result = await relaunchWithBridge({ appBundle, executableName })
      if (!result.ok) {
        runtime.autoBridge = {
          ...runtime.autoBridge,
          action: 'failed',
          error: result.error || '重启命令执行失败',
        }
        log(`自动桥接重启失败：${result.error || '未知原因'}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      runtime.autoBridge = { ...runtime.autoBridge, action: 'error', error: message }
      log(`自动桥接自检失败：${message}`)
    }
  }

  function jarState(): Record<string, unknown> {
    const jar = runtime.jar
    return {
      loaded: jar.loaded,
      count: jar.summary ? jar.summary.count : 0,
      domainCount: jar.summary ? jar.summary.domainCount : 0,
      httpOnly: jar.summary ? jar.summary.httpOnly : 0,
      secure: jar.summary ? jar.summary.secure : 0,
      session: jar.summary ? jar.summary.session : 0,
      topDomains: jar.summary ? jar.summary.topDomains : [],
      browser: jar.browser,
      profile: jar.profile,
      profileName: jar.profileName,
      loadedAt: jar.loadedAt || null,
      durationMs: jar.durationMs,
      error: jar.error,
    }
  }

  function bridgeState(): Record<string, unknown> {
    const bridge = runtime.bridge
    return {
      available: bridge.available,
      port: bridge.port,
      source: bridge.source,
      version: bridge.version,
      userDataDir: bridge.userDataDir,
      targets: bridge.targets,
      checkedAt: bridge.checkedAt || null,
      error: bridge.error,
      hint: bridge.hint,
    }
  }

  function platformState(): Record<string, unknown> {
    const os = platform()
    const jarError = runtime.jar.error || ''
    const keychain =
      /keychain|钥匙串|security/i.test(jarError) ? 'denied' : runtime.jar.loaded ? 'ok' : 'unknown'
    return {
      os,
      supported: os === 'darwin',
      keychain,
      note:
        os === 'darwin'
          ? ''
          : '当前版本只支持在 macOS 上解密 Chrome/Edge 的 Cookie（Windows 需另接 DPAPI，暂未实现）。',
    }
  }

  async function getState({ refresh = false }: { refresh?: boolean } = {}): Promise<Record<string, unknown>> {
    const settings = ensureSettings()
    const browsers = await ensureCatalog(refresh)
    await refreshBridge(refresh)
    if (refresh || !runtime.jar.loaded) await ensureJar(refresh)
    const source = pickSource(settings, browsers)
    return {
      ok: true,
      platform: platformState(),
      settings,
      browsers,
      activeSource: source,
      bridge: bridgeState(),
      jar: jarState(),
      lastInject: runtime.lastInject,
      autoBridge: runtime.autoBridge,
      host:
        runtime.parentInfo === null
          ? null
          : {
              isDesktopApp: runtime.parentInfo.isDesktopApp,
              hasDebugPort: runtime.parentInfo.hasDebugPort,
              debugPort: runtime.parentInfo.port,
              appBundle: runtime.parentInfo.appBundle,
              executableName: runtime.parentInfo.executableName,
            },
    }
  }

  // ── HTTP API (browser-half status page) ────────────────────────────────

  const MAX_ACTION_BODY_BYTES = 16 * 1024

  class HttpError extends Error {
    readonly status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }

  function jsonResponse(body: unknown, code = 200): Response {
    return new Response(JSON.stringify(body), {
      status: code,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
    const declared = Number(request.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, '请求体过大。')
    }
    if (request.body === null) return ''
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new HttpError(413, '请求体过大。')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(merged)
  }

  async function readJsonRequest(request: Request): Promise<Record<string, any>> {
    const text = (await readTextLimited(request, MAX_ACTION_BODY_BYTES)).trim()
    if (!text) return {}
    try {
      const parsed = JSON.parse(text)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  const handleState = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url || '/', 'http://localhost')
      const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') || ''))
      return jsonResponse(await getState({ refresh }))
    } catch (error) {
      return jsonResponse(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        500,
      )
    }
  }

  const handleAction = async (request: Request): Promise<Response> => {
    try {
      const body = await readJsonRequest(request)
      const action = String(body.action || '')
      if (action === 'sync') {
        const result = await syncAndInject()
        return jsonResponse({
          ok: result.ok,
          message: result.ok ? `已注入 ${runtime.jar.cdpCookies.length} 条 Cookie` : result.error,
          state: await getState({}),
        })
      }
      if (action === 'inject') {
        const settings = ensureSettings()
        const jar = await ensureJar(false)
        if (!jar.loaded || jar.error || jar.cdpCookies.length === 0) {
          return jsonResponse({
            ok: false,
            error: jar.error || '没有可注入的 Cookie（请检查来源、共享范围或会话 Cookie 开关）。',
            state: await getState({}),
          })
        }
        const bridge = await refreshBridge(runtime.bridge.available ? false : true)
        if (!bridge.available) {
          return jsonResponse({ ok: false, error: bridge.error, state: await getState({}) })
        }
        const webviews = await listWebviews(bridge.port as number)
        runtime.injecting = true
        let results: any[] = []
        try {
          results = await injectTargets(webviews, settings)
        } finally {
          runtime.injecting = false
        }
        const summary = summarizeInjectResults(results)
        return jsonResponse({
          ok: summary.ok,
          message: summary.ok
            ? `已注入 ${jar.cdpCookies.length} 条 Cookie → ${results.length} 个标签`
            : summary.error,
          state: await getState({}),
        })
      }
      if (action === 'rescan') {
        runtime.catalog.at = 0
        runtime.lastDiscoverAt = 0
        runtime.bridge.checkedAt = 0
        return jsonResponse({ ok: true, message: '已重新扫描', state: await getState({ refresh: true }) })
      }
      return jsonResponse({ ok: false, error: `未知 action：${action || '(空)'}` }, 400)
    } catch (error) {
      return jsonResponse(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        error instanceof HttpError ? error.status : 500,
      )
    }
  }

  ctx.inject(['connection'], connectionCtx => {
    const connection = connectionCtx.get('connection') as
      | {
          fetch?: {
            register(route: {
              path: string
              methods: string[]
              requestBody: 'buffered'
              fetch: (request: Request) => Promise<Response>
            }): unknown
          }
        }
      | undefined
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return
    // Register inside Connection's authenticated `/api` fence instead of
    // calling the bare webServer. DSH 0.4 enforces route auth centrally; older
    // host-webserver builds do not, so a direct exact route there would be
    // reachable without authentication. The Fetch handler is owner-scoped and
    // follows this component row's lifecycle.
    connection.fetch.register({
      path: `${API_PREFIX}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handleState,
    })
    connection.fetch.register({
      path: `${API_PREFIX}/action`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handleAction,
    })
    log('HTTP API 已注册：/api/dsh-plugins-plus/browser/{state,action}')
  })

  // ── Agent tool `browser_plus` ─────────────────────────────────────────

  const textOutput = () => ({
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render: (_args: unknown, value: { text?: string } | undefined) => [
      { type: 'text', text: String(value && value.text ? value.text : '') },
    ],
  })

  function statusText(state: any): string {
    const lines: string[] = []
    const bridge = state.bridge
    lines.push(
      bridge.available
        ? `CDP 桥：可用 · 端口 ${bridge.port} · ${bridge.targets.length} 个内置浏览器标签（${bridge.version || 'Electron'}）`
        : `CDP 桥：未启用 — ${bridge.error || '未知原因'}`,
    )
    if (!bridge.available) {
      lines.push('自动启用：插件会在 DSH 启动时自动带调试端口重启一次（无需任何操作）；失败会在下次启动自动重试。')
      lines.push('日志：$DSH_HOME/browser-plus/relaunch.log')
    }
    const jar = state.jar
    lines.push(
      jar.loaded
        ? `Cookie：${jar.count} 条 / ${jar.domainCount} 个域名（HttpOnly ${jar.httpOnly}，会话 ${jar.session}）· 来源 ${state.activeSource ? state.activeSource.label : '未知'}`
        : `Cookie：尚未读取${jar.error ? `（${jar.error}）` : ''}`,
    )
    lines.push(
      `自动注入：${state.settings.autoInject ? '开' : '关'}｜共享范围：${state.settings.scope === 'all' ? '全部域名' : `指定 ${state.settings.domains.length} 个域名`}`,
    )
    const auto = state.autoBridge
    if (auto) {
      const actionLabels: Record<string, string> = {
        pending: '等待自检',
        'already-ported': '启动参数已带调试端口',
        skip: `跳过（${auto.reason || '未知原因'}）`,
        relaunching: `已自动带端口重启（第 ${auto.attempts} 次）`,
        failed: `自动重启失败（${auto.error || '未知原因'}）`,
        error: `自检失败（${auto.error || '未知原因'}）`,
      }
      lines.push(
        `自动启用桥接：${auto.enabled === false ? '关' : '开'}｜${actionLabels[auto.action] || auto.action}` +
          (auto.port ? `｜端口 ${auto.port}` : ''),
      )
      if (auto.action === 'skip' && auto.reason === 'recent-attempt') {
        lines.push('（最近自动重启过，本次跳过以避免循环；下次启动会自动重试）')
      }
    }
    if (state.lastInject && state.lastInject.at) {
      lines.push(
        `上次注入：${new Date(state.lastInject.at).toLocaleString()} · ${state.lastInject.ok ? '成功' : `失败（${state.lastInject.error}）`} · ${state.lastInject.targets.length} 个标签`,
      )
    }
    return lines.join('\n')
  }

  ctx.inject(['tools'], toolsCtx => {
    const tools = toolsCtx.get('tools') as
      | { register(definition: Record<string, unknown>): () => void }
      | undefined
    if (tools === undefined || typeof tools.register !== 'function') return
    const dispose = tools.register({
      name: 'browser_plus',
      description: [
        'Browser Plus：管理「把用户 Chrome/Edge 的登录 Cookie 注入 DSH 内置浏览器」的桥接。',
        'status：CDP 桥 / cookie 来源 / 自动注入状态（不含任何 cookie 名值）；',
        'sync：重读用户浏览器 Cookie 并注入当前所有内置浏览器标签；',
        'domains：列出同步范围内 cookie 最多的域名（只给域名与条数）。',
        '只在用户要求"免登录 / 共享 cookie / 内置浏览器登录态"时使用。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'sync', 'domains'], description: '要执行的动作' },
        },
        required: ['action'],
      },
      output: textOutput(),
      async execute(args: any): Promise<{ text: string }> {
        try {
          const action = String((args && args.action) || 'status')
          if (action === 'sync') {
            const result = await syncAndInject()
            const state = await getState({})
            const lines = [
              result.ok
                ? `已同步并注入：${runtime.jar.cdpCookies.length} 条 Cookie → ${result.targets.length} 个标签`
                : `注入失败：${result.error}`,
            ]
            for (const item of result.targets) {
              lines.push(
                `- ${item.ok ? '✓' : '✗'} ${item.url || item.id}${item.reloaded ? '（已刷新页面）' : ''}${item.ok ? '' : `：${item.error}`}`,
              )
            }
            lines.push('', statusText(state))
            return { text: lines.join('\n') }
          }
          if (action === 'domains') {
            await ensureJar(false)
            if (!runtime.jar.loaded) {
              return { text: `Cookie 尚未读取：${runtime.jar.error || '未知原因'}` }
            }
            const top = runtime.jar.summary ? runtime.jar.summary.topDomains : []
            const lines = [
              `同步范围内共 ${runtime.jar.summary?.count ?? 0} 条 Cookie / ${runtime.jar.summary?.domainCount ?? 0} 个域名，Top ${top.length}：`,
            ]
            for (const item of top) lines.push(`- ${item.domain}  ${item.count} 条`)
            return { text: lines.join('\n') }
          }
          const state = await getState({ refresh: false })
          return { text: statusText(state) }
        } catch (error) {
          return {
            text: `browser_plus 执行失败：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      },
    })
    const effect = (toolsCtx as unknown as { effect?: (run: () => () => void) => unknown }).effect
    if (typeof effect === 'function') effect.call(toolsCtx, () => () => dispose())
  })

  // ── Auto-injection loop ────────────────────────────────────────────────

  ctx.effect(() => {
    let stopped = false
    const run = async (): Promise<void> => {
      if (stopped) return
      try {
        await tick()
      } catch (error) {
        log(`自动注入循环错误：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const timer = setInterval(run, POLL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    void run()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  })

  // Disabling/reloading the component must stop sharing too: remove the
  // cookies this row wrote into the in-memory browser partitions.
  ctx.effect(() => () => {
    if (staleInjections.length === 0 && runtime.jar.cdpCookies.length > 0 && runtime.injected.size > 0) {
      staleInjections.push({
        cookies: runtime.jar.cdpCookies.slice(),
        targetIds: new Set(runtime.injected.keys()),
        port: runtime.bridge.port,
      })
    }
    return flushStaleInjection()
  })

  // Startup self-check: relaunch with a debugging port when the desktop app
  // started without one, so normal startup needs no manual steps.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void runAutoBridge()
    }, AUTO_BRIDGE_DELAY_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearTimeout(timer)
  })
}

// Exported for the smoke checks (host entry exports do not affect the plugin API).
export { filterCookies, summarize, toCdpCookie } from './cookie-source.ts'
export { planAutoBridge, parseHostParentCommand } from './auto-bridge.ts'
export { buildRelaunchScript } from './relaunch-shell.ts'
export { deleteCookiesFromTarget, injectToTarget } from './cdp.ts'
