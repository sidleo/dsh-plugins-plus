/**
 * notify-plus regressions for the review fixes (N-01/02/03/05/06/07/09/13 + client).
 * Deterministic, no network, temp DSH_HOME only; run with:
 *   node --experimental-transform-types scripts/regressions/notify.mjs
 */

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const notify = await import(pathToFileURL(path.join(ROOT, 'src/components/notify/index.ts')).href)
const push = await import(pathToFileURL(path.join(ROOT, 'src/components/notify/push.ts')).href)
const client = await import(pathToFileURL(path.join(ROOT, 'src/client/notify.ts')).href)
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-regression-'))
const ORIGINAL_DSH_HOME = process.env.DSH_HOME
let homeCounter = 0

function freshHome(label) {
  const dir = path.join(TMP_ROOT, `${++homeCounter}-${label}`)
  fs.mkdirSync(dir, { recursive: true })
  process.env.DSH_HOME = dir
  return dir
}

const RFC_KEYS = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
}
const RFC_SUB = { endpoint: 'https://web.push.apple.com/QExample', keys: RFC_KEYS }
const sub = endpoint => ({ endpoint, keys: RFC_KEYS })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function decodeServerFrame(buffer) {
  assert.ok(Buffer.isBuffer(buffer) && buffer.length >= 2, 'a server frame must have a header')
  const opcode = buffer[0] & 0x0f
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    assert.ok(buffer.length >= 4, '16-bit frame header needs length bytes')
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    assert.ok(buffer.length >= 10, '64-bit frame header needs length bytes')
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  assert.ok(buffer.length >= offset + length, 'frame body is truncated')
  return { opcode, payload: buffer.subarray(offset, offset + length) }
}

function serverJson(socket) {
  const out = []
  for (const chunk of socket.writes) {
    let frame
    try { frame = decodeServerFrame(chunk) } catch { continue }
    if (frame.opcode !== 0x1) continue
    try { out.push(JSON.parse(frame.payload.toString('utf8'))) } catch {}
  }
  return out
}

function clientFrame(payloadInput, { opcode = 0x1, fin = true } = {}) {
  const payload = Buffer.isBuffer(payloadInput) ? payloadInput : Buffer.from(String(payloadInput), 'utf8')
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const masked = Buffer.from(payload)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  const first = (fin ? 0x80 : 0) | opcode
  const head = payload.length < 126
    ? Buffer.from([first, 0x80 | payload.length])
    : Buffer.from([first, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([head, mask, masked])
}

function makeSocket() {
  const handlers = new Map()
  const writes = []
  let ended = false
  let destroyed = false
  return {
    writes,
    get ended() { return ended },
    get destroyed() { return destroyed },
    write(chunk) { writes.push(Buffer.from(chunk)); return true },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return this
    },
    end() { ended = true },
    destroy() { destroyed = true },
    setNoDelay() {},
    emit(event, value) { for (const fn of [...(handlers.get(event) ?? [])]) fn(value) },
    data(chunk) { this.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) },
  }
}

const VALID_HEADERS = {
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
}

function createHost(options = {}) {
  const routes = new Map()
  const upgrades = new Map()
  const fetchRoutes = new Map()
  const handlers = new Map()
  const effects = []
  const warnings = []
  const sessions = options.sessions ?? {}
  let admitCalls = 0
  const service = { registerComponent() { return () => {} } }
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    registerUpgrade(route) { upgrades.set(route.path, route); return () => upgrades.delete(route.path) },
  }
  const connection = {
    admit() { admitCalls += 1; return options.admit ? options.admit() : { peer: {} } },
    fetch: { register(route) { fetchRoutes.set(route.path, route); return async () => {} } },
  }
  const get = name => {
    if (name === 'dshPluginsPlus') return service
    if (name === 'webServer') return webServer
    if (name === 'connection') return connection
    if (name === 'sessions') return { get: id => sessions[id] }
    if (name === 'sessionTitle') return { get: () => ({ title: '测试会话' }) }
    if (name === 'agents') return { get: () => undefined }
    if (name === 'goals') return { get: () => undefined }
    return undefined
  }
  const ctx = {
    on(name, fn, opts) { handlers.set(name, { fn, opts }); return () => {} },
    get,
    inject(names, callback) {
      callback({
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) { const dispose = run(); effects.push(dispose); return dispose },
      })
      return () => {}
    },
    effect(run) { const dispose = run(); effects.push(dispose); return dispose },
    logger: { info() {}, warn(message) { warnings.push(String(message)) } },
  }
  notify.apply(ctx)
  const dispose = async () => {
    for (const disposer of effects.splice(0)) {
      try { await disposer?.() } catch {}
    }
  }
  const status = () => {
    let body
    routes.get('/api/dsh-plugins-plus/notify/status').handler({}, { writeHead() {}, end(value) { body = value } })
    return JSON.parse(body)
  }
  const upgradeSocket = (headers = VALID_HEADERS, head, peer) => {
    const socket = makeSocket()
    upgrades.get('/api/dsh-plugins-plus/notify/socket').handler({ headers }, socket, head, peer)
    return socket
  }
  return {
    routes, upgrades, fetchRoutes, handlers, warnings, dispose, status, upgradeSocket,
    get admitCalls() { return admitCalls },
  }
}

function statusResponses(socket) {
  const first = socket.writes[0]?.toString('utf8') ?? ''
  return first
}

function closeCode(frame) {
  assert.equal(frame.opcode, 0x8, 'expected a close frame')
  assert.ok(frame.payload.length >= 2, 'close frame must carry a status code')
  return frame.payload.readUInt16BE(0)
}

const checks = []
const check = (name, fn) => checks.push({ name, fn })

// ── N-01: no module cache + cross-process lock ──────────────────────
check('N-01 push state is not cached and remove keeps external changes', async () => {
  const home = freshHome('n01-cache')
  const initial = notify.ensurePushState()
  const a = sub('https://web.push.apple.com/a')
  const b = sub('https://web.push.apple.com/b')
  notify.addPushSubscription(a)
  const file = notify.pushStatePath()
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.subscriptions = [a, b]
  fs.writeFileSync(file, JSON.stringify(raw, null, 2))
  assert.deepEqual((notify.readPushState()?.subscriptions ?? []).map(item => item.endpoint).sort(), [a.endpoint, b.endpoint],
    'state must be re-read from disk instead of a module-level cache')
  assert.equal(push.removePushSubscription(a.endpoint), true)
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(after.subscriptions.map(item => item.endpoint), [b.endpoint],
    'remove must merge with the current file and keep the externally added subscription')
  assert.equal(after.vapid.publicKey, initial.vapid.publicKey)
  const lock = `${file}.lock`
  fs.writeFileSync(lock, 'stale')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  notify.addPushSubscription(sub('https://web.push.apple.com/c'))
  assert.equal(fs.existsSync(lock), false, 'stale lock must be replaced and released')
  assert.ok(fs.existsSync(home))
})

check('N-01 cross-process add merges instead of losing subscriptions', async () => {
  const home = freshHome('n01-process')
  notify.ensurePushState()
  const moduleUrl = pathToFileURL(path.join(ROOT, 'src/components/notify/push.ts')).href
  const code = `const N = await import(${JSON.stringify(moduleUrl)}); N.addPushSubscription(JSON.parse(process.argv[1]))`
  const runWorker = payload => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', code, JSON.stringify(payload)], {
      env: { ...process.env, DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('exit', exitCode => {
      if (exitCode === 0) resolve()
      else reject(new Error(`worker exit ${exitCode}: ${stderr}`))
    })
  })
  const left = sub('https://web.push.apple.com/left')
  const right = sub('https://web.push.apple.com/right')
  await Promise.all([runWorker(left), runWorker(right)])
  const state = notify.readPushState()
  assert.ok(state, 'state file must exist')
  assert.deepEqual(state.subscriptions.map(item => item.endpoint).sort(), [left.endpoint, right.endpoint],
    'both concurrent processes must retain their subscriptions')
  assert.equal(fs.existsSync(`${notify.pushStatePath()}.lock`), false, 'lock file must be released')
})

// ── N-02 / N-10: corrupt backup, VAPID pairing, off-curve ───────────
check('N-02 corrupt push.json is backed up and warned before regeneration', async () => {
  const home = freshHome('n02-corrupt')
  const initial = notify.ensurePushState()
  notify.addPushSubscription(RFC_SUB)
  const file = notify.pushStatePath()
  fs.writeFileSync(file, '{broken')
  const readWarnings = []
  assert.equal(notify.readPushState(message => readWarnings.push(message)), undefined)
  assert.ok(readWarnings.some(message => message.includes('无效')), 'invalid state must be reported')
  const repairWarnings = []
  const repaired = notify.ensurePushState(message => repairWarnings.push(message))
  const backups = fs.readdirSync(path.dirname(file)).filter(name => name.includes('.corrupt-') && name.endsWith('.bak'))
  assert.equal(backups.length, 1, 'corrupt file must be preserved as a backup')
  assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), '{broken')
  assert.notEqual(repaired.vapid.publicKey, initial.vapid.publicKey, 'a fresh VAPID pair is generated')
  assert.equal(repaired.subscriptions.length, 0)
  assert.ok(repairWarnings.some(message => message.includes('备份')), 'repair must warn about the backup')
  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'push.json keeps 0600 permissions')
  assert.ok(fs.existsSync(home))
})

check('N-02 mismatched VAPID pair is rejected, backed up and keeps parseable subscriptions', async () => {
  const home = freshHome('n02-pair')
  const initial = notify.ensurePushState()
  notify.addPushSubscription(RFC_SUB)
  const file = notify.pushStatePath()
  const other = crypto.createECDH('prime256v1')
  other.generateKeys()
  const mismatched = JSON.stringify({
    version: 1,
    vapid: { publicKey: initial.vapid.publicKey, privateKey: other.getPrivateKey().toString('base64url') },
    subscriptions: [RFC_SUB],
  })
  fs.writeFileSync(file, mismatched)
  const warnings = []
  assert.equal(notify.readPushState(message => warnings.push(message)), undefined,
    'a public/private mismatch must not be accepted')
  assert.ok(warnings.some(message => message.includes('不匹配')), 'pair mismatch should be named')
  const repaired = notify.ensurePushState(message => warnings.push(message))
  assert.equal(repaired.subscriptions.length, 1, 'valid subscriptions from a VAPID-invalid file are preserved')
  assert.equal(repaired.subscriptions[0].endpoint, RFC_SUB.endpoint)
  assert.notEqual(repaired.vapid.publicKey, initial.vapid.publicKey)
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.setPrivateKey(Buffer.from(repaired.vapid.privateKey, 'base64url'))
  assert.equal(ecdh.getPublicKey().toString('base64url'), repaired.vapid.publicKey, 'repaired pair must match')
  const backups = fs.readdirSync(path.dirname(file)).filter(name => name.includes('.corrupt-') && name.endsWith('.bak'))
  assert.ok(backups.length >= 1, 'mismatched file must be backed up')
  assert.equal(notify.readPushState()?.vapid.publicKey, repaired.vapid.publicKey, 'repaired state must be readable')
  assert.ok(fs.existsSync(home))
})

check('N-10 off-curve p256dh is rejected by normalizeSubscription', async () => {
  const point = Buffer.alloc(65)
  point[0] = 4
  for (let index = 1; index < 65; index += 1) point[index] = index
  const result = notify.normalizeSubscription({
    endpoint: 'https://example.com/push',
    keys: { p256dh: point.toString('base64url'), auth: Buffer.alloc(16).toString('base64url') },
  })
  assert.equal(result, undefined, 'off-curve P-256 points must not be accepted')
  assert.ok(notify.normalizeSubscription(RFC_SUB), 'the RFC test subscription must remain valid')
})

// ── N-03: subscribe body limit (content-length + streaming cancel) ──
check('N-03 subscribe route rejects >16KiB via content-length and stream cancel', async () => {
  freshHome('n03-body')
  const host = createHost()
  try {
    const route = host.fetchRoutes.get('/api/dsh-plugins-plus/notify/push/subscribe')
    assert.ok(route, 'subscribe route must be registered')
    const declared = await route.fetch(new Request('http://x/sub', {
      method: 'POST', headers: { 'content-length': '20000' }, body: '{}',
    }))
    assert.equal(declared.status, 413, 'oversized content-length must answer 413')
    let cancelled = false
    let pulls = 0
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1
        if (pulls <= 2) controller.enqueue(new Uint8Array(9000))
        else controller.close()
      },
      cancel() { cancelled = true },
    })
    const streamed = await route.fetch(new Request('http://x/sub', {
      method: 'POST', body: stream, duplex: 'half', headers: { 'content-type': 'application/json' },
    }))
    assert.equal(streamed.status, 413, 'streamed body over the limit must answer 413')
    assert.equal(cancelled, true, 'the body stream must be cancelled once the limit is crossed')
    const tiny = await route.fetch(new Request('http://x/sub', {
      method: 'POST', body: JSON.stringify({ subscription: RFC_SUB }),
    }))
    assert.equal(tiny.status, 200, 'a small valid subscription must still be accepted')
  } finally {
    await host.dispose()
  }
})

// ── N-05: concurrent push, response body cancel, abort ──────────────
check('N-05 sends pushes concurrently and cancels response bodies', async () => {
  freshHome('n05-concurrent')
  notify.ensurePushState()
  for (let index = 0; index < 3; index += 1) notify.addPushSubscription(sub(`https://web.push.apple.com/c${index}`))
  let inFlight = 0
  let maxInFlight = 0
  let cancelledBodies = 0
  const fetchImpl = async () => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await sleep(40)
    inFlight -= 1
    return { status: 201, body: { cancel: async () => { cancelledBodies += 1 } } }
  }
  const results = await notify.sendPushToAll(
    { id: 'p1', title: '标题', body: '正文' },
    { fetchImpl, log: () => {} },
  )
  assert.equal(results.length, 3)
  assert.ok(results.every(item => item.ok), 'all pushes should succeed')
  assert.ok(maxInFlight >= 2, `pushes should overlap (max in flight ${maxInFlight})`)
  assert.ok(maxInFlight <= 4, `concurrency should stay bounded (max in flight ${maxInFlight})`)
  assert.equal(cancelledBodies, 3, 'every response body must be consumed or cancelled')
})

check('N-05 abort signal cancels in-flight pushes and pre-aborted calls do nothing', async () => {
  freshHome('n05-abort')
  notify.ensurePushState()
  for (let index = 0; index < 4; index += 1) notify.addPushSubscription(sub(`https://web.push.apple.com/a${index}`))
  let started = 0
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    started += 1
    const fail = () => reject(new Error('aborted-by-test'))
    if (init?.signal?.aborted) fail()
    else init.signal.addEventListener('abort', fail, { once: true })
  })
  const controller = new AbortController()
  const pending = notify.sendPushToAll(
    { id: 'p2', title: '标题', body: '正文' },
    { fetchImpl, log: () => {}, signal: controller.signal },
  )
  await sleep(20)
  assert.equal(started, 4, 'bounded workers should start all four requests')
  controller.abort()
  const startedAt = Date.now()
  const results = await pending
  assert.ok(Date.now() - startedAt < 500, 'abort must settle in-flight pushes promptly')
  assert.equal(results.length, 4)
  assert.ok(results.every(item => !item.ok), 'aborted pushes report failure')
  const dead = new AbortController()
  dead.abort()
  let preAbortedCalls = 0
  const preAborted = await notify.sendPushToAll(
    { id: 'p3', title: '标题', body: '正文' },
    { fetchImpl: async () => { preAbortedCalls += 1; return { status: 201 } }, log: () => {}, signal: dead.signal },
  )
  assert.equal(preAbortedCalls, 0, 'pre-aborted signal must not start requests')
  assert.equal(preAborted.length, 0)
})

// ── N-09: strict RFC 6455 frames, handshake, head, ping/pong ────────
check('N-09 parser rejects unmasked/fragmented control and exposes fragments', async () => {
  const valid = notify.parseClientFrames(clientFrame('{"type":"notify-hello"}'))
  assert.equal(valid.frames.length, 1)
  assert.equal(valid.frames[0].fin, true)
  assert.equal(valid.frames[0].payload.toString('utf8'), '{"type":"notify-hello"}')
  const unmaskedPayload = Buffer.from('{"type":"notify-hello"}')
  const unmasked = notify.parseClientFrames(Buffer.concat([Buffer.from([0x81, unmaskedPayload.length]), unmaskedPayload]))
  assert.match(unmasked.protocolError ?? '', /masked/i, 'unmasked client frames must be a protocol error')
  const fragmentedPing = notify.parseClientFrames(clientFrame('', { opcode: 0x9, fin: false }))
  assert.match(fragmentedPing.protocolError ?? '', /control/i, 'fragmented control frames must be rejected')
  const firstFragment = notify.parseClientFrames(clientFrame('{"type":"notify-hello"}', { fin: false }))
  assert.equal(firstFragment.frames.length, 1)
  assert.equal(firstFragment.frames[0].fin, false, 'FIN=0 text frames must be exposed as fragments')
  const oversized = Buffer.from([0x81, 0x80 | 127, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4])
  assert.equal(notify.parseClientFrames(oversized).oversized, true, 'huge frames must be flagged oversized')
})

check('N-09 handshake rejects missing version and bad key; frames enforce close codes', async () => {
  freshHome('n09-host')
  const host = createHost()
  try {
    const missingVersion = host.upgradeSocket({
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'websocket',
    })
    assert.match(statusResponses(missingVersion), /^HTTP\/1\.1 426 /, 'missing version must answer 426')
    assert.match(statusResponses(missingVersion), /Sec-WebSocket-Version: 13/i)
    assert.equal(missingVersion.ended, true)
    const badKey = host.upgradeSocket({ ...VALID_HEADERS, 'sec-websocket-key': 'short' })
    assert.match(statusResponses(badKey), /^HTTP\/1\.1 400 /, 'an invalid 16-byte key must answer 400')
    const socket = host.upgradeSocket()
    assert.match(statusResponses(socket), /^HTTP\/1\.1 101 /, 'valid upgrade must answer 101')
    socket.writes.length = 0
    socket.data(Buffer.concat([Buffer.from([0x81, 6]), Buffer.from('{"type')]))
    assert.equal(socket.ended, true, 'unmasked frame must close the socket')
    const close = decodeServerFrame(socket.writes.at(-1))
    assert.equal(closeCode(close), 1002, 'unmasked frame should close with 1002')
    const utf8 = host.upgradeSocket()
    utf8.writes.length = 0
    utf8.data(clientFrame(Buffer.from([0xff, 0xfe])))
    assert.equal(utf8.ended, true, 'invalid UTF-8 text frame must close the socket')
    assert.equal(closeCode(decodeServerFrame(utf8.writes.at(-1))), 1007, 'invalid UTF-8 should close with 1007')
    const pinger = host.upgradeSocket()
    pinger.writes.length = 0
    pinger.data(clientFrame('hi', { opcode: 0x9 }))
    const pong = decodeServerFrame(pinger.writes.at(-1))
    assert.equal(pong.opcode, 0xa, 'ping must be answered with pong')
    assert.equal(pong.payload.toString('utf8'), 'hi')
  } finally {
    await host.dispose()
  }
})

check('N-09 head bytes, fragmented text assembly and 0.4 peer admission', async () => {
  freshHome('n09-head')
  const host = createHost()
  try {
    const hello = JSON.stringify({
      type: 'notify-hello', endpoint: 'https://web.push.apple.com/head', canNotify: true, mobile: true,
    })
    const headSocket = host.upgradeSocket(VALID_HEADERS, clientFrame(hello))
    assert.ok(serverJson(headSocket).some(message => message.type === 'notify-push-sync'),
      'bytes in the upgrade head must be processed as the first frame')
    const split = JSON.parse(hello)
    const text = JSON.stringify(split)
    const cut = Math.floor(text.length / 2)
    const fragSocket = host.upgradeSocket()
    fragSocket.writes.length = 0
    fragSocket.data(clientFrame(text.slice(0, cut), { fin: false }))
    fragSocket.data(clientFrame(text.slice(cut), { opcode: 0x0, fin: true }))
    assert.ok(serverJson(fragSocket).some(message => message.type === 'notify-push-sync'),
      'fragmented text frames must be reassembled before dispatch')
    const admitBeforePeer = host.admitCalls
    const peerSocket = host.upgradeSocket(VALID_HEADERS, undefined, {})
    assert.match(statusResponses(peerSocket), /^HTTP\/1\.1 101 /, 'authenticated 0.4 peer must be admitted')
    assert.equal(host.admitCalls, admitBeforePeer, '0.4 peer present must skip connection.admit (only older hosts call it)')
  } finally {
    await host.dispose()
  }
})

// ── N-06: pong liveness + focus timeout mark ────────────────────────
check('N-06 unanswered ping removes a page from channel counts and destroys it', async () => {
  freshHome('n06-pong')
  const realSetInterval = globalThis.setInterval
  let heartbeat
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 20000) {
      heartbeat = fn
      return { unref() {}, ref() {} }
    }
    return realSetInterval(fn, ms, ...args)
  }
  let host
  try { host = createHost() } finally { globalThis.setInterval = realSetInterval }
  try {
    assert.equal(typeof heartbeat, 'function', 'host heartbeat interval must be registered')
    const dead = host.upgradeSocket()
    dead.writes.length = 0
    dead.data(clientFrame(JSON.stringify({ type: 'notify-hello', canNotify: true, mobile: false })))
    assert.equal(host.status().pages, 1, 'live desktop page counts as a channel')
    heartbeat()
    assert.equal(host.status().pages, 1, 'page stays counted during the pong grace period')
    const realNow = Date.now
    const now = realNow()
    Date.now = () => now + 3000
    try {
      const stale = host.status()
      assert.equal(stale.pages, 0, 'a page without pong must not count as notifiable')
      assert.equal(stale.desktopPages, 0, 'a page without pong must not count as a desktop channel')
      assert.equal(stale.focusPages, 0, 'a page without pong must not count for focus queries')
    } finally {
      Date.now = realNow
    }
    heartbeat()
    assert.equal(dead.destroyed, true, 'second missed heartbeat must destroy the socket')
    const alive = host.upgradeSocket()
    alive.writes.length = 0
    alive.data(clientFrame(JSON.stringify({ type: 'notify-hello', canNotify: true, mobile: false })))
    heartbeat()
    alive.data(clientFrame('', { opcode: 0xa }))
    heartbeat()
    assert.equal(alive.destroyed, false, 'a pong keeps the page alive')
    assert.equal(host.status().pages, 1)
  } finally {
    await host.dispose()
  }
})

check('N-06 focus timeout marks the page unresponsive and the next event is fast', async () => {
  freshHome('n06-focus')
  notify.ensurePushState()
  notify.addPushSubscription(RFC_SUB)
  const host = createHost()
  const originalFetch = globalThis.fetch
  let pushes = 0
  globalThis.fetch = async () => { pushes += 1; return { status: 201 } }
  try {
    const socket = host.upgradeSocket()
    socket.data(clientFrame(JSON.stringify({
      type: 'notify-hello', canNotify: true, mobile: true, endpoint: RFC_SUB.endpoint,
    })))
    socket.writes.length = 0
    const fire = id => host.handlers.get('session/event').fn(
      { id, header: { cwd: '/tmp/p' }, surface: { nodes: [] }, eventAt: () => undefined },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    )
    const firstStart = Date.now()
    fire('session-focus')
    while (pushes === 0 && Date.now() - firstStart < 4000) await sleep(20)
    const firstMs = Date.now() - firstStart
    assert.equal(pushes, 1, 'timeout must fall back to sending the push')
    assert.ok(firstMs >= 1100 && firstMs < 3000, `first event should wait for the 1200ms focus timeout (got ${firstMs}ms)`)
    socket.writes.length = 0
    const secondStart = Date.now()
    fire('session-focus')
    while (pushes === 1 && Date.now() - secondStart < 2000) await sleep(5)
    const secondMs = Date.now() - secondStart
    assert.equal(pushes, 2, 'second event must also push')
    assert.ok(secondMs < 400, `unresponsive page must not add another 1200ms wait (got ${secondMs}ms)`)
    assert.equal(serverJson(socket).some(message => message.type === 'notify-focus-query'), false,
      'an unresponsive page must be skipped by later focus queries')
  } finally {
    globalThis.fetch = originalFetch
    await host.dispose()
  }
})

// ── N-07: host dispose cancels in-flight work ───────────────────────
check('N-07 dispose aborts focus wait and sends no push after teardown', async () => {
  freshHome('n07-dispose')
  notify.ensurePushState()
  notify.addPushSubscription(RFC_SUB)
  const host = createHost()
  const originalFetch = globalThis.fetch
  let pushes = 0
  globalThis.fetch = async () => { pushes += 1; return { status: 201 } }
  try {
    const socket = host.upgradeSocket()
    socket.data(clientFrame(JSON.stringify({ type: 'notify-hello', canNotify: true, mobile: true })))
    host.handlers.get('session/event').fn(
      { id: 'session-dispose', header: { cwd: '/tmp/p' }, surface: { nodes: [] }, eventAt: () => undefined },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    )
    const started = Date.now()
    await host.dispose()
    const elapsed = Date.now() - started
    await sleep(80)
    assert.ok(elapsed < 500, `dispose must not wait for the 1200ms focus timer (took ${elapsed}ms)`)
    assert.equal(pushes, 0, 'no Web Push request may start after disposal')
    assert.equal(socket.ended, true, 'dispose must close the page socket')
    assert.equal(host.routes.size, 0, 'dispose must withdraw all HTTP routes')
  } finally {
    globalThis.fetch = originalFetch
    await host.dispose()
  }
})

// ── N-13: subagent approvals/questions are silent ───────────────────
check('N-13 subagent approval/question notifications are filtered', async () => {
  freshHome('n13-subagent')
  const host = createHost({
    sessions: {
      'agent-sub': { id: 'agent-sub', header: { origin: 'subagent' } },
      'agent-root': { id: 'agent-root', header: { origin: 'root' } },
    },
  })
  try {
    const socket = host.upgradeSocket()
    socket.data(clientFrame(JSON.stringify({ type: 'notify-hello', canNotify: true })))
    socket.writes.length = 0
    const approval = host.handlers.get('approval/request').fn
    const question = host.handlers.get('user-questions/request').fn
    const next = () => Promise.resolve('ok')
    assert.equal(await approval({ agent: { id: 'agent-sub' }, toolName: 'bash', reason: 'x' }, next), 'ok')
    assert.equal(await question({ agent: { id: 'agent-sub' }, questions: [{ question: 'q' }] }, next), 'ok')
    assert.equal(socket.writes.length, 0, 'subagent approval/question must not notify')
    assert.equal(await approval({ agent: { id: 'agent-root' }, toolName: 'bash', reason: 'x' }, next), 'ok')
    assert.equal(await question({ agent: { id: 'agent-root' }, questions: [{ question: 'q' }] }, next), 'ok')
    const messages = serverJson(socket)
    assert.equal(messages.length, 2, 'root approval and question must notify')
    assert.equal(messages[0].title, '需要你的确认')
    assert.equal(messages[1].title, '需要你的回答')
  } finally {
    await host.dispose()
  }
})

// ── Client harness (retry single chain, dedupe, permission) ─────────
const GLOBAL_KEYS = ['document', 'Notification', 'localStorage', 'window', 'navigator']
const ORIGINAL_GLOBALS = Object.fromEntries(GLOBAL_KEYS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
function restoreGlobals() {
  for (const key of GLOBAL_KEYS) {
    const descriptor = ORIGINAL_GLOBALS[key]
    if (descriptor === undefined) delete globalThis[key]
    else Object.defineProperty(globalThis, key, descriptor)
  }
}

function makeClientEnv(overrides = {}) {
  const docListeners = new Map()
  const document = {
    visibilityState: 'visible',
    hasFocus: overrides.hasFocus ?? (() => false),
    addEventListener(name, fn) { docListeners.set(name, fn) },
    removeEventListener(name) { docListeners.delete(name) },
    emit(name) { docListeners.get(name)?.({}) },
  }
  const storage = new Map()
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null },
    setItem(key, value) { storage.set(key, String(value)) },
  }
  const notifications = []
  class FakeNotification {
    static permission = 'granted'
    static async requestPermission() { return 'granted' }
    constructor(title, options) {
      this.title = title
      this.options = options
      this.onclick = null
      notifications.push(this)
    }
    close() { this.closed = true }
  }
  const status = {
    changeListeners: [],
    removed: false,
    addEventListener(name, fn) { if (name === 'change') this.changeListeners.push(fn) },
    removeEventListener(name, fn) {
      if (name !== 'change') return
      this.removed = true
      this.changeListeners = this.changeListeners.filter(item => item !== fn)
    },
    fire() { for (const fn of [...this.changeListeners]) fn({}) },
  }
  const navigator = {
    userAgent: overrides.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36',
    platform: 'MacIntel',
    maxTouchPoints: 0,
    permissions: overrides.withPermissions === false ? undefined : {
      async query() { return status },
    },
  }
  const sockets = []
  const opened = []
  const mainSession = { id: overrides.mainSession ?? 'session-42' }
  const ctx = {
    get(name) {
      if (name === 'connection') {
        return {
          openWebSocket(path) {
            const handlers = new Map()
            const socket = {
              path, sent: [], closed: false, readyState: 1,
              send(value) { this.sent.push(value) },
              addEventListener(type, fn) { handlers.set(type, fn) },
              close() { this.closed = true },
              emit(type, event) { handlers.get(type)?.(event) },
            }
            sockets.push(socket)
            return socket
          },
        }
      }
      if (name === 'sessions') {
        return { list: { getSnapshot: () => ({ byId: { [mainSession.id]: { retainedBy: { mainView: 1 } } } }) } }
      }
      if (name === 'uiWorkspace') return { openSession: id => opened.push(id) }
      return undefined
    },
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator })
  globalThis.document = document
  globalThis.localStorage = localStorage
  globalThis.Notification = FakeNotification
  globalThis.window = { focus() {}, addEventListener() {}, removeEventListener() {} }
  return { document, docListeners, localStorage, notifications, status, sockets, opened, mainSession, ctx, FakeNotification }
}

function hellos(socket) {
  return socket.sent.map(value => { try { return JSON.parse(value) } catch { return null } })
    .filter(message => message?.type === 'notify-hello')
}

check('client schedules a single retry timer chain across repeated gestures', async () => {
  const env = makeClientEnv({ withPermissions: false })
  const realSetTimeout = globalThis.setTimeout
  let retryTimers = 0
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 3000) retryTimers += 1
    return realSetTimeout(fn, ms, ...args)
  }
  let dispose
  try {
    const ctxNoConnection = { get: () => undefined }
    dispose = client.startNotify(ctxNoConnection)
    for (let index = 0; index < 5; index += 1) {
      env.document.emit('click')
      env.document.emit('pointerdown')
    }
    assert.equal(retryTimers, 1, 'repeated gestures must not stack reconnect timers')
  } finally {
    globalThis.setTimeout = realSetTimeout
    dispose?.()
    restoreGlobals()
  }
})

check('client dedupes event ids across tabs, tags notifications and keeps focus rules', async () => {
  const env = makeClientEnv()
  let focus = false
  env.document.hasFocus = () => focus
  let dispose
  try {
    dispose = client.startNotify(env.ctx)
    const socket = env.sockets[0]
    assert.ok(socket, 'notify socket should connect')
    const emit = message => socket.emit('message', { data: JSON.stringify(message) })
    emit({ title: '会话完成', subtitle: '项目', body: '无 id', sessionId: 'session-42' })
    assert.equal(env.notifications.length, 1, 'an old host message without id must still notify')
    emit({ id: 'evt-1', title: 'T1', body: 'B1', sessionId: 'session-42' })
    assert.equal(env.notifications.length, 2)
    assert.equal(env.notifications[1].options.tag, 'evt-1', 'Notification tag must match the event id')
    emit({ id: 'evt-1', title: 'T1', body: 'B1', sessionId: 'session-42' })
    assert.equal(env.notifications.length, 2, 'the same event id must not notify twice across tabs')
    focus = true
    env.mainSession.id = 'session-other'
    emit({ id: 'evt-2', title: 'T2', body: 'B2', sessionId: 'session-42' })
    assert.equal(env.notifications.length, 3, 'focus on another session must still notify')
    env.mainSession.id = 'session-42'
    emit({ id: 'evt-3', title: 'T3', body: 'B3', sessionId: 'session-42' })
    assert.equal(env.notifications.length, 3, 'the session already in front must stay quiet')
  } finally {
    dispose?.()
    restoreGlobals()
  }
})

check('client refreshes hello on permission change and disposes listeners', async () => {
  const env = makeClientEnv()
  let dispose
  try {
    dispose = client.startNotify(env.ctx)
    await sleep(10)
    const socket = env.sockets[0]
    assert.equal(hellos(socket).at(-1)?.canNotify, true, 'initial hello reports granted permission')
    env.FakeNotification.permission = 'denied'
    env.status.fire()
    await sleep(5)
    assert.equal(hellos(socket).at(-1)?.canNotify, false, 'permission revocation must refresh hello canNotify')
    dispose()
    dispose = undefined
    assert.equal(env.status.removed, true, 'dispose must remove the permission change listener')
    assert.equal(socket.closed, true, 'dispose must close the notification socket')
    assert.equal(env.docListeners.has('click'), false, 'dispose must remove document gesture listeners')
  } finally {
    dispose?.()
    restoreGlobals()
  }
})

let failures = 0
let passed = 0
try {
  for (const { name, fn } of checks) {
    try {
      await fn()
      passed += 1
      console.log(`ok ${passed} - ${name}`)
    } catch (error) {
      failures += 1
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
} finally {
  restoreGlobals()
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
  fs.rmSync(TMP_ROOT, { recursive: true, force: true })
}
if (failures > 0) {
  console.error(`${failures} of ${checks.length} checks failed`)
  process.exit(1)
}
console.log(`all ${passed} checks passed`)
