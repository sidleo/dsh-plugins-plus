/**
 * dsh-plugins-plus configuration — the one schema every component reads.
 *
 * DSH derives plugin configuration forms from a Loader row's `Config` schema:
 * only fields marked `.volatile()` are editable live (they are committed into
 * the running fiber without a remount and announced through
 * `loader/volatile-update`), and every value the user edits lands in the
 * profile patch through the config editor — this package keeps no JSON file of
 * its own.
 *
 * Volatile placement is constrained by schemastery: a volatile field must sit
 * at a fixed object path and must NOT be nested inside another volatile field
 * ("volatile fields require a fixed object path without an enclosing volatile
 * field"). The schema marks the six top-level fixed nodes volatile — the two
 * global preset fields, the two hidden migration markers, the hidden takeover
 * baseline, and the whole `components` subtree — and leaves every field beneath
 * them plain.
 *
 * @module @sidleo3/dsh-plugins-plus/config
 */

import z from '@deepseek-ai/schemastery'

/** How a component chooses the presets it takes over. */
export type PresetsMode = 'list' | 'all' | 'none'

/**
 * Structural stand-in for DSH's `Volatile<T>` reference.
 *
 * The real type lives in `@deepseek-ai/cosmokit`, which is vendored inside
 * schemastery; naming it in an exported declaration would make the emitted
 * `.d.ts` reference a path consumers cannot resolve (TS2742). Only `get()` is
 * ever used, so the structural shape is enough.
 */
export interface VolatileRef<T> {
  /** @returns the current immutable snapshot of the referenced value. */
  get(): T
}

/** Component settings shared by every component. */
export interface ComponentCommonConfig {
  /** Take over the presets named by the global selection instead of this component's own. */
  readonly useGlobalPresets: boolean
  /** Own preset selection used when `useGlobalPresets` is false. */
  readonly presetsMode: PresetsMode
  /** Own preset ids, read only while `presetsMode` is `list`. */
  readonly presets: readonly string[]
}

/** agent-instructions-plus settings: where AGENTS.md files are discovered. */
export interface AgentInstructionsConfig extends ComponentCommonConfig {
  /** Scan the session working directory (highest priority). */
  readonly scanCwd: boolean
  /** Scan the nearest marker-bearing ancestor (medium, exclusive with scanParents). */
  readonly scanProject: boolean
  /** Walk every ancestor from cwd upward (medium, exclusive with scanProject). */
  readonly scanParents: boolean
  /** Scan the user home (lowest priority). */
  readonly scanGlobal: boolean
  /** Base instruction file candidates, in priority order. */
  readonly instructionFileCandidates: readonly string[]
  /** Local overlay candidates loaded after the base files of one directory. */
  readonly localInstructionFileCandidates: readonly string[]
  /** Directory entries that mark a project root while walking upward. */
  readonly projectRootMarkers: readonly string[]
  /** Harness home holding user-global instruction files; the default placeholder follows DSH_HOME. */
  readonly dshHome: string
  /** Shared agents home holding user-global instruction files; the default placeholder follows DSH_AGENTS_HOME. */
  readonly agentsHome: string
  /** UTF-8 byte budget for one rendered instruction batch; 0 disables rendering. */
  readonly maxBytes: number
  /** Maximum bytes read from one instruction file; 0 disables file loading. */
  readonly maxSourceBytes: number
}

/**
 * skill-filesystem-plus settings: where skills are discovered.
 *
 * The component is a global-layer provider (its activator row registers into
 * `ctx.skills` in the global layer), so it has no preset selection of its own:
 * it applies to every preset.
 */
export interface SkillFilesystemConfig {
  /** Scan the session working directory (highest priority). */
  readonly scanCwd: boolean
  /** Scan the nearest `.git`-bearing ancestor (medium, exclusive with scanParents). */
  readonly scanProject: boolean
  /** Walk every ancestor from cwd upward (medium, exclusive with scanProject). */
  readonly scanParents: boolean
  /** Scan the user home (lowest priority). */
  readonly scanGlobal: boolean
  /** Parent directories scanned as `<base>/<name>/skills`; index is priority. */
  readonly parentDirs: readonly { readonly name: string }[]
}

/** Browser choice for the cookie bridge; `auto` prefers Edge, then Chrome. */
export type BrowserChoice = 'auto' | 'edge' | 'chrome'

/** Shared-cookie scope of the browser cookie bridge. */
export type BrowserCookieScope = 'all' | 'allowlist'

/**
 * browser-cookie-plus settings: which user browser cookies are mirrored into
 * the built-in browser. These live in the core row's schema like every other
 * component setting; the component reads them through the bundle service.
 */
export interface BrowserCookieConfig {
  /** Browser to read cookies from; `auto` prefers Edge, then Chrome. */
  readonly browser: BrowserChoice
  /** Browser profile directory name; empty means `Default`. */
  readonly profile: string
  /** Share every cookie or only those matching the allowlist. */
  readonly scope: BrowserCookieScope
  /** Domain suffixes allowed when `scope` is `allowlist`. */
  readonly domains: readonly string[]
  /** Poll for new built-in browser webviews and inject cookies automatically. */
  readonly autoInject: boolean
  /** Relaunch the desktop app with a debugging port when it started without one. */
  readonly autoBridge: boolean
  /** Include session cookies (expires <= 0). */
  readonly includeSessionCookies: boolean
  /** CDP port override; 0 discovers it automatically. */
  readonly cdpPort: number
  /** Electron userDataDir override; empty discovers it automatically. */
  readonly userDataDir: string
  /** Reload the page after the first injection once it has finished loading. */
  readonly reloadAfterInject: boolean
  /** Minimum seconds between cookie database reads during auto-injection. */
  readonly refreshSeconds: number
}

/** notify-plus and session-file-copy-plus have no settings of their own. */
export type StatelessComponentConfig = Readonly<Record<string, never>>

/** Every component's settings, keyed by component id. */
export interface ComponentsConfig {
  'agent-instructions-plus': AgentInstructionsConfig
  'skill-filesystem-plus': SkillFilesystemConfig
  'notify-plus': StatelessComponentConfig
  'browser-cookie-plus': BrowserCookieConfig
  'session-file-copy-plus': StatelessComponentConfig
}

/** The core row's configuration as the Loader resolves it. */
export interface PluginsPlusConfig {
  /** Global preset selection every component inherits by default. */
  readonly presetsMode: VolatileRef<PresetsMode>
  /** Global preset ids, read only while `presetsMode` is `list`. */
  readonly presets: VolatileRef<readonly string[]>
  /** Per-component settings; the subtree is one volatile reference. */
  readonly components: VolatileRef<ComponentsConfig>
  /**
   * Timestamp of the one-shot import from the standalone plugins, empty when it
   * has not run. Kept in the configuration rather than a marker file so the
   * import is recorded per profile, and so re-importing can never resurrect a
   * value the user has since cleared.
   */
  readonly legacyImport: VolatileRef<string>
  /**
   * Timestamp of the one-shot browser-cookie legacy settings import. Separate
   * from `legacyImport` so profiles that already recorded the older migration
   * still import `~/.dsh/browser-plus/settings.json` once.
   */
  readonly legacyBrowserImport: VolatileRef<string>
  /**
   * Hidden per-profile takeover baseline serialized by `takeover.ts` (the
   * shipped row hashes and gate ownership the engine observed on its last
   * write). Used for three-way merging across restarts and DSH upgrades; it is
   * internal state and is deliberately not part of {@link PluginsPlusSnapshot}.
   */
  readonly takeoverBaseline: VolatileRef<string>
}

const DEFAULT_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md']
const DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md']
const DEFAULT_PROJECT_ROOT_MARKERS = ['.git']
const DEFAULT_PARENT_DIRS = [{ name: '.dsh' }, { name: '.agents' }]
const DEFAULT_MAX_BYTES = 65536
const DEFAULT_MAX_SOURCE_BYTES = 1048576
const DEFAULT_AGENTS_HOME = '~/.agents'

/** Defaults for browser-cookie-plus, used for display, normalization and migration. */
export const BROWSER_COOKIE_DEFAULTS: BrowserCookieConfig = {
  browser: 'auto',
  profile: '',
  scope: 'all',
  domains: [],
  autoInject: true,
  // Opt-in: relaunching the whole desktop app is disruptive and must not be a
  // side effect of simply enabling the component.
  autoBridge: false,
  includeSessionCookies: true,
  cdpPort: 0,
  userDataDir: '',
  reloadAfterInject: true,
  refreshSeconds: 60,
}

/** Defaults for one component section, used for display and normalization. */
export const COMPONENT_DEFAULTS: ComponentsConfig = {
  'agent-instructions-plus': {
    useGlobalPresets: true,
    presetsMode: 'list',
    presets: [],
    scanCwd: true,
    scanProject: true,
    scanParents: false,
    scanGlobal: true,
    instructionFileCandidates: DEFAULT_INSTRUCTION_FILE_CANDIDATES,
    localInstructionFileCandidates: DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES,
    projectRootMarkers: DEFAULT_PROJECT_ROOT_MARKERS,
    dshHome: '~/.dsh',
    agentsHome: DEFAULT_AGENTS_HOME,
    maxBytes: DEFAULT_MAX_BYTES,
    maxSourceBytes: DEFAULT_MAX_SOURCE_BYTES,
  },
  'skill-filesystem-plus': {
    scanCwd: true,
    scanProject: true,
    scanParents: false,
    scanGlobal: true,
    parentDirs: DEFAULT_PARENT_DIRS,
  },
  'notify-plus': {},
  'browser-cookie-plus': BROWSER_COOKIE_DEFAULTS,
  'session-file-copy-plus': {},
}

/** Global defaults for the core row. */
export const CORE_DEFAULTS = {
  presetsMode: 'list' as PresetsMode,
  presets: [] as string[],
}

const presetsModeField = () =>
  z.union([z.const('list'), z.const('all'), z.const('none')]).default('list')

const componentCommonFields = {
  useGlobalPresets: z.boolean().default(true),
  presetsMode: presetsModeField(),
  presets: z.array(z.string()).default([]),
}

/**
 * The core row's schema: the single declared home of every configuration value.
 *
 * Declared as `z<PluginsPlusConfig>` so the generated `.d.ts` names the type
 * instead of expanding schemastery's inference (which would reference the
 * vendored cosmokit path and fail declaration emit).
 */
export const Config = z.object({
  presetsMode: presetsModeField().volatile(),
  presets: z.array(z.string()).default([]).volatile(),
  legacyImport: z.string().default('').hidden().volatile(),
  legacyBrowserImport: z.string().default('').hidden().volatile(),
  takeoverBaseline: z.string().default('').hidden().volatile(),
  components: z
    .object({
      'agent-instructions-plus': z.object({
        ...componentCommonFields,
        scanCwd: z.boolean().default(true),
        scanProject: z.boolean().default(true),
        scanParents: z.boolean().default(false),
        scanGlobal: z.boolean().default(true),
        instructionFileCandidates: z.array(z.string()).default([...DEFAULT_INSTRUCTION_FILE_CANDIDATES]),
        localInstructionFileCandidates: z.array(z.string()).default([...DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES]),
        projectRootMarkers: z.array(z.string()).default([...DEFAULT_PROJECT_ROOT_MARKERS]),
        dshHome: z.string().default('~/.dsh'),
        agentsHome: z.string().default(DEFAULT_AGENTS_HOME),
        maxBytes: z.number().default(DEFAULT_MAX_BYTES),
        maxSourceBytes: z.number().default(DEFAULT_MAX_SOURCE_BYTES),
      }),
      'skill-filesystem-plus': z.object({
        scanCwd: z.boolean().default(true),
        scanProject: z.boolean().default(true),
        scanParents: z.boolean().default(false),
        scanGlobal: z.boolean().default(true),
        parentDirs: z.array(z.object({ name: z.string() })).default([...DEFAULT_PARENT_DIRS]),
      }),
      'notify-plus': z.object({}),
      'browser-cookie-plus': z.object({
        browser: z.union([z.const('auto'), z.const('edge'), z.const('chrome')]).default('auto'),
        profile: z.string().default(''),
        scope: z.union([z.const('all'), z.const('allowlist')]).default('all'),
        domains: z.array(z.string()).default([]),
        autoInject: z.boolean().default(true),
        autoBridge: z.boolean().default(false),
        includeSessionCookies: z.boolean().default(true),
        cdpPort: z.number().default(0),
        userDataDir: z.string().default(''),
        reloadAfterInject: z.boolean().default(true),
        refreshSeconds: z.number().default(60),
      }),
      'session-file-copy-plus': z.object({}),
    })
    .volatile(),
}) as unknown as z<PluginsPlusConfig>

// ── Reading volatile references ──────────────────────────────────────

/** Duck-type a DSH volatile config reference (`Volatile<T>` is `{ get() }`). */
function isVolatileRef(value: unknown): value is VolatileRef<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { get?: unknown }).get === 'function'
  )
}

/**
 * Read one configuration field, whether the Loader handed us a volatile
 * reference or a plain value (the latter happens in tests and in any
 * composition that mounts this plugin without the Loader).
 * @param value - resolved field (reference or plain).
 * @param fallback - value used when the reference holds nothing.
 * @returns the current plain value.
 */
export function readConfigValue<T>(value: VolatileRef<T> | T, fallback: T): T {
  if (isVolatileRef(value)) {
    try {
      const snapshot = value.get()
      return snapshot === undefined || snapshot === null ? fallback : (snapshot as T)
    } catch {
      return fallback
    }
  }
  return (value ?? fallback) as T
}

/** A plain, fully resolved view of the core configuration. */
export interface PluginsPlusSnapshot {
  presetsMode: PresetsMode
  presets: readonly string[]
  components: ComponentsConfig
  /** Timestamp of the standalone-plugin import, empty when it has not run. */
  legacyImport: string
  /** Timestamp of the browser-cookie legacy settings import, empty when it has not run. */
  legacyBrowserImport: string
}

/**
 * Resolve the whole configuration into plain values.
 * @param config - the core row's resolved config.
 * @returns the snapshot every reader works from.
 */
export function readSnapshot(config: PluginsPlusConfig | undefined): PluginsPlusSnapshot {
  if (config === undefined) {
    return {
      presetsMode: CORE_DEFAULTS.presetsMode,
      presets: [],
      components: COMPONENT_DEFAULTS,
      legacyImport: '',
      legacyBrowserImport: '',
    }
  }
  return {
    presetsMode: normalizePresetsMode(readConfigValue(config.presetsMode, CORE_DEFAULTS.presetsMode)),
    presets: normalizePresetList(readConfigValue(config.presets, CORE_DEFAULTS.presets)),
    components: normalizeComponents(readConfigValue(config.components, COMPONENT_DEFAULTS)),
    legacyImport: readConfigValue(config.legacyImport, ''),
    legacyBrowserImport: readConfigValue(config.legacyBrowserImport, ''),
  }
}

/**
 * Read the internal takeover baseline without exposing it in the public
 * configuration snapshot. Missing or non-string values read as empty.
 * @param config - the core row's resolved config.
 * @returns the serialized per-profile baseline, or `''`.
 */
export function readTakeoverBaseline(config: PluginsPlusConfig | undefined): string {
  if (config === undefined) return ''
  const value = readConfigValue(config.takeoverBaseline, '')
  return typeof value === 'string' ? value : ''
}

/** Narrow an unknown value to a preset selection mode. */
export function normalizePresetsMode(value: unknown): PresetsMode {
  return value === 'all' || value === 'none' || value === 'list' ? value : 'list'
}

/** Drop empty and duplicate preset ids, preserving order. */
export function normalizePresetList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

const RESERVED_PATH_SEGMENTS = new Set(['', '.', '..'])

/**
 * Keep usable candidate names: non-empty, no path separators, no dot segments.
 * An explicit empty array is preserved (it disables that candidate list); only
 * a missing or non-array value falls back to the defaults.
 */
function normalizeCandidates(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0 && !RESERVED_PATH_SEGMENTS.has(entry) && !/[\\/]/.test(entry))
}

/**
 * Normalize a byte budget. A non-negative integer is kept — `0` disables the
 * layer (the instruction files/render code treat `<= 0` as disabled) — while
 * negative, fractional, NaN/infinite, or non-number values fall back to the
 * default.
 */
function normalizeByteBudget(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
}

/**
 * Normalize a scan-layer selection: `scanParents` and `scanProject` are
 * mutually exclusive, and the UI cannot always prevent a hand-edited patch
 * from setting both. `scanParents` wins — it is the superset that the user
 * explicitly opted into.
 */
function normalizeScanLayers(source: {
  scanCwd?: unknown
  scanProject?: unknown
  scanParents?: unknown
  scanGlobal?: unknown
}): { scanCwd: boolean; scanProject: boolean; scanParents: boolean; scanGlobal: boolean } {
  const scanParents = source.scanParents === true
  return {
    scanCwd: source.scanCwd !== false,
    scanProject: scanParents ? false : source.scanProject !== false,
    scanParents,
    scanGlobal: source.scanGlobal !== false,
  }
}

/** Normalize a hand-edited browser-cookie setting section. */
export function normalizeBrowserConfig(value: unknown): BrowserCookieConfig {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const defaults = BROWSER_COOKIE_DEFAULTS
  const browser: BrowserChoice =
    source.browser === 'edge' || source.browser === 'chrome' ? source.browser : 'auto'
  const scope: BrowserCookieScope = source.scope === 'allowlist' ? 'allowlist' : 'all'
  const rawDomains = Array.isArray(source.domains)
    ? source.domains
    : typeof source.domains === 'string'
      ? source.domains.split(/\s+/)
      : []
  const domains: string[] = []
  for (const entry of rawDomains) {
    if (typeof entry !== 'string') continue
    const domain = entry.trim().toLowerCase()
    if (domain.length === 0 || domain.length > 253) continue
    if (!/^\.?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(domain)) continue
    if (!domains.includes(domain)) domains.push(domain)
    if (domains.length >= 200) break
  }
  const cdpPort =
    typeof source.cdpPort === 'number' && Number.isInteger(source.cdpPort) && source.cdpPort >= 0 && source.cdpPort <= 65535
      ? source.cdpPort
      : defaults.cdpPort
  const refreshSeconds =
    typeof source.refreshSeconds === 'number' &&
    Number.isInteger(source.refreshSeconds) &&
    source.refreshSeconds >= 10 &&
    source.refreshSeconds <= 3600
      ? source.refreshSeconds
      : defaults.refreshSeconds
  return {
    browser,
    profile: typeof source.profile === 'string' ? source.profile.trim() : '',
    scope,
    domains,
    autoInject: source.autoInject !== false,
    autoBridge: source.autoBridge === true,
    includeSessionCookies: source.includeSessionCookies !== false,
    cdpPort,
    userDataDir: typeof source.userDataDir === 'string' ? source.userDataDir.trim() : '',
    reloadAfterInject: source.reloadAfterInject !== false,
    refreshSeconds,
  }
}

/**
 * Normalize the component subtree against its defaults.
 * @param value - raw subtree (plain or resolved).
 * @returns a complete, safe component configuration.
 */
export function normalizeComponents(value: unknown): ComponentsConfig {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const instructions = (source['agent-instructions-plus'] ?? {}) as Record<string, unknown>
  const skills = (source['skill-filesystem-plus'] ?? {}) as Record<string, unknown>
  const browser = source['browser-cookie-plus']
  const instructionDefaults = COMPONENT_DEFAULTS['agent-instructions-plus']
  const skillDefaults = COMPONENT_DEFAULTS['skill-filesystem-plus']

  return {
    'agent-instructions-plus': {
      useGlobalPresets: instructions.useGlobalPresets !== false,
      presetsMode: normalizePresetsMode(instructions.presetsMode),
      presets: normalizePresetList(instructions.presets),
      ...normalizeScanLayers(instructions),
      instructionFileCandidates: normalizeCandidates(
        instructions.instructionFileCandidates,
        instructionDefaults.instructionFileCandidates,
      ),
      localInstructionFileCandidates: normalizeCandidates(
        instructions.localInstructionFileCandidates,
        instructionDefaults.localInstructionFileCandidates,
      ),
      projectRootMarkers: normalizeCandidates(instructions.projectRootMarkers, instructionDefaults.projectRootMarkers),
      dshHome:
        typeof instructions.dshHome === 'string' && instructions.dshHome.trim().length > 0
          ? instructions.dshHome.trim()
          : instructionDefaults.dshHome,
      agentsHome:
        typeof instructions.agentsHome === 'string' && instructions.agentsHome.trim().length > 0
          ? instructions.agentsHome.trim()
          : instructionDefaults.agentsHome,
      maxBytes: normalizeByteBudget(instructions.maxBytes, instructionDefaults.maxBytes),
      maxSourceBytes: normalizeByteBudget(instructions.maxSourceBytes, instructionDefaults.maxSourceBytes),
    },
    'skill-filesystem-plus': {
      ...normalizeScanLayers(skills),
      parentDirs: normalizeParentDirs(skills.parentDirs, skillDefaults.parentDirs),
    },
    'notify-plus': {},
    'browser-cookie-plus': normalizeBrowserConfig(browser),
    'session-file-copy-plus': {},
  }
}

/** Keep parent directory names usable as one path segment. */
export function normalizeParentDirs(
  value: unknown,
  fallback: readonly { readonly name: string }[] = DEFAULT_PARENT_DIRS,
): { name: string }[] {
  if (!Array.isArray(value)) return fallback.map(entry => ({ name: entry.name }))
  const out: { name: string }[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const name =
      typeof entry === 'string'
        ? entry.trim()
        : typeof (entry as { name?: unknown })?.name === 'string'
          ? ((entry as { name: string }).name).trim()
          : ''
    if (name.length === 0 || seen.has(name) || name.includes('/') || name.includes('\\')) continue
    seen.add(name)
    out.push({ name })
  }
  return out.length > 0 ? out : fallback.map(entry => ({ name: entry.name }))
}

/** The preset selection one component actually uses. */
export interface EffectivePresetSelection {
  /** Whether the value came from the global selection. */
  readonly inherited: boolean
  readonly mode: PresetsMode
  readonly presets: readonly string[]
}

/**
 * Resolve one component's preset selection: its own when it opts out of the
 * global selection, the global one otherwise.
 * @param snapshot - resolved core configuration.
 * @param componentId - component to resolve.
 * @returns the effective selection with its source.
 */
export function effectivePresetSelection(
  snapshot: PluginsPlusSnapshot,
  componentId: 'agent-instructions-plus',
): EffectivePresetSelection {
  const component = snapshot.components[componentId]
  if (component.useGlobalPresets) {
    return { inherited: true, mode: snapshot.presetsMode, presets: snapshot.presets }
  }
  return { inherited: false, mode: component.presetsMode, presets: component.presets }
}
