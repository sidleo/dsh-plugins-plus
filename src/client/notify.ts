// @ts-nocheck — DSH client modules are plain-JS factories; tsc strict applies to the host side.
/**
 * Browser half of notify-plus, merged from the standalone dsh-notify plugin.
 *
 * Subscribes to the Host's `/api/dsh-plugins-plus/notify/socket` WebSocket and
 * shows one Web Notification per message. Clicking it focuses the window and
 * opens the session with `uiWorkspace.openSession(sessionId)`.
 *
 * Page notifications are used because system-command notifications have no
 * click callback. The socket is only opened once the component row is mounted
 * and notification permission is granted; without a subscriber the Host falls
 * back to osascript / notify-send, so notification delivery never depends on
 * this half being connected.
 *
 * Focus is checked here (`document.hasFocus()`) — only the page knows it.
 */

/** Subscription channel (must match the Host half). */
export const NOTIFY_SOCKET_PATH = '/api/dsh-plugins-plus/notify/socket'
/** Reconnect interval after a closed/failed connection. */
const RETRY_MS = 3000

/**
 * Start the page notification channel.
 * @param ctx - the DSH client plugin context.
 * @returns a disposer that stops the channel and removes listeners.
 */
export function startNotify(ctx) {
  /** Whether the current environment allows showing notifications. */
  function granted() {
    return typeof Notification === 'function' && Notification.permission === 'granted'
  }

  let disposed = false
  let socket
  let retryTimer

  /** Show one notification; clicking focuses the window and jumps to the session. */
  const show = message => {
    if (!granted() || !message?.title) return
    // Focus is already on DSH: the user is looking, do not disturb.
    if (document.hasFocus()) return
    const body = [message.subtitle, message.body].filter(Boolean).join('\n')
    const notification = new Notification(message.title, { body })
    notification.onclick = () => {
      notification.close()
      try {
        window.focus()
      } catch {
        // Some environments do not allow script focus.
      }
      if (!message.sessionId) return
      try {
        ctx.get('uiWorkspace')?.openSession?.(message.sessionId)
      } catch {
        // Archived session or navigation in progress: ignore.
      }
    }
  }

  /** Connect to the channel; retry if `connection` is not injected yet or on close. */
  const connect = () => {
    if (disposed || socket || !granted()) return
    const connection = ctx.get('connection')
    if (!connection) {
      retryTimer = setTimeout(connect, RETRY_MS)
      return
    }
    let current
    try {
      if (typeof connection.openWebSocket === 'function') {
        current = connection.openWebSocket(NOTIFY_SOCKET_PATH)
      } else {
        // DSH 0.3 has no connection.openWebSocket. Its web UI is served over
        // HTTP, so a same-origin native WebSocket still carries the signed
        // session cookie to the Host's connection.admit check.
        const location = globalThis.location ?? globalThis.window?.location
        if (typeof WebSocket !== 'function' || !location?.href) return
        const url = new URL(NOTIFY_SOCKET_PATH, location.href)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        current = new WebSocket(url.href)
      }
    } catch {
      retryTimer = setTimeout(connect, RETRY_MS)
      return
    }
    socket = current
    current.addEventListener('message', event => {
      try {
        show(JSON.parse(event.data))
      } catch {
        // Non-JSON frames (heartbeats) are ignored.
      }
    })
    current.addEventListener('close', () => {
      if (socket === current) socket = undefined
      if (!disposed) retryTimer = setTimeout(connect, RETRY_MS)
    })
  }

  /**
   * Browsers only allow permission requests in a user gesture; Electron grants
   * it by default. After granting, reconnect immediately.
   */
  const ask = () => {
    if (typeof Notification !== 'function' || Notification.permission !== 'default') {
      connect()
      return
    }
    Notification.requestPermission().then(connect, () => {})
  }

  document.addEventListener('pointerdown', ask)
  document.addEventListener('keydown', ask)
  connect()

  return () => {
    disposed = true
    document.removeEventListener('pointerdown', ask)
    document.removeEventListener('keydown', ask)
    clearTimeout(retryTimer)
    try {
      socket?.close()
    } catch {
      // Already disconnected.
    }
  }
}
