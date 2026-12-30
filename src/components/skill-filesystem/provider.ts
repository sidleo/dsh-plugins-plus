/**
 * skill-filesystem-plus shared provider logic — @sidleo3/skill-filesystem-plus
 *
 * Builds the SkillProvider implementation and the scan helpers. Both the host
 * entry (for RPC previews) and the legacy preset row (src/preset.ts) re-export
 * helpers from this module, so discovery behavior stays identical wherever the
 * plugin is composed.
 *
 * @module @sidleo3/skill-filesystem-plus/provider
 */

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import type { SkillProvider, SkillProviderControl, SkillCandidate, SkillDefinition } from '@deepseek-ai/dsh-skill'
import type { SkillScanConfig } from './config.ts'

/** Minimal `ctx`-provided `fs` surface used by the provider. */
export interface ProviderFs {
  resolve(p: string, opts?: { signal?: AbortSignal }): Promise<unknown>
  stat(t: unknown, signal?: AbortSignal): Promise<unknown>
  readText(t: unknown, signal?: AbortSignal): Promise<string>
  listDir(t: unknown, signal?: AbortSignal): Promise<Array<{ type: string; name: string; target: { displayPath: string } }>>
}

/** Minimal host-context shape this provider reads (fs, dshHomePath). */
export interface ScanContext {
  get(name: string): unknown
}

export interface SkillRoot { root: string; rank: number; source: string }
export interface ParsedSkill {
  name: string
  description: string
  whenToUse?: string
  modelInvocable: boolean
  userInvocable: boolean
  content: string
  /** Absolute path of the skill file (SKILL.md or flat .md). */
  path: string
}

/** A function that resolves one of the user-data roots, or undefined when unavailable. */
export type HomeResolver = () => string | undefined

/**
 * Coerce one strict frontmatter boolean.
 *
 * Follows the first-party parser: booleans, `1`/`0` (YAML numbers or quoted
 * digits), and the `true/false/yes/no/on/off` spellings are accepted; any other
 * value throws so the caller can reject the whole skill instead of silently
 * letting a surface through.
 * @param value - the raw frontmatter value.
 * @returns the boolean, or undefined when the key is absent.
 */
export function frontmatterBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true': case 'yes': case 'on': return true
      case 'false': case 'no': case 'off': return false
    }
  }
  throw new TypeError('frontmatter value must be a boolean')
}

/** Skill names accepted by the skill registry. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Parse the leading `---` YAML block of a skill file.
 *
 * The block must start on the first line, close on a line that is exactly
 * `---`, and parse as a YAML mapping; a malformed or missing block rejects the
 * file instead of treating the Markdown as skill metadata.
 * @param raw - whole file text.
 * @returns parsed frontmatter and body, or undefined when there is no valid block.
 */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  const firstLine = raw.slice(0, firstLineEnd).replace(/\r$/, '')
  if (firstLine !== '---') return undefined
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return undefined
  let doc: ReturnType<typeof parseDocument>
  try {
    doc = parseDocument(raw.slice(start, closing.start))
  } catch {
    return undefined
  }
  if (doc.errors.length > 0) return undefined
  let data: unknown
  try {
    data = doc.toJSON()
  } catch {
    return undefined
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  return { data: data as Record<string, unknown>, body: raw.slice(closing.bodyStart) }
}

/**
 * Locate the line that closes the frontmatter block.
 * @param raw - whole file text.
 * @param start - offset of the first line after the opening `---`.
 * @returns offsets of the closing line and the body, or undefined when unclosed.
 */
function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
  return undefined
}

/**
 * Resolve a skill's invocation policy from its frontmatter.
 *
 * Rejects the legacy camelCase spellings, which used to be silently accepted
 * with the opposite meaning, and rejects non-boolean values.
 * @param data - parsed frontmatter.
 * @returns the resolved policy.
 * @throws when a legacy key or an invalid boolean is present.
 */
function parseInvocationPolicy(data: Record<string, unknown>): { modelInvocable: boolean; userInvocable: boolean } {
  rejectLegacyInvocationKey(data, 'disableModelInvocation', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'modelInvocable', 'disable-model-invocation')
  rejectLegacyInvocationKey(data, 'userInvocable', 'user-invocable')
  const disableModelInvocation = frontmatterBoolean(Object.hasOwn(data, 'disable-model-invocation')
    ? data['disable-model-invocation']
    : undefined)
  const userInvocable = frontmatterBoolean(Object.hasOwn(data, 'user-invocable')
    ? data['user-invocable']
    : undefined)
  return { modelInvocable: disableModelInvocation !== true, userInvocable: userInvocable !== false }
}

function rejectLegacyInvocationKey(data: Record<string, unknown>, legacy: string, canonical: string): void {
  if (Object.hasOwn(data, legacy)) {
    throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
  }
}

export async function decodeSkill(
  fs: ProviderFs | undefined,
  path: string | undefined,
  signal?: AbortSignal,
): Promise<ParsedSkill | undefined> {
  if (fs === undefined || path === undefined) return undefined
  if (signal?.aborted) return undefined
  let raw: string
  const resolveOpts = signal === undefined ? undefined : { signal }
  try { raw = await fs.readText(await fs.resolve(path, resolveOpts), signal) } catch { return undefined }
  const parsed = parseFrontmatter(raw)
  if (parsed === undefined) return undefined
  const { data } = parsed
  const n = data.name
  const desc = data.description
  const whenToUse = data.whenToUse
  if (typeof n !== 'string' || typeof desc !== 'string' || n.length === 0 || desc.length === 0) return undefined
  if (!SKILL_NAME.test(n)) return undefined
  let invocation: { modelInvocable: boolean; userInvocable: boolean }
  try {
    invocation = parseInvocationPolicy(data)
  } catch {
    return undefined
  }
  return {
    name: n,
    description: desc,
    ...(typeof whenToUse === 'string' && whenToUse.length > 0 ? { whenToUse } : {}),
    modelInvocable: invocation.modelInvocable,
    userInvocable: invocation.userInvocable,
    content: parsed.body.trim(),
    path,
  }
}

interface ListRootResult { skills: ParsedSkill[]; complete: boolean }

/**
 * List one root and report whether a failed read makes the observation
 * incomplete. An absent root is complete (there are simply no skills there);
 * permission/I/O failures and abort are not, so the registry will not cache a
 * half-read catalog.
 */
async function listRootDetailed(
  fs: ProviderFs | undefined,
  rootPath: string,
  signal?: AbortSignal,
): Promise<ListRootResult> {
  if (fs === undefined) return { skills: [], complete: false }
  if (signal?.aborted) return { skills: [], complete: false }
  let target
  const resolveOpts = signal === undefined ? undefined : { signal }
  try { target = await fs.resolve(rootPath, resolveOpts) } catch { return { skills: [], complete: false } }
  let info
  try { info = await fs.stat(target, signal) } catch { return { skills: [], complete: false } }
  if (info === undefined) return { skills: [], complete: true }
  const infoType = typeof info === 'object' && info !== null && 'type' in info
    ? (info as { type?: unknown }).type
    : undefined
  if (infoType !== undefined && infoType !== 'directory') return { skills: [], complete: true }
  let entries
  try { entries = await fs.listDir(target, signal) } catch { return { skills: [], complete: false } }
  const skills: ParsedSkill[] = []
  for (const entry of entries) {
    // Dot-entries are never skills: they are tooling state and editor/backup
    // residue that happens to sit beside real skills. A directory like
    // `.retail-business-report.bak.20260609_113104/` carries a `SKILL.md`
    // whose frontmatter repeats the live skill's `name`, so scanning it adds a
    // same-name, same-rank duplicate and the winner is decided by scan order —
    // an old backup can shadow the real skill. The scan ROOTS are unaffected:
    // `.dsh`/`.agents`/`.pi` are path components chosen by config, not
    // entries listed here.
    if (entry.name.startsWith('.')) continue
    if (entry.type === 'directory') {
      const s = await decodeSkill(fs, join(entry.target.displayPath, 'SKILL.md'), signal)
      if (s) skills.push(s)
    } else if (entry.type === 'file' && entry.name.endsWith('.md')) {
      const s = await decodeSkill(fs, entry.target.displayPath, signal)
      if (s) skills.push(s)
    }
  }
  return { skills, complete: true }
}

export async function listRoot(
  fs: ProviderFs | undefined,
  rootPath: string,
  signal?: AbortSignal,
): Promise<ParsedSkill[]> {
  return (await listRootDetailed(fs, rootPath, signal)).skills
}

export interface ScanDeps {
  /** Optional `fs` service; absent disables all filesystem reads. */
  fs?: ProviderFs
  /** Resolve the OS user home; non-standard parent dirs scan `<home>/<name>/skills`. */
  home?: HomeResolver
  /** Resolve the DSH home; the `.dsh` global parent scans `<dshHome>/skills`. */
  dshHome?: HomeResolver
  /** Resolve the shared agents home; the `.agents` global parent scans `<agentsHome>/skills`. */
  agentsHome?: HomeResolver
  /**
   * Called with the resolved roots on every discovery, so a watcher can follow
   * the current scan layers (they change when the user edits the config).
   * Returns false (or rejects) when a root could not be watched, which makes
   * the discovery incomplete so the next lookup retries the watch.
   */
  onRoots?: (
    roots: readonly SkillRoot[],
    owner: string | undefined,
  ) => void | boolean | Promise<void | boolean>
}

/**
 * Rank contract shared with `@deepseek-ai/dsh-skill` (`RUNTIME_RANK = 250`,
 * `BUNDLED_SKILL_RANK = 600`; keep these in sync with that package): lower
 * ranks win a duplicate name *within one layer*, and a nearer layer replaces a
 * farther one outright. Project/cwd roots must stay below 250 so a project
 * skill outranks runtime skills; user roots use the 400+ band below bundled
 * skills. The built-in `skill-filesystem` provider wins same-name collisions
 * in shipped presets through layer precedence, never through a higher number.
 */
const RUNTIME_RANK = 250
const BUNDLED_SKILL_RANK = 600
const CWD_RANK = 100
const PROJECT_RANK = 200
const PARENTS_RANK = 200
const GLOBAL_RANK = 400
const CWD_RANK_MAX = PROJECT_RANK - 1
const PROJECT_RANK_MAX = RUNTIME_RANK - 1
const GLOBAL_RANK_MAX = BUNDLED_SKILL_RANK - 1
const MAX_PARENT_DEPTH = 24

function clampedRank(base: number, offset: number, max: number): number {
  return Math.min(base + offset, max)
}

export async function computeRoots(
  cfg: SkillScanConfig,
  cwd: string | undefined,
  deps: ScanDeps,
  signal?: AbortSignal,
): Promise<SkillRoot[]> {
  const roots: SkillRoot[] = []
  if (signal?.aborted) return roots
  const seen = new Set<string>()
  const pushRoot = (
    base: string | undefined,
    source: string,
    rankForPi: (pi: number) => number,
    rootFor?: (name: string) => string | undefined,
  ): void => {
    if (base === undefined && rootFor === undefined) return
    for (let pi = 0; pi < cfg.parentDirs.length; pi++) {
      const name = cfg.parentDirs[pi].name
      if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue
      const root = rootFor !== undefined ? rootFor(name) : join(base as string, name, 'skills')
      if (root === undefined || root.length === 0) continue
      if (seen.has(root)) continue
      seen.add(root)
      roots.push({ root, rank: rankForPi(pi), source })
    }
  }

  async function pathExists(full: string): Promise<boolean> {
    if (deps.fs === undefined) return false
    const resolveOpts = signal === undefined ? undefined : { signal }
    try { return (await deps.fs.stat(await deps.fs.resolve(full, resolveOpts), signal)) !== undefined } catch { return false }
  }
  async function projectRootOf(cwdPath: string): Promise<string> {
    let current = cwdPath
    for (let i = 0; i < 32; i++) {
      if (signal?.aborted) return cwdPath
      if (await pathExists(join(current, '.git'))) return current
      const parent = dirname(current)
      if (parent === current) return cwdPath
      current = parent
    }
    return cwdPath
  }

  // Standard roots (`<cwd>/...`, `<projectRoot>/.dsh|/.agents`, `<dshHome>/skills`,
  // `<agentsHome>/skills`) are scanned here as a fallback for presets that omit
  // the built-in provider. In shipped presets the built-in registers a nearer
  // layer and wins same-name collisions by layer precedence; equal ranks within
  // one layer keep parentDirs order through the registry's localOrder.
  const projectRoot = cwd === undefined ? undefined : await projectRootOf(cwd)
  if (signal?.aborted) return []
  const osHome = deps.home?.()
  const dshHome = deps.dshHome?.() ?? (osHome === undefined ? undefined : join(osHome, '.dsh'))
  const agentsHome = deps.agentsHome?.() ?? (osHome === undefined ? undefined : join(osHome, '.agents'))

  if (cfg.scanCwd && cwd) {
    pushRoot(cwd, 'cwd', pi => clampedRank(CWD_RANK, pi, CWD_RANK_MAX))
  }
  if (cwd) {
    if (cfg.scanProject) {
      pushRoot(projectRoot ?? cwd, 'project', pi => clampedRank(PROJECT_RANK, pi, PROJECT_RANK_MAX))
    } else if (cfg.scanParents) {
      let base = dirname(cwd)
      for (let depth = 0; base && base.length > 1 && depth < MAX_PARENT_DEPTH; depth++) {
        const rank = clampedRank(PARENTS_RANK, depth, PROJECT_RANK_MAX)
        pushRoot(base, 'parents', () => rank)
        const parent = dirname(base)
        if (parent === base) break
        base = parent
      }
    }
  }
  if (cfg.scanGlobal) {
    pushRoot(osHome, 'global', pi => clampedRank(GLOBAL_RANK, pi, GLOBAL_RANK_MAX), name => {
      if (name === '.dsh') return dshHome === undefined ? undefined : join(dshHome, 'skills')
      if (name === '.agents') return agentsHome === undefined ? undefined : join(agentsHome, 'skills')
      return osHome === undefined ? undefined : join(osHome, name, 'skills')
    })
  }
  roots.sort((a, b) => a.rank - b.rank)
  return roots
}

/**
 * Build a SkillProvider over the current config. `readConfig` is called on
 * every `list` (and may be async), so config changes take effect on the next
 * catalog refresh without a restart.
 */
export function makeSkillProvider(
  readConfig: () => SkillScanConfig | Promise<SkillScanConfig>,
  deps: ScanDeps,
  providerName = 'skill-filesystem-plus',
): SkillProvider {
  const provider: SkillProvider = {
    name: providerName,
    async list(options) {
      const cfg = await readConfig()
      const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : undefined
      if (options.signal?.aborted) return []
      // This global provider reads only the local host's filesystem through
      // ctx.fs. A lookup naming a non-local execution host must not return
      // local skills (nor a resourceBase that resolves resources locally);
      // host-aware providers (the built-in filesystem provider) own those
      // roots. Remote lookups are never cached by the registry, so an explicit
      // empty complete observation states this provider contributes none.
      const host = (options as { host?: string | undefined }).host
      if (host !== undefined) return { candidates: [], complete: true }
      const roots = await computeRoots(cfg, cwd, deps, options.signal)
      if (options.signal?.aborted) return []
      let complete = true
      try {
        const observed = await deps.onRoots?.(roots, cwd)
        if (observed === false) complete = false
      } catch {
        complete = false
      }
      const candidates: SkillCandidate[] = []
      for (const r of roots) {
        if (options.signal?.aborted) return { candidates, complete: false }
        const listed = await listRootDetailed(deps.fs, r.root, options.signal)
        if (!listed.complete) complete = false
        for (const skill of listed.skills) {
          const baseDir = skill.path.endsWith('SKILL.md')
            ? dirname(skill.path)
            : r.root
          candidates.push({
            name: skill.name,
            description: skill.description,
            ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
            invocation: { modelInvocable: skill.modelInvocable, userInvocable: skill.userInvocable },
            provider: providerName,
            source: r.source,
            rank: r.rank,
            locator: { root: r.root, path: skill.path },
            resourceBase: { kind: 'directory' as const, path: baseDir },
            path: skill.path,
          })
        }
      }
      return complete ? candidates : { candidates, complete: false }
    },
    async get(candidate, options): Promise<SkillDefinition | undefined> {
      const host = (options as { host?: string | undefined }).host
      if (host !== undefined) return undefined
      if (options.signal?.aborted) return undefined
      const loc = candidate.locator as { root?: string; path?: string }
      const skillPath = loc?.path
      if (!skillPath) return undefined
      const skill = await decodeSkill(deps.fs, skillPath, options.signal)
      if (!skill) return undefined
      const baseDir = skillPath.endsWith('SKILL.md') ? dirname(skillPath) : (loc.root ?? dirname(skillPath))
      return {
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
        invocation: { modelInvocable: skill.modelInvocable, userInvocable: skill.userInvocable },
        source: candidate.source,
        provider: providerName,
        resourceBase: { kind: 'directory' as const, path: baseDir },
        path: skillPath,
        content: skill.content,
      }
    },
  }
  void provider
  return provider
}

/** Expand a leading `~`, `~/`, or `~\` against the OS home. */
function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

function envHomePath(name: string): string | undefined {
  try {
    const raw = process.env[name]?.trim()
    if (!raw) return undefined
    return resolve(expandHomePath(raw))
  } catch {
    return undefined
  }
}

/**
 * Resolve the DSH home (`$DSH_HOME` or `~/.dsh`). Uses the registered
 * `dshHomePath` helper when present (0.2–0.4), then `$DSH_HOME`, then
 * `~/.dsh` — matching `@deepseek-ai/dsh-home-paths`.
 */
export function resolveDshHome(ctx: ScanContext): string | undefined {
  try {
    const hp = ctx.get('dshHomePath')
    if (typeof hp === 'function') {
      const value = String(hp())
      if (value.length > 0) return resolve(expandHomePath(value))
    } else if (typeof hp === 'string' && hp.length > 0) {
      return resolve(expandHomePath(hp))
    }
  } catch { /* fall through */ }
  const fromEnv = envHomePath('DSH_HOME')
  if (fromEnv !== undefined) return fromEnv
  try {
    return join(homedir(), '.dsh')
  } catch {
    return undefined
  }
}

/**
 * Resolve the shared agents home (`$DSH_AGENTS_HOME` or `~/.agents`). Older
 * DSH releases do not expose a helper or environment override for this root,
 * so the default falls back to `~/.agents`.
 */
export function resolveAgentsHome(ctx: ScanContext): string | undefined {
  try {
    const ap = ctx.get('agentsHomePath')
    if (typeof ap === 'function') {
      const value = String(ap())
      if (value.length > 0) return resolve(expandHomePath(value))
    } else if (typeof ap === 'string' && ap.length > 0) {
      return resolve(expandHomePath(ap))
    }
  } catch { /* fall through */ }
  const fromEnv = envHomePath('DSH_AGENTS_HOME')
  if (fromEnv !== undefined) return fromEnv
  try {
    return join(homedir(), '.agents')
  } catch {
    return undefined
  }
}

/**
 * Resolve the OS user home (e.g. `~`). Used as the base for non-standard
 * global parent dirs: `~/<parentDir>/skills` (`~/.pi/skills`, ...). Standard
 * `.dsh`/`.agents` parents are resolved through `resolveDshHome`/
 * `resolveAgentsHome` instead so `DSH_HOME`/`DSH_AGENTS_HOME` are honored.
 */
export function resolveUserHome(_ctx: ScanContext): string | undefined {
  try {
    return homedir()
  } catch {
    return process.env.HOME || process.env.USERPROFILE || undefined
  }
}

/** Backward-compatible alias: DSH home (config location). */
export const resolveHome = resolveDshHome
