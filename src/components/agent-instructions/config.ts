/**
 * agent-instructions-plus settings, as the discovery pipeline uses them.
 *
 * The values live in the core row's `components["agent-instructions-plus"]`
 * section; this module names the subset the pipeline reads and keeps the old
 * cross-field rules (the scan layers are mutually exclusive) in one place.
 *
 * @module @sidleo3/dsh-plugins-plus/agent-instructions/config
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentInstructionsConfig } from '../../core/config.ts'
import { AGENTS_GLOBAL_DIRECTORY, USER_GLOBAL_DIRECTORY } from './render.ts'

export type { AgentInstructionsConfig }

const RESERVED_PATH_SEGMENTS = new Set(['', '.', '..'])

/** Default harness home placeholder stored in configuration until resolution. */
export const DEFAULT_DSH_HOME = '~/.dsh'

/** Default shared agents home placeholder stored in configuration until resolution. */
export const DEFAULT_AGENTS_HOME = '~/.agents'

/** The instruction-discovery settings the pipeline consumes. */
export type InstructionScanConfig = Pick<
  AgentInstructionsConfig,
  | 'scanCwd'
  | 'scanProject'
  | 'scanParents'
  | 'scanGlobal'
  | 'instructionFileCandidates'
  | 'localInstructionFileCandidates'
  | 'projectRootMarkers'
  | 'dshHome'
  | 'agentsHome'
  | 'maxBytes'
  | 'maxSourceBytes'
>

/** Defaults for a composition that mounts the pipeline without the core row. */
export const DEFAULT_CONFIG: InstructionScanConfig = {
  scanCwd: true,
  scanProject: true,
  scanParents: false,
  scanGlobal: true,
  instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
  localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
  projectRootMarkers: ['.git'],
  dshHome: DEFAULT_DSH_HOME,
  agentsHome: DEFAULT_AGENTS_HOME,
  maxBytes: 65536,
  maxSourceBytes: 1048576,
}

/**
 * Expand only the shell home forms DSH understands: `~`, `~/` and `~\\`.
 * Unlike a bare `replace(/^~/)`, this leaves `~otheruser` untouched and uses
 * the OS home directory instead of `process.env.HOME` (which is absent on
 * native Windows and ignores `DSH_HOME`/`DSH_AGENTS_HOME`).
 * @param value - configured path, possibly starting with a home placeholder.
 * @returns the path with a leading home placeholder expanded.
 */
export function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

function envValue(name: string): string | undefined {
  const value = process.env[name]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Resolved user-global root plus the symbolic form shown to the model. */
export interface ResolvedGlobalHome {
  /** Absolute directory holding instruction candidates. */
  path: string
  /** Symbolic directory label used in display paths (`~/.dsh`, `$DSH_HOME`, ...). */
  display: string
}

/**
 * Resolve the harness home. An explicit non-default path wins; the default
 * placeholder follows DSH's `$DSH_HOME` override before expanding `~`.
 * @param config - normalized scan configuration.
 * @returns absolute path and model-facing label.
 */
export function resolveDshHome(config: Pick<InstructionScanConfig, 'dshHome'>): ResolvedGlobalHome {
  const override = config.dshHome === DEFAULT_DSH_HOME ? envValue('DSH_HOME') : undefined
  if (override !== undefined) return { path: resolve(expandHomePath(override)), display: '$DSH_HOME' }
  return { path: resolve(expandHomePath(config.dshHome)), display: config.dshHome }
}

/**
 * Resolve the shared agents home. The default placeholder follows
 * `$DSH_AGENTS_HOME` before expanding `~`.
 * @param config - normalized scan configuration.
 * @returns absolute path and model-facing label.
 */
export function resolveAgentsHome(config: Pick<InstructionScanConfig, 'agentsHome'>): ResolvedGlobalHome {
  const override = config.agentsHome === DEFAULT_AGENTS_HOME ? envValue('DSH_AGENTS_HOME') : undefined
  if (override !== undefined) return { path: resolve(expandHomePath(override)), display: '$AGENTS_HOME' }
  return { path: resolve(expandHomePath(config.agentsHome)), display: config.agentsHome }
}

/**
 * Resolve one of the two user-global homes by its logical scope directory.
 * @param config - normalized scan configuration.
 * @param directory - `user-global` or `agents-global`.
 * @returns absolute path and model-facing label.
 */
export function resolveGlobalHome(
  config: Pick<InstructionScanConfig, 'dshHome' | 'agentsHome'>,
  directory: string,
): ResolvedGlobalHome {
  return directory === AGENTS_GLOBAL_DIRECTORY ? resolveAgentsHome(config) : resolveDshHome(config)
}

/**
 * Symbolic directory label used in model-facing global display paths.
 * @param config - normalized scan configuration.
 * @param directory - `user-global` or `agents-global`.
 * @returns the home label without a trailing file name.
 */
export function globalHomeDisplay(
  config: Pick<InstructionScanConfig, 'dshHome' | 'agentsHome'>,
  directory: string,
): string {
  if (directory === USER_GLOBAL_DIRECTORY) return resolveDshHome(config).display
  if (directory === AGENTS_GLOBAL_DIRECTORY) return resolveAgentsHome(config).display
  return directory
}

/**
 * Normalize a settings record into a usable scan configuration.
 *
 * Core normalization happens in the core row; this repeats the cross-field
 * rules for the case where the pipeline is loaded with a plain config (a
 * hand-written preset row, or tests).
 * @param input - settings record from the bundle service or a Loader row.
 * @returns a safe scan configuration.
 */
export function normalizeConfig(input: unknown): InstructionScanConfig {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const scanParents = source.scanParents === true
  return {
    scanCwd: source.scanCwd !== false,
    scanProject: scanParents ? false : source.scanProject !== false,
    scanParents,
    scanGlobal: source.scanGlobal !== false,
    instructionFileCandidates: resolveCandidates(
      source.instructionFileCandidates,
      DEFAULT_CONFIG.instructionFileCandidates,
    ),
    localInstructionFileCandidates: resolveCandidates(
      source.localInstructionFileCandidates,
      DEFAULT_CONFIG.localInstructionFileCandidates,
    ),
    projectRootMarkers: resolveCandidates(source.projectRootMarkers, DEFAULT_CONFIG.projectRootMarkers),
    dshHome:
      typeof source.dshHome === 'string' && source.dshHome.trim().length > 0
        ? source.dshHome.trim()
        : DEFAULT_CONFIG.dshHome,
    agentsHome:
      typeof source.agentsHome === 'string' && source.agentsHome.trim().length > 0
        ? source.agentsHome.trim()
        : DEFAULT_CONFIG.agentsHome,
    maxBytes: resolveByteBudget(source.maxBytes, DEFAULT_CONFIG.maxBytes),
    maxSourceBytes: resolveByteBudget(source.maxSourceBytes, DEFAULT_CONFIG.maxSourceBytes),
  }
}

/**
 * Resolve a byte budget. Zero disables the layer/budget; negative, NaN,
 * non-integer, or non-number values fall back to the default.
 * @param value - raw configured value.
 * @param fallback - default budget.
 * @returns a non-negative integer budget.
 */
function resolveByteBudget(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
}

/**
 * Keep candidate names usable as a single file name. An explicit empty array
 * is preserved (it disables that candidate layer, matching DSH 0.4); only a
 * missing/non-array value uses the defaults.
 */
function resolveCandidates(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0 && !RESERVED_PATH_SEGMENTS.has(entry) && !/[\\/]/.test(entry))
}
