/**
 * The bundle's runtime service: configuration snapshots, component registry,
 * and the trigger the takeover engine runs on.
 *
 * The core row provides it; the component activator rows register into it
 * (their presence is what "component enabled" means), and the session-plane
 * pipeline rows read their effective settings from it on every use, so a
 * Settings edit reaches the next scan or injection without a restart and
 * without either row reading files itself.
 *
 * @module @sidleo3/dsh-plugins-plus/registry
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {
  AgentInstructionsConfig,
  BrowserCookieConfig,
  ComponentsConfig,
  EffectivePresetSelection,
  PluginsPlusConfig,
  PluginsPlusSnapshot,
  SkillFilesystemConfig,
} from './config.ts'
import {
  effectivePresetSelection,
  normalizeParentDirs,
  readTakeoverBaseline,
  readSnapshot,
} from './config.ts'
import type { ReconcileReport } from './takeover.ts'

/** Service key every row of this bundle reaches the bundle through. */
export const SERVICE_NAME = 'dshPluginsPlus'

/** The engine's two entry points, attached by the core row after it starts. */
export interface EngineHooks {
  /** Ask for a pass soon; the engine owns the debounce. */
  trigger(reason: string): void
  /** Run one pass now and answer its report. */
  runNow(reason: string): Promise<ReconcileReport | undefined>
}

/** One component as the UI and the engine see it. */
export interface ComponentView {
  readonly id: string
  /** Whether the component's activator row is loaded right now. */
  readonly mounted: boolean
  /** Whether it has been loaded at least once in this process. */
  readonly everMounted: boolean
  /**
   * Preset selection in force, with its source. Absent for a global-layer
   * component (it applies to every preset and has no selection).
   */
  readonly selection?: EffectivePresetSelection
}

/** The bundle service: configuration plus component registry. */
export class PluginsPlusService extends Service {
  private readonly config: PluginsPlusConfig
  private readonly mountedIds = new Set<string>()
  private readonly everMountedIds = new Set<string>()
  /** Live activator fibers per component; a reload may overlap the old and new fiber. */
  private readonly mountCounts = new Map<string, number>()
  /** Rows whose derived state must drop stale data when the configuration moves. */
  private readonly configListeners = new Set<() => void>()
  private hooks: EngineHooks | undefined

  /**
   * @param ctx - the core row's context; the service unregisters with it.
   * @param config - the core row's resolved config, volatile references intact.
   */
  constructor(ctx: Context, config: PluginsPlusConfig) {
    super(ctx, SERVICE_NAME)
    this.config = config
  }

  /**
   * Attach the engine's entry points; called once by the core row.
   * @returns a disposer that detaches these hooks only if they are still current.
   */
  attachEngine(hooks: EngineHooks): () => void {
    this.hooks = hooks
    let detached = false
    return () => {
      if (detached) return
      detached = true
      if (this.hooks === hooks) this.hooks = undefined
    }
  }

  /** Ask the engine for a pass soon (debounced); a no-op without an engine. */
  requestReconcile(reason: string): void {
    this.hooks?.trigger(reason)
  }

  /** Run one engine pass now; resolves to undefined without an engine. */
  requestReconcileNow(reason: string): Promise<ReconcileReport | undefined> {
    if (this.hooks === undefined) return Promise.resolve(undefined)
    return this.hooks.runNow(reason)
  }

  /** @returns the whole configuration as plain values. */
  snapshot(): PluginsPlusSnapshot {
    return readSnapshot(this.config)
  }

  /**
   * Read the internal three-way takeover baseline. Deliberately not part of
   * {@link snapshot}, so the public `/status` config never exposes it.
   * @returns serialized per-profile baseline, or `''`.
   */
  baselineRaw(): string {
    return readTakeoverBaseline(this.config)
  }

  /** @returns every component this bundle ships, mounted or not. */
  componentView(ids: readonly string[]): ComponentView[] {
    const snapshot = this.snapshot()
    return ids.map(id => {
      const base = {
        id,
        mounted: this.mountedIds.has(id),
        everMounted: this.everMountedIds.has(id),
      }
      return id === 'agent-instructions-plus'
        ? { ...base, selection: effectivePresetSelection(snapshot, id) }
        : base
    })
  }

  /** @returns a snapshot copy of the ids whose activator row is loaded. */
  mountedComponents(): ReadonlySet<string> {
    return new Set(this.mountedIds)
  }

  /** @returns a snapshot copy of the ids that mounted at least once in this process. */
  everMountedComponents(): ReadonlySet<string> {
    return new Set(this.everMountedIds)
  }

  /**
   * @param componentId - component to inspect.
   * @returns the preset selection it uses; undefined for a global component.
   */
  selection(componentId: string): EffectivePresetSelection | undefined {
    if (componentId !== 'agent-instructions-plus') return undefined
    return effectivePresetSelection(this.snapshot(), componentId)
  }

  /** @returns the instruction-discovery settings in force. */
  instructionConfig(): AgentInstructionsConfig {
    return this.snapshot().components['agent-instructions-plus']
  }

  /** @returns the skill-discovery settings in force. */
  skillConfig(): SkillFilesystemConfig {
    // Normalized on read so a hand-edited patch can never hand the scanner an
    // unusable parent-dir list.
    const config = this.snapshot().components['skill-filesystem-plus']
    return { ...config, parentDirs: normalizeParentDirs(config.parentDirs) }
  }

  /** @returns the browser-cookie bridge settings in force. */
  browserConfig(): BrowserCookieConfig {
    return this.snapshot().components['browser-cookie-plus']
  }

  /**
   * Register a mounted component until its row unloads.
   * @param componentId - component id, as declared in the bundle patch.
   * @returns the disposer the caller wraps in its own effect.
   */
  registerComponent(componentId: string): () => void {
    const count = (this.mountCounts.get(componentId) ?? 0) + 1
    this.mountCounts.set(componentId, count)
    this.everMountedIds.add(componentId)
    if (count === 1) {
      this.mountedIds.add(componentId)
      this.notify('component-mounted')
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.mountCounts.get(componentId) ?? 1) - 1
      if (remaining > 0) {
        this.mountCounts.set(componentId, remaining)
        return
      }
      this.mountCounts.delete(componentId)
      if (!this.mountedIds.delete(componentId)) return
      this.notify('component-unmounted')
    }
  }

  /**
   * Announce that the configuration moved — a `loader/volatile-update`, a
   * Settings write, or a first read after mount. The engine debounces the
   * actual pass, so repeated announcements cost nothing.
   * @param reason - short label recorded by the engine.
   */
  announce(reason: string): void {
    if (reason === 'config' || reason === 'settings-write') {
      for (const listener of [...this.configListeners]) {
        try {
          listener()
        } catch (error) {
          this.ctx.logger?.warn?.(`[dsh-plugins-plus] config listener failed (${reason}): ${String(error)}`)
        }
      }
    }
    this.notify(reason)
  }

  /**
   * Subscribe to configuration announcements (a volatile commit or a Settings
   * write). Rows whose cached derived state depends on configuration use this
   * to drop stale data — e.g. the skill provider invalidates the skill catalog
   * so new scan settings reach the next discovery without a restart.
   * @param listener - called synchronously on each announcement.
   * @returns disposer removing the listener.
   */
  onConfigChange(listener: () => void): () => void {
    this.configListeners.add(listener)
    return () => {
      this.configListeners.delete(listener)
    }
  }

  /**
   * Hand an event to the engine. The trigger is the only path from a change to
   * a takeover pass, so a service built without one (tests, a composition that
   * mounts only the pipelines) simply does nothing here.
   */
  private notify(reason: string): void {
    try {
      this.hooks?.trigger(reason)
    } catch (error) {
      this.ctx.logger?.warn?.(`[dsh-plugins-plus] reconcile trigger failed (${reason}): ${String(error)}`)
    }
  }
}

/**
 * Reach the bundle service from any row of this bundle.
 * @param ctx - a row's context (core, activator, or session plane).
 * @returns the service, or undefined when the core row is not loaded.
 */
export function pluginsPlusService(ctx: Context): PluginsPlusService | undefined {
  return ctx.get(SERVICE_NAME) as PluginsPlusService | undefined
}
