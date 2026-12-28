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
 * Subagent sessions (`origin === 'subagent'`) are deliberately silent.
 *
 * @module @sidleo3/dsh-plugins-plus/notify-plus
 */

import { execFile } from 'node:child_process'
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
  sendPushToAll,
  type PushPayload,
} from './push.ts'
import { readHostScreenState, shouldSuppressMobilePush, type HostScreenState } from './desktop-state.ts'
import { SERVICE_WORKER_SOURCE } from './service-worker.ts'
import { MAX_CLIENT_BUFFER_BYTES, parseClientFrames } from './ws-frames.ts'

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

/**
 * Encode a server frame (RFC 6455 server frames are not masked).
 * Only the <126 and 16-bit length branches are needed: notification bodies
 * are clipped, so a frame never needs the 64-bit length form.
 * @param text - payload; empty for a heartbeat
 * @param opcode - 1 = text frame (default), 9 = ping
 */
export function encodeFrame(text: string, opcode = 0x1): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([head, payload])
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

  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // Logging failure must not break the notification itself.
    }
  }

  /** Send one notification to every subscribed page. */
  const push = (message: unknown): void => {
    const frame = encodeFrame(JSON.stringify(message))
    for (const [socket, state] of pages) {
      if (state.canNotify === false) continue
      try {
        socket.write(frame)
      } catch {
        pages.delete(socket)
      }
    }
  }

  /** Pages that are allowed to show a page notification (missing hello means old client: yes). */
  const notifiablePages = (): number => [...pages.values()].filter(state => state.canNotify !== false).length
  /** Notifiable non-mobile pages: they can display a desktop notification while the phone stays quiet. */
  const notifiableDesktopPages = (): number =>
    [...pages.values()].filter(state => state.canNotify !== false && state.mobile !== true).length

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
    const targets = [...pages.entries()].filter(([, state]) => state.focusReady === true)
    const result: FocusCheckResult = { focused: false, targets: targets.length, replies: [], timedOut: false }
    if (targets.length === 0) return Promise.resolve(result)
    return new Promise(resolve => {
      let remaining = targets.length
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const ids: string[] = []
      const finish = (focused: boolean, timedOut = false): void => {
        if (settled) return
        settled = true
        result.focused = focused
        result.timedOut = timedOut
        if (timer !== undefined) clearTimeout(timer)
        for (const id of ids) pendingFocus.delete(id)
        resolve(result)
      }
      timer = setTimeout(() => finish(false, true), FOCUS_QUERY_TIMEOUT_MS)
      for (const [socket] of targets) {
        const requestId = randomUUID()
        ids.push(requestId)
        pendingFocus.set(requestId, {
          socket,
          onReply: (foreground, activeSessionId) => {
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
    const payload: PushPayload = { ...message, id: randomUUID() }
    const subscriptions = listPushSubscriptions()
    const pageCount = notifiablePages()
    // In-page notifications already respect their own window focus; send them
    // first so a slow/absent focus reply never delays them.
    if (pageCount > 0) push(payload)
    const command = pageCount === 0 ? commandFor(payload) : undefined
    if (subscriptions.length === 0 && command === undefined) return
    void (async () => {
      let focus: FocusCheckResult = { focused: false, targets: 0, replies: [], timedOut: false }
      if (payload.sessionId !== undefined && payload.sessionId.length > 0) {
        focus = await checkForegroundFocus(payload.sessionId)
      }
      const pageStates = [...pages.values()].map(state => ({
        canNotify: state.canNotify,
        focusReady: state.focusReady === true,
        mobile: state.mobile === true,
        client: state.client,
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
          hostScreen = await readHostScreenState()
          suppressedMobile = shouldSuppressMobilePush(hostScreen, hasDesktopChannel)
        }
      }
      const results = subscriptions.length > 0 && !suppressedMobile
        ? await sendPushToAll(payload, { log: warn })
        : []
      if (command !== undefined) {
        execFile(command.file, command.args, { timeout: COMMAND_TIMEOUT_MS }, error => {
          if (error) warn(`notify-plus: 系统通知发送失败：${error.message}`)
        })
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
      warn(`notify-plus: 通知分发失败：${(error as { message?: string })?.message ?? String(error)}`)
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
          return json({ ok: true, key: ensurePushState().vapid.publicKey })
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
          const text = await request.text()
          if (Buffer.byteLength(text) > MAX_PUSH_BODY_BYTES) {
            return json({ ok: false, error: '请求体过大。' }, 413)
          }
          let body: any
          try {
            body = JSON.parse(text)
          } catch {
            return json({ ok: false, error: '无效的 JSON。' }, 400)
          }
          const input = body && typeof body === 'object' ? (body.subscription ?? body) : undefined
          const added = addPushSubscription(input)
          if (added === undefined) return json({ ok: false, error: '无效的推送订阅。' }, 400)
          return json({ ok: true, count: added.count })
        } catch (error) {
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
    const upgrade = (req: UpgradeRequestLike, socket: SocketLike, _head?: unknown, peer?: unknown): void => {
      // DSH 0.4 authenticates an upgrade before calling this handler. Older
      // host-webserver releases ignore route auth, so reuse connection.admit
      // there instead of leaving the notification channel unauthenticated.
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
      if (typeof key !== 'string' || String(upgradeHeader).toLowerCase() !== 'websocket') {
        socket.destroy()
        return
      }
      socket.write(handshakeResponse(key))
      socket.setNoDelay?.(true)
      pages.set(socket, { buffer: Buffer.alloc(0) })
      socket.on('close', () => pages.delete(socket))
      socket.on('error', () => pages.delete(socket))
      // Pages only send small masked JSON text frames: a push-endpoint hello
      // and focus-state replies. Other frames are ignored; close ends the
      // socket. Frames may arrive split across chunks, so keep the tail.
      socket.on('data', chunk => {
        const state = pages.get(socket)
        if (state === undefined) return
        state.buffer = Buffer.concat([state.buffer, chunk as Buffer])
        const parsed = parseClientFrames(state.buffer)
        if (parsed.oversized || state.buffer.length > MAX_CLIENT_BUFFER_BYTES) {
          pages.delete(socket)
          try {
            socket.destroy()
          } catch {
            // Already gone.
          }
          return
        }
        state.buffer = Buffer.from(parsed.rest)
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x8) {
            socket.end()
            continue
          }
          if (frame.opcode !== 0x1) continue
          let message: any
          try {
            message = JSON.parse(frame.payload.toString('utf8'))
          } catch {
            continue
          }
          if (!message || typeof message !== 'object') continue
          if (message.type === 'notify-hello') {
            const endpoint = typeof message.endpoint === 'string' ? message.endpoint : ''
            state.endpoint = endpoint.startsWith('https://') && endpoint.length <= 2048 ? endpoint : undefined
            state.mobile = message.mobile === true || (message.mobile === undefined && state.endpoint !== undefined)
            state.focusReady = message.focus === true || message.canNotify !== undefined || endpoint.length > 0
            state.canNotify = message.canNotify !== false
            state.client = typeof message.client === 'string' ? message.client.slice(0, 40) : undefined
            continue
          }
          if (message.type === 'notify-focus-state') {
            const waiter = typeof message.requestId === 'string' ? pendingFocus.get(message.requestId) : undefined
            if (waiter === undefined || waiter.socket !== socket) continue
            const activeSessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
            waiter.onReply(message.foreground === true, activeSessionId)
          }
        }
      })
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
        pushSubscriptions: listPushSubscriptions().length,
        focusPages: [...pages.values()].filter(state => state.focusReady === true).length,
      })
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(text),
      })
      response.end(text)
    }

    const register = (): (() => void) => {
      const disposeUpgrade = webServer.registerUpgrade!({ path: SOCKET_PATH, handler: upgrade })
      const disposeStatus = webServer.register({
        kind: 'exact',
        path: STATUS_PATH,
        handler: status,
        auth: 'anonymous',
      })
      const disposeServiceWorker = webServer.register({
        kind: 'exact',
        path: SW_PATH,
        handler: serviceWorker,
        auth: 'anonymous',
      })
      const heartbeat = setInterval(() => {
        for (const socket of pages.keys()) {
          try {
            socket.write(encodeFrame('', 0x9))
          } catch {
            pages.delete(socket)
          }
        }
      }, HEARTBEAT_MS)
      ;(heartbeat as unknown as { unref?: () => void }).unref?.()
      return () => {
        disposeUpgrade()
        disposeStatus()
        disposeServiceWorker()
        clearInterval(heartbeat)
        for (const socket of pages.keys()) {
          try {
            socket.end()
          } catch {
            // Already disconnected.
          }
        }
        pages.clear()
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
          focusPages: [...pages.values()].filter(state => state.focusReady === true).length,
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
