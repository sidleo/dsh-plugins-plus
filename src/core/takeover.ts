/**
 * The preset-takeover engine.
 *
 * Replacing a built-in plugin inside an agent preset still means rewriting that
 * preset's `plugins` list, because a DSH profile patch reaches the preset ROW
 * as whole-`config` replace and nothing can address a row inside it. What this
 * engine no longer does is hand-edit YAML: the composition is read from
 * `ctx.configEditor.configuration()` as parsed data (with `!!js` expressions
 * present as their inert `{ __jsExpr }` markers) and written back through
 * `ctx.configEditor.edit()`, which validates the candidate, locks the profile,
 * preserves comments and `!!js` tags, reconciles the running Loader, and
 * deletes the override row entirely once it equals the shipped layer again.
 *
 * Rows are recomposed from the SHIPPED composition on every pass. To tell an
 * untouched copy of an older shipped row apart from a real foreign edit, the
 * engine persists a per-profile baseline (row field hashes and built-in gate
 * ownership) in the core row's hidden `takeoverBaseline` config field. With
 * that baseline a three-way merge lets DSH upgrades change or remove existing
 * shipped rows without overwriting a foreign tweak; a row the override adds is
 * preserved in its original position. A takeover override written by an older
 * release without a baseline falls back to the two-way comparison and records a
 * baseline on the next pass.
 *
 * @module @sidleo3/dsh-plugins-plus/takeover
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ComponentDescriptor } from './components.ts'
import { ownedPipelineRowIds } from './components.ts'
import type { ConfigEditorLike, PresetComposition, PresetRow } from './composition.ts'
import { rowsOf } from './composition.ts'

/** Hashes of one shipped row's fields at the time the engine wrote a preset. */
export interface BaselineRow {
  /** Loader row id; rows without a string id are not part of the baseline. */
  readonly id: string
  /** Field name → SHA-256 hash of the canonical JSON value. */
  readonly fields: Readonly<Record<string, string>>
}

/** The engine's baseline for one preset. */
export interface PresetBaseline {
  /** Shipped rows observed when the baseline was recorded, in shipped order. */
  readonly rows: readonly BaselineRow[]
  /**
   * Component ids whose built-in row `disabled` gate in this preset was written
   * by this engine — the only gate this engine may restore on deactivation.
   */
  readonly gates: readonly string[]
}

/** Per-preset baselines keyed by preset id. */
export type TakeoverBaseline = Readonly<Record<string, PresetBaseline>>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Deterministic JSON for hashing: sorted object keys, arrays in order. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'u'
  if (value === null) return 'n'
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  if (typeof value === 'bigint') return `b:${value.toString()}`
  return JSON.stringify(value) ?? String(value)
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function hashRowFields(row: PresetRow): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const key of Object.keys(row)) fields[key] = hashValue(row[key])
  return fields
}

function cloneValue(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? structuredClone(value) : value
}

/**
 * Snapshot the shipped rows plus gate ownership for one preset.
 * @param shipped - shipped rows of the preset.
 * @param gates - component ids whose built-in gate this engine owns.
 * @returns a baseline entry for the preset.
 */
export function createPresetBaseline(
  shipped: readonly PresetRow[],
  gates: readonly string[] = [],
): PresetBaseline {
  const seen = new Set<string>()
  const rows: BaselineRow[] = []
  for (const row of shipped) {
    if (typeof row.id !== 'string' || seen.has(row.id)) continue
    seen.add(row.id)
    rows.push({ id: row.id, fields: hashRowFields(row) })
  }
  return { rows, gates: [...new Set(gates)].sort() }
}

/**
 * Parse the hidden baseline field; an empty, malformed, or foreign-version
 * value reads as no baseline.
 * @param raw - serialized per-profile baseline.
 * @returns parsed presets keyed by preset id.
 */
export function parseTakeoverBaseline(raw: string): Record<string, PresetBaseline> {
  if (typeof raw !== 'string' || raw.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.presets)) return {}
  const out: Record<string, PresetBaseline> = {}
  for (const [presetId, value] of Object.entries(parsed.presets)) {
    if (!isPlainRecord(value)) continue
    const rows: BaselineRow[] = []
    if (Array.isArray(value.rows)) {
      for (const row of value.rows) {
        if (!isPlainRecord(row) || typeof row.id !== 'string' || !isPlainRecord(row.fields)) continue
        const fields: Record<string, string> = {}
        for (const [key, hash] of Object.entries(row.fields)) {
          if (typeof hash === 'string') fields[key] = hash
        }
        rows.push({ id: row.id, fields })
      }
    }
    const gates: string[] = []
    if (Array.isArray(value.gates)) {
      for (const gate of value.gates) {
        if (typeof gate === 'string' && !gates.includes(gate)) gates.push(gate)
      }
    }
    out[presetId] = { rows, gates }
  }
  return out
}

/**
 * Serialize the baseline deterministically.
 * @param baseline - per-preset baselines.
 * @returns compact JSON; an empty baseline serializes to `''`.
 */
export function serializeTakeoverBaseline(baseline: TakeoverBaseline): string {
  if (Object.keys(baseline).length === 0) return ''
  const presets: Record<string, { rows: BaselineRow[]; gates: string[] }> = {}
  for (const presetId of Object.keys(baseline).sort()) {
    const entry = baseline[presetId]
    if (entry === undefined) continue
    const rows = entry.rows.map(row => {
      const fields: Record<string, string> = {}
      for (const key of Object.keys(row.fields).sort()) fields[key] = row.fields[key]!
      return { id: row.id, fields }
    })
    const gates = [...new Set(entry.gates)].sort()
    if (rows.length === 0 && gates.length === 0) continue
    presets[presetId] = { rows, gates }
  }
  if (Object.keys(presets).length === 0) return ''
  return JSON.stringify({ version: 1, presets })
}

/** What one component wants for one preset. */
export interface ComponentIntent {
  readonly component: ComponentDescriptor
  /** Whether this component takes the preset over. */
  readonly active: boolean
  /**
   * Whether this engine may add or remove the component's rows here. A
   * component that has not mounted (and never did in this process) is left
   * alone, so a boot-time pass cannot strip a takeover that its activator row
   * is about to re-register.
   */
  readonly manageable: boolean
}

/** The pure input of one plan: the layers of one preset plus the intents. */
export interface PlanInput {
  readonly presetId: string
  readonly rowId: string
  /** Composition the next write starts from (profile override, else shipped). */
  readonly base: Record<string, unknown>
  /** Shipped lower-layer composition. */
  readonly inherited: Record<string, unknown>
  /** Whether the profile currently overrides this preset. */
  readonly overridden: boolean
  readonly intents: readonly ComponentIntent[]
  /** Persisted baseline for this preset from the previous pass, if any. */
  readonly baseline?: PresetBaseline
}

/** What to do with one preset. */
export interface PresetPlan {
  readonly presetId: string
  readonly rowId: string
  /** `none`: already correct; `write`: persist `next`. */
  readonly action: 'none' | 'write'
  /** The complete config to persist; the editor removes the override when it equals the shipped layer. */
  readonly next: Record<string, unknown>
  /** Components taking this preset over. */
  readonly activeComponents: readonly string[]
  /** Non-fatal notes for the UI (a preset without the built-in row, for example). */
  readonly problems: readonly string[]
}

/** One component's ownership test over a row. */
function ownsRow(component: ComponentDescriptor, row: PresetRow): boolean {
  const id = typeof row.id === 'string' ? row.id : undefined
  if (id !== undefined && ownedPipelineRowIds(component).includes(id)) return true
  const name = typeof row.name === 'string' ? row.name : undefined
  return name !== undefined && component.legacyPipelineModules.includes(name)
}

/** Copy a row without letting a later mutation touch the layer it came from. */
function copyRow(row: PresetRow): PresetRow {
  const copy: PresetRow = { ...row }
  if ('config' in copy && typeof copy.config === 'object' && copy.config !== null) {
    copy.config = structuredClone(copy.config)
  }
  return copy
}

/**
 * Whether a row still matches the shipped row captured in the baseline.
 * A built-in row's `disabled` field is engine-owned while the baseline records
 * this engine's gate for it, so that field is ignored for the comparison.
 */
function rowMatchesBaseline(
  row: PresetRow,
  fields: Readonly<Record<string, string>>,
  engineOwnsGate: boolean,
): boolean {
  const keys = new Set([...Object.keys(fields), ...Object.keys(row)])
  for (const key of keys) {
    if (engineOwnsGate && key === 'disabled') continue
    const inRow = Object.hasOwn(row, key)
    const inBaseline = Object.hasOwn(fields, key)
    if (inRow !== inBaseline) return false
    if (inRow && hashValue(row[key]) !== fields[key]) return false
  }
  return true
}

/**
 * Merge one shipped row with the override row using the baseline when known.
 * Fields unchanged since the baseline follow the new shipped value; fields the
 * override changed (or added) are preserved; a field the override deleted stays
 * deleted. Without a baseline row entry this falls back to the old two-way
 * comparison (identical → shipped, different → override).
 */
function mergeShippedRow(
  shippedRow: PresetRow,
  existing: PresetRow | undefined,
  baselineFields: Readonly<Record<string, string>> | undefined,
  engineOwnsGate: boolean,
): PresetRow {
  if (existing === undefined) return copyRow(shippedRow)
  if (baselineFields === undefined) {
    return isDeepStrictEqual(existing, shippedRow) ? copyRow(shippedRow) : copyRow(existing)
  }
  const merged: PresetRow = {}
  const keys = new Set([
    ...Object.keys(shippedRow),
    ...Object.keys(existing),
    ...Object.keys(baselineFields),
  ])
  for (const key of keys) {
    const inShipped = Object.hasOwn(shippedRow, key)
    const inExisting = Object.hasOwn(existing, key)
    const inBaseline = Object.hasOwn(baselineFields, key)
    const unchanged = (engineOwnsGate && key === 'disabled')
      || (inExisting === inBaseline && (!inExisting || hashValue(existing[key]) === baselineFields[key]))
    if (unchanged) {
      if (inShipped) merged[key] = cloneValue(shippedRow[key])
    } else if (inExisting) {
      merged[key] = cloneValue(existing[key])
    }
  }
  return merged
}

/**
 * Recompose a preset's rows from the shipped list, keeping whatever an
 * override changed that is not the shipped value.
 *
 * With a persisted baseline, existing shipped rows use a three-way field merge
 * (so DSH upgrades reach untouched fields) and a row copied from a shipped row
 * that the upstream layer later removed is dropped unless the override changed
 * it. Without a baseline the comparison falls back to the two-way rule.
 *
 * Owned rows (this bundle's pipeline rows, including an earlier release's) are
 * carried over like any other row: whether they belong in the result is decided
 * by the activation and deactivation passes, which are the only places that
 * know whether a component is mounted. Current row order is preserved; shipped
 * rows missing from the override are appended in shipped order.
 *
 * @param shipped - rows of the shipped layer.
 * @param current - rows the profile currently has (shipped rows when not overridden).
 * @param components - every component this bundle ships (used to map recorded
 *   gate ownership back to the built-in row id).
 * @param baseline - persisted baseline for this preset, when available.
 * @returns the row list the engine edits on top of.
 */
export function mergeRows(
  shipped: readonly PresetRow[],
  current: readonly PresetRow[],
  components: readonly ComponentDescriptor[],
  baseline?: PresetBaseline,
): PresetRow[] {
  const currentById = new Map<string, PresetRow>()
  for (const row of current) {
    if (typeof row.id === 'string' && !currentById.has(row.id)) currentById.set(row.id, row)
  }
  const shippedById = new Map<string, PresetRow>()
  const shippedIdless: PresetRow[] = []
  for (const row of shipped) {
    if (typeof row.id !== 'string') {
      shippedIdless.push(row)
      continue
    }
    if (!shippedById.has(row.id)) shippedById.set(row.id, row)
  }
  const baselineById = new Map<string, Readonly<Record<string, string>>>()
  const gatedBuiltins = new Set<string>()
  if (baseline !== undefined) {
    for (const row of baseline.rows) {
      if (!baselineById.has(row.id)) baselineById.set(row.id, row.fields)
    }
    for (const gate of baseline.gates) {
      const component = components.find(candidate => candidate.id === gate)
      if (component?.builtinRowId !== undefined) gatedBuiltins.add(component.builtinRowId)
    }
  }
  const mergedById = new Map<string, PresetRow>()
  for (const [id, shippedRow] of shippedById) {
    mergedById.set(id, mergeShippedRow(shippedRow, currentById.get(id), baselineById.get(id), gatedBuiltins.has(id)))
  }

  const out: PresetRow[] = []
  for (const row of shippedIdless) out.push(copyRow(row))
  const emitted = new Set<string>()
  for (const row of current) {
    if (typeof row.id === 'string') {
      const merged = mergedById.get(row.id)
      if (merged !== undefined) {
        if (emitted.has(row.id)) continue
        emitted.add(row.id)
        out.push(merged)
        continue
      }
      const baselineFields = baselineById.get(row.id)
      // A shipped row removed upstream leaves a stale copy in the override;
      // drop it only when the override did not change it.
      if (baselineFields !== undefined && rowMatchesBaseline(row, baselineFields, gatedBuiltins.has(row.id))) continue
      out.push(copyRow(row))
      continue
    }
    if (shippedIdless.some(candidate => isDeepStrictEqual(candidate, row))) continue
    out.push(copyRow(row))
  }
  for (const [id, merged] of mergedById) {
    if (emitted.has(id)) continue
    emitted.add(id)
    out.push(merged)
  }
  return out
}

/** Restore a row's `disabled` value to what the shipped layer declares. */
function restoreDisabled(row: PresetRow, shipped: PresetRow | undefined): PresetRow {
  const next = copyRow(row)
  if (shipped === undefined || !('disabled' in shipped)) {
    delete next.disabled
    return next
  }
  next.disabled = structuredClone(shipped.disabled)
  return next
}

/** Whether a row is an earlier release's pipeline row of this component. */
function ownsLegacyModule(component: ComponentDescriptor, row: PresetRow): boolean {
  return typeof row.name === 'string' && component.legacyPipelineModules.includes(row.name)
}

/** The plan plus the internal baseline facts the reconcile pass persists. */
interface InternalPlan {
  readonly plan: PresetPlan
  readonly gates: readonly string[]
  readonly baselineRows: readonly BaselineRow[]
}

/**
 * Compute the next composition of one preset, including gate ownership and the
 * shipped-row baseline to persist for the next pass. Pure: the caller supplies
 * the layers, so the same function runs inside the config editor's `change`
 * callback where the current values are re-read for the race.
 */
function planPresetInternal(input: PlanInput): InternalPlan {
  const problems: string[] = []
  const shippedRows = rowsOf(input.inherited)
  const shipped = shippedRows.length > 0 ? shippedRows : rowsOf(input.base)
  const shippedBaseline = createPresetBaseline(shipped)
  const previousGates = new Set(input.baseline?.gates ?? [])
  const gates = new Set(previousGates)
  const activeComponents: string[] = []

  let rows = mergeRows(shipped, rowsOf(input.base), input.intents.map(intent => intent.component), input.baseline)

  // Activation first, so a component that stays active keeps its row in place.
  for (const intent of input.intents) {
    const { component, active, manageable } = intent
    if (!manageable) continue
    const applicable = shipped.some(row => row.id === component.builtinRowId)
      || rowsOf(input.base).some(row => row.id === component.builtinRowId)
    if (!active) continue
    // A global-layer component contributes no preset row; the deactivation
    // branch still removes rows earlier releases inserted for it.
    if ((component.takeover ?? 'replace') === 'none') continue
    if (component.builtinRowId === undefined || component.pipelineRowId === undefined || component.pipelineModule === undefined) continue
    if (!applicable) {
      problems.push(`${component.id}: 预设不含 ${component.builtinRowId} 行，无需接管`)
      continue
    }
    activeComponents.push(component.id)
    const shippedBuiltin = shipped.find(row => row.id === component.builtinRowId)
    if ((component.takeover ?? 'replace') === 'augment') {
      // Keep the built-in row running. Only undo a `disabled: true` gate this
      // engine owns (recorded in the baseline or alongside our own pipeline
      // row); never overwrite a user/foreign disable on a fresh takeover.
      const ownsPrior = previousGates.has(component.id) || rows.some(row => ownsRow(component, row))
      if (ownsPrior) {
        rows = rows.map(row => (row.id === component.builtinRowId ? restoreDisabled(row, shippedBuiltin) : row))
      }
      gates.delete(component.id)
    } else {
      let gated = false
      rows = rows.map(row => {
        if (row.id !== component.builtinRowId) return row
        gated = true
        return { ...copyRow(row), disabled: true }
      })
      if (gated) gates.add(component.id)
      else gates.delete(component.id)
    }
    // Earlier releases wrote their own pipeline row; fold it into this one.
    rows = rows.filter(
      row => !(component.legacyPipelineRowIds.includes(row.id ?? '') || ownsLegacyModule(component, row)),
    )
    const existing = rows.find(row => row.id === component.pipelineRowId)
    if (existing === undefined) {
      rows.push({ id: component.pipelineRowId, name: component.pipelineModule })
    } else if (existing.name !== component.pipelineModule) {
      rows = rows.map(row => (row.id === component.pipelineRowId ? { ...row, name: component.pipelineModule } : row))
    }
  }

  for (const intent of input.intents) {
    const { component, manageable } = intent
    if (!manageable) continue
    if (activeComponents.includes(component.id)) continue
    if (component.builtinRowId === undefined) {
      // A global component without a preset counterpart owns no preset row;
      // still drop any legacy pipeline row an earlier release may have used.
      rows = rows.filter(row => !ownsRow(component, row))
      gates.delete(component.id)
      continue
    }
    const shippedBuiltin = shipped.find(row => row.id === component.builtinRowId)
    // Only restore the built-in row's gate when this engine has evidence it
    // owns it: our own pipeline row is present, or the baseline recorded that
    // we gated this preset. A built-in row the user or another plugin disabled
    // independently (with no own row and no gate record) is left untouched, and
    // unselected presets / global-layer components are not rewritten.
    const ownsPipeline = rows.some(row => ownsRow(component, row))
    const gateOwned = ownsPipeline || previousGates.has(component.id)
    if (!gateOwned) continue
    rows = rows.filter(row => !ownsRow(component, row))
    rows = rows.map(row => (row.id === component.builtinRowId ? restoreDisabled(row, shippedBuiltin) : row))
    gates.delete(component.id)
  }

  const next: Record<string, unknown> = { ...input.base, plugins: rows }
  const equalsShipped = isDeepStrictEqual(next, input.inherited)
  let plan: PresetPlan
  // When the composition is back to the shipped layer the editor deletes the
  // override row itself: persist anyway when one exists, otherwise do nothing.
  if (!input.overridden && equalsShipped) {
    plan = { presetId: input.presetId, rowId: input.rowId, action: 'none', next, activeComponents, problems }
  } else if (input.overridden && isDeepStrictEqual(next, input.base)) {
    plan = { presetId: input.presetId, rowId: input.rowId, action: 'none', next, activeComponents, problems }
  } else {
    plan = { presetId: input.presetId, rowId: input.rowId, action: 'write', next, activeComponents, problems }
  }
  return { plan, gates: [...gates], baselineRows: shippedBaseline.rows }
}

/**
 * Compute the next composition of one preset. Pure: the caller supplies the
 * layers, so the same function runs inside the config editor's `change`
 * callback where the current values are re-read for the race.
 * @param input - layers plus intents.
 * @returns the plan, including whether anything has to be written.
 */
export function planPreset(input: PlanInput): PresetPlan {
  return planPresetInternal(input).plan
}

/** One preset's outcome after an engine pass. */
export interface ReconcileEntry extends PresetPlan {
  /** Present when the write failed. */
  readonly error?: string
}

/** The outcome of one engine pass. */
export interface ReconcileReport {
  /** ISO timestamp of the pass. */
  readonly at: string
  /** Why the pass ran. */
  readonly reason: string
  /** Components known to be mounted when the pass ran. */
  readonly mounted: readonly string[]
  /** One record per preset. */
  readonly entries: readonly ReconcileEntry[]
  /** Writes that reached the profile patch. */
  readonly written: number
  /** Non-fatal notes collected over all presets. */
  readonly problems: readonly string[]
  /** Presets whose write failed. */
  readonly failures: readonly { readonly presetId: string; readonly error: string }[]
}

/** The engine's view of the world, injected so the planner stays testable. */
export interface EngineDeps {
  readonly editor: ConfigEditorLike
  readonly components: readonly ComponentDescriptor[]
  /** Components currently mounted (their activator rows loaded). */
  readonly mounted: () => ReadonlySet<string>
  /** Whether a component has been mounted at least once in this process. */
  readonly everMounted: () => ReadonlySet<string>
  /** Effective preset selection per component. */
  readonly selection: (componentId: string) => { mode: 'list' | 'all' | 'none'; presets: readonly string[] }
  readonly log?: (message: string) => void
  /**
   * Serialized takeover baseline read from the core row's hidden config field.
   * When omitted, planning keeps the pre-baseline two-way behaviour.
   */
  readonly baseline?: () => string
  /** Persist the next serialized baseline into the core row. */
  readonly writeBaseline?: (baseline: string) => Promise<void>
  /** Whether the engine pass was cancelled by owner disposal. */
  readonly cancelled?: () => boolean
}

/** Update the baseline map after one successfully handled preset. */
function updateBaseline(
  target: Record<string, PresetBaseline>,
  composition: PresetComposition,
  plan: PresetPlan,
  planned: InternalPlan,
): void {
  const keepOverride = plan.action === 'write'
    ? !isDeepStrictEqual(plan.next, composition.inherited)
    : composition.overridden
  const active = plan.activeComponents.length > 0 || planned.gates.length > 0
  if (keepOverride && active) {
    target[composition.presetId] = { rows: planned.baselineRows, gates: planned.gates }
  } else {
    delete target[composition.presetId]
  }
}

/**
 * Run one engine pass: read every preset, compute the composition it should
 * have, and persist the presets whose composition differs.
 * @param deps - services and configuration readers.
 * @param compositions - presets to consider, usually from {@link readCompositions}.
 * @param reason - why the pass runs, recorded in the report.
 * @returns the report; failures are collected rather than thrown.
 */
export async function reconcile(
  deps: EngineDeps,
  compositions: readonly PresetComposition[],
  reason: string,
): Promise<ReconcileReport> {
  const mounted = deps.mounted()
  const everMounted = deps.everMounted()
  const cancelled = (): boolean => deps.cancelled?.() === true
  const baselineEnabled = deps.baseline !== undefined
  const previousRaw = baselineEnabled ? (deps.baseline?.() ?? '') : ''
  const previousBaseline = baselineEnabled ? parseTakeoverBaseline(previousRaw) : {}
  const nextBaseline: Record<string, PresetBaseline> = { ...previousBaseline }
  const entries: ReconcileEntry[] = []
  const problems: string[] = []
  const failures: { presetId: string; error: string }[] = []
  let written = 0

  for (const composition of compositions) {
    if (cancelled()) break
    // A preset with no readable rows cannot be composed at all.
    if (composition.rows.length === 0) continue
    // A broken preset is normally none of this engine's business — except when
    // it carries a row this bundle owns: an earlier release's pipeline row
    // pointing at a module that no longer exists is itself the reason the
    // preset never starts, so skipping it would leave the preset broken forever
    // (the engine is the only thing that can rewrite that row).
    if (composition.broken !== undefined && !rowsOf(composition.base).some(row =>
      deps.components.some(component => ownsRow(component, row)),
    )) continue
    const intents: ComponentIntent[] = deps.components.map(component => {
      const isMounted = mounted.has(component.id)
      // A `none` component lives in the global layer, not in any preset: it is
      // never active here, but a managed pass still cleans up rows an earlier
      // release inserted.
      if (component.takeover === 'none') {
        const ownsPresetRows =
          component.builtinRowId !== undefined
          || component.legacyPipelineRowIds.length > 0
          || component.legacyPipelineModules.length > 0
        return {
          component,
          active: false,
          // A pure global feature (notify/browser/file-copy) owns no preset
          // row. Mounting it must not run mergeRows over every preset and
          // rewrite unrelated user customizations.
          manageable: ownsPresetRows && (isMounted || everMounted.has(component.id)),
        }
      }
      const selection = deps.selection(component.id)
      const wanted =
        selection.mode === 'all'
        || (selection.mode === 'list' && selection.presets.includes(composition.presetId))
      return {
        component,
        active: wanted && isMounted,
        manageable: isMounted || everMounted.has(component.id),
      }
    })

    if (!intents.some(intent => intent.manageable)) {
      entries.push({
        presetId: composition.presetId,
        rowId: composition.rowId,
        action: 'none',
        next: composition.base,
        activeComponents: [],
        problems: [],
      })
      continue
    }

    const planned = planPresetInternal({
      presetId: composition.presetId,
      rowId: composition.rowId,
      base: composition.base,
      inherited: composition.inherited,
      overridden: composition.overridden,
      intents,
      baseline: baselineEnabled ? previousBaseline[composition.presetId] : undefined,
    })
    const plan = planned.plan
    problems.push(...plan.problems.map(problem => `${composition.presetId} · ${problem}`))

    if (plan.action === 'none') {
      entries.push(plan)
      if (baselineEnabled) updateBaseline(nextBaseline, composition, plan, planned)
      continue
    }

    if (cancelled()) break
    try {
      const entry = composition.entry as Parameters<ConfigEditorLike['edit']>[0]
      await deps.editor.edit(entry, (current, inherited) => {
        if (cancelled()) return current ?? {}
        // Recompute against the values the editor just read: the plan the UI
        // saw may be stale by the time the profile lock is held.
        const replanned = planPreset({
          presetId: composition.presetId,
          rowId: composition.rowId,
          base: current ?? {},
          inherited: inherited ?? {},
          overridden: Object.keys(current ?? {}).length > 0,
          intents,
          baseline: baselineEnabled ? previousBaseline[composition.presetId] : undefined,
        })
        return replanned.next
      })
      written += 1
      entries.push({ ...plan, activeComponents: plan.activeComponents })
      if (baselineEnabled) updateBaseline(nextBaseline, composition, plan, planned)
      deps.log?.(
        `[dsh-plugins-plus] ${composition.presetId}: ${plan.activeComponents.length > 0 ? `接管 ${plan.activeComponents.join(', ')}` : '恢复内置组合'}`,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ presetId: composition.presetId, error: message })
      entries.push({ ...plan, error: message })
      deps.log?.(`[dsh-plugins-plus] ${composition.presetId}: 写入失败 — ${message}`)
    }
  }

  if (baselineEnabled && deps.writeBaseline !== undefined && !cancelled()) {
    const nextRaw = serializeTakeoverBaseline(nextBaseline)
    if (nextRaw !== previousRaw) {
      try {
        await deps.writeBaseline(nextRaw)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.push({ presetId: 'takeoverBaseline', error: message })
        deps.log?.(`[dsh-plugins-plus] takeoverBaseline: 写入失败 — ${message}`)
      }
    }
  }

  return {
    at: new Date().toISOString(),
    reason,
    mounted: [...mounted],
    entries,
    written,
    problems,
    failures,
  }
}
