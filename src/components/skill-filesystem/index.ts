/**
 * skill-filesystem-plus activator row — @sidleo3/dsh-plugins-plus/skill-filesystem
 *
 * This is a GLOBAL Loader row. Loading it does two things:
 *
 * 1. registers the component with the bundle service (that registration is what
 *    "component enabled" means, and what lets the engine clean up preset rows
 *    earlier releases inserted);
 * 2. registers the four-layer discovery provider into the GLOBAL layer of the
 *    skill registry.
 *
 * Because the provider lives in the global layer, every preset and every
 * session sees it without a per-preset row. In shipped presets the built-in
 * `skill-filesystem` provider registers a nearer layer, and the registry lets
 * a nearer layer replace a farther one, so the built-in wins same-name
 * collisions. This bundle still scans the standard roots as a fallback: if a
 * preset omits the built-in row (or its default roots), project/user skills
 * remain available. Equal ranks within the global layer keep parentDirs order
 * through the registry's local order.
 *
 * It holds no configuration of its own: every setting lives in the core row's
 * schema (Settings → DSH Plus), so the component can be configured before it is
 * switched on. A row loaded without the core row falls back to the defaults.
 *
 * @module @sidleo3/dsh-plugins-plus/skill-filesystem
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SkillProviderControl } from '@deepseek-ai/dsh-skill'
import { pluginsPlusService } from '../../core/registry.ts'
import { DEFAULT_SCAN_CONFIG, type SkillScanConfig } from './config.ts'
import {
  makeSkillProvider,
  resolveAgentsHome,
  resolveDshHome,
  resolveUserHome,
  type ProviderFs,
} from './provider.ts'
import { SkillWatcher } from './watcher.ts'

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'skill-filesystem-plus'

export const name = 'skill-filesystem-plus'

/** The provider registers into `ctx.skills` and reads files through `ctx.fs`. */
export const inject = ['skills', 'fs']

/**
 * Register the component and its provider while this row is loaded.
 * @param ctx - the row's context (global layer) with `skills` available.
 */
export function apply(ctx: Context): void {
  let control: SkillProviderControl | undefined

  ctx.inject(['dshPluginsPlus'], sctx => {
    const service = pluginsPlusService(sctx)
    if (service === undefined) return
    const dispose = service.registerComponent(COMPONENT_ID)
    sctx.effect(() => () => {
      dispose()
    })
    // Scan settings live in the core row: a Settings write commits volatile
    // config without remounting this row, so the skill registry's catalog
    // cache must be invalidated explicitly or the old roots stay cached until
    // an unrelated filesystem event.
    const offConfig = service.onConfigChange(() => control?.invalidate())
    sctx.effect(() => () => {
      offConfig()
    })
    ctx.logger?.info?.(`[dsh-plugins-plus] 组件已启用：${COMPONENT_ID}`)
  })

  const skills = ctx.get('skills')
  if (skills === undefined) return

  const readConfig = (): SkillScanConfig => {
    // Resolve per read: the core row can remount on a config change, and a
    // captured instance would keep reading its old volatile references.
    const service = pluginsPlusService(ctx)
    if (service === undefined) return DEFAULT_SCAN_CONFIG
    try {
      return service.skillConfig()
    } catch {
      return DEFAULT_SCAN_CONFIG
    }
  }

  // Watch the roots the latest scan used, so skills added by an IDE, git, or a
  // shell command reach the catalog: the first-party `fs/observed` events only
  // cover the model's own writes. Editing the scan layers re-arms the watcher.
  const logger = (ctx as unknown as { logger?: { warn(message: string): void } }).logger
  const watcher = new SkillWatcher(() => control?.invalidate(), logger)

  const provider = makeSkillProvider(readConfig, {
    // Resolve per read: this global row can start before the filesystem
    // service is mounted, and a captured `undefined` would make every scan
    // return an empty catalog for the life of the process.
    get fs() {
      return ctx.get('fs') as ProviderFs | undefined
    },
    home: () => resolveUserHome(ctx as unknown as { get(name: string): unknown }),
    dshHome: () => resolveDshHome(ctx as unknown as { get(name: string): unknown }),
    agentsHome: () => resolveAgentsHome(ctx as unknown as { get(name: string): unknown }),
    // The owner is the workspace cwd: an observation for another workspace
    // keeps this workspace's roots watched instead of tearing them down.
    onRoots: (roots, owner) => watcher.observeRoots(roots.map(root => root.root), owner ?? 'shared'),
  })

  skills.registerProvider(control_ => {
    control = control_
    return provider
  })

  // `fs/observed` is augmented by dsh-fs, which this package does not depend on
  // at type level; cast to the runtime event shape.
  const listen = (ctx as unknown as {
    on(name: string, listener: (target: unknown, observation: unknown, actor: unknown) => void): unknown
  }).on.bind(ctx)
  listen('fs/observed', (_target: unknown, _observation: unknown, actor: unknown) => {
    const actorName =
      actor && typeof actor === 'object' && 'name' in actor
        ? ((actor as { name?: unknown }).name as string | undefined)
        : undefined
    if (actorName !== 'write' && actorName !== 'edit') return
    // A write/edit bound to a non-local execution host changed that host's
    // files, not the local roots this provider watches.
    if (actor && typeof actor === 'object' && 'host' in actor && (actor as { host?: unknown }).host !== undefined) return
    const targetPath =
      _target && typeof _target === 'object' && 'displayPath' in _target && typeof (_target as { displayPath?: unknown }).displayPath === 'string'
        ? (_target as { displayPath: string }).displayPath
        : undefined
    if (targetPath === undefined || !watcher.isSkillPath(targetPath)) return
    control?.invalidate()
  })

  // Cordis effect disposal: release every watcher handle on unload, or a
  // reload would leak handles across lifetimes.
  const effect = (ctx as unknown as { effect?: (fn: () => () => void | Promise<void>) => unknown }).effect
  if (typeof effect === 'function') {
    // Return the promise so Cordis awaits every watcher handle/opening before
    // this row's disposal completes.
    effect.call(ctx, () => () => watcher.dispose())
  }
}
