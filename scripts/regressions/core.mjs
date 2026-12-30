/**
 * Regression checks for core planner / config / migration / engine fixes.
 *
 * Run with:
 *   node --experimental-transform-types scripts/regressions/core.mjs
 *
 * Uses source TypeScript directly so the checks track the working tree without
 * relying on a rebuilt lib/. No network, no real DSH profile, temp dirs only.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

import * as core from '../../src/index.ts'
import { COMPONENTS } from '../../src/core/components.ts'
import {
  Config,
  normalizeComponents,
  readSnapshot,
  readTakeoverBaseline,
} from '../../src/core/config.ts'
import { readCompositions } from '../../src/core/composition.ts'
import {
  buildMigrationSeed,
  listLegacyFiles,
  readLegacyConfigsWithErrors,
} from '../../src/core/legacy.ts'
import { PluginsPlusService } from '../../src/core/registry.ts'
import {
  createPresetBaseline,
  mergeRows,
  parseTakeoverBaseline,
  planPreset,
  reconcile,
  serializeTakeoverBaseline,
} from '../../src/core/takeover.ts'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, message) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error(message)
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

const CORE_CONFIG = () => ({
  presetsMode: 'list',
  presets: [],
  components: {},
  legacyImport: 'already-imported',
  legacyBrowserImport: 'already-imported',
  takeoverBaseline: '',
})

const [instructions, skills] = COMPONENTS
const intent = (component, active, manageable = true) => ({ component, active, manageable })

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

function makeReconcileHarness() {
  const state = {
    shipped: shippedStandard(),
    override: undefined,
    core: {},
    mounted: new Set(['agent-instructions-plus']),
    everMounted: new Set(['agent-instructions-plus']),
    presetWrites: 0,
    baselineWrites: 0,
  }
  const coreEntry = { options: { id: 'dsh-plugins-plus', name: '@sidleo3/dsh-plugins-plus', config: {} } }
  const presetEntry = { options: { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: {} } }
  const editor = {
    entries: () => [coreEntry],
    configuration: () => [],
    edit: async (entry, change) => {
      if (entry === coreEntry) {
        const next = change({ ...state.core }, {})
        if (JSON.stringify(next) !== JSON.stringify(state.core)) state.baselineWrites += 1
        state.core = next
        return
      }
      const current = state.override ?? state.shipped
      const next = change(structuredClone(current), structuredClone(state.shipped))
      state.presetWrites += 1
      if (JSON.stringify(next) === JSON.stringify(state.shipped)) state.override = undefined
      else state.override = next
    },
  }
  const compositions = () => [{
    presetId: 'standard',
    rowId: 'preset-standard',
    inherited: state.shipped,
    override: state.override ?? {},
    overridden: state.override !== undefined,
    base: state.override ?? state.shipped,
    rows: (state.override ?? state.shipped).plugins,
    inheritedRows: state.shipped.plugins,
    isDefault: true,
    entry: presetEntry,
  }]
  const deps = {
    editor,
    components: COMPONENTS,
    mounted: () => state.mounted,
    everMounted: () => state.everMounted,
    selection: () => ({ mode: 'list', presets: ['standard'] }),
    baseline: () => typeof state.core.takeoverBaseline === 'string' ? state.core.takeoverBaseline : '',
    writeBaseline: async raw => { state.core = { ...state.core, takeoverBaseline: raw }; state.baselineWrites += 1 },
  }
  return { state, deps, compositions }
}

let passed = 0
const failures = []

async function check(name, run) {
  try {
    await run()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`  ✗ ${name}`)
    console.error(error instanceof Error ? (error.stack || error.message) : String(error))
  }
}

// ── CP-01: baseline round-trip + reconcile lifecycle ─────────────────
console.log('\nCP-01 baseline')

await check('CP-01 baseline serializes/parses round-trip and rejects garbage', () => {
  const shipped = shippedStandard()
  const baseline = createPresetBaseline(shipped.plugins, ['agent-instructions-plus'])
  const raw = serializeTakeoverBaseline({ standard: baseline })
  assert.deepEqual(parseTakeoverBaseline(raw), { standard: baseline }, 'serialized baseline must round-trip')
  assert.equal(raw.includes('"version":1'), true, 'serialized baseline must carry version 1')
  assert.deepEqual(parseTakeoverBaseline('garbage'), {}, 'invalid baseline must read as empty')
  assert.deepEqual(parseTakeoverBaseline(''), {}, 'empty baseline must read as empty')
  assert.equal(serializeTakeoverBaseline({}), '', 'empty baseline must serialize to empty string')
})

await check('CP-01 takeover persists baseline, stays idempotent, and clears it on deactivation', async () => {
  const h = makeReconcileHarness()
  let report = await reconcile(h.deps, h.compositions(), 'activate')
  assert.equal(report.failures.length, 0, `activate failed: ${JSON.stringify(report.failures)}`)
  assert.ok(h.state.override, 'takeover must write an override')
  assert.equal(h.state.override.plugins.find(row => row.id === 'agent-instructions').disabled, true)
  assert.equal(h.state.override.plugins.some(row => row.id === 'dsh-plugins-plus-agent-instructions'), true)
  assert.equal(typeof h.state.core.takeoverBaseline, 'string')
  assert.ok(h.state.core.takeoverBaseline.length > 0, 'baseline must be persisted')
  const parsed = parseTakeoverBaseline(h.state.core.takeoverBaseline)
  assert.deepEqual(parsed.standard.gates, ['agent-instructions-plus'], 'baseline must record our gate')
  assert.equal(parsed.standard.rows.length, 4, 'baseline must snapshot shipped rows')

  const presetWritesBefore = h.state.presetWrites
  const baselineWritesBefore = h.state.baselineWrites
  report = await reconcile(h.deps, h.compositions(), 'idempotent')
  assert.equal(report.written, 0, 'second pass must not rewrite the preset')
  assert.equal(h.state.presetWrites, presetWritesBefore, 'no preset edit on the second pass')
  assert.equal(h.state.baselineWrites, baselineWritesBefore, 'idempotent pass must not churn the baseline')

  // Upstream upgrades modify an existing row and remove another row.
  h.state.shipped = shippedStandard()
  h.state.shipped.plugins = h.state.shipped.plugins.filter(row => row.id !== 'tool-bash')
  h.state.shipped.plugins.find(row => row.id === 'agent-instructions').config = { maxBytes: 131072 }
  report = await reconcile(h.deps, h.compositions(), 'upgrade')
  assert.equal(report.failures.length, 0, `upgrade failed: ${JSON.stringify(report.failures)}`)
  assert.equal(report.written, 1, 'upstream changes must trigger a write')
  assert.deepEqual(
    h.state.override.plugins.find(row => row.id === 'agent-instructions').config,
    { maxBytes: 131072 },
    'modified shipped field must reach the preset',
  )
  assert.equal(
    h.state.override.plugins.find(row => row.id === 'agent-instructions').disabled,
    true,
    'takeover gate must remain while active',
  )
  assert.equal(h.state.override.plugins.some(row => row.id === 'tool-bash'), false, 'removed shipped row must be dropped')
  const parsedAfterUpgrade = parseTakeoverBaseline(h.state.core.takeoverBaseline)
  assert.equal(parsedAfterUpgrade.standard.rows.length, 3, 'baseline must track the upgraded shipped rows')

  const stableBaselineWrites = h.state.baselineWrites
  report = await reconcile(h.deps, h.compositions(), 'stable')
  assert.equal(report.written, 0, 'pass after upgrade must be idempotent')
  assert.equal(h.state.baselineWrites, stableBaselineWrites, 'baseline must not be rewritten after convergence')

  h.state.mounted = new Set()
  report = await reconcile(h.deps, h.compositions(), 'deactivate')
  assert.equal(report.failures.length, 0, `deactivate failed: ${JSON.stringify(report.failures)}`)
  assert.equal(report.written, 1, 'deactivation must write')
  assert.equal(h.state.override, undefined, 'deactivation must delete the override')
  assert.equal(h.state.core.takeoverBaseline, '', 'deactivation must clear the persisted baseline')
})

await check('CP-01 three-way merge follows shipped fields while keeping foreign tweaks', () => {
  const shipped = shippedStandard()
  const baseline = createPresetBaseline(shipped.plugins, ['agent-instructions-plus'])
  const base = structuredClone(shipped)
  base.plugins = base.plugins.map(row => {
    if (row.id === 'persona') return { ...row, config: { prefix: 'custom' } }
    if (row.id === 'agent-instructions') return { ...row, disabled: true }
    return row
  })
  base.plugins.push({ id: 'dsh-plugins-plus-agent-instructions', name: '@sidleo3/dsh-plugins-plus/agent-instructions/preset' })
  const upstream = shippedStandard()
  upstream.plugins = upstream.plugins.filter(row => row.id !== 'tool-bash')
  upstream.plugins.find(row => row.id === 'agent-instructions').config = { maxBytes: 131072 }
  const planned = planPreset({
    presetId: 'standard',
    rowId: 'preset-standard',
    base,
    inherited: upstream,
    overridden: true,
    intents: [intent(instructions, true)],
    baseline,
  })
  assert.equal(planned.action, 'write')
  assert.deepEqual(planned.next.plugins.find(row => row.id === 'persona').config, { prefix: 'custom' }, 'foreign tweak preserved')
  assert.deepEqual(
    planned.next.plugins.find(row => row.id === 'agent-instructions').config,
    { maxBytes: 131072 },
    'untouched shipped field follows upstream',
  )
  assert.equal(planned.next.plugins.some(row => row.id === 'tool-bash'), false, 'upstream removed row is not resurrected')
})

// ── CP-02: foreign disabled vs owned pipeline ────────────────────────
console.log('\nCP-02 generic gate restoration')

await check('CP-02 foreign disabled builtin is not rewritten (unselected / takeover:none)', () => {
  const shipped = shippedStandard()
  const custom = structuredClone(shipped)
  custom.plugins = custom.plugins.map(row => row.id === 'agent-instructions' ? { ...row, disabled: true } : row)
  const unselected = planPreset({
    presetId: 'standard',
    rowId: 'preset-standard',
    base: custom,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, false), intent(skills, false)],
  })
  assert.equal(unselected.action, 'none', 'unselected component must not rewrite the preset')
  assert.deepEqual(unselected.next, custom, 'user disabled builtin must be preserved')

  const customSkill = structuredClone(shipped)
  customSkill.plugins = customSkill.plugins.map(row => row.id === 'skill-filesystem' ? { ...row, disabled: true } : row)
  const noneComponent = planPreset({
    presetId: 'standard',
    rowId: 'preset-standard',
    base: customSkill,
    inherited: shipped,
    overridden: true,
    intents: [intent(skills, true)],
  })
  assert.equal(noneComponent.action, 'none', 'takeover:none mount must not rewrite the preset')
  assert.deepEqual(noneComponent.next, customSkill, 'takeover:none must not overwrite user disable')
})

await check('CP-02 own pipeline row still restores the builtin gate and removes the pipeline row', () => {
  const shipped = shippedStandard()
  const legacy = structuredClone(shipped)
  legacy.plugins = legacy.plugins.map(row => row.id === 'agent-instructions' ? { ...row, disabled: true } : row)
  legacy.plugins.push({
    id: 'dsh-plugins-plus-agent-instructions',
    name: '@sidleo3/dsh-plugins-plus/agent-instructions/preset',
  })
  const restored = planPreset({
    presetId: 'standard',
    rowId: 'preset-standard',
    base: legacy,
    inherited: shipped,
    overridden: true,
    intents: [intent(instructions, false)],
  })
  assert.equal(restored.action, 'write', 'own pipeline row is evidence of our takeover')
  assert.deepEqual(restored.next, shipped, 'cleanup must restore the shipped composition exactly')
  assert.equal(restored.next.plugins.find(row => row.id === 'agent-instructions').disabled, undefined)
})

// ── CP-03: corrupt legacy JSON ───────────────────────────────────────
console.log('\nCP-03 legacy migration failures')

await check('CP-03 corrupt legacy JSON is reported with errors and notes', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-plus-core-legacy-pure-'))
  const previousHome = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = home
    writeFileSync(join(home, 'dsh-instruction-scan.json'), '{ truncated')
    writeFileSync(join(home, 'dsh-skill-filesystem-plus.json'), JSON.stringify({ scanParents: true }))
    const read = readLegacyConfigsWithErrors()
    assert.deepEqual(read.files.map(file => file.componentId), ['skill-filesystem-plus'])
    assert.equal(read.errors.length, 1, 'corrupt legacy file must be reported')
    assert.equal(read.errors[0].componentId, 'agent-instructions-plus')
    assert.ok(read.errors[0].message.length > 0, 'error message must not be empty')
    assert.ok(listLegacyFiles().some(path => path.endsWith('dsh-instruction-scan.json')), 'cleanup hint must include the corrupt file')
    const seed = buildMigrationSeed({ currentOverride: {}, compositions: [], components: COMPONENTS })
    assert.equal(seed.errors?.length, 1, 'seed must carry the read error')
    assert.ok(seed.notes.some(note => note.includes('无法读取')), 'notes must mention the unreadable legacy file')
    assert.equal(seed.components['skill-filesystem-plus'].scanParents, true, 'readable files still seed')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

await check('CP-03 corrupt legacy JSON blocks the marker and retries after the file is fixed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-plus-core-legacy-e2e-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let coreFiber
  let coreState = {}
  try {
    writeFileSync(join(home, 'dsh-instruction-scan.json'), '{ truncated')
    writeFileSync(join(home, 'dsh-skill-filesystem-plus.json'), JSON.stringify({ scanParents: true }))
    const coreEntry = { options: { id: 'dsh-plugins-plus', name: '@sidleo3/dsh-plugins-plus', config: coreState } }
    const editor = {
      entries: () => [coreEntry],
      configuration: () => [{ entry: coreEntry, inherited: {}, override: coreState }],
      edit: async (entry, change) => {
        assert.equal(entry, coreEntry, 'migration edit must target the core row')
        const next = change({ ...coreState }, {})
        coreState = next
        coreEntry.options.config = coreState
      },
    }
    const presets = { compositionInventory: async () => [], list: async () => [] }
    const root = new Context()
    root.plugin({
      name: 'fake-services-legacy-e2e',
      apply(ctx) { ctx.provide('configEditor', editor); ctx.provide('agentPresets', presets) },
    })
    await sleep(20)
    coreFiber = root.plugin({ name: 'core-legacy-e2e', apply: core.apply }, {
      presetsMode: 'list', presets: [], components: {},
      legacyImport: '', legacyBrowserImport: '', takeoverBaseline: '',
    })
    await waitFor(
      () => coreState.components?.['skill-filesystem-plus']?.scanParents === true,
      2000,
      'first migration pass did not import the readable legacy file',
    )
    assert.equal(coreState.legacyImport, undefined, 'corrupt legacy file must prevent writing the import marker')
    assert.equal(coreState.components['agent-instructions-plus'], undefined, 'unreadable file must not be seeded')
    writeFileSync(join(home, 'dsh-instruction-scan.json'), JSON.stringify({ maxBytes: 32768 }))
    await waitFor(
      () => typeof coreState.legacyImport === 'string' && coreState.legacyImport.length > 0,
      3000,
      'migration retry did not run after the legacy file was fixed',
    )
    assert.equal(coreState.components['agent-instructions-plus'].maxBytes, 32768, 'fixed legacy file must be imported on retry')
    assert.equal(coreState.components['skill-filesystem-plus'].scanParents, true)
  } finally {
    if (coreFiber !== undefined) await coreFiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

// ── CR-01: engine disposal / hooks ───────────────────────────────────
console.log('\nCR-01 engine lifecycle')

await check('CR-01 disposal waits for the in-flight pass and leaves no queued pass behind', async () => {
  const root = new Context()
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  let inventoryCalls = 0
  const editor = { entries: () => [], configuration: () => [], edit: async () => {} }
  const presets = {
    compositionInventory: async () => {
      inventoryCalls += 1
      if (inventoryCalls === 1) await gate
      return []
    },
    list: async () => [],
  }
  root.plugin({
    name: 'fake-services-cr01-dispose',
    apply(ctx) { ctx.provide('configEditor', editor); ctx.provide('agentPresets', presets) },
  })
  await sleep(20)
  const coreFiber = root.plugin({ name: 'core-cr01-dispose', apply: core.apply }, CORE_CONFIG())
  await waitFor(() => inventoryCalls === 1, 1000, 'first engine pass did not start')
  const service = root.get('dshPluginsPlus')
  assert.ok(service, 'dshPluginsPlus service missing')
  const queued = service.requestReconcileNow('queued')
  let disposalSettled = false
  const disposal = coreFiber.dispose().then(() => { disposalSettled = true })
  try {
    await sleep(30)
    assert.equal(disposalSettled, false, 'dispose must wait for the in-flight pass to settle')
  } finally {
    releaseGate()
    await disposal
  }
  assert.equal(await withTimeout(queued, 1000, 'queued manual waiter did not resolve'), undefined, 'queued waiter must resolve undefined on disposal')
  await sleep(320)
  assert.equal(inventoryCalls, 1, 'no pass may run after disposal')
})

await check('CR-01 engine hooks detach when configEditor is withdrawn', async () => {
  const root = new Context()
  let inventoryCalls = 0
  const editor = { entries: () => [], configuration: () => [], edit: async () => {} }
  const presets = {
    compositionInventory: async () => { inventoryCalls += 1; return [] },
    list: async () => [],
  }
  root.plugin({ name: 'fake-presets-cr01-hooks', apply(ctx) { ctx.provide('agentPresets', presets) } })
  const editorProvider = root.plugin({
    name: 'fake-editor-cr01-hooks',
    apply(ctx) { ctx.provide('configEditor', editor) },
  })
  await sleep(20)
  const coreFiber = root.plugin({ name: 'core-cr01-hooks', apply: core.apply }, CORE_CONFIG())
  await waitFor(() => inventoryCalls >= 1, 1000, 'initial engine pass did not run')
  const service = root.get('dshPluginsPlus')
  await sleep(50)
  await editorProvider.dispose()
  await waitFor(() => service.hooks === undefined, 1000, 'engine hooks were not detached after configEditor withdrawal')
  const before = inventoryCalls
  service.requestReconcile('after-configEditor-gone')
  await sleep(320)
  assert.equal(inventoryCalls, before, 'detached engine hooks must not schedule another pass')
  await coreFiber.dispose()
})

// ── CR-02: settings.configure disposer ───────────────────────────────
console.log('\nCR-02 settings presentation disposer')

await check('CR-02 settings.configure disposer runs on core unload and owner is the row fiber', async () => {
  const root = new Context()
  let disposerCalls = 0
  let configureOwner
  const settings = {
    configure(_presentation, owner) {
      configureOwner = owner
      return () => { disposerCalls += 1 }
    },
  }
  root.plugin({ name: 'fake-settings-cr02', apply(ctx) { ctx.provide('settings', settings) } })
  await sleep(20)
  let rowFiber
  const coreFiber = root.plugin({
    name: 'core-cr02',
    apply(ctx, config) { rowFiber = ctx.fiber; core.apply(ctx, config) },
  }, CORE_CONFIG())
  await waitFor(() => configureOwner !== undefined, 500, 'settings.configure was not called')
  assert.equal(configureOwner, rowFiber, 'configure owner must be the core row fiber')
  assert.equal(disposerCalls, 0, 'disposer must not run while the row is mounted')
  await coreFiber.dispose()
  assert.equal(disposerCalls, 1, 'settings.configure disposer must run on unload')
})

// ── CR-05: concurrent manual reconcile ───────────────────────────────
console.log('\nCR-05 concurrent manual reconcile')

await check('CR-05 manual reconcile during an in-flight pass waits for and returns a new pass', async () => {
  const root = new Context()
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  let inventoryCalls = 0
  const editor = { entries: () => [], configuration: () => [], edit: async () => {} }
  const presets = {
    compositionInventory: async () => {
      inventoryCalls += 1
      if (inventoryCalls === 1) await gate
      return []
    },
    list: async () => [],
  }
  root.plugin({
    name: 'fake-services-cr05',
    apply(ctx) { ctx.provide('configEditor', editor); ctx.provide('agentPresets', presets) },
  })
  await sleep(20)
  const coreFiber = root.plugin({ name: 'core-cr05', apply: core.apply }, CORE_CONFIG())
  await waitFor(() => inventoryCalls === 1, 1000, 'in-flight pass did not start')
  const service = root.get('dshPluginsPlus')
  const manual = service.requestReconcileNow('second')
  releaseGate()
  const report = await withTimeout(manual, 2000, 'manual reconcile did not resolve')
  assert.equal(report?.reason, 'second', 'manual request must receive the follow-up pass report, not the old in-flight one')
  assert.ok(inventoryCalls >= 2, 'manual reconcile must run a new pass')
  await coreFiber.dispose()
})

// ── CR-06: reconcile error semantics (index handler part) ────────────
console.log('\nCR-06 reconcile failure response')

await check('CR-06 reconcile without an engine returns ok:false and no raw report', async () => {
  const routes = []
  const webServer = { register(route) { routes.push(route); return () => {} } }
  const root = new Context()
  root.plugin({ name: 'fake-webserver-cr06', apply(ctx) { ctx.provide('webServer', webServer) } })
  await sleep(20)
  const coreFiber = root.plugin({ name: 'core-cr06', apply: core.apply }, CORE_CONFIG())
  await waitFor(() => routes.some(route => route.path === '/api/dsh-plugins-plus/reconcile'), 500, 'reconcile route was not registered')
  const route = routes.find(item => item.path === '/api/dsh-plugins-plus/reconcile')
  let statusCode = 0
  let body = ''
  const res = {
    writeHead(code) { statusCode = code },
    end(text) { body = text },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    on() {},
  }
  await route.handler({ method: 'POST', headers: {}, readableEnded: true, on() {} }, res, {})
  assert.equal(statusCode, 200)
  const parsed = JSON.parse(body)
  assert.equal(parsed.ok, false, 'no engine must return ok:false')
  assert.equal(typeof parsed.error, 'string', 'generic error message must be present')
  assert.equal('report' in parsed, false, 'failure response must not include the raw report')
  await coreFiber.dispose()
})

// ── CR-07: mounted Set copies ────────────────────────────────────────
console.log('\nCR-07 mounted snapshots')

await check('CR-07 mountedComponents/everMountedComponents return copies', () => {
  const root = new Context()
  const service = new PluginsPlusService(root, {})
  const release = service.registerComponent('notify-plus')
  const mounted = service.mountedComponents()
  mounted.add('agent-instructions-plus')
  mounted.delete('notify-plus')
  assert.equal(service.mountedComponents().has('notify-plus'), true, 'mutating the returned mounted set must not affect the service')
  assert.equal(service.mountedComponents().has('agent-instructions-plus'), false)
  const ever = service.everMountedComponents()
  ever.delete('notify-plus')
  assert.equal(service.everMountedComponents().has('notify-plus'), true, 'mutating the returned everMounted set must not affect the service')
  release()
  assert.equal(service.mountedComponents().has('notify-plus'), false)
})

// ── AI-07: empty candidate lists / zero byte budgets ────────────────
console.log('\nAI-07 config normalization')

await check('AI-07 explicit empty candidates and zero budgets survive normalization and schema resolution', () => {
  const normalized = normalizeComponents({
    'agent-instructions-plus': {
      instructionFileCandidates: [],
      localInstructionFileCandidates: [],
      projectRootMarkers: [],
      maxBytes: 0,
      maxSourceBytes: 0,
    },
  })
  assert.deepEqual(normalized['agent-instructions-plus'].instructionFileCandidates, [], 'explicit empty instructionFileCandidates must be preserved')
  assert.deepEqual(normalized['agent-instructions-plus'].localInstructionFileCandidates, [], 'explicit empty localInstructionFileCandidates must be preserved')
  assert.deepEqual(normalized['agent-instructions-plus'].projectRootMarkers, [], 'explicit empty projectRootMarkers must be preserved')
  assert.equal(normalized['agent-instructions-plus'].maxBytes, 0, 'zero maxBytes must be preserved (disables rendering)')
  assert.equal(normalized['agent-instructions-plus'].maxSourceBytes, 0, 'zero maxSourceBytes must be preserved (disables file loading)')

  for (const bad of [-1, 0.5, Number.NaN, Infinity, '10']) {
    const snap = normalizeComponents({ 'agent-instructions-plus': { maxBytes: bad, maxSourceBytes: bad } })
    assert.equal(snap['agent-instructions-plus'].maxBytes, 65536, `invalid maxBytes ${String(bad)} must fall back to default`)
    assert.equal(snap['agent-instructions-plus'].maxSourceBytes, 1048576, `invalid maxSourceBytes ${String(bad)} must fall back to default`)
  }
  const missing = normalizeComponents({})
  assert.deepEqual(missing['agent-instructions-plus'].instructionFileCandidates, ['AGENTS.md', 'CLAUDE.md'], 'missing candidates must use defaults')

  const resolved = Config({
    components: {
      'agent-instructions-plus': {
        instructionFileCandidates: [],
        localInstructionFileCandidates: [],
        projectRootMarkers: [],
        maxBytes: 0,
        maxSourceBytes: 0,
      },
    },
  })
  const snapshot = readSnapshot(resolved)
  assert.deepEqual(snapshot.components['agent-instructions-plus'].instructionFileCandidates, [], 'schema-resolved empty candidates must survive')
  assert.equal(snapshot.components['agent-instructions-plus'].maxBytes, 0, 'schema-resolved zero budget must survive')
  assert.equal(
    'takeoverBaseline' in snapshot,
    false,
    'internal takeover baseline must not leak into the public snapshot',
  )
  assert.equal(readTakeoverBaseline(resolved), '', 'default hidden baseline must read as empty')
})

// ── CP-04: composition metadata ─────────────────────────────────────
console.log('\nCP-04 composition metadata')

await check('CP-04 roster propagates description and fallback list() keeps isDefault unknown', async () => {
  const editorEntry = {
    options: { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [] } },
  }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return {
        configuration: () => [{
          entry: editorEntry,
          inherited: { id: 'standard', plugins: [] },
          override: {},
        }],
        entries: () => [],
      }
      if (name === 'agentPresets') return {
        compositionInventory: async () => [{ id: 'standard', name: 'Standard', description: 'desc here', isDefault: true, rows: [] }],
        list: async () => [{ id: 'standard', name: 'Standard', description: 'desc here' }],
      }
      return undefined
    },
  }
  const fromInventory = await readCompositions(ctx)
  assert.equal(fromInventory[0]?.description, 'desc here', 'inventory description must be propagated')
  assert.equal(fromInventory[0]?.isDefault, true, 'inventory isDefault must be propagated')

  const fallbackCtx = {
    get(name) {
      if (name === 'configEditor') return { configuration: () => [], entries: () => [] }
      if (name === 'agentPresets') return {
        compositionInventory: async () => { throw new Error('inventory unavailable') },
        list: async () => [{ id: 'standard', name: 'Standard', description: 'desc here' }],
      }
      return undefined
    },
  }
  const fallback = await readCompositions(fallbackCtx)
  assert.equal(fallback[0]?.description, 'desc here', 'fallback list description must be propagated')
  assert.equal(fallback[0]?.isDefault, undefined, 'fallback list must not pretend isDefault=false')
})

// ── CP-05: current row order ─────────────────────────────────────────
console.log('\nCP-05 row order')

await check('CP-05 mergeRows preserves current row order including foreign additions', () => {
  const shippedRows = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]
  const currentRows = [
    { id: 'a', name: 'A' },
    { id: 'foreign', name: '@acme/foreign' },
    { id: 'b', name: 'B' },
    { id: 'c', name: 'C' },
  ]
  assert.deepEqual(
    mergeRows(shippedRows, currentRows, COMPONENTS).map(row => row.id),
    ['a', 'foreign', 'b', 'c'],
    'foreign row must stay in its original position',
  )
  const shippedWithNew = [...shippedRows, { id: 'd', name: 'D' }]
  assert.deepEqual(
    mergeRows(shippedWithNew, currentRows, COMPONENTS).map(row => row.id),
    ['a', 'foreign', 'b', 'c', 'd'],
    'new shipped row must be appended without reordering current rows',
  )
})

// ── Summary ──────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\nall ${passed} checks passed`)
process.exit(0)
