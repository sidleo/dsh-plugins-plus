/**
 * The bundle's read-only browser surface.
 *
 * Everything the user *changes* goes through DSH's own configuration pipeline
 * (`ctx.configForms` in the browser → the settings document → the config
 * editor → the profile patch), so this module only answers questions the
 * client cannot compute: which presets exist, what each one currently runs,
 * which components are mounted, and what the takeover engine has been doing
 * (plain text, for the configuration page's log link). One POST route exists to
 * ask the engine for another pass after a manual patch edit.
 *
 * Routes must stay unique — registering the same path twice throws — and every
 * route answers JSON (the log answers text), so the client can render a failure
 * instead of a blank page.
 *
 * The routes stay on `webServer` so every supported DSH keeps the same paths,
 * response formats and method rules. DSH 0.3/0.4 authenticate the route before
 * calling the handler and pass the admitted `peer`; DSH 0.1.7/0.2 enforce
 * neither route auth nor the Host/Origin fence, so when `peer` is absent the
 * handler re-checks the request through `connection.admit()` (the same fence
 * the `/api` prefix uses) and fails closed if that service is unavailable.
 *
 * @module @sidleo3/dsh-plugins-plus/rpc
 */

import type { Context } from '@deepseek-ai/cordis'

/** The subset of `ctx.webServer` this package uses. */
export interface WebServerLike {
  register(route: {
    kind: string
    path: string
    handler: (req: HttpRequestLike, res: HttpResponseLike, peer?: unknown) => void | Promise<void>
  }): () => void
}

interface ListenerTarget {
  off?: (event: string, callback: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, callback: (...args: unknown[]) => void) => unknown
}

interface HttpRequestLike extends ListenerTarget {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  aborted?: boolean
  readableEnded?: boolean
  on?: (event: string, callback: (...args: unknown[]) => void) => unknown
  pause?: () => void
  resume?: () => void
  destroy?: () => void
}

interface HttpResponseLike extends ListenerTarget {
  writeHead: (code: number, headers: Record<string, string>) => void
  end: (body: string) => void
  headersSent?: boolean
  writableEnded?: boolean
  destroyed?: boolean
  on?: (event: string, callback: (...args: unknown[]) => void) => unknown
}

/** The subset of `ctx.connection` the old-host authentication fence uses. */
interface ConnectionLike {
  admit?: (request: unknown) => { rejection?: unknown; peer?: unknown } | undefined
}

/** The API prefix every route of this bundle lives under. */
export const API_PREFIX = '/api/dsh-plugins-plus'

/** What the host answers the browser. */
export interface RpcHandlers {
  /** Everything the configuration page needs to render status. */
  status(): Promise<unknown>
  /** The engine's run log as plain text, behind the page's log link. */
  log(): Promise<string>
  /** Run one engine pass now, after a manual patch edit. */
  reconcile(): Promise<unknown>
}

/** The reconcile body is ignored; keep its accepted size tiny. */
const MAX_RECONCILE_BODY_BYTES = 8 * 1024
/** How long a reconcile request may take to finish sending its ignored body. */
const RECONCILE_BODY_TIMEOUT_MS = 5000

/** A request-body failure that maps to an HTTP status; 0 means the client left. */
class RequestBodyError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'RequestBodyError'
    this.status = status
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function responseFinished(res: HttpResponseLike): boolean {
  return res.writableEnded === true || res.destroyed === true
}

function canRespond(res: HttpResponseLike): boolean {
  return !responseFinished(res) && res.headersSent !== true
}

function detachListener(
  target: ListenerTarget | undefined,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof target?.off === 'function') target.off(event, listener)
  else if (typeof target?.removeListener === 'function') target.removeListener(event, listener)
}

function chunkBytes(chunk: unknown): number {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk)
  if (chunk instanceof Uint8Array) return chunk.byteLength
  return Buffer.byteLength(String(chunk))
}

/**
 * Read and discard a small request body without buffering it.
 * Rejects on oversize, timeout, stream error, or client abort instead of
 * letting the caller run a side effect for a request that went away.
 */
function readReconcileBody(req: HttpRequestLike, res: HttpResponseLike): Promise<void> {
  return new Promise((resolve, reject) => {
    if (req.readableEnded === true) {
      resolve()
      return
    }
    const declared = req.headers?.['content-length']
    const declaredLength = typeof declared === 'string' ? declared : Array.isArray(declared) ? declared[0] : undefined
    if (declaredLength !== undefined && /^\d+$/.test(declaredLength.trim()) && Number(declaredLength) > MAX_RECONCILE_BODY_BYTES) {
      reject(new RequestBodyError(413, 'request body too large'))
      return
    }
    const attach = req.on
    if (typeof attach !== 'function') {
      reject(new RequestBodyError(400, 'request body is unreadable'))
      return
    }
    let settled = false
    let received = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      detachListener(req, 'data', onData)
      detachListener(req, 'end', onEnd)
      detachListener(req, 'error', onError)
      detachListener(req, 'aborted', onAborted)
      detachListener(req, 'close', onClose)
      detachListener(res, 'close', onResponseClose)
    }
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      finish()
    }
    const onData = (chunk?: unknown): void => {
      received += chunkBytes(chunk)
      if (received <= MAX_RECONCILE_BODY_BYTES) return
      req.pause?.()
      settle(() => reject(new RequestBodyError(413, 'request body too large')))
    }
    const onEnd = (): void => settle(() => resolve())
    const onError = (): void => settle(() => reject(new RequestBodyError(400, 'request body failed')))
    const onAborted = (): void => settle(() => reject(new RequestBodyError(0, 'request aborted')))
    const onClose = (): void => settle(() => reject(new RequestBodyError(0, 'request closed')))
    const onResponseClose = (): void => {
      // A close after the response was fully written is the normal ending; a
      // close before that means the client went away while the body was open.
      if (res.writableEnded === true) return
      settle(() => reject(new RequestBodyError(0, 'response closed')))
    }
    attach.call(req, 'data', onData)
    attach.call(req, 'end', onEnd)
    attach.call(req, 'error', onError)
    attach.call(req, 'aborted', onAborted)
    attach.call(req, 'close', onClose)
    res.on?.('close', onResponseClose)
    if (settled) return
    timer = setTimeout(() => {
      req.pause?.()
      settle(() => reject(new RequestBodyError(408, 'request body timed out')))
    }, RECONCILE_BODY_TIMEOUT_MS)
    // Never hold the process open for a client that stopped sending body bytes.
    ;(timer as unknown as { unref?: () => void }).unref?.()
    req.resume?.()
  })
}

function sendJson(
  res: HttpResponseLike,
  body: unknown,
  code = 200,
  extra?: Record<string, string>,
): void {
  if (!canRespond(res)) return
  res.writeHead(code, { ...extra, 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendText(
  res: HttpResponseLike,
  body: string,
  code = 200,
  extra?: Record<string, string>,
): void {
  if (!canRespond(res)) return
  res.writeHead(code, { ...extra, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * Allow the request unless the host did not authenticate it.
 * DSH 0.3/0.4 call the handler with the admitted peer; older host-webserver
 * builds pass no peer, so apply the shared Connection Host/Origin + credential
 * fence here instead of exposing the route unauthenticated.
 */
function authorizeRequest(
  ctx: Context,
  req: HttpRequestLike,
  res: HttpResponseLike,
  peer: unknown,
): boolean {
  if (peer !== undefined) return true
  const connection = ctx.get('connection') as ConnectionLike | undefined
  if (typeof connection?.admit !== 'function') {
    sendText(res, 'authentication unavailable', 503)
    return false
  }
  let admission: { rejection?: unknown; peer?: unknown } | undefined
  try {
    admission = connection.admit(req)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugins-plus] connection.admit failed: ${errorText(error)}`)
    sendText(res, 'authentication unavailable', 503)
    return false
  }
  if (admission === undefined || admission.rejection !== undefined || admission.peer === undefined) {
    const rejection = admission?.rejection
    const status = rejection === 403 || rejection === 503 ? rejection : 401
    sendText(res, status === 403 ? 'forbidden' : status === 503 ? 'authentication unavailable' : 'unauthorized', status)
    return false
  }
  return true
}

function allowMethod(
  req: HttpRequestLike,
  res: HttpResponseLike,
  allowed: readonly string[],
  responseKind: 'json' | 'text',
): boolean {
  const method = req.method?.toUpperCase()
  // Real Node requests always carry a method; an absent method stays accepted for direct/in-process calls.
  if (method === undefined || allowed.includes(method)) return true
  const allow = allowed.join(', ')
  if (responseKind === 'json') sendJson(res, { ok: false, error: 'Method Not Allowed' }, 405, { allow })
  else sendText(res, 'Method Not Allowed', 405, { allow })
  return false
}

/** Report a body failure, close the connection, and never echo internal messages. */
function failRequestBody(req: HttpRequestLike, res: HttpResponseLike, error: unknown): void {
  const failure = error instanceof RequestBodyError ? error : new RequestBodyError(400, 'bad request body')
  const status = failure.status
  if (status === 0) {
    req.destroy?.()
    return
  }
  const message = status === 413 ? 'Request body too large' : status === 408 ? 'Request timeout' : 'Bad Request'
  sendJson(res, { ok: false, error: message }, status, { connection: 'close' })
  req.destroy?.()
}

/**
 * Register the bundle's routes.
 * @param ctx - plugin context providing `webServer` (and, on old hosts, `connection`).
 * @param handlers - the host-side answers.
 * @returns whether the routes were registered.
 */
export function registerRoutes(ctx: Context, handlers: RpcHandlers): boolean {
  const webServer = ctx.get('webServer') as WebServerLike | undefined
  if (webServer?.register === undefined) return false

  const jsonRoute = (
    name: string,
    allowed: readonly string[],
    run: (req: HttpRequestLike, res: HttpResponseLike) => Promise<unknown>,
  ): ((req: HttpRequestLike, res: HttpResponseLike, peer?: unknown) => Promise<void>) => {
    return async (req, res, peer) => {
      if (!authorizeRequest(ctx, req, res, peer)) return
      if (!allowMethod(req, res, allowed, 'json')) return
      try {
        sendJson(res, await run(req, res))
      } catch (error) {
        if (error instanceof RequestBodyError) {
          failRequestBody(req, res, error)
          return
        }
        ctx.logger?.warn?.(`[dsh-plugins-plus] ${name} failed: ${errorText(error)}`)
        sendJson(res, { ok: false, error: 'Internal error' }, 500)
      }
    }
  }

  const disposers: Array<() => void> = []
  try {
    disposers.push(webServer.register({
      kind: 'exact',
      path: `${API_PREFIX}/status`,
      handler: jsonRoute('status', ['GET', 'HEAD'], () => handlers.status()),
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${API_PREFIX}/log`,
      handler: async (req, res, peer) => {
        if (!authorizeRequest(ctx, req, res, peer)) return
        if (!allowMethod(req, res, ['GET', 'HEAD'], 'text')) return
        try {
          sendText(res, await handlers.log())
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-plugins-plus] log failed: ${errorText(error)}`)
          sendText(res, '读取运行日志失败', 500)
        }
      },
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: `${API_PREFIX}/reconcile`,
      handler: jsonRoute('reconcile', ['POST'], async (req, res) => {
        await readReconcileBody(req, res)
        if (req.aborted === true || responseFinished(res)) throw new RequestBodyError(0, 'request closed')
        return handlers.reconcile()
      }),
    }))
  } catch (error) {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    throw error
  }

  // webServer.register only returns a disposer; it does not tie the route to
  // the calling fiber. Without an effect the old core row keeps `/status`,
  // `/log` and `/reconcile` alive after a reload, so the replacement row hits
  // "duplicate exact route" and the browser keeps reading the disposed
  // service's mounted=false snapshot (the notification page never reconnects).
  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  })

  return true
}
