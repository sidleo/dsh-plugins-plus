/**
 * Four-layer instruction-file discovery with scanParents support.
 *
 * Layers are listed in rendering order, broadest → most specific, because the
 * renderer drops entries from the front when the byte budget overflows:
 *   1. scanGlobal    — the two user-global homes ($DSH_HOME, then $AGENTS_HOME)
 *   2. scanProject   — project root (marker-bearing ancestor) down to cwd chain
 *      scanParents   — every ancestor from filesystem root down to cwd (mutually exclusive)
 *   3. scanCwd       — session working directory
 *
 * @module @sidleo3/dsh-plugins-plus/agent-instructions/discovery
 */

import { readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InstructionScanConfig } from './config.ts'
import { globalHomeDisplay, resolveAgentsHome, resolveDshHome } from './config.ts'
import { trimmedInstructionDigest } from './digest.ts'
import {
  AGENTS_GLOBAL_DIRECTORY,
  escapeProjectDisplayPath,
  instructionCandidateGroup,
  USER_GLOBAL_DIRECTORY,
} from './render.ts'

/** A discovered instruction file. */
export interface DiscoveredFile {
  absolutePath: string
  displayPath: string
  content: string
  source: 'cwd' | 'project' | 'parents' | 'global' | 'agents-global'
  rank: number
}

function fileExists(path: string): boolean {
  try {
    const info = statSync(path, { throwIfNoEntry: false })
    return info !== undefined && info.isFile()
  } catch {
    return false
  }
}

function readFileBounded(path: string, maxBytes: number): string | undefined {
  try {
    const info = statSync(path, { throwIfNoEntry: false })
    if (info === undefined || !info.isFile()) return undefined
    if (info.size > maxBytes) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function isMarkerDir(path: string, markers: readonly string[]): boolean {
  for (const marker of markers) {
    // A root marker may be a directory (e.g. `.git`) or a file (e.g.
    // `pyproject.toml`); existence is what identifies the root, not type.
    try {
      const info = statSync(join(path, marker), { throwIfNoEntry: false })
      if (info !== undefined) return true
    } catch { /* keep looking */ }
  }
  return false
}

/**
 * Walk upward to the first directory containing a configured root marker.
 * Returns cwd when no marker exists.
 */
function findProjectRoot(cwd: string, markers: readonly string[]): string {
  let current = resolve(cwd)
  for (let i = 0; i < 64; i++) {
    if (isMarkerDir(current, markers)) return current
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
  return resolve(cwd)
}

/**
 * Build the inclusive root-to-cwd directory chain, ordered broadest → most specific.
 */
function ancestorChain(root: string, cwd: string): string[] {
  const chain: string[] = []
  let current = resolve(cwd)
  const resolvedRoot = resolve(root)
  while (current !== resolvedRoot) {
    chain.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  chain.push(resolvedRoot)
  return chain.reverse()
}

/**
 * Walk all ancestors from cwd upward to filesystem root, with no depth limit.
 * Returns directories ordered broadest → most specific (root first, cwd last).
 */
function allAncestors(cwd: string): string[] {
  const chain: string[] = []
  let current = resolve(cwd)
  for (let i = 0; i < 256; i++) {
    chain.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain.reverse()
}

/**
 * Resolve the display/scope base the current configuration uses for
 * non-global layers: the project root in project mode, the filesystem root in
 * parents mode, or the cwd itself when neither medium layer is enabled.
 * @param config - normalized plugin configuration.
 * @param cwd - session working directory.
 * @param projectRoot - already-resolved project root (avoids a synchronous host probe).
 * @returns base directory for relative display/scope values.
 */
export function scanDisplayBase(config: InstructionScanConfig, cwd: string, projectRoot?: string): string {
  const resolved = resolve(cwd)
  if (config.scanProject) {
    return projectRoot === undefined ? findProjectRoot(resolved, config.projectRootMarkers) : resolve(projectRoot)
  }
  if (config.scanParents) {
    const chain = allAncestors(resolved)
    return chain.length > 0 ? chain[0] : resolve('/')
  }
  return resolved
}

/**
 * One directory selected for instruction scanning, with its logical scope
 * identity and display base.
 */
export interface ScanDirectory {
  /** Absolute directory path. */
  dir: string
  /**
   * Logical scope directory used to key per-candidate instruction state:
   * `user-global` / `agents-global` for the two home layers, or the directory
   * relative to that layer's display base (`.` for the base itself).
   */
  scope: string
  /** Base used to compute relative instruction display paths. */
  displayBase: string
  /** Scanning layer that selected the directory. */
  source: 'cwd' | 'project' | 'parents' | 'global' | 'agents-global'
  rank: number
}

/**
 * Enumerate the scan directories the current configuration selects for a cwd,
 * ordered broadest → most specific and deduplicated by absolute path.
 *
 * The order is the rendering contract: `renderInstructionContext` drops files
 * from the front when the byte budget overflows, so the most specific file must
 * come last.
 *
 * @param config - normalized plugin configuration.
 * @param cwd - session working directory.
 * @param projectRoot - already-resolved project root; when omitted it is probed
 *   synchronously on the host filesystem.
 * @returns ordered, deduplicated scan directories.
 */
export function buildScanDirectories(
  config: InstructionScanConfig,
  cwd: string,
  projectRoot?: string,
): ScanDirectory[] {
  const resolved = resolve(cwd)
  const seen = new Set<string>()
  const dirs: ScanDirectory[] = []
  let rank = 0

  const addDir = (dir: string, source: ScanDirectory['source'], displayBase: string): void => {
    if (seen.has(dir)) return
    seen.add(dir)
    const scope = source === 'global'
      ? 'user-global'
      : source === 'agents-global'
        ? 'agents-global'
        : escapeProjectDisplayPath(relative(displayBase, dir) || '.')
    dirs.push({ dir, scope, displayBase, source, rank })
    rank++
  }

  // Broadest first: the two home roots, then the project chain, then the cwd.
  if (config.scanGlobal) {
    const dshHome = resolveDshHome(config).path
    addDir(dshHome, 'global', dshHome)
    const agentsHome = resolveAgentsHome(config).path
    addDir(agentsHome, 'agents-global', agentsHome)
  }

  const resolvedProjectRoot = config.scanProject
    ? projectRoot === undefined
      ? findProjectRoot(resolved, config.projectRootMarkers)
      : resolve(projectRoot)
    : undefined
  if (config.scanProject && resolvedProjectRoot !== undefined) {
    for (const dir of ancestorChain(resolvedProjectRoot, resolved)) {
      // The cwd layer is added last so it keeps its own source tag; when that
      // layer is off the chain's cwd entry stays and is scanned as a project dir.
      if (config.scanCwd && dir === resolved) continue
      addDir(dir, 'project', resolvedProjectRoot)
    }
  } else if (config.scanParents) {
    const chain = allAncestors(resolved)
    const root = chain.length > 0 ? chain[0] : resolve('/')
    for (const dir of chain) {
      if (config.scanCwd && dir === resolved) continue
      addDir(dir, 'parents', root)
    }
  }

  if (config.scanCwd) {
    // cwd layer shares the same display base as the medium layer so identical
    // absolute directories collapse to one scope across cwd/project.
    const base = config.scanProject
      ? resolvedProjectRoot ?? resolved
      : config.scanParents
        ? (allAncestors(resolved)[0] ?? resolve('/'))
        : resolved
    addDir(resolved, 'cwd', base)
  }

  return dirs
}

/**
 * Enumerate scan directories with synchronous host project-root probing.
 * The async pipelines use {@link buildScanDirectories} with a provider-aware
 * project root; this compatibility export keeps the original signature.
 * @param config - normalized plugin configuration.
 * @param cwd - session working directory.
 * @returns ordered scan directories.
 */
export function scanDirectories(config: InstructionScanConfig, cwd: string): ScanDirectory[] {
  return buildScanDirectories(config, cwd)
}

/**
 * Discover instruction files across all configured layers, using the same
 * candidate names, ordering, display paths, and candidate-group content
 * deduplication as the baseline loader. Reads happen synchronously on the host
 * filesystem; the injection pipeline itself reads through the async provider.
 * @param config - normalized plugin configuration.
 * @param cwd - session working directory.
 * @param maxSourceBytes - per-file content size cap.
 * @returns discovered files in rendering order (broadest → most specific).
 */
export function discoverInstructionFiles(
  config: InstructionScanConfig,
  cwd: string,
  maxSourceBytes: number,
): DiscoveredFile[] {
  const files: DiscoveredFile[] = []
  const seenAbsolutePaths = new Set<string>()
  const keptDigestsByGroup = new Map<string, Set<string>>()
  const candidates = [...config.instructionFileCandidates, ...config.localInstructionFileCandidates]
  for (const entry of scanDirectories(config, cwd)) {
    const isGlobal = entry.source === 'global' || entry.source === 'agents-global'
    const directory = isGlobal
      ? entry.source === 'agents-global' ? AGENTS_GLOBAL_DIRECTORY : USER_GLOBAL_DIRECTORY
      : entry.scope
    const group = instructionCandidateGroup(directory)
    let digests = keptDigestsByGroup.get(group)
    if (digests === undefined) {
      digests = new Set()
      keptDigestsByGroup.set(group, digests)
    }
    for (const candidate of candidates) {
      const absolutePath = join(entry.dir, candidate)
      if (seenAbsolutePaths.has(absolutePath)) continue
      if (!fileExists(absolutePath)) continue
      const content = readFileBounded(absolutePath, maxSourceBytes)
      if (content === undefined) continue
      seenAbsolutePaths.add(absolutePath)
      const digest = trimmedInstructionDigest(content)
      if (digests.has(digest)) continue
      digests.add(digest)
      const displayPath = isGlobal
        ? `${globalHomeDisplay(config, directory)}/${candidate}`
        : escapeProjectDisplayPath(relative(entry.displayBase, absolutePath) || candidate)
      files.push({ absolutePath, displayPath, content, source: entry.source, rank: entry.rank })
    }
  }
  return files
}

/**
 * Discover instruction-file root directories without reading content.
 * Used for previews/RPC; mirrors `scanDirectories` ordering and home resolution.
 * @param config - normalized plugin configuration.
 * @param cwd - session working directory.
 * @returns ordered directories with source and rank.
 */
export function previewRoots(
  config: InstructionScanConfig,
  cwd: string,
): Array<{ dir: string; source: string; rank: number }> {
  return scanDirectories(config, cwd).map(entry => ({ dir: entry.dir, source: entry.source, rank: entry.rank }))
}
