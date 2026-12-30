/**
 * The component table: what each switchable component replaces and how.
 *
 * A component is one Loader row. Components that take over a built-in preset
 * row are named `"<built-in row id>-plus"`; global feature components
 * (notify/browser-cookie/session-file-copy) are named after their feature. The
 * row is shipped disabled so a profile turns on exactly the components it
 * wants. Enabling a preset component makes the takeover engine swap the
 * built-in row for this bundle's session-plane pipeline inside the presets the
 * configuration selects; global-layer components register into the global
 * layer for every preset and contribute no preset row.
 *
 * Adding a component later means adding one entry here, one row in
 * `cordis.patch.yml`, one export in `package.json` and one UI section — no new
 * package, no change to any profile's bundle list.
 *
 * @module @sidleo3/dsh-plugins-plus/components
 */

/** One switchable component of this bundle. */
export interface ComponentDescriptor {
  /** Loader row id of the component's activator, and its key in `config.components`. */
  readonly id: string
  /** Id of the built-in Loader row this component replaces inside a preset. */
  readonly builtinRowId?: string
  /**
   * How the component relates to the built-in row:
   *
   * - `replace` (default): disable the built-in row and insert this bundle's
   *   pipeline row in its place. Correct only when the built-in owns an
   *   exclusive injection surface (agent-instructions).
   * - `augment`: keep the built-in row and ADD this bundle's pipeline row.
   *   Correct when the built-in registers into a shared registry and duplicate
   *   names are resolved by rank (skill-filesystem): the built-in stays in
   *   charge of its own roots, this bundle contributes extra ones.
   * - `none`: the component does not live in any preset at all. Its activator
   *   row (a global Loader row) registers into a global-layer service, so every
   *   preset sees it without a per-preset row; the engine only cleans up rows
   *   earlier releases inserted.
   */
  readonly takeover?: 'replace' | 'augment' | 'none'
  /** Id the engine writes for the session-plane row it adds to a preset. */
  readonly pipelineRowId?: string
  /** Module the session-plane row loads. */
  readonly pipelineModule?: string
  /** Row ids earlier releases used for the same job (rewritten, never duplicated). */
  readonly legacyPipelineRowIds: readonly string[]
  /** Modules earlier releases wrote into those rows. */
  readonly legacyPipelineModules: readonly string[]
}

/** Every component this bundle ships and understands. */
export const COMPONENTS: readonly ComponentDescriptor[] = [
  {
    id: 'agent-instructions-plus',
    builtinRowId: 'agent-instructions',
    pipelineRowId: 'dsh-plugins-plus-agent-instructions',
    pipelineModule: '@sidleo3/dsh-plugins-plus/agent-instructions/preset',
    legacyPipelineRowIds: ['agent-instructions-plus-pipeline'],
    legacyPipelineModules: ['@sidleo3/agent-instructions-plus/preset'],
  },
  {
    id: 'skill-filesystem-plus',
    builtinRowId: 'skill-filesystem',
    takeover: 'none',
    pipelineRowId: 'dsh-plugins-plus-skill-filesystem',
    pipelineModule: '@sidleo3/dsh-plugins-plus/skill-filesystem/preset',
    legacyPipelineRowIds: ['skill-filesystem-plus-pipeline'],
    legacyPipelineModules: ['@sidleo3/skill-filesystem-plus/preset'],
  },
  {
    id: 'notify-plus',
    takeover: 'none',
    legacyPipelineRowIds: [],
    legacyPipelineModules: [],
  },
  {
    id: 'browser-cookie-plus',
    takeover: 'none',
    legacyPipelineRowIds: [],
    legacyPipelineModules: [],
  },
  {
    id: 'session-file-copy-plus',
    takeover: 'none',
    legacyPipelineRowIds: [],
    legacyPipelineModules: [],
  },
]

/** @returns the descriptor for one component id, if this bundle ships it. */
export function componentById(id: string): ComponentDescriptor | undefined {
  return COMPONENTS.find(component => component.id === id)
}

/** @returns every row id one component owns inside a preset. */
export function ownedPipelineRowIds(component: ComponentDescriptor): readonly string[] {
  return [
    ...(component.pipelineRowId === undefined ? [] : [component.pipelineRowId]),
    ...component.legacyPipelineRowIds,
  ]
}
