/**
 * Host desktop screen-lock detection for notify-plus.
 *
 * The phone should stay quiet while the user is sitting at an unlocked host:
 * when a desktop notification channel exists (a notifiable page or the
 * osascript / notify-send fallback), the Host skips Web Push to phones.
 * Knowing the lock state is best-effort because a headless or unknown platform
 * has no desktop session; only an explicit "unlocked" answer suppresses push.
 * Any failure answers "unknown", so alerts are never lost when probing fails.
 *
 * @module @sidleo3/dsh-plugins-plus/notify-plus/desktop-state
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

export type HostScreenState = 'locked' | 'unlocked' | 'unknown'

type CommandRunner = (file: string, args: string[], signal?: AbortSignal) => Promise<string>

export interface HostScreenProbeOptions {
  /** Defaults to the running process platform. */
  platform?: NodeJS.Platform
  /** Supplies XDG_SESSION_ID on Linux. */
  env?: NodeJS.ProcessEnv
  /** Test seam replacing the child-process runner. */
  run?: CommandRunner
  /** Cancels an in-flight probe (the child process is killed on abort). */
  signal?: AbortSignal
}

function runFile(file: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', timeout: 1500, windowsHide: true, maxBuffer: 1024 * 1024, signal },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

function truthy(value: string): boolean {
  return /^(yes|true|1)$/i.test(value)
}

/**
 * Parse macOS `ioreg -n Root -d1` output. The session key wins when present
 * because it is per-user; `IOConsoleLocked` is the console-wide fallback.
 * Both the compact text form and the XML plist form are accepted.
 */
export function parseMacScreenState(output: string): HostScreenState {
  for (const key of ['CGSSessionScreenIsLocked', 'IOConsoleLocked']) {
    const xml = output.match(new RegExp(`<key>${key}<\\/key>\\s*<(true|false)\\s*\\/>`, 'i'))
    if (xml) return xml[1].toLowerCase() === 'true' ? 'locked' : 'unlocked'
    const text = output.match(new RegExp(`["']?${key}["']?\\s*=\\s*["']?(Yes|No|true|false)\\b`, 'i'))
    if (text) return truthy(text[1]) ? 'locked' : 'unlocked'
  }
  return 'unknown'
}

/** Parse `tasklist /FI "IMAGENAME eq LogonUI.exe" /NH /FO CSV` output. */
export function parseWindowsScreenState(output: string): HostScreenState {
  if (/LogonUI\.exe/i.test(output)) return 'locked'
  return output.trim().length > 0 ? 'unlocked' : 'unknown'
}

/** Parse `loginctl show-session <id> -p LockedHint --value` output. */
export function parseLinuxScreenState(output: string): HostScreenState {
  const value = output.trim().toLowerCase()
  if (value === 'yes' || value === 'true' || value === '1') return 'locked'
  if (value === 'no' || value === 'false' || value === '0') return 'unlocked'
  return 'unknown'
}

/**
 * Detect whether the host desktop session is locked. Never throws.
 * @param options - platform/runner overrides for tests.
 */
export async function readHostScreenState(options: HostScreenProbeOptions = {}): Promise<HostScreenState> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const run = options.run ?? runFile
  const signal = options.signal
  try {
    if (platform === 'darwin') {
      const ioreg = existsSync('/usr/sbin/ioreg') ? '/usr/sbin/ioreg' : 'ioreg'
      return parseMacScreenState(await run(ioreg, ['-n', 'Root', '-d1'], signal))
    }
    if (platform === 'win32') {
      return parseWindowsScreenState(
        await run('tasklist', ['/FI', 'IMAGENAME eq LogonUI.exe', '/NH', '/FO', 'CSV'], signal),
      )
    }
    if (platform === 'linux') {
      const session = env.XDG_SESSION_ID?.trim() || 'self'
      return parseLinuxScreenState(
        await run('loginctl', ['show-session', session, '-p', 'LockedHint', '--value'], signal),
      )
    }
  } catch {
    return 'unknown'
  }
  return 'unknown'
}

/**
 * Suppress Web Push to phones only when the Host screen is unlocked and a
 * desktop notification channel exists, so the alert is not lost on a host with
 * no visible notification path.
 */
export function shouldSuppressMobilePush(hostScreen: HostScreenState, hasDesktopChannel: boolean): boolean {
  return hostScreen === 'unlocked' && hasDesktopChannel
}
