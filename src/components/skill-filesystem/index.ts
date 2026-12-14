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
 * session sees it without a per-preset row. Same-name collisions stay with the
 * built-in `skill-filesystem` provider: it registers inside each preset, and
 * the registry lets a nearer layer replace a farther one, so the built-in wins.
 * That is the augmenting contract: the built-in keeps its own roots, this
 * bundle adds the roots it does not scan.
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
import { makeSkillProvider, resolveUserHome, type ProviderFs } from './provider.ts'
import { SkillWatcher } from './watcher.ts'

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'skill-filesystem-plus'

export const name = 'skill-filesystem-plus'

/** The provider registers into `ctx.skills`; wait for that service. */
export const inject = ['skills']

/**
 * Register the component and its provider while this row is loaded.
 * @param ctx - the row's context (global layer) with `skills` available.
 */
export function apply(ctx: Context): void {
  ctx.inject(['dshPluginsPlus'], sctx => {
    const service = pluginsPlusService(sctx)
    if (service === undefined) return
    const dispose = service.registerComponent(COMPONENT_ID)
    sctx.effect(() => () => {
      dispose()
    })
    ctx.logger?.info?.(`[dsh-plugins-plus] 组件已启用：${COMPONENT_ID}`)
  })

  const skills = ctx.get('skills')
  if (skills === undefined) return

  const service = pluginsPlusService(ctx)
  const readConfig = (): SkillScanConfig => {
    if (service === undefined) return DEFAULT_SCAN_CONFIG
    try {
      return service.skillConfig()
    } catch {
      return DEFAULT_SCAN_CONFIG
    }
  }

  const fs = ctx.get('fs') as ProviderFs | undefined
  let control: SkillProviderControl | undefined

  // Watch the roots the latest scan used, so skills added by an IDE, git, or a
  // shell command reach the catalog: the first-party `fs/observed` events only
  // cover the model's own writes. Editing the scan layers re-arms the watcher.
  const logger = (ctx as unknown as { logger?: { warn(message: string): void } }).logger
  const watcher = new SkillWatcher(() => control?.invalidate(), logger)

  const provider = makeSkillProvider(readConfig, {
    fs,
    home: () => resolveUserHome(ctx as unknown as { get(name: string): unknown }),
    onRoots: roots => {
      void watcher.observeRoots(roots.map(root => root.root))
    },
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
    control?.invalidate()
  })

  // Cordis effect disposal: release every watcher handle on unload, or a
  // reload would leak handles across lifetimes.
  const effect = (ctx as unknown as { effect?: (fn: () => () => void) => unknown }).effect
  if (typeof effect === 'function') {
    effect.call(ctx, () => () => {
      void watcher.dispose()
    })
  }
}
