// @ts-nocheck — DSH client modules are plain-JS factories; tsc strict applies to the host side.
/**
 * Browser half of notify-plus, merged from the standalone dsh-notify plugin.
 *
 * Two delivery paths share the Host's notification messages:
 * - desktop pages subscribe to `/api/dsh-plugins-plus/notify/socket` and show
 *   one Web Notification (new Notification) per message; clicking focuses the
 *   window and opens the session with `uiWorkspace.openSession(sessionId)`;
 * - mobile browsers (iOS 16.4+ Home Screen web app / Android Chrome) subscribe
 *   to Web Push: a Service Worker receives `push` events and calls
 *   `registration.showNotification()`, which is the only path allowed by those
 *   browsers and also works while the phone is locked. The page itself is
 *   suspended then, so the page-level WebSocket cannot deliver anything.
 *
 * The socket is opened whenever the component row is mounted, whether or not
 * notification permission is granted: every page participates in focus
 * presence, and the Host falls back to osascript / notify-send when no page
 * can display notifications. Web Push is sent by the Host independently of
 * the socket.
 *
 * The same WebSocket is also the focus-presence channel: every page (even
 * without notification permission) announces itself and answers the Host's
 * "which session is in front?" query. Foreground means the page is actually
 * rendering (two animation frames), not the unreliable iOS visibility APIs.
 * The Host answers `notify-hello` with `notify-push-sync` so a page whose
 * endpoint was dropped or whose VAPID key rotated re-subscribes instead of
 * keeping a stale `pushActive` forever. When the Host has no stored
 * subscription, a page-driven `registration.showNotification()` fallback
 * still shows the alert; page-level notifications for the same event id are
 * claimed once across tabs and carry the id as their Notification tag so a
 * page fallback and a Web Push for the same event collapse into one alert.
 *
 * If the page's browser permission is revoked while the page is open, the
 * Permissions API change listener and the next notification refresh the Host's
 * `canNotify` state through `notify-hello`.
 */

/** Subscription channel (must match the Host half). */
export const NOTIFY_SOCKET_PATH = '/api/dsh-plugins-plus/notify/socket'
/** Authenticated Host routes that return the VAPID key and store a subscription. */
const PUSH_API = '/api/dsh-plugins-plus/notify/push'
/** Service Worker script served by the Host (registered with scope `/`). */
const SERVICE_WORKER_PATH = '/api/dsh-plugins-plus/notify/sw.js'
/** Cache Storage entry shared with the Service Worker for notification clicks. */
const PENDING_CACHE = 'dsh-notify-pending'
const PENDING_KEY = '/__dsh-notify-pending__'
/** Build marker sent in notify-hello for host-side diagnostics. */
const CLIENT_REVISION = 5
/** Reconnect interval after a closed/failed connection. */
const RETRY_MS = 3000
/** Cross-tab claim table for events already shown by another page. */
const SEEN_STORAGE_KEY = 'dsh-notify-seen'
/** How long an event id stays claimed across tabs. */
const SEEN_TTL_MS = 60_000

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
  let pushActive = false
  let pushBusy = false
  let permissionPending = false
  let pushEndpoint
  let pushServerKey
  let permissionStatus
  let permissionStatusHandler
  let lastAnnouncedCanNotify
  /** Aborts the in-flight push key/subscribe requests on disposal. */
  const lifetime = new AbortController()
  /** Resolvers for in-flight two-frame foreground checks. */
  const renderCancels = new Set()

  /** Mobile browsers need the Service Worker path; desktop keeps page notifications. */
  const mobileClient = () => {
    if (typeof navigator === 'undefined') return false
    const ua = navigator.userAgent || ''
    if (/Android|iPhone|iPad|iPod/i.test(ua)) return true
    // iPadOS reports a Macintosh UA; touch points distinguish it from a Mac.
    return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1
  }

  const pushSupported = () =>
    typeof navigator !== 'undefined' &&
    typeof navigator.serviceWorker !== 'undefined' &&
    typeof globalThis.PushManager === 'function' &&
    typeof Notification === 'function' &&
    mobileClient()

  /** Session currently displayed in the main view (via the Session Controller). */
  const currentSessionId = () => {
    try {
      const sessions = ctx.get('sessions')
      const snapshot = sessions?.list?.getSnapshot?.()
      const byId = snapshot?.byId
      if (byId && typeof byId === 'object') {
        for (const id of Object.keys(byId)) {
          if ((byId[id]?.retainedBy?.mainView ?? 0) > 0) return id
        }
      }
      if (Array.isArray(snapshot?.ids) && typeof sessions?.retainInfo === 'function') {
        for (const id of snapshot.ids) {
          try {
            if ((sessions.retainInfo(id)?.getSnapshot?.()?.retainedBy?.mainView ?? 0) > 0) return id
          } catch {
            // Older/partial session rows: skip this id.
          }
        }
      }
    } catch {
      // Session Controller unavailable: answer unknown, so the Host still pushes.
    }
    return undefined
  }

  /**
   * Is this page actually being watched right now?
   *
   * iOS Home Screen web apps keep `document.visibilityState === 'visible'`
   * (and `hasFocus()` may stay true) even after the app is backgrounded or the
   * screen is locked, so those APIs cannot answer this. A page only receives
   * animation frames while it is rendering, so require two frames; a hidden or
   * suspended app stops receiving them and the timeout answers false, which
   * makes the Host send the push as usual.
   */
  const renderingForeground = () =>
    new Promise(resolve => {
      try {
        if (typeof document === 'undefined' || document.visibilityState === 'hidden') {
          resolve(false)
          return
        }
        if (typeof requestAnimationFrame !== 'function') {
          resolve(typeof document.hasFocus === 'function' ? document.hasFocus() : false)
          return
        }
      } catch {
        resolve(false)
        return
      }
      let settled = false
      let frames = 0
      let timer
      const done = value => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        renderCancels.delete(cancel)
        resolve(value)
      }
      const cancel = () => done(false)
      renderCancels.add(cancel)
      timer = setTimeout(() => done(false), 150)
      const tick = () => {
        frames += 1
        if (frames >= 2) {
          done(true)
          return
        }
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })

  /** Announce this page for focus queries and the push endpoint it owns (if any). */
  const announceEndpoint = () => {
    try {
      if (!socket || typeof socket.send !== 'function') return
      if (typeof socket.readyState === 'number' && socket.readyState !== 1) return
      const canNotify = granted()
      lastAnnouncedCanNotify = canNotify
      socket.send(
        JSON.stringify({
          type: 'notify-hello',
          endpoint: pushEndpoint,
          canNotify,
          mobile: mobileClient(),
          client: CLIENT_REVISION,
        }),
      )
    } catch {
      // Socket not open yet; the next `open` event announces again.
    }
  }

  /** Answer the Host's "are you foreground on this session?" query. */
  const replyFocusState = (target, query) => {
    if (typeof target.send !== 'function') return
    const requestId = typeof query.requestId === 'string' ? query.requestId : ''
    void renderingForeground().then(foreground => {
      if (disposed) return
      try {
        target.send(
          JSON.stringify({
            type: 'notify-focus-state',
            requestId,
            foreground,
            sessionId: foreground ? (currentSessionId() ?? null) : null,
          }),
        )
      } catch {
        // The Host falls back to sending the push when no reply arrives.
      }
    })
  }

  /** Service Worker push display fallback for mobile pages when the page Notification API is unavailable. */
  const showViaServiceWorker = async (message, body) => {
    if (disposed) return false
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return false
    let registration
    try {
      if (typeof navigator.serviceWorker.getRegistration === 'function') {
        registration = await navigator.serviceWorker.getRegistration()
      }
      if (!registration) {
        registration = await new Promise(resolve => {
          let settled = false
          let timer
          const finish = value => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            resolve(value)
          }
          timer = setTimeout(() => finish(undefined), 1500)
          Promise.resolve(navigator.serviceWorker.ready).then(finish, () => finish(undefined))
        })
      }
    } catch {
      return false
    }
    if (disposed || !registration || typeof registration.showNotification !== 'function') return false
    try {
      const options = { body }
      if (typeof message.id === 'string' && message.id.length > 0) options.tag = message.id
      options.data = { sessionId: typeof message.sessionId === 'string' ? message.sessionId : '' }
      await registration.showNotification(message.title, options)
      return true
    } catch {
      return false
    }
  }

  /** Claim one event id across tabs so two windows do not both show the same alert. */
  const claimNotification = id => {
    if (typeof id !== 'string' || id.length === 0) return true
    try {
      if (typeof localStorage === 'undefined') return true
      const now = Date.now()
      let seen = {}
      try {
        const raw = localStorage.getItem(SEEN_STORAGE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) seen = parsed
        }
      } catch {
        seen = {}
      }
      if (typeof seen[id] === 'number' && now - seen[id] < SEEN_TTL_MS) return false
      seen[id] = now
      const fresh = Object.keys(seen)
        .filter(key => typeof seen[key] === 'number' && now - seen[key] < SEEN_TTL_MS)
        .sort((a, b) => seen[b] - seen[a])
        .slice(0, 50)
      const next = {}
      for (const key of fresh) next[key] = seen[key]
      try {
        localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // Storage unavailable or full: the in-memory claim still dedupes this page.
      }
      return true
    } catch {
      return true
    }
  }

  const releaseNotificationClaim = id => {
    if (typeof id !== 'string' || id.length === 0) return
    try {
      if (typeof localStorage === 'undefined') return
      const raw = localStorage.getItem(SEEN_STORAGE_KEY)
      if (!raw) return
      const seen = JSON.parse(raw)
      if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return
      delete seen[id]
      localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(seen))
    } catch {
      // Best effort only.
    }
  }

  /** Show one notification; clicking focuses the window and jumps to the session. */
  const show = message => {
    const allowed = granted()
    if (!allowed) {
      // Permission may have been revoked outside a gesture; tell the Host so its
      // channel counts do not keep trusting an old hello.
      if (lastAnnouncedCanNotify !== false) announceEndpoint()
      return
    }
    if (!message?.title) return
    // Stay quiet only while the user is looking at the very session this
    // message is about. A focused page showing another session is a
    // background completion and must still notify: the Host skips mobile
    // push while the desktop is unlocked, so silencing both drops the alert.
    if (document.hasFocus()) {
      const viewing = currentSessionId()
      if (typeof message.sessionId !== 'string' || viewing === undefined || viewing === message.sessionId) return
    }
    const id = typeof message.id === 'string' && message.id.length > 0 ? message.id : undefined
    if (!claimNotification(id)) return
    const body = [message.subtitle, message.body].filter(Boolean).join('\n')
    if (pushActive) {
      // Web Push owns mobile alerts; also provide a page-driven SW fallback when
      // the Host has no stored subscription (push.json was reset or rotated).
      void showViaServiceWorker(message, body).then(showed => {
        if (!showed) releaseNotificationClaim(id)
      })
      return
    }
    try {
      const options = { body }
      if (id) options.tag = id
      const notification = new Notification(message.title, options)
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
    } catch {
      // Notification constructor unsupported (mobile); fall back to the active SW.
      void showViaServiceWorker(message, body).then(showed => {
        if (!showed) releaseNotificationClaim(id)
      })
    }
  }

  /** Schedule exactly one reconnect attempt; repeated gestures must not pile timers up. */
  const scheduleRetry = () => {
    if (disposed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, RETRY_MS)
  }

  /**
   * Connect to the channel; retry if `connection` is not injected yet or on
   * close. This runs without notification permission: pages that cannot show
   * notifications still report which session is in front so phone pushes can
   * be skipped while the user is looking at that session elsewhere.
   */
  const connect = () => {
    if (disposed || socket) return
    const connection = ctx.get('connection')
    if (!connection) {
      scheduleRetry()
      return
    }
    let current
    try {
      if (typeof connection.openWebSocket === 'function') {
        current = connection.openWebSocket(NOTIFY_SOCKET_PATH)
      } else {
        // Older hosts without connection.openWebSocket (0.2/custom); DSH
        // 0.3.0-rc.4+ provides it. Their web UI is served over HTTP, so a
        // same-origin native WebSocket still carries the signed session cookie
        // to the Host's connection.admit check.
        const location = globalThis.location ?? globalThis.window?.location
        if (typeof WebSocket !== 'function' || !location?.href) {
          scheduleRetry()
          return
        }
        const url = new URL(NOTIFY_SOCKET_PATH, location.href)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        current = new WebSocket(url.href)
      }
    } catch {
      scheduleRetry()
      return
    }
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    socket = current
    announceEndpoint()
    current.addEventListener('open', () => {
      if (socket === current) announceEndpoint()
    })
    current.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        // Non-JSON frames (heartbeats) are ignored.
        return
      }
      if (message?.type === 'notify-focus-query') {
        // Control frame from the Host: never show it as a notification.
        replyFocusState(current, message)
        return
      }
      if (message?.type === 'notify-push-sync') {
        if (socket !== current || disposed) return
        const endpointStored = message.endpointStored === true
        const keyChanged =
          typeof message.key === 'string' &&
          typeof pushServerKey === 'string' &&
          message.key !== pushServerKey
        if (!endpointStored || keyChanged) {
          // The Host lost this endpoint or rotated its VAPID key: drop the
          // sticky pushActive state and subscribe again from scratch.
          pushActive = false
          pushEndpoint = undefined
          void setupPush()
        } else if (!pushActive && granted()) {
          void setupPush()
        }
        return
      }
      try {
        show(message)
      } catch {
        // Notification constructor unsupported in this environment: ignore.
      }
    })
    current.addEventListener('close', () => {
      if (socket === current) socket = undefined
      if (!disposed) scheduleRetry()
    })
  }

  // ── Web Push (Service Worker + VAPID) ─────────────────────────────────

  /** VAPID public keys travel as base64url; PushManager wants raw bytes. */
  const decodeKey = text => {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
    const raw = atob(padded)
    const bytes = new Uint8Array(raw.length)
    for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index)
    return bytes
  }

  const sameKey = (buffer, bytes) => {
    if (!buffer) return false
    const existing = new Uint8Array(buffer)
    if (existing.length !== bytes.length) return false
    for (let index = 0; index < bytes.length; index += 1) {
      if (existing[index] !== bytes[index]) return false
    }
    return true
  }

  const pushRequest = async (path, init) => {
    const response = await fetch(PUSH_API + path, {
      credentials: 'same-origin',
      signal: lifetime.signal,
      ...init,
    })
    let body = null
    try {
      body = await response.json()
    } catch {
      // Empty or non-JSON error response; status below carries the failure.
    }
    if (!response.ok || (body && body.ok === false)) {
      throw new Error((body && body.error) || `HTTP ${response.status}`)
    }
    return body || {}
  }

  /** Wait for the active Service Worker registration, bounded to avoid a stuck ready promise. */
  const waitForWorkerReady = () =>
    new Promise(resolve => {
      let settled = false
      let timer
      const finish = value => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolve(value)
      }
      timer = setTimeout(() => finish(undefined), 8000)
      Promise.resolve(navigator.serviceWorker.ready).then(finish, () => finish(undefined))
    })

  const setupPush = async () => {
    if (disposed || pushActive || pushBusy) return
    if (!granted() || !pushSupported()) return
    pushBusy = true
    try {
      const registered = await navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: '/' })
      if (disposed) return
      const activated = await waitForWorkerReady()
      if (disposed) return
      const registration = activated || registered
      if (!registration || !registration.pushManager) throw new Error('推送服务未就绪')
      const info = await pushRequest('/key')
      if (disposed) return
      if (!info.key) throw new Error('通知服务未返回推送公钥')
      if (typeof info.key === 'string') pushServerKey = info.key
      const serverKey = decodeKey(info.key)
      let subscription = await registration.pushManager.getSubscription()
      if (disposed) return
      const subscribedKey = subscription && subscription.options && subscription.options.applicationServerKey
      if (subscription && subscribedKey && !sameKey(subscribedKey, serverKey)) {
        // The Host regenerated its VAPID keys; the old subscription can no
        // longer be used with the new private key.
        try {
          await subscription.unsubscribe()
        } catch {
          // Already gone.
        }
        subscription = null
      }
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: serverKey,
        })
        if (disposed) return
      }
      const payload = typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription
      await pushRequest('/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscription: payload }),
      })
      if (disposed) return
      if (payload && typeof payload.endpoint === 'string' && payload.endpoint.length > 0) {
        pushEndpoint = payload.endpoint
      }
      pushActive = true
      announceEndpoint()
    } catch (error) {
      // Registration or permission may not be ready yet; the next gesture retries.
      if (!disposed && typeof console !== 'undefined') console.warn?.('[notify-plus] Web Push 订阅未完成：', error)
    } finally {
      pushBusy = false
    }
  }

  /** Refresh Host state when the browser notification permission changes outside a gesture. */
  const onPermissionChange = () => {
    if (disposed) return
    announceEndpoint()
    if (granted()) void setupPush()
  }
  const watchPermissions = async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.permissions || typeof navigator.permissions.query !== 'function') return
      const status = await navigator.permissions.query({ name: 'notifications' })
      if (disposed || !status) return
      permissionStatus = status
      if (typeof status.addEventListener === 'function') {
        permissionStatusHandler = onPermissionChange
        status.addEventListener('change', permissionStatusHandler)
      } else {
        status.onchange = onPermissionChange
      }
    } catch {
      // Permissions API unavailable: gestures and hello sync still refresh canNotify.
    }
  }

  // A notification click is handled by the Service Worker: it stores the
  // session id in Cache Storage and focuses the app. The page drains that entry
  // on boot/focus and opens the session through the same uiWorkspace API as
  // the desktop click handler (also after the app was fully closed).
  const serviceWorker = typeof navigator !== 'undefined' && navigator.serviceWorker ? navigator.serviceWorker : undefined
  const openSession = sessionId => {
    try {
      const workspace = ctx.get('uiWorkspace')
      if (!workspace || typeof workspace.openSession !== 'function') return false
      workspace.openSession(sessionId)
      return true
    } catch {
      return false
    }
  }
  let draining = false
  const drainPending = async () => {
    if (disposed || draining || !serviceWorker) return
    if (typeof caches === 'undefined' || !globalThis.location?.origin) return
    if (!ctx.get('uiWorkspace')) return
    draining = true
    try {
      const cache = await caches.open(PENDING_CACHE)
      if (disposed) return
      const key = `${globalThis.location.origin}${PENDING_KEY}`
      const response = await cache.match(key)
      if (disposed) return
      if (!response) return
      const sessionId = (await response.text()).trim()
      if (disposed) return
      if (sessionId && !openSession(sessionId)) return
      await cache.delete(key)
    } catch {
      // Cache Storage or navigation unavailable: ignore, retry on next focus.
    } finally {
      draining = false
    }
  }
  const wake = () => {
    void drainPending()
  }
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') wake()
  }
  const onSwMessage = event => {
    if (event?.data?.type === 'dsh-notify-open-session') wake()
  }
  const wakeTimers = []
  const windowListeners = []
  if (serviceWorker) {
    serviceWorker.addEventListener?.('message', onSwMessage)
    wakeTimers.push(setTimeout(wake, 800), setTimeout(wake, 2500), setTimeout(wake, 6000))
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', wake)
      window.addEventListener('pageshow', wake)
      windowListeners.push(['focus', wake], ['pageshow', wake])
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  }

  /**
   * Browsers only allow permission requests in a user gesture; Electron grants
   * it by default. After granting, connect immediately and subscribe to push.
   */
  const ask = () => {
    if (typeof Notification !== 'function' || Notification.permission !== 'default') {
      connect()
      void setupPush()
      announceEndpoint()
      return
    }
    if (permissionPending) return
    permissionPending = true
    Notification.requestPermission().then(
      () => {
        permissionPending = false
        connect()
        void setupPush()
        announceEndpoint()
      },
      () => {
        permissionPending = false
      },
    )
  }

  document.addEventListener('pointerdown', ask)
  document.addEventListener('click', ask)
  document.addEventListener('keydown', ask)
  connect()
  void setupPush()
  void watchPermissions()

  return () => {
    disposed = true
    lifetime.abort()
    for (const cancel of [...renderCancels]) cancel()
    document.removeEventListener('pointerdown', ask)
    document.removeEventListener('click', ask)
    document.removeEventListener('keydown', ask)
    if (permissionStatus) {
      if (permissionStatusHandler && typeof permissionStatus.removeEventListener === 'function') {
        permissionStatus.removeEventListener('change', permissionStatusHandler)
      } else if (permissionStatus.onchange === onPermissionChange) {
        permissionStatus.onchange = null
      }
      permissionStatus = undefined
    }
    if (serviceWorker) {
      serviceWorker.removeEventListener?.('message', onSwMessage)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
    for (const [name, listener] of windowListeners) {
      try {
        window.removeEventListener(name, listener)
      } catch {
        // Window already gone.
      }
    }
    for (const timer of wakeTimers) clearTimeout(timer)
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    try {
      socket?.close()
    } catch {
      // Already disconnected.
    }
  }
}
