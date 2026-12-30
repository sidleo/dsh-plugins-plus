/**
 * skill-filesystem-plus change watching — @sidleo3/skill-filesystem-plus
 *
 * Keeps a discovered skill catalog current when the filesystem changes outside
 * the first-party `write`/`edit` tools: an external IDE, git, or a shell
 * command. The built-in `dsh-skill-filesystem` covers this with Chokidar, and
 * without it a skill added on disk stays invisible until the next catalog
 * rebuild — the one substantive behaviour gap this module closes.
 *
 * Two responsibilities, mirroring the built-in provider's design:
 *
 *  - **Existing roots** are watched with Chokidar at depth 1. Only events that
 *    can change the catalog matter (a direct `<name>.md`, a direct
 *    `<name>/SKILL.md`, or a direct child directory appearing/disappearing);
 *    edits under `references/`, `scripts/` and friends are ignored so a skill's
 *    own resources do not churn the model's catalog.
 *  - **Missing roots** are probed one path segment at a time with
 *    `fs.watchFile`, walking up to the nearest existing ancestor. A root that
 *    does not exist yet (a `.claude/skills` directory the user has not created)
 *    is therefore picked up when it appears, without polling the whole tree.
 *
 * Roots are retained per observation owner (a workspace cwd), reference
 * counted across owners, and evicted least-recently-used when `maxProjects`
 * owners are active. A failed watcher stays tracked and is retried on the next
 * successful discovery; events are coalesced per microtask batch into one
 * invalidation.
 *
 * @module @sidleo3/skill-filesystem-plus/watcher
 */

import { realpathSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import chokidar from 'chokidar'

/** Tuning for the watcher; all fields have working defaults. */
export interface WatchConfig {
  /** Use polling instead of native filesystem events. */
  usePolling: boolean
  /** Quiet period before an atomic write is reported. */
  stabilityThresholdMs: number
  /** Poll / probe interval, in milliseconds. */
  pollIntervalMs: number
  /** Upper bound on simultaneously tracked observation owners (workspaces). */
  maxProjects: number
  /** Follow symlinked roots. */
  followSymlinks: boolean
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  usePolling: false,
  stabilityThresholdMs: 200,
  pollIntervalMs: 500,
  maxProjects: 64,
  followSymlinks: true,
}

/** One watcher handle, either a Chokidar watcher or a missing-root probe. */
interface WatchHandle {
  close(): Promise<void> | void
}

/** How one root is currently being observed. */
type WatchMode =
  | { kind: 'root'; anchor: string }
  | { kind: 'ancestor'; nextPath: string }

/** Per-root watcher state. */
interface RootState {
  path: string
  /**
   * The real path actually watched, once a watcher is open.
   *
   * Chokidar reports events against this path, and on a platform where the
   * configured root traverses a symlink (macOS `/tmp` → `/private/tmp`) it
   * differs from `path`. Comparing events against `path` would make every
   * containment check fail and silently drop all of them.
   */
  anchor?: string
  handle?: WatchHandle
  unhealthy: boolean
  /** Pending open/rewatch, so concurrent callers share one attempt. */
  opening?: Promise<void>
  /** A rewatch task is already queued for this state. */
  rewatchQueued?: boolean
}

/** Logger seam; the host passes its Cordis logger, tests may omit it. */
export interface WatchLogger {
  warn(message: string): void
}

/**
 * Watch a changing set of skill roots and invalidate once per change batch.
 *
 * Each `observeRoots` call reports the roots used by one discovery owner
 * (normally the workspace cwd). An owner's set replaces its previous set;
 * roots still referenced by another owner stay watched, so concurrent
 * workspaces do not tear down each other's watchers. It never reads skill
 * content itself — invalidation only asks the registry to rebuild.
 */
export class SkillWatcher {
  private readonly states = new Map<string, RootState>()
  private readonly owners = new Map<string, Set<string>>()
  private readonly refs = new Map<string, number>()
  private readonly config: WatchConfig
  private closing = false
  private invalidationQueued = false
  private queue: Promise<void> = Promise.resolve()
  private disposal: Promise<void> | undefined
  private readonly lifecycle = new AbortController()

  constructor(
    private readonly invalidate: () => void,
    private readonly logger: WatchLogger | undefined,
    config: Partial<WatchConfig> = {},
  ) {
    const requested = config.maxProjects ?? DEFAULT_WATCH_CONFIG.maxProjects
    const maxProjects = Number.isFinite(requested) && requested >= 1
      ? Math.floor(requested)
      : DEFAULT_WATCH_CONFIG.maxProjects
    this.config = { ...DEFAULT_WATCH_CONFIG, ...config, maxProjects }
  }

  /**
   * Report the current roots for one observation owner.
   *
   * Roots removed from this owner's set are released when no other owner
   * references them; newly referenced roots are watched (or retried when a
   * previous open failed). Returns false when at least one watcher could not
   * be opened, so discovery can be marked incomplete and retried.
   *
   * @param roots - absolute skill root paths to observe.
   * @param owner - observation owner (e.g. workspace cwd); distinct owners keep
   *   their roots alive until `maxProjects` is exceeded.
   * @returns whether every root in this observation is watched.
   */
  observeRoots(roots: readonly string[], owner = 'default'): Promise<boolean> {
    if (this.closing) return Promise.resolve(true)
    const normalized = [...new Set(roots.filter(path => typeof path === 'string' && path.length > 0))]
    return this.enqueue(() => this.applyObservation(normalized, owner))
  }

  /** Release every watcher and stop observing; resolves after all handles close. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.closing = true
    this.lifecycle.abort(new Error('skill-filesystem-plus watcher disposed'))
    this.disposal = this.enqueue(async () => {
      const states = [...this.states.values()]
      this.states.clear()
      this.owners.clear()
      this.refs.clear()
      await Promise.all(states.map(state => this.closeHandle(state)))
    })
    return this.disposal
  }

  /** Whether a host filesystem path can change one of the watched skill roots. */
  isSkillPath(targetPath: string): boolean {
    const target = resolve(targetPath)
    for (const root of this.states.keys()) {
      if (isPotentialSkillPath(root, target)) return true
    }
    return false
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private async applyObservation(roots: string[], owner: string): Promise<boolean> {
    if (this.closing) return true
    const next = new Set(roots)
    const previous = this.owners.get(owner) ?? new Set<string>()
    const closingStates: RootState[] = []
    for (const path of next) {
      if (!previous.has(path)) this.retain(path)
    }
    for (const path of previous) {
      if (!next.has(path)) this.release(path, closingStates)
    }
    // Re-insert the owner so Map order tracks recency for LRU eviction.
    this.owners.delete(owner)
    this.owners.set(owner, next)
    let evicted = false
    while (this.owners.size > this.config.maxProjects) {
      const oldest = this.owners.keys().next()
      if (oldest.done) break
      if (oldest.value === owner) break
      const dropped = this.owners.get(oldest.value) ?? new Set<string>()
      this.owners.delete(oldest.value)
      for (const path of dropped) this.release(path, closingStates)
      evicted = true
    }
    if (closingStates.length > 0) {
      await Promise.all(closingStates.map(state => this.closeHandle(state)))
    }
    if (evicted) this.queueInvalidation()
    let complete = true
    await Promise.all([...next].map(async path => {
      const state = this.states.get(path)
      if (state === undefined) return
      try {
        if (state.handle === undefined || state.unhealthy) await this.ensureWatcher(state)
      } catch (error) {
        complete = false
        state.unhealthy = true
        if (!this.closing) {
          this.logger?.warn(`skill-filesystem-plus: failed to watch ${state.path}: ${messageOf(error)}`)
        }
      }
    }))
    return complete
  }

  private retain(path: string): void {
    const count = (this.refs.get(path) ?? 0) + 1
    this.refs.set(path, count)
    if (count === 1 && !this.states.has(path)) {
      this.states.set(path, { path, unhealthy: false })
    }
  }

  private release(path: string, closingStates: RootState[]): void {
    const count = (this.refs.get(path) ?? 1) - 1
    if (count > 0) {
      this.refs.set(path, count)
      return
    }
    this.refs.delete(path)
    const state = this.states.get(path)
    if (state === undefined) return
    this.states.delete(path)
    closingStates.push(state)
  }

  private async closeHandle(state: RootState): Promise<void> {
    const opening = state.opening
    if (opening !== undefined) {
      try { await opening } catch { /* failed open left no handle */ }
    }
    const handle = state.handle
    state.handle = undefined
    state.anchor = undefined
    if (handle === undefined) return
    try {
      await handle.close()
    } catch (error) {
      this.logger?.warn('skill-filesystem-plus: failed to close watcher: ' + messageOf(error))
    }
  }

  /** Open (or re-open) the watcher for one root, sharing one in-flight attempt. */
  private ensureWatcher(state: RootState): Promise<void> {
    if (state.opening !== undefined) return state.opening
    if (this.closing || this.states.get(state.path) !== state) return Promise.resolve()
    const opening = this.openStableWatcher(state)
    state.opening = opening
    const settle = (): void => {
      if (state.opening === opening) state.opening = undefined
    }
    void opening.then(settle, settle)
    return opening.then(undefined, (error: unknown) => {
      state.unhealthy = true
      throw error
    })
  }

  private async openStableWatcher(state: RootState): Promise<void> {
    while (!this.closing && this.states.get(state.path) === state) {
      const mode = await resolveWatchMode(state.path, this.config.followSymlinks)
      if (this.closing || this.states.get(state.path) !== state) return
      const handle = mode.kind === 'ancestor'
        ? this.openAncestorProbe(state, mode)
        : await this.openRootWatcher(state, mode)
      // Closing or a root removal can win while the watcher is being opened.
      // Never attach an orphan handle nobody would close.
      if (this.closing || this.states.get(state.path) !== state) {
        await closeQuietly(handle)
        return
      }
      // The path can change while opening (a missing root appears, or a live
      // root disappears). Keep the handle only if the mode is still current.
      const current = await resolveWatchMode(state.path, this.config.followSymlinks)
      if (this.closing || this.states.get(state.path) !== state) {
        await closeQuietly(handle)
        return
      }
      if (sameMode(mode, current)) {
        state.handle = handle
        // Events arrive against the watched (real) path, so record it.
        state.anchor = mode.kind === 'root' ? mode.anchor : undefined
        state.unhealthy = false
        return
      }
      await closeQuietly(handle)
    }
  }

  /**
   * Probe a missing root one segment at a time.
   *
   * `fs.watchFile` on the nearest existing ancestor's next path segment turns
   * "the directory was created" into an event without walking the tree.
   */
  private openAncestorProbe(state: RootState, mode: { kind: 'ancestor'; nextPath: string }): WatchHandle {
    const listener = (): void => { void this.onProbeEvent(state, mode) }
    watchFile(mode.nextPath, { persistent: false, interval: this.config.pollIntervalMs }, listener)
    return { close: () => { unwatchFile(mode.nextPath, listener) } }
  }

  private async onProbeEvent(state: RootState, mode: { kind: 'ancestor'; nextPath: string }): Promise<void> {
    let current: WatchMode
    try {
      current = await resolveWatchMode(state.path, this.config.followSymlinks)
    } catch (error) {
      if (!this.closing && this.states.get(state.path) === state) this.onWatcherError(state, error)
      return
    }
    if (this.closing || this.states.get(state.path) !== state || sameMode(mode, current)) return
    this.queueInvalidation()
    state.unhealthy = true
    this.scheduleRewatch(state)
  }

  private async openRootWatcher(state: RootState, mode: { kind: 'root'; anchor: string }): Promise<WatchHandle> {
    const signal = this.lifecycle.signal
    if (signal.aborted) throw signal.reason ?? new Error('skill-filesystem-plus watcher disposed')
    const watcher = chokidar.watch(mode.anchor, {
      persistent: true,
      ignoreInitial: true,
      depth: 1,
      followSymlinks: this.config.followSymlinks,
      atomic: true,
      awaitWriteFinish: {
        stabilityThreshold: this.config.stabilityThresholdMs,
        pollInterval: this.config.pollIntervalMs,
      },
      usePolling: this.config.usePolling,
      interval: this.config.pollIntervalMs,
    })
    let ready = false
    let settle: () => void = () => {}
    const settled = new Promise<void>(res => { settle = res })
    let rejected: unknown
    const onAbort = (): void => {
      if (!ready) {
        rejected = signal.reason ?? new Error('skill-filesystem-plus watcher disposed')
        settle()
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    watcher.on('error', (error: unknown) => {
      if (!ready) {
        rejected = error
        settle()
        return
      }
      if (!this.closing && this.states.get(state.path) === state) this.onWatcherError(state, error)
    })
    watcher.once('ready', () => {
      ready = true
      settle()
    })
    for (const event of ['add', 'addDir', 'change', 'unlink', 'unlinkDir'] as const) {
      watcher.on(event, (path: string) => { this.onWatchEvent(state, mode, event, path) })
    }
    const handle: WatchHandle = {
      close: () => {
        const closing = watcher.close()
        // Chokidar v5 close() removes every listener. A write-settle poll that
        // finishes afterwards can still stat a file that teardown is deleting
        // (Windows reports EPERM) and emit 'error' with no listener, which Node
        // rethrows as an uncaught exception. Keep a sink across the close.
        watcher.on('error', () => {})
        return closing
      },
    }
    try {
      await settled
      if (rejected !== undefined) throw rejected
      if (signal.aborted) throw signal.reason ?? new Error('skill-filesystem-plus watcher disposed')
    } catch (error) {
      await closeQuietly(handle)
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    return handle
  }

  private onWatchEvent(
    state: RootState,
    mode: { kind: 'root'; anchor: string },
    event: string,
    path: string,
  ): void {
    if (this.closing || this.states.get(state.path) !== state) return
    // Filter against the WATCHED path, not the configured one: when the root
    // traverses a symlink these differ, and using `state.path` would reject
    // every event.
    const root = state.anchor ?? state.path
    const target = resolve(path)
    if (!isRelevantEvent(root, event, target)) return
    this.queueInvalidation()
    if (target === mode.anchor && event === 'unlinkDir') {
      // The root itself vanished: re-resolve from an ancestor next time.
      state.unhealthy = true
      this.scheduleRewatch(state)
    }
  }

  private onWatcherError(state: RootState, error: unknown): void {
    if (this.closing || this.states.get(state.path) !== state) return
    this.logger?.warn(`skill-filesystem-plus: watcher for ${state.path} failed: ${messageOf(error)}`)
    state.unhealthy = true
    this.queueInvalidation()
    this.scheduleRewatch(state)
  }

  /**
   * Replace a failed watcher. Runs on the serialized queue so a second error or
   * discovery cannot interleave a close with an open. A failure leaves the
   * state unhealthy and in place; the next discovery retries `ensureWatcher`.
   */
  private scheduleRewatch(state: RootState): void {
    if (this.closing || this.states.get(state.path) !== state || state.rewatchQueued === true) return
    state.rewatchQueued = true
    void this.enqueue(async () => {
      state.rewatchQueued = false
      if (this.closing || this.states.get(state.path) !== state) return
      await this.closeHandle(state)
      if (this.closing || this.states.get(state.path) !== state) return
      try {
        await this.ensureWatcher(state)
      } catch (error) {
        state.unhealthy = true
        if (!this.closing) {
          this.logger?.warn(`skill-filesystem-plus: failed to watch ${state.path}: ${messageOf(error)}`)
        }
      }
    })
  }

  /** Coalesce a burst of events into one invalidation. */
  private queueInvalidation(): void {
    if (this.closing || this.invalidationQueued) return
    this.invalidationQueued = true
    queueMicrotask(() => {
      this.invalidationQueued = false
      if (this.closing) return
      this.invalidate()
    })
  }
}

/** Resolve how a root should be watched right now. */
async function resolveWatchMode(rootPath: string, followSymlinks: boolean): Promise<WatchMode> {
  const anchor = followSymlinks ? safeRealpath(rootPath) : rootPath
  if (existsSync(anchor)) return { kind: 'root', anchor }
  // Walk up to the nearest existing ancestor; watch the path segment that
  // would have to appear for the root to exist.
  let current = anchor
  for (let depth = 0; depth < 64; depth++) {
    const parent = resolve(current, '..')
    if (parent === current) break
    if (existsSync(parent)) return { kind: 'ancestor', nextPath: current }
    current = parent
  }
  return { kind: 'ancestor', nextPath: anchor }
}

/** Realpath when the path exists (so symlinked roots are watched through). */
function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Whether a path exists, treating every stat failure as absent. */
function existsSync(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether two observations describe the same target.
 *
 * Both fields matter: two `ancestor` modes differ when the next missing path
 * segment changes (a parent appeared, so the probe must move down one level),
 * and ignoring that would leave the probe watching a path that can no longer
 * become the root.
 */
function sameMode(a: WatchMode, b: WatchMode): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'root' && b.kind === 'root') return a.anchor === b.anchor
  if (a.kind === 'ancestor' && b.kind === 'ancestor') return a.nextPath === b.nextPath
  return true
}

async function closeQuietly(handle: WatchHandle): Promise<void> {
  try {
    await handle.close()
  } catch { /* closing is best-effort */ }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether one filesystem event can change the catalog.
 *
 * Only depth-1 shapes matter: a flat `<name>.md`, a bundle's `<name>/SKILL.md`,
 * or a child directory appearing/disappearing. Everything deeper (a bundle's
 * `references/` or `scripts/`) is deliberately ignored, so editing a skill's
 * own resources does not invalidate the catalog. Dot-entries are ignored to
 * match discovery, which skips them.
 */
function isRelevantEvent(root: string, event: string, path: string): boolean {
  const segments = containedSegments(root, path)
  if (segments === undefined) return false
  if (segments.length === 0) return event === 'addDir' || event === 'unlinkDir'
  if (segments[0].startsWith('.')) return false
  if (segments.length === 1) {
    if (event === 'addDir' || event === 'unlinkDir') return true
    return segments[0].endsWith('.md')
  }
  return segments.length === 2 && segments[1] === 'SKILL.md' && event !== 'addDir' && event !== 'unlinkDir'
}

/** Whether `path` is a skill entry directly under `root` (matching discovery). */
function isPotentialSkillPath(root: string, path: string): boolean {
  const segments = containedSegments(resolve(root), path)
  if (segments === undefined || segments.length === 0 || segments.length > 2) return false
  if (segments[0].startsWith('.')) return false
  return segments.length === 1 ? segments[0].endsWith('.md') : segments[1] === 'SKILL.md'
}

/** Path segments of `path` below `root`, or undefined when outside it. */
function containedSegments(root: string, path: string): string[] | undefined {
  const child = relative(root, path)
  if (child.length === 0) return []
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return undefined
  return child.split(sep)
}
