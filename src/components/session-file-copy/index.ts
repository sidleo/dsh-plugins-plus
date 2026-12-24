/**
 * session-file-copy-plus activator row — @sidleo3/dsh-plugins-plus/session-file-copy-plus
 *
 * Host half of the session-file-copy component, merged from the standalone
 * `@local/session-file-copy` plugin. The browser half only asks to copy a file:
 * - a file-link context menu supplies `{ sessionId, path }`;
 * - a delivered-file card supplies `{ sessionId, seq, index }`, read back from
 *   the session log here.
 * Both paths resolve to a Host absolute path verified by `workspaceFiles.stat()`
 * and then put a real file reference on the system clipboard.
 *
 * Only desktop platforms that can write a file-reference clipboard are
 * supported: macOS uses osascript («class furl»), Windows uses PowerShell's
 * SetFileDropList. The component is desktop-only by design: a remote browser
 * would otherwise write the Host machine's clipboard.
 *
 * @module @sidleo3/dsh-plugins-plus/session-file-copy-plus
 */

import { execFile } from 'node:child_process'
import { basename, join } from 'node:path'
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
    stat(scope: unknown, path: string, signal: AbortSignal): Promise<{ absolutePath: string }>
  }
}

/**
 * Handle one copy request: resolve the session file and write it to the
 * Host machine's clipboard.
 * @param ctx - the row's context providing the session/file services.
 * @param request - the authenticated fetch request.
 */
async function handleCopy(ctx: CopyContext, request: Request): Promise<Response> {
  try {
    const body = await readJson(request)
    const sessionId = stringValue(body.sessionId)
    if (sessionId === undefined) throw new HttpError(400, 'Invalid Session id.')

    // Like the built-in present.open, only a Host with a desktop may write the clipboard.
    if (!ctx.desktopFiles.hostDesktop().available) {
      throw new HttpError(409, 'Host desktop unavailable.')
    }

    const targetPath = await resolveTargetPath(ctx, sessionId, body, request.signal)
    const scope = await ctx.workspaceFiles.scopeOf(sessionId, request.signal)
    if (scope === undefined) throw new HttpError(404, 'Session not found.')

    // stat() verifies existence, that the target is a regular file, and yields
    // the Host absolute path in one step.
    let stat: { absolutePath: string }
    try {
      stat = await ctx.workspaceFiles.stat(scope, targetPath, request.signal)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(404, 'File not found or not a regular file.')
    }
    await copyFileReference(stat.absolutePath)

    return json({ ok: true, name: basename(stat.absolutePath) })
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    return json(
      // Internal service/exec errors may contain Host paths or command
      // details; only deliberately authored HttpError messages are returned.
      { ok: false, message: error instanceof HttpError ? error.message : 'Copy failed.' },
      status,
    )
  }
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
): Promise<string> {
  // File-link context menu: `path` is already resolved against the session filesystem.
  if (typeof body.path === 'string' && body.path.trim().length > 0) return body.path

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
  return (file as { path: string }).path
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
 */
async function copyFileReference(path: string): Promise<void> {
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
      { timeout: COPY_TIMEOUT_MS, maxBuffer: 64 * 1024 },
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

  const services = ctx as unknown as CopyContext
  services.connection.fetch.register({
    path: COPY_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => handleCopy(services, request),
  })
}
