#!/usr/bin/env node
/**
 * Real-profile E2E for the three merged global features.
 *
 * It creates a throwaway DSH_HOME, boots the current/repo CLI there, enables
 * notify-plus / browser-cookie-plus / session-file-copy-plus on an isolated web
 * profile, and exercises the merged HTTP/WebSocket routes and auth fence.
 * Browser cookie settings are pointed at an unreachable CDP port with
 * autoInject/autoBridge off BEFORE the row is enabled, so the run never reads
 * the user's real Chrome/Edge cookie database or restarts the desktop app.
 *
 * Usage:
 *   node scripts/e2e/run-global-components.mjs [--cli <dsh>] [--keep]
 *
 * DSH_CLI is also honored. On macOS the desktop app's bundled CLI is preferred
 * when it exists; pass --cli (or set DSH_CLI) to test another CLI installation.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const APP_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const argv = process.argv.slice(2)
const option = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const keep = argv.includes('--keep')
const cli = process.env.DSH_CLI
  || option('--cli')
  || (existsSync(APP_CLI) ? APP_CLI : 'dsh')
const PROFILE = 'global-e2e'
const sleep = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

let DSH_HOME = ''
let child
let cookie = ''
let log = ''
let rpcSeq = 0
const passed = []

function ok(name, detail = '') {
  passed.push(name)
  console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`)
}

function fail(message) {
  throw new Error(message)
}

function assert(value, message) {
  if (!value) fail(message)
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(250)
  }
  fail(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

async function rpc(method, args) {
  const response = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `global-e2e-${++rpcSeq}`,
      method,
      payload: { args },
    }),
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, json, text }
}

function unwrap(result, method) {
  const body = result.json?.result
  if (result.status !== 200 || !body || body.ok !== true) {
    fail(`${method} failed: HTTP ${result.status} ${result.text.slice(0, 400)}`)
  }
  return body.value
}

async function getJson(path, withCookie = true) {
  const response = await fetch(`${BASE}${path}`, {
    headers: withCookie && cookie ? { cookie } : {},
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, json, text }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(error => (error ? reject(error) : resolvePort(port)))
    })
  })
}

function runSetup(args, timeout = 180_000) {
  const result = spawnSync(cli, args, {
    cwd: REPO,
    env: { ...process.env, DSH_HOME },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0) {
    fail(`CLI setup failed (${args.join(' ')}): ${(result.stderr || result.stdout || '').slice(0, 800)}`)
  }
  return result
}

function upgrade(path, headers = {}) {
  return new Promise(resolveUpgrade => {
    const socket = connect(PORT, '127.0.0.1')
    let data = ''
    let settled = false
    const settle = value => {
      if (settled) return
      settled = true
      resolveUpgrade(value)
    }
    const finish = () => settle({ socket, data, upgraded: data.startsWith('HTTP/1.1 101') })
    const timer = setTimeout(() => {
      socket.destroy()
      finish()
    }, 4000)
    timer.unref?.()
    socket.once('connect', () => {
      const key = Buffer.from(`global-e2e-${Date.now()}`.padEnd(16, '0').slice(0, 16)).toString('base64')
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${PORT}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    socket.on('data', chunk => {
      data += chunk.toString('utf8')
      if (data.includes('\r\n\r\n')) {
        clearTimeout(timer)
        socket.removeAllListeners('data')
        finish()
      }
    })
    socket.on('error', () => {
      clearTimeout(timer)
      finish()
    })
    socket.on('close', () => {
      clearTimeout(timer)
      finish()
    })
  })
}

let PORT = 0
let BASE = ''
let cleaned = false

/** Stop the server process group, wait for it, and remove the throwaway home. */
async function cleanup(reason) {
  if (cleaned) return
  cleaned = true
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        process.kill(child.pid, 0)
      } catch {
        break
      }
      await sleep(100)
    }
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    await sleep(200)
    if (reason !== 'finally') console.error(`  · teardown (${reason}): dsh pid ${child.pid} stopped`)
  }
  if (!keep && DSH_HOME) {
    try { rmSync(DSH_HOME, { recursive: true, force: true }) } catch { /* best-effort */ }
  } else if (DSH_HOME) {
    console.log(`kept ${DSH_HOME}`)
  }
}

let interrupted = false
const onSignal = name => {
  if (interrupted) return
  interrupted = true
  console.error(`\nglobal-components e2e: ${name} — tearing down`)
  void cleanup(name).finally(() => process.exit(name === 'SIGINT' ? 130 : 143))
}
process.on('SIGINT', () => onSignal('SIGINT'))
process.on('SIGTERM', () => onSignal('SIGTERM'))
process.on('uncaughtException', error => {
  console.error(`global-components e2e: uncaught ${error?.stack ?? error}`)
  void cleanup('uncaughtException').finally(() => process.exit(1))
})
process.on('unhandledRejection', error => {
  console.error(`global-components e2e: unhandled rejection ${error?.stack ?? error}`)
  void cleanup('unhandledRejection').finally(() => process.exit(1))
})

try {
  DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-global-e2e-'))
  PORT = await freePort()
  BASE = `http://127.0.0.1:${PORT}`
  console.log(`DSH_HOME=${DSH_HOME}\nCLI=${cli}\nPORT=${PORT}`)

  runSetup(['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'])
  runSetup(['plugin', '--profile', PROFILE, 'add', `link:${REPO}`], 300_000)

  child = spawn(cli, ['--profile', PROFILE, '--port', String(PORT), '--no-open'], {
    cwd: REPO,
    env: { ...process.env, DSH_HOME },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', chunk => { log += String(chunk) })
  child.stderr.on('data', chunk => { log += String(chunk) })

  const token = await waitFor(() => log.match(/token=([A-Za-z0-9_.-]+)/)?.[1], 120_000, 'auth token')
  const index = await fetch(`${BASE}/?token=${token}`, { redirect: 'manual' })
  const auth = (index.headers.getSetCookie?.() ?? []).find(value => value.startsWith('dsh-auth-'))
  assert(auth, 'browser auth cookie was not issued')
  cookie = auth.split(';')[0]
  ok('server boot and auth cookie')

  const badBoot = log.split('\n').filter(line => /skipping profile bundle|is incompatible|incompatible with dsh/i.test(line))
  assert(badBoot.length === 0, `bundle boot problem: ${badBoot.join(' | ')}`)
  ok('bundle loaded without incompatibility')

  const initial = await waitFor(async () => {
    const current = await getJson('/api/dsh-plugins-plus/status')
    return current.status === 200 && current.json?.ok ? current.json : undefined
  }, 30_000, 'status route')
  const ids = ['notify-plus', 'browser-cookie-plus', 'session-file-copy-plus']
  assert(ids.every(id => initial.components.some(component => component.id === id)), 'status misses a merged component')
  const browserDefaults = initial.config.components['browser-cookie-plus']
  assert(browserDefaults.autoBridge === false, 'autoBridge must default to off')
  assert(browserDefaults.cdpPort === 0, 'browser cdpPort default changed')
  ok('fresh profile lists all three rows and autoBridge defaults off')
  const initialPresets = JSON.stringify(initial.presets)

  const described = unwrap(await rpc('settings/describe', {}), 'settings/describe')
  const namespace = described.namespaces.find(item => item.ns === 'dsh-plugins-plus')
  assert(namespace, 'settings namespace missing')
  unwrap(
    await rpc('settings/mutate', {
      ns: 'dsh-plugins-plus',
      ops: [{
        op: 'set',
        path: ['components', 'browser-cookie-plus'],
        value: {
          ...browserDefaults,
          cdpPort: 1,
          autoInject: false,
          autoBridge: false,
          refreshSeconds: 120,
        },
      }],
      expectedRevision: namespace.revision,
    }),
    'settings/mutate browser config',
  )
  ok('browser component fenced to an unreachable CDP port before enabling')

  for (const id of ids) {
    const value = unwrap(
      await rpc('pluginManager/setPluginEnabled', { id: `include:${id}`, enabled: true }),
      `enable ${id}`,
    )
    assert(value.application === 'applied', `${id}: application=${value.application}`)
  }
  const mounted = await waitFor(async () => {
    const current = await getJson('/api/dsh-plugins-plus/status')
    if (current.status !== 200 || !current.json?.ok) return undefined
    return ids.every(id => current.json.components.some(component => component.id === id && component.mounted === true))
      ? current.json
      : undefined
  }, 15_000, 'merged components mounted')
  ok('all three merged rows mounted')

  assert(JSON.stringify(mounted.presets) === initialPresets, 'enabling global features changed a preset')
  ok('enabling global features did not rewrite presets')

  const notifyStatus = await getJson('/api/dsh-plugins-plus/notify/status')
  assert(notifyStatus.status === 200 && notifyStatus.json?.pages === 0, 'notify status route is not live')
  ok('notify status route is live')

  const serviceWorker = await fetch(`${BASE}/api/dsh-plugins-plus/notify/sw.js`)
  const serviceWorkerText = await serviceWorker.text()
  assert(serviceWorker.status === 200, `notify service worker returned HTTP ${serviceWorker.status}`)
  assert(serviceWorker.headers.get('service-worker-allowed') === '/', 'service worker must allow root scope')
  assert((serviceWorker.headers.get('content-type') || '').includes('javascript'), 'service worker must be JavaScript')
  assert(
    serviceWorkerText.includes('showNotification') && serviceWorkerText.includes('notificationclick'),
    'service worker is missing the push handlers',
  )
  ok('notify service worker is served for root scope')

  const pushKey = await getJson('/api/dsh-plugins-plus/notify/push/key')
  assert(pushKey.status === 200 && Buffer.from(pushKey.json?.key || '', 'base64url').length === 65, 'push key route failed')
  const unauthPushKey = await getJson('/api/dsh-plugins-plus/notify/push/key', false)
  assert(unauthPushKey.status === 401, `unauthenticated push key returned HTTP ${unauthPushKey.status}`)
  const pushSubscription = {
    endpoint: 'https://web.push.apple.com/e2e-example',
    expirationTime: null,
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
  }
  const unauthSubscribe = await fetch(`${BASE}/api/dsh-plugins-plus/notify/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subscription: pushSubscription }),
  })
  assert(unauthSubscribe.status === 401, `unauthenticated push subscribe returned HTTP ${unauthSubscribe.status}`)
  const badSubscribe = await fetch(`${BASE}/api/dsh-plugins-plus/notify/push/subscribe`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ subscription: { ...pushSubscription, endpoint: 'http://insecure.example/p' } }),
  })
  assert(badSubscribe.status === 400, `invalid push subscription returned HTTP ${badSubscribe.status}`)
  const subscribed = await fetch(`${BASE}/api/dsh-plugins-plus/notify/push/subscribe`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ subscription: pushSubscription }),
  })
  assert(subscribed.status === 200 && (await subscribed.json()).count === 1, 'authenticated push subscribe failed')
  const notifyStatusWithPush = await getJson('/api/dsh-plugins-plus/notify/status')
  assert(
    notifyStatusWithPush.json?.pushSubscriptions === 1 && notifyStatusWithPush.json?.pages === 0,
    'push subscription count is not reflected in notify status',
  )
  ok('push key and subscribe routes are authenticated and stored')

  for (const [label, path, init] of [
    ['browser state', '/api/dsh-plugins-plus/browser/state?refresh=1', undefined],
    ['browser action', '/api/dsh-plugins-plus/browser/action', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"action":"rescan"}',
    }],
    ['file copy', '/api/dsh-plugins-plus/session-file-copy/copy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }],
  ]) {
    const response = await fetch(`${BASE}${path}`, init)
    assert(response.status === 401, `${label}: unauthenticated request returned HTTP ${response.status}`)
  }
  ok('new HTTP routes reject unauthenticated requests')

  const bogusAction = await fetch(`${BASE}/api/dsh-plugins-plus/browser/action`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{"action":"bogus"}',
  })
  assert(bogusAction.status === 400, `authenticated bogus browser action returned HTTP ${bogusAction.status}`)
  ok('authenticated browser API is live and rejects unknown actions before reading cookies')

  const unauthSocket = await upgrade('/api/dsh-plugins-plus/notify/socket')
  assert(!unauthSocket.upgraded, 'unauthenticated WebSocket upgrade succeeded')
  ok('notify WebSocket rejects unauthenticated handshakes', unauthSocket.data.slice(0, 32).replace(/\r?\n/g, ' '))

  const authSocket = await upgrade('/api/dsh-plugins-plus/notify/socket', { Cookie: cookie })
  assert(authSocket.upgraded, `authenticated WebSocket upgrade failed: ${authSocket.data.slice(0, 200)}`)
  await waitFor(async () => {
    const status = await getJson('/api/dsh-plugins-plus/notify/status')
    return status.status === 200 && status.json?.pages === 1
  }, 5000, 'page subscribed')
  ok('notify WebSocket admits the signed-in page and counts it as subscribed')
  authSocket.socket.destroy()

  // A profile reconcile (DSH upgrade, plugin install/update) can rebuild the
  // core row while the component rows stay enabled. The old core routes must
  // be disposed; otherwise the replacement row cannot register the same paths
  // and /status keeps serving the old service with mounted=false.
  const beforeReload = await getJson('/api/dsh-plugins-plus/status')
  const beforeReportAt = beforeReload.json?.report?.at
  assert(beforeReportAt, 'the pre-reload status has no engine report')
  const disabledCore = unwrap(
    await rpc('pluginManager/setPluginEnabled', { id: 'include:dsh-plugins-plus', enabled: false }),
    'disable core row',
  )
  assert(disabledCore.application === 'applied', `core row disable: application=${disabledCore.application}`)
  await waitFor(async () => {
    const current = await getJson('/api/dsh-plugins-plus/status')
    return current.status !== 200
  }, 5000, 'core routes withdrawn')
  const enabledCore = unwrap(
    await rpc('pluginManager/setPluginEnabled', { id: 'include:dsh-plugins-plus', enabled: true }),
    'enable core row',
  )
  assert(enabledCore.application === 'applied', `core row enable: application=${enabledCore.application}`)
  await waitFor(async () => {
    const current = await getJson('/api/dsh-plugins-plus/status')
    return current.status === 200 && current.json?.ok
      && current.json.report?.at !== beforeReportAt
      && ids.every(id => current.json.components?.some(component => component.id === id && component.mounted === true))
  }, 15_000, 'core row reloaded and components remounted')
  const notifyAfterReload = await getJson('/api/dsh-plugins-plus/notify/status')
  assert(notifyAfterReload.status === 200, 'notify route was not re-registered after the core row reload')
  ok('reloading the core row releases and re-registers the bundle routes')

  for (const id of ids) {
    unwrap(
      await rpc('pluginManager/setPluginEnabled', { id: `include:${id}`, enabled: false }),
      `disable ${id}`,
    )
  }
  await waitFor(async () => {
    const current = await getJson('/api/dsh-plugins-plus/status')
    return ids.every(id => current.json?.components?.some(component => component.id === id && component.mounted === false))
  }, 15_000, 'rows unmounted')
  for (const [label, path, init] of [
    ['notify status', '/api/dsh-plugins-plus/notify/status', undefined],
    ['notify service worker', '/api/dsh-plugins-plus/notify/sw.js', undefined],
    ['notify push key', '/api/dsh-plugins-plus/notify/push/key', undefined],
    ['notify push subscribe', '/api/dsh-plugins-plus/notify/push/subscribe', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{"subscription":{}}',
    }],
    ['browser state', '/api/dsh-plugins-plus/browser/state', undefined],
    ['browser action', '/api/dsh-plugins-plus/browser/action', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{"action":"bogus"}',
    }],
    ['file copy', '/api/dsh-plugins-plus/session-file-copy/copy', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    }],
  ]) {
    const headers = init?.method === 'POST' ? init.headers : (cookie ? { cookie } : {})
    const response = await fetch(`${BASE}${path}`, { ...init, headers })
    assert(response.status === 404, `${label}: route survived unmount with HTTP ${response.status}`)
  }
  ok('disabling the rows withdraws all merged routes')

  console.log(`\nALL ${passed.length} GLOBAL-COMPONENT E2E CHECKS PASSED`)
} catch (error) {
  console.error(`\nGLOBAL-COMPONENT E2E FAILED: ${error instanceof Error ? error.message : String(error)}`)
  if (log) console.error(`LOG TAIL:\n${log.split('\n').slice(-50).join('\n')}`)
  process.exitCode = 1
} finally {
  await cleanup('finally')
}
