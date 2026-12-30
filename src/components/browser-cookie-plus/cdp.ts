/**
 * CDP debugging bridge: discovers the local DSH desktop app's DevTools endpoint,
 * lists built-in browser webview targets, and writes cookies into a target's
 * partition with `Network.setCookies`.
 *
 * Evidence (Electron 44 / Chromium 152):
 * - with `--remote-debugging-port=<port>`, built-in browser webviews appear as
 *   `type: "webview"` targets in `GET /json/list`, each with a
 *   `webSocketDebuggerUrl`; `Network.setCookies` can write HttpOnly cookies;
 * - port `0` lets Chromium pick one, written to `<userDataDir>/DevToolsActivePort`
 *   (first line port, second line `/devtools/browser/...`);
 * - the partition is an in-memory session, cleared on restart, so injection is
 *   an event-driven action per new webview target, not a persistent write.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, platform } from 'node:os'
import type { CdpCookie } from './cookie-source.ts'

const DEFAULT_USER_DATA_DIR = (() => {
  const home = homedir()
  if (platform() === 'darwin') {
    return join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop')
  }
  if (platform() === 'win32') {
    // Electron's app.getPath('userData') lives under %APPDATA% (Roaming) on
    // Windows, not %LOCALAPPDATA%.
    return join(
      process.env.APPDATA || join(home, 'AppData', 'Roaming'),
      '@deepseek-ai',
      'dsh-desktop',
    )
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), '@deepseek-ai', 'dsh-desktop')
})()

/** Desktop app renderer URL prefix, used to pick DSH among Electron apps. */
const APP_TARGET_PREFIX = 'dsh-app://'

export function defaultUserDataDir(): string {
  return DEFAULT_USER_DATA_DIR
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  const error = new Error(typeof reason === 'string' && reason ? reason : '操作已取消')
  error.name = 'AbortError'
  return error
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(abortError(signal))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  const raced: Promise<T>[] = [promise, timeout]
  if (signal) {
    raced.push(new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError(signal))
      signal.addEventListener('abort', onAbort, { once: true })
    }))
  }
  return Promise.race(raced).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  })
}

async function httpJson(url: string, timeoutMs = 500, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw abortError(signal)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Read the port from `<userDataDir>/DevToolsActivePort`. */
export async function readActivePort(userDataDir: string): Promise<number | null> {
  if (!userDataDir) return null
  try {
    const text = await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8')
    const port = Number(String(text).split(/\r?\n/)[0])
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port
    return null
  } catch {
    return null
  }
}

/** Scan the known app-data root for `DevToolsActivePort` files. */
async function scanActivePorts(signal?: AbortSignal): Promise<{ port: number; userDataDir: string; source: string }[]> {
  const roots: string[] = []
  const home = homedir()
  if (platform() === 'darwin') roots.push(join(home, 'Library', 'Application Support'))
  else if (platform() === 'win32') {
    roots.push(join(process.env.APPDATA || join(home, 'AppData', 'Roaming')))
  } else roots.push(join(process.env.XDG_CONFIG_HOME || join(home, '.config')))
  const found: { port: number; userDataDir: string; source: string }[] = []
  const MAX_NESTED_DIRS = 600
  let nestedProbed = 0
  for (const root of roots) {
    if (signal?.aborted) break
    let entries: { isDirectory(): boolean; name: string }[] = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).slice(0, 400)
    const probeDir = async (dir: string): Promise<boolean> => {
      const port = await readActivePort(dir)
      if (port === null) return false
      found.push({ port, userDataDir: dir, source: 'scan' })
      return true
    }
    // Electron userData directories may be scoped (`@deepseek-ai/dsh-desktop`),
    // so probe both direct children and one nested level (bounded).
    await Promise.all(names.map(async name => {
      if (signal?.aborted) return
      const dir = join(root, name)
      if (await probeDir(dir)) return
      let children: { isDirectory(): boolean; name: string }[] = []
      try {
        children = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      const subdirs = children.filter(entry => entry.isDirectory()).map(entry => entry.name).slice(0, 40)
      await Promise.all(subdirs.map(async sub => {
        if (signal?.aborted || nestedProbed >= MAX_NESTED_DIRS) return
        nestedProbed += 1
        await probeDir(join(dir, sub))
      }))
    }))
  }
  return found
}

/** Probe whether a port is an Electron DevTools endpoint. */
async function probePort(
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ browser: string; userAgent: string; targets: any[] } | null> {
  try {
    const version = (await httpJson(`http://127.0.0.1:${port}/json/version`, timeoutMs, signal)) as Record<string, unknown>
    const browser = String(version && version.Browser ? version.Browser : '')
    const userAgent = String(version && version['User-Agent'] ? version['User-Agent'] : '')
    // Electron's /json/version reports Browser as Chrome/x.y; Electron is in the User-Agent.
    if (!/electron/i.test(`${browser} ${userAgent}`)) return null
    const targets = await httpJson(`http://127.0.0.1:${port}/json/list`, timeoutMs, signal)
    if (!Array.isArray(targets)) return null
    return { browser, userAgent, targets }
  } catch {
    return null
  }
}

/** A CDP WebSocket is only trusted when it stays on the loopback endpoint we probed. */
function validCdpWebSocketUrl(raw: unknown, port: number): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    if (url.protocol !== 'ws:' || !loopback) return null
    if (Number(url.port) !== port) return null
    if (!url.pathname.startsWith('/devtools/')) return null
    return url.href
  } catch {
    return null
  }
}

/** Result of one bridge discovery. */
export interface BridgeDiscovery {
  available: boolean
  port: number | null
  source: string | null
  version: string | null
  userDataDir: string | null
  targets: any[]
  error: string | null
  hint: string
}

/**
 * Discover an available CDP bridge.
 * @param options - port/userDataDir overrides and probe timeout.
 */
export async function discoverBridge(options: {
  port?: number
  userDataDir?: string
  timeoutMs?: number
  signal?: AbortSignal
} = {}): Promise<BridgeDiscovery> {
  const explicitPort = Number.isInteger(options.port) && (options.port as number) > 0 ? (options.port as number) : 0
  const explicitDir = typeof options.userDataDir === 'string' ? options.userDataDir.trim() : ''
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : 500
  const signal = options.signal
  const hint = '内置浏览器 Cookie 注入需要桌面版 DSH 以 --remote-debugging-port 启动；详见本插件设置页「桥接状态」。'
  const candidates: { port: number; source: string; userDataDir: string | null }[] = []
  const seen = new Set<number>()
  const add = (port: number | null, source: string, userDataDir: string | null): void => {
    if (port === null || !Number.isInteger(port) || port <= 0 || seen.has(port)) return
    seen.add(port)
    candidates.push({ port, source, userDataDir: userDataDir || null })
  }

  add(explicitPort, 'configured', null)
  if (explicitDir) add(await readActivePort(explicitDir), 'user-data-dir', explicitDir)
  if (!explicitPort && !explicitDir) {
    add(await readActivePort(DEFAULT_USER_DATA_DIR), 'user-data-dir', DEFAULT_USER_DATA_DIR)
    for (const item of await scanActivePorts(signal)) add(item.port, item.source, item.userDataDir)
  }

  for (const candidate of candidates) {
    if (signal?.aborted) break
    const probed = await probePort(candidate.port, timeoutMs, signal)
    if (probed === null) continue
    const hasAppTarget = probed.targets.some(
      target => typeof target?.url === 'string' && target.url.startsWith(APP_TARGET_PREFIX),
    )
    // Even with an explicit port/dir, only connect to an endpoint that exposes
    // the DSH application renderer; another Electron app's webviews must never
    // receive the user's Chrome/Edge cookies.
    if (!hasAppTarget) continue
    const electron = /Electron\/([\w.-]+)/.exec(probed.userAgent)
    return {
      available: true,
      port: candidate.port,
      source: candidate.source,
      version: electron ? `Electron/${electron[1]}` : probed.browser,
      userDataDir: candidate.userDataDir || (await guessUserDataDir(candidate.port, signal)),
      targets: probed.targets,
      error: null,
      hint,
    }
  }
  return {
    available: false,
    port: explicitPort || null,
    source: null,
    version: null,
    userDataDir: explicitDir || DEFAULT_USER_DATA_DIR,
    targets: [],
    error: explicitPort
      ? `端口 ${explicitPort} 没有可用的 Electron DevTools 端点（应用未以该端口启动？）`
      : '未在本机发现 DSH 桌面应用的 DevTools 端点（应用未以 --remote-debugging-port 启动）',
    hint,
  }
}

async function guessUserDataDir(port: number, signal?: AbortSignal): Promise<string | null> {
  const scanned = await scanActivePorts(signal)
  const hit = scanned.find(item => item.port === port)
  return hit ? hit.userDataDir : null
}

/** A built-in browser webview target. */
export interface WebviewTarget {
  id: string
  url: string
  title: string
  parentId: string | null
  webSocketDebuggerUrl: string
}

/** List webview targets (built-in browser tabs) in the CDP endpoint. */
export async function listWebviews(port: number, timeoutMs = 800, signal?: AbortSignal): Promise<WebviewTarget[]> {
  const targets = (await httpJson(`http://127.0.0.1:${port}/json/list`, timeoutMs, signal)) as any[]
  if (!Array.isArray(targets)) return []
  const out: WebviewTarget[] = []
  for (const target of targets) {
    if (!target || target.type !== 'webview') continue
    const wsUrl = validCdpWebSocketUrl(target.webSocketDebuggerUrl, port)
    if (wsUrl === null) continue
    out.push({
      id: String(target.id || ''),
      url: String(target.url || ''),
      title: String(target.title || ''),
      parentId: target.parentId === undefined ? null : String(target.parentId),
      webSocketDebuggerUrl: wsUrl,
    })
  }
  return out
}

type SendFn = (method: string, params?: Record<string, unknown>, perCallTimeoutMs?: number) => Promise<any>

function openWebSocket(url: string, timeoutMs: number, signal?: AbortSignal): Promise<WebSocket> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const closeQuietly = (): void => {
      try {
        socket.close()
      } catch {
        // Ignore close failures of an unopened socket.
      }
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(socket)
    }
    const onOpen = (): void => finish()
    const onError = (): void => finish(new Error('CDP WebSocket 连接失败'))
    const onAbort = (): void => {
      closeQuietly()
      finish(abortError(signal))
    }
    const timer = setTimeout(() => {
      closeQuietly()
      finish(new Error('CDP WebSocket 打开超时'))
    }, timeoutMs)
    socket.addEventListener('open', onOpen, { once: true })
    socket.addEventListener('error', onError, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function makeSender(socket: WebSocket, timeoutMs: number, signal?: AbortSignal): SendFn {
  let id = 0
  const pending = new Map<number, { resolve: (message: any) => void; reject: (error: Error) => void }>()
  const failPending = (error: Error): void => {
    for (const [requestId, entry] of pending) {
      pending.delete(requestId)
      entry.reject(error)
    }
  }
  socket.addEventListener('close', () => failPending(new Error('CDP WebSocket 已关闭')))
  socket.addEventListener('error', () => failPending(new Error('CDP WebSocket 连接错误')))
  socket.addEventListener('message', event => {
    let message: any
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message && typeof message.id === 'number' && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      entry?.resolve(message)
    }
  })
  return function send(method, params = {}, perCallTimeoutMs = timeoutMs) {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const requestId = ++id
    return withTimeout(
      new Promise<any>((resolve, reject) => {
        pending.set(requestId, { resolve, reject })
        try {
          socket.send(JSON.stringify({ id: requestId, method, params }))
        } catch (error) {
          pending.delete(requestId)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }),
      perCallTimeoutMs,
      `${method} 超时`,
      signal,
    ).finally(() => pending.delete(requestId))
  }
}

/**
 * Reload the guest document from inside the guest.
 *
 * Never use `Page.reload`: on Electron 44's built-in `<webview>` target it also
 * reloads the HOST DSH page (the UI flashes and the Browser tab falls back to
 * its restore checkpoint). `Runtime.evaluate('location.reload()')` only runs in
 * the guest document and returns immediately.
 */
async function reloadGuest(send: SendFn): Promise<boolean> {
  const reloaded = await send('Runtime.evaluate', {
    expression: 'location.reload()',
    awaitPromise: false,
  }).catch(() => null)
  return Boolean(reloaded && !reloaded.error && !reloaded.result?.exceptionDetails)
}

/** Wait at most 15s for the page, polling every 200ms; settle 200ms before reloading. */
const RELOAD_SETTLE_TIMEOUT_MS = 15000
const RELOAD_SETTLE_POLL_MS = 200
const RELOAD_SETTLE_GRACE_MS = 200

/** Read the guest document's committed URL and readyState. */
async function readGuestDocument(send: SendFn): Promise<{ href: string; ready: string } | null> {
  const response = await send('Runtime.evaluate', {
    expression: '({ href: String(location.href), ready: String(document.readyState) })',
    returnByValue: true,
  }).catch(() => null)
  const value = response?.result?.result?.value
  if (!value || typeof value !== 'object') return null
  return { href: String(value.href || ''), ready: String(value.ready || '') }
}

/**
 * Wait until the guest is really sitting on a loaded real web page, then reload
 * from inside the guest.
 *
 * Why wait: DSH opens a new tab with `src=about:blank#lease`, then `loadURL(target)`
 * after dom-ready; `/json/list` already reports the target URL before commit,
 * and `loadURL()` resolves only after the load finishes. Reloading earlier
 * aborts that first navigation (`ERR_ABORTED`): DSH only checks `error.code`, so
 * the Browser tab shows "页面加载失败；请刷新重试或在系统浏览器中打开。", or
 * stays on about:blank if the reload happened before commit. If the page has
 * not loaded within the timeout, give up (better not to reload than to break DSH).
 */
async function reloadWhenSettled(
  send: SendFn,
  {
    timeoutMs = RELOAD_SETTLE_TIMEOUT_MS,
    pollMs = RELOAD_SETTLE_POLL_MS,
    graceMs = RELOAD_SETTLE_GRACE_MS,
    signal,
  }: { timeoutMs?: number; pollMs?: number; graceMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal?.aborted) throw abortError(signal)
    const state = await readGuestDocument(send)
    if (state && state.ready === 'complete' && /^https?:\/\//i.test(state.href)) {
      if (graceMs > 0) await abortableDelay(graceMs, signal)
      if (signal?.aborted) throw abortError(signal)
      return reloadGuest(send)
    }
    if (Date.now() >= deadline) return false
    await abortableDelay(pollMs, signal)
  }
}

/** One target's injection outcome. */
export interface InjectResult {
  id: string
  url: string
  ok: boolean
  count: number
  failed: number
  reloaded: boolean
  error: string | null
}

/**
 * Write a cookie list into one webview target's partition.
 * First tries the batch `Network.setCookies`; if the whole batch is rejected,
 * falls back to per-cookie `Network.setCookie`.
 */
export async function injectToTarget(input: {
  target: WebviewTarget
  cookies: Record<string, unknown>[]
  reload?: boolean
  timeoutMs?: number
  connect?: (url: string, timeoutMs?: number, signal?: AbortSignal) => Promise<WebSocket>
  reloadTimeoutMs?: number
  reloadPollMs?: number
  signal?: AbortSignal
}): Promise<InjectResult> {
  const {
    target,
    cookies,
    reload = false,
    timeoutMs = 6000,
    connect = openWebSocket,
    reloadTimeoutMs = RELOAD_SETTLE_TIMEOUT_MS,
    reloadPollMs = RELOAD_SETTLE_POLL_MS,
    signal,
  } = input
  const result: InjectResult = {
    id: target?.id ?? '',
    url: target?.url ?? '',
    ok: false,
    count: 0,
    failed: 0,
    reloaded: false,
    error: null,
  }
  if (!target || typeof target.webSocketDebuggerUrl !== 'string') {
    result.error = '无效的 webview 目标'
    return result
  }
  if (!Array.isArray(cookies) || cookies.length === 0) {
    result.error = '没有可注入的 Cookie'
    return result
  }
  if (signal?.aborted) {
    result.error = abortError(signal).message
    return result
  }
  let socket: WebSocket | undefined
  try {
    socket = await withTimeout(connect(target.webSocketDebuggerUrl, 3000, signal), timeoutMs, 'CDP 连接超时', signal)
    const send = makeSender(socket, 4000, signal)
    const enabled = await send('Network.enable', {})
    if (enabled.error) throw new Error(`Network.enable 失败：${enabled.error.message || 'unknown'}`)
    if (signal?.aborted) throw abortError(signal)
    const batch = await send('Network.setCookies', { cookies }, 15000)
    if (batch.error) {
      // The batch was rejected (usually one malformed cookie field): write each
      // cookie separately and skip failures.
      for (const cookie of cookies) {
        if (signal?.aborted) throw abortError(signal)
        const one = await send('Network.setCookie', cookie).catch(() => null)
        if (one && one.result && one.result.success) result.count += 1
        else result.failed += 1
      }
      if (result.count === 0) throw new Error(`写入全部失败：${batch.error.message || 'unknown'}`)
    } else {
      result.count = cookies.length
    }
    if (reload) {
      result.reloaded = await reloadWhenSettled(send, {
        timeoutMs: reloadTimeoutMs,
        pollMs: reloadPollMs,
        signal,
      })
    }
    const partial = result.failed > 0
    result.ok = !partial
    if (partial) result.error = `部分 Cookie 写入失败：${result.failed}/${cookies.length}`
    return result
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    return result
  } finally {
    if (socket !== undefined) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    }
  }
}

/**
 * Remove the cookies this plugin previously wrote into one webview partition.
 * Only the supplied cookie keys are deleted, so unrelated logins created by
 * the user inside the built-in browser are left alone.
 */
export async function deleteCookiesFromTarget(input: {
  target: WebviewTarget
  cookies: readonly CdpCookie[]
  timeoutMs?: number
  connect?: (url: string, timeoutMs?: number, signal?: AbortSignal) => Promise<WebSocket>
  signal?: AbortSignal
}): Promise<{ removed: number; failed: number }> {
  const { target, cookies, timeoutMs = 6000, connect = openWebSocket, signal } = input
  if (!target || typeof target.webSocketDebuggerUrl !== 'string' || cookies.length === 0) {
    return { removed: 0, failed: 0 }
  }
  let socket: WebSocket | undefined
  let removed = 0
  let failed = 0
  let processed = 0
  try {
    socket = await withTimeout(connect(target.webSocketDebuggerUrl, 3000, signal), timeoutMs, 'CDP 连接超时', signal)
    const send = makeSender(socket, 4000, signal)
    const enabled = await send('Network.enable', {})
    if (enabled.error) throw new Error(`Network.enable 失败：${enabled.error.message || 'unknown'}`)
    for (const cookie of cookies) {
      if (signal?.aborted) throw abortError(signal)
      if (!cookie.name || (!cookie.url && !cookie.domain)) {
        failed += 1
        processed += 1
        continue
      }
      const params: Record<string, unknown> = { name: cookie.name }
      if (cookie.url) params.url = cookie.url
      else {
        params.domain = cookie.domain
        params.path = cookie.path || '/'
      }
      if (cookie.partitionKey) params.partitionKey = cookie.partitionKey
      const response = await send('Network.deleteCookies', params).catch(() => null)
      processed += 1
      if (response && !response.error) removed += 1
      else failed += 1
    }
  } catch {
    failed += cookies.length - processed
  } finally {
    if (socket !== undefined) {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    }
  }
  return { removed, failed }
}

export { APP_TARGET_PREFIX }
