// Regression tests for the agent-instructions fixes (AI-01..AI-10).
// Run with: node --experimental-transform-types scripts/regressions/instructions.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  expandHomePath,
  normalizeConfig,
  resolveAgentsHome,
  resolveDshHome,
} from '../../src/components/agent-instructions/config.ts'
import {
  buildScanDirectories,
  discoverInstructionFiles,
  previewRoots,
  scanDirectories,
  scanDisplayBase,
} from '../../src/components/agent-instructions/discovery.ts'
import { loadBaselineInstructionSet } from '../../src/components/agent-instructions/files.ts'
import { apply } from '../../src/components/agent-instructions/preset.ts'
import { reconcileInstructionContext } from '../../src/components/agent-instructions/state.ts'
import { instructionContentSha1 } from '../../src/components/agent-instructions/digest.ts'
import { normalizeComponents } from '../../src/core/config.ts'

const tempDirs = []
let checks = 0

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dpp-instructions-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function cleanup() {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

async function test(name, fn) {
  try {
    await fn()
    checks += 1
    console.log(`ok ${checks} - ${name}`)
  } catch (error) {
    console.error(`not ok - ${name}`)
    throw error
  }
}

function createNodeFs() {
  let calls = 0
  return {
    calls: () => calls,
    async resolve(target) { return target },
    async stat(target) {
      calls += 1
      try {
        const info = await fs.promises.stat(target)
        if (info.isDirectory()) return { type: 'directory', version: 'd' }
        if (info.isFile()) return { type: 'file', version: `${info.mtimeMs}:${info.size}`, size: info.size }
        return undefined
      } catch {
        return undefined
      }
    },
    async *streamText(target) {
      yield await fs.promises.readFile(target, 'utf8')
    },
  }
}

function createMemoFs(entries) {
  return {
    async resolve(target) { return target },
    async stat(target) {
      const entry = entries.get(target)
      if (entry === undefined) return undefined
      if (entry.type === 'directory') return { type: 'directory', version: 'd' }
      return { type: 'file', version: entry.version ?? 'v2', size: Buffer.byteLength(entry.content ?? '') }
    },
    async *streamText(target) {
      const entry = entries.get(target)
      if (entry.failRead) throw new Error('simulated read failure')
      yield entry.content ?? ''
    },
  }
}

function createInbox() {
  return {
    nextStep: [],
    remove() {},
    replace() {},
    prepend() {},
  }
}

function createApplyHarness({ fs: fileSystem, workingDirectory } = {}) {
  const handlers = new Map()
  const warns = []
  const ctx = {
    get(name) {
      if (name === 'fs') return fileSystem
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    effect(run) { return run() },
    on(name, listener) { handlers.set(name, listener); return () => {} },
    logger: { info() {}, warn(...args) { warns.push(args.join(' ')) } },
  }
  return { ctx, handlers, warns }
}

function createPreStepContext(harness) {
  const ctx = {
    get: harness.ctx.get,
    effect: run => run(),
    on: (name, listener) => { harness.handlers.set(name, listener); return () => {} },
    logger: harness.ctx.logger,
  }
  return ctx
}

function applyWithHarness(harness, config) {
  const ctx = createPreStepContext(harness)
  apply(ctx, config)
  const preStep = harness.handlers.get('agent/pre-step')
  assert.equal(typeof preStep, 'function', 'pre-step handler must be registered')
  return preStep
}

function createPromptAgent(cwd) {
  const inbox = createInbox()
  const agent = {
    id: 'regression-agent',
    inbox,
    session: {
      header: { cwd },
      surface: { nodes: [] },
      eventAt: () => undefined,
      snapshotEvents: () => [],
    },
  }
  const userMessage = {
    id: 'user-1',
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  }
  return { agent, userMessage }
}

function createReconcileAgent(cwd, changes = undefined) {
  const nodes = []
  const events = new Map()
  if (changes !== undefined) {
    nodes.push(1)
    events.set(1, {
      type: 'user/message',
      data: { source: { kind: 'agent-instructions', form: 'instructions', changes } },
    })
  }
  const session = {
    header: { cwd },
    surface: { nodes },
    eventAt: seq => events.get(seq),
  }
  return { agent: { session }, session }
}

function desiredText(decision) {
  const message = decision.messages.find(item => item?.source?.kind === 'agent-instructions')
  assert.ok(message, 'expected an injected agent-instructions context message')
  return message.content.map(part => part.text ?? '').join('\n')
}

async function run() {
  // AI-01 + AI-05 (insertion path): live workingDirectory cwd refresh and field preservation.
  await test('AI-01 workingDirectory cwd change refreshes baseline (and preserves startsRequestSeries)', async () => {
    const oldCwd = makeTempDir('old-cwd')
    const newCwd = makeTempDir('new-cwd')
    fs.writeFileSync(path.join(oldCwd, 'AGENTS.md'), 'OLD CWD INSTRUCTIONS')
    fs.writeFileSync(path.join(newCwd, 'AGENTS.md'), 'NEW CWD INSTRUCTIONS')
    let currentCwd = oldCwd
    const harness = createApplyHarness({
      fs: createNodeFs(),
      workingDirectory: {
        get: () => currentCwd,
        host: () => undefined,
        ensure: async () => currentCwd,
      },
    })
    const preStep = applyWithHarness(harness, {
      scanGlobal: false,
      scanProject: false,
      scanParents: false,
      scanCwd: true,
      dshHome: path.join(oldCwd, '.dsh'),
      agentsHome: path.join(oldCwd, '.agents'),
    })
    const { agent, userMessage } = createPromptAgent(oldCwd)
    const signal = new AbortController().signal
    const first = await preStep(
      { agent, messages: [userMessage], step: 2, signal },
      async () => ({ kind: 'enter', messages: [userMessage], startsRequestSeries: true }),
    )
    assert.ok(desiredText(first).includes('OLD CWD INSTRUCTIONS'), 'first injection must use header/workingDirectory cwd')
    assert.equal(first.startsRequestSeries, true, 'insertion path must preserve startsRequestSeries')

    currentCwd = newCwd
    const second = await preStep(
      { agent, messages: [userMessage], step: 2, signal },
      async () => ({ kind: 'enter', messages: [userMessage], startsRequestSeries: true }),
    )
    const secondText = desiredText(second)
    assert.ok(secondText.includes('NEW CWD INSTRUCTIONS'), 'cwd change must load the new directory instructions')
    assert.ok(!secondText.includes('OLD CWD INSTRUCTIONS'), 'old directory instructions must not remain active')
    assert.equal(second.startsRequestSeries, true, 'insertion path must preserve startsRequestSeries after cwd change')
  })

  // AI-02: home resolution without HOME and with DSH env overrides; only proper ~ prefixes expand.
  await test('AI-02 home resolution honors DSH_HOME/DSH_AGENTS_HOME, os.homedir and only ~ prefixes', async () => {
    assert.equal(expandHomePath('~otheruser'), '~otheruser', '~otheruser must not be expanded')
    assert.equal(expandHomePath('~'), os.homedir(), 'bare ~ must expand to os.homedir()')
    assert.equal(expandHomePath('~/nested'), path.join(os.homedir(), 'nested'), '~/ prefix must expand with os.homedir()')
    const saved = {
      HOME: process.env.HOME,
      DSH_HOME: process.env.DSH_HOME,
      DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
    }
    try {
      delete process.env.HOME
      const dshEnv = makeTempDir('dsh-env')
      const agentsEnv = makeTempDir('agents-env')
      process.env.DSH_HOME = dshEnv
      process.env.DSH_AGENTS_HOME = agentsEnv
      const config = normalizeConfig({})
      const dsh = resolveDshHome(config)
      const agents = resolveAgentsHome(config)
      assert.equal(dsh.path, path.resolve(dshEnv), 'default dshHome must follow DSH_HOME without HOME')
      assert.equal(dsh.display, '$DSH_HOME', 'DSH_HOME display must stay symbolic')
      assert.equal(agents.path, path.resolve(agentsEnv), 'default agentsHome must follow DSH_AGENTS_HOME')
      assert.equal(agents.display, '$AGENTS_HOME', 'DSH_AGENTS_HOME display must stay symbolic')
      const cwd = makeTempDir('home-cwd')
      const dirs = scanDirectories(
        { ...config, scanCwd: false, scanProject: false, scanParents: false },
        cwd,
      )
      assert.equal(dirs[0]?.dir, path.resolve(dshEnv), 'global scan must use DSH_HOME')
      assert.equal(dirs[1]?.dir, path.resolve(agentsEnv), 'agents-global scan must use DSH_AGENTS_HOME')
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  // AI-03: removing a global candidate removes its visible copy and never resurrects it.
  await test('AI-03 removed global candidate is removed and not resurrected', async () => {
    const dshHome = makeTempDir('removed-dsh')
    const agentsHome = makeTempDir('removed-agents')
    const cwd = makeTempDir('removed-cwd')
    fs.writeFileSync(path.join(dshHome, 'AGENTS.md'), 'CURRENT AGENTS')
    fs.writeFileSync(path.join(dshHome, 'CLAUDE.md'), 'STALE CLAUDE CONTENT')
    const config = normalizeConfig({
      scanCwd: false,
      scanProject: false,
      scanParents: false,
      scanGlobal: true,
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
      dshHome,
      agentsHome,
    })
    const claudePath = path.join(dshHome, 'CLAUDE.md')
    const { agent } = createReconcileAgent(cwd, [{
      action: 'set',
      scope: 'user-global\u0000CLAUDE.md',
      path: claudePath,
      digest: instructionContentSha1('STALE CLAUDE CONTENT'),
    }])
    const removed = await reconcileInstructionContext(
      agent,
      config,
      new WeakMap(),
      undefined,
      { authorityMessages: [], scopeMessages: [], touchedPaths: [], includeBaselineScopes: true },
    )
    assert.ok(removed !== undefined, 'stale visible candidate must produce a removal context')
    const text = removed.context.content.map(part => part.text ?? '').join('\n')
    assert.ok(text.includes('Instructions removed:'), 'removal heading must be rendered')
    assert.ok(!text.includes('STALE CLAUDE CONTENT'), 'removed candidate content must not be re-injected')

    const authorityRemoval = {
      content: [{ type: 'text', text: '' }],
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        changes: [{ action: 'remove', scope: 'user-global\u0000CLAUDE.md', path: claudePath }],
      },
    }
    const { agent: agent2 } = createReconcileAgent(cwd)
    const resurrected = await reconcileInstructionContext(
      agent2,
      config,
      new WeakMap(),
      undefined,
      { authorityMessages: [authorityRemoval], scopeMessages: [], touchedPaths: [], includeBaselineScopes: false },
    )
    assert.equal(resurrected, undefined, 'a removed global candidate must not be re-added')
  })

  // AI-04: dynamic touched-directory discovery follows scan layer flags.
  await test('AI-04 touched nested instructions respect scanCwd/scanProject/scanParents', async () => {
    const cwd = makeTempDir('touched-cwd')
    const sub = path.join(cwd, 'sub')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'AGENTS.md'), 'NESTED TOUCHED INSTRUCTIONS')
    const baseConfig = normalizeConfig({
      scanCwd: true,
      scanProject: false,
      scanParents: false,
      scanGlobal: false,
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
    })
    const { agent } = createReconcileAgent(cwd)
    const enabled = await reconcileInstructionContext(
      agent,
      baseConfig,
      new WeakMap(),
      undefined,
      {
        authorityMessages: [],
        scopeMessages: [],
        touchedPaths: [path.join(sub, 'file.ts')],
        includeBaselineScopes: true,
      },
    )
    assert.ok(enabled !== undefined, 'touched nested instructions should load while scanCwd is on')
    assert.ok(
      enabled.context.content.map(part => part.text ?? '').join('\n').includes('NESTED TOUCHED INSTRUCTIONS'),
      'scanCwd on must inject the touched nested instructions',
    )
    const disabled = await reconcileInstructionContext(
      agent,
      { ...baseConfig, scanCwd: false },
      new WeakMap(),
      undefined,
      {
        authorityMessages: [],
        scopeMessages: [],
        touchedPaths: [path.join(sub, 'file.ts')],
        includeBaselineScopes: true,
      },
    )
    assert.equal(disabled, undefined, 'all project-type scan layers off must not inject touched nested instructions')
  })

  // AI-05: cleaning another provider's workspace message also preserves decision fields.
  await test('AI-05 pre-step decision cleanup preserves startsRequestSeries', async () => {
    const cwd = makeTempDir('cleaned-cwd')
    const harness = createApplyHarness({ fs: undefined, workingDirectory: undefined })
    const preStep = applyWithHarness(harness, {
      scanGlobal: false,
      scanProject: false,
      scanParents: false,
      scanCwd: false,
    })
    const { agent, userMessage } = createPromptAgent(cwd)
    const builtinMessage = {
      id: 'builtin-1',
      role: 'user',
      content: [{ type: 'text', text: 'builtin workspace instructions' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
    }
    const signal = new AbortController().signal
    const decision = await preStep(
      { agent, messages: [userMessage], step: 2, signal },
      async () => ({
        kind: 'enter',
        messages: [builtinMessage, userMessage],
        startsRequestSeries: true,
      }),
    )
    assert.deepEqual(decision.messages, [userMessage], 'other provider workspace context must be stripped')
    assert.equal(decision.startsRequestSeries, true, 'cleanup path must preserve startsRequestSeries')
  })

  // AI-07: explicit empty arrays and zero budgets are preserved; invalid values fall back.
  await test('AI-07 empty candidate arrays and zero budgets are preserved (pipeline and core)', async () => {
    const normalized = normalizeConfig({
      instructionFileCandidates: [],
      localInstructionFileCandidates: [],
      projectRootMarkers: [],
      maxBytes: 0,
      maxSourceBytes: 0,
    })
    assert.deepEqual(normalized.instructionFileCandidates, [], 'empty instruction candidates must stay empty')
    assert.deepEqual(normalized.localInstructionFileCandidates, [], 'empty local candidates must stay empty')
    assert.deepEqual(normalized.projectRootMarkers, [], 'empty root markers must stay empty')
    assert.equal(normalized.maxBytes, 0, 'maxBytes=0 disables and must be preserved')
    assert.equal(normalized.maxSourceBytes, 0, 'maxSourceBytes=0 disables and must be preserved')
    assert.equal(normalizeConfig({ maxBytes: -1 }).maxBytes, 65536, 'negative maxBytes falls back')
    assert.equal(normalizeConfig({ maxSourceBytes: 1.5 }).maxSourceBytes, 1048576, 'fractional maxSourceBytes falls back')
    assert.equal(normalizeConfig({ maxBytes: Number.NaN }).maxBytes, 65536, 'NaN maxBytes falls back')
    assert.equal(normalizeConfig({ maxSourceBytes: Infinity }).maxSourceBytes, 1048576, 'Infinity maxSourceBytes falls back')

    const core = normalizeComponents({
      'agent-instructions-plus': {
        instructionFileCandidates: [],
        localInstructionFileCandidates: [],
        projectRootMarkers: [],
        maxBytes: 0,
        maxSourceBytes: 0,
      },
    })['agent-instructions-plus']
    assert.deepEqual(core.instructionFileCandidates, [], 'core must preserve empty candidate arrays')
    assert.deepEqual(core.localInstructionFileCandidates, [], 'core must preserve empty local candidate arrays')
    assert.deepEqual(core.projectRootMarkers, [], 'core must preserve empty root markers')
    assert.equal(core.maxBytes, 0, 'core must preserve maxBytes=0')
    assert.equal(core.maxSourceBytes, 0, 'core must preserve maxSourceBytes=0')
  })

  // AI-08: a read failure rolls back the whole same-directory candidate group.
  await test('AI-08 read failure rolls back the whole candidate group', async () => {
    const cwd = '/proj'
    const config = normalizeConfig({
      scanCwd: true,
      scanProject: false,
      scanParents: false,
      scanGlobal: false,
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      localInstructionFileCandidates: [],
      maxBytes: 65536,
      maxSourceBytes: 1048576,
    })
    const entries = new Map([
      ['/proj/AGENTS.md', { content: 'NEW A' }],
      ['/proj/CLAUDE.md', { content: 'NEW B', failRead: true }],
    ])
    const { agent, session } = createReconcileAgent(cwd, [
      { action: 'set', scope: '.\u0000AGENTS.md', path: 'AGENTS.md', digest: instructionContentSha1('OLD A') },
      { action: 'set', scope: '.\u0000CLAUDE.md', path: 'CLAUDE.md', digest: instructionContentSha1('OLD B') },
    ])
    const cache = new WeakMap()
    const result = await reconcileInstructionContext(
      agent,
      config,
      cache,
      createMemoFs(entries),
      { authorityMessages: [], scopeMessages: [], touchedPaths: [], includeBaselineScopes: true },
    )
    assert.equal(result, undefined, 'partial group updates must not be published on read failure')
    const states = cache.get(session)
    assert.ok(states === undefined || states.size === 0, 'rollback must not commit version cache states')
  })

  // AI-09: legacy discovery and preview helpers match the baseline pipeline.
  await test('AI-09 discoverInstructionFiles and previewRoots match the main pipeline', async () => {
    const dshHome = makeTempDir('discover-dsh')
    const agentsHome = makeTempDir('discover-agents')
    const cwd = makeTempDir('discover-cwd')
    fs.writeFileSync(path.join(dshHome, 'AGENTS.md'), 'HOME A')
    fs.writeFileSync(path.join(dshHome, 'CLAUDE.md'), 'HOME C')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'CWD A')
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'CWD C')
    const config = normalizeConfig({
      scanCwd: true,
      scanProject: false,
      scanParents: false,
      scanGlobal: true,
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      localInstructionFileCandidates: [],
      dshHome,
      agentsHome,
      maxBytes: 65536,
      maxSourceBytes: 1048576,
    })
    const discovered = discoverInstructionFiles(config, cwd, 1048576)
    const loaded = await loadBaselineInstructionSet(config, cwd, undefined)
    assert.ok(loaded !== undefined, 'baseline loader must load the fixture files')
    assert.deepEqual(
      discovered.map(file => [file.displayPath, file.content]),
      loaded.observed.map(file => [file.displayPath, file.content]),
      'discoverInstructionFiles must match the baseline loader order, display paths, and candidates',
    )
    assert.ok(discovered.some(file => file.displayPath === path.join(dshHome, 'CLAUDE.md')),
      'global candidate CLAUDE.md must be discovered')
    assert.deepEqual(
      previewRoots(config, cwd),
      scanDirectories(config, cwd).map(entry => ({ dir: entry.dir, source: entry.source, rank: entry.rank })),
      'previewRoots must mirror scanDirectories',
    )
  })

  // AI-10: scanParents uses the platform filesystem root as display base.
  await test('AI-10 scanParents display base uses the platform root', async () => {
    const cwd = makeTempDir('parents-cwd')
    const config = normalizeConfig({
      scanCwd: true,
      scanProject: false,
      scanParents: true,
      scanGlobal: false,
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
    })
    const expectedRoot = path.parse(path.resolve(cwd)).root
    assert.equal(scanDisplayBase(config, cwd), expectedRoot, 'scanDisplayBase must return the platform root')
    if (process.platform !== 'win32') {
      assert.equal(expectedRoot, '/', 'posix root is /')
    }
    const dirs = buildScanDirectories(config, cwd)
    assert.ok(dirs.length >= 2, 'scanParents must include ancestors and cwd')
    for (const entry of dirs) {
      assert.equal(entry.displayBase, expectedRoot, 'every parents-mode directory must share the platform root base')
    }
  })

  // AI-06: provider-aware project root discovery.
  await test('AI-06 project root discovery goes through the fileSystem provider', async () => {
    const entries = new Map([
      ['/fake/proj/.git', { type: 'directory' }],
      ['/fake/proj/AGENTS.md', { content: 'PROVIDER ROOT' }],
      ['/fake/proj/sub/AGENTS.md', { content: 'PROVIDER SUB' }],
    ])
    const config = normalizeConfig({
      scanCwd: true,
      scanProject: true,
      scanParents: false,
      scanGlobal: false,
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
      maxBytes: 65536,
      maxSourceBytes: 1048576,
    })
    const loaded = await loadBaselineInstructionSet(config, '/fake/proj/sub', createMemoFs(entries))
    assert.ok(loaded !== undefined, 'provider-backed baseline must load')
    const text = loaded.rendered.text
    assert.ok(text.includes('PROVIDER ROOT'), 'marker-bearing ancestor must be discovered through the provider')
    assert.ok(text.includes('PROVIDER SUB'), 'cwd file must load through the provider')
    assert.ok(text.indexOf('PROVIDER ROOT') < text.indexOf('PROVIDER SUB'), 'project root must render before cwd')
  })

  // AI-06: remote execution host skips local reads and warns once.
  await test('AI-06 remote execution host skips local instructions and warns once', async () => {
    const cwd = makeTempDir('remote-cwd')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'LOCAL INSTRUCTIONS MUST NOT BE USED')
    const nodeFs = createNodeFs()
    const remoteHost = { id: 'remote-regression', cwd: '/remote' }
    const harness = createApplyHarness({
      fs: nodeFs,
      workingDirectory: {
        get: () => cwd,
        host: () => remoteHost,
        ensure: async () => cwd,
      },
    })
    const preStep = applyWithHarness(harness, {
      scanGlobal: false,
      scanProject: false,
      scanParents: false,
      scanCwd: true,
      dshHome: path.join(cwd, '.dsh'),
      agentsHome: path.join(cwd, '.agents'),
    })
    const { agent, userMessage } = createPromptAgent(cwd)
    const signal = new AbortController().signal
    for (let i = 0; i < 2; i += 1) {
      const decision = await preStep(
        { agent, messages: [userMessage], step: 2, signal },
        async () => ({ kind: 'enter', messages: [userMessage], startsRequestSeries: true }),
      )
      assert.deepEqual(decision.messages, [userMessage], 'remote host must not inject local instructions')
    }
    assert.equal(nodeFs.calls(), 0, 'remote host must not probe the local filesystem')
    assert.equal(
      harness.warns.filter(line => line.includes('remote-regression')).length,
      1,
      'remote host skip should warn once per host switch',
    )
  })
}

try {
  await run()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  cleanup()
}

if (process.exitCode !== 1) {
  console.log(`all ${checks} checks passed`)
}
