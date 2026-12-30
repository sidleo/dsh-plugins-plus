/**
 * session-file-copy-plus activator row — @sidleo3/dsh-plugins-plus/session-file-copy-plus
 *
 * Host half of the session-file-copy component, merged from the standalone
 * `@local/session-file-copy` plugin. The browser half only asks to copy a file:
 * - a file-link context menu supplies `{ sessionId, path }`;
 * - a delivered-file card supplies `{ sessionId, seq, index }`, read back from
 *   the session log here.
 * Both paths resolve to a Host absolute path verified by `workspaceFiles.stat()`
 * and then put a real file reference on the system clipboard. DSH 0.4 takes a
 * `WorkspaceLocation` (`{ path }`) there while DSH 0.3 takes a bare path string,
 * so the lookup probes the 0.4 shape and falls back for older Hosts.
 *
 * Only desktop platforms that can write a file-reference clipboard are
 * supported: macOS uses osascript («class furl»), Windows uses PowerShell's
 * SetFileDropList. The component is desktop-only by design: a remote browser
 * would otherwise write the Host machine's clipboard.
 *
 * @module @sidleo3/dsh-plugins-plus/session-file-copy-plus
 */

import { execFile } from 'node:child_process'
import { basename, join, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { pluginsPlusService } from '../../core/registry.ts'

const execFileAsync = promisify(execFile)

/** Component id, as the bundle patch and the configuration schema name it. */
export const COMPONENT_ID = 'session-file-copy-plus'

export const name = 'session-file-copy-plus'

/** Host route; the client half POSTs here. */
export const COPY_PATH = '/api/dsh-plugins-plus/session-file-copy/copy'
const MAX_BODY_BYTES = 8 * 1024
const COPY_TIMEOUT_MS = 5000

/**
 * Services this row needs. Declared through `inject` so the row only starts on
 * deployments that actually provide the desktop file surface.
 */
export const inject = ['connection', 'sessionQuery', 'workspaceFiles', 'desktopFiles']

/** Error carrying the HTTP status returned by the copy route. */
class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface CopyContext {
  connection: {
    fetch: {
      register(route: {
        path: string
        methods: string[]
        requestBody: string
        fetch: (request: Request) => Promise<Response>
      }): unknown
    }
  }
  desktopFiles: {
    hostDesktop(): { available: boolean }
  }
  sessionQuery: {
    readEvent(
      request: { sessionId: string; seq: number; before: number; after: number },
      signal: AbortSignal,
    ): Promise<{ target: { type?: string; data?: unknown } }>
  }
  workspaceFiles: {
    scopeOf(sessionId: string, signal: AbortSignal): Promise<unknown>
    /**
     * DSH 0.4 `stat` addresses a file by `WorkspaceLocation` (`{ path }`);
     * DSH 0.3 and earlier take the bare path string as the second argument.
     */
    stat(
      scope: unknown,
      location: { path: string } | string,
      signal: AbortSignal,
    ): Promise<{ absolutePath: string }>
  }
}

/** DSH 0.4 error codes for missing files and files on a non-local execution host. */
const FILE_NOT_FOUND_CODES = new Set([
  'workspace-file/not-found',
  'workspace-file/not-regular-file',
])
const PRESENTED_NOT_FOUND_CODES = new Set([
  'SESSION_QUERY_SESSION_NOT_FOUND',
  'SESSION_QUERY_EVENT_NOT_FOUND',
  'session/not-found',
])
const NOT_LOCAL_HOST_CODES = new Set([
  'workspace-file/host-not-authorized',
  'workspace-file/host-unavailable',
])

/** Read a string `code` from a DSH RemoteError/SessionQueryError-like object. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Whether an exception is an abort, including Node/DSH abort error shapes. */
function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { name?: unknown; code?: unknown }
  return record.name === 'AbortError' || record.code === 'ABORT_ERR' || record.code === 'FS_ABORTED'
}

/**
 * Whether a `stat` failure is a semantic DSH error that must NOT trigger the
 * 0.3 string-signature fallback. On 0.3 an object location fails inside path
 * handling with a plain TypeError/fs argument error, while 0.4 reports
 * structured `workspace-file/*`, `gateway/*`, `session/*` or `FS_*` codes.
 */
function isSemanticStatError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { isDSHRemoteError?: unknown }).isDSHRemoteError === true) return true
  const code = errorCodeOf(error)
  if (code === undefined) return false
  return code.startsWith('workspace-file/') || code.startsWith('gateway/')
    || code.startsWith('session/') || code.startsWith('FS_')
}

/** Match DSH's accepted absolute path syntax (POSIX, Windows drive, UNC). */
function isAbsoluteHostPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(path)
}

/** Check a request-supplied path: it must be absolute and free of NUL bytes. */
function requireAbsoluteHostPath(path: string): string {
  if (path.includes('\u0000') || !isAbsoluteHostPath(path)) throw new HttpError(400, 'Invalid file path.')
  return path
}

/** Resolve a relative legacy declaration against the Session's local root, if any. */
function localWorkspaceRoot(scope: unknown): string | undefined {
  if (typeof scope !== 'object' || scope === null) return undefined
  const record = scope as { roots?: unknown; workspaceRoot?: unknown }
  if (Array.isArray(record.roots)) {
    const localRoots = record.roots.filter(root => {
      if (typeof root !== 'object' || root === null) return false
      const entry = root as { host?: unknown; rootDir?: unknown }
      const host = entry.host
      return typeof host === 'object' && host !== null
        && (host as { kind?: unknown }).kind === 'local'
        && typeof entry.rootDir === 'string' && entry.rootDir.length > 0
    }) as Array<{ rootDir: string }>
    return localRoots.length === 1 ? localRoots[0].rootDir : undefined
  }
  // DSH 0.3's WorkspaceFileScope carries a plain `workspaceRoot` instead of roots.
  return typeof record.workspaceRoot === 'string' && record.workspaceRoot.length > 0
    ? record.workspaceRoot
    : undefined
}

/**
 * `workspaceFiles.stat` with the 0.4 WorkspaceLocation shape first, falling back
 * to the 0.3 bare-string signature only for non-semantic errors. Semantic DSH
 * errors (`workspace-file/*`, `gateway/*`, ...) and aborts never retry.
 */
async function statWorkspaceFile(
  ctx: CopyContext,
  scope: unknown,
  targetPath: string,
  signal: AbortSignal,
): Promise<{ absolutePath: string }> {
  signal.throwIfAborted()
  try {
    return await ctx.workspaceFiles.stat(scope, { path: targetPath }, signal)
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw error
    if (isSemanticStatError(error)) throw error
    return await ctx.workspaceFiles.stat(scope, targetPath, signal)
  }
}

/**
 * Handle one copy request: resolve the session file and write it to the
 * Host machine's clipboard.
 * @param ctx - the row's context providing the session/file services.
 * @param request - the authenticated fetch request.
 * @param signal - combined request and row-lifetime cancellation.
 */
async function handleCopy(ctx: CopyContext, request: Request, signal: AbortSignal): Promise<Response> {
  try {
    signal.throwIfAborted()
    const body = await readJson(request)
    const sessionId = stringValue(body.sessionId)
    if (sessionId === undefined) throw new HttpError(400, 'Invalid Session id.')

    // Like the built-in present.open, only a Host with a desktop may write the clipboard.
    if (!ctx.desktopFiles.hostDesktop().available) {
      throw new HttpError(409, 'Host desktop unavailable.')
    }

    const target = await resolveTargetPath(ctx, sessionId, body, signal)
    const scope = await ctx.workspaceFiles.scopeOf(sessionId, signal)
    if (scope === undefined) throw new HttpError(404, 'Session not found.')

    let targetPath = target.path
    if (targetPath.includes('\u0000')) throw new HttpError(400, 'Invalid file path.')
    if (!isAbsoluteHostPath(targetPath)) {
      if (!target.declared) throw new HttpError(400, 'Invalid file path.')
      // Legacy delivered-file declarations may be relative to the Session root.
      const root = localWorkspaceRoot(scope)
      if (root === undefined) throw new HttpError(409, 'File is not on the local Host desktop.')
      targetPath = resolvePath(root, targetPath)
    }

    // stat() verifies existence, that the target is a regular file, and yields
    // the Host absolute path in one step.
    const stat = await statWorkspaceFile(ctx, scope, targetPath, signal)
    signal.throwIfAborted()
    await copyFileReference(stat.absolutePath, signal)
    signal.throwIfAborted()

    return json({ ok: true, name: basename(stat.absolutePath) })
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return json({ ok: false, message: 'Request aborted.' }, 499)
    }
    if (error instanceof HttpError) {
      return json({ ok: false, message: error.message }, error.status)
    }
    // Internal service/exec errors may contain Host paths or command details;
    // only deliberately authored messages leave this route.
    const code = errorCodeOf(error)
    if (code !== undefined && PRESENTED_NOT_FOUND_CODES.has(code)) {
      return json({ ok: false, message: 'Presented file not found.' }, 404)
    }
    if (code !== undefined && FILE_NOT_FOUND_CODES.has(code)) {
      return json({ ok: false, message: 'File not found or not a regular file.' }, 404)
    }
    if (code !== undefined && NOT_LOCAL_HOST_CODES.has(code)) {
      return json({ ok: false, message: 'File is not on the local Host desktop.' }, 409)
    }
    if (code === 'gateway/bad-request') {
      return json({ ok: false, message: 'Invalid file path.' }, 400)
    }
    return json({ ok: false, message: 'Copy failed.' }, 500)
  }
}

/** Resolved target path plus whether it came from a declared present event. */
interface ResolvedTarget {
  readonly path: string
  /** True for a delivered-file declaration, which may be legacy-relative. */
  readonly declared: boolean
}

/**
 * Resolve the two UI coordinate shapes into a Session filesystem path.
 * @param ctx - the row's context.
 * @param sessionId - session the file belongs to.
 * @param body - parsed request body.
 * @param signal - abort signal from the request.
 */
async function resolveTargetPath(
  ctx: CopyContext,
  sessionId: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ResolvedTarget> {
  // File-link context menu: `path` is already resolved against the session filesystem,
  // and must be an absolute Host path.
  if (typeof body.path === 'string' && body.path.trim().length > 0) {
    return { path: requireAbsoluteHostPath(body.path), declared: false }
  }

  // Delivered-file button: read the declared path back from the present event.
  const seq = integerValue(body.seq)
  const index = integerValue(body.index)
  if (seq === undefined || index === undefined) {
    throw new HttpError(400, 'Invalid file coordinates.')
  }
  const read = await ctx.sessionQuery.readEvent({ sessionId, seq, before: 0, after: 0 }, signal)
  const event = read.target
  const files =
    event.type === 'deliverables/presented' && isPresentedData(event.data)
      ? (event.data as { files: unknown[] }).files
      : undefined
  const file = Array.isArray(files) ? files[index] : undefined
  if (!isPresentedFile(file)) throw new HttpError(404, 'Presented file not found.')
  const declared = (file as { path: string }).path
  if (declared.includes('\u0000')) throw new HttpError(400, 'Invalid file path.')
  return { path: declared, declared: true }
}

/** Request body size limit and JSON shape. */
async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body too large.')
  }
  let text = ''
  if (request.body !== null) {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {})
          throw new HttpError(413, 'Request body too large.')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    text = new TextDecoder().decode(merged)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON body.')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'Invalid request body.')
  }
  return value as Record<string, unknown>
}

/** DSH present event file declaration. */
export function isPresentedData(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { files?: unknown }).files)
  )
}

/** One declared file must carry a non-empty path. */
export function isPresentedFile(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { path?: unknown }).path === 'string' &&
    ((value as { path: string }).path).trim().length > 0
  )
}

/** Accept only non-empty strings. */
export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Accept only non-negative safe integers. */
export function integerValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Uniform JSON response. */
function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

/**
 * Put a Host absolute path on the clipboard as a file reference.
 * @param path - verified Host absolute path.
 * @param signal - request and row-lifetime cancellation; aborts the child process.
 */
async function copyFileReference(path: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (process.platform === 'darwin') {
    // Fixed script + argv path: quotes, newlines and CJK in the path can never
    // become AppleScript code.
    await execFileAsync(
      '/usr/bin/osascript',
      [
        '-e', 'on run argv',
        '-e', 'set the clipboard to POSIX file (item 1 of argv)',
        '-e', 'end run',
        '--', path,
      ],
      { timeout: COPY_TIMEOUT_MS, maxBuffer: 64 * 1024, signal },
    )
    return
  }
  if (process.platform === 'win32') {
    const powershell =
      process.env.SystemRoot === undefined
        ? 'powershell.exe'
        : join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$files = New-Object System.Collections.Specialized.StringCollection',
      '[void]$files.Add($env:DSH_SESSION_FILE_COPY_PATH)',
      '[System.Windows.Forms.Clipboard]::SetFileDropList($files)',
    ].join('; ')
    await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      timeout: COPY_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, DSH_SESSION_FILE_COPY_PATH: path },
      signal,
    })
    return
  }
  throw new HttpError(501, 'Copying a file is supported only on macOS and Windows.')
}

/**
 * Register the component and its authenticated copy route while this row is loaded.
 * @param ctx - the row's context with the injected file services.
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

  // Keep every in-flight copy (including its child process) under the row's
  // lifetime: unload aborts it and waits for the request to settle before the
  // fiber's services disappear.
  const lifetime = new AbortController()
  const pending = new Set<Promise<Response>>()
  const services = ctx as unknown as CopyContext
  services.connection.fetch.register({
    path: COPY_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => {
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      const task = handleCopy(services, request, signal)
      pending.add(task)
      void task.then(() => { pending.delete(task) }, () => { pending.delete(task) })
      return task
    },
  })
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([...pending])
  })
}
