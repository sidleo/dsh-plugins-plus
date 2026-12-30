import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

// Focused regressions for the browser-cookie-plus fixes (BC-01..BC-17 slice).
// Uses an isolated fake cookie-source / cdp module for the host state machine:
// no real browser database, no keychain, no network, no restart.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const browserDir = path.join(repoRoot, 'src', 'components', 'browser-cookie-plus')
const tempRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bc-regression-')))

const fakeCookiePath = path.join(tempRoot, 'fake-cookie-source.mjs')
const fakeCdpPath = path.join(tempRoot, 'fake-cdp.mjs')
writeFileSync(
  fakeCookiePath,
  [
    "export const state = {",
    "  catalog: null,",
    "  cookies: [],",
    "  skipped: [],",
    "  readMode: 'ok',",
    "  readDelayMs: 0,",
    "  readCalls: 0,",
    "  disposeCalls: 0,",
    "}",
    "export async function listBrowserCatalog() {",
    "  return state.catalog.map((browser) => ({ ...browser, profiles: browser.profiles.map((p) => ({ ...p })) }))",
    "}",
    "export async function readCookies() {",
    "  state.readCalls += 1",
    "  if (state.readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.readDelayMs))",
    "  if (state.readMode === 'fail') throw new Error('fake keychain denied')",
    "  return { browser: 'chrome', profile: 'Default', profileName: 'Default', cookies: state.cookies.slice(), skipped: state.skipped.slice(), durationMs: 1 }",
    "}",
    "export function filterCookies(cookies, settings) {",
    "  const scope = settings && settings.scope === 'allowlist' ? 'allowlist' : 'all'",
    "  const domains = scope === 'allowlist' ? (settings.domains || []).map((d) => String(d).toLowerCase().replace(/^\\.+/, '')) : []",
    "  const includeSession = !(settings && settings.includeSessionCookies === false)",
    "  return (cookies || []).filter((cookie) => {",
    "    if (!includeSession && !(Number(cookie.expiresUnix) > 0)) return false",
    "    if (scope !== 'allowlist') return true",
    "    const host = String(cookie.hostKey || '').toLowerCase().replace(/^\\.+/, '')",
    "    return domains.some((base) => host === base || host.endsWith('.' + base))",
    "  })",
    "}",
    "export function toCdpCookie(record) {",
    "  return { name: record.name, value: record.value, secure: record.secure, httpOnly: record.httpOnly, url: 'https://' + record.hostKey + (record.path || '/') }",
    "}",
    "export function summarize(cookies) {",
    "  const domains = new Set(cookies.map((cookie) => cookie.hostKey))",
    "  return { count: cookies.length, domainCount: domains.size, httpOnly: 0, secure: 0, session: 0, topDomains: [...domains].map((domain) => ({ domain, count: 1 })) }",
    "}",
    "export function createCookieSourceRuntime() {",
    "  return {",
    "    listBrowserCatalog,",
    "    readCookies,",
    "    dispose() { state.disposeCalls += 1 }",
    "  }",
    "}",
  ].join('\n'),
  'utf8',
)
writeFileSync(
  fakeCdpPath,
  [
    "export const state = {",
    "  bridge: { available: true, port: 9222, source: 'configured', version: 'Electron/44', userDataDir: null, targets: [], error: null, hint: 'hint' },",
    "  webviews: [],",
    "  listError: null,",
    "  discoverCalls: 0,",
    "  listCalls: 0,",
    "  injectCalls: [],",
    "  deleteCalls: [],",
    "  deleteSuccessCalls: [],",
    "  failDeleteTargets: new Set(),",
    "  injectDelayMs: 0,",
    "  activeInject: 0,",
    "  maxActiveInject: 0,",
    "}",
    "export async function discoverBridge() {",
    "  state.discoverCalls += 1",
    "  return { ...state.bridge, targets: [] }",
    "}",
    "export async function listWebviews() {",
    "  state.listCalls += 1",
    "  if (state.listError) throw new Error(state.listError)",
    "  return state.webviews.slice()",
    "}",
    "export async function injectToTarget({ target, cookies, reload, signal }) {",
    "  state.injectCalls.push({ id: target.id, names: cookies.map((cookie) => cookie.name), reload, at: Date.now() })",
    "  state.activeInject += 1",
    "  state.maxActiveInject = Math.max(state.maxActiveInject, state.activeInject)",
    "  try {",
    "    if (state.injectDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.injectDelayMs))",
    "    if (signal?.aborted) return { id: target.id, url: target.url, ok: false, count: 0, failed: cookies.length, reloaded: false, error: 'aborted' }",
    "    return { id: target.id, url: target.url, ok: true, count: cookies.length, failed: 0, reloaded: false, error: null }",
    "  } finally {",
    "    state.activeInject -= 1",
    "  }",
    "}",
    "export async function deleteCookiesFromTarget({ target, cookies }) {",
    "  const names = cookies.map((cookie) => cookie.name)",
    "  state.deleteCalls.push({ id: target.id, names, at: Date.now() })",
    "  if (state.failDeleteTargets.has(target.id)) return { removed: 0, failed: cookies.length }",
    "  state.deleteSuccessCalls.push({ id: target.id, names })",
    "  return { removed: cookies.length, failed: 0 }",
    "}",
  ].join('\n'),
  'utf8',
)

const fakeCookieUrl = pathToFileURL(realpathSync(fakeCookiePath)).href
const fakeCdpUrl = pathToFileURL(realpathSync(fakeCdpPath)).href
const indexUrl = pathToFileURL(path.join(browserDir, 'index.ts')).href
const cdpUrl = pathToFileURL(path.join(browserDir, 'cdp.ts')).href

const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
const fakeOsWin = dataUrl(`export function platform() { return 'win32' } export function homedir() { return ${JSON.stringify(tempRoot)} }`)
const fakeOsScan = dataUrl(`export function platform() { return 'darwin' } export function homedir() { return ${JSON.stringify(tempRoot)} }`)

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL || ''
    if (parent.includes('/src/components/browser-cookie-plus/index.ts')) {
      if (specifier === './cookie-source.ts') return { url: fakeCookieUrl, shortCircuit: true }
      if (specifier === './cdp.ts') return { url: fakeCdpUrl, shortCircuit: true }
    }
    if (specifier === 'node:os' && parent.startsWith(cdpUrl)) {
      if (parent.includes('bc-os=win')) return { url: fakeOsWin, shortCircuit: true }
      if (parent.includes('bc-os=scan')) return { url: fakeOsScan, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const cookie = await import(fakeCookieUrl)
const cdp = await import(fakeCdpUrl)
const indexMod = await import(indexUrl)
const cdpReal = await import(cdpUrl)
const autoBridge = await import(pathToFileURL(path.join(browserDir, 'auto-bridge.ts')).href)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 1000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  assert.ok(predicate(), `timed out waiting for ${label}`)
}

const target = (id, url = 'https://a.example/') => ({
  id,
  url,
  title: id,
  parentId: null,
  webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}`,
})
const cookieA = { hostKey: 'a.example', name: 'sid', value: 'v1', path: '/', expiresUnix: 2000000000, secure: true, httpOnly: true }
const cookieB = { hostKey: 'b.example', name: 'other', value: 'v2', path: '/', expiresUnix: 2000000000, secure: true, httpOnly: true }

function resetFakes() {
  cookie.state.catalog = [{
    id: 'chrome',
    name: 'Google Chrome',
    installed: true,
    dataDir: '/tmp/fake-browser',
    keychainService: 'Chrome Safe Storage',
    keychainAvailable: true,
    profiles: [{ id: 'Default', name: 'Default', cookieCount: 0 }],
  }]
  cookie.state.cookies = []
  cookie.state.skipped = []
  cookie.state.readMode = 'ok'
  cookie.state.readDelayMs = 0
  cookie.state.readCalls = 0
  cookie.state.disposeCalls = 0
  cdp.state.bridge = {
    available: true,
    port: 9222,
    source: 'configured',
    version: 'Electron/44',
    userDataDir: null,
    targets: [],
    error: null,
    hint: 'hint',
  }
  cdp.state.webviews = [target('t1')]
  cdp.state.listError = null
  cdp.state.discoverCalls = 0
  cdp.state.listCalls = 0
  cdp.state.injectCalls = []
  cdp.state.deleteCalls = []
  cdp.state.deleteSuccessCalls = []
  cdp.state.failDeleteTargets = new Set()
  cdp.state.injectDelayMs = 0
  cdp.state.activeInject = 0
  cdp.state.maxActiveInject = 0
}

const baseConfig = {
  browser: 'chrome',
  profile: 'Default',
  scope: 'all',
  domains: [],
  autoInject: false,
  autoBridge: false,
  includeSessionCookies: true,
  cdpPort: 9222,
  userDataDir: '',
  reloadAfterInject: false,
  refreshSeconds: 60,
}

function makeEnv(config) {
  const routes = new Map()
  const tools = []
  const disposers = []
  let current = { ...baseConfig, ...config }
  const service = { registerComponent: () => () => {}, browserConfig: () => current }
  const ctx = {
    get(name) { return name === 'dshPluginsPlus' ? service : undefined },
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose || (() => {})
    },
    inject(names, callback) {
      callback({
        get(name) {
          if (name === 'dshPluginsPlus') return service
          if (name === 'connection') {
            return {
              fetch: {
                register(route) {
                  routes.set(route.path, route)
                  return () => routes.delete(route.path)
                },
              },
            }
          }
          if (name === 'tools') {
            return {
              register(definition) {
                tools.push(definition)
                return () => {}
              },
            }
          }
          return undefined
        },
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') disposers.push(dispose)
          return dispose
        },
      })
    },
  }
  indexMod.apply(ctx)
  return {
    routes,
    tools,
    setConfig(next) { current = { ...current, ...next } },
    async dispose() {
      const list = disposers.splice(0)
      await Promise.all(list.map((dispose) => Promise.resolve().then(() => dispose()).catch(() => {})))
    },
  }
}

async function withEnv(config, fn) {
  const env = makeEnv(config)
  try {
    return await fn(env)
  } finally {
    await env.dispose()
  }
}

async function fetchState(env, pathName = 'state') {
  const route = env.routes.get(`/api/dsh-plugins-plus/browser/state`)
  assert.ok(route, 'state route was not registered')
  const suffix = pathName === 'state' ? '' : pathName
  return route.fetch(new Request(`http://localhost/api/dsh-plugins-plus/browser/state${suffix}`))
}
async function getStateJson(env, query = '') {
  const route = env.routes.get('/api/dsh-plugins-plus/browser/state')
  assert.ok(route, 'state route was not registered')
  const response = await route.fetch(new Request(`http://localhost/api/dsh-plugins-plus/browser/state${query}`))
  assert.equal(response.status, 200, 'GET /state should return 200')
  return response.json()
}
async function postAction(env, body) {
  const route = env.routes.get('/api/dsh-plugins-plus/browser/action')
  assert.ok(route, 'action route was not registered')
  const response = await route.fetch(
    new Request('http://localhost/api/dsh-plugins-plus/browser/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  assert.equal(response.status, 200, 'POST /action should return 200')
  return response.json()
}

const failures = []
let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.push(`${name}: ${message}`)
    console.error(`not ok - ${name}: ${message}`)
  }
}

// BC-03: a failed cookie read must keep refreshSeconds cooldown (no retry storm).
await check('BC-03 failed read keeps refreshSeconds cooldown', async () => {
  resetFakes()
  cookie.state.readMode = 'fail'
  await withEnv({ autoInject: true }, async (env) => {
    await waitFor(() => cookie.state.readCalls >= 1, 1000, 'initial failed read')
    assert.equal(cookie.state.readCalls, 1, 'initial tick should read once')
    for (let index = 0; index < 3; index += 1) await fetchState(env)
    await sleep(1700)
    assert.equal(cookie.state.readCalls, 1, 'failed read must not be retried by ticks or /state before refreshSeconds')
  })
})

// BC-01 + BC-09: unload waits for the in-flight tick, stops injection, and disposes caches.
await check('BC-01/BC-09 unload waits for in-flight tick and disposes runtime caches', async () => {
  resetFakes()
  cookie.state.readDelayMs = 120
  cookie.state.cookies = [cookieA]
  const env = makeEnv({ autoInject: true })
  try {
    await waitFor(() => cookie.state.readCalls >= 1, 1000, 'tick cookie read')
    await env.dispose()
    assert.equal(cdp.state.injectCalls.length, 0, 'unload must not finish an in-flight tick into injection')
    await sleep(300)
    assert.equal(cdp.state.injectCalls.length, 0, 'no Cookie injection may happen after disposal')
    assert.ok(cookie.state.disposeCalls >= 1, 'component shutdown must dispose the cookie-source runtime cache')
  } finally {
    await env.dispose()
  }
})

// BC-02: changing the filter while an injection is in flight revokes old cookies and applies the new filter.
await check('BC-02 filter change during in-flight injection cleans old and injects new', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  cdp.state.injectDelayMs = 150
  await withEnv({ autoInject: true }, async (env) => {
    await waitFor(() => cdp.state.injectCalls.length === 1, 1000, 'initial injection start')
    env.setConfig({ scope: 'allowlist', domains: ['b.example'] })
    cookie.state.cookies = [cookieB]
    await getStateJson(env)
    const result = await postAction(env, { action: 'sync' })
    assert.equal(result.ok, true, `sync should succeed after cleanup: ${JSON.stringify(result)}`)
    const deleted = cdp.state.deleteCalls.flatMap((call) => call.names)
    assert.ok(deleted.includes('sid'), 'old-scope cookie must be revoked after the filter change')
    const injected = cdp.state.injectCalls.flatMap((call) => call.names)
    assert.ok(injected.includes('other'), 'new-filter cookie must be injected')
  })
})

// BC-04: autoInject=false must not disable stale cleanup on filter change.
await check('BC-04 autoInject=false still flushes stale cookies on filter change', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  await withEnv({ autoInject: false }, async (env) => {
    let result = await postAction(env, { action: 'sync' })
    assert.equal(result.ok, true, 'initial sync should inject')
    env.setConfig({ scope: 'allowlist', domains: ['b.example'] })
    cookie.state.cookies = [cookieB]
    await getStateJson(env)
    await sleep(1700)
    const deleted = cdp.state.deleteSuccessCalls.flatMap((call) => call.names)
    assert.ok(deleted.includes('sid'), 'tick must flush stale even when autoInject is false')
    assert.ok(!cdp.state.injectCalls.flatMap((call) => call.names).includes('other'), 'autoInject=false must not inject new cookies')
  })
})

// BC-05: unload merges already-pending stale targets with the current generation.
await check('BC-05 unload cleans both pending stale and current injection', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  const env = makeEnv({ autoInject: false })
  try {
    let result = await postAction(env, { action: 'sync' })
    assert.equal(result.ok, true, 'initial sync should inject A')
    env.setConfig({ scope: 'allowlist', domains: ['b.example'] })
    cookie.state.cookies = [cookieB]
    await getStateJson(env)
    cdp.state.failDeleteTargets = new Set(['t1'])
    cdp.state.webviews = [target('t1'), target('t2', 'https://b.example/')]
    result = await postAction(env, { action: 'inject' })
    assert.equal(cdp.state.failDeleteTargets.has('t1'), true, 'test setup: t1 delete should have been attempted')
    assert.ok(cdp.state.injectCalls.some((call) => call.id === 't2' && call.names.includes('other')), 'new generation should inject into t2')
    cdp.state.failDeleteTargets.clear()
    await env.dispose()
    const t2Deleted = cdp.state.deleteSuccessCalls.some((call) => call.id === 't2' && call.names.includes('other'))
    assert.ok(t2Deleted, 'unload must clean current-generation target even with pending stale entries')
    const t1Deleted = cdp.state.deleteSuccessCalls.some((call) => call.id === 't1' && call.names.includes('sid'))
    assert.ok(t1Deleted, 'pending stale target should be retried on unload')
  } finally {
    await env.dispose()
  }
})

// BC-06: action=inject flushes stale cookies before writing the new jar.
await check('BC-06 action=inject flushes stale before injecting', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  await withEnv({ autoInject: false }, async (env) => {
    let result = await postAction(env, { action: 'sync' })
    assert.equal(result.ok, true, 'initial sync should inject A')
    env.setConfig({ scope: 'allowlist', domains: ['b.example'] })
    cookie.state.cookies = [cookieB]
    await getStateJson(env)
    cdp.state.deleteSuccessCalls = []
    result = await postAction(env, { action: 'inject' })
    const deleted = cdp.state.deleteSuccessCalls.flatMap((call) => call.names)
    assert.ok(deleted.includes('sid'), 'action=inject must flush stale cookies before injecting')
    assert.ok(cdp.state.injectCalls.some((call) => call.names.includes('other')), 'action=inject should inject the new jar')
  })
})

// BC-07: tick/sync/inject cleanup and injection operations are serialized.
await check('BC-07 concurrent sync actions are serialized', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  cdp.state.injectDelayMs = 80
  await withEnv({ autoInject: false }, async (env) => {
    const [first, second] = await Promise.all([
      postAction(env, { action: 'sync' }),
      postAction(env, { action: 'sync' }),
    ])
    assert.equal(first.ok, true, 'first concurrent sync should succeed')
    assert.equal(second.ok, true, 'second concurrent sync should succeed')
    assert.equal(cdp.state.maxActiveInject, 1, 'CDP injections must never overlap')
    assert.equal(cdp.state.injectCalls.length, 2, 'both sync actions should inject once each')
  })
})

// BC-08: auto-bridge attempt budget applies to null/ok/failed outcomes.
await check('BC-08 planAutoBridge enforces max attempts for null/ok/failed outcomes', () => {
  const now = 2_000_000_000_000
  const base = { platform: 'darwin', settings: { autoBridge: true }, parent: { isDesktopApp: true, hasDebugPort: false }, now }
  for (const outcome of [null, 'ok', 'failed']) {
    const withinGuard = autoBridge.planAutoBridge({ ...base, marker: { attempts: 3, lastAt: now - 5 * 60_000, outcome } })
    assert.equal(withinGuard.action, 'skip', `${outcome}: recent attempt must skip inside guard`)
    const longCooldown = autoBridge.planAutoBridge({ ...base, marker: { attempts: 3, lastAt: now - 20 * 60_000, outcome } })
    assert.equal(longCooldown.action, 'skip', `${outcome}: max attempts must enter long cooldown`)
    assert.equal(longCooldown.reason, 'max-attempts', `${outcome}: reason should be max-attempts`)
    const expired = autoBridge.planAutoBridge({ ...base, marker: { attempts: 3, lastAt: now - 40 * 60_000, outcome } })
    assert.equal(expired.action, 'relaunch', `${outcome}: cooldown-expired should allow one fresh attempt`)
    assert.equal(expired.reason, 'cooldown-expired', `${outcome}: reason should be cooldown-expired`)
    assert.equal(expired.attempts, 1, `${outcome}: expired cooldown must reset attempts to 1`)
  }
  const retry = autoBridge.planAutoBridge({
    ...base,
    marker: { attempts: 2, lastAt: now - 2 * 60_000, outcome: 'failed' },
  })
  assert.equal(retry.action, 'relaunch', 'confirmed failure before max attempts should retry')
  assert.equal(retry.reason, 'retry-after-failure', 'retry reason should be retry-after-failure')
  assert.equal(retry.attempts, 3, 'retry increments attempts')
})

// BC-10: a failed stale deletion stays queued and is retried later.
await check('BC-10 failed stale delete is retained and retried', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  await withEnv({ autoInject: false }, async (env) => {
    let result = await postAction(env, { action: 'sync' })
    assert.equal(result.ok, true, 'initial sync should inject A')
    env.setConfig({ scope: 'allowlist', domains: ['b.example'] })
    cookie.state.cookies = [cookieB]
    await getStateJson(env)
    cdp.state.failDeleteTargets = new Set(['t1'])
    result = await postAction(env, { action: 'sync' })
    assert.equal(cdp.state.deleteSuccessCalls.length, 0, 'first delete attempt is made to fail')
    assert.equal(cdp.state.deleteCalls.filter((call) => call.id === 't1').length, 1, 'first delete attempt should run once')
    cdp.state.failDeleteTargets.clear()
    await sleep(1650)
    await postAction(env, { action: 'sync' })
    assert.ok(cdp.state.deleteSuccessCalls.some((call) => call.id === 't1' && call.names.includes('sid')), 'failed stale delete must be retried and succeed')
    assert.ok(cdp.state.deleteCalls.filter((call) => call.id === 't1').length >= 2, 'retry should issue another delete call')
  })
})

// BC-11: the browser_plus tool forwards exec.signal and honors cancellation.
await check('BC-11 browser_plus tool honors exec.signal', async () => {
  resetFakes()
  cdp.state.bridge.available = false
  await withEnv({ autoInject: false }, async (env) => {
    const tool = env.tools[0]
    assert.ok(tool && typeof tool.execute === 'function', 'browser_plus tool should be registered')
    const controller = new AbortController()
    controller.abort('test')
    const sync = await tool.execute({ action: 'sync' }, { signal: controller.signal })
    assert.match(sync.text, /已取消/, 'aborted sync should report cancellation')
    assert.equal(cookie.state.readCalls, 0, 'aborted sync must not read cookies')
    const domains = await tool.execute({ action: 'domains' }, { signal: controller.signal })
    assert.match(domains.text, /已取消/, 'aborted domains action should report cancellation')
    assert.equal(cookie.state.readCalls, 0, 'aborted domains must not read cookies')
  })
})

// BC-13: Windows default userDataDir uses APPDATA and the scanner finds two-level userData dirs.
await check('BC-13 Windows userDataDir uses APPDATA', async () => {
  const previous = process.env.APPDATA
  const roaming = path.join(tempRoot, 'fake-roaming')
  process.env.APPDATA = roaming
  try {
    const cdpWin = await import(`${cdpUrl}?bc-os=win`)
    const expected = path.join(roaming, '@deepseek-ai', 'dsh-desktop')
    assert.equal(cdpWin.defaultUserDataDir(), expected, 'Windows default userDataDir must live under %APPDATA%')
  } finally {
    if (previous === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previous
  }
})
await check('BC-13 scanActivePorts finds nested @vendor/app DevToolsActivePort', async () => {
  const appSupport = path.join(tempRoot, 'Library', 'Application Support')
  const nestedDir = path.join(appSupport, 'OtherVendor', 'SomeApp')
  mkdirSync(nestedDir, { recursive: true })
  writeFileSync(path.join(nestedDir, 'DevToolsActivePort'), '43210\n/devtools/browser/fake\n', 'utf8')
  const realFetch = globalThis.fetch
  const requested = []
  globalThis.fetch = async (url) => {
    const text = String(url)
    requested.push(text)
    if (text.endsWith('/json/version')) {
      return new Response(JSON.stringify({ Browser: 'Chrome/152.0', 'User-Agent': 'Electron/44.0.0 Chrome/152.0' }), { status: 200 })
    }
    if (text.endsWith('/json/list')) {
      return new Response(JSON.stringify([{ type: 'page', url: 'dsh-app://app/index.html' }]), { status: 200 })
    }
    throw new Error(`unexpected fetch ${text}`)
  }
  try {
    const cdpScan = await import(`${cdpUrl}?bc-os=scan`)
    const found = await cdpScan.discoverBridge({ timeoutMs: 100 })
    assert.equal(found.available, true, `nested DevToolsActivePort should be discovered: ${JSON.stringify(found)}`)
    assert.equal(found.port, 43210, 'nested scan should use the port from DevToolsActivePort')
    assert.equal(found.source, 'scan', 'nested discovery source should be scan')
    assert.equal(found.userDataDir, nestedDir, 'nested scan should report the nested userDataDir')
    assert.ok(requested.every((url) => url.startsWith('http://127.0.0.1:43210/')), 'probe must stay on the fake loopback endpoint')
  } finally {
    globalThis.fetch = realFetch
  }
})

// BC-14: an explicitly configured missing profile is an error, not a silent fallback.
await check('BC-14 explicit missing profile reports sourceError without reading', async () => {
  resetFakes()
  await withEnv({ autoInject: false, profile: 'Missing' }, async (env) => {
    const state = await getStateJson(env, '?refresh=1')
    assert.equal(state.activeSource, null, 'missing explicit profile should not produce an active source')
    assert.match(String(state.sourceError), /Missing/, 'sourceError should name the missing profile')
    assert.match(String(state.jar.error), /Missing/, 'jar error should name the missing profile')
    assert.equal(cookie.state.readCalls, 0, 'missing profile must fail before reading cookies')
  })
})

// BC-15: skipped reasons/errors are surfaced in state, status and domains output.
await check('BC-15 skipped reasons and cached-read error are exposed', async () => {
  resetFakes()
  cookie.state.cookies = [cookieA]
  cookie.state.skipped = [
    { reason: 'bad-host-hash', count: 2 },
    { reason: 'unknown-version:v20', count: 1 },
  ]
  await withEnv({ autoInject: false }, async (env) => {
    const state = await getStateJson(env, '?refresh=1')
    assert.deepEqual(state.jar.skipped, cookie.state.skipped, '/state jar.skipped should expose skipped counters')
    assert.equal(state.platform.keychain, 'unavailable', 'bad-host-hash should mark keychain unavailable')
    const tool = env.tools[0]
    assert.ok(tool && typeof tool.execute === 'function', 'tool registered')
    const status = await tool.execute({ action: 'status' }, { signal: new AbortController().signal })
    assert.match(status.text, /bad-host-hash/, 'status text should mention skipped reasons')
    const domains = await tool.execute({ action: 'domains' }, { signal: new AbortController().signal })
    assert.match(domains.text, /bad-host-hash/, 'domains text should mention skipped reasons')
    cookie.state.readMode = 'fail'
    const failed = await getStateJson(env, '?refresh=1')
    assert.equal(failed.jar.loaded, true, 'same-filter failed refresh keeps cached jar')
    assert.match(String(failed.jar.error), /fake keychain denied/, 'jar.error should describe the failed refresh')
    const staleStatus = await tool.execute({ action: 'status' }, { signal: new AbortController().signal })
    assert.match(staleStatus.text, /缓存数据/, 'status text should warn when showing cached data after a failure')
  })
})

// BC-17: Runtime.evaluate exceptionDetails must not count as a successful reload.
await check('BC-17 reloadGuest rejects exceptionDetails and accepts clean reload', async () => {
  const makeSocket = (handle) => {
    const listeners = new Map()
    return {
      addEventListener(type, listener) {
        const list = listeners.get(type) || []
        list.push(listener)
        listeners.set(type, list)
      },
      send(raw) {
        const request = JSON.parse(raw)
        const reply = handle(request)
        if (!reply) return
        queueMicrotask(() => {
          for (const listener of listeners.get('message') || []) listener({ data: JSON.stringify(reply) })
        })
      },
      close() {},
    }
  }
  const websocketTarget = { id: 't1', url: 'https://a/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t1' }
  const cookies = [{ name: 'a', value: '1', url: 'https://a/' }]
  const makeReloadSocket = (withException) => makeSocket((request) => {
    if (request.method === 'Runtime.evaluate') {
      if (String(request.params.expression).includes('document.readyState')) {
        return { id: request.id, result: { result: { value: { href: 'https://a/', ready: 'complete' } } } }
      }
      if (withException) {
        return { id: request.id, result: { result: { type: 'undefined' }, exceptionDetails: { text: 'blocked' } } }
      }
      return { id: request.id, result: { result: { type: 'undefined' } } }
    }
    return { id: request.id, result: {} }
  })
  const failed = await cdpReal.injectToTarget({
    target: websocketTarget,
    cookies,
    reload: true,
    connect: async () => makeReloadSocket(true),
    reloadPollMs: 1,
    reloadTimeoutMs: 200,
  })
  assert.equal(failed.ok, true, 'injection itself should succeed')
  assert.equal(failed.reloaded, false, 'exceptionDetails must not be reported as reloaded')
  const ok = await cdpReal.injectToTarget({
    target: websocketTarget,
    cookies,
    reload: true,
    connect: async () => makeReloadSocket(false),
    reloadPollMs: 1,
    reloadTimeoutMs: 200,
  })
  assert.equal(ok.ok, true, 'clean reload injection should succeed')
  assert.equal(ok.reloaded, true, 'clean reload should report reloaded=true')
})

// BC-12 support: relaunch result round-trips and records millisecond timestamps.
await check('BC-12 writeRelaunchResult round-trips a failed result', async () => {
  const dir = path.join(tempRoot, 'auto-bridge')
  const at = Date.now()
  const wrote = await autoBridge.writeRelaunchResult(dir, {
    outcome: 'failed',
    at,
    port: 9222,
    detail: 'spawn-failed: test',
  })
  assert.equal(wrote, true, 'result file should be written')
  const read = await autoBridge.readRelaunchResult(dir)
  assert.deepEqual(read, { outcome: 'failed', at, port: 9222, detail: 'spawn-failed: test' })
})

try {
  rmSync(tempRoot, { recursive: true, force: true })
} catch {
  // The OS temp directory is best-effort cleanup only.
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}
console.log(`all ${passed} checks passed`)
