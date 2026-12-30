/**
 * notify-plus activator row — @sidleo3/dsh-plugins-plus/notify-plus
 *
 * Host half of the system-notification component, merged from the standalone
 * `@sidleo3/dsh-notify` plugin. It listens to three Host signals:
 * - `session/event` with `turn/end` — one turn finished (completed / error / aborted);
 * - `user-questions/request` — the model asks the user to answer (`ask_user_question`);
 * - `approval/request` — a tool call waits for approval.
 *
 * Three delivery channels:
 * - every stored Web Push subscription (iOS 16.4+ Home Screen web app, Android
 *   Chrome) receives an encrypted push shown by the Service Worker, even while
 *   the phone is locked or the page is suspended;
 * - a subscribed page receives the message over the WebSocket
 *   `/api/dsh-plugins-plus/notify/socket` and shows a clickable Web Notification;
 * - with no notifiable page connected (pure Host / window closed / page
 *   without notification permission) it falls back to the system command
 *   (macOS `osascript`, Linux `notify-send`), which cannot jump back.
 *
 * Before Web Push / the system command is sent, every connected page is asked
 * which session is in focus. If any answers "this session, foreground", both
 * are skipped at the source (never suppress inside the Service Worker: iOS
 * WebKit counts a push without showNotification as a silent push and revokes
 * the subscription after three). No answer means notify as usual. A completed
 * turn whose active goal is armed is a goal-round boundary, not a finished
 * session, so it sends no "completed" notification.
 *
 * Both waterfall listeners MUST be registered with `prepend` and call
 * `return next()`: the Web composition's `@deepseek-ai/dsh-api-remotes`
 * claims the whole waterfall, so a listener registered after it never sees
 * the request.
 *
 * Subagent sessions (`origin === 'subagent'`) are deliberately silent for
 * turn-end, user-question and approval events alike.
 *
 * The Host↔page socket has a heartbeat: each ping must be answered by any
 * client bytes (the browser's protocol pong). A socket that misses a pong is
 * excluded from notification-channel counts and focus queries after a short
 * grace period and destroyed on the next heartbeat, so a half-open page can
 * never suppress the system-command / phone fallback or hold every focus
 * query to its 1200 ms timeout. The row's disposer aborts in-flight work,
 * clears focus timers, kills system-command children and waits for delivery
 * tasks to settle.
 *
 * @module @sidleo3/dsh-plugins-plus/notify-plus
 */

import { execFile, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { pluginsPlusService } from '../../core/registry.ts'
import {
  addPushSubscription,
  ensurePushState,
  listPushSubscriptions,
  pushStatePath,
  readPushState,
  sendPushToAll,
  type PushPayload,
} from './push.ts'
import { readHostScreenState, shouldSuppressMobilePush, type HostScreenState } from './desktop-state.ts'
import { SERVICE_WORKER_SOURCE } from './service-worker.ts'
import { MAX_CLIENT_BUFFER_BYTES, MAX_CLIENT_FRAME_BYTES, parseClientFrames } from './ws-frames.ts'

export {
  addPushSubscription,
  encryptPushPayload,
  ensurePushState,
  normalizeSubscription,
  pushStatePath,
  readPushState,
  resetPushStateCache,
  sendPushToAll,
  vapidHeaders,
} from './push.ts'
export { SERVICE_WORKER_SOURCE } from './service-worker.ts'
export { parseClientFrames } from './ws-frames.ts'
export {
  parseLinuxScreenState,
  parseMacScreenState,
  parseWindowsScreenState,
  readHostScreenState,
  shouldSuppressMobilePush,
} from './desktop-state.ts'
export type { HostScreenState } from './desktop-state.ts'

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'notify-plus'

export const name = 'notify-plus'

/** Browser subscription channel; the client half opens the same path. */
const SOCKET_PATH = '/api/dsh-plugins-plus/notify/socket'
/** Read-only self-check: number of subscribed pages. */
const STATUS_PATH = '/api/dsh-plugins-plus/notify/status'
/** Service Worker script; the client registers it with scope `/`. */
const SW_PATH = '/api/dsh-plugins-plus/notify/sw.js'
/** Authenticated routes for the browser's push subscription. */
const PUSH_KEY_PATH = '/api/dsh-plugins-plus/notify/push/key'
const PUSH_SUBSCRIBE_PATH = '/api/dsh-plugins-plus/notify/push/subscribe'
/** Upper bound for one subscribe request body. */
const MAX_PUSH_BODY_BYTES = 16 * 1024
/** RFC 6455 handshake GUID. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** Maximum characters in the notification body. */
const MAX_BODY = 140
/** Maximum characters in the subtitle (session title). */
const MAX_SUBTITLE = 60
/** macOS notification sound (system-command channel only). */
const SOUND = 'Glass'
/** Timeout for one osascript / notify-send call, to bound leftover children. */
const COMMAND_TIMEOUT_MS = 5000
/** Heartbeat interval: keeps idle connections alive and prunes dead ones. */
const HEARTBEAT_MS = 20_000
/** How long after a ping an unanswered socket still counts as alive (pongs are immediate). */
const PONG_GRACE_MS = 2000
/** Minimum interval between push-state sync replies for repeated hello gestures. */
const PUSH_SYNC_INTERVAL_MS = 5000
/** How long a push waits for connected pages to confirm their focused session. */
const FOCUS_QUERY_TIMEOUT_MS = 1200
/** Notifications decision log stays small; it is a diagnosis aid only. */
const MAX_DECISION_LOG_BYTES = 128 * 1024

/** Turn end reason → notification title; `forked` is not a turn end. */
const TURN_TITLES: Record<string, string> = {
  completed: '会话完成',
  error: '会话出错',
  aborted: '会话已中止',
  blocked: '会话被拦截',
  'max-tokens': '会话达到长度上限',
  interrupted: '会话被中断',
}

/** Collapse to one line and clip. */
export function clip(text: unknown, max: number): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** WebSocket `Sec-WebSocket-Accept`: base64(sha1(key + GUID)). */
export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(`${key}${WS_GUID}`)
    .digest('base64')
}

/** 101 response written before frame exchange begins. */
export function handshakeResponse(key: string): string {
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n')
}

/** Encode one server frame from raw payload bytes (server frames are not masked). */
function encodePayloadFrame(payload: Buffer, opcode: number): Buffer {
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([head, payload])
}

/**
 * Encode a server frame (RFC 6455 server frames are not masked).
 * Only the <126 and 16-bit length branches are needed: notification bodies
 * are clipped, so a frame never needs the 64-bit length form.
 * @param text - payload; empty for a heartbeat
 * @param opcode - 1 = text frame (default), 9 = ping
 */
export function encodeFrame(text: string, opcode = 0x1): Buffer {
  return encodePayloadFrame(Buffer.from(text, 'utf8'), opcode)
}

/** Close frame payload: 16-bit status code plus an optional UTF-8 reason. */
function closePayload(code: number, reason = ''): Buffer {
  const text = Buffer.from(reason, 'utf8').subarray(0, 123)
  const payload = Buffer.alloc(2 + text.length)
  payload.writeUInt16BE(code, 0)
  text.copy(payload, 2)
  return payload
}

/** Best-effort protocol close: write a close frame (if still open) and end the socket. */
function closeSocket(socket: SocketLike, code: number, reason = ''): void {
  try {
    socket.write(encodePayloadFrame(closePayload(code, reason), 0x8))
  } catch {
    // Socket already gone.
  }
  try {
    socket.end()
  } catch {
    // Already closed.
  }
}

/** Reject an HTTP upgrade with a small plain-text response. */
function rejectUpgrade(
  socket: SocketLike,
  status: number,
  reason: string,
  headers: Record<string, string> = {},
): void {
  const body = `${status} ${reason}`
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    body,
  ]
  try {
    socket.write(lines.join('\r\n'))
  } catch {
    // Socket already gone.
  }
  try {
    socket.end()
  } catch {
    // Already closed.
  }
}

/** Oversize/malformed subscribe request body marker (mapped to HTTP 413). */
class RequestBodyTooLargeError extends Error {
  constructor() {
    super('请求体过大。')
    this.name = 'RequestBodyTooLargeError'
  }
}

/**
 * Read a Fetch request body up to `maxBytes`, checking Content-Length first
 * and cancelling the stream as soon as the accumulated bytes exceed the limit.
 * Never call `request.text()` first: the carrier buffers up to its global cap,
 * so decoding the whole body would amplify memory before the limit is known.
 */
async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw new RequestBodyTooLargeError()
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
        throw new RequestBodyTooLargeError()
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

/** Escape an AppleScript string literal: backslash and double quote. */
export function appleScriptString(text: unknown): string {
  return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** One system notification command (fallback when no page is subscribed). */
export function commandFor(message: {
  title: string
  subtitle?: string
  body: string
}): { file: string; args: string[] } | undefined {
  if (process.platform === 'darwin') {
    const parts = [
      `display notification "${appleScriptString(message.body)}"`,
      `with title "${appleScriptString(message.title)}"`,
    ]
    if (message.subtitle) parts.push(`subtitle "${appleScriptString(message.subtitle)}"`)
    parts.push(`sound name "${SOUND}"`)
    return { file: '/usr/bin/osascript', args: ['-e', parts.join(' ')] }
  }
  if (process.platform === 'linux') {
    const text = message.subtitle ? `${message.subtitle}\n${message.body}` : message.body
    return { file: 'notify-send', args: ['-a', 'DeepSeek Harness', message.title, text] }
  }
  return undefined
}

/** Text blocks of the last assistant message, used as the preview. */
export function finalAnswerText(session: unknown): string {
  const node = session as
    | {
        surface?: { nodes?: unknown[] }
        eventAt?: (key: unknown) => { type?: string; data?: { message?: { content?: unknown } } } | undefined
      }
    | undefined
  const nodes = node?.surface?.nodes ?? []
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = node?.eventAt?.(nodes[index])
    if (event?.type !== 'assistant/message') continue
    const blocks = event.data?.message?.content
    if (!Array.isArray(blocks)) return ''
    return blocks
      .filter((block): block is { type: 'text'; text: string } => {
        const item = block as { type?: unknown; text?: unknown }
        return item?.type === 'text' && typeof item.text === 'string'
      })
      .map(block => block.text)
      .join(' ')
  }
  return ''
}

/** Pick a localized display string, preferring Chinese. */
function pickLocalized(display: unknown): string | undefined {
  if (!display || typeof display !== 'object') return undefined
  const map = display as Record<string, unknown>
  const value = map.zh ?? map.en ?? Object.values(map)[0]
  return typeof value === 'string' ? value : undefined
}

interface SocketLike {
  write(chunk: Buffer | string): unknown
  on(event: string, listener: (...args: unknown[]) => void): unknown
  end(): unknown
  destroy(): unknown
  setNoDelay?(value: boolean): unknown
}

interface PageSocketState {
  /** Push subscription endpoint announced by this page (mobile only). */
  endpoint?: string
  /** Mobile browser reports Web Push; non-mobile pages are desktop notification channels. */
  mobile?: boolean
  /** Whether this page may show page notifications (false = focus reporting only). */
  canNotify?: boolean
  /** Whether this page answered notify-hello and accepts focus queries. */
  focusReady?: boolean
  /** Client build identifier, for diagnosis only. */
  client?: string
  /** Accumulated bytes of a client frame not yet complete. */
  buffer: Buffer
  /** True after a heartbeat ping was sent and until any client bytes arrive. */
  awaitingPong?: boolean
  /** When the outstanding ping was sent (ms since epoch). */
  pingSentAt?: number
  /** False after a focus query timed out; any client bytes restore it. */
  focusResponsive?: boolean
  /** Partial fragmented text message, bounded by MAX_CLIENT_FRAME_BYTES. */
  fragment?: { chunks: Buffer[]; bytes: number }
  /** Last time the Host sent notify-push-sync for this socket. */
  lastPushSyncAt?: number
}

interface FocusWaiter {
  socket: SocketLike
  onReply: (foreground: boolean, sessionId: string | undefined) => void
}

interface FocusCheckResult {
  focused: boolean
  targets: number
  replies: Array<{ foreground: boolean; sessionId?: string; matched: boolean }>
  timedOut: boolean
}

interface UpgradeRequestLike {
  headers: Record<string, string | string[] | undefined>
}

interface StatusResponseLike {
  writeHead(code: number, headers: Record<string, string | number>): unknown
  end(body: string): unknown
}

interface WebServerLike {
  register(route: {
    kind: string
    path: string
    handler: (req: unknown, res: unknown) => void | Promise<void>
    auth?: string
  }): () => void
  registerUpgrade?(route: {
    path: string
    handler: (req: UpgradeRequestLike, socket: SocketLike, head?: unknown, peer?: unknown) => void | Promise<void>
  }): () => void
}

interface HostConnectionLike {
  /** Reuse the Host connection's own request fence on DSH versions without a webServer auth gate. */
  admit?(request: unknown): { rejection?: number; peer?: unknown }
}

interface WebContextLike {
  get(name: string): unknown
  effect?: (run: () => () => void, label?: string) => unknown
}

/**
 * Append one notification decision to `$DSH_HOME/notify-plus/decisions.jsonl`.
 * Best effort and local-only: used to answer "why did this notify / not notify"
 * without exposing session content over the anonymous status route.
 * @param entry - decision facts (title, session id, focus replies, outcomes).
 */
function appendDecision(entry: Record<string, unknown>): void {
  try {
    const file = join(dirname(pushStatePath()), 'decisions.jsonl')
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
    if (statSync(file).size > MAX_DECISION_LOG_BYTES) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-100)
      writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 })
    }
  } catch {
    // Diagnostics must never affect delivery.
  }
}

/**
 * Register the notification component while this row is loaded.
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

  /** Page sockets; each remembers whether it can show notifications and answer focus queries. */
  const pages = new Map<SocketLike, PageSocketState>()
  /** In-flight "which session is focused?" questions sent to connected pages. */
  const pendingFocus = new Map<string, FocusWaiter>()
  /** Cancels work owned by this row when the component unmounts. */
  const lifetime = new AbortController()
  let disposed = false
  /** In-flight notification delivery tasks, awaited during disposal. */
  const inflight = new Set<Promise<void>>()
  /** System-notification children, killed during disposal. */
  const children = new Set<ChildProcess>()
  /** Active focus-query timers, cleared during disposal. */
  const focusTimers = new Set<ReturnType<typeof setTimeout>>()

  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // Logging failure must not break the notification itself.
    }
  }

  /** A half-open socket stops answering pings; ignore it after the pong grace. */
  const isPageLive = (state: PageSocketState, now = Date.now()): boolean => {
    if (state.awaitingPong !== true) return true
    return now - (state.pingSentAt ?? 0) < PONG_GRACE_MS
  }
  const livePages = (now = Date.now()): Array<[SocketLike, PageSocketState]> =>
    [...pages.entries()].filter(([, state]) => isPageLive(state, now))

  const waitForChild = (child: ChildProcess): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise(resolve => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, 1000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      child.once('close', done)
      try {
        child.kill()
      } catch {
        done()
      }
    })
  }

  const disposeLifetime = (): Promise<void> => {
    if (disposed) return Promise.allSettled([...inflight]).then(() => undefined)
    disposed = true
    lifetime.abort()
    for (const timer of focusTimers) clearTimeout(timer)
    focusTimers.clear()
    pendingFocus.clear()
    const exiting = [...children].map(waitForChild)
    children.clear()
    for (const socket of pages.keys()) {
      try {
        socket.end()
      } catch {
        // Already disconnected.
      }
    }
    pages.clear()
    return Promise.allSettled([...inflight, ...exiting]).then(() => undefined)
  }
  if (typeof (ctx as unknown as { effect?: unknown }).effect === 'function') {
    ctx.effect(() => () => disposeLifetime(), 'dsh-plugins-plus notify: lifetime')
  }

  /** Send one notification to every subscribed page. */
  const push = (message: unknown): void => {
    const frame = encodeFrame(JSON.stringify(message))
    for (const [socket, state] of pages) {
      if (state.canNotify === false || !isPageLive(state)) continue
      try {
        socket.write(frame)
      } catch {
        pages.delete(socket)
      }
    }
  }

  /** Pages that are allowed to show a page notification (missing hello means old client: yes). */
  const notifiablePages = (now = Date.now()): number =>
    livePages(now).filter(([, state]) => state.canNotify !== false).length
  /** Notifiable non-mobile pages: they can display a desktop notification while the phone stays quiet. */
  const notifiableDesktopPages = (now = Date.now()): number =>
    livePages(now).filter(([, state]) => state.canNotify !== false && state.mobile !== true).length

  /**
   * True while the harness will keep working on its own: an active goal whose
   * process-local continuation is armed. A turn ending then is only a goal
   * round boundary, not "the session is done", so it must not notify.
   */
  const willAutoContinue = (sessionId: unknown): boolean => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    try {
      const get = (name: string): any => (ctx as unknown as { get?: (name: string) => any }).get?.(name)
      const agent = get('agents')?.get?.(sessionId)
      if (agent === undefined) return false
      const goal = get('goals')?.get?.(agent)
      return goal?.phase === 'active' && goal?.activation === 'armed'
    } catch {
      return false
    }
  }

  /**
   * Ask every connected page that announced itself whether it is foreground
   * and viewing exactly this session. A foreground focus must skip the push
   * itself — resolving the push event without showNotification is a "silent
   * push" on iOS and after three of them WebKit revokes the subscription.
   * No reply (locked, suspended, reconnecting, old client) resolves false, so
   * the push still goes out. This covers the phone and any desktop page that
   * is actually in front of the user.
   */
  const checkForegroundFocus = (sessionId: string): Promise<FocusCheckResult> => {
    const targets = livePages().filter(
      ([, state]) => state.focusReady === true && state.focusResponsive !== false,
    )
    const result: FocusCheckResult = { focused: false, targets: targets.length, replies: [], timedOut: false }
    if (disposed || lifetime.signal.aborted || targets.length === 0) return Promise.resolve(result)
    return new Promise(resolve => {
      let remaining = targets.length
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const ids: string[] = []
      const replied = new Set<string>()
      const finish = (focused: boolean, timedOut = false): void => {
        if (settled) return
        settled = true
        result.focused = focused
        result.timedOut = timedOut
        if (timer !== undefined) {
          clearTimeout(timer)
          focusTimers.delete(timer)
        }
        lifetime.signal.removeEventListener('abort', onAbort)
        if (timedOut) {
          // A page that cannot answer while its socket is still connected will
          // not answer the next query either; skip it until it sends any bytes.
          for (const id of ids) {
            if (replied.has(id)) continue
            const waiter = pendingFocus.get(id)
            const state = waiter === undefined ? undefined : pages.get(waiter.socket)
            if (state !== undefined) state.focusResponsive = false
          }
        }
        for (const id of ids) pendingFocus.delete(id)
        resolve(result)
      }
      const onAbort = (): void => finish(false, true)
      timer = setTimeout(() => finish(false, true), FOCUS_QUERY_TIMEOUT_MS)
      focusTimers.add(timer)
      lifetime.signal.addEventListener('abort', onAbort, { once: true })
      for (const [socket] of targets) {
        const requestId = randomUUID()
        ids.push(requestId)
        pendingFocus.set(requestId, {
          socket,
          onReply: (foreground, activeSessionId) => {
            replied.add(requestId)
            const matched = foreground && activeSessionId === sessionId
            result.replies.push({ foreground, sessionId: activeSessionId, matched })
            if (matched) {
              finish(true)
              return
            }
            remaining -= 1
            if (remaining <= 0) finish(false)
          },
        })
        try {
          socket.write(encodeFrame(JSON.stringify({ type: 'notify-focus-query', requestId, sessionId })))
        } catch {
          pendingFocus.delete(requestId)
          const state = pages.get(socket)
          if (state !== undefined) state.focusResponsive = false
          pages.delete(socket)
          try {
            socket.destroy()
          } catch {
            // Already gone.
          }
          remaining -= 1
          if (remaining <= 0) finish(false)
        }
      }
    })
  }

  const send = (message: {
    title: string
    subtitle?: string
    body: string
    sessionId?: string
  }): void => {
    if (disposed) return
    const payload: PushPayload = { ...message, id: randomUUID() }
    const subscriptions = listPushSubscriptions(warn)
    const pageCount = notifiablePages()
    // In-page notifications already respect their own window focus; send them
    // first so a slow/absent focus reply never delays them.
    if (pageCount > 0) push(payload)
    const command = pageCount === 0 ? commandFor(payload) : undefined
    if (subscriptions.length === 0 && command === undefined) return
    const task = (async () => {
      let focus: FocusCheckResult = { focused: false, targets: 0, replies: [], timedOut: false }
      if (payload.sessionId !== undefined && payload.sessionId.length > 0) {
        focus = await checkForegroundFocus(payload.sessionId)
      }
      if (disposed) return
      const pageStates = [...pages.values()].map(state => ({
        canNotify: state.canNotify,
        focusReady: state.focusReady === true,
        mobile: state.mobile === true,
        client: state.client,
        alive: isPageLive(state),
      }))
      if (focus.focused) {
        appendDecision({
          title: payload.title,
          sessionId: payload.sessionId,
          action: 'skipped-foreground-session',
          focus,
          pages: pageStates,
        })
        return
      }
      // If the host desktop itself has a notification channel and its screen is
      // unlocked, the user is at the computer: keep the phone quiet. A locked
      // or unknown host screen (or a host with no desktop channel) pushes as
      // before, so no alert is lost when the user is away or headless.
      let hostScreen: HostScreenState | undefined
      let suppressedMobile = false
      if (subscriptions.length > 0) {
        const hasDesktopChannel = notifiableDesktopPages() > 0 || command !== undefined
        if (hasDesktopChannel) {
          hostScreen = await readHostScreenState({ signal: lifetime.signal })
          if (disposed) return
          suppressedMobile = shouldSuppressMobilePush(hostScreen, hasDesktopChannel)
        }
      }
      const results = subscriptions.length > 0 && !suppressedMobile
        ? await sendPushToAll(payload, { log: warn, signal: lifetime.signal })
        : []
      if (disposed) return
      if (command !== undefined) {
        try {
          const child = execFile(command.file, command.args, { timeout: COMMAND_TIMEOUT_MS }, error => {
            children.delete(child)
            if (error && !disposed) warn(`notify-plus: 系统通知发送失败：${error.message}`)
          })
          children.add(child)
        } catch (error) {
          warn(`notify-plus: 系统通知发送失败：${(error as { message?: string })?.message ?? String(error)}`)
        }
      }
      appendDecision({
        title: payload.title,
        sessionId: payload.sessionId,
        action: suppressedMobile
          ? 'skipped-host-unlocked'
          : results.length > 0 ? 'pushed' : command !== undefined ? 'system-command' : 'no-device',
        focus,
        ...(hostScreen === undefined ? {} : { hostScreen }),
        ...(suppressedMobile ? { mobilePush: 'skipped' } : {}),
        push: results.map(item => ({
          ok: item.ok,
          status: item.status,
          remove: item.remove === true,
          error: item.error,
        })),
        pages: pageStates,
      })
    })().catch(error => {
      if (!disposed) {
        warn(`notify-plus: 通知分发失败：${(error as { message?: string })?.message ?? String(error)}`)
      }
    })
    inflight.add(task)
    void task.finally(() => {
      inflight.delete(task)
    })
  }

  // ── Web Push subscription routes (authenticated via connection.fetch) ──
  //
  // These live behind DSH's authenticated `/api` fence like the browser-cookie
  // and session-file-copy routes. DSH 0.4 authenticates the carrier; older
  // hosts rely on the shared Connection handler. A pure Host row never gets
  // here, which is fine: only a browser paired with a Web host can subscribe.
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

    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

    connection.fetch.register({
      path: PUSH_KEY_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return json({ ok: true, key: ensurePushState(warn).vapid.publicKey })
        } catch (error) {
          return json({ ok: false, error: messageOf(error) }, 500)
        }
      },
    })
    connection.fetch.register({
      path: PUSH_SUBSCRIBE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          const text = await readTextLimited(request, MAX_PUSH_BODY_BYTES)
          let body: any
          try {
            body = JSON.parse(text)
          } catch {
            return json({ ok: false, error: '无效的 JSON。' }, 400)
          }
          const input = body && typeof body === 'object' ? (body.subscription ?? body) : undefined
          const added = addPushSubscription(input, warn)
          if (added === undefined) return json({ ok: false, error: '无效的推送订阅。' }, 400)
          return json({ ok: true, count: added.count })
        } catch (error) {
          if (error instanceof RequestBodyTooLargeError) {
            return json({ ok: false, error: error.message }, 413)
          }
          return json({ ok: false, error: messageOf(error) }, 500)
        }
      },
    })
  })

  // ── Page subscription channel (WebSocket) ─────────────────────────────
  //
  // Wait for `webServer` through ctx.inject instead of reading it with
  // `ctx.get` at apply time: during early startup the service is not yet
  // provided, and a direct read would silently skip the whole registration
  // (the row still looks active, but pages can never connect). A pure Host
  // deployment has no webServer; the callback simply never runs and only the
  // system-command channel remains.
  ctx.inject(['webServer', 'connection'], webCtx => {
    const context = webCtx as unknown as WebContextLike
    const webServer = context.get('webServer') as WebServerLike | undefined
    const connection = context.get('connection') as HostConnectionLike | undefined
    if (webServer === undefined || typeof webServer.registerUpgrade !== 'function') return

    /** After a successful handshake the socket joins the map and may chat back. */
    const upgrade = (req: UpgradeRequestLike, socket: SocketLike, head?: unknown, peer?: unknown): void => {
      // DSH 0.3/0.4 authenticate an upgrade before calling this handler and pass
      // the admitted peer as the 4th argument. 0.1.7/0.2 host-webserver releases
      // ignore route auth and pass no peer, so reuse connection.admit there
      // instead of leaving the notification channel unauthenticated.
      if (peer === undefined) {
        let admission: { rejection?: number } | undefined
        try {
          admission = connection?.admit?.(req)
        } catch {
          admission = undefined
        }
        if (admission === undefined || admission.rejection !== undefined) {
          socket.destroy()
          return
        }
      }
      const rawKey = req.headers['sec-websocket-key']
      const key = Array.isArray(rawKey) ? rawKey[0] : rawKey
      const upgradeHeader = req.headers.upgrade
      let keyBytes: Buffer | undefined
      if (typeof key === 'string') {
        try {
          keyBytes = Buffer.from(key.trim(), 'base64')
        } catch {
          keyBytes = undefined
        }
      }
      if (
        typeof key !== 'string'
        || keyBytes === undefined
        || keyBytes.length !== 16
        || String(upgradeHeader).toLowerCase() !== 'websocket'
      ) {
        rejectUpgrade(socket, 400, 'Bad Request')
        return
      }
      const rawVersion = req.headers['sec-websocket-version']
      const version = Array.isArray(rawVersion) ? rawVersion[0] : rawVersion
      if (typeof version !== 'string' || !version.split(',').some(value => value.trim() === '13')) {
        rejectUpgrade(socket, 426, 'Upgrade Required', { 'Sec-WebSocket-Version': '13' })
        return
      }
      socket.write(handshakeResponse(key.trim()))
      socket.setNoDelay?.(true)
      const state: PageSocketState = {
        buffer: Buffer.alloc(0),
        awaitingPong: false,
        focusResponsive: true,
      }
      pages.set(socket, state)
      socket.on('close', () => pages.delete(socket))
      socket.on('error', () => pages.delete(socket))

      const failSocket = (code: number, reason: string): void => {
        pages.delete(socket)
        closeSocket(socket, code, reason)
      }

      /** Handle one complete text message (after UTF-8 decoding and reassembly). */
      const handleTextMessage = (payload: Buffer): boolean => {
        let text: string
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
        } catch {
          failSocket(1007, 'invalid UTF-8')
          return false
        }
        let message: any
        try {
          message = JSON.parse(text)
        } catch {
          return true
        }
        if (!message || typeof message !== 'object') return true
        if (message.type === 'notify-hello') {
          const previousEndpoint = state.endpoint
          const endpoint = typeof message.endpoint === 'string' ? message.endpoint.trim() : ''
          state.endpoint = endpoint.startsWith('https://') && endpoint.length <= 2048 ? endpoint : undefined
          state.mobile = message.mobile === true || (message.mobile === undefined && state.endpoint !== undefined)
          state.focusReady = message.focus === true || message.canNotify !== undefined || endpoint.length > 0
          state.canNotify = message.canNotify !== false
          state.client = typeof message.client === 'string' ? message.client.slice(0, 40) : undefined
          const now = Date.now()
          const due =
            state.endpoint !== previousEndpoint
            || state.lastPushSyncAt === undefined
            || now - state.lastPushSyncAt >= PUSH_SYNC_INTERVAL_MS
          if (state.endpoint !== undefined && due) {
            // Tell the page whether its announced endpoint is still stored and
            // which VAPID key the Host currently uses; a reset state or rotated
            // key makes the page re-subscribe instead of keeping pushActive.
            state.lastPushSyncAt = now
            try {
              const pushState = readPushState(warn)
              const endpointStored = pushState?.subscriptions.some(item => item.endpoint === state.endpoint) ?? false
              const sync: Record<string, unknown> = { type: 'notify-push-sync', endpointStored }
              if (pushState !== undefined) sync.key = pushState.vapid.publicKey
              socket.write(encodeFrame(JSON.stringify(sync)))
            } catch {
              // Socket already gone; the next hello retries.
            }
          }
          return true
        }
        if (message.type === 'notify-focus-state') {
          const waiter = typeof message.requestId === 'string' ? pendingFocus.get(message.requestId) : undefined
          if (waiter === undefined || waiter.socket !== socket) return true
          const activeSessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
          waiter.onReply(message.foreground === true, activeSessionId)
        }
        return true
      }

      const onData = (chunk: Buffer): void => {
        const current = pages.get(socket)
        if (current === undefined) return
        // Any client bytes (protocol pong included) prove socket liveness.
        current.awaitingPong = false
        current.pingSentAt = undefined
        current.buffer = Buffer.concat([current.buffer, chunk])
        const parsed = parseClientFrames(current.buffer)
        if (parsed.protocolError !== undefined) {
          failSocket(1002, parsed.protocolError)
          return
        }
        if (parsed.oversized || current.buffer.length > MAX_CLIENT_BUFFER_BYTES) {
          failSocket(1009, 'message too big')
          return
        }
        current.buffer = Buffer.from(parsed.rest)
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x1 || frame.opcode === 0x0) {
            // A text/continuation frame is produced by page JavaScript, not the
            // network stack: the page can answer focus queries again.
            current.focusResponsive = true
          }
          if (frame.opcode === 0x8) {
            if (frame.payload.length === 1) {
              failSocket(1002, 'invalid close payload')
              return
            }
            pages.delete(socket)
            try {
              socket.write(encodePayloadFrame(frame.payload, 0x8))
            } catch {
              // Already gone.
            }
            try {
              socket.end()
            } catch {
              // Already closed.
            }
            return
          }
          if (frame.opcode === 0x9) {
            try {
              socket.write(encodePayloadFrame(frame.payload, 0xa))
            } catch {
              pages.delete(socket)
              try {
                socket.destroy()
              } catch {
                // Already gone.
              }
              return
            }
            continue
          }
          if (frame.opcode === 0xa) continue
          if (frame.opcode === 0x2) {
            failSocket(1003, 'binary frames unsupported')
            return
          }
          if (frame.opcode === 0x1) {
            if (current.fragment !== undefined) {
              failSocket(1002, 'unexpected new text message during fragmentation')
              return
            }
            if (frame.fin) {
              if (!handleTextMessage(frame.payload)) return
              continue
            }
            current.fragment = { chunks: [frame.payload], bytes: frame.payload.length }
            continue
          }
          if (frame.opcode === 0x0) {
            const fragment = current.fragment
            if (fragment === undefined) {
              failSocket(1002, 'unexpected continuation frame')
              return
            }
            fragment.bytes += frame.payload.length
            if (fragment.bytes > MAX_CLIENT_FRAME_BYTES) {
              failSocket(1009, 'message too big')
              return
            }
            fragment.chunks.push(frame.payload)
            if (frame.fin) {
              const full = Buffer.concat(fragment.chunks)
              current.fragment = undefined
              if (!handleTextMessage(full)) return
            }
          }
        }
      }

      // Pages only send small masked JSON text frames plus control frames.
      // Frames may arrive split across chunks (keep the tail) or in the bytes
      // already received after the HTTP headers (`head`).
      socket.on('data', chunk => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        onData(data)
      })
      if (head instanceof Uint8Array && head.length > 0) onData(Buffer.from(head))
    }

    /** Service Worker script: push display + notification click handling. */
    const serviceWorker = (_req: unknown, res: unknown): void => {
      const response = res as StatusResponseLike
      response.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'service-worker-allowed': '/',
        'content-length': Buffer.byteLength(SERVICE_WORKER_SOURCE),
      })
      response.end(SERVICE_WORKER_SOURCE)
    }

    /** Read-only self-check: notifiable pages, push devices and focus-capable pages. */
    const status = (_req: unknown, res: unknown): void => {
      const response = res as StatusResponseLike
      const text = JSON.stringify({
        pages: notifiablePages(),
        desktopPages: notifiableDesktopPages(),
        pushSubscriptions: listPushSubscriptions(warn).length,
        focusPages: livePages().filter(
          ([, state]) => state.focusReady === true && state.focusResponsive !== false,
        ).length,
      })
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(text),
      })
      response.end(text)
    }

    const register = (): (() => void) => {
      const disposers: Array<() => void> = []
      let heartbeat: ReturnType<typeof setInterval> | undefined
      try {
        disposers.push(webServer.registerUpgrade!({ path: SOCKET_PATH, handler: upgrade }))
        disposers.push(webServer.register({
          kind: 'exact',
          path: STATUS_PATH,
          handler: status,
          auth: 'anonymous',
        }))
        disposers.push(webServer.register({
          kind: 'exact',
          path: SW_PATH,
          handler: serviceWorker,
          auth: 'anonymous',
        }))
        const interval = setInterval(() => {
          const now = Date.now()
          for (const [socket, state] of pages) {
            if (state.awaitingPong === true) {
              // The previous ping was never answered: the peer is gone or frozen.
              pages.delete(socket)
              try {
                socket.destroy()
              } catch {
                // Already gone.
              }
              continue
            }
            state.awaitingPong = true
            state.pingSentAt = now
            try {
              socket.write(encodePayloadFrame(Buffer.alloc(0), 0x9))
            } catch {
              pages.delete(socket)
              try {
                socket.destroy()
              } catch {
                // Already gone.
              }
            }
          }
        }, HEARTBEAT_MS)
        ;(interval as unknown as { unref?: () => void }).unref?.()
        heartbeat = interval
        disposers.push(() => clearInterval(interval))
        return () => {
          for (const dispose of disposers.reverse()) {
            try {
              dispose()
            } catch {
              // A route may already be withdrawn by its owner.
            }
          }
          disposers.length = 0
          for (const socket of [...pages.keys()]) {
            try {
              socket.end()
            } catch {
              // Already disconnected.
            }
          }
          pages.clear()
        }
      } catch (error) {
        // Roll back registrations acquired before the failure.
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {
            // Best-effort rollback.
          }
        }
        if (heartbeat !== undefined) clearInterval(heartbeat)
        throw error
      }
    }

    if (typeof context.effect === 'function') {
      context.effect(register, 'dsh-plugins-plus notify: page notification channel')
    } else {
      register()
    }
  })

  // ── Triggers ──────────────────────────────────────────────────────────

  const events = ctx as unknown as {
    on(name: string, listener: (...args: any[]) => unknown, options?: { prepend?: boolean }): unknown
    get(name: string): unknown
  }

  /** Session title; fall back to the working-directory name before it exists. */
  const titleOf = (session: any): string | undefined => {
    try {
      const title = (events.get('sessionTitle') as { get?: (session: unknown) => { title?: string } } | undefined)
        ?.get?.(session)?.title
      if (title) return clip(title, MAX_SUBTITLE)
    } catch {
      // Title service unavailable: fall back to the directory name.
    }
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? clip(basename(cwd), MAX_SUBTITLE) : undefined
  }

  const sessionOf = (agent: any): any => {
    if (!agent?.id) return undefined
    try {
      return (events.get('sessions') as { get?: (id: string) => unknown } | undefined)?.get?.(agent.id)
    } catch {
      return undefined
    }
  }

  /** Subagent sessions stay silent on every channel (turn end, questions, approvals). */
  const isSubagentAgent = (agent: any): boolean => {
    try {
      const session = sessionOf(agent)
      return session?.header?.origin === 'subagent'
    } catch {
      return false
    }
  }

  /** A notification failure only logs: an observer must not throw into the loop. */
  const guard = (label: string, run: () => void): void => {
    try {
      run()
    } catch (error) {
      warn(`notify-plus: ${label}通知失败：${(error as { message?: string })?.message ?? String(error)}`)
    }
  }

  events.on('session/event', (session: any, event: any) => {
    if (event?.type !== 'turn/end') return
    guard('会话结束', () => {
      if (session?.header?.origin === 'subagent') return
      const reason = event.data?.reason ?? { kind: 'completed' }
      const title = TURN_TITLES[reason.kind as string]
      if (!title) return
      // The user's own stop needs no notification.
      if (reason.kind === 'aborted' && reason.reason?.kind === 'user') return
      // An armed active goal will start the next round by itself: this turn
      // boundary is not the end of the session's work, so stay quiet.
      if (reason.kind === 'completed' && willAutoContinue(session?.id)) {
        appendDecision({
          title,
          sessionId: session?.id,
          action: 'skipped-active-goal',
          focusPages: livePages().filter(
            ([, state]) => state.focusReady === true && state.focusResponsive !== false,
          ).length,
        })
        return
      }
      const body =
        reason.kind === 'error'
          ? clip(reason.error?.message ?? '模型请求失败', MAX_BODY)
          : clip(finalAnswerText(session), MAX_BODY) || '等待你的下一步'
      send({ title, subtitle: titleOf(session), body, sessionId: session?.id })
    })
  })

  events.on(
    'user-questions/request',
    (request: any, next: () => unknown) => {
      guard('用户提问', () => {
        if (isSubagentAgent(request?.agent)) return
        const question = request?.questions?.[0]
        if (!question) return
        send({
          title: '需要你的回答',
          subtitle: titleOf(sessionOf(request.agent)),
          body: clip(question.question, MAX_BODY),
          sessionId: request?.agent?.id,
        })
      })
      return next()
    },
    { prepend: true },
  )

  events.on(
    'approval/request',
    (request: any, next: () => unknown) => {
      guard('审批', () => {
        if (isSubagentAgent(request?.agent)) return
        const text = pickLocalized(request?.displayReason) ?? request?.reason ?? request?.toolName
        send({
          title: '需要你的确认',
          subtitle: titleOf(sessionOf(request?.agent)) ?? request?.toolName,
          body: clip(text, MAX_BODY),
          sessionId: request?.agent?.id,
        })
      })
      return next()
    },
    { prepend: true },
  )
}
