/**
 * agent-instructions-plus injection pipeline — @sidleo3/dsh-plugins-plus/agent-instructions/preset
 *
 * Session-plane entry, inserted by the takeover engine next to the disabled
 * `agent-instructions` row of the presets the user selected. Replicates the
 * dsh-agent-instructions runtime: baseline composition into the first request,
 * incremental reconciliation after file touches, and a per-scope metadata
 * cache — but discovery, precedence, and budget follow this bundle's settings.
 *
 * The settings come from the core row's service and are read on every
 * injection, so a Settings edit takes effect on the very next pre-step without
 * a restart. When the core row is absent (a hand-written composition) this
 * row's own config is the fallback.
 *
 * @module @sidleo3/dsh-plugins-plus/agent-instructions/preset
 */

import type { Context } from '@deepseek-ai/cordis'
import { isDeepStrictEqual } from 'node:util'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { pluginsPlusService } from '../../core/registry.ts'
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  type InstructionScanConfig,
} from './config.ts'
import { buildScanDirectories, scanDirectories, scanDisplayBase } from './discovery.ts'
import {
  findProjectRoot,
  loadBaselineInstructionSet,
  userGlobalDisplayPath,
} from './files.ts'
import {
  applyInstructionVersionUpdates,
  baselineInstructionState,
  reconcileInstructionContext,
  workspaceContextMessage,
  type InstructionVersionCache,
  type AgentInstructionSource,
} from './state.ts'
import { trimmedInstructionDigest } from './digest.ts'
import {
  instructionCandidateGroup,
  scopeForDisplayPath,
  scopeKeyForFile,
  type AgentInstructionChange,
} from './render.ts'

export const name = 'agent-instructions-plus'

/**
 * Settings this pipeline uses.
 *
 * They live in the core row's configuration (`components["agent-instructions-plus"]`)
 * and are handed over by the bundle service, which reads its volatile
 * references on every call — so an edit in Settings is visible to the very next
 * injection. A composition that mounts this row without the core plugin keeps
 * working from the row's own config.
 * @param ctx - pipeline context.
 * @param fallback - settings to use when the core row is absent.
 * @returns the settings in force.
 */
function readConfig(ctx: Context, fallback: InstructionScanConfig): InstructionScanConfig {
  const service = pluginsPlusService(ctx)
  if (service === undefined) return fallback
  try {
    return normalizeConfig({ ...fallback, ...service.instructionConfig() })
  } catch {
    return fallback
  }
}

function visibleBaselineSource(
  agent: Agent,
  authorityMessages: readonly UserMessage[],
): AgentInstructionSource | undefined {
  for (const message of authorityMessages.toReversed()) {
    if (message.source.kind === 'agent-instructions' && message.source.baseline === true) {
      return message.source
    }
  }
  for (const seq of agent.session.surface.nodes.toReversed()) {
    const event = agent.session.eventAt(seq)
    if (event?.type === 'user/message'
      && event.data.source.kind === 'agent-instructions'
      && event.data.source.baseline === true) return event.data.source
  }
  return undefined
}

function isWorkspaceContext(message: UserMessage): boolean {
  return message.source.kind === 'agent-instructions'
}

/**
 * True when the message's source is OUR injection (carries the
 * `provider: instruction-scan` marker — the literal is kept for
 * compatibility with messages persisted by the old bundle). The built-in
 * dsh-agent-instructions row injects with kind `agent-instructions` but no
 * provider marker; we drop those in pre-step to avoid duplicate
 * workspace-instruction blocks.
 */
function isOwnInjection(message: UserMessage): boolean {
  const src = message.source as { provider?: unknown }
  return src.provider === 'instruction-scan'
}

function sameContextPayload(left: UserMessage, right: UserMessage): boolean {
  return isDeepStrictEqual(left.content, right.content)
    && isDeepStrictEqual(left.source, right.source)
}

const FILE_TOUCH_TOOL_NAMES = new Set(['read', 'write', 'edit'])

function filePathFromExecution(exec: ToolExecution): string | undefined {
  if (!FILE_TOUCH_TOOL_NAMES.has(exec.name)) return undefined
  if (typeof exec.arguments !== 'object' || exec.arguments === null) return undefined
  if (!('file_path' in exec.arguments) || typeof exec.arguments.file_path !== 'string') return undefined
  const filePath = exec.arguments.file_path.trim()
  return filePath.length > 0 ? filePath : undefined
}

/**
 * Token of the enclosing execution, or undefined for a root call.
 *
 * DSH 0.2 carries that token directly on `parent`; 0.3 wraps it as
 * `{ token, host }` so a nested call inherits the target of the call that
 * started it. Both shapes are accepted because the peer range still spans the
 * 0.2 line (see AGENTS.md pitfall 18).
 */
function parentToken(parent: ToolExecution['parent']): ToolExecutionToken | undefined {
  if (parent === undefined) return undefined
  if (typeof parent === 'symbol') return parent
  return (parent as { readonly token?: ToolExecutionToken }).token
}

/** Host handle carried by DSH 0.4 tool executions and working-directory projections. */
interface HostRef {
  readonly id: string
  readonly cwd: string | undefined
}

/** Structural view of the DSH 0.4 `workingDirectory` service; absent on older hosts. */
interface WorkingDirectoryLike {
  get?(session: Session): unknown
  host?(session: Session): unknown
  ensure?(agent: Agent, signal?: AbortSignal): Promise<unknown>
}

function hostRef(value: unknown): HostRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const id = (value as { id?: unknown }).id
  if (typeof id !== 'string' || id.length === 0) return undefined
  const cwd = (value as { cwd?: unknown }).cwd
  return { id, cwd: typeof cwd === 'string' ? cwd : undefined }
}

function sameHost(left: HostRef | undefined, right: HostRef | undefined): boolean {
  return left?.id === right?.id && left?.cwd === right?.cwd
}

function workingDirectoryService(ctx: Context): WorkingDirectoryLike | undefined {
  return ctx.get('workingDirectory') as unknown as WorkingDirectoryLike | undefined
}

/** Current execution host for a session, or undefined for the local machine. */
function sessionHost(ctx: Context, session: Session): HostRef | undefined {
  const workingDirectory = workingDirectoryService(ctx)
  if (workingDirectory === undefined || typeof workingDirectory.host !== 'function') return undefined
  try {
    return hostRef(workingDirectory.host(session))
  } catch {
    return undefined
  }
}

/**
 * Resolve the live session directory: DSH 0.4's workingDirectory projection
 * follows workspace-root/change events, while older hosts only carry the
 * creation-metadata header cwd.
 */
async function resolveSessionCwd(ctx: Context, agent: Agent, signal: AbortSignal): Promise<string> {
  const session = agent.session
  const workingDirectory = workingDirectoryService(ctx)
  if (workingDirectory === undefined) return session.header.cwd ?? process.cwd()
  let projected: string | undefined
  if (typeof workingDirectory.get === 'function') {
    try {
      const value = workingDirectory.get(session)
      if (typeof value === 'string' && value.length > 0) projected = value
    } catch { /* fall through to ensure/header */ }
  }
  if (typeof workingDirectory.ensure === 'function') {
    try {
      const value = await workingDirectory.ensure(agent, signal)
      if (typeof value === 'string' && value.length > 0) return value
    } catch {
      signal.throwIfAborted()
    }
  }
  return projected ?? session.header.cwd ?? process.cwd()
}

/**
 * Baseline identity: any change in the effective config or the scanned
 * directory set invalidates a resumed baseline.
 */
function baselineIdentity(config: InstructionScanConfig, cwd: string, projectRoot: string): string {
  const dirs = buildScanDirectories(config, cwd, projectRoot).map(dir => dir.dir)
  return JSON.stringify({
    dirs,
    scanCwd: config.scanCwd,
    scanProject: config.scanProject,
    scanParents: config.scanParents,
    scanGlobal: config.scanGlobal,
    instructionFileCandidates: config.instructionFileCandidates,
    localInstructionFileCandidates: config.localInstructionFileCandidates,
    projectRootMarkers: config.projectRootMarkers,
    maxBytes: config.maxBytes,
    maxSourceBytes: config.maxSourceBytes,
  })
}

export function apply(ctx: Context, config: Partial<InstructionScanConfig> = {}): void {
  // The row's own config fills the gaps when the bundle service is absent.
  const presetConfig = normalizeConfig({ ...DEFAULT_CONFIG, ...config })
  const fallbackConfig = presetConfig
  const instructionVersions: InstructionVersionCache = new WeakMap()
  const baselinePreparations = new WeakMap<Session, {
    identity: string
    excludedScopes: ReadonlySet<string>
  }>()
  const projectionLifecycle = new AbortController()
  type ProjectionTouch = { agent: Agent; path: string; host: HostRef | undefined }
  const unsupportedHostWarned = new WeakMap<Session, string>()
  const executionTouches = new Map<ToolExecutionToken, ProjectionTouch[]>()
  ctx.effect(
    () => () => {
      projectionLifecycle.abort(new Error('agent-instructions-plus disposed'))
      executionTouches.clear()
    },
    'agent-instructions-plus.projectionLifecycle',
  )
  // Emit listeners are not awaited, so each projection must compose against the
  // inbox produced by earlier file results for the same agent.
  const projectionTails = new WeakMap<Agent, Promise<void>>()
  const openSteps = new WeakMap<Session, boolean>()
  const stepTouches = new WeakMap<Session, ProjectionTouch[]>()

  const compose = async (
    agent: Agent,
    signal: AbortSignal,
    claimed: readonly UserMessage[],
    pending: readonly UserMessage[],
    touchedPaths: readonly string[] = [],
  ): Promise<UserMessage | undefined> => {
    signal.throwIfAborted()
    // Read the live settings per injection: a Settings edit therefore takes
    // effect on the very next pre-step, no restart needed.
    const cfg = readConfig(ctx, fallbackConfig)
    if (cfg.maxBytes <= 0 || cfg.maxSourceBytes <= 0
      || !Number.isFinite(cfg.maxBytes) || !Number.isFinite(cfg.maxSourceBytes)) {
      return undefined
    }
    const host = sessionHost(ctx, agent.session)
    if (host !== undefined) {
      // DSH 0.4 execution hosts read their own checkout and home; reading this
      // host's files for them would inject the wrong instructions. Remote
      // snapshots need the exec-host protocol, which this bundle does not link
      // yet, so skip safely and record the unsupported target once per switch.
      if (unsupportedHostWarned.get(agent.session) !== host.id) {
        unsupportedHostWarned.set(agent.session, host.id)
        ctx.logger.warn(
          'agent-instructions-plus: workspace instructions are skipped on execution host %s because remote instruction loading is unavailable',
          host.id,
        )
      }
      return undefined
    }
    unsupportedHostWarned.delete(agent.session)
    const fs = ctx.get('fs')
    if (fs === undefined) return undefined
    const content: UserMessage['content'][number][] = []
    const changes: AgentInstructionChange[] = []
    let desiredBaseline = false
    const authorityMessages = [...claimed]
    const cwd = await resolveSessionCwd(ctx, agent, signal)
    const projectRoot = cfg.scanProject
      ? await findProjectRoot(cwd, cfg.projectRootMarkers, fs, signal)
      : cwd
    const identity = baselineIdentity(cfg, cwd, projectRoot)
    const ownPending = pending.filter(isOwnInjection)
    const prepared = baselinePreparations.get(agent.session)
    // Reuse a queued projection only while it describes the same baseline
    // semantics; a settings edit (file names, scan layers, budgets) must
    // recompose instead of replaying the old message.
    if (touchedPaths.length === 0 && ownPending.length > 0 && prepared?.identity === identity) return ownPending[0]
    const visibleBaseline = visibleBaselineSource(agent, authorityMessages)
    const baselinePresent = visibleBaseline !== undefined
    const keepVisibleBaseline = visibleBaseline?.baselineIdentity === identity
    let excludedBaselineScopes = keepVisibleBaseline && prepared?.identity === identity
      ? prepared.excludedScopes
      : undefined
    let nextPreparation: { identity: string; excludedScopes: ReadonlySet<string> } | undefined
    if (!baselinePresent || !keepVisibleBaseline || excludedBaselineScopes === undefined) {
      const replacePreviousBaseline = baselinePresent && !keepVisibleBaseline
      const instructions = await loadBaselineInstructionSet(cfg, cwd, fs, {
        replacePreviousBaseline,
        signal,
        projectRoot,
      })
      const baseline = baselineInstructionState(instructions?.included ?? [])
      const observedBaseline = baselineInstructionState(instructions?.observed ?? [])
      const excludedScopes = new Set(observedBaseline.changes.keys())
      for (const scope of baseline.changes.keys()) excludedScopes.delete(scope)
      // A duplicate whose content is represented by a winner stays eligible for
      // promotion: once the winner disappears, the duplicate becomes visible.
      const includedDigestsByGroup = new Map<string, Set<string>>()
      for (const file of instructions?.included ?? []) {
        const group = instructionCandidateGroup(file.scope ?? scopeForDisplayPath(file.displayPath))
        const digests = includedDigestsByGroup.get(group) ?? new Set<string>()
        digests.add(trimmedInstructionDigest(file.content))
        includedDigestsByGroup.set(group, digests)
      }
      for (const file of instructions?.deduped ?? []) {
        const group = instructionCandidateGroup(file.scope ?? scopeForDisplayPath(file.displayPath))
        if (includedDigestsByGroup.get(group)?.has(trimmedInstructionDigest(file.content))) {
          excludedScopes.delete(scopeKeyForFile(file))
        }
      }
      excludedBaselineScopes = excludedScopes
      nextPreparation = { identity, excludedScopes }
      let versionStates = instructionVersions.get(agent.session)
      if (versionStates === undefined && baseline.versions.size > 0) {
        versionStates = new Map()
        instructionVersions.set(agent.session, versionStates)
      }
      for (const [scope, state] of baseline.versions) versionStates?.set(scope, state)
      if (!keepVisibleBaseline && instructions !== undefined && instructions.rendered.text.length > 0) {
        const baselineContent = workspaceContextMessage(instructions.rendered.text).content
        content.push(...baselineContent)
        const replacementScopes = new Set(baseline.changes.keys())
        const replacementRemovals = replacePreviousBaseline
          ? visibleBaseline.changes.flatMap(change => (
            change.action === 'remove' || replacementScopes.has(change.scope)
              ? []
              : [{ action: 'remove' as const, scope: change.scope, path: change.path }]
          ))
          : []
        const baselineChanges = [...replacementRemovals, ...baseline.changes.values()]
        changes.push(...baselineChanges)
        authorityMessages.push(createUserMessage({
          content: baselineContent,
          source: {
            kind: 'agent-instructions',
            form: 'instructions',
            provider: 'instruction-scan',
            baseline: true,
            baselineIdentity: identity,
            changes: baselineChanges,
          },
        }))
        desiredBaseline = true
      }
    }
    const update = await reconcileInstructionContext(
      agent,
      cfg,
      instructionVersions,
      fs,
      {
        cwd,
        projectRoot,
        authorityMessages,
        scopeMessages: ownPending,
        includeBaselineScopes: keepVisibleBaseline,
        ...keepVisibleBaseline ? { excludedBaselineScopes } : {},
        touchedPaths,
        signal,
      },
    )
    if (update !== undefined) {
      content.push(...update.context.content)
      /* v8 ignore next -- reconciliation constructs only agent-instructions contexts. */
      if (update.context.source.kind === 'agent-instructions') {
        changes.push(...update.context.source.changes)
      }
      applyInstructionVersionUpdates(agent.session, update.versionUpdates, instructionVersions)
    }
    if (nextPreparation !== undefined) baselinePreparations.set(agent.session, nextPreparation)
    if (content.length === 0) return undefined
    return createUserMessage({
      content,
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        provider: 'instruction-scan',
        ...desiredBaseline ? { baseline: true } : {},
        ...desiredBaseline ? { baselineIdentity: identity } : {},
        changes,
      },
    })
  }

  const syncInbox = (agent: Agent, claimed: readonly UserMessage[], desired: UserMessage | undefined): void => {
    const pending = agent.inbox.nextStep.filter(isWorkspaceContext)
    const alreadySupplied = desired !== undefined && (
      claimed.some(message => sameContextPayload(message, desired))
      || agent.session.surface.nodes.some((seq) => {
        const event = agent.session.eventAt(seq)
        return event?.type === 'user/message' && sameContextPayload(event.data, desired)
      })
    )
    if (desired === undefined || alreadySupplied) {
      for (const message of pending) agent.inbox.remove(message.id)
      return
    }
    const reusable = pending.find(message => sameContextPayload(message, desired))
    if (reusable !== undefined) {
      for (const message of pending) {
        if (message !== reusable) agent.inbox.remove(message.id)
      }
      return
    }
    const replaced = pending[0]
    if (replaced === undefined) agent.inbox.prepend('next-step', desired)
    else agent.inbox.replace(replaced.id, desired)
    for (const message of pending.slice(1)) agent.inbox.remove(message.id)
  }

  const composeAndSync = async (
    agent: Agent,
    signal: AbortSignal,
    claimed: readonly UserMessage[],
    touches: readonly ProjectionTouch[] = [],
  ): Promise<void> => {
    const pending = agent.inbox.nextStep.filter(isWorkspaceContext)
    const host = sessionHost(ctx, agent.session)
    const touchedPaths = touches
      .filter(touch => sameHost(touch.host, host))
      .map(touch => touch.path)
    const desired = await compose(agent, signal, claimed, pending, touchedPaths)
    signal.throwIfAborted()
    syncInbox(agent, claimed, desired)
  }

  const queueProjection = (touch: ProjectionTouch): void => {
    const { agent } = touch
    const previous = projectionTails.get(agent) ?? Promise.resolve()
    const current = previous.then(() => composeAndSync(agent, projectionLifecycle.signal, [], [touch]))
      .catch((error: unknown) => {
        if (!projectionLifecycle.signal.aborted) ctx.logger.warn('workspace instruction refresh failed: %o', error)
      })
    projectionTails.set(agent, current)
    void current.then(() => {
      if (projectionTails.get(agent) === current) projectionTails.delete(agent)
    })
  }

  const waitForProjections = async (agent: Agent): Promise<void> => {
    let projection: Promise<void> | undefined
    while ((projection = projectionTails.get(agent)) !== undefined) await projection
  }

  const stepIsOpen = (session: Session): boolean => {
    const known = openSteps.get(session)
    if (known !== undefined) return known
    let open = false
    for (const event of session.snapshotEvents()) {
      if (event.type === 'step/start') open = true
      else if (event.type === 'step/end' || event.type === 'turn/end') open = false
    }
    openSteps.set(session, open)
    return open
  }

  const projectTouch = (touch: ProjectionTouch): void => {
    const session = touch.agent.session
    if (!stepIsOpen(session)) {
      queueProjection(touch)
      return
    }
    const pending = stepTouches.get(session)
    if (pending === undefined) stepTouches.set(session, [touch])
    else pending.push(touch)
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start') {
      openSteps.set(session, true)
      return
    }
    if (event.type === 'turn/end') {
      openSteps.set(session, false)
      return
    }
    if (event.type !== 'step/end') return
    openSteps.set(session, false)
    const pending = stepTouches.get(session)
    if (pending === undefined) return
    stepTouches.delete(session)
    for (const touch of pending) queueProjection(touch)
  })

  ctx.on('agent/pre-step', async (
    { agent, messages, step, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    await waitForProjections(agent)
    const pending = agent.inbox.nextStep.filter(isWorkspaceContext)
    const desired = await compose(agent, signal, messages, pending)
    signal.throwIfAborted()
    // Drop workspace-instruction messages produced by OTHER providers (the
    // built-in dsh-agent-instructions row in each preset injects without a
    // `provider` marker). Our own injections carry `provider: instruction-scan`
    // and are folded below; removing the unmarked ones prevents duplicates.
    const decisionMessages = decision.kind === 'enter' ? decision.messages : []
    const cleanMessages = decisionMessages.filter((message: UserMessage) => (
      !isWorkspaceContext(message) || isOwnInjection(message)
    ))
    const decisionCleaned: PreStepDecision = decision.kind !== 'enter' || cleanMessages.length === decisionMessages.length
      ? decision
      : { ...decision, messages: cleanMessages }
    // An empty first entry owns a no-step turn; keep context pending instead
    // of turning it into a standalone request. Later entries may be tool continuations.
    if (decisionCleaned.kind === 'reject') {
      syncInbox(agent, messages, desired)
      return decisionCleaned
    }
    if (step === 1 && decisionCleaned.messages.length === 0) {
      syncInbox(agent, messages, desired)
      return decisionCleaned
    }
    // A proceeding step settles the pending context: it either enters below as
    // `desired`, or its payload is already covered by the batch, so nothing stays pending.
    for (const message of pending) agent.inbox.remove(message.id)
    if (desired === undefined || decisionCleaned.messages.some(message => sameContextPayload(message, desired))) {
      return decisionCleaned
    }
    // Fold the context right after the claimed batch, so the direct prompt
    // precedes it and the driver-appended runtime context follows it.
    const lastClaimedIndex = decisionCleaned.messages.findLastIndex(message => messages.includes(message))
    const entered = decisionCleaned.messages.toSpliced(lastClaimedIndex + 1, 0, desired)
    return { ...decisionCleaned, messages: entered }
  })

  ctx.on('tools/result', (exec: ToolExecution, result: ToolExecutionResult) => {
    const touches = executionTouches.get(exec.token) ?? []
    executionTouches.delete(exec.token)
    if (!result.isError && exec.agent !== undefined && !exec.signal.aborted) {
      const ownPath = filePathFromExecution(exec)
      if (ownPath !== undefined) {
        touches.push({ agent: exec.agent, path: ownPath, host: hostRef((exec as { host?: unknown }).host) })
      }
    }
    const parent = parentToken(exec.parent)
    if (parent !== undefined) {
      if (touches.length > 0) {
        const parentTouches = executionTouches.get(parent)
        if (parentTouches === undefined) executionTouches.set(parent, touches)
        else parentTouches.push(...touches)
      }
      return
    }
    for (const touch of touches) projectTouch(touch)
  })
}

/** Re-export the helpers used by the host entry, tests, and `pnpm smoke`. */
export {
  loadBaselineInstructionSet,
  scanDirectories,
  scanDisplayBase,
  userGlobalDisplayPath,
  normalizeConfig,
  buildScanDirectories,
  reconcileInstructionContext,
  baselineInstructionState,
  workspaceContextMessage,
}
export { expandHomePath, resolveDshHome, resolveAgentsHome } from './config.ts'
export { renderWorkspaceInstructionSet, renderInstructionChanges } from './render.ts'
export { instructionContentSha1, trimmedInstructionDigest } from './digest.ts'
export { discoverInstructionFiles, previewRoots } from './discovery.ts'
