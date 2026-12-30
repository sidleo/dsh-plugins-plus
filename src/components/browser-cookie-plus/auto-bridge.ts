/**
 * Browser-cookie auto bridge: decides whether the current DSH desktop instance
 * is missing its DevTools debugging port and, if so, relaunches the application
 * with `--remote-debugging-port`.
 *
 * Electron can only open the debugging port at application start, so the
 * "built-in browser without re-login" feature needs that flag. This module
 * checks once after startup: when the parent really is the DSH desktop `.app`
 * and its command line has no debugging port, it relaunches with the port
 * (at most a brief restart).
 *
 * Anti-loop state lives in `$DSH_HOME/browser-plus/auto-bridge.json`: within a
 * guard window an attempted restart is not repeated; a confirmed failure may
 * retry after a minute, and once the attempt budget is spent the planner enters
 * a long cooldown regardless of whether the result file was written (missing or
 * non-failed outcomes must not reset the budget).
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** No repeated automatic relaunch inside this window (ms). */
export const AUTO_BRIDGE_GUARD_MS = 10 * 60_000

/** Minimum delay before retrying after a confirmed failed relaunch (ms). */
export const AUTO_BRIDGE_RETRY_AFTER_MS = 60_000

/** Maximum automatic attempts (including failed retries). */
export const AUTO_BRIDGE_MAX_ATTEMPTS = 3

/** Long cooldown after the attempt limit is reached (ms); a later cold start tries once again. */
export const AUTO_BRIDGE_LONG_COOLDOWN_MS = 30 * 60_000

/** Latest relaunch result file, written by the relaunch shell. */
export const RELAUNCH_RESULT_FILE = 'relaunch-result.json'

/** Automatic relaunch marker file name. */
export const AUTO_BRIDGE_MARKER_FILE = 'auto-bridge.json'

/** Persisted anti-loop state. */
export interface AutoBridgeMarker {
  attempts: number
  lastAt: number
  port?: number | null
  outcome?: string | null
  resultAt?: number | null
}

/** Host parent command parse result. */
export interface HostParentInfo {
  isDesktopApp: boolean
  hasDebugPort: boolean
  port: number | null
  appBundle: string | null
  executableName: string | null
}

/** One automatic-bridge decision. */
export interface AutoBridgePlan {
  action: 'reset' | 'skip' | 'relaunch'
  reason: string
  attempts: number
  lastAt: number | null
}

/** Latest relaunch result file. */
export interface RelaunchResult {
  outcome: 'ok' | 'failed'
  at: number
  port: number | null
  detail: string | null
}

/**
 * Pure decision function.
 *
 * - `reset`: the app already has a debugging port; clear the previous marker;
 * - `skip`: do not relaunch (unsupported platform / disabled / not the desktop
 *   app / an attempt just happened and the last one did not confirm failure);
 * - `relaunch`: confirmed missing port, relaunch with the port.
 */
export function planAutoBridge(input: {
  platform: string
  settings: { autoBridge?: boolean } | null | undefined
  parent: { isDesktopApp?: boolean; hasDebugPort?: boolean } | null | undefined
  marker: AutoBridgeMarker | null | undefined
  now: number
}): AutoBridgePlan {
  const attempts = input.marker && Number.isFinite(input.marker.attempts) ? input.marker.attempts : 0
  const lastAt = input.marker && Number.isFinite(input.marker.lastAt) ? input.marker.lastAt : null
  if (input.platform !== 'darwin') return { action: 'skip', reason: 'platform', attempts, lastAt }
  if (!input.settings || input.settings.autoBridge !== true) {
    return { action: 'skip', reason: 'disabled', attempts, lastAt }
  }
  if (!input.parent || input.parent.isDesktopApp !== true) {
    return { action: 'skip', reason: 'not-desktop', attempts, lastAt }
  }
  if (input.parent.hasDebugPort === true) {
    return { action: 'reset', reason: 'debug-port-present', attempts, lastAt }
  }
  const outcome = input.marker && typeof input.marker.outcome === 'string' ? input.marker.outcome : null
  if (lastAt !== null && input.now - lastAt < AUTO_BRIDGE_GUARD_MS) {
    // A confirmed failure (the new instance still had no port) may retry after
    // one minute instead of waiting out the whole guard; attempts stay bounded.
    const failedRecently =
      outcome === 'failed' && input.now - lastAt >= AUTO_BRIDGE_RETRY_AFTER_MS
    if (failedRecently && attempts < AUTO_BRIDGE_MAX_ATTEMPTS) {
      return { action: 'relaunch', reason: 'retry-after-failure', attempts: attempts + 1, lastAt: input.now }
    }
    return { action: 'skip', reason: 'recent-attempt', attempts, lastAt }
  }
  if (
    attempts >= AUTO_BRIDGE_MAX_ATTEMPTS &&
    lastAt !== null &&
    input.now - lastAt < AUTO_BRIDGE_LONG_COOLDOWN_MS
  ) {
    return { action: 'skip', reason: 'max-attempts', attempts, lastAt }
  }
  if (attempts >= AUTO_BRIDGE_MAX_ATTEMPTS) {
    // Long cooldown expired (including missing/unknown outcomes): give one
    // fresh chance and reset the attempt count.
    return { action: 'relaunch', reason: 'cooldown-expired', attempts: 1, lastAt: input.now }
  }
  return { action: 'relaunch', reason: 'missing-debug-port', attempts: attempts + 1, lastAt: input.now }
}

/** Read the previous auto-bridge marker. */
export async function readAutoBridgeMarker(dir: string): Promise<AutoBridgeMarker | null> {
  try {
    const text = await readFile(join(dir, AUTO_BRIDGE_MARKER_FILE), 'utf8')
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      attempts: Number.isFinite(parsed.attempts) ? Number(parsed.attempts) : 0,
      lastAt: Number.isFinite(parsed.lastAt) ? Number(parsed.lastAt) : 0,
      port: Number.isFinite(parsed.port) ? Number(parsed.port) : null,
      outcome: typeof parsed.outcome === 'string' ? parsed.outcome : null,
      resultAt: Number.isFinite(parsed.resultAt) ? Number(parsed.resultAt) : null,
    }
  } catch {
    return null
  }
}

/** Write the marker before a relaunch; returns false when it cannot be persisted. */
export async function writeAutoBridgeMarker(
  dir: string,
  marker: {
    attempts: number
    lastAt: number | null
    port?: number | null
    outcome?: string | null
    resultAt?: number | null
  },
): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true })
    const target = join(dir, AUTO_BRIDGE_MARKER_FILE)
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`
    await writeFile(
      temp,
      `${JSON.stringify(
        {
          attempts: marker.attempts,
          lastAt: marker.lastAt,
          port: marker.port ?? null,
          outcome: marker.outcome ?? null,
          resultAt: marker.resultAt ?? null,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    try {
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    return true
  } catch {
    return false
  }
}

/** Clear the marker (debug port present, or tests). */
export async function clearAutoBridgeMarker(dir: string): Promise<boolean> {
  try {
    await unlink(join(dir, AUTO_BRIDGE_MARKER_FILE))
    return true
  } catch {
    return false
  }
}

/**
 * Recognise the desktop app and a debugging port in the host parent command line.
 * @param command - output of `ps -ww -o command= -p <ppid>`
 */
export function parseHostParentCommand(command: string): HostParentInfo {
  const text = String(command || '').trim()
  if (!text) {
    return { isDesktopApp: false, hasDebugPort: false, port: null, appBundle: null, executableName: null }
  }
  // The app name may contain spaces (DeepSeek Harness): take everything from
  // the `.app` bundle to the first ` -` argument.
  const match = /^(.*?\.app)\/Contents\/MacOS\/(.+?)(?=\s+-|$)/u.exec(text)
  const appBundle = match ? match[1] : null
  const executableName = match ? match[2] : null
  const portMatch = /--remote-debugging-port(?:=|\s+)(\d+)/u.exec(text)
  const hasDebugPort = portMatch !== null
  return {
    isDesktopApp: appBundle !== null && executableName !== null,
    hasDebugPort,
    port: hasDebugPort ? Number(portMatch[1]) : null,
    appBundle,
    executableName,
  }
}

/** Read the latest relaunch result written by the relaunch shell. */
export async function readRelaunchResult(dir: string): Promise<RelaunchResult | null> {
  try {
    const text = await readFile(join(dir, RELAUNCH_RESULT_FILE), 'utf8')
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.outcome !== 'ok' && parsed.outcome !== 'failed') return null
    const at = Number.isFinite(parsed.at) ? Number(parsed.at) : 0
    return {
      outcome: parsed.outcome,
      at: at > 1e12 ? at : at * 1000,
      port: Number.isFinite(parsed.port) ? Number(parsed.port) : null,
      detail: typeof parsed.detail === 'string' ? parsed.detail : null,
    }
  } catch {
    return null
  }
}

/** Write a relaunch result atomically (used when the spawn itself fails). */
export async function writeRelaunchResult(dir: string, result: RelaunchResult): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true })
    const target = join(dir, RELAUNCH_RESULT_FILE)
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`
    await writeFile(
      temp,
      `${JSON.stringify({
        outcome: result.outcome,
        at: result.at,
        port: result.port,
        detail: result.detail,
      })}\n`,
      'utf8',
    )
    try {
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    return true
  } catch {
    return false
  }
}

/** Clear the latest relaunch result file. */
export async function clearRelaunchResult(dir: string): Promise<boolean> {
  try {
    await unlink(join(dir, RELAUNCH_RESULT_FILE))
    return true
  } catch {
    return false
  }
}
