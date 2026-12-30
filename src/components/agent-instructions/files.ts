/**
 * Bounded, abort-aware instruction-file probes and reads over an optional
 * `ctx.fs` provider (node-fs fallback mirrors the original agent-instructions
 * behavior). The four-layer directory model lives in `./discovery.ts`; this
 * module offers the per-candidate stat/read primitives the reconciliation
 * pipeline and baseline loading share.
 *
 * @module @sidleo3/agent-instructions-plus/files
 */

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { FileSystem, FsInfo, FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import { globalHomeDisplay, type InstructionScanConfig } from './config.ts'
import { trimmedInstructionDigest } from './digest.ts'
import { buildScanDirectories } from './discovery.ts'
import {
  AGENTS_GLOBAL_DIRECTORY,
  escapeProjectDisplayPath,
  instructionCandidateGroup,
  renderWorkspaceInstructionSet,
  scopeForDisplayPath,
  USER_GLOBAL_DIRECTORY,
  USER_GLOBAL_FILE,
  type RenderedWorkspaceContext,
} from './render.ts'

/** An instruction candidate identified by absolute and display paths. */
export interface InstructionFile {
  absolutePath: string
  displayPath: string
}

/** An instruction file whose UTF-8 content was read successfully. */
export interface LoadedInstructionFile extends InstructionFile {
  content: string
  /**
   * Logical scope directory this file belongs to (`user-global`,
   * `agents-global`, `.`, or a project-relative directory). The loader knows
   * it directly; consumers that only have a `displayPath` fall back to
   * `scopeForDisplayPath`.
   */
  scope?: string
  /** Provider freshness token when the file was loaded through `ctx.fs`. */
  version?: FsVersion
}

/** A scope candidate probed successfully with its provider metadata. */
export interface ProbedInstructionFile extends InstructionFile {
  target: FsTarget
  version: FsVersion
  size?: number
}

/** Tri-state stat probe distinguishing confirmed absence from provider failure. */
export type StatFileProbe =
  | { kind: 'present'; target?: FsTarget; version?: FsVersion; size?: number }
  | { kind: 'absent' }
  | { kind: 'unavailable' }

function signalOptions(signal?: AbortSignal): { signal: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal }
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** Host-filesystem stat with tri-state classification. */
async function nodeStatFile(path: string, signal?: AbortSignal): Promise<StatFileProbe> {
  try {
    signal?.throwIfAborted()
    // stat (not lstat) follows a final-component symlink so a link to a regular
    // file loads; a broken link surfaces as ENOENT and is treated as absent.
    const info = await stat(path)
    signal?.throwIfAborted()
    if (!info.isFile()) return { kind: 'absent' }
    // Freshness token for the node-fs fallback: mtime+size changes whenever the
    // file content could change.
    return {
      kind: 'present',
      version: `${info.mtimeMs}:${info.size}` as FsVersion,
      size: info.size,
    }
  } catch (error: unknown) {
    signal?.throwIfAborted()
    return isMissingPathError(error) ? { kind: 'absent' } : { kind: 'unavailable' }
  }
}

/** Provider-backed stat with tri-state classification. */
async function fsStatFile(
  path: string,
  fileSystem: FileSystem,
  signal?: AbortSignal,
): Promise<StatFileProbe> {
  // resolve() follows a final-component symlink to its target's stable identity;
  // stat then classifies that target. A missing path or non-file target
  // (including a link to a directory) is absent.
  try {
    const target = await fileSystem.resolve(path, signalOptions(signal))
    signal?.throwIfAborted()
    const info = await fileSystem.stat(target, signal)
    signal?.throwIfAborted()
    if (info?.type !== 'file') return { kind: 'absent' }
    return {
      kind: 'present',
      target,
      version: info.version,
      ...info.size === undefined ? {} : { size: info.size },
    }
  } catch {
    signal?.throwIfAborted()
    return { kind: 'unavailable' }
  }
}

/**
 * Probe one absolute candidate path through the provider or host filesystem.
 * @param path - absolute candidate path.
 * @param fileSystem - optional provider used instead of host probes.
 * @param signal - cancellation for provider and host probes.
 */
export function statCandidate(
  path: string,
  fileSystem?: FileSystem,
  signal?: AbortSignal,
): Promise<StatFileProbe> {
  return fileSystem === undefined ? nodeStatFile(path, signal) : fsStatFile(path, fileSystem, signal)
}

async function existsAsMarker(path: string, fileSystem?: FileSystem, signal?: AbortSignal): Promise<boolean> {
  if (fileSystem !== undefined) {
    try {
      const target = await fileSystem.resolve(path, signalOptions(signal))
      return await fileSystem.stat(target, signal) !== undefined
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }
  try {
    signal?.throwIfAborted()
    await stat(path)
    signal?.throwIfAborted()
    return true
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

/**
 * Walk upward to the first directory containing a configured root marker.
 * @param cwd - absolute directory where the walk begins.
 * @param markers - child names that identify a project root.
 * @param fileSystem - optional provider used instead of host filesystem probes.
 * @param signal - cancellation for provider and host probes.
 * @returns the discovered project root, or `cwd` when no marker exists.
 */
export async function findProjectRoot(
  cwd: string,
  markers: readonly string[],
  fileSystem?: FileSystem,
  signal?: AbortSignal,
): Promise<string> {
  let current = resolve(cwd)
  for (;;) {
    for (const marker of markers) {
      if (await existsAsMarker(join(current, marker), fileSystem, signal)) return current
    }
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

/**
 * Build the inclusive root-to-cwd directory chain, ordered broadest → most specific.
 */
export function ancestorChain(root: string, cwd: string): string[] {
  const chain: string[] = []
  let current = resolve(cwd)
  const resolvedRoot = resolve(root)
  while (current !== resolvedRoot) {
    chain.push(current)
    const parent = dirname(current)
    /* v8 ignore next -- discovery always supplies cwd or an ancestor root. */
    if (parent === current) break
    current = parent
  }
  chain.push(resolvedRoot)
  return chain.reverse()
}

/**
 * Find descendant directories crossed between a root and a touched file.
 * @param root - root that bounds nested discovery.
 * @param touchedPath - absolute path or path relative to `root`.
 * @returns descendant directories from shallowest through the touched file's parent.
 */
export function descendantDirsBetween(root: string, touchedPath: string): string[] {
  const resolvedRoot = resolve(root)
  const targetPath = isAbsolute(touchedPath) ? resolve(touchedPath) : resolve(resolvedRoot, touchedPath)
  const targetDir = dirname(targetPath)
  const rel = relative(resolvedRoot, targetDir)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return []
  return ancestorChain(resolvedRoot, targetDir).slice(1)
}

/** Convert an absolute instruction path to its base-relative display form. */
export function relativeDisplay(base: string, path: string): string {
  return relative(base, path)
}

/**
 * Drop later candidates whose trimmed content duplicates an earlier member of
 * the same candidate group. The two user-global homes form one group (identical
 * content renders once, from `~/.dsh` first); every project directory is its
 * own group. The earliest candidate in rendering order is kept.
 */
export function dedupInstructionFilesByDirectory(files: LoadedInstructionFile[]): LoadedInstructionFile[] {
  const keptDigestsByGroup = new Map<string, Set<string>>()
  const kept: LoadedInstructionFile[] = []
  for (const file of files) {
    const group = instructionCandidateGroup(file.scope ?? scopeForDisplayPath(file.displayPath))
    let digests = keptDigestsByGroup.get(group)
    if (digests === undefined) {
      digests = new Set()
      keptDigestsByGroup.set(group, digests)
    }
    const digest = trimmedInstructionDigest(file.content)
    if (digests.has(digest)) continue
    digests.add(digest)
    kept.push(file)
  }
  return kept
}

async function* nodeTextChunks(path: string, signal?: AbortSignal): AsyncIterable<string> {
  const stream = createReadStream(path, { encoding: 'utf8', signal })
  for await (const chunk of stream) yield String(chunk)
}

/**
 * Read one candidate under the per-file byte cap.
 * @param file - probed metadata (path and, when provider-backed, target/version).
 * @param maxSourceBytes - maximum UTF-8 bytes accepted from the source.
 * @param fileSystem - optional provider used for the streaming read.
 * @param signal - cancellation for provider streaming.
 * @returns the file content, or undefined when unreadable or over budget.
 */
export async function readCandidateBounded(
  file: { absolutePath: string; target?: FsTarget; size?: number },
  maxSourceBytes: number,
  fileSystem?: FileSystem,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted()
  if (file.size !== undefined && file.size > maxSourceBytes) return undefined
  try {
    const chunks = fileSystem === undefined || file.target === undefined
      ? nodeTextChunks(file.absolutePath, signal)
      : await fileSystem.streamText(file.target, signal)
    const parts: string[] = []
    let bytes = 0
    for await (const chunk of chunks) {
      signal?.throwIfAborted()
      bytes += Buffer.byteLength(chunk, 'utf8')
      if (bytes > maxSourceBytes) return undefined
      parts.push(chunk)
    }
    signal?.throwIfAborted()
    return parts.join('')
  } catch {
    signal?.throwIfAborted()
    // A file may disappear or become unreadable after its metadata probe.
    return undefined
  }
}

/** Rendered baseline plus the successfully read and retained files. */
export interface RenderedInstructionSet {
  rendered: RenderedWorkspaceContext
  /** Successfully read candidates before content deduplication and byte budgeting. */
  observed: LoadedInstructionFile[]
  /** Candidates retained by content deduplication and byte budgeting. */
  included: LoadedInstructionFile[]
  /**
   * Candidates dropped by content deduplication only. Their content is
   * represented by a winner in the same candidate group, so they stay eligible
   * for promotion if that winner disappears.
   */
  deduped: LoadedInstructionFile[]
}

/** Display form for the user-global instruction file. */
export function userGlobalDisplayPath(dshHome: string): string {
  return `${dshHome}/AGENTS.md`
}

/**
 * Display form of one user-global instruction file, selected by scope.
 * @param config - normalized plugin configuration.
 * @param directory - `user-global` or `agents-global`.
 * @param candidateName - file name inside that home (defaults to `AGENTS.md`).
 * @returns the configured home path plus the file name.
 */
export function globalDisplayPath(
  config: InstructionScanConfig,
  directory: string,
  candidateName: string = USER_GLOBAL_FILE,
): string {
  return `${globalHomeDisplay(config, directory)}/${candidateName}`
}

/**
 * Discover, read, and render the baseline instruction chain across the
 * configured four layers, in rendering order (broadest first).
 *
 * The selectable candidate names apply to every layer, including the two
 * user-global homes.
 *
 * @param config - normalized plugin configuration.
 * @param cwd - absolute session working directory.
 * @param fileSystem - optional provider used instead of host filesystem reads.
 * @param options - cancellation, baseline-replacement, and pre-resolved project root.
 * @returns rendered baseline and retained files, or undefined when nothing loads.
 */
export async function loadBaselineInstructionSet(
  config: InstructionScanConfig,
  cwd: string,
  fileSystem?: FileSystem,
  options: { signal?: AbortSignal; replacePreviousBaseline?: boolean; projectRoot?: string } = {},
): Promise<RenderedInstructionSet | undefined> {
  if (config.maxBytes <= 0 || !Number.isFinite(config.maxBytes)) return undefined
  if (config.maxSourceBytes <= 0 || !Number.isFinite(config.maxSourceBytes)) return undefined
  const loaded: LoadedInstructionFile[] = []
  const seen = new Set<string>()
  const projectRoot = options.projectRoot
    ?? (config.scanProject
      ? await findProjectRoot(cwd, config.projectRootMarkers, fileSystem, options.signal)
      : resolve(cwd))
  for (const dir of buildScanDirectories(config, cwd, projectRoot)) {
    const isGlobalLayer = dir.source === 'global' || dir.source === 'agents-global'
    const directory = isGlobalLayer
      ? dir.source === 'agents-global' ? AGENTS_GLOBAL_DIRECTORY : USER_GLOBAL_DIRECTORY
      : dir.scope
    const candidates = [...config.instructionFileCandidates, ...config.localInstructionFileCandidates]
    for (const candidate of candidates) {
      const absolutePath = join(dir.dir, candidate)
      if (seen.has(absolutePath)) continue
      const probe = await statCandidate(absolutePath, fileSystem, options.signal)
      if (probe.kind !== 'present') continue
      const content = await readCandidateBounded(
        { absolutePath, ...probe.target === undefined ? {} : { target: probe.target }, ...probe.size === undefined ? {} : { size: probe.size } },
        config.maxSourceBytes,
        fileSystem,
        options.signal,
      )
      if (content === undefined) continue
      seen.add(absolutePath)
      loaded.push({
        absolutePath,
        displayPath: isGlobalLayer
          ? globalDisplayPath(config, directory, candidate)
          : escapeProjectDisplayPath(relative(dir.displayBase, absolutePath) || candidate),
        scope: directory,
        content,
        ...probe.version === undefined ? {} : { version: probe.version },
      })
    }
  }
  const retained = dedupInstructionFilesByDirectory(loaded)
  const deduped = loaded.filter(file => !retained.includes(file))
  if (retained.length === 0) {
    if (options.replacePreviousBaseline !== true) return undefined
    const { rendered, included } = renderWorkspaceInstructionSet([], {
      maxBytes: config.maxBytes,
      replacePreviousBaseline: true,
    })
    return { rendered, observed: [], included, deduped }
  }
  const { rendered, included } = renderWorkspaceInstructionSet(retained, {
    maxBytes: config.maxBytes,
    ...options.replacePreviousBaseline === undefined
      ? {}
      : { replacePreviousBaseline: options.replacePreviousBaseline },
  })
  return { rendered, observed: loaded, included, deduped }
}
