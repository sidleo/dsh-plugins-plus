/**
 * RPC route regressions for the core row's /status, /log and /reconcile routes:
 * - CR-03: old DSH (0.1.7/0.2) has no webServer route auth and passes no peer;
 *   the handler must apply connection.admit() itself (fail closed without it).
 * - CR-04: /reconcile ignores its body but must cap it, time out, and never run
 *   the pass after abort/close/error.
 * - CR-06: wrong methods answer 405 + Allow and raw errors stay in the host log.
 * - Route disposers stay owned by the calling ctx effect.
 */

import assert from 'node:assert/strict'
import { registerRoutes, API_PREFIX } from '../../src/core/rpc.ts'

class FakeEmitter {
  handlers = new Map()

  on(event, fn) {
    const list = this.handlers.get(event) ?? []
    list.push(fn)
    this.handlers.set(event, list)
    return this
  }

  off(event, fn) {
    const list = this.handlers.get(event)
    if (list === undefined) return this
    const index = list.indexOf(fn)
    if (index !== -1) list.splice(index, 1)
    return this
  }

  emit(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args)
  }
}

class FakeReq extends FakeEmitter {
  constructor(method) {
    super()
    this.method = method
    this.aborted = false
    this.readableEnded = false
    this.paused = false
    this.destroyed = false
    this.destroyCalls = 0
  }

  pause() { this.paused = true }
  resume() {}
  destroy() { this.destroyed = true; this.destroyCalls += 1 }
}

class FakeRes extends FakeEmitter {
  constructor() {
    super()
    this.statusCode = undefined
    this.headers = undefined
    this.body = undefined
    this.headersSent = false
    this.writableEnded = false
    this.destroyed = false
  }

  writeHead(code, headers) {
    this.statusCode = code
    this.headers = headers
    this.headersSent = true
  }

  end(body) {
    this.body = body
    this.writableEnded = true
  }
}

function makeEnv({ connection, peer, handlers } = {}) {
  const routes = new Map()
  const cleanups = []
  const logs = []
  const calls = { status: 0, log: 0, reconcile: 0, admit: 0 }
  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const fakeConnection = connection === undefined
    ? undefined
    : {
        admit(req) {
          calls.admit += 1
          return typeof connection === 'function' ? connection(req) : connection
        },
      }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'connection') return fakeConnection
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    logger: { warn(message) { logs.push(String(message)) } },
  }
  const resolvedHandlers = {
    async status() { calls.status += 1; return { ok: true, components: [] } },
    async log() { calls.log += 1; return 'log text' },
    async reconcile() { calls.reconcile += 1; return { ok: true, report: { written: 0 } } },
    ...handlers,
  }
  assert.equal(registerRoutes(ctx, resolvedHandlers), true, 'registerRoutes should install all three routes')
  assert.equal(routes.size, 3, 'registerRoutes should register exactly three routes')
  const invoke = (path, method, options = {}) => {
    const route = routes.get(API_PREFIX + path)
    assert.ok(route, `route ${path} should be registered`)
    const req = options.req ?? new FakeReq(method)
    const res = options.res ?? new FakeRes()
    const promise = route.handler(req, res, options.peer === undefined ? peer : options.peer)
    return { req, res, promise }
  }
  return { routes, cleanups, logs, calls, invoke }
}

const checks = []
const check = (name, fn) => checks.push({ name, fn })

// ── CR-03: old-host authentication fence ─────────────────────────────
check('old host without connection fails closed with 503', async () => {
  const env = makeEnv()
  const { res, promise } = env.invoke('/status', 'GET')
  await promise
  assert.equal(res.statusCode, 503, 'missing connection must answer 503')
  assert.equal(res.body, 'authentication unavailable', '503 body should be generic')
  assert.equal(env.calls.status, 0, 'status handler must not run without admission')
})

for (const [rejection, expected, text] of [
  [401, 401, 'unauthorized'],
  [403, 403, 'forbidden'],
  [503, 503, 'authentication unavailable'],
]) {
  check(`old host maps connection.admit rejection ${rejection} to HTTP ${expected}`, async () => {
    const env = makeEnv({ connection: () => ({ rejection }) })
    const { res, promise } = env.invoke('/status', 'GET')
    await promise
    assert.equal(res.statusCode, expected, `rejection ${rejection} should map to ${expected}`)
    assert.equal(res.body, text, 'rejection body should not leak details')
    assert.equal(env.calls.admit, 1, 'connection.admit should be called exactly once')
    assert.equal(env.calls.status, 0, 'status handler must not run after rejection')
  })
}

check('old host admits via connection.admit and serves all three formats', async () => {
  const env = makeEnv({ connection: { peer: { principal: 'owner' } } })
  const status = env.invoke('/status', 'GET')
  await status.promise
  assert.equal(status.res.statusCode, 200, 'admitted status should be 200')
  assert.equal(status.res.headers['content-type'], 'application/json', 'status must stay JSON')
  assert.deepEqual(JSON.parse(status.res.body), { ok: true, components: [] })

  const log = env.invoke('/log', 'GET')
  await log.promise
  assert.equal(log.res.statusCode, 200, 'admitted log should be 200')
  assert.equal(log.res.headers['content-type'], 'text/plain; charset=utf-8', 'log must stay text/plain')
  assert.equal(log.res.body, 'log text')

  const reconcile = env.invoke('/reconcile', 'POST')
  reconcile.req.emit('end')
  await reconcile.promise
  assert.equal(reconcile.res.statusCode, 200, 'admitted reconcile should be 200')
  assert.equal(reconcile.res.headers['content-type'], 'application/json', 'reconcile must stay JSON')
  assert.equal(JSON.parse(reconcile.res.body).report.written, 0)
  assert.equal(env.calls.status, 1)
  assert.equal(env.calls.log, 1)
  assert.equal(env.calls.reconcile, 1)
})

check('host-authenticated peer skips connection.admit', async () => {
  const env = makeEnv({ peer: { principal: 'owner' }, connection: () => ({ rejection: 401 }) })
  const { res, promise } = env.invoke('/status', 'GET')
  await promise
  assert.equal(res.statusCode, 200, 'peer means the host already authenticated the route')
  assert.equal(env.calls.admit, 0, 'must not re-admit a host-authenticated request')
})

// ── CR-04: bounded, abort-safe /reconcile body ───────────────────────
check('reconcile rejects an oversized declared Content-Length with 413', async () => {
  const env = makeEnv({ peer: {} })
  const req = new FakeReq('POST')
  req.headers = { 'content-length': String(8 * 1024 + 1) }
  const { res, promise } = env.invoke('/reconcile', 'POST', { req })
  await promise
  assert.equal(res.statusCode, 413, 'declared oversized body must be 413')
  assert.equal(res.headers.connection, 'close', 'oversized body must close the connection')
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'Request body too large' })
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run for an oversized body')
  assert.equal(req.destroyCalls, 1, 'oversized request must be destroyed')
})

check('reconcile rejects an oversized streamed body without buffering it', async () => {
  const env = makeEnv({ peer: {} })
  const { req, res, promise } = env.invoke('/reconcile', 'POST')
  req.emit('data', Buffer.alloc(8 * 1024 + 1, 1))
  await promise
  assert.equal(res.statusCode, 413, 'streamed oversized body must be 413')
  assert.equal(res.headers.connection, 'close', 'oversized body must close the connection')
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run after exceeding the limit')
  assert.equal(req.paused, true, 'oversized request should be paused')
  assert.equal(req.destroyCalls, 1, 'oversized request must be destroyed')
})

check('reconcile accepts a body within the 8 KiB limit', async () => {
  const env = makeEnv({ peer: {} })
  const { req, res, promise } = env.invoke('/reconcile', 'POST')
  req.emit('data', Buffer.alloc(8 * 1024, 2))
  req.emit('end')
  await promise
  assert.equal(res.statusCode, 200, 'body at the limit should pass')
  assert.equal(env.calls.reconcile, 1, 'reconcile should run after a valid body')
})

check('reconcile request abort before body end never runs the pass', async () => {
  const env = makeEnv({ peer: {} })
  const { req, res, promise } = env.invoke('/reconcile', 'POST')
  req.aborted = true
  req.emit('aborted')
  await promise
  assert.equal(res.statusCode, undefined, 'aborted request must not receive a response')
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run after request abort')
  assert.equal(req.destroyCalls, 1, 'aborted request must be destroyed')
})

check('reconcile response close before body end never runs the pass', async () => {
  const env = makeEnv({ peer: {} })
  const { res, promise } = env.invoke('/reconcile', 'POST')
  res.destroyed = true
  res.emit('close')
  await promise
  assert.equal(res.statusCode, undefined, 'closed response must not be written')
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run after response close')
})

check('reconcile request stream error returns generic 400 and never runs the pass', async () => {
  const env = makeEnv({ peer: {} })
  const { req, res, promise } = env.invoke('/reconcile', 'POST')
  req.emit('error', new Error('socket blew up'))
  await promise
  assert.equal(res.statusCode, 400, 'stream error must be 400')
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'Bad Request' })
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run after a body stream error')
  assert.equal(req.destroyCalls, 1, 'failed body request must be destroyed')
})

check('reconcile body timeout returns 408 and never runs the pass', async () => {
  const env = makeEnv({ peer: {} })
  const { req, res, promise } = env.invoke('/reconcile', 'POST')
  // The route's own timer is unref'd; a real HTTP socket keeps the process alive.
  const keepAlive = setTimeout(() => {}, 12000)
  const started = Date.now()
  try {
    await promise
  } finally {
    clearTimeout(keepAlive)
  }
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 4500 && elapsed < 11000, `timeout should fire near 5s (got ${elapsed}ms)`)
  assert.equal(res.statusCode, 408, 'stalled body must answer 408')
  assert.equal(res.headers.connection, 'close', 'timeout must close the connection')
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'Request timeout' })
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run after body timeout')
  assert.equal(req.paused, true, 'timed-out request should be paused')
  assert.equal(req.destroyCalls, 1, 'timed-out request must be destroyed')
})

// ── CR-06: method rules and error redaction ──────────────────────────
check('/status answers 405 with Allow for non-GET/HEAD methods', async () => {
  const env = makeEnv({ peer: {} })
  const { res, promise } = env.invoke('/status', 'POST')
  await promise
  assert.equal(res.statusCode, 405, 'POST /status should be 405')
  assert.equal(res.headers.allow, 'GET, HEAD', '405 must advertise Allow')
  assert.equal(res.headers['content-type'], 'application/json', 'status 405 should stay JSON')
  assert.equal(JSON.parse(res.body).ok, false)
  assert.equal(env.calls.status, 0, 'status handler must not run for the wrong method')
})

check('/log answers 405 with Allow for non-GET/HEAD methods', async () => {
  const env = makeEnv({ peer: {} })
  const { res, promise } = env.invoke('/log', 'POST')
  await promise
  assert.equal(res.statusCode, 405, 'POST /log should be 405')
  assert.equal(res.headers.allow, 'GET, HEAD', '405 must advertise Allow')
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8', 'log 405 should stay text')
  assert.equal(res.body, 'Method Not Allowed')
  assert.equal(env.calls.log, 0, 'log handler must not run for the wrong method')
})

check('/reconcile answers 405 with Allow: POST for non-POST methods', async () => {
  const env = makeEnv({ peer: {} })
  const { res, promise } = env.invoke('/reconcile', 'GET')
  await promise
  assert.equal(res.statusCode, 405, 'GET /reconcile should be 405')
  assert.equal(res.headers.allow, 'POST', '405 must advertise Allow: POST')
  assert.equal(res.headers['content-type'], 'application/json', 'reconcile 405 should stay JSON')
  assert.equal(JSON.parse(res.body).ok, false)
  assert.equal(env.calls.reconcile, 0, 'reconcile must not run for the wrong method')
})

check('handler errors are generic to clients while the raw message stays in host logs', async () => {
  const env = makeEnv({
    peer: {},
    handlers: {
      async status() { throw new Error('secret /Users/alice/profile') },
      async log() { throw new Error('secret log path') },
      async reconcile() { throw new Error('secret reconcile path') },
    },
  })
  const status = env.invoke('/status', 'GET')
  await status.promise
  assert.equal(status.res.statusCode, 500, 'status error should be 500')
  assert.deepEqual(JSON.parse(status.res.body), { ok: false, error: 'Internal error' })
  assert.equal(status.res.body.includes('secret'), false, 'status response must not leak error details')

  const log = env.invoke('/log', 'GET')
  await log.promise
  assert.equal(log.res.statusCode, 500, 'log error should be 500')
  assert.equal(log.res.body, '读取运行日志失败', 'log error body must be generic')
  assert.equal(log.res.body.includes('secret'), false, 'log response must not leak error details')

  const reconcile = env.invoke('/reconcile', 'POST')
  reconcile.req.emit('end')
  await reconcile.promise
  assert.equal(reconcile.res.statusCode, 500, 'reconcile error should be 500')
  assert.deepEqual(JSON.parse(reconcile.res.body), { ok: false, error: 'Internal error' })
  assert.equal(reconcile.res.body.includes('secret'), false, 'reconcile response must not leak error details')
  assert.equal(env.logs.some(line => line.includes('secret')), true, 'host log should retain the raw failure for diagnosis')
})

// ── Route ownership ──────────────────────────────────────────────────
check('route disposers are released by the calling ctx effect', async () => {
  const env = makeEnv({ peer: {} })
  assert.equal(env.routes.size, 3, 'three routes should be live')
  for (const cleanup of env.cleanups.splice(0)) cleanup()
  assert.equal(env.routes.size, 0, 'effect cleanup must remove all three routes')
})

let failures = 0
let passed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures += 1
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
if (failures > 0) {
  console.error(`${failures} of ${checks.length} checks failed`)
  process.exit(1)
}
console.log(`all ${passed} checks passed`)
