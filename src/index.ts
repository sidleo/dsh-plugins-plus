/**
 * dsh-plugins-plus core row — the bundle's only always-on plugin.
 *
 * Responsibilities:
 *  - declare the one `Config` schema every component reads (DSH derives the
 *    Settings form from it and persists edits into the profile patch through
 *    the config editor, so this bundle keeps no settings file of its own);
 *  - provide the runtime service the activator rows register into and the
 *    session-plane rows read their settings from;
 *  - run the preset-takeover engine (mount, configuration change, component
 *    mount/unmount, and on demand);
 *  - import the two standalone plugins' JSON settings and adopt the preset
 *    takeovers their wizards had written, exactly once;
 *  - answer the browser's read-only status questions and serve the engine's
 *    run log (plain text, behind the configuration page's log link).
 *
 * @module @sidleo3/dsh-plugins-plus
 */

import type { Context } from '@deepseek-ai/cordis'
import { COMPONENTS, componentById } from './core/components.ts'
import type { ConfigEditorLike, PresetComposition } from './core/composition.ts'
import { readCompositions } from './core/composition.ts'
import { Config, readSnapshot, type PluginsPlusConfig } from './core/config.ts'
import { outsideHmrTransaction } from './core/hmr.ts'
import { buildMigrationSeed, mergeMigrationComponents } from './core/legacy.ts'
import { PluginsPlusService } from './core/registry.ts'
import { registerRoutes } from './core/rpc.ts'
import { reconcile, type EngineDeps, type ReconcileReport } from './core/takeover.ts'

export { Config }
export type { PluginsPlusConfig } from './core/config.ts'
export {
  BROWSER_COOKIE_DEFAULTS,
  CORE_DEFAULTS,
  COMPONENT_DEFAULTS,
  effectivePresetSelection,
  normalizeBrowserConfig,
  normalizeComponents,
  normalizeParentDirs,
  readSnapshot,
} from './core/config.ts'
export { PluginsPlusService, SERVICE_NAME } from './core/registry.ts'
export { registerRoutes } from './core/rpc.ts'
export { COMPONENTS, componentById, ownedPipelineRowIds } from './core/components.ts'
export type { ComponentDescriptor } from './core/components.ts'
export { mergeRows, planPreset, reconcile } from './core/takeover.ts'
export type { ComponentIntent, PlanInput, PresetPlan, ReconcileReport } from './core/takeover.ts'
export { hasBuiltinRow, readCompositions, rowsOf, PRESET_MODULE } from './core/composition.ts'
export type { ConfigEditorLike, PresetComposition, PresetRow } from './core/composition.ts'
export {
  adoptLegacyTakeovers,
  buildMigrationSeed,
  listLegacyFiles,
  mergeMigrationComponents,
  readLegacyConfigs,
} from './core/legacy.ts'

/** Bundle package name, as `package.json` publishes it. */
export const PACKAGE_NAME = '@sidleo3/dsh-plugins-plus'
/** Row id of this core plugin inside the bundle patch. */
export const CORE_ROW_ID = 'dsh-plugins-plus'

export const name = 'dsh-plugins-plus'

/** How long the engine waits for mount-time churn to settle before a pass. */
const SETTLE_MS = 200
/** How long the engine waits after a configuration write before a pass. */
const CONFIG_DEBOUNCE_MS = 250
/** Backoff for a pass a busy host refused, in milliseconds. */
const RETRY_DELAYS_MS = [400, 900, 1800, 3600, 7200]

/** Legacy components covered by the original `legacyImport` marker. */
const LEGACY_GENERAL_COMPONENTS = ['agent-instructions-plus', 'skill-filesystem-plus'] as const
/** Legacy components covered by the separate browser-settings marker. */
const LEGACY_BROWSER_COMPONENTS = ['browser-cookie-plus'] as const

/** Migration outcome, reported through the status route. */
interface MigrationReport {
  readonly at: string
  readonly notes: readonly string[]
  readonly error?: string
}

/**
 * How many engine passes the log keeps (newest first). The log is a diagnosis
 * aid, not an audit trail: the profile patch on disk is the durable record.
 */
const PASS_HISTORY = 20

/** The state the RPC surface reports. */
interface BundleState {
  /** Engine passes this process has run, newest first. */
  history: ReconcileReport[]
  migration?: MigrationReport
  lastError?: string
}

/**
 * Register the core row.
 * @param ctx - the row's context.
 * @param config - the row's resolved configuration (volatile references intact).
 */
export function apply(ctx: Context, config: PluginsPlusConfig): void {
  const service = new PluginsPlusService(ctx, config)
  const state: BundleState = { history: [] }

  // We ship our own configuration pages, so the generic schema-derived form
  // must not also claim this entry. The policy is keyed by the fiber of the ROW
  // itself: the settings service reads `presentations.get(entry.fiber)`, so
  // passing the inject child's fiber would register a policy nothing reads.
  ctx.inject(['settings'], sctx => {
    const settings = sctx.get('settings') as
      | { configure?: (presentation: { auto: boolean }, owner?: unknown) => unknown }
      | undefined
    try {
      settings?.configure?.({ auto: false }, ctx.fiber)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugins-plus] settings.configure failed: ${String(error)}`)
    }
  })

  ctx.inject(['configEditor'], ectx => {
    const editor = ectx.get('configEditor') as ConfigEditorLike | undefined
    if (editor === undefined) return
    startEngine(ectx, editor, service, state)
  })

  ctx.inject(['webServer'], wctx => {
    const registered = registerRoutes(wctx, {
      status: () => statusOf(wctx, service, state),
      log: async () => logText(service, state),
      reconcile: async () => {
        const report = await service.requestReconcileNow('manual')
        return { ok: true, report }
      },
    })
    if (!registered) {
      ctx.logger?.warn?.('[dsh-plugins-plus] webServer unavailable — the settings page cannot show scan previews')
    }
  })

  // A volatile commit reaches the owning fiber without a remount: this is how
  // a Settings edit becomes a takeover pass.
  const events = ctx as unknown as {
    on(name: string, listener: (...args: unknown[]) => void): unknown
  }
  events.on('loader/volatile-update', () => {
    service.announce('config')
  })

  // The settings service also publishes a revision per namespace whenever a
  // form write lands. Listening to both means a write is noticed whichever
  // layer reports it first; the engine debounces the duplicates into one pass.
  events.on('settings/document-updated', (...args: unknown[]) => {
    if (args[0] !== CORE_ROW_ID) return
    service.announce('settings-write')
  })
}

/**
 * Start the takeover engine once the config editor is available.
 * @param ctx - context carrying `configEditor`.
 * @param editor - the profile's config editor.
 * @param service - the bundle service.
 * @param state - mutable state reported through the status route.
 */
function startEngine(
  ctx: Context,
  editor: ConfigEditorLike,
  service: PluginsPlusService,
  state: BundleState,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<ReconcileReport | undefined> | undefined
  let queued = false
  let migrated = false
  let retries = 0
  let migrationAttempts = 0

  const log = (message: string): void => {
    console.log(message)
  }

  const deps: EngineDeps = {
    editor,
    components: COMPONENTS,
    mounted: () => service.mountedComponents(),
    everMounted: () => service.everMountedComponents(),
    selection: componentId => {
      const selection = service.selection(componentId)
      // Global-layer components never reach here: `reconcile` leaves them
      // inactive in every preset.
      if (selection === undefined) return { mode: 'none', presets: [] }
      return { mode: selection.mode, presets: selection.presets }
    },
    log,
  }

  async function performPass(reason: string): Promise<ReconcileReport | undefined> {
    // The WHOLE pass runs outside DSH's hot-reload transaction. A Settings write
    // (and the plugin-manager write that installs this bundle) leaves the
    // transaction flag set on every callback scheduled from it, and both the
    // migration and the takeover write go through `configEditor.edit()`, which
    // takes that same transaction: without the escape they are refused with
    // "HMR transactions cannot be nested" — the first attempt, and every retry.
    return outsideHmrTransaction(ctx, async () => {
      try {
        let compositions = await readCompositions(ctx)
        if (!migrated) {
          const snapshot = service.snapshot()
          const outcome = await migrateOnce(
            editor,
            compositions,
            snapshot.legacyImport,
            snapshot.legacyBrowserImport,
          )
          if (outcome === undefined) {
            // Nothing to import (or no core entry yet): stop asking.
            migrated = true
          } else {
            state.migration = outcome
            if (outcome.notes.length > 0) for (const note of outcome.notes) log(`[dsh-plugins-plus] 迁移：${note}`)
            if (outcome.error === undefined) {
              migrated = true
            } else if (migrationAttempts < RETRY_DELAYS_MS.length) {
              // A refused write is worth another pass; the marker is only
              // written on success, so a restart retries too.
              const delay = RETRY_DELAYS_MS[migrationAttempts]
              migrationAttempts += 1
              log(`[dsh-plugins-plus] 迁移失败：${outcome.error}；${delay}ms 后重试（第 ${migrationAttempts} 次）`)
              schedule('migration-retry', delay)
            } else {
              migrated = true
              log(`[dsh-plugins-plus] 迁移放弃：${outcome.error}`)
            }
          }
          // The migration writes the core row's own config; re-read before planning.
          compositions = await readCompositions(ctx)
        }
        const report = await reconcile(deps, compositions, reason)
        state.history.unshift(report)
        if (state.history.length > PASS_HISTORY) state.history.length = PASS_HISTORY
        state.lastError = undefined
        // A pass can still meet a busy profile lock; it is idempotent, so retry
        // a few times with backoff.
        if (report.failures.length > 0 && retries < RETRY_DELAYS_MS.length) {
          const delay = RETRY_DELAYS_MS[retries]
          retries += 1
          log(`[dsh-plugins-plus] ${report.failures.length} 个预设写入失败，${delay}ms 后重试（第 ${retries} 次）`)
          schedule('retry', delay)
        } else {
          retries = 0
        }
        return report
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        state.lastError = message
        log(`[dsh-plugins-plus] 接管引擎失败：${message}`)
        return undefined
      }
    })
  }

  async function runPass(reason: string): Promise<ReconcileReport | undefined> {
    if (running !== undefined) {
      queued = true
      return running
    }
    running = performPass(reason)
    try {
      return await running
    } finally {
      running = undefined
      if (queued) {
        queued = false
        schedule('queued')
      }
    }
  }

  function schedule(reason: string, delay = CONFIG_DEBOUNCE_MS): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void runPass(reason)
    }, delay)
    // Never hold the process open for a debounce.
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  service.attachEngine({
    trigger: reason => schedule(reason),
    runNow: reason => runPass(reason),
  })

  ctx.effect(() => () => {
    if (timer !== undefined) clearTimeout(timer)
    return undefined
  })

  // First pass after the activator rows have had their chance to register.
  schedule('mount', SETTLE_MS)
}

/**
 * Import the standalone plugins' settings and adopt their takeover selection.
 * Runs at most once per profile and per marker: the original `legacyImport`
 * covers the two preset components, while `legacyBrowserImport` covers the
 * browser-cookie settings so a profile that already recorded the former still
 * imports `~/.dsh/browser-plus/settings.json` once. The legacy files are left
 * untouched (they live in the shared DSH home, where another profile may still
 * use them).
 * @param editor - the profile's config editor.
 * @param compositions - presets read before the first pass.
 * @param legacyImport - recorded timestamp of the original import, empty when none.
 * @param legacyBrowserImport - recorded timestamp of the browser settings import, empty when none.
 * @returns the migration report, or undefined when there was nothing to do.
 */
async function migrateOnce(
  editor: ConfigEditorLike,
  compositions: readonly PresetComposition[],
  legacyImport: string,
  legacyBrowserImport: string,
): Promise<MigrationReport | undefined> {
  const needGeneral = legacyImport.length === 0
  const needBrowser = legacyBrowserImport.length === 0
  if (!needGeneral && !needBrowser) return undefined
  const coreEntry = editor.entries().find(entry => entry.options.name === PACKAGE_NAME)
  if (coreEntry === undefined) return undefined
  const configuration = editor.configuration().find(item => item.entry === coreEntry)
  const currentOverride = configuration?.override ?? {}
  const generalSeed = needGeneral
    ? buildMigrationSeed({
        currentOverride,
        compositions,
        components: COMPONENTS,
        onlyComponentIds: [...LEGACY_GENERAL_COMPONENTS],
      })
    : undefined
  const browserSeed = needBrowser
    ? buildMigrationSeed({
        currentOverride,
        compositions,
        components: COMPONENTS,
        onlyComponentIds: [...LEGACY_BROWSER_COMPONENTS],
        markerField: 'legacyBrowserImport',
      })
    : undefined
  const pending: {
    readonly markerField: 'legacyImport' | 'legacyBrowserImport'
    readonly seed: ReturnType<typeof buildMigrationSeed>
  }[] = []
  for (const [markerField, seed] of [
    ['legacyImport', generalSeed],
    ['legacyBrowserImport', browserSeed],
  ] as const) {
    if (seed === undefined) continue
    if ((seed.readFiles ?? []).length === 0 && seed.components === undefined) continue
    pending.push({ markerField, seed })
  }
  if (pending.length === 0) return undefined

  const notes = pending.flatMap(item => [...item.seed.notes])
  const mergedComponents: Record<string, Record<string, unknown>> = {}
  for (const item of pending) {
    for (const [componentId, values] of Object.entries(item.seed.components ?? {})) {
      mergedComponents[componentId] = values
    }
  }
  const stamp = new Date().toISOString()
  try {
    const entry = coreEntry as Parameters<ConfigEditorLike['edit']>[0]
    await editor.edit(entry, current => {
      const next: Record<string, unknown> = { ...current }
      for (const item of pending) next[item.markerField] = stamp
      if (Object.keys(mergedComponents).length > 0) {
        const currentComponents = (current.components as Record<string, unknown> | undefined) ?? {}
        next.components = mergeMigrationComponents(currentComponents, [mergedComponents])
      }
      return next
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { at: stamp, notes, error: message }
  }

  for (const item of pending) {
    for (const path of item.seed.readFiles ?? []) {
      notes.push(`已读取 ${path}（原文件保留，确认无用后可自行删除）`)
    }
  }
  return { at: stamp, notes }
}

/** Compose the status payload the configuration page renders. */
async function statusOf(ctx: Context, service: PluginsPlusService, state: BundleState): Promise<unknown> {
  const compositions = await readCompositions(ctx)
  const snapshot = service.snapshot()
  const components = COMPONENTS.map(component => {
    const selection = service.selection(component.id)
    const base = {
      id: component.id,
      builtinRowId: component.builtinRowId,
      pipelineRowId: component.pipelineRowId,
      takeover: component.takeover ?? 'replace',
      mounted: service.mountedComponents().has(component.id),
      everMounted: service.everMountedComponents().has(component.id),
    }
    // A global-layer component applies to every preset and has no selection.
    return selection === undefined
      ? { ...base, global: true }
      : { ...base, selection: { inherited: selection.inherited, mode: selection.mode, presets: selection.presets } }
  })

  const presets = compositions.map(composition => {
    const rows = composition.rows.map(row => ({
      id: typeof row.id === 'string' ? row.id : undefined,
      name: typeof row.name === 'string' ? row.name : undefined,
      disabled: row.disabled === true,
    }))
    const perComponent: Record<string, { applicable: boolean; pipeline: boolean; builtinDisabled: boolean }> = {}
    for (const component of COMPONENTS) {
      // Components without a preset counterpart are global: they neither
      // replace a built-in row nor gain a pipeline row in any preset.
      if (component.builtinRowId === undefined) continue
      const shippedRows = composition.inheritedRows.length > 0 ? composition.inheritedRows : composition.rows
      perComponent[component.id] = {
        applicable: shippedRows.some(row => row.id === component.builtinRowId),
        pipeline: composition.rows.some(
          row =>
            (component.pipelineRowId !== undefined && row.id === component.pipelineRowId)
            || component.legacyPipelineModules.includes(String(row.name)),
        ),
        builtinDisabled: composition.rows.some(row => row.id === component.builtinRowId && row.disabled === true),
      }
    }
    return {
      id: composition.presetId,
      rowId: composition.rowId,
      name: composition.displayName,
      description: composition.description,
      isDefault: composition.isDefault,
      broken: composition.broken,
      overridden: composition.overridden,
      addressable: composition.rows.length > 0 || Object.keys(composition.inherited).length > 0,
      components: perComponent,
      rowCount: rows.length,
    }
  })

  return {
    ok: true,
    package: PACKAGE_NAME,
    coreRowId: CORE_ROW_ID,
    api: '/api/dsh-plugins-plus',
    config: snapshot,
    components,
    presets,
    report: state.history[0] ?? null,
    migration: state.migration ?? null,
    error: state.lastError ?? null,
  }
}

/**
 * Format the engine's run log as plain text, for the page's log link.
 * @param service - the bundle service (mounted components, effective config).
 * @param state - the recorded passes plus the migration and the last error.
 * @returns the whole log, newest pass first.
 */
function logText(service: PluginsPlusService, state: BundleState): string {
  const snapshot = service.snapshot()
  const mounted = service.mountedComponents()
  const lines: string[] = [
    'dsh-plugins-plus 运行日志',
    `生成时间: ${new Date().toISOString()}`,
    `接管范围: mode=${snapshot.presetsMode} presets=[${snapshot.presets.join(', ')}]`,
    `组件: ${COMPONENTS.map(component => `${component.id}(${mounted.has(component.id) ? '运行中' : '已停用'})`).join('  ')}`,
  ]
  if (state.lastError !== undefined) lines.push(`最近错误: ${state.lastError}`)
  if (state.migration !== undefined) {
    lines.push('', `迁移（${state.migration.at}）`)
    for (const note of state.migration.notes) lines.push(`  ${note}`)
    if (state.migration.error !== undefined) lines.push(`  失败：${state.migration.error}`)
  }
  lines.push('', `接管记录（新→旧，最多保留 ${PASS_HISTORY} 条）`)
  if (state.history.length === 0) lines.push('  （本进程还没有跑过接管）')
  for (const report of state.history) {
    lines.push(
      `[${report.at}] 原因 ${report.reason}：写入 ${report.written} 个预设；已挂载组件 ${report.mounted.join(', ') || '无'}`,
    )
    for (const entry of report.entries) {
      if (entry.action !== 'write' && entry.error === undefined) continue
      lines.push(entry.error !== undefined
        ? `    ${entry.presetId}: 失败 ${entry.error}`
        : `    ${entry.presetId}: 已更新 ${entry.activeComponents.join(', ')}`)
    }
    if (report.failures.length > 0) {
      lines.push(`    失败 ${report.failures.length} 个：${report.failures.map(failure => `${failure.presetId}(${failure.error})`).join('；')}`)
    }
    if (report.problems.length > 0) lines.push(`    提示：${report.problems.join('；')}`)
  }
  return `${lines.join('\n')}\n`
}
