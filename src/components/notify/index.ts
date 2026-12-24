/**
 * notify-plus activator row — @sidleo3/dsh-plugins-plus/notify-plus
 *
 * Host half of the system-notification component, merged from the standalone
 * `@sidleo3/dsh-notify` plugin. It listens to three Host signals:
 * - `session/event` with `turn/end` — one turn finished (completed / error / aborted);
 * - `user-questions/request` — the model asks the user to answer (`ask_user_question`);
 * - `approval/request` — a tool call waits for approval.
 *
 * Two delivery channels, chosen by whether any page is subscribed:
 * - a subscribed page receives the message over the WebSocket
 *   `/api/dsh-plugins-plus/notify/socket` and shows a clickable Web Notification;
 * - with no page connected (pure Host / window closed) it falls back to the
 *   system command (macOS `osascript`, Linux `notify-send`), which cannot jump
 *   back to the session.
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
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { pluginsPlusService } from '../../core/registry.ts'

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'notify-plus'

export const name = 'notify-plus'

/** Browser subscription channel; the client half opens the same path. */
const SOCKET_PATH = '/api/dsh-plugins-plus/notify/socket'
/** Read-only self-check: number of subscribed pages. */
const STATUS_PATH = '/api/dsh-plugins-plus/notify/status'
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

  /** Subscribed page sockets. Non-empty means notifications go to pages. */
  const pages = new Set<SocketLike>()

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
    for (const socket of pages) {
      try {
        socket.write(frame)
      } catch {
        pages.delete(socket)
      }
    }
  }

  const send = (message: {
    title: string
    subtitle?: string
    body: string
    sessionId?: string
  }): void => {
    if (pages.size > 0) {
      push(message)
      return
    }
    const command = commandFor(message)
    if (command === undefined) return
    execFile(command.file, command.args, { timeout: COMMAND_TIMEOUT_MS }, error => {
      if (error) warn(`notify-plus: 系统通知发送失败：${error.message}`)
    })
  }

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

    /** After a successful handshake the socket joins the set; Host only pushes. */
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
      pages.add(socket)
      socket.on('close', () => pages.delete(socket))
      socket.on('error', () => pages.delete(socket))
      // Pages do not send business frames; only honour the close frame (0x8)
      // and discard the rest so the receive buffer does not pile up.
      socket.on('data', chunk => {
        const buffer = chunk as Buffer
        if ((buffer[0] & 0x0f) === 0x8) socket.end()
      })
    }

    /** Read-only self-check: whether a page is subscribed. */
    const status = (_req: unknown, res: unknown): void => {
      const response = res as StatusResponseLike
      const text = JSON.stringify({ pages: pages.size })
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
      const heartbeat = setInterval(() => {
        for (const socket of pages) {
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
        clearInterval(heartbeat)
        for (const socket of pages) {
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
