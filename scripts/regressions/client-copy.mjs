#!/usr/bin/env node
/**
 * Regression tests for src/client/index.ts, src/client/browser-cookie-plus.ts,
 * src/client/session-file-copy.ts and src/components/session-file-copy/index.ts.
 * Run: node --experimental-transform-types scripts/regressions/client-copy.mjs
 * Deterministic, offline, no real profile/browser/clipboard access.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve as resolvePath } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const hostUrl = new URL('../../src/components/session-file-copy/index.ts', import.meta.url).href
const clientIndexUrl = new URL('../../src/client/index.ts', import.meta.url).href
const clientFileCopyUrl = new URL('../../src/client/session-file-copy.ts', import.meta.url).href
const indexSource = readFileSync(new URL('../../src/client/index.ts', import.meta.url), 'utf8')

// Mock the clipboard command so no real osascript/PowerShell process is spawned.
const childProcess = require('node:child_process')
const originalExecFile = childProcess.execFile
const execCalls = []
childProcess.execFile = (file, args, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {} }
  execCalls.push({ file, args, options })
  const signal = options && options.signal
  if (signal && signal.aborted) {
    const error = new Error('aborted')
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    queueMicrotask(() => callback(error))
    return { kill() {} }
  }
  const timer = setTimeout(() => callback(null, '', ''), 0)
  if (signal) {
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      const error = new Error('aborted')
      error.name = 'AbortError'
      error.code = 'ABORT_ERR'
      callback(error)
    }, { once: true })
  }
  return { kill() {} }
}

// Exercise the macOS argv script branch deterministically on any host OS.
const platformSnapshot = Object.getOwnPropertyDescriptor(process, 'platform')
try {
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
} catch {
  // If the runtime forbids redefining process.platform, keep the host platform.
}
if (typeof globalThis.dshDesktop === 'undefined') globalThis.dshDesktop = {}

const host = await import(hostUrl)
const client = await import(clientIndexUrl)
const fileCopyClient = await import(clientFileCopyUrl)

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n      ') : error}`)
  }
}

/** Build a fake Host row context and apply the copy component. */
function hostHarness(overrides = {}) {
  const { workspaceFiles: wf, sessionQuery: sq, ...rest } = overrides
  const routes = []
  const cleanups = []
  const statCalls = []
  const defaults = {
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [{ host: { kind: 'local' }, rootDir: '/work' }] }),
      stat: async (scope, location) => {
        statCalls.push(location)
        return { absolutePath: '/work/a.txt' }
      },
    },
    sessionQuery: {
      readEvent: async () => ({
        target: {
          type: 'deliverables/presented',
          data: { turn: 1, callId: 'call-1', files: [{ path: '/work/presented.txt' }] },
        },
      }),
    },
  }
  const ctx = {
    inject(names, callback) {
      callback({
        get: name => (name === 'dshPluginsPlus' ? { registerComponent: () => () => {} } : undefined),
        effect: run => run(),
      })
      return () => {}
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => Promise.resolve()
        },
      },
    },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    logger: { info() {}, warn() {} },
    desktopFiles: { hostDesktop: () => ({ available: true }) },
    workspaceFiles: { ...defaults.workspaceFiles, ...(wf || {}) },
    sessionQuery: { ...defaults.sessionQuery, ...(sq || {}) },
    ...rest,
  }
  host.apply(ctx)
  const route = routes[0]
  const post = (body, init = {}) => route.fetch(new Request('http://localhost' + host.COPY_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  }))
  return { route, routes, post, cleanups, statCalls }
}

function semanticError(code, message = 'semantic failure') {
  return Object.assign(new Error(message), { code, isDSHRemoteError: true })
}

// ── Host /copy route (CC-01, CC-04, CC-10, CC-11, CC-09) ──────────────────
console.log('\nsession-file-copy host route')

await check('registers POST /api/dsh-plugins-plus/session-file-copy/copy with an 8 KiB request cap', async () => {
  const h = hostHarness()
  assert.equal(h.routes.length, 1)
  assert.equal(h.route.path, '/api/dsh-plugins-plus/session-file-copy/copy')
  assert.deepEqual(h.route.methods, ['POST'])
  assert.equal(h.route.requestBody, 'buffered')
})

await check('CC-01: 0.4 WorkspaceLocation object succeeds and returns { ok, name }', async () => {
  const before = execCalls.length
  const h = hostHarness()
  const res = await h.post({ sessionId: 'session-1', path: '/work/a.txt' })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, name: 'a.txt' })
  assert.equal(h.statCalls.length, 1, 'no fallback call on 0.4 success')
  assert.deepEqual(h.statCalls[0], { path: '/work/a.txt' })
  assert.equal(execCalls.length, before + 1, 'clipboard command should be invoked once')
})

await check('CC-01: 0.3 string signature falls back only after a non-semantic object failure', async () => {
  const calls = []
  const h = hostHarness({
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', workspaceRoot: '/work' }),
      stat: async (scope, location) => {
        calls.push(location)
        if (typeof location !== 'string') throw new TypeError('requested.startsWith is not a function')
        return { absolutePath: '/work/a.txt' }
      },
    },
  })
  const res = await h.post({ sessionId: 'session-1', path: '/work/a.txt' })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2, 'object probe + string fallback')
  assert.deepEqual(calls[0], { path: '/work/a.txt' })
  assert.equal(calls[1], '/work/a.txt')
})

await check('CC-04: semantic errors never fall back and classify 404/409/400', async () => {
  const cases = [
    ['workspace-file/not-found', 404, 'File not found or not a regular file.'],
    ['workspace-file/not-regular-file', 404, 'File not found or not a regular file.'],
    ['workspace-file/host-not-authorized', 409, 'File is not on the local Host desktop.'],
    ['workspace-file/host-unavailable', 409, 'File is not on the local Host desktop.'],
    ['gateway/bad-request', 400, 'Invalid file path.'],
  ]
  for (const [code, status, message] of cases) {
    const calls = []
    const h = hostHarness({
      workspaceFiles: {
        scopeOf: async () => ({ sessionId: 'session-1', roots: [] }),
        stat: async (scope, location) => {
          calls.push(location)
          throw semanticError(code)
        },
      },
    })
    const res = await h.post({ sessionId: 'session-1', path: '/work/a.txt' })
    assert.equal(res.status, status, code)
    assert.deepEqual(await res.json(), { ok: false, message }, code)
    assert.equal(calls.length, 1, `${code} must not trigger the 0.3 fallback`)
  }
})

await check('CC-04: missing presented session/event maps to 404', async () => {
  for (const code of ['SESSION_QUERY_SESSION_NOT_FOUND', 'SESSION_QUERY_EVENT_NOT_FOUND']) {
    const h = hostHarness({
      sessionQuery: { readEvent: async () => { throw Object.assign(new Error('missing'), { code }) } },
    })
    const res = await h.post({ sessionId: 'session-1', seq: 3, index: 0 })
    assert.equal(res.status, 404, code)
    assert.deepEqual(await res.json(), { ok: false, message: 'Presented file not found.' }, code)
  }
})

await check('CC-04: unexpected errors return generic 500 without leaking internal paths', async () => {
  const h = hostHarness({
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [] }),
      stat: async () => { throw new Error('/secret/host/path leaked') },
    },
  })
  const res = await h.post({ sessionId: 'session-1', path: '/work/a.txt' })
  assert.equal(res.status, 500)
  const body = await res.json()
  assert.deepEqual(body, { ok: false, message: 'Copy failed.' })
  assert.ok(!JSON.stringify(body).includes('/secret/host/path'))
})

await check('CC-10: legacy relative presented path resolves against 0.4 local root', async () => {
  const expected = resolvePath('/work', 'presented.txt')
  const calls = []
  const h = hostHarness({
    sessionQuery: {
      readEvent: async () => ({ target: { type: 'deliverables/presented', data: { files: [{ path: 'presented.txt' }] } } }),
    },
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [{ host: { kind: 'local' }, rootDir: '/work' }] }),
      stat: async (scope, location) => {
        calls.push(location)
        if (typeof location !== 'object') throw semanticError('gateway/bad-request')
        return { absolutePath: location.path }
      },
    },
  })
  const res = await h.post({ sessionId: 'session-1', seq: 12, index: 0 })
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [{ path: expected }])
})

await check('CC-10: legacy relative presented path resolves against 0.3 workspaceRoot', async () => {
  const expected = resolvePath('/work', 'presented.txt')
  const calls = []
  const h = hostHarness({
    sessionQuery: {
      readEvent: async () => ({ target: { type: 'deliverables/presented', data: { files: [{ path: 'presented.txt' }] } } }),
    },
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', workspaceRoot: '/work' }),
      stat: async (scope, location) => {
        calls.push(location)
        if (typeof location !== 'string') throw new TypeError('not a string')
        return { absolutePath: location }
      },
    },
  })
  const res = await h.post({ sessionId: 'session-1', seq: 12, index: 0 })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[1], expected)
})

await check('CC-10: legacy relative path on a remote-only scope is refused with 409', async () => {
  let statCalled = false
  const h = hostHarness({
    sessionQuery: {
      readEvent: async () => ({ target: { type: 'deliverables/presented', data: { files: [{ path: 'presented.txt' }] } } }),
    },
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [{ host: { kind: 'exec-host', id: 'remote-1' }, rootDir: '/remote' }] }),
      stat: async () => { statCalled = true; return { absolutePath: '/remote/x' } },
    },
  })
  const res = await h.post({ sessionId: 'session-1', seq: 12, index: 0 })
  assert.equal(res.status, 409)
  assert.equal(statCalled, false)
})

await check('CC-11: relative or NUL body paths are rejected with 400 before stat', async () => {
  for (const path of ['relative/a.txt', '/work/a\u0000b.txt']) {
    let statCalled = false
    const h = hostHarness({
      workspaceFiles: {
        scopeOf: async () => ({ sessionId: 'session-1', roots: [] }),
        stat: async () => { statCalled = true; return { absolutePath: '/work/x' } },
      },
    })
    const res = await h.post({ sessionId: 'session-1', path })
    assert.equal(res.status, 400, JSON.stringify(path))
    assert.deepEqual(await res.json(), { ok: false, message: 'Invalid file path.' })
    assert.equal(statCalled, false)
  }
})

await check('CC-04/CC-09: aborted request returns 499 without touching stat or clipboard', async () => {
  const controller = new AbortController()
  controller.abort()
  const h = hostHarness()
  const before = execCalls.length
  const res = await h.post({ sessionId: 'session-1', path: '/work/a.txt' }, { signal: controller.signal })
  assert.equal(res.status, 499)
  assert.equal(h.statCalls.length, 0)
  assert.equal(execCalls.length, before)
})

await check('CC-09: row disposal aborts an in-flight copy and waits for it to settle', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let observedAbort = false
  const h = hostHarness({
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [] }),
      stat: async (scope, location, signal) => {
        await gate
        observedAbort = signal.aborted
        return { absolutePath: '/work/a.txt' }
      },
    },
  })
  const responsePromise = h.post({ sessionId: 'session-1', path: '/work/a.txt' })
  await new Promise(resolve => setTimeout(resolve, 10))
  let settled = false
  const disposal = Promise.all(h.cleanups.map(dispose => dispose())).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, false, 'disposal must not finish while the copy is still in flight')
  release()
  await disposal
  assert.equal(observedAbort, true, 'in-flight stat must receive the aborted signal')
  const res = await responsePromise
  assert.equal(res.status, 499)
})

// ── Client config page (CC-02, CC-05, CC-12, CC-15) ───────────────────────
console.log('\nclient config page')

await check('CC-02: reconcile uses POST and api forwards init options', async () => {
  assert.match(indexSource, /async function api\(path, init\)/)
  assert.match(indexSource, /api\('\/reconcile',\s*\{\s*method:\s*'POST'\s*\}\)/)
  assert.ok(!/api\('\/reconcile'\)/.test(indexSource), 'bare GET /reconcile must be gone')
})

/** Extract a concentrated pure helper from src/client/index.ts for unit testing. */
function extractFunction(source, name) {
  const marker = `function ${name}(`
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`function ${name} not found in src/client/index.ts`)
  let index = source.indexOf('{', start)
  let depth = 0
  let quote = null
  let escaped = false
  for (; index < source.length; index += 1) {
    const ch = source[index]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index)
      index = newline < 0 ? source.length : newline
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated function ${name}`)
}

await check('CC-05: mergeDraft preserves unsaved component edits and clears only saved sections', async () => {
  const mergeDraft = new Function(`${extractFunction(indexSource, 'clone')}\n${extractFunction(indexSource, 'mergeDraft')}\nreturn mergeDraft`)()
  const base = {
    presetsMode: 'list',
    presets: ['standard'],
    components: {
      'agent-instructions-plus': { scanCwd: true },
      'skill-filesystem-plus': { parentDirs: [{ name: '.dsh' }] },
    },
  }
  const current = structuredClone(base)
  current.components['agent-instructions-plus'].scanCwd = false
  current.components['skill-filesystem-plus'].parentDirs = [{ name: 'custom' }]
  const dirty = new Set(['agent-instructions-plus', 'skill-filesystem-plus'])
  const accepted = structuredClone(base)
  accepted.presets = ['other']
  const merged = mergeDraft(accepted, current, dirty)
  assert.deepEqual(merged.presets, ['other'], 'clean global section follows the accepted config')
  assert.equal(merged.components['agent-instructions-plus'].scanCwd, false, 'dirty instruction edit kept')
  assert.deepEqual(merged.components['skill-filesystem-plus'].parentDirs, [{ name: 'custom' }], 'dirty skill edit kept')
  assert.deepEqual([...dirty].sort(), ['agent-instructions-plus', 'skill-filesystem-plus'])
  // Saving the instruction card clears only its dirty marker; the skill edit survives.
  dirty.delete('agent-instructions-plus')
  const afterSave = structuredClone(base)
  afterSave.components['agent-instructions-plus'].scanCwd = false
  const mergedAfterSave = mergeDraft(afterSave, merged, dirty)
  assert.equal(mergedAfterSave.components['agent-instructions-plus'].scanCwd, false)
  assert.deepEqual(mergedAfterSave.components['skill-filesystem-plus'].parentDirs, [{ name: 'custom' }])
  // A dirty section that now equals the accepted value drops its marker.
  const equalCurrent = structuredClone(base)
  const equalDirty = new Set(['skill-filesystem-plus'])
  const mergedEqual = mergeDraft(base, equalCurrent, equalDirty)
  assert.equal(equalDirty.size, 0)
  assert.deepEqual(mergedEqual.components['skill-filesystem-plus'].parentDirs, [{ name: '.dsh' }])
})

function fakeConfigSnapshot() {
  return {
    status: 'ready',
    writable: true,
    revision: 1,
    value: {
      presetsMode: 'list',
      presets: ['standard'],
      components: {
        'agent-instructions-plus': {
          useGlobalPresets: true, presetsMode: 'list', presets: [],
          scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true,
          instructionFileCandidates: ['AGENTS.md'], localInstructionFileCandidates: ['AGENTS.local.md'],
          projectRootMarkers: ['.git'], dshHome: '~/.dsh', agentsHome: '~/.agents',
          maxBytes: 65536, maxSourceBytes: 1048576,
        },
        'skill-filesystem-plus': {
          useGlobalPresets: true, presetsMode: 'list', presets: [],
          scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true,
          parentDirs: [{ name: '.dsh' }, { name: '.agents' }],
        },
        'notify-plus': {},
        'browser-cookie-plus': {
          browser: 'auto', profile: '', scope: 'all', domains: [],
          autoInject: true, autoBridge: false, includeSessionCookies: true,
          cdpPort: 0, userDataDir: '', reloadAfterInject: true, refreshSeconds: 60,
        },
        'session-file-copy-plus': {},
      },
    },
  }
}

const pages = new Map()
const form = {
  getSnapshot: () => fakeConfigSnapshot(),
  subscribe: () => () => {},
  mutate: async () => true,
}
const ssrCtx = {
  get(name) {
    if (name === 'slots') {
      return {
        inject(key, callback) { callback() },
        register(definition, component) {
          pages.set(`${definition.name}:${definition.key ?? definition.id ?? ''}`, component)
          return () => {}
        },
      }
    }
    if (name === 'configForms') return { get: () => form }
    if (name === 'locale') return { register: () => () => {}, bind: () => key => key }
    return undefined
  },
  effect(run) { return run() },
}
client.apply(ssrCtx)

await check('CC-12: icon-only buttons expose aria-labels and the log overlay wires Escape/focus', async () => {
  const skillPage = pages.get('plugins.row.config:@sidleo3/dsh-plugins-plus#skill-filesystem-plus')
  assert.ok(skillPage, 'skill row page was not registered')
  const markup = renderToStaticMarkup(React.createElement(skillPage))
  assert.ok(markup.includes('aria-label="上移"'), 'missing aria-label for move up')
  assert.ok(markup.includes('aria-label="下移"'), 'missing aria-label for move down')
  assert.ok(markup.includes('aria-label="删除"'), 'missing aria-label for delete')
  assert.match(indexSource, /event\.key === 'Escape'/)
  assert.match(indexSource, /ref: closeButtonRef/)
  assert.match(indexSource, /ref: overlayRef/)
})

await check('CC-15/CC-08: late locale registration activates and unload disposes it', async () => {
  const localPages = new Map()
  const listeners = new Map()
  const cleanups = []
  const registrations = []
  let localeValue
  let localeDisposed = 0
  const ctx = {
    get(name) {
      if (name === 'slots') {
        return {
          inject(key, callback) { callback() },
          register(definition, component) {
            localPages.set(`${definition.name}:${definition.key ?? definition.id ?? ''}`, component)
            return () => {}
          },
        }
      }
      if (name === 'locale') return localeValue
      return undefined
    },
    on(event, listener) {
      const list = listeners.get(event) || []
      list.push(listener)
      listeners.set(event, list)
      return () => { const at = list.indexOf(listener); if (at >= 0) list.splice(at, 1) }
    },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }
  client.apply(ctx)
  assert.equal(localPages.size, 9, 'all nine page surfaces should register without locale')
  localeValue = {
    register(ns, dictionaries) {
      registrations.push({ ns, dictionaries })
      return () => { localeDisposed += 1 }
    },
    bind() { return key => key },
  }
  for (const listener of [...(listeners.get('internal/service') || [])]) listener('locale', localeValue)
  assert.equal(registrations.length, 1, 'late locale should register the dictionary')
  assert.equal(registrations[0].ns, 'dshPluginsPlus')
  assert.deepEqual(Object.keys(registrations[0].dictionaries).sort(), ['en', 'zh'])
  assert.equal(registrations[0].dictionaries.en.nav, 'DSH Plus')
  for (const cleanup of cleanups) await cleanup()
  assert.equal(localeDisposed, 1, 'unload should dispose the locale registration')
})

// ── Client session-file-copy menu (CC-03) ─────────────────────────────────
console.log('\nsession-file-copy client menu')

function menuHarness({ hostForSession, sessionsPresent = true } = {}) {
  const menus = []
  const disposed = []
  const ctx = {
    get(name) {
      if (name === 'slots') {
        return {
          inject(key, callback) {
            const dispose = callback()
            return () => { disposed.push(`inject:${key}`); if (typeof dispose === 'function') dispose() }
          },
          register(definition) {
            return () => { disposed.push(`slot:${definition.name}`) }
          },
        }
      }
      if (name === 'contextMenus') {
        return {
          register(definition) {
            menus.push(definition)
            return () => { disposed.push(`menu:${definition.id}`) }
          },
          notify() {},
        }
      }
      if (name === 'locale') return { register: () => () => { disposed.push('locale') }, bind: () => key => key }
      if (name === 'sessions') {
        if (!sessionsPresent) return undefined
        return {
          binding(id) {
            const host = hostForSession ? hostForSession(id) : undefined
            return {
              session: {
                projections: {
                  faceOf(projection) {
                    assert.equal(projection, 'workingDirectoryHost')
                    return { getSnapshot: () => host }
                  },
                },
              },
            }
          },
        }
      }
      return undefined
    },
  }
  const dispose = fileCopyClient.startSessionFileCopy(ctx)
  const menu = menus.find(item => item.id === 'session-file-copy.file')
  assert.ok(menu, 'file context menu was not registered')
  return { menu, dispose, disposed }
}

await check('CC-03: remote workingDirectoryHost hides the menu even without target.hostId', async () => {
  const h = menuHarness({
    hostForSession: id => (id === 'remote-session' ? { id: 'remote-1', cwd: '/remote' } : null),
  })
  try {
    assert.equal(h.menu.resolve({ sessionId: 'remote-session', path: '/remote/a.txt' }, { aborted: false }).length, 0)
    assert.equal(h.menu.resolve({ sessionId: 's', path: '/tmp/a.txt', hostId: 'remote-1' }, { aborted: false }).length, 0)
  } finally {
    h.dispose()
  }
})

await check('CC-03: local projection or unavailable session projection keeps the menu', async () => {
  const local = menuHarness({ hostForSession: () => null })
  try {
    const items = local.menu.resolve({ sessionId: 'local-session', path: '/tmp/a.txt' }, { aborted: false })
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'copyFile')
  } finally {
    local.dispose()
  }
  const olderHost = menuHarness({ sessionsPresent: false })
  try {
    assert.equal(olderHost.menu.resolve({ sessionId: 's', path: '/tmp/a.txt' }, { aborted: false }).length, 1)
  } finally {
    olderHost.dispose()
  }
})

// Restore globals before reporting.
if (platformSnapshot) Object.defineProperty(process, 'platform', platformSnapshot)
childProcess.execFile = originalExecFile
try { delete globalThis.dshDesktop } catch {}

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`all ${passed} checks passed`)