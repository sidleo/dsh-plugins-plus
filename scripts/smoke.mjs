/**
 * Smoke test for the takeover engine and the configuration contract.
 *
 * Runs against the BUILT bundle (`lib/`), so it also proves the build output is
 * importable: the test fails if a value import leaks a declaration-only path,
 * if the schema stops resolving, or if the engine stops being idempotent.
 *
 *   pnpm build && node scripts/smoke.mjs
 *
 * The migration cases point `DSH_HOME` at a scratch directory, so the real
 * `~/.dsh` is never read or written.
 *
 * @module scripts/smoke
 */

import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-plugins-plus-smoke-'))
process.env.DSH_HOME = scratch

const bundle = await import('../lib/index.js')

let passed = 0
const failures = []

/** Run one named check. */
function check(name, run) {
  try {
    run()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Run one named check whose body returns a promise. */
async function checkAsync(name, run) {
  try {
    await run()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log(`dsh-plugins-plus smoke test (DSH_HOME=${scratch})`)

// ── Schema ───────────────────────────────────────────────────────────

console.log('\nschema')

check('exposes the plugin entry points', () => {
  assert.equal(bundle.name, 'dsh-plugins-plus')
  assert.equal(typeof bundle.apply, 'function')
  assert.equal(bundle.Config !== undefined, true)
})

check('resolves defaults through volatile references', () => {
  const resolved = bundle.Config({})
  assert.equal(typeof resolved.presetsMode.get, 'function', 'presetsMode must be a volatile reference')
  assert.equal(resolved.presetsMode.get(), 'list')
  assert.deepEqual(resolved.presets.get(), [])
  assert.equal(resolved.legacyBrowserImport.get(), '')
  const components = resolved.components.get()
  assert.equal(components['skill-filesystem-plus'].scanProject, true)
  assert.equal(components['skill-filesystem-plus'].scanParents, false)
  assert.deepEqual(components['skill-filesystem-plus'].parentDirs, [{ name: '.dsh' }, { name: '.agents' }])
  assert.deepEqual(components['agent-instructions-plus'].instructionFileCandidates, ['AGENTS.md', 'CLAUDE.md'])
  assert.equal(components['browser-cookie-plus'].browser, 'auto')
  assert.equal(components['browser-cookie-plus'].autoInject, true)
  assert.equal(components['browser-cookie-plus'].refreshSeconds, 60)
  assert.deepEqual(components['notify-plus'], {})
  assert.deepEqual(components['session-file-copy-plus'], {})
})

check('keeps a supplied value over the default', () => {
  const resolved = bundle.Config({ presetsMode: 'all', presets: ['yh-standard'] })
  assert.equal(resolved.presetsMode.get(), 'all')
  assert.deepEqual(resolved.presets.get(), ['yh-standard'])
})

check('normalizes a hand-edited subtree', () => {
  const snapshot = bundle.readSnapshot({
    presetsMode: 'bogus',
    presets: ['a', 'a', '', 7],
    components: {
      'skill-filesystem-plus': { scanParents: true, scanProject: true, parentDirs: [{ name: '.pi' }, { name: 'x/y' }] },
    },
  })
  assert.equal(snapshot.presetsMode, 'list')
  assert.deepEqual(snapshot.presets, ['a'])
  assert.equal(snapshot.components['skill-filesystem-plus'].scanParents, true)
  assert.equal(snapshot.components['skill-filesystem-plus'].scanProject, false, 'scanParents wins the exclusivity rule')
  assert.deepEqual(snapshot.components['skill-filesystem-plus'].parentDirs, [{ name: '.pi' }])
})

check('normalizes browser-cookie-plus settings from a hand-edited subtree', () => {
  const browser = bundle.normalizeBrowserConfig({
    browser: 'firefox',
    profile: '  Profile 1  ',
    scope: 'bogus',
    domains: ['.Example.com', 'bad domain!', 'https://localhost', '.example.com', 'localhost'],
    autoInject: false,
    autoBridge: false,
    includeSessionCookies: 0,
    cdpPort: 70000,
    userDataDir: '  /tmp/ud  ',
    reloadAfterInject: false,
    refreshSeconds: 5,
  })
  assert.equal(browser.browser, 'auto')
  assert.equal(browser.profile, 'Profile 1')
  assert.equal(browser.scope, 'all')
  assert.deepEqual(browser.domains, ['.example.com', 'localhost'])
  assert.equal(browser.autoInject, false)
  assert.equal(browser.autoBridge, false)
  assert.equal(browser.includeSessionCookies, true, 'only an explicit false disables a default-on switch')
  assert.equal(browser.cdpPort, 0)
  assert.equal(browser.userDataDir, '/tmp/ud')
  assert.equal(browser.reloadAfterInject, false)
  assert.equal(browser.refreshSeconds, 60)
  const valid = bundle.normalizeBrowserConfig({
    browser: 'chrome',
    scope: 'allowlist',
    domains: ['.example.com'],
    cdpPort: 9222,
    refreshSeconds: 120,
  })
  assert.equal(valid.browser, 'chrome')
  assert.equal(valid.scope, 'allowlist')
  assert.equal(valid.cdpPort, 9222)
  assert.equal(valid.refreshSeconds, 120)
  assert.equal(browser.autoBridge, false)
  assert.equal(bundle.BROWSER_COOKIE_DEFAULTS.autoBridge, false, 'auto restarting the desktop app is opt-in')
  assert.equal(bundle.normalizeBrowserConfig({}).autoBridge, false)
})

check('ships the three merged features as global components', () => {
  assert.deepEqual(
    bundle.COMPONENTS.map(component => component.id),
    ['agent-instructions-plus', 'skill-filesystem-plus', 'notify-plus', 'browser-cookie-plus', 'session-file-copy-plus'],
  )
  for (const id of ['notify-plus', 'browser-cookie-plus', 'session-file-copy-plus']) {
    const component = bundle.componentById(id)
    assert.equal(component.takeover, 'none')
    assert.equal(component.builtinRowId, undefined, 'a global component has no preset counterpart')
  }
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  for (const id of ['notify-plus', 'browser-cookie-plus', 'session-file-copy-plus']) {
    assert.match(patch, new RegExp(`- id: ${id}\\b`), `${id} row missing from cordis.patch.yml`)
  }
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const id of ['notify-plus', 'browser-cookie-plus', 'session-file-copy-plus']) {
    assert.equal(manifest.exports[`./${id}`].default, `./lib/${id}.js`)
    assert.equal(manifest.exports[`./${id}/locale/*`], `./locale/${id}/*`)
  }
})

check('a stale component registration disposer cannot unmount the current fiber', () => {
  // A hot reload can apply the new activator row before the old fiber finishes
  // disposing. Both use the same service, so the old disposer must only drop
  // its own registration — never the still-live new one.
  const service = new bundle.PluginsPlusService(new Context(), {})
  const stale = service.registerComponent('notify-plus')
  const current = service.registerComponent('notify-plus')
  stale()
  assert.equal(service.mountedComponents().has('notify-plus'), true, 'the current row is still mounted')
  current()
  assert.equal(service.mountedComponents().has('notify-plus'), false, 'the last live row unmounts')
  current()
  assert.equal(service.mountedComponents().has('notify-plus'), false, 'a repeated dispose is harmless')
})

check('core HTTP routes are released with the core row', () => {
  const routes = new Map()
  const cleanups = []
  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate exact route "${route.path}"`)
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  }
  const ctx = {
    get(name) {
      return name === 'webServer' ? webServer : undefined
    },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    logger: { warn() {} },
  }
  const handlers = {
    status: async () => ({ ok: true }),
    log: async () => '',
    reconcile: async () => ({}),
  }
  assert.equal(bundle.registerRoutes(ctx, handlers), true)
  assert.equal(routes.size, 3)
  for (const cleanup of cleanups.splice(0)) cleanup()
  assert.equal(routes.size, 0, 'reloading the core row must dispose the old routes')
  assert.equal(bundle.registerRoutes(ctx, handlers), true, 'the replacement row must register the same paths')
  assert.equal(routes.size, 3)
})

check('configuration announcements reach subscribed rows', () => {
  const service = new bundle.PluginsPlusService(new Context(), {})
  let calls = 0
  const off = service.onConfigChange(() => { calls += 1 })
  service.announce('config')
  service.announce('settings-write')
  service.announce('component-mounted')
  assert.equal(calls, 2, 'both configuration paths notify, unrelated reasons do not')
  off()
  service.announce('config')
  assert.equal(calls, 2, 'the disposer removes the listener')
})

// ── Inheritance ──────────────────────────────────────────────────────

console.log('\nglobal / component inheritance')

const baseSnapshot = {
  presetsMode: 'list',
  presets: ['yh-standard'],
  components: bundle.normalizeComponents({}),
}

check('a component inherits the global selection by default', () => {
  const selection = bundle.effectivePresetSelection(baseSnapshot, 'agent-instructions-plus')
  assert.equal(selection.inherited, true)
  assert.deepEqual(selection.presets, ['yh-standard'])
})

check('a component can select its own presets', () => {
  const snapshot = {
    ...baseSnapshot,
    components: bundle.normalizeComponents({
      'agent-instructions-plus': { useGlobalPresets: false, presetsMode: 'list', presets: ['ptc'] },
    }),
  }
  const selection = bundle.effectivePresetSelection(snapshot, 'agent-instructions-plus')
  assert.equal(selection.inherited, false)
  assert.deepEqual(selection.presets, ['ptc'])
})

check('a global component has no preset selection', () => {
  const snapshot = bundle.normalizeComponents({
    'skill-filesystem-plus': { useGlobalPresets: false, presetsMode: 'list', presets: ['ptc'], scanCwd: true },
  })
  assert.deepEqual(Object.keys(snapshot['skill-filesystem-plus']).sort(), ['parentDirs', 'scanCwd', 'scanGlobal', 'scanParents', 'scanProject'])
})

// ── Planner ──────────────────────────────────────────────────────────

console.log('\ntakeover planner')

const [instructions, skills, notifyComponent, browserComponent, sessionCopyComponent] = bundle.COMPONENTS
const intent = (component, active) => ({ component, active, manageable: true })

/** A shipped preset, shaped like `dsh-web-app/presets/standard.patch.yml`. */
function shippedStandard() {
  return {
    id: 'standard',
    name: 'Standard',
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: { __jsExpr: "process.platform === 'win32'" } },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    ],
  }
}

/** Plan one preset the way the engine does. */
function plan({ base, inherited, overridden, intents }) {
  return bundle.planPreset({
    presetId: 'standard',
    rowId: 'preset-standard',
    base,
    inherited,
    overridden,
    intents,
  })
}

const shipped = shippedStandard()
const takeover = plan({
  base: shipped,
  inherited: shipped,
  overridden: false,
  intents: [intent(instructions, true), intent(skills, false)],
})

check('activation disables the built-in row and appends the pipeline row', () => {
  assert.equal(takeover.action, 'write')
  const rows = takeover.next.plugins
  assert.equal(rows.find(row => row.id === 'agent-instructions').disabled, true)
  assert.equal(rows.find(row => row.id === 'skill-filesystem').disabled, undefined)
  assert.deepEqual(rows[rows.length - 1], {
    id: 'dsh-plugins-plus-agent-instructions',
    name: '@sidleo3/dsh-plugins-plus/agent-instructions/preset',
  })
  assert.deepEqual(takeover.activeComponents, ['agent-instructions-plus'])
})

check('preserves !!js markers and untouched rows verbatim', () => {
  const rows = takeover.next.plugins
  assert.deepEqual(rows.find(row => row.id === 'tool-bash').disabled, { __jsExpr: "process.platform === 'win32'" })
  assert.deepEqual(rows.find(row => row.id === 'persona'), { id: 'persona', name: '@deepseek-ai/dsh-persona' })
  assert.deepEqual(rows.find(row => row.id === 'agent-instructions').config, { maxBytes: 65536 })
})

check('carries every other key of the layer', () => {
  assert.equal(takeover.next.id, 'standard')
  assert.equal(takeover.next.name, 'Standard')
})

check('is idempotent: a second pass writes nothing', () => {
  const again = plan({
    base: takeover.next,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, true), intent(skills, false)],
  })
  assert.equal(again.action, 'none')
})

check('deactivation restores the shipped composition exactly', () => {
  const restored = plan({
    base: takeover.next,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, false), intent(skills, false)],
  })
  assert.equal(restored.action, 'write', 'the override must be rewritten so the editor can drop it')
  assert.deepEqual(restored.next, shipped, 'the rewritten config must equal the shipped layer, byte for byte')
})

check('deactivation leaves no `disabled: false` behind', () => {
  const restored = plan({
    base: takeover.next,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, false), intent(skills, false)],
  })
  assert.equal(Object.hasOwn(restored.next.plugins.find(row => row.id === 'agent-instructions'), 'disabled'), false)
})

check('a shipped `disabled` gate is restored, not dropped', () => {
  const inherited = {
    ...shipped,
    plugins: shipped.plugins.map(row =>
      row.id === 'agent-instructions' ? { ...row, disabled: { __jsExpr: 'false' } } : row,
    ),
  }
  // The gate is ours only while our own pipeline row is present.
  const ownRow = { id: 'dsh-plugins-plus-agent-instructions', name: '@sidleo3/dsh-plugins-plus/agent-instructions/preset' }
  const restored = plan({
    base: {
      ...inherited,
      plugins: [
        ...inherited.plugins.map(row => (row.id === 'agent-instructions' ? { ...row, disabled: true } : row)),
        ownRow,
      ],
    },
    inherited,
    overridden: true,
    intents: [intent(instructions, false), intent(skills, false)],
  })
  assert.deepEqual(restored.next.plugins.find(row => row.id === 'agent-instructions').disabled, { __jsExpr: 'false' })
  assert.equal(restored.next.plugins.some(row => row.id === ownRow.id), false)
})

check('both components share one composition', () => {
  const both = plan({
    base: shipped,
    inherited: shipped,
    overridden: false,
    intents: [intent(instructions, true), intent(skills, true)],
  })
  const ids = both.next.plugins.map(row => row.id)
  assert.equal(both.next.plugins.find(row => row.id === 'agent-instructions').disabled, true)
  // The skill component is global: it contributes no preset row at all.
  assert.equal(both.next.plugins.find(row => row.id === 'skill-filesystem').disabled, undefined)
  assert.deepEqual(ids.filter(id => id.startsWith('dsh-plugins-plus-')), ['dsh-plugins-plus-agent-instructions'])
  assert.deepEqual(both.activeComponents, ['agent-instructions-plus'])
  const shrunk = plan({
    base: both.next,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, false), intent(skills, true)],
  })
  assert.equal(shrunk.next.plugins.some(row => row.id === 'dsh-plugins-plus-agent-instructions'), false)
  assert.equal(shrunk.next.plugins.find(row => row.id === 'agent-instructions').disabled, undefined)
  assert.equal(shrunk.next.plugins.some(row => row.id === 'dsh-plugins-plus-skill-filesystem'), false)
  assert.equal(shrunk.next.plugins.find(row => row.id === 'skill-filesystem').disabled, undefined)
})

check('keeps a foreign row and a foreign tweak an override added', () => {
  const foreign = {
    ...shipped,
    plugins: [
      ...shipped.plugins.map(row => (row.id === 'persona' ? { ...row, config: { prefix: 'custom' } } : row)),
      { id: 'other-plugin', name: '@acme/other-plugin' },
    ],
  }
  const planned = plan({
    base: foreign,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, true)],
  })
  assert.deepEqual(planned.next.plugins.find(row => row.id === 'persona').config, { prefix: 'custom' })
  assert.deepEqual(planned.next.plugins.find(row => row.id === 'other-plugin'), {
    id: 'other-plugin',
    name: '@acme/other-plugin',
  })
  assert.equal(planned.next.plugins.find(row => row.id === 'agent-instructions').disabled, true)
})

check('follows an upstream row change instead of a stale copy', () => {
  const stale = { ...shipped, plugins: shipped.plugins.map(row => ({ ...row })) }
  const upstream = {
    ...shipped,
    plugins: [
      ...shipped.plugins,
      { id: 'tool-new', name: '@deepseek-ai/dsh-tool-new' },
    ],
  }
  const planned = plan({
    base: stale,
    inherited: upstream,
    overridden: true,
    intents: [intent(instructions, true)],
  })
  assert.equal(
    planned.next.plugins.some(row => row.id === 'tool-new'),
    true,
    'a row the shipped layer gained must reach the preset',
  )
})

check('rewrites an earlier release\'s pipeline row instead of duplicating it', () => {
  const legacy = {
    ...shipped,
    plugins: [
      ...shipped.plugins.map(row => (row.id === 'skill-filesystem' ? { ...row, disabled: true } : row)),
      { id: 'skill-filesystem-plus-pipeline', name: '@sidleo3/skill-filesystem-plus/preset' },
    ],
  }
  const planned = plan({
    base: legacy,
    inherited: shipped,
    overridden: true,
    intents: [intent(skills, true), intent(instructions, false)],
  })
  const ids = planned.next.plugins.map(row => row.id)
  assert.deepEqual(ids.filter(id => id.includes('pipeline') || id.startsWith('dsh-plugins-plus-')), [])
  assert.equal(planned.next.plugins.find(row => row.id === 'skill-filesystem').disabled, undefined)
})

check('a global component contributes no preset row', () => {
  const planned = plan({
    base: shipped,
    inherited: shipped,
    overridden: false,
    intents: [intent(skills, true)],
  })
  const rows = planned.next.plugins
  assert.equal(rows.find(row => row.id === 'skill-filesystem').disabled, undefined)
  assert.equal(rows.some(row => row.id?.startsWith('dsh-plugins-plus-')), false)
  assert.deepEqual(planned.activeComponents, [])
  assert.equal(planned.action, 'none')
})

check('the three merged feature components contribute no preset row', () => {
  const planned = plan({
    base: shipped,
    inherited: shipped,
    overridden: false,
    intents: [
      intent(instructions, true),
      intent(skills, true),
      intent(notifyComponent, true),
      intent(browserComponent, true),
      intent(sessionCopyComponent, true),
    ],
  })
  const rows = planned.next.plugins
  assert.equal(rows.find(row => row.id === 'agent-instructions').disabled, true)
  assert.equal(rows.find(row => row.id === 'skill-filesystem').disabled, undefined)
  assert.deepEqual(planned.activeComponents, ['agent-instructions-plus'])
  assert.deepEqual(
    rows.filter(row => row.id?.startsWith('dsh-plugins-plus-')).map(row => row.id),
    ['dsh-plugins-plus-agent-instructions'],
  )
})

check('cleans up a preset row an earlier release inserted for the global component', () => {
  const legacy = {
    ...shipped,
    plugins: [
      ...shipped.plugins.map(row => (row.id === 'skill-filesystem' ? { ...row, disabled: true } : row)),
      { id: 'dsh-plugins-plus-skill-filesystem', name: '@sidleo3/dsh-plugins-plus/skill-filesystem/preset' },
    ],
  }
  const planned = plan({
    base: legacy,
    inherited: shipped,
    overridden: true,
    intents: [intent(skills, true)],
  })
  assert.equal(planned.next.plugins.some(row => row.id === 'dsh-plugins-plus-skill-filesystem'), false)
  assert.equal(planned.next.plugins.find(row => row.id === 'skill-filesystem').disabled, undefined)
  assert.deepEqual(planned.next, shipped)
})

check('reports a preset without the built-in row as not applicable', () => {
  const minimal = { id: 'minimal', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] }
  const planned = plan({
    base: minimal,
    inherited: minimal,
    overridden: false,
    intents: [intent(instructions, true), intent(skills, true)],
  })
  assert.deepEqual(planned.activeComponents, [])
  assert.equal(planned.action, 'none')
  assert.match(planned.problems.join(' '), /不含 agent-instructions 行/)
})

check('leaves rows alone while a component has never mounted', () => {
  const unmanaged = plan({
    base: takeover.next,
    inherited: shipped,
    overridden: true,
    intents: [
      { component: skills, active: false, manageable: false },
      { component: instructions, active: false, manageable: false },
    ],
  })
  assert.equal(unmanaged.action, 'none', 'an unmanaged pass must not touch the composition')
  assert.deepEqual(unmanaged.next, takeover.next)
})

await checkAsync('a pure global feature does not trigger preset rewrites', async () => {
  // The user removed a shipped row from this preset. Mounting a feature that
  // owns no preset row (notify/browser/file-copy) must not run mergeRows and
  // silently add that row back.
  const custom = { ...shipped, plugins: shipped.plugins.filter(row => row.id !== 'tool-bash') }
  const compositions = [{
    presetId: 'standard',
    rowId: 'preset-standard',
    inherited: shipped,
    override: custom,
    overridden: true,
    base: custom,
    rows: bundle.rowsOf(custom),
    inheritedRows: bundle.rowsOf(shipped),
  }]
  let edits = 0
  const engine = {
    editor: {
      configuration: () => [],
      edit: async () => { edits += 1; return custom },
    },
    components: bundle.COMPONENTS,
    mounted: () => new Set(['notify-plus']),
    everMounted: () => new Set(['notify-plus']),
    selection: () => ({ mode: 'none', presets: [] }),
  }
  const report = await bundle.reconcile(engine, compositions, 'smoke')
  assert.equal(edits, 0, 'a notification-only mount must not edit presets')
  assert.equal(report.written, 0)
  assert.equal(report.entries[0]?.action, 'none')
})

await checkAsync('repairs a broken preset that carries an earlier release\'s pipeline row', () => {
  // The shape that made a user's own preset unusable: the preset still names
  // the discontinued standalone package, which is gone from the profile, so the
  // row can never start and the registry reports the whole preset as broken.
  // Skipping every broken preset left that row in place forever.
  const stale = {
    id: 'yh-standard',
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', disabled: true },
      { id: 'skill-filesystem-plus-pipeline', name: '@sidleo3/skill-filesystem-plus/preset' },
      { id: 'agent-instructions-plus-pipeline', name: '@sidleo3/agent-instructions-plus/preset' },
    ],
  }
  const shippedPreset = {
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona' },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    ],
  }
  const compositions = [
    {
      presetId: 'yh-standard',
      rowId: 'preset-yh-standard',
      broken: 'skill-filesystem-plus-pipeline (@sidleo3/skill-filesystem-plus/preset): never started',
      inherited: shippedPreset,
      override: stale,
      overridden: true,
      base: stale,
      rows: bundle.rowsOf(stale),
      inheritedRows: [],
    },
  ]
  const written = []
  const owned = deps => ({
    // The editor hands `change` the values it just read and persists what comes
    // back, so the stub replays that contract instead of echoing the plan.
    editor: {
      configuration: () => [],
      edit: async (_rowId, change) => {
        written.push(await change(stale, shippedPreset))
      },
    },
    components: bundle.COMPONENTS,
    // Both components are mounted (the state after enabling them in Settings):
    // a component this process never mounted is deliberately left alone, so it
    // would not be allowed to clean up its own stale row here.
    mounted: () => new Set(['skill-filesystem-plus', 'agent-instructions-plus']),
    everMounted: () => new Set(['skill-filesystem-plus', 'agent-instructions-plus']),
    selection: () => ({ mode: 'list', presets: ['yh-standard'] }),
    ...deps,
  })
  return bundle.reconcile(owned({}), compositions, 'smoke').then(report => {
    const entry = report.entries.find(item => item.presetId === 'yh-standard')
    assert.ok(entry, 'the broken preset must still be planned')
    assert.equal(entry.action, 'write', 'the stale row has to be rewritten')
    assert.equal(written.length, 1, 'the repaired composition has to be persisted')
    const ids = written[0].plugins.map(row => row.id)
    assert.ok(!ids.includes('skill-filesystem-plus-pipeline'), 'the discontinued row must be gone')
    assert.ok(!ids.includes('agent-instructions-plus-pipeline'), 'the discontinued row must be gone')
    assert.ok(!ids.includes('dsh-plugins-plus-skill-filesystem'), 'the global component must not gain a preset row')
    assert.equal(written[0].plugins.find(row => row.id === 'skill-filesystem').disabled, undefined, 'the built-in row must be usable again')
  })
})

await checkAsync('still skips a broken preset this bundle owns nothing in', () => {
  const foreign = { id: 'foreign', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] }
  const compositions = [
    {
      presetId: 'foreign',
      rowId: 'preset-foreign',
      broken: 'some-other-plugin: never started',
      inherited: {},
      override: foreign,
      overridden: true,
      base: foreign,
      rows: bundle.rowsOf(foreign),
      inheritedRows: [],
    },
  ]
  const engine = {
    editor: { configuration: () => [], edit: async () => { throw new Error('must not write'); } },
    components: bundle.COMPONENTS,
    mounted: () => new Set(['skill-filesystem-plus']),
    everMounted: () => new Set(['skill-filesystem-plus']),
    selection: () => ({ mode: 'all', presets: [] }),
  }
  return bundle.reconcile(engine, compositions, 'smoke').then(report => {
    assert.equal(report.entries.length, 0, 'a foreign broken preset stays untouched')
  })
})

check('mergeRows is a no-op when the layers agree', () => {
  assert.deepEqual(bundle.mergeRows(shipped.plugins, shipped.plugins, bundle.COMPONENTS), shipped.plugins)
})

// ── Legacy migration ─────────────────────────────────────────────────

console.log('\nlegacy migration')

check('imports the standalone plugins\' settings files', () => {
  writeFileSync(
    join(scratch, 'dsh-skill-filesystem-plus.json'),
    JSON.stringify({ scanParents: true, scanProject: false, parentDirs: [{ name: '.dsh' }, { name: '.pi' }] }),
  )
  writeFileSync(
    join(scratch, 'dsh-instruction-scan.json'),
    JSON.stringify({ scanParents: true, scanProject: false, maxBytes: 32768, dshHome: '~/.dsh' }),
  )
  mkdirSync(join(scratch, 'browser-plus'), { recursive: true })
  writeFileSync(
    join(scratch, 'browser-plus', 'settings.json'),
    JSON.stringify({
      browser: 'chrome',
      profile: 'Profile 1',
      scope: 'allowlist',
      domains: ['.example.com'],
      autoInject: false,
      refreshSeconds: 120,
      cdpPort: 9222,
    }),
  )
  const files = bundle.readLegacyConfigs()
  const skills = files.find(file => file.componentId === 'skill-filesystem-plus')
  assert.deepEqual(skills.values.parentDirs, [{ name: '.dsh' }, { name: '.pi' }])
  const instructions = files.find(file => file.componentId === 'agent-instructions-plus')
  assert.equal(instructions.values.maxBytes, 32768)
  const browser = files.find(file => file.componentId === 'browser-cookie-plus')
  assert.equal(browser.path, join(scratch, 'browser-plus', 'settings.json'))
  assert.equal(browser.values.browser, 'chrome')
  assert.deepEqual(browser.values.domains, ['.example.com'])
  assert.equal(browser.values.autoInject, false)
})

check('seeds only the fields the profile does not declare', () => {
  const compositions = [
    {
      presetId: 'yh-standard',
      rowId: 'preset-yh-standard',
      isDefault: true,
      inherited: {},
      override: {},
      overridden: false,
      base: {},
      rows: [{ id: 'skill-filesystem-plus-pipeline', name: '@sidleo3/skill-filesystem-plus/preset' }],
      inheritedRows: [{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' }],
      entry: { options: { id: 'preset-yh-standard', name: bundle.PRESET_MODULE } },
    },
  ]
  const seed = bundle.buildMigrationSeed({
    currentOverride: { components: { 'skill-filesystem-plus': { scanCwd: false } } },
    compositions,
    components: bundle.COMPONENTS,
  })
  assert.equal(seed.components['skill-filesystem-plus'].scanCwd, undefined, 'an explicit value must not be overwritten')
  assert.deepEqual(seed.components['skill-filesystem-plus'].parentDirs, [{ name: '.dsh' }, { name: '.pi' }])
  assert.equal(seed.adoptedPresets, undefined, 'a global component has no preset selection to adopt')
  assert.equal(seed.components['skill-filesystem-plus'].presets, undefined)
  assert.equal(seed.components['browser-cookie-plus'].browser, 'chrome', 'old browser-plus settings are imported')
  assert.equal(seed.components['browser-cookie-plus'].refreshSeconds, 120)
  assert.ok(seed.readFiles.includes(join(scratch, 'browser-plus', 'settings.json')))
})

check('does not overwrite a browser setting the profile already declares', () => {
  const seed = bundle.buildMigrationSeed({
    currentOverride: {
      components: {
        'browser-cookie-plus': { browser: 'edge', domains: ['already.example'] },
      },
    },
    compositions: [],
    components: bundle.COMPONENTS,
  })
  const browser = seed.components['browser-cookie-plus']
  assert.equal(browser.browser, undefined, 'explicit browser must be preserved')
  assert.equal(browser.domains, undefined, 'explicit domains must be preserved')
  assert.equal(browser.scope, 'allowlist', 'missing fields still import')
  assert.equal(browser.refreshSeconds, 120)
  const merged = bundle.mergeMigrationComponents(
    { 'browser-cookie-plus': { refreshSeconds: 30, autoInject: true } },
    [{ 'browser-cookie-plus': { browser: 'chrome', autoInject: false } }],
  )
  assert.deepEqual(merged['browser-cookie-plus'], {
    refreshSeconds: 30,
    autoInject: true,
    browser: 'chrome',
  }, 'merging a seed must keep existing profile fields, including an explicit value that raced the edit')
})

check('browser settings use their own import marker after the older migration already ran', () => {
  const oldStamp = '2026-01-01T00:00:00.000Z'
  const browserSeed = bundle.buildMigrationSeed({
    currentOverride: { legacyImport: oldStamp },
    compositions: [],
    components: bundle.COMPONENTS,
    onlyComponentIds: ['browser-cookie-plus'],
    markerField: 'legacyBrowserImport',
  })
  assert.deepEqual(Object.keys(browserSeed.components), ['browser-cookie-plus'])
  assert.equal(browserSeed.components['browser-cookie-plus'].browser, 'chrome')
  const recorded = bundle.buildMigrationSeed({
    currentOverride: { legacyImport: oldStamp, legacyBrowserImport: oldStamp },
    compositions: [],
    components: bundle.COMPONENTS,
    onlyComponentIds: ['browser-cookie-plus'],
    markerField: 'legacyBrowserImport',
  })
  assert.equal(recorded.components, undefined, 'a recorded browser import must not run again')
  const generalSeed = bundle.buildMigrationSeed({
    currentOverride: { legacyImport: oldStamp, legacyBrowserImport: oldStamp },
    compositions: [],
    components: bundle.COMPONENTS,
    onlyComponentIds: ['agent-instructions-plus', 'skill-filesystem-plus'],
  })
  assert.equal(generalSeed.components, undefined)
})

check('does not adopt a takeover the user already re-selected', () => {
  const compositions = [
    {
      presetId: 'yh-standard',
      rowId: 'preset-yh-standard',
      isDefault: true,
      inherited: {},
      override: {},
      overridden: false,
      base: {},
      rows: [{ id: 'skill-filesystem-plus-pipeline', name: '@sidleo3/skill-filesystem-plus/preset' }],
      inheritedRows: [],
      entry: { options: { id: 'preset-yh-standard', name: bundle.PRESET_MODULE } },
    },
  ]
  const seed = bundle.buildMigrationSeed({
    currentOverride: { presetsMode: 'all', presets: [] },
    compositions,
    components: bundle.COMPONENTS,
  })
  assert.equal(seed.adoptedPresets, undefined)
})

check('records the import instead of touching the shared legacy files', () => {
  const timestamp = '2026-09-25T00:00:00.000Z'
  const repeat = bundle.buildMigrationSeed({
    currentOverride: { legacyImport: timestamp },
    compositions: [],
    components: bundle.COMPONENTS,
  })
  assert.equal(repeat.components, undefined, 'a recorded import must not run again')
  assert.deepEqual(repeat.notes, [])
  assert.equal(
    bundle.listLegacyFiles().some(path => path.endsWith('dsh-skill-filesystem-plus.json')),
    true,
    'the legacy file must still be there for other profiles',
  )
  assert.equal(
    readdirSync(scratch).some(name => name.includes('.migrated-')),
    false,
    'the import must never rename a file in the shared DSH home',
  )
})

// ── Client bundle ────────────────────────────────────────────────────

console.log('\nclient bundle')

/**
 * Load the browser half the way the DSH client module system does: a plain
 * script that registers a CJS factory on `window.__ModuleLoader__`, with
 * platform modules coming from the module table. `react` is the real library
 * when it is installed, so the page can also be rendered.
 */
async function loadClientBundle(react) {
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition
      },
    },
  }
  await import('../lib/client.js')
  assert.ok(captured, 'the bundle must register itself with __ModuleLoader__')
  assert.equal(captured.id, '@sidleo3/dsh-plugins-plus')
  const platform = react ?? {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: factory => factory(),
    useCallback: callback => callback,
    Fragment: 'Fragment',
  }
  return captured.factory(name => {
    if (name === 'react') return platform
    if (name === 'react/jsx-runtime') return platform
    throw new Error(`unexpected platform module request: ${name}`)
  })
}

const registeredPages = new Map()
const clientRegistry = []
const clientContext = {
  get(name) {
    if (name === 'slots') {
      return {
        inject(key, callback) {
          clientRegistry.push(key)
          callback()
        },
        register(definition, component) {
          const label = `${definition.name}:${definition.key ?? definition.id ?? ''}`
          clientRegistry.push(label)
          registeredPages.set(label, component)
          return () => {}
        },
      }
    }
    if (name === 'configForms') {
      return {
        get() {
          return {
            getSnapshot: () => ({
              status: 'ready',
              writable: true,
              revision: 1,
              base: {},
              user: {},
              value: {
                presetsMode: 'list',
                presets: ['standard'],
                legacyImport: '',
                components: {
                  'agent-instructions-plus': {
                    useGlobalPresets: true,
                    presetsMode: 'list',
                    presets: [],
                    scanCwd: true,
                    scanProject: false,
                    scanParents: true,
                    scanGlobal: true,
                    instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
                    localInstructionFileCandidates: ['AGENTS.local.md'],
                    projectRootMarkers: ['.git'],
                    dshHome: '~/.dsh',
                    maxBytes: 65536,
                    maxSourceBytes: 1048576,
                  },
                  'skill-filesystem-plus': {
                    useGlobalPresets: true,
                    presetsMode: 'list',
                    presets: [],
                    scanCwd: true,
                    scanProject: true,
                    scanParents: false,
                    scanGlobal: true,
                    parentDirs: [{ name: '.dsh' }, { name: '.agents' }],
                  },
                  'notify-plus': {},
                  'browser-cookie-plus': {
                    browser: 'auto',
                    profile: '',
                    scope: 'all',
                    domains: [],
                    autoInject: true,
                    autoBridge: true,
                    includeSessionCookies: true,
                    cdpPort: 0,
                    userDataDir: '',
                    reloadAfterInject: true,
                    refreshSeconds: 60,
                  },
                  'session-file-copy-plus': {},
                },
              },
            }),
            subscribe: () => () => {},
            mutate: async () => true,
            set: async () => true,
            unset: async () => true,
          }
        },
      }
    }
    if (name === 'locale') {
      return { register: () => () => {}, bind: () => key => key, subscribe: () => () => {} }
    }
    return undefined
  },
}

const client = await loadClientBundle((await import('react')).default)

check('registers a Settings section and both Plugins-page surfaces', () => {
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual(client.inject, ['slots', 'remote'])
  client.apply(clientContext)
  assert.ok(clientRegistry.includes('settings.section'), 'missing the Settings section')
  assert.ok(
    clientRegistry.includes('settings.section:browser-cookie-plus'),
    'missing the browser cookie settings section',
  )
  assert.ok(
    clientRegistry.includes('plugins.bundle.config:@sidleo3/dsh-plugins-plus'),
    'missing the bundle configuration page',
  )
  for (const rowId of [
    'dsh-plugins-plus',
    'agent-instructions-plus',
    'skill-filesystem-plus',
    'notify-plus',
    'browser-cookie-plus',
    'session-file-copy-plus',
  ]) {
    assert.ok(
      clientRegistry.includes(`plugins.row.config:@sidleo3/dsh-plugins-plus#${rowId}`),
      `missing the configuration page for row ${rowId}`,
    )
  }
  assert.equal(registeredPages.size, 9)
})

// The dark buttons are background `label-primary` with `bg-layer-3` text; the
// generic hover rule paints the text `label-primary` too, which erases it. The
// fix only holds while the solid-button rule comes after that one.
check('the solid button keeps its contrast colour while hovered', () => {
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const generic = bundle.indexOf('.dppBtn:hover:not(:disabled){')
  const solid = bundle.indexOf('.dppBtnPrimary:hover:not(:disabled){')
  assert.ok(generic >= 0, 'the generic hover rule is gone')
  assert.ok(solid >= 0, 'the solid button lost its hover rule')
  assert.ok(solid > generic, 'the solid-button hover rule must come after the generic one')
  const declarations = bundle.slice(solid, bundle.indexOf('}', solid))
  assert.ok(
    declarations.includes('color:var(--dsw-alias-bg-layer-3)'),
    'the hovered solid button must keep the layer colour as its text',
  )
})

// Async checks: each surface is rendered server-side with the real React and
// the values a live host would hand over, which catches a render-time crash
// (and a silently empty panel) that a registration-only test would miss.
const React = (await import('react')).default
const { renderToStaticMarkup } = await import('react-dom/server')

/** Render one registered slot component and assert what must be visible. */
function checkRender(name, key, expected) {
  try {
    const component = registeredPages.get(key)
    assert.ok(component, `no component registered for ${key}`)
    const markup = renderToStaticMarkup(React.createElement(component))
    for (const text of expected) {
      assert.ok(markup.includes(text), `the rendered page is missing "${text}"`)
    }
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error.message}`)
  }
}

checkRender('renders the Settings section with all component cards', 'settings.section:dsh-plugins-plus', [
  '全局配置',
  'agent-instructions-plus',
  'skill-filesystem-plus',
  'notify-plus',
  'browser-cookie-plus',
  'session-file-copy-plus',
  '系统通知',
  '浏览器 Cookie 同步',
  '会话文件复制',
  // Host data (the preset roster) arrives from the status route after mount,
  // so a first render must stand on its own: the global card, the mode picker
  // and the action buttons are all local.
  '仅勾选的预设',
  '所有预设',
  '不接管',
  '保存全局配置',
  '立即应用',
  '正在读取预设状态',
  '运行日志',
])

checkRender(
  'renders the skill component page',
  'plugins.row.config:@sidleo3/dsh-plugins-plus#skill-filesystem-plus',
  ['全局生效', '上级目录名', '保存', '恢复默认'],
)

checkRender(
  'renders the instruction component page',
  'plugins.row.config:@sidleo3/dsh-plugins-plus#agent-instructions-plus',
  ['指令文件名', '项目根标记', 'maxBytes'],
)

checkRender(
  'renders the browser cookie settings section from the core configuration form',
  'settings.section:browser-cookie-plus',
  ['浏览器 Cookie 同步', '桥接状态', 'Cookie 来源', '共享范围', 'CDP 调试端口', '立即同步并注入', '安全提示'],
)

checkRender(
  'renders the browser cookie component row page',
  'plugins.row.config:@sidleo3/dsh-plugins-plus#browser-cookie-plus',
  ['Cookie 来源', '共享范围', '保存设置'],
)

checkRender(
  'renders the notification component card without editable parameters',
  'plugins.row.config:@sidleo3/dsh-plugins-plus#notify-plus',
  ['notify-plus', '此组件没有可配置参数', '未启用'],
)

check('browser settings patch keeps the advanced fields the user edited', () => {
  const value = client.buildBrowserSettingsPatch({
    browser: 'auto',
    profile: '',
    scope: 'all',
    domainsText: '',
    includeSessionCookies: true,
    autoInject: true,
    autoBridge: true,
    reloadAfterInject: true,
    refreshSeconds: '60',
    cdpPort: '9222',
    userDataDir: '/tmp/ud',
  })
  assert.equal(value.cdpPort, 9222)
  assert.equal(value.userDataDir, '/tmp/ud')
  assert.equal(value.autoBridge, true)
})

// The scan-root preview and the run log used to sit on the configuration page;
// both are gone — the log is a link to the Host route, so the page stays
// configuration only.
check('keeps the run log off the page, behind its opener', () => {
  const section = renderToStaticMarkup(
    React.createElement(registeredPages.get('settings.section:dsh-plugins-plus')),
  )
  assert.ok(!section.includes('扫描根预览'), 'the scan-root preview is back on the page')
  assert.ok(!section.includes('dppPre'), 'the run log is rendered on the page again')
  assert.ok(section.includes('运行日志'), 'the page must offer the log opener')
  // The Desktop shell denies window.open for anything but https, so a link with
  // target="_blank" to this route would be dropped without a trace; the opener
  // must stay a button that renders the log in an overlay.
  assert.ok(!section.includes('target="_blank"'), 'the log opener must not rely on a popup')
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(bundle.includes('dppOverlay'), 'the log overlay is gone')
  // The bundler re-quotes literals, so match either spelling.
  assert.ok(/apiText\(["']\/log["']\)/.test(bundle), 'the page must read the Host log route')
})

// `⌃` and `⌄` are different glyphs (own weight, own baseline), so an expanded
// card never mirrored a collapsed one. One chevron, rotated in the open state.
check('expand and collapse share one chevron glyph', () => {
  const section = renderToStaticMarkup(
    React.createElement(registeredPages.get('settings.section:dsh-plugins-plus')),
  )
  assert.ok(!section.includes('⌃') && !section.includes('⌄'), 'the text arrowheads are back')
  assert.ok(
    section.includes('class="dppChevron dppChevronOpen"'),
    'the open card must mark its chevron as open',
  )
  assert.ok(
    (section.match(/class="dppChevron"/g) ?? []).length >= 2,
    'the collapsed cards must render the same chevron, unrotated',
  )
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(
    bundle.includes('.dppChevronOpen{transform:rotate(180deg)}'),
    'the open state must be the same glyph rotated, not a second drawing',
  )
})

await checkAsync('client features mount and unmount with their component rows', async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const notifications = []
  class FakeNotification {
    static permission = 'granted'
    constructor(title, options) {
      this.title = title
      this.body = options.body
      this.onclick = null
      this.closed = false
      notifications.push(this)
    }
    close() {
      this.closed = true
    }
  }
  const docListeners = new Map()
  let pageHasFocus = false
  let mainSessionId = 'session-42'
  globalThis.document = {
    hasFocus: () => pageHasFocus,
    baseURI: 'http://127.0.0.1/',
    head: { appendChild() {} },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, setAttribute() {}, textContent: '' }),
    addEventListener(name, fn) {
      docListeners.set(name, fn)
    },
    removeEventListener(name) {
      docListeners.delete(name)
    },
  }
  globalThis.Notification = FakeNotification
  globalThis.dshDesktop = {}

  let statusComponents = [
    { id: 'notify-plus', mounted: true },
    { id: 'session-file-copy-plus', mounted: true },
  ]
  globalThis.fetch = async url => {
    assert.equal(url, '/api/dsh-plugins-plus/status')
    return { ok: true, status: 200, json: async () => ({ ok: true, components: statusComponents }) }
  }

  const remoteHandlers = []
  const effects = []
  const opened = []
  const sockets = []
  const menus = []
  const slotRegisters = []
  const disposed = []
  const openedSessions = []
  const featureSlots = {
    inject(_key, callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposed.push(`inject:${_key}`)
      return () => {
        disposed.push(`inject:${_key}`)
      }
    },
    register(definition) {
      slotRegisters.push(`${definition.name}:${definition.key ?? definition.id ?? ''}`)
      return () => {
        disposed.push(`slot:${definition.name}`)
      }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'slots') return featureSlots
      if (name === 'remote') {
        return {
          $on(_event, handler) {
            remoteHandlers.push(handler)
            return () => {}
          },
        }
      }
      if (name === 'connection') {
        return {
          openWebSocket(path) {
            opened.push(path)
            const handlers = new Map()
            const socket = {
              closed: false,
              addEventListener(type, fn) {
                handlers.set(type, fn)
              },
              close() {
                socket.closed = true
              },
              emit(type, event) {
                handlers.get(type)?.(event)
              },
            }
            sockets.push(socket)
            return socket
          },
        }
      }
      if (name === 'uiWorkspace') return { openSession: id => openedSessions.push(id) }
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => ({
              byId: { [mainSessionId]: { retainedBy: { mainView: 1 } } },
            }),
          },
        }
      }
      if (name === 'contextMenus') {
        return {
          register(definition) {
            menus.push(definition)
            return () => {
              disposed.push(`menu:${definition.id}`)
            }
          },
          notify() {},
        }
      }
      if (name === 'locale') {
        return {
          register() {
            return () => {
              disposed.push('locale')
            }
          },
          bind() {
            return key => key
          },
        }
      }
      return undefined
    },
    effect(run) {
      const dispose = run()
      effects.push(dispose)
      return dispose
    },
  }

  try {
    client.apply(ctx)
    await sleep(20)
    assert.deepEqual(opened, ['/api/dsh-plugins-plus/notify/socket'])
    assert.equal(sockets.length, 1)
    const socket = sockets[0]
    socket.emit('message', {
      data: JSON.stringify({ title: '会话完成', subtitle: '项目', body: '改完了', sessionId: 'session-42' }),
    })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].title, '会话完成')
    assert.equal(notifications[0].body, '项目\n改完了')
    notifications[0].onclick()
    assert.deepEqual(openedSessions, ['session-42'])

    // Focused on another session: a completion in a different session must
    // still notify; silencing it here would lose the alert because the Host
    // skips mobile push while the desktop page is available.
    pageHasFocus = true
    mainSessionId = 'session-other'
    socket.emit('message', {
      data: JSON.stringify({ title: '会话完成', subtitle: '项目', body: '别的会话结束', sessionId: 'session-42' }),
    })
    assert.equal(notifications.length, 2, 'focus on another session must not silence this session')

    // Focused on the very session the notification belongs to: stay quiet.
    mainSessionId = 'session-42'
    socket.emit('message', {
      data: JSON.stringify({ title: '会话完成', subtitle: '项目', body: '当前会话结束', sessionId: 'session-42' }),
    })
    assert.equal(notifications.length, 2, 'the session already in front must stay quiet')

    // Not focused: the same session notifies again as before.
    pageHasFocus = false
    socket.emit('message', {
      data: JSON.stringify({ title: '会话完成', subtitle: '项目', body: '后台会话结束', sessionId: 'session-42' }),
    })
    assert.equal(notifications.length, 3, 'an unfocused page must still notify')

    const fileMenu = menus.find(menu => menu.id === 'session-file-copy.file')
    assert.ok(fileMenu, 'the file context menu was not registered')
    assert.equal(fileMenu.target, 'file')
    const items = fileMenu.resolve({ sessionId: 's', path: '/tmp/a.txt' }, { aborted: false })
    assert.equal(items.length, 1)
    assert.equal(items[0].label, 'menu.copy')
    assert.equal(fileMenu.resolve({ sessionId: 's', path: '/tmp/a.txt', hostId: 'remote-1' }, { aborted: false }).length, 0,
      'a file on a remote execution host cannot be copied to the Host clipboard')
    assert.ok(slotRegisters.includes('deliverables.file.actions:session-file-copy'))

    statusComponents = [
      { id: 'notify-plus', mounted: false },
      { id: 'session-file-copy-plus', mounted: false },
    ]
    remoteHandlers[0]()
    await sleep(20)
    assert.equal(socket.closed, true, 'the notification socket stays open after disabling the component')
    assert.ok(disposed.includes('menu:session-file-copy.file'), 'the file context menu was not withdrawn')
    assert.ok(disposed.includes('slot:deliverables.file.actions'), 'the delivered-file action was not withdrawn')
    assert.ok(!docListeners.has('pointerdown'), 'notification document listeners were not removed')
  } finally {
    for (const dispose of effects) {
      try {
        dispose?.()
      } catch {}
    }
    delete globalThis.document
    delete globalThis.Notification
    delete globalThis.fetch
    delete globalThis.dshDesktop
  }
})

// ── Published imports ────────────────────────────────────────────────

console.log('\nmanifest coverage of built imports')

/** @returns the package name one bare specifier resolves through. */
function packageOf(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * Bare specifiers the built halves really import — every `lib/*.js`, host,
 * preset and browser alike. `import type` is erased before bundling, so the
 * answer is read off the product, never off `tsdown.config.ts`: a table entry
 * the manifest never named is exactly how both preset rows silently stopped
 * starting, because a `link:`-installed copy only gets a `@deepseek-ai/dsh-*`
 * specifier handed to the DSH installation when `peerDependencies` names it
 * (AGENTS.md pitfall 20).
 *
 * The browser half's platform seed is not an exemption: `require` in
 * `lib/client.js` is answered by the loader's seed, and the seed carries
 * `react-dom` and `react/jsx-runtime` beside `react` — if one of them ever
 * reaches the product it must be declared like any other import, so this check
 * deliberately stays strict rather than whitelisting seeded specifiers.
 *
 * `readdirSync` does not recurse: `lib/` is flat today, and a future nested
 * output (`lib/chunks/`) would have to be walked here to stay covered.
 * @returns specifier, its package, and the product file that imports them.
 */
function builtImports() {
  const found = []
  for (const name of readdirSync(new URL('../lib', import.meta.url))) {
    if (!name.endsWith('.js')) continue
    const code = readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
    for (const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
      const specifier = match[1]
      // Relative paths and URL-like specifiers (`node:`, `file:`, `data:`,
      // `http:`) are not package names; the quoted argument of a side-effect
      // `import "pkg"` is, which is why the alternation above names it too.
      if (specifier.startsWith('.') || specifier.startsWith('/')) continue
      if (/^[a-z][a-z0-9+.-]*:/.test(specifier)) continue
      found.push({ specifier, package: packageOf(specifier), file: `lib/${name}` })
    }
  }
  return found
}

check('every built import is a declared dependency', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ])
  const imports = builtImports()
  assert.ok(imports.length > 0, 'no built import was scanned — the check is reading the wrong files')
  const missing = [...new Set(
    imports
      .filter(item => !declared.has(item.package))
      .map(item => `${item.specifier} (${item.file})`),
  )]
  assert.deepEqual(
    missing,
    [],
    'a built import the manifest does not name cannot resolve for a link: install (pitfall 20)',
  )
})

// ── First-party semantics ────────────────────────────────────────────

console.log('\nfirst-party semantics')

const aiPreset = await import('../lib/agent-instructions-preset.js')
const skillPreset = await import('../lib/skill-filesystem-preset.js')

/** Minimal instruction-scan settings for the order check. */
const scanConfig = {
  scanCwd: true,
  scanProject: true,
  scanParents: false,
  scanGlobal: true,
  instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
  localInstructionFileCandidates: ['AGENTS.local.md'],
  projectRootMarkers: ['.git'],
  dshHome: '~/.dsh',
  agentsHome: '~/.agents',
  maxBytes: 65536,
  maxSourceBytes: 1048576,
}

check('instruction layers are ordered broadest → most specific', () => {
  const dirs = aiPreset.scanDirectories(scanConfig, '/tmp/dsh-plugins-plus-smoke-workspace')
  assert.equal(dirs[0]?.scope, 'user-global', 'the DSH home must render first')
  assert.equal(dirs[1]?.scope, 'agents-global', 'the agents home renders second')
  assert.equal(dirs.at(-1)?.source, 'cwd', 'the cwd must render last so a budget cut keeps it')
})

await checkAsync('global homes honor the configurable candidate list', async () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-plus-home-'))
  const agentsHome = mkdtempSync(join(tmpdir(), 'dsh-plus-agents-'))
  writeFileSync(join(dshHome, 'AGENTS.md'), 'DSH HOME AGENTS')
  writeFileSync(join(dshHome, 'CLAUDE.md'), 'DSH HOME CLAUDE')
  writeFileSync(join(agentsHome, 'AGENTS.md'), 'AGENTS HOME AGENTS')
  const loaded = await aiPreset.loadBaselineInstructionSet({
    ...scanConfig,
    scanCwd: false,
    scanProject: false,
    scanParents: false,
    dshHome,
    agentsHome,
  }, dshHome)
  assert.ok(loaded !== undefined, 'the global layers must load something')
  for (const content of ['DSH HOME AGENTS', 'DSH HOME CLAUDE', 'AGENTS HOME AGENTS']) {
    assert.ok(loaded.rendered.text.includes(content), `the baseline must include ${content}`)
  }
  const scopes = loaded.included.map(file => file.scope)
  assert.deepEqual(scopes, ['user-global', 'user-global', 'agents-global'])
  assert.ok(loaded.rendered.text.includes(`${dshHome}/CLAUDE.md`), 'a global candidate keeps its own display name')
})

await checkAsync('skill roots follow the layered rank contract and include the built-in roots as a fallback', async () => {
  const fs = {
    async resolve(path) { return path },
    async stat(path) { return path === '/tmp/dsh-plugins-plus-smoke-proj/.git' ? {} : undefined },
    async readText() { return '' },
    async listDir() { return [] },
  }
  const compute = parentDirs => skillPreset.computeRoots(
    { scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true, parentDirs },
    '/tmp/dsh-plugins-plus-smoke-proj/sub',
    { fs, home: () => '/tmp/dsh-plugins-plus-smoke-home' },
  )
  const defaults = await compute([{ name: '.dsh' }, { name: '.agents' }])
  assert.deepEqual(defaults.map(root => root.root), [
    '/tmp/dsh-plugins-plus-smoke-proj/sub/.dsh/skills',
    '/tmp/dsh-plugins-plus-smoke-proj/sub/.agents/skills',
    '/tmp/dsh-plugins-plus-smoke-proj/.dsh/skills',
    '/tmp/dsh-plugins-plus-smoke-proj/.agents/skills',
    '/tmp/dsh-plugins-plus-smoke-home/.dsh/skills',
    '/tmp/dsh-plugins-plus-smoke-home/.agents/skills',
  ])
  assert.ok(defaults.filter(root => root.source === 'cwd' || root.source === 'project').every(root => root.rank < 250),
    'project and cwd roots must stay below RUNTIME_RANK 250')
  assert.ok(defaults.filter(root => root.source === 'global').every(root => root.rank >= 400 && root.rank < 600),
    'user-global roots must rank between the runtime and bundled ranks')
  const extra = await compute([{ name: '.dsh' }, { name: '.agents' }, { name: '.pi' }])
  const extraRoots = extra.map(root => root.root)
  assert.ok(extraRoots.includes('/tmp/dsh-plugins-plus-smoke-proj/.pi/skills'), 'a non-standard parent adds the project root')
  assert.ok(extraRoots.includes('/tmp/dsh-plugins-plus-smoke-home/.pi/skills'), 'a non-standard parent adds the home root')
  assert.ok(extraRoots.includes('/tmp/dsh-plugins-plus-smoke-home/.dsh/skills'), 'the standard home root is still scanned as a fallback')
  const parents = await skillPreset.computeRoots(
    { scanCwd: false, scanProject: false, scanParents: true, scanGlobal: false, parentDirs: [{ name: '.agents' }] },
    '/tmp/dsh-plugins-plus-smoke-proj/sub',
    { fs: { ...fs, async stat() { return undefined } }, home: () => '/tmp/dsh-plugins-plus-smoke-home' },
  )
  assert.ok(
    parents.some(root => root.root === '/tmp/dsh-plugins-plus-smoke-proj/.agents/skills' && root.source === 'parents'),
    'scanParents reaches a parent directory .agents/skills root',
  )
})

await checkAsync('skill component invalidates the catalog and resolves fs lazily', async () => {
  const skillBundle = await import('../lib/skill-filesystem.js')
  const { readFile, readdir, stat } = await import('node:fs/promises')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plus-skill-lazy-'))
  const work = join(dir, 'work')
  const skillsRoot = join(dir, '.agents', 'skills')
  mkdirSync(join(skillsRoot, 'demo'), { recursive: true })
  writeFileSync(
    join(skillsRoot, 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: demo skill\n---\nbody',
  )
  const realFs = {
    async resolve(path) { return { displayPath: path } },
    async stat(target) {
      try { return await stat(target.displayPath) } catch { return undefined }
    },
    async readText(target) { return await readFile(target.displayPath, 'utf8') },
    async listDir(target) {
      return (await readdir(target.displayPath, { withFileTypes: true })).map(entry => ({
        type: entry.isDirectory() ? 'directory' : 'file',
        name: entry.name,
        target: { displayPath: join(target.displayPath, entry.name) },
      }))
    },
  }
  let fsAvailable = false
  let providerFactory
  let configListener
  let invalidated = 0
  const service = {
    registerComponent() { return () => {} },
    skillConfig() {
      return { scanCwd: false, scanProject: false, scanParents: true, scanGlobal: false, parentDirs: [{ name: '.agents' }] }
    },
    onConfigChange(listener) { configListener = listener; return () => {} },
  }
  const skills = { registerProvider(create) { providerFactory = create; return () => {} } }
  const get = name =>
    name === 'skills' ? skills
      : name === 'dshPluginsPlus' ? service
        : name === 'fs' ? (fsAvailable ? realFs : undefined)
          : undefined
  const disposers = []
  const ctx = {
    get,
    inject(names, callback) {
      callback({
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) { const dispose = run(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      })
      return () => {}
    },
    effect(run) { const dispose = run(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    on() { return () => {} },
    logger: { info() {}, warn() {} },
  }
  skillBundle.apply(ctx)
  assert.equal(typeof providerFactory, 'function', 'the provider is registered into the global skill layer')
  const control = { signal: new AbortController().signal, invalidate() { invalidated += 1 } }
  const provider = providerFactory(control)
  const before = await provider.list({ cwd: work })
  assert.deepEqual(before, { candidates: [], complete: false }, 'no filesystem service yet: incomplete observation, not a complete empty catalog')
  fsAvailable = true
  const after = await provider.list({ cwd: work })
  assert.deepEqual(after.map(candidate => candidate.name), ['demo'], 'fs is resolved per read, so parent skills appear once it mounts')
  assert.equal(typeof configListener, 'function', 'the skill component subscribes to configuration announcements')
  configListener()
  assert.equal(invalidated, 1, 'a configuration announcement invalidates the cached skill catalog')
  await new Promise(resolve => setTimeout(resolve, 50))
  for (const dispose of disposers) await dispose?.()
})

await checkAsync('skill parsing keeps the body and rejects malformed frontmatter', async () => {
  const files = {
    '/skills/demo/SKILL.md': '---\nname: demo\ndescription: d\n---\n# Title\n\nintro\n\n---\n\nafter rule\n',
    '/skills/hidden/SKILL.md': '---\nname: hidden\ndescription: d\ndisable-model-invocation: 1\n---\nbody',
    '/skills/legacy/SKILL.md': '---\nname: legacy\ndescription: d\nmodelInvocable: false\n---\nbody',
    '/skills/bad/SKILL.md': '---\nname: bad\ndescription: d\ndisable-model-invocation: maybe\n---\nbody',
    '/skills/plain/README.md': 'name: plain\ndescription: no frontmatter delimiters\n',
  }
  const fs = {
    async resolve(path) { return path },
    async stat() { return {} },
    async readText(path) { return files[path] },
    async listDir() { return [] },
  }
  const demo = await skillPreset.decodeSkill(fs, '/skills/demo/SKILL.md')
  assert.ok(demo?.content.includes('after rule'), 'a Markdown rule inside the body must not truncate it')
  assert.equal((await skillPreset.decodeSkill(fs, '/skills/plain/README.md')), undefined, 'a file without frontmatter is not a skill')
  assert.equal((await skillPreset.decodeSkill(fs, '/skills/hidden/SKILL.md'))?.modelInvocable, false, 'unquoted 1 disables the model surface')
  assert.equal((await skillPreset.decodeSkill(fs, '/skills/legacy/SKILL.md')), undefined, 'a legacy camelCase key is rejected')
  assert.equal((await skillPreset.decodeSkill(fs, '/skills/bad/SKILL.md')), undefined, 'a non-boolean invocation value is rejected')
})

// ── Merged components ────────────────────────────────────────────────

console.log('\nmerged component semantics')

const notifyBundle = await import('../lib/notify-plus.js')
const browserBundle = await import('../lib/browser-cookie-plus.js')
const fileCopyBundle = await import('../lib/session-file-copy-plus.js')

/** Decode a server frame (unmasked); only text/ping lengths used by the test. */
function decodeFrame(buffer) {
  const opcode = buffer[0] & 0x0f
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    length = buffer.readUInt16BE(2)
    offset = 4
  }
  return { opcode, text: buffer.subarray(offset, offset + length).toString('utf8') }
}

/** Encode one masked client text frame, the way a browser WebSocket sends it. */
function maskedClientFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const head =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
  const masked = Buffer.from(payload)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([head, mask, masked])
}

check('notify handshake, frame lengths and text extraction', () => {
  assert.equal(notifyBundle.acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  assert.match(notifyBundle.handshakeResponse('dGhlIHNhbXBsZSBub25jZQ=='), /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  assert.equal(notifyBundle.clip('  第一行\n第二行\t ', 20), '第一行 第二行')
  const short = notifyBundle.encodeFrame('hi')
  assert.deepEqual([...short.subarray(0, 2)], [0x81, 2])
  assert.equal(decodeFrame(short).text, 'hi')
  const text = '会'.repeat(60)
  const long = notifyBundle.encodeFrame(text)
  assert.deepEqual([...long.subarray(0, 2)], [0x81, 126])
  assert.equal(decodeFrame(long).text, text)
  assert.equal(decodeFrame(notifyBundle.encodeFrame('', 0x9)).opcode, 0x9)
  const events = {
    1: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] } } },
  }
  const session = { surface: { nodes: [1] }, eventAt: seq => events[seq] }
  assert.equal(notifyBundle.finalAnswerText(session), '第一段 第二段')
  assert.equal(notifyBundle.finalAnswerText(undefined), '')
  if (process.platform === 'darwin') {
    const command = notifyBundle.commandFor({ title: '会话完成', subtitle: '插件开发', body: '已改完 3 个文件' })
    assert.equal(command.file, '/usr/bin/osascript')
    assert.match(command.args[1], /^display notification "已改完 3 个文件"/)
    assert.match(command.args[1], / with title "会话完成"/)
    assert.match(command.args[1], / subtitle "插件开发"/)
  }
})

check('notify host registers the merged paths, prepends the waterfalls and pushes to a subscribed page', () => {
  const routes = new Map()
  const upgrades = new Map()
  const handlers = new Map()
  const prepends = new Map()
  const mounted = []
  const service = {
    registerComponent(id) {
      mounted.push(id)
      return () => {}
    },
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => {}
    },
  }
  const get = name =>
    name === 'sessionTitle' ? { get: () => ({ title: '通知组件' }) }
      : name === 'dshPluginsPlus' ? service
        : name === 'webServer' ? webServer
          : name === 'connection' ? { admit: () => ({ peer: {} }) }
          : undefined
  const ctx = {
    on(name, fn, options) {
      handlers.set(name, fn)
      prepends.set(name, options?.prepend === true)
      return () => {}
    },
    get,
    inject(names, callback) {
      const scope = {
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) {
          return run()
        },
      }
      callback(scope)
      return () => {}
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
  }
  notifyBundle.apply(ctx)
  assert.deepEqual(mounted, ['notify-plus'])
  assert.equal(prepends.get('user-questions/request'), true)
  assert.equal(prepends.get('approval/request'), true)
  const channel = upgrades.get('/api/dsh-plugins-plus/notify/socket')
  assert.ok(channel, 'the notification WebSocket upgrade route must be registered')
  const statusRoute = routes.get('/api/dsh-plugins-plus/notify/status')
  assert.ok(statusRoute, 'the notification status route must be registered')

  const socketWrites = []
  const socket = {
    write: chunk => socketWrites.push(chunk),
    on() {},
    end() {},
    setNoDelay() {},
    destroy() {},
  }
  channel.handler(
    { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', upgrade: 'WebSocket' } },
    socket,
  )
  assert.match(socketWrites[0], /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  socketWrites.length = 0
  const session = {
    id: 'session-1',
    header: { cwd: '/tmp/项目' },
    surface: { nodes: [1] },
    eventAt: () => ({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '改完了' }] } },
    }),
  }
  handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(socketWrites.length, 1)
  const frame = decodeFrame(socketWrites[0])
  assert.equal(frame.opcode, 0x1)
  const payload = JSON.parse(frame.text)
  assert.equal(payload.title, '会话完成')
  assert.equal(payload.subtitle, '通知组件')
  assert.equal(payload.body, '改完了')
  assert.equal(payload.sessionId, 'session-1')

  const statusWrites = []
  statusRoute.handler({}, { writeHead() {}, end: body => statusWrites.push(body) })
  assert.deepEqual(JSON.parse(statusWrites[0]), {
    pages: 1,
    desktopPages: 1,
    pushSubscriptions: 0,
    focusPages: 0,
  })
})

const rfcSubscription = {
  endpoint: 'https://web.push.apple.com/QExample',
  expirationTime: null,
  keys: {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  },
}

check('notify Web Push encryption matches RFC 8291 and VAPID signs with ES256', () => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-push-'))
  try {
    notifyBundle.resetPushStateCache()
    const subscription = notifyBundle.normalizeSubscription(rfcSubscription)
    assert.ok(subscription, 'a valid PushSubscription JSON must be accepted')
    const body = notifyBundle.encryptPushPayload(
      'When I grow up, I want to be a watermelon',
      subscription,
      {
        asPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      },
    )
    assert.equal(
      body.toString('base64url'),
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
      'aes128gcm body must match the RFC 8291 example',
    )
    assert.equal(
      notifyBundle.normalizeSubscription({ endpoint: 'http://example.com/p', keys: rfcSubscription.keys }),
      undefined,
      'push endpoints must be HTTPS',
    )
    assert.equal(
      notifyBundle.normalizeSubscription({ endpoint: 'https://example.com/p', keys: { p256dh: 'x', auth: 'y' } }),
      undefined,
      'malformed keys must be rejected',
    )
    const state = notifyBundle.ensurePushState()
    const publicKey = Buffer.from(state.vapid.publicKey, 'base64url')
    assert.equal(publicKey.length, 65)
    assert.equal(publicKey[0], 0x04)
    const headers = notifyBundle.vapidHeaders('https://web.push.apple.com/abc', state.vapid, 1_700_000_000_000)
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization)
    assert.ok(match, 'Authorization must use the vapid scheme with t and k')
    const [header, payload, signature] = match[1].split('.')
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    assert.equal(claims.aud, 'https://web.push.apple.com')
    assert.equal(claims.sub, 'https://github.com/sidleo/dsh-plugins-plus')
    assert.equal(claims.exp, 1_700_000_000 + 12 * 3600)
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' })
    assert.equal(match[2], state.vapid.publicKey)
    assert.equal(
      verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        {
          key: createPublicKey({
            key: {
              kty: 'EC',
              crv: 'P-256',
              x: publicKey.subarray(1, 33).toString('base64url'),
              y: publicKey.subarray(33, 65).toString('base64url'),
            },
            format: 'jwk',
          }),
          dsaEncoding: 'ieee-p1363',
        },
        Buffer.from(signature, 'base64url'),
      ),
      true,
      'VAPID JWT signature must verify with the stored public key',
    )
    assert.equal(notifyBundle.addPushSubscription(subscription).count, 1)
    assert.equal(
      notifyBundle.addPushSubscription(subscription).count,
      1,
      'the same endpoint must be refreshed, not duplicated',
    )
    notifyBundle.resetPushStateCache()
    assert.equal(notifyBundle.readPushState().vapid.publicKey, state.vapid.publicKey, 'VAPID keys must persist')
    assert.equal(notifyBundle.readPushState().subscriptions.length, 1)
  } finally {
    notifyBundle.resetPushStateCache()
    process.env.DSH_HOME = previousHome
  }
})

await checkAsync('notify service worker shows push notifications and routes clicks to the session', async () => {
  const listeners = new Map()
  const shown = []
  const stored = new Map()
  const messages = []
  let focused = false
  const self = {
    location: { origin: 'https://faux.example' },
    skipWaiting() {},
    registration: {
      async showNotification(title, options) {
        shown.push({ title, options })
      },
    },
    clients: {
      claim() {},
      async matchAll() {
        return [
          {
            async focus() {
              focused = true
            },
            postMessage(data) {
              messages.push(data)
            },
          },
        ]
      },
      async openWindow() {},
    },
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
  }
  runInNewContext(notifyBundle.SERVICE_WORKER_SOURCE, {
    self,
    URL,
    Response: class {
      constructor(body) {
        this.body = body
      }
      async text() {
        return this.body
      }
    },
    caches: {
      async open() {
        return {
          async put(key, response) {
            stored.set(String(key), await response.text())
          },
        }
      },
    },
  })
  const waits = []
  listeners.get('push')({
    data: {
      json: () => ({
        id: 'message-1',
        title: '会话完成',
        subtitle: '项目',
        body: '改完了',
        sessionId: 'session-42',
      }),
    },
    waitUntil(promise) {
      waits.push(promise)
    },
  })
  await Promise.all(waits.splice(0))
  assert.equal(shown.length, 1)
  assert.equal(shown[0].title, '会话完成')
  assert.equal(shown[0].options.body, '项目\n改完了')
  assert.equal(shown[0].options.tag, 'message-1')
  assert.equal(shown[0].options.data.sessionId, 'session-42')
  let closed = false
  listeners.get('notificationclick')({
    notification: {
      data: { sessionId: 'session-42' },
      close() {
        closed = true
      },
    },
    waitUntil(promise) {
      waits.push(promise)
    },
  })
  await Promise.all(waits.splice(0))
  assert.equal(closed, true)
  assert.equal(stored.get('https://faux.example/__dsh-notify-pending__'), 'session-42')
  assert.equal(focused, true)
  assert.equal(JSON.stringify(messages), JSON.stringify([{ type: 'dsh-notify-open-session', sessionId: 'session-42' }]))
})

await checkAsync('notify host serves the service worker and Web Push subscriptions', async () => {
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-push-'))
  notifyBundle.resetPushStateCache()
  const routes = new Map()
  const upgrades = new Map()
  const fetchRoutes = new Map()
  const handlers = new Map()
  const service = {
    registerComponent() {
      return () => {}
    },
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => {}
    },
  }
  const connection = {
    admit: () => ({ peer: {} }),
    fetch: {
      register(route) {
        fetchRoutes.set(route.path, route)
        return async () => {}
      },
    },
  }
  const get = name =>
    name === 'sessionTitle' ? { get: () => ({ title: '通知组件' }) }
      : name === 'dshPluginsPlus' ? service
        : name === 'webServer' ? webServer
          : name === 'connection' ? connection
            : undefined
  const ctx = {
    on(name, fn) {
      handlers.set(name, fn)
      return () => {}
    },
    get,
    inject(names, callback) {
      callback({
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) {
          return run()
        },
      })
      return () => {}
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
  }
  try {
    notifyBundle.apply(ctx)
    const swRoute = routes.get('/api/dsh-plugins-plus/notify/sw.js')
    assert.ok(swRoute, 'the Service Worker route must be registered')
    let swStatus
    let swHeaders
    let swBody
    swRoute.handler(
      {},
      {
        writeHead(code, headers) {
          swStatus = code
          swHeaders = headers
        },
        end(body) {
          swBody = body
        },
      },
    )
    assert.equal(swStatus, 200)
    assert.match(swHeaders['content-type'], /javascript/)
    assert.equal(swHeaders['service-worker-allowed'], '/')
    assert.match(swBody, /showNotification/)
    assert.match(swBody, /notificationclick/)

    const keyRoute = fetchRoutes.get('/api/dsh-plugins-plus/notify/push/key')
    const subscribeRoute = fetchRoutes.get('/api/dsh-plugins-plus/notify/push/subscribe')
    assert.ok(keyRoute && subscribeRoute, 'the push key and subscribe routes must be registered')
    assert.deepEqual(keyRoute.methods, ['GET'])
    assert.deepEqual(subscribeRoute.methods, ['POST'])
    const keyResponse = await keyRoute.fetch(new Request('http://localhost/api/dsh-plugins-plus/notify/push/key'))
    const keyBody = await keyResponse.json()
    assert.equal(keyResponse.status, 200)
    assert.equal(Buffer.from(keyBody.key, 'base64url').length, 65, 'the key route returns the VAPID public key')

    const badResponse = await subscribeRoute.fetch(
      new Request('http://localhost/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: { ...rfcSubscription, endpoint: 'http://insecure.example/p' } }),
      }),
    )
    assert.equal(badResponse.status, 400, 'an invalid subscription must be rejected')
    const subscribeResponse = await subscribeRoute.fetch(
      new Request('http://localhost/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: rfcSubscription }),
      }),
    )
    assert.equal(subscribeResponse.status, 200)
    assert.equal((await subscribeResponse.json()).count, 1)

    const statusRoute = routes.get('/api/dsh-plugins-plus/notify/status')
    const statusText = await new Promise(resolve => statusRoute.handler({}, { writeHead() {}, end: resolve }))
    assert.deepEqual(JSON.parse(statusText), {
      pages: 0,
      desktopPages: 0,
      pushSubscriptions: 1,
      focusPages: 0,
    })

    const socketWrites = []
    const socketHandlers = new Map()
    const socket = {
      write(chunk) {
        socketWrites.push(chunk)
      },
      on(event, fn) {
        socketHandlers.set(event, fn)
      },
      end() {},
      setNoDelay() {},
      destroy() {},
    }
    upgrades.get('/api/dsh-plugins-plus/notify/socket').handler(
      { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', upgrade: 'WebSocket' } },
      socket,
    )
    socketWrites.length = 0
    // This socket is a mobile page (no focus-ready hello): the host must still
    // send Web Push because the phone itself is not a desktop channel.
    socketHandlers.get('data')(
      maskedClientFrame(JSON.stringify({ type: 'notify-hello', mobile: true })),
    )
    const pushed = []
    globalThis.fetch = async (url, init) => {
      pushed.push({ url, init })
      return { status: 201 }
    }
    handlers.get('session/event')(
      { id: 'session-push', header: { cwd: '/tmp/项目' }, surface: { nodes: [] }, eventAt: () => undefined },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    )
    for (let attempt = 0; attempt < 40 && pushed.length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(pushed.length, 1, 'a subscribed device receives Web Push even while a page is subscribed')
    assert.equal(pushed[0].url, rfcSubscription.endpoint)
    assert.equal(pushed[0].init.method, 'POST')
    assert.equal(pushed[0].init.headers['Content-Encoding'], 'aes128gcm')
    assert.match(pushed[0].init.headers.Authorization, /^vapid t=/)
    assert.ok(pushed[0].init.body instanceof Uint8Array && pushed[0].init.body.length > 86)
    assert.equal(socketWrites.length, 1, 'the page WebSocket still receives the message')

    const results = await notifyBundle.sendPushToAll(
      { id: 'cleanup', title: '清理', body: '失效订阅' },
      { fetchImpl: async () => ({ status: 410 }) },
    )
    assert.equal(results.length, 1)
    assert.equal(results[0].remove, true)
    assert.equal(notifyBundle.readPushState().subscriptions.length, 0, '410 Gone drops the dead subscription')
  } finally {
    globalThis.fetch = previousFetch
    notifyBundle.resetPushStateCache()
    process.env.DSH_HOME = previousHome
  }
})

await checkAsync('host screen lock probes and mobile push suppression', async () => {
  const probe = (platform, output, env) =>
    notifyBundle.readHostScreenState({ platform, env, run: async () => output })
  assert.equal(await probe('darwin', '"IOConsoleLocked" = No'), 'unlocked')
  assert.equal(await probe('darwin', '"CGSSessionScreenIsLocked" = Yes'), 'locked')
  assert.equal(await probe('darwin', '<key>IOConsoleLocked</key>\n\t<true/>'), 'locked')
  assert.equal(await probe('darwin', 'no lock markers here'), 'unknown')
  assert.equal(await probe('win32', '"LogonUI.exe","123","Console","1","1,000 K"'), 'locked')
  assert.equal(await probe('win32', 'INFO: No tasks are running which match the specified criteria.'), 'unlocked')
  assert.equal(await probe('linux', 'yes\n', { XDG_SESSION_ID: '2' }), 'locked')
  assert.equal(await probe('linux', 'no\n', { XDG_SESSION_ID: '2' }), 'unlocked')
  assert.equal(await probe('linux', '', { XDG_SESSION_ID: '2' }), 'unknown')
  assert.equal(
    await notifyBundle.readHostScreenState({
      platform: 'darwin',
      run: async () => {
        throw new Error('probe failed')
      },
    }),
    'unknown',
    'a failed probe must never suppress an alert',
  )
  assert.equal(notifyBundle.shouldSuppressMobilePush('unlocked', true), true)
  assert.equal(notifyBundle.shouldSuppressMobilePush('unlocked', false), false)
  assert.equal(notifyBundle.shouldSuppressMobilePush('locked', true), false)
  assert.equal(notifyBundle.shouldSuppressMobilePush('unknown', true), false)
})

await checkAsync('an unlocked host skips the phone push when a desktop page can notify', async () => {
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-host-'))
  notifyBundle.resetPushStateCache()
  const upgrades = new Map()
  const fetchRoutes = new Map()
  const handlers = new Map()
  const service = {
    registerComponent() {
      return () => {}
    },
  }
  const webServer = {
    register() {
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => {}
    },
  }
  const connection = {
    admit: () => ({ peer: {} }),
    fetch: {
      register(route) {
        fetchRoutes.set(route.path, route)
        return async () => {}
      },
    },
  }
  const get = name =>
    name === 'dshPluginsPlus' ? service
      : name === 'webServer' ? webServer
        : name === 'connection' ? connection
          : undefined
  const ctx = {
    on(name, fn) {
      handlers.set(name, fn)
      return () => {}
    },
    get,
    inject(names, callback) {
      callback({
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) {
          return run()
        },
      })
      return () => {}
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
  }
  try {
    notifyBundle.apply(ctx)
    const subscribeRoute = fetchRoutes.get('/api/dsh-plugins-plus/notify/push/subscribe')
    const response = await subscribeRoute.fetch(
      new Request('http://localhost/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: rfcSubscription }),
      }),
    )
    assert.equal(response.status, 200)

    const socketHandlers = new Map()
    const socket = {
      write() {},
      on(event, fn) {
        socketHandlers.set(event, fn)
      },
      end() {},
      destroy() {},
      setNoDelay() {},
    }
    upgrades.get('/api/dsh-plugins-plus/notify/socket').handler(
      { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', upgrade: 'WebSocket' } },
      socket,
    )
    // Legacy desktop hello: not a mobile page, not focus-ready, can show page notifications.
    socketHandlers.get('data')(
      maskedClientFrame(JSON.stringify({ type: 'notify-hello', mobile: false })),
    )
    const pushed = []
    globalThis.fetch = async (url, init) => {
      pushed.push({ url, init })
      return { status: 201 }
    }
    const screen = await notifyBundle.readHostScreenState()
    handlers.get('session/event')(
      { id: 'session-desktop', header: { cwd: '/tmp/项目' }, surface: { nodes: [] }, eventAt: () => undefined },
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    if (screen === 'unlocked') {
      assert.equal(pushed.length, 0, 'the unlocked host already has a desktop notification channel')
    } else {
      assert.equal(pushed.length, 1, `host screen ${screen} must still push to the phone`)
    }
    const decisions = readFileSync(join(process.env.DSH_HOME, 'notify-plus', 'decisions.jsonl'), 'utf8')
      .trim()
      .split('\n')
    const last = JSON.parse(decisions.at(-1))
    assert.equal(last.hostScreen, screen)
    assert.equal(last.action, screen === 'unlocked' ? 'skipped-host-unlocked' : 'pushed')
  } finally {
    globalThis.fetch = previousFetch
    notifyBundle.resetPushStateCache()
    process.env.DSH_HOME = previousHome
  }
})

await checkAsync('notify phone foreground suppresses only the focused session push', async () => {
  const clientBundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const marker of ['requestAnimationFrame', 'notify-hello', 'notify-focus-query', 'notify-focus-state']) {
    assert.ok(clientBundle.includes(marker), `client bundle must wire ${marker}`)
  }
  const frame = maskedClientFrame('{"type":"notify-hello"}')
  const partial = notifyBundle.parseClientFrames(frame.subarray(0, 3))
  assert.equal(partial.frames.length, 0, 'an incomplete masked frame must wait for more bytes')
  const complete = notifyBundle.parseClientFrames(Buffer.concat([partial.rest, frame.subarray(3)]))
  assert.equal(complete.frames.length, 1)
  assert.equal(complete.frames[0].payload.toString('utf8'), '{"type":"notify-hello"}')

  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-focus-'))
  notifyBundle.resetPushStateCache()
  const routes = new Map()
  const upgrades = new Map()
  const fetchRoutes = new Map()
  const handlers = new Map()
  const service = {
    registerComponent() {
      return () => {}
    },
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => {}
    },
  }
  const connection = {
    admit: () => ({ peer: {} }),
    fetch: {
      register(route) {
        fetchRoutes.set(route.path, route)
        return async () => {}
      },
    },
  }
  const get = name =>
    name === 'sessionTitle' ? { get: () => ({ title: '通知组件' }) }
      : name === 'dshPluginsPlus' ? service
        : name === 'webServer' ? webServer
          : name === 'connection' ? connection
            : name === 'agents' ? { get: id => (id === 'session-goal' ? { id } : undefined) }
              : name === 'goals' ? { get: agent => (agent?.id === 'session-goal' ? { phase: 'active', activation: 'armed' } : undefined) }
            : undefined
  const ctx = {
    on(name, fn) {
      handlers.set(name, fn)
      return () => {}
    },
    get,
    inject(names, callback) {
      callback({
        get: name => (names.includes(name) ? get(name) : undefined),
        effect(run) {
          return run()
        },
      })
      return () => {}
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
  }
  try {
    notifyBundle.apply(ctx)
    const subscribeRoute = fetchRoutes.get('/api/dsh-plugins-plus/notify/push/subscribe')
    const subscribeResponse = await subscribeRoute.fetch(
      new Request('http://localhost/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: rfcSubscription }),
      }),
    )
    assert.equal(subscribeResponse.status, 200)

    const socketHandlers = new Map()
    const written = []
    const socket = {
      write(chunk) {
        written.push(Buffer.from(chunk))
      },
      on(event, fn) {
        socketHandlers.set(event, fn)
      },
      end() {},
      destroy() {},
      setNoDelay() {},
    }
    upgrades.get('/api/dsh-plugins-plus/notify/socket').handler(
      { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', upgrade: 'WebSocket' } },
      socket,
    )
    written.length = 0
    // Split the hello across two chunks: the Host must reassemble partial frames.
    const hello = maskedClientFrame(JSON.stringify({ type: 'notify-hello', endpoint: rfcSubscription.endpoint }))
    socketHandlers.get('data')(hello.subarray(0, 5))
    socketHandlers.get('data')(hello.subarray(5))

    const pushed = []
    globalThis.fetch = async (url, init) => {
      pushed.push({ url, init })
      return { status: 201 }
    }
    let activeSession = 'session-a'
    let foreground = true
    const fire = (sessionId, { respond = true } = {}) => {
      handlers.get('session/event')(
        { id: sessionId, header: { cwd: '/tmp/项目' }, surface: { nodes: [] }, eventAt: () => undefined },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      )
      if (!respond) return
      for (const buffer of written.splice(0)) {
        let message
        try {
          message = JSON.parse(decodeFrame(buffer).text)
        } catch {
          continue
        }
        if (message?.type !== 'notify-focus-query') continue
        const reply = maskedClientFrame(
          JSON.stringify({
            type: 'notify-focus-state',
            requestId: message.requestId,
            foreground,
            sessionId: activeSession,
          }),
        )
        socketHandlers.get('data')(reply)
      }
    }
    const settle = async (count = 8) => {
      for (let index = 0; index < count; index += 1) await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    // Foreground and viewing session-a: session-a's push is skipped entirely
    // (never sent, so WebKit cannot count it as a silent push).
    fire('session-a')
    await settle()
    assert.equal(pushed.length, 0, 'the focused foreground session must not receive a push')

    // Foreground on session-a, but an event for session-b: push goes out.
    fire('session-b')
    await settle()
    assert.equal(pushed.length, 1, 'another session must still notify while the phone is foreground')

    // Backgrounded page reports foreground=false: even the same session pushes.
    pushed.length = 0
    foreground = false
    fire('session-a')
    await settle()
    assert.equal(pushed.length, 1, 'a background page must not suppress the push')

    // No focus reply (locked/suspended/old client): after the timeout the push
    // still goes out, so no alert is ever lost.
    pushed.length = 0
    foreground = true
    fire('session-a', { respond: false })
    for (let attempt = 0; attempt < 300 && pushed.length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(pushed.length, 1, 'an unanswered focus query must fall back to sending the push')

    // An armed active goal will start the next round on its own, so a
    // "completed" turn boundary is not the end of the session's work.
    pushed.length = 0
    written.length = 0
    fire('session-goal', { respond: false })
    await settle()
    assert.equal(pushed.length, 0, 'an active goal must not send a completion push')
    assert.equal(written.length, 0, 'an active goal must not send a completion page notification either')
  } finally {
    globalThis.fetch = previousFetch
    notifyBundle.resetPushStateCache()
    process.env.DSH_HOME = previousHome
  }
})

check('browser cookie filtering, CDP conversion and summaries', () => {
  const cookies = [
    {
      hostKey: '.example.com',
      name: 'a',
      value: '1',
      path: '/',
      expiresUtc: '0',
      expiresUnix: 0,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      isPersistent: false,
      topFrameSiteKey: '',
      hasCrossSiteAncestor: false,
      sourceScheme: 2,
    },
    {
      hostKey: 'app.example.com',
      name: 'b',
      value: '',
      path: '/x',
      expiresUtc: '1',
      expiresUnix: 2000000000,
      secure: false,
      httpOnly: false,
      sameSite: 'None',
      isPersistent: true,
      topFrameSiteKey: 'https://example.com',
      hasCrossSiteAncestor: true,
      sourceScheme: 2,
    },
  ]
  const allowed = browserBundle.filterCookies(cookies, {
    scope: 'allowlist',
    domains: ['example.com'],
    includeSessionCookies: false,
  })
  assert.deepEqual(allowed.map(cookie => cookie.name), ['b'])
  assert.deepEqual(
    browserBundle.filterCookies(cookies, { scope: 'allowlist', domains: ['.example.com'] }).map(cookie => cookie.name),
    ['a', 'b'],
  )
  const domainCookie = browserBundle.toCdpCookie(cookies[0])
  assert.equal(domainCookie.domain, '.example.com')
  assert.equal(domainCookie.path, '/')
  assert.equal(domainCookie.url, undefined)
  assert.equal(domainCookie.sameSite, 'Lax')
  assert.equal(domainCookie.expires, undefined)
  const hostCookie = browserBundle.toCdpCookie(cookies[1])
  assert.equal(hostCookie.url, 'http://app.example.com/x')
  assert.equal(hostCookie.expires, 2000000000)
  assert.deepEqual(hostCookie.partitionKey, {
    topLevelSite: 'https://example.com',
    hasCrossSiteAncestor: true,
  })
  const summary = browserBundle.summarize(cookies)
  assert.equal(summary.count, 2)
  assert.equal(summary.domainCount, 2)
  assert.equal(summary.httpOnly, 1)
  assert.equal(summary.secure, 1)
  assert.equal(summary.session, 1)
  assert.deepEqual(summary.topDomains, [
    { domain: '.example.com', count: 1 },
    { domain: 'app.example.com', count: 1 },
  ])
})

await checkAsync('browser CDP injection reports empty and partial failures and can revoke cookies', async () => {
  const makeSocket = handle => {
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
          for (const listener of listeners.get('message') || []) {
            listener({ data: JSON.stringify(reply) })
          }
        })
      },
      close() {},
    }
  }
  const target = {
    id: 't1',
    url: 'https://a/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t1',
  }
  const cookies = [
    { name: 'a', value: '1', url: 'https://a/' },
    { name: 'b', value: '2', domain: '.example.com', path: '/' },
  ]
  const empty = await browserBundle.injectToTarget({
    target,
    cookies: [],
    connect: async () => { throw new Error('empty cookie list must not connect') },
  })
  assert.equal(empty.ok, false)
  assert.equal(empty.count, 0)
  assert.match(empty.error, /没有可注入/)

  const partialSocket = makeSocket(request => {
    if (request.method === 'Network.setCookies') {
      return { id: request.id, error: { message: 'one cookie is invalid' } }
    }
    if (request.method === 'Network.setCookie') {
      return request.params.name === 'a'
        ? { id: request.id, result: { success: true } }
        : { id: request.id, error: { message: 'invalid cookie' } }
    }
    return { id: request.id, result: {} }
  })
  const partial = await browserBundle.injectToTarget({
    target,
    cookies,
    connect: async () => partialSocket,
  })
  assert.equal(partial.ok, false, 'a partial write must not be reported as complete success')
  assert.equal(partial.count, 1)
  assert.equal(partial.failed, 1)
  assert.match(partial.error, /部分 Cookie 写入失败：1\/2/)

  const deleteCalls = []
  const deleteSocket = makeSocket(request => {
    if (request.method === 'Network.deleteCookies') deleteCalls.push(request.params)
    return { id: request.id, result: {} }
  })
  const removed = await browserBundle.deleteCookiesFromTarget({
    target,
    cookies,
    connect: async () => deleteSocket,
  })
  assert.equal(removed.removed, 2)
  assert.equal(removed.failed, 0)
  assert.equal(deleteCalls[0].url, 'https://a/')
  assert.equal(deleteCalls[1].domain, '.example.com')
  assert.equal(deleteCalls[1].path, '/')
})

check('browser auto-bridge decision, parent command parsing and relaunch script', () => {
  const now = 1_790_000_000_000
  const parent = { isDesktopApp: true, hasDebugPort: false }
  const launch = browserBundle.planAutoBridge({
    platform: 'darwin',
    settings: { autoBridge: true },
    parent,
    marker: null,
    now,
  })
  assert.equal(launch.action, 'relaunch')
  assert.equal(launch.attempts, 1)
  assert.equal(
    browserBundle.planAutoBridge({
      platform: 'darwin',
      settings: { autoBridge: true },
      parent: { isDesktopApp: true, hasDebugPort: true },
      marker: { attempts: 2, lastAt: now - 1000 },
      now,
    }).action,
    'reset',
  )
  assert.equal(
    browserBundle.planAutoBridge({
      platform: 'darwin',
      settings: { autoBridge: true },
      parent,
      marker: { attempts: 1, lastAt: now - 60_000 },
      now,
    }).reason,
    'recent-attempt',
  )
  assert.equal(
    browserBundle.planAutoBridge({
      platform: 'win32',
      settings: { autoBridge: true },
      parent,
      marker: null,
      now,
    }).reason,
    'platform',
  )
  const parsed = browserBundle.parseHostParentCommand(
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --remote-debugging-port=9222',
  )
  assert.equal(parsed.isDesktopApp, true)
  assert.equal(parsed.hasDebugPort, true)
  assert.equal(parsed.port, 9222)
  assert.equal(parsed.executableName, 'DeepSeek Harness')
  assert.equal(browserBundle.parseHostParentCommand('node index.js').isDesktopApp, false)
  const script = browserBundle.buildRelaunchScript({
    appBundle: '/Applications/DeepSeek Harness.app',
    executableName: 'DeepSeek Harness',
    port: 9222,
    logFile: '/tmp/browser-plus/relaunch.log',
    resultFile: '/tmp/browser-plus/relaunch-result.json',
  })
  assert.match(script, /^#!\/bin\/zsh\n/)
  assert.match(script, /--remote-debugging-port="\$PORT"/)
  assert.match(script, /open -a "\$APP_BUNDLE"/)
  assert.match(script, /write_result failed port-not-ready/)
  assert.ok(script.includes("APP_BUNDLE='/Applications/DeepSeek Harness.app'"))
  assert.ok(script.includes('Electron/'))
  assert.ok(script.includes('dsh-app://'))
  assert.ok(script.includes("osascript -e 'quit app \"DeepSeek Harness\"'"))
  const quoted = browserBundle.buildRelaunchScript({
    appBundle: '/tmp/$(id).app',
    executableName: '$(id)',
    port: 9222,
    logFile: "/tmp/$(id)'s/relaunch.log",
    resultFile: '/tmp/result.json',
  })
  assert.ok(quoted.includes("APP_BUNDLE='/tmp/$(id).app'"))
  assert.ok(quoted.includes("APP_BIN='/tmp/$(id).app/Contents/MacOS/$(id)'"))
  assert.ok(quoted.includes("LOG='/tmp/$(id)'\\''s/relaunch.log'"))
  assert.ok(quoted.includes("osascript -e 'quit app \"$(id)\"'"))
})

check('session file copy host registers the merged authenticated copy route', () => {
  const routes = []
  const mounted = []
  const service = {
    registerComponent(id) {
      mounted.push(id)
      return () => {}
    },
  }
  const ctx = {
    inject(names, callback) {
      callback({
        get: name => (name === 'dshPluginsPlus' ? service : undefined),
        effect(run) {
          return run()
        },
      })
      return () => {}
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
  }
  fileCopyBundle.apply(ctx)
  assert.deepEqual(mounted, ['session-file-copy-plus'])
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/api/dsh-plugins-plus/session-file-copy/copy')
  assert.deepEqual(routes[0].methods, ['POST'])
  assert.equal(fileCopyBundle.stringValue(''), undefined)
  assert.equal(fileCopyBundle.stringValue('session'), 'session')
  assert.equal(fileCopyBundle.integerValue(-1), undefined)
  assert.equal(fileCopyBundle.integerValue(0), 0)
  assert.equal(fileCopyBundle.isPresentedData({ files: [] }), true)
  assert.equal(fileCopyBundle.isPresentedData({ files: 'nope' }), false)
  assert.equal(fileCopyBundle.isPresentedFile({ path: '  ' }), false)
  assert.equal(fileCopyBundle.isPresentedFile({ path: 'report.xlsx' }), true)
})

await checkAsync('session file copy locates files with the DSH 0.4 WorkspaceLocation shape', async () => {
  const routes = []
  const statCalls = []
  const service = { registerComponent: () => () => {} }
  const ctx = {
    inject(names, callback) {
      callback({
        get: name => (name === 'dshPluginsPlus' ? service : undefined),
        effect(run) {
          return run()
        },
      })
      return () => {}
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
    effect(run) {
      return run()
    },
    logger: { info() {}, warn() {} },
    desktopFiles: { hostDesktop: () => ({ available: true }) },
    workspaceFiles: {
      scopeOf: async () => ({ sessionId: 'session-1', roots: [] }),
      async stat(scope, location, signal) {
        statCalls.push({ scope, location, signal })
        // Stop before the platform clipboard command; this check only covers resolution.
        throw Object.assign(new Error('stop before clipboard'), { code: 'workspace-file/not-found' })
      },
    },
    sessionQuery: {
      readEvent: async () => ({
        target: {
          type: 'deliverables/presented',
          data: { turn: 1, callId: 'call-1', files: [{ path: '/tmp/delivered.txt' }] },
        },
      }),
    },
  }
  fileCopyBundle.apply(ctx)
  const post = body => routes[0].fetch(new Request('http://localhost/api/dsh-plugins-plus/session-file-copy/copy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  assert.equal((await post({ sessionId: 'session-1', path: '/tmp/linked.txt' })).status, 404)
  assert.deepEqual(statCalls[0].location, { path: '/tmp/linked.txt' })
  assert.equal((await post({ sessionId: 'session-1', seq: 12, index: 0 })).status, 404)
  assert.deepEqual(statCalls[1].location, { path: '/tmp/delivered.txt' })
})

// ── Report ───────────────────────────────────────────────────────────

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed, ${passed} passed`)
  for (const failure of failures) console.error(`  ✗ ${failure.name}: ${failure.error?.message ?? failure.error}`)
  process.exit(1)
}
console.log(`all ${passed} checks passed`)
