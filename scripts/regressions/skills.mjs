/**
 * 回归测试：skill-filesystem 审查修复（SF-01/02/03/04/05/06/07/08/09/11/12）。
 *
 * 运行：node --experimental-transform-types scripts/regressions/skills.mjs
 * 使用 src/*.ts，避免依赖 lib/ 的构建时机；临时目录统一在 os.tmpdir() 下创建并清理。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import chokidar from 'chokidar'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const {
  computeRoots,
  makeSkillProvider,
  resolveAgentsHome,
  resolveDshHome,
  resolveUserHome,
} = await import('../../src/components/skill-filesystem/provider.ts')
const { SkillWatcher } = await import('../../src/components/skill-filesystem/watcher.ts')
const skillBundle = await import('../../src/components/skill-filesystem/index.ts')
const { readFile, readdir, stat } = await import('node:fs/promises')

const checks = []
const tempDirs = []

function tempDir(prefix = 'dsh-skill-reg-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function cleanupTemps() {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

async function check(name, fn) {
  try {
    await fn()
    checks.push({ name, ok: true })
    console.log(`ok ${checks.length} - ${name}`)
  } catch (error) {
    checks.push({ name, ok: false })
    console.error(`not ok - ${name}`)
    console.error(error?.stack ?? String(error))
  }
}

async function waitFor(predicate, message, timeoutMs = 2500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for ${message}`)
}

function defaultConfig(overrides = {}) {
  return {
    scanCwd: true,
    scanProject: false,
    scanParents: false,
    scanGlobal: false,
    parentDirs: [{ name: '.pi' }],
    ...overrides,
  }
}

function fakeFs(statImpl, listDirImpl) {
  return {
    async resolve(path) { return path },
    async stat(path) { return statImpl(path) },
    async readText() { return '' },
    async listDir(path) { return listDirImpl ? listDirImpl(path) : [] },
  }
}

try {
  await check('SF-01 rank 分层：cwd 100+ / project 200+ / global 400+', async () => {
    const proj = tempDir('reg-rank-')
    const fs = fakeFs(path => path === join(proj, '.git') ? {} : undefined)
    const roots = await computeRoots(
      { scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true, parentDirs: [{ name: '.dsh' }, { name: '.agents' }, { name: '.pi' }] },
      join(proj, 'sub'),
      { fs, home: () => '/home-sentinel' },
    )
    const got = roots.map(root => ({ source: root.source, rank: root.rank, root: root.root }))
    assert.deepEqual(got, [
      { source: 'cwd', rank: 100, root: join(proj, 'sub', '.dsh', 'skills') },
      { source: 'cwd', rank: 101, root: join(proj, 'sub', '.agents', 'skills') },
      { source: 'cwd', rank: 102, root: join(proj, 'sub', '.pi', 'skills') },
      { source: 'project', rank: 200, root: join(proj, '.dsh', 'skills') },
      { source: 'project', rank: 201, root: join(proj, '.agents', 'skills') },
      { source: 'project', rank: 202, root: join(proj, '.pi', 'skills') },
      { source: 'global', rank: 400, root: join('/home-sentinel', '.dsh', 'skills') },
      { source: 'global', rank: 401, root: join('/home-sentinel', '.agents', 'skills') },
      { source: 'global', rank: 402, root: join('/home-sentinel', '.pi', 'skills') },
    ])
    assert.ok(roots.filter(root => root.source === 'cwd' || root.source === 'project').every(root => root.rank < 250), 'project/cwd ranks must stay below RUNTIME_RANK=250')
    assert.ok(roots.filter(root => root.source === 'global').every(root => root.rank >= 400 && root.rank < 600), 'user/global ranks must stay in the 400..599 band')
  })

  await check('SF-01 parents：24 层全部 <250 且逐层递增', async () => {
    const cwd = join('/r', ...Array.from({ length: 30 }, (_, i) => `d${i + 1}`))
    const fs = fakeFs(() => undefined)
    const roots = await computeRoots(
      { scanCwd: false, scanProject: false, scanParents: true, scanGlobal: false, parentDirs: [{ name: '.agents' }] },
      cwd,
      { fs },
    )
    assert.equal(roots.length, 24, 'scanParents must walk at most 24 ancestors')
    assert.ok(roots.every(root => root.source === 'parents'))
    assert.deepEqual(roots.map(root => root.rank), Array.from({ length: 24 }, (_, depth) => 200 + depth))
    assert.ok(roots.every(root => root.rank < 250), 'every parents rank must stay below 250')
    assert.equal(roots[0].root, join(dirname(cwd), '.agents', 'skills'))
  })

  await check('SF-01 大 parentDirs：rank 仍封顶在 199/249/599', async () => {
    const proj = tempDir('reg-many-')
    const fs = fakeFs(path => path === join(proj, '.git') ? {} : undefined)
    const parentDirs = Array.from({ length: 220 }, (_, i) => ({ name: `.p${i}` }))
    const roots = await computeRoots(
      { scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true, parentDirs },
      join(proj, 'sub'),
      { fs, home: () => '/home-many' },
    )
    const bySource = { cwd: [], project: [], global: [] }
    for (const root of roots) bySource[root.source].push(root.rank)
    assert.equal(bySource.cwd.length, 220)
    assert.equal(bySource.project.length, 220)
    assert.equal(bySource.global.length, 220)
    assert.equal(bySource.cwd[0], 100)
    assert.equal(bySource.project[0], 200)
    assert.equal(bySource.global[0], 400)
    assert.ok(bySource.cwd.every(rank => rank >= 100 && rank <= 199), 'cwd ranks must never cross project tier')
    assert.ok(bySource.project.every(rank => rank >= 200 && rank < 250), 'project ranks must stay below runtime 250')
    assert.ok(bySource.global.every(rank => rank >= 400 && rank < 600), 'global ranks must stay below bundled 600')
  })

  await check('SF-08 标准根兜底：cwd/project/home 的 .dsh 与 .agents 均被扫描', async () => {
    const proj = tempDir('reg-std-')
    const fs = fakeFs(path => path === join(proj, '.git') ? {} : undefined)
    const roots = await computeRoots(
      { scanCwd: true, scanProject: true, scanParents: false, scanGlobal: true, parentDirs: [{ name: '.dsh' }, { name: '.agents' }] },
      join(proj, 'sub'),
      { fs, home: () => '/home-std' },
    )
    const paths = roots.map(root => root.root)
    for (const expected of [
      join(proj, 'sub', '.dsh', 'skills'),
      join(proj, 'sub', '.agents', 'skills'),
      join(proj, '.dsh', 'skills'),
      join(proj, '.agents', 'skills'),
      join('/home-std', '.dsh', 'skills'),
      join('/home-std', '.agents', 'skills'),
    ]) {
      assert.ok(paths.includes(expected), `standard root must be scanned as fallback: ${expected}`)
    }
    assert.equal(new Set(paths).size, paths.length, 'roots must be deduplicated')
  })

  await check('SF-05 DSH home/agents home 解析与 env 回退', async () => {
    const base = tempDir('reg-homes-')
    const dsh = join(base, 'dsh-data')
    const agents = join(base, 'agents-data')
    assert.equal(resolveDshHome({ get: name => name === 'dshHomePath' ? () => dsh : undefined }), resolve(dsh))
    assert.equal(resolveUserHome({ get: () => undefined }), homedir(), 'resolveUserHome must be the OS home')
    const oldDsh = process.env.DSH_HOME
    const oldAgents = process.env.DSH_AGENTS_HOME
    try {
      process.env.DSH_HOME = dsh
      process.env.DSH_AGENTS_HOME = agents
      assert.equal(resolveDshHome({ get: () => undefined }), resolve(dsh), 'DSH_HOME must be used as the DSH home itself')
      assert.equal(resolveAgentsHome({ get: () => undefined }), resolve(agents), 'DSH_AGENTS_HOME must override ~/.agents')
      delete process.env.DSH_HOME
      delete process.env.DSH_AGENTS_HOME
      assert.equal(resolveDshHome({ get: () => undefined }), resolve(join(homedir(), '.dsh')))
      assert.equal(resolveAgentsHome({ get: () => undefined }), resolve(join(homedir(), '.agents')))
    } finally {
      if (oldDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldDsh
      if (oldAgents === undefined) delete process.env.DSH_AGENTS_HOME; else process.env.DSH_AGENTS_HOME = oldAgents
    }
  })

  await check('SF-05 computeRoots：.dsh/.agents 使用 dshHome/agentsHome，自定义父目录用 OS home', async () => {
    const base = tempDir('reg-homes-roots-')
    const dshHome = join(base, 'dsh-home')
    const agentsHome = join(base, 'agents-home')
    const osHome = join(base, 'os-home')
    const fs = fakeFs(() => undefined)
    const roots = await computeRoots(
      { scanCwd: false, scanProject: false, scanParents: false, scanGlobal: true, parentDirs: [{ name: '.dsh' }, { name: '.agents' }, { name: '.pi' }] },
      join(base, 'proj'),
      { fs, home: () => osHome, dshHome: () => dshHome, agentsHome: () => agentsHome },
    )
    assert.deepEqual(roots.map(root => ({ root: root.root, rank: root.rank })), [
      { root: join(dshHome, 'skills'), rank: 400 },
      { root: join(agentsHome, 'skills'), rank: 401 },
      { root: join(osHome, '.pi', 'skills'), rank: 402 },
    ])
  })

  await check('SF-06 remote host：不返回本机技能且为 complete 空观察', async () => {
    const work = tempDir('reg-host-')
    const root = join(work, '.pi', 'skills')
    const demoDir = join(root, 'demo')
    const calls = []
    const fs = {
      async resolve(path) { calls.push('resolve'); return path },
      async stat(path) { calls.push('stat'); return (path === root || path === demoDir) ? { type: 'directory' } : undefined },
      async readText() { calls.push('read'); return '---\nname: demo\ndescription: d\n---\nbody' },
      async listDir(path) { calls.push('listDir'); return path === root ? [{ type: 'directory', name: 'demo', target: { displayPath: demoDir } }] : [] },
    }
    const provider = makeSkillProvider(() => defaultConfig(), { fs, home: () => '/home-host' })
    const local = await provider.list({ cwd: work })
    assert.ok(Array.isArray(local) && local.map(c => c.name).join(',') === 'demo', 'local lookup must return the local skill')
    assert.equal(local[0].rank, 100)
    calls.length = 0
    const remote = await provider.list({ cwd: work, host: 'remote-1', hostIsOnlyMachine: true })
    assert.deepEqual(remote, { candidates: [], complete: true }, 'remote host lookup must be an empty complete observation')
    assert.equal(calls.length, 0, 'remote host lookup must not touch the local filesystem')
    const candidate = { name: 'demo', locator: { root, path: join(demoDir, 'SKILL.md') } }
    assert.equal(await provider.get(candidate, { host: 'remote-1' }), undefined, 'remote host get must not read local files')
    assert.equal(calls.length, 0)
  })

  await check('SF-07 root fs 错误：stat/listDir 抛错 -> complete:false，缺根 -> []', async () => {
    const work = tempDir('reg-errors-')
    const root = join(work, '.pi', 'skills')
    const okProvider = (fs) => makeSkillProvider(() => defaultConfig(), { fs, home: () => '/home-err' })
    const missing = okProvider(fakeFs(() => undefined))
    const absent = await missing.list({ cwd: work })
    assert.ok(Array.isArray(absent), 'missing root is a complete empty array observation')
    assert.deepEqual(absent, [])
    const statError = okProvider(fakeFs(path => { throw new Error(path === root ? 'EACCES' : 'unexpected') }))
    assert.deepEqual(await statError.list({ cwd: work }), { candidates: [], complete: false }, 'stat failure must mark observation incomplete')
    const dirError = okProvider({
      async resolve(path) { return path },
      async stat(path) { return path === root ? { type: 'directory' } : undefined },
      async readText() { return '' },
      async listDir() { throw new Error('EACCES') },
    })
    assert.deepEqual(await dirError.list({ cwd: work }), { candidates: [], complete: false }, 'listDir failure must mark observation incomplete')
    const partial = makeSkillProvider(() => defaultConfig({ parentDirs: [{ name: '.pi' }, { name: '.other' }] }), {
      fs: {
        async resolve(path) { return path },
        async stat(path) { return path === root || path === join(work, '.other', 'skills') ? { type: 'directory' } : undefined },
        async readText(path) { return path === join(root, 'demo', 'SKILL.md') ? '---\nname: demo\ndescription: d\n---\nbody' : '' },
        async listDir(path) {
          if (path === root) return [{ type: 'directory', name: 'demo', target: { displayPath: join(root, 'demo') } }]
          throw new Error('EACCES')
        },
      },
      home: () => '/home-err',
    })
    const partialResult = await partial.list({ cwd: work })
    assert.equal(partialResult.complete, false, 'one failed root must make the observation incomplete')
    assert.deepEqual(partialResult.candidates.map(c => c.name), ['demo'], 'healthy roots still contribute candidates')
  })

  await check('SF-02 watcher：打开中 detach 会关闭已打开的 handle 且无残留', async () => {
    const dir = tempDir('reg-watch-detach-')
    const orig = SkillWatcher.prototype.openRootWatcher
    let opened = 0
    let closed = 0
    SkillWatcher.prototype.openRootWatcher = async function (state, mode) {
      const handle = await orig.call(this, state, mode)
      opened += 1
      return { close: async () => { closed += 1; await handle.close() } }
    }
    const watcher = new SkillWatcher(() => {}, { warn() {} }, { stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      const [first, second] = await Promise.all([watcher.observeRoots([dir], 'A'), watcher.observeRoots([], 'A')])
      assert.equal(first, true)
      assert.equal(second, true)
      assert.equal(opened, 1)
      assert.equal(closed, 1, 'detaching while open must close the handle')
      assert.equal(watcher.states.size, 0)
      assert.equal(watcher.refs.size, 0)
    } finally {
      try { await watcher.dispose() } finally { SkillWatcher.prototype.openRootWatcher = orig }
    }
  })

  await check('SF-02 watcher：dispose 等待打开中的 handle 并关闭它', async () => {
    const dir = tempDir('reg-watch-dispose-')
    const orig = SkillWatcher.prototype.openRootWatcher
    let releaseGate
    const gate = new Promise(resolve => { releaseGate = resolve })
    let opened = 0
    let closed = 0
    SkillWatcher.prototype.openRootWatcher = async function (state, mode) {
      const handle = await orig.call(this, state, mode)
      opened += 1
      await gate
      return { close: async () => { closed += 1; await handle.close() } }
    }
    const watcher = new SkillWatcher(() => {}, { warn() {} }, { stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      const observing = watcher.observeRoots([dir], 'A')
      await waitFor(() => opened === 1, 'in-flight watcher open')
      let disposed = false
      const disposing = watcher.dispose().then(() => { disposed = true })
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(disposed, false, 'dispose must wait for the in-flight open/cleanup')
      releaseGate()
      await observing
      await disposing
      assert.equal(disposed, true)
      assert.equal(opened, 1)
      assert.equal(closed, 1, 'dispose must close a handle opened during teardown')
      assert.equal(watcher.states.size, 0)
    } finally {
      releaseGate()
      try { await watcher.dispose() } finally { SkillWatcher.prototype.openRootWatcher = orig }
    }
  })

  await check('SF-03 watcher：打开失败后下一次 observeRoots 重试并恢复', async () => {
    const dir = tempDir('reg-watch-retry-')
    const orig = SkillWatcher.prototype.openRootWatcher
    let opens = 0
    let closed = 0
    SkillWatcher.prototype.openRootWatcher = async function (state, mode) {
      opens += 1
      if (opens === 1) throw new Error('simulated EMFILE')
      const handle = await orig.call(this, state, mode)
      return { close: async () => { closed += 1; await handle.close() } }
    }
    const warnings = []
    const watcher = new SkillWatcher(() => {}, { warn(message) { warnings.push(message) } }, { stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      assert.equal(await watcher.observeRoots([dir], 'A'), false, 'first failed open makes observation incomplete')
      assert.equal(opens, 1)
      const state = watcher.states.get(dir)
      assert.equal(state?.handle, undefined)
      assert.equal(state?.unhealthy, true)
      assert.ok(warnings.length >= 1)
      assert.equal(await watcher.observeRoots([dir], 'A'), true, 'second observation retries and succeeds')
      assert.equal(opens, 2)
      assert.ok(watcher.states.get(dir)?.handle, 'watcher must be armed after retry')
      assert.equal(watcher.states.get(dir)?.unhealthy, false)
      await watcher.dispose()
      assert.equal(closed, 1, 'dispose must close the recovered watcher')
    } finally {
      try { await watcher.dispose() } finally { SkillWatcher.prototype.openRootWatcher = orig }
    }
  })

  await check('SF-04 watcher：多 owner 保留 roots，任一工作区变化仍 invalidate', async () => {
    const dirA = tempDir('reg-watch-a-')
    const dirB = tempDir('reg-watch-b-')
    let invalidations = 0
    const watcher = new SkillWatcher(() => { invalidations += 1 }, undefined, { stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      assert.equal(await watcher.observeRoots([dirA], 'A'), true)
      assert.equal(await watcher.observeRoots([dirB], 'B'), true)
      assert.deepEqual([...watcher.owners.keys()], ['A', 'B'])
      assert.ok(watcher.states.has(dirA), 'workspace A roots must remain watched after B is observed')
      assert.ok(watcher.states.has(dirB))
      writeFileSync(join(dirA, 'added.md'), 'x')
      await waitFor(() => invalidations >= 1, 'invalidation after a file change in workspace A')
      const afterA = invalidations
      writeFileSync(join(dirB, 'added.md'), 'x')
      await waitFor(() => invalidations > afterA, 'invalidation after a file change in workspace B')
    } finally {
      await watcher.dispose()
    }
  })

  await check('SF-09 watcher close 后保留 error listener，迟到 error 不抛', async () => {
    const dir = tempDir('reg-watch-close-')
    const origWatch = chokidar.watch
    const created = []
    chokidar.watch = (...args) => { const watcher = origWatch(...args); created.push(watcher); return watcher }
    const watcher = new SkillWatcher(() => {}, undefined, { stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      assert.equal(await watcher.observeRoots([dir], 'A'), true)
      assert.equal(created.length, 1)
      await watcher.dispose()
      const raw = created[0]
      assert.ok(raw.listenerCount('error') >= 1, 'close must re-attach an error listener')
      assert.doesNotThrow(() => {
        raw.emit('error', Object.assign(new Error('late EPERM'), { code: 'EPERM' }))
      }, 'an error emitted after close must not become uncaught')
    } finally {
      chokidar.watch = origWatch
      await watcher.dispose()
    }
  })

  await check('SF-11 fs/observed：非技能路径/远程 host 不 invalidate，本地技能路径才 invalidate', async () => {
    const dir = tempDir('reg-observed-')
    const work = join(dir, 'work')
    const skillsRoot = join(work, '.pi', 'skills')
    mkdirSync(join(skillsRoot, 'demo'), { recursive: true })
    writeFileSync(join(skillsRoot, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nbody')
    const realFs = {
      async resolve(path) { return { displayPath: path } },
      async stat(target) { try { return await stat(target.displayPath) } catch { return undefined } },
      async readText(target) { return await readFile(target.displayPath, 'utf8') },
      async listDir(target) {
        return (await readdir(target.displayPath, { withFileTypes: true })).map(entry => ({
          type: entry.isDirectory() ? 'directory' : 'file',
          name: entry.name,
          target: { displayPath: join(target.displayPath, entry.name) },
        }))
      },
    }
    let providerFactory
    let observedListener
    let invalidations = 0
    const disposers = []
    const service = {
      registerComponent() { return () => {} },
      skillConfig() { return defaultConfig() },
      onConfigChange() { return () => {} },
    }
    const skills = { registerProvider(create) { providerFactory = create; return () => {} } }
    const get = name => name === 'skills' ? skills : name === 'dshPluginsPlus' ? service : name === 'fs' ? realFs : undefined
    const ctx = {
      get,
      inject(names, callback) {
        callback({
          get: name => names.includes(name) ? get(name) : undefined,
          effect(run) { const dispose = run(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
        })
        return () => {}
      },
      effect(run) { const dispose = run(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      on(name, listener) { if (name === 'fs/observed') observedListener = listener; return () => {} },
      logger: { info() {}, warn() {} },
    }
    skillBundle.apply(ctx)
    const control = { signal: new AbortController().signal, invalidate() { invalidations += 1 } }
    try {
      const provider = providerFactory(control)
      const listed = await provider.list({ cwd: work })
      assert.deepEqual(listed.map(c => c.name), ['demo'])
      assert.equal(typeof observedListener, 'function')
      const before = invalidations
      observedListener({ displayPath: join(skillsRoot, 'other.md') }, {}, { name: 'write', host: 'remote-1' })
      observedListener({ displayPath: join(work, 'notes.txt') }, {}, { name: 'write' })
      observedListener({ displayPath: join(skillsRoot, '.hidden.md') }, {}, { name: 'write' })
      assert.equal(invalidations, before, 'remote-host, non-skill and dot-entry writes must not invalidate')
      observedListener({ displayPath: join(skillsRoot, 'other.md') }, {}, { name: 'write' })
      assert.equal(invalidations, before + 1, 'a local skill path write must invalidate')
    } finally {
      for (const dispose of disposers) await dispose()
    }
  })

  await check('SF-12 abort：预取消不读 fs，normal 传 signal，列表中途 abort 返回 incomplete', async () => {
    const work = tempDir('reg-abort-')
    const root = join(work, '.pi', 'skills')
    const demoDir = join(root, 'demo')
    const calls = []
    const fs = {
      async resolve(path, opts) { calls.push(['resolve', Boolean(opts?.signal)]); return path },
      async stat(path, signal) { calls.push(['stat', Boolean(signal)]); return (path === root || path === demoDir) ? { type: 'directory' } : undefined },
      async readText(path, signal) { calls.push(['read', Boolean(signal)]); return '---\nname: demo\ndescription: d\n---\nbody' },
      async listDir(path, signal) { calls.push(['listDir', Boolean(signal)]); return path === root ? [{ type: 'directory', name: 'demo', target: { displayPath: demoDir } }] : [] },
    }
    const provider = makeSkillProvider(() => defaultConfig(), { fs, home: () => '/home-abort' })
    const aborted = new AbortController()
    aborted.abort()
    assert.deepEqual(await provider.list({ cwd: work, signal: aborted.signal }), [])
    assert.equal(calls.length, 0, 'pre-aborted list must not touch fs')
    const candidate = { name: 'demo', locator: { root, path: join(demoDir, 'SKILL.md') } }
    assert.equal(await provider.get(candidate, { signal: aborted.signal }), undefined)
    assert.equal(calls.length, 0, 'pre-aborted get must not touch fs')
    const active = new AbortController()
    const normal = await provider.list({ cwd: work, signal: active.signal })
    assert.deepEqual(normal.map(c => c.name), ['demo'])
    assert.ok(calls.some(([name, marked]) => name === 'resolve' && marked), 'fs.resolve must receive signal')
    assert.ok(calls.some(([name, marked]) => name === 'stat' && marked), 'fs.stat must receive signal')
    assert.ok(calls.some(([name, marked]) => name === 'listDir' && marked), 'fs.listDir must receive signal')
    assert.ok(calls.some(([name, marked]) => name === 'read' && marked), 'fs.readText must receive signal')
    const work2 = tempDir('reg-abort-mid-')
    const root1 = join(work2, '.pi', 'skills')
    const root2 = join(work2, '.other', 'skills')
    const ac = new AbortController()
    const listedDirs = []
    const fs2 = {
      async resolve(path) { return path },
      async stat(path) { return (path === root1 || path === join(root1, 'demo')) ? { type: 'directory' } : undefined },
      async readText() { ac.abort(); return '---\nname: demo\ndescription: d\n---\nbody' },
      async listDir(path) {
        listedDirs.push(path)
        return path === root1 ? [{ type: 'directory', name: 'demo', target: { displayPath: join(root1, 'demo') } }] : []
      },
    }
    const provider2 = makeSkillProvider(() => defaultConfig({ parentDirs: [{ name: '.pi' }, { name: '.other' }] }), { fs: fs2, home: () => '/home-abort' })
    const partial = await provider2.list({ cwd: work2, signal: ac.signal })
    assert.equal(partial.complete, false, 'abort mid-list must return an incomplete observation')
    assert.deepEqual(partial.candidates.map(c => c.name), ['demo'], 'already-read candidates remain usable')
    assert.ok(!listedDirs.includes(root2), 'roots after the abort must not be read')
  })

  await check('SF-12 watcher 容量：owner LRU 驱逐并 invalidate，不留 deferred', async () => {
    const dirs = [tempDir('reg-lru-a-'), tempDir('reg-lru-b-'), tempDir('reg-lru-c-')]
    let invalidations = 0
    const watcher = new SkillWatcher(() => { invalidations += 1 }, undefined, { maxProjects: 2, stabilityThresholdMs: 10, pollIntervalMs: 10 })
    try {
      await watcher.observeRoots([dirs[0]], 'A')
      await watcher.observeRoots([dirs[1]], 'B')
      await watcher.observeRoots([dirs[2]], 'C')
      assert.deepEqual([...watcher.owners.keys()], ['B', 'C'])
      assert.equal(watcher.states.size, 2)
      assert.ok(!watcher.states.has(dirs[0]), 'least-recently-used owner roots must be released')
      await waitFor(() => invalidations >= 1, 'invalidation after LRU eviction')
      assert.equal(watcher['deferred'], undefined, 'deferred queue must not exist')
    } finally {
      await watcher.dispose()
    }
  })
} finally {
  cleanupTemps()
}

const failed = checks.filter(entry => !entry.ok)
if (failed.length > 0) {
  console.error(`${failed.length} of ${checks.length} checks failed`)
  process.exit(1)
}
console.log(`all ${checks.length} checks passed`)
