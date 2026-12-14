/**
 * skill-filesystem-plus shared provider logic — @sidleo3/skill-filesystem-plus
 *
 * Builds the SkillProvider implementation and the scan helpers. Both the host
 * entry (for RPC previews) and the per-preset row (src/preset.ts) construct
 * providers from this module, so discovery behavior stays identical wherever
 * the plugin is composed.
 *
 * @module @sidleo3/skill-filesystem-plus/provider
 */

import { dirname, join } from 'node:path'
import { parseDocument } from 'yaml'
import type { SkillProvider, SkillProviderControl, SkillCandidate, SkillDefinition } from '@deepseek-ai/dsh-skill'
import type { SkillScanConfig } from './config.ts'

/** Minimal `ctx`-provided `fs` surface used by the provider. */
export interface ProviderFs {
  resolve(p: string): Promise<unknown>
  stat(t: unknown): Promise<unknown>
  readText(t: unknown): Promise<string>
  listDir(t: unknown): Promise<Array<{ type: string; name: string; target: { displayPath: string } }>>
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

/** A function that resolves the DSH home directory (e.g. `~/.dsh`), or undefined. */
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
): Promise<ParsedSkill | undefined> {
  if (fs === undefined || path === undefined) return undefined
  let raw: string
  try { raw = await fs.readText(await fs.resolve(path)) } catch { return undefined }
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

export async function listRoot(
  fs: ProviderFs | undefined,
  rootPath: string,
): Promise<ParsedSkill[]> {
  const out: ParsedSkill[] = []
  if (fs === undefined) return out
  let target
  try { target = await fs.resolve(rootPath) } catch { return out }
  if ((await fs.stat(target)) === undefined) return out
  let entries
  try { entries = await fs.listDir(target) } catch { return out }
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
      const s = await decodeSkill(fs, join(entry.target.displayPath, 'SKILL.md'))
      if (s) out.push(s)
    } else if (entry.type === 'file' && entry.name.endsWith('.md')) {
      const s = await decodeSkill(fs, entry.target.displayPath)
      if (s) out.push(s)
    }
  }
  return out
}

export interface ScanDeps {
  /** Optional `fs` service; absent disables all filesystem reads. */
  fs?: ProviderFs
  /** Resolve the USER home directory (global-layer base `~/<parentDir>/skills`). */
  home?: HomeResolver
  /**
   * Called with the resolved roots on every discovery, so a watcher can follow
   * the current scan layers (they change when the user edits the config).
   */
  onRoots?: (roots: readonly SkillRoot[]) => void
}

export async function computeRoots(
  cfg: SkillScanConfig,
  cwd: string | undefined,
  deps: ScanDeps,
): Promise<SkillRoot[]> {
  const roots: SkillRoot[] = []
  const seen = new Set<string>()
  // Roots the built-in provider already owns. In the augmenting composition the
  // built-in row keeps running, so scanning its roots again would only add
  // duplicate candidates for the registry to throw away.
  const builtInRoots = new Set<string>()
  const pushRoot = (base: string, rankBase: number, source: string): void => {
    if (!base) return
    for (let pi = 0; pi < cfg.parentDirs.length; pi++) {
      const name = cfg.parentDirs[pi].name
      if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue
      const root = join(base, name, 'skills')
      if (builtInRoots.has(root)) continue
      if (seen.has(root)) continue
      seen.add(root)
      roots.push({ root, rank: rankBase + pi, source })
    }
  }

  async function pathExists(full: string): Promise<boolean> {
    if (deps.fs === undefined) return false
    try { return (await deps.fs.stat(await deps.fs.resolve(full))) !== undefined } catch { return false }
  }
  async function projectRootOf(cwdPath: string): Promise<string> {
    let current = cwdPath
    for (let i = 0; i < 32; i++) {
      if (await pathExists(join(current, '.git'))) return current
      const parent = dirname(current)
      if (parent === current) return cwdPath
      current = parent
    }
    return cwdPath
  }

  // The built-in provider scans `<projectRoot>/.dsh/skills`,
  // `<projectRoot>/.agents/skills`, `<dshHome>/skills` and `<agentsHome>/skills`
  // (first-party 0.3). Record them so the extra roots never duplicate them.
  const projectRoot = cwd === undefined ? undefined : await projectRootOf(cwd)
  const home = deps.home?.()
  if (projectRoot !== undefined) {
    builtInRoots.add(join(projectRoot, '.dsh', 'skills'))
    builtInRoots.add(join(projectRoot, '.agents', 'skills'))
  }
  if (home !== undefined) {
    builtInRoots.add(join(home, '.dsh', 'skills'))
    builtInRoots.add(join(home, '.agents', 'skills'))
  }

  // Ranks stay ABOVE every first-party rank (100/200/300/400/500/600) so a
  // name collision always resolves to the built-in skill: this provider only
  // contributes skills the built-in does not have.
  if (cfg.scanCwd && cwd) pushRoot(cwd, 1000, 'cwd')
  if (cwd) {
    if (cfg.scanProject) {
      pushRoot(projectRoot ?? cwd, 1200, 'project')
    } else if (cfg.scanParents) {
      let base = dirname(cwd)
      for (let depth = 0; base && base.length > 1 && depth < 24; depth++) {
        pushRoot(base, 1200 + depth, 'parents')
        const parent = dirname(base)
        if (parent === base) break
        base = parent
      }
    }
  }
  if (cfg.scanGlobal) {
    if (home !== undefined) pushRoot(home, 1400, 'global')
  }
  roots.sort((a, b) => a.rank - b.rank)
  return roots
}

/**
 * Build a SkillProvider over the current config. `readConfig` is called on
 * every `list` (and may be async, allowing the preset row to re-read the
 * persisted GUI config through `ctx.fs`), so GUI changes take effect on the
 * next catalog refresh without a restart.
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
      const roots = await computeRoots(cfg, cwd, deps)
      // Let the watcher follow the roots this scan actually used; it ignores
      // the call when the set is unchanged.
      try { deps.onRoots?.(roots) } catch { /* watching is best-effort */ }
      const candidates: SkillCandidate[] = []
      for (const r of roots) {
        if (options.signal?.aborted) return candidates
        for (const skill of await listRoot(deps.fs, r.root)) {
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
      return candidates
    },
    async get(candidate): Promise<SkillDefinition | undefined> {
      await readConfig()
      const loc = candidate.locator as { root?: string; path?: string }
      const skillPath = loc?.path
      if (!skillPath) return undefined
      const skill = await decodeSkill(deps.fs, skillPath)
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

/**
 * Resolve the DSH home (e.g. `~/.dsh`) from `dshHomePath` or environment
 * fallback. Used to locate the persisted config file.
 */
export function resolveDshHome(ctx: ScanContext): string | undefined {
  try {
    const hp = ctx.get('dshHomePath')
    if (typeof hp === 'function') return String(hp())
  } catch { /* fall through */ }
  try {
    const home = process.env.DSH_HOME?.trim() || process.env.HOME
    return home ? join(home, '.dsh') : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the user home directory (e.g. `~`). Used as the base for the
 * global scan layer: `~/<parentDir>/skills` (`~/.dsh/skills`,
 * `~/.agents/skills`, `~/.pi/skills`, ...).
 */
export function resolveUserHome(ctx: ScanContext): string | undefined {
  try {
    const hp = ctx.get('dshHomePath')
    if (typeof hp === 'function') return dirname(String(hp()))
  } catch { /* fall through */ }
  try {
    const home = process.env.HOME
    return home || undefined
  } catch {
    return undefined
  }
}

/** Backward-compatible alias: DSH home (config location). */
export const resolveHome = resolveDshHome
