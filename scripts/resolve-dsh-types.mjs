/**
 * Generate `tsconfig` paths for the DSH runtime type packages.
 *
 * `src/` imports TYPES from `@deepseek-ai/dsh-*`, `@deepseek-ai/cordis` and
 * `@deepseek-ai/schemastery`, but the running DSH installation is the only
 * place where every package exists at the version that actually executes
 * (the registry carries stale `rc`/`alpha` builds that may drift from the
 * installed runtime). Resolving from the RUNNING installation keeps the type
 * check honest — without it `tsc` reports "Cannot find module" noise that
 * masks real errors.
 *
 * Resolution is explicit-target first. A candidate must contain a complete,
 * self-contained set of type packages under its own `node_modules`; ancestor
 * lookups (which silently walked from the desktop profile into `~/node_modules`
 * and the stale `~/.local` install) are deliberately not used. Candidates, in
 * order:
 *
 *   1. `DSH_PROFILE_DIR` when it is a complete type environment (this is how
 *      the temporary `/tmp/typeenv` override works);
 *   2. `DSH_INSTALL_DIR` (the running CLI/Desktop installation anchor);
 *   3. the `@deepseek-ai/dsh` package behind `dsh` on `PATH` (resolved through
 *      symlinks);
 *   4. well-known global install roots, then this package's devDependencies.
 *
 * Missing packages, mixed roots, or `@deepseek-ai/dsh-*` versions that do not
 * match the selected installation make the script exit non-zero after writing
 * the paths, so `pnpm typecheck` cannot pass green against stale types.
 *
 * Run it before `tsc` (and after switching DSH installs):
 *   node scripts/resolve-dsh-types.mjs
 *
 * @module scripts/resolve-dsh-types
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Packages `src/` imports TYPES from (client-only packages ship no host types).
 *
 * `@deepseek-ai/schemastery` is deliberately absent: `src/` imports it for its
 * RUNTIME (`z.object(...)`), so mapping it to the running installation's
 * `lib/types/index.d.ts` would make the bundler resolve a value import to a
 * declaration file and emit `import ... from "./chunk.d.ts"` — a module that
 * does not exist at runtime. It is installed as a devDependency, which is where
 * both its types and its JavaScript come from.
 *
 * Every package listed here is either imported with `import type` only or kept
 * external by `tsdown.config.ts`, so a declaration-only path is safe for them.
 */
const PACKAGES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-preset',
  '@deepseek-ai/dsh-agent-preset-registry',
  '@deepseek-ai/dsh-config-editor',
  '@deepseek-ai/dsh-fs',
  '@deepseek-ai/dsh-home-paths',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-skill',
  '@deepseek-ai/dsh-tools',
]

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const DSH_PACKAGE = '@deepseek-ai/dsh'

/** Candidate type entry points inside one resolved package directory. */
function typeEntries(dir) {
  return [
    join(dir, 'lib/types/index.d.ts'),
    join(dir, 'lib/types/index.d.mts'),
    join(dir, 'dist/types/index.d.ts'),
    join(dir, 'index.d.ts'),
  ]
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Locate `dsh` on PATH and resolve its symlinks. */
function findOnPath(command) {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const names = process.platform === 'win32' ? [`${command}.cmd`, `${command}.exe`, command] : [command]
  for (const dir of pathValue.split(delimiter)) {
    if (dir.length === 0) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** Walk from a resolved executable up to the `@deepseek-ai/dsh` package root. */
function dshPackageRootFromExecutable(executable) {
  let real
  try {
    real = realpathSync(executable)
  } catch {
    return undefined
  }
  let dir = dirname(real)
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = readJson(join(dir, 'package.json'))
    if (manifest?.name === DSH_PACKAGE) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Well-known global `@deepseek-ai/dsh` roots, newest install locations first. */
function fallbackInstallRoots() {
  const roots = [
    join('/usr', 'local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    join(homedir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    join(homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    join('/opt/homebrew', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ]
  return roots.filter(root => readJson(join(root, 'package.json'))?.name === DSH_PACKAGE)
}

/**
 * Build the ordered candidate list. Each candidate owns a `packagesDir`
 * (`<root>/node_modules`) so package lookup stays inside that root.
 */
function candidates() {
  const list = []
  const seen = new Set()
  const add = candidate => {
    if (candidate === undefined) return
    const key = resolve(candidate.packagesDir)
    if (seen.has(key)) return
    seen.add(key)
    list.push(candidate)
  }
  const profileDir = process.env.DSH_PROFILE_DIR?.trim()
  if (profileDir !== undefined && profileDir.length > 0) {
    const root = resolve(profileDir)
    add({ kind: 'profile', label: 'DSH_PROFILE_DIR', root, packagesDir: join(root, 'node_modules') })
  }
  const installDir = process.env.DSH_INSTALL_DIR?.trim()
  if (installDir !== undefined && installDir.length > 0) {
    const root = resolve(installDir)
    add({ kind: 'install', label: 'DSH_INSTALL_DIR', root, packagesDir: join(root, 'node_modules') })
  }
  const pathDsh = findOnPath('dsh')
  const pathRoot = pathDsh === undefined ? undefined : dshPackageRootFromExecutable(pathDsh)
  if (pathRoot !== undefined) {
    add({ kind: 'install', label: 'PATH dsh', root: pathRoot, packagesDir: join(pathRoot, 'node_modules') })
  }
  for (const root of fallbackInstallRoots()) {
    add({ kind: 'install', label: 'fallback install', root, packagesDir: join(root, 'node_modules') })
  }
  add({ kind: 'local', label: 'local package', root: packageRoot, packagesDir: join(packageRoot, 'node_modules') })
  return list
}

/** Resolve one package inside one candidate root; never walks its ancestors. */
function resolvePackage(candidate, pkg) {
  const dir = join(candidate.packagesDir, pkg)
  const manifest = readJson(join(dir, 'package.json'))
  if (manifest === undefined) return undefined
  const entry = typeEntries(dir).find(candidate => existsSync(candidate))
  if (entry === undefined) return undefined
  return { entry, dir, version: manifest.version, root: candidate.root, label: candidate.label }
}

function resolveAll(candidate) {
  const resolved = {}
  for (const pkg of PACKAGES) {
    const hit = resolvePackage(candidate, pkg)
    if (hit === undefined) return undefined
    resolved[pkg] = hit
  }
  return resolved
}

const candidateList = candidates()
const counts = new Map(
  candidateList.map(candidate => [
    candidate,
    PACKAGES.filter(pkg => resolvePackage(candidate, pkg) !== undefined).length,
  ]),
)

/** Prefer the first complete root; only fall back to a mixed per-package view. */
let selected
let resolved = {}
for (const candidate of candidateList) {
  if (counts.get(candidate) !== PACKAGES.length) continue
  selected = candidate
  resolved = resolveAll(candidate) ?? {}
  break
}
if (selected === undefined) {
  for (const pkg of PACKAGES) {
    for (const candidate of candidateList) {
      const hit = resolvePackage(candidate, pkg)
      if (hit !== undefined) {
        resolved[pkg] = hit
        break
      }
    }
  }
}

const paths = {}
const versions = {}
for (const pkg of PACKAGES) {
  const hit = resolved[pkg]
  if (hit === undefined) continue
  paths[pkg] = [hit.entry]
  versions[pkg] = hit
}

/** The dsh package version of the selected install, when it is a DSH install. */
const runtimeVersion = selected?.kind === 'install'
  ? readJson(join(selected.root, 'package.json'))?.version
  : undefined

const dshPackages = PACKAGES.filter(pkg => pkg.startsWith('@deepseek-ai/dsh-'))
const dshVersions = new Set(dshPackages.map(pkg => versions[pkg]?.version).filter(version => version !== undefined))
const expectedTypesVersion = runtimeVersion ?? (dshVersions.size === 1 ? [...dshVersions][0] : undefined)

/**
 * `@deepseek-ai/dsh-*` releases move in lockstep with the runtime, so a
 * resolved type package at another version means the check is reading an API
 * the running installation does not serve. Report it instead of passing green.
 */
const skew = []
for (const pkg of dshPackages) {
  const info = versions[pkg]
  if (info === undefined) continue
  if (expectedTypesVersion === undefined || info.version !== expectedTypesVersion) {
    skew.push({ pkg, info })
  }
}
const mixedVersions = dshVersions.size > 1

const outDir = join(packageRoot, '.dsh-types')
mkdirSync(outDir, { recursive: true })
writeFileSync(
  join(outDir, 'tsconfig.paths.json'),
  JSON.stringify({ compilerOptions: { paths } }, null, 2) + '\n',
)

const missing = PACKAGES.filter(pkg => versions[pkg] === undefined)
const distinctRoots = [...new Set(Object.values(versions).map(info => info.root))]
const errors = []

console.log(`resolve-dsh-types: ${Object.keys(versions).length}/${PACKAGES.length} resolved`)
for (const candidate of candidateList) {
  const mark = selected === candidate ? 'target' : 'skip  '
  const count = counts.get(candidate)
  console.log(`  ${mark} ${candidate.label}: ${count}/${PACKAGES.length} ${candidate.root}`)
}
if (runtimeVersion !== undefined) {
  console.log(`  dsh runtime: ${runtimeVersion}`)
} else if (expectedTypesVersion !== undefined) {
  console.log(`  types runtime: ${expectedTypesVersion} (from type packages; no DSH install selected)`)
}
for (const root of distinctRoots) console.log(`  from ${root}`)

if (missing.length > 0) {
  errors.push(`unresolved (types unavailable): ${missing.join(', ')}`)
}
if (selected === undefined && distinctRoots.length > 1) {
  errors.push(`mixed roots (no complete candidate): ${distinctRoots.join(', ')}`)
}
if (skew.length > 0) {
  errors.push(
    `version skew: ${skew
      .map(({ pkg, info }) => `${pkg}@${info.version} (${info.label} ${info.root})`)
      .join(', ')}${runtimeVersion !== undefined ? `; expected dsh ${runtimeVersion}` : '; dsh-* packages disagree with each other'}`,
  )
}
if (errors.length > 0) {
  for (const error of errors) console.error(`  ERROR ${error}`)
  console.error('  resolve-dsh-types: FAILED — fix the target root/install before running tsc')
  process.exitCode = 1
}

/** Report a stale install early instead of letting tsc surface a wall of noise. */
if (existsSync(join(packageRoot, 'node_modules', '@deepseek-ai'))) {
  const installed = readdirSync(join(packageRoot, 'node_modules', '@deepseek-ai'))
  if (installed.length === 0) console.warn('  node_modules/@deepseek-ai is empty — run pnpm install')
}
