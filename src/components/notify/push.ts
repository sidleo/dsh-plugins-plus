/**
 * Web Push transport for notify-plus — no runtime dependency.
 *
 * VAPID (RFC 8292) signs a short-lived ES256 JWT for every push endpoint;
 * payloads are encrypted with the RFC 8291 / RFC 8188 `aes128gcm` scheme.
 * The VAPID key pair and the device subscriptions are persisted under
 * `$DSH_HOME/notify-plus/push.json` (mode 0600), because a subscription is
 * bound to the VAPID public key that created it.
 *
 * State is read from disk on every access (no module-level cache): the Host
 * may reload this row, the file may be rotated by another DSH process sharing
 * `$DSH_HOME`, and a stale in-memory snapshot must never overwrite a newer
 * file. Mutations take an exclusive lock file, re-read the current state under
 * that lock, and only then write atomically (temp file + rename).
 *
 * A corrupt or VAPID-mismatched state file is never silently replaced: the
 * original is renamed to a timestamped `.bak` next to it (0600 preserved) and
 * the caller's warning callback is told about it; valid subscriptions that
 * were still parseable are carried over into the regenerated state.
 *
 * A subscription only reaches a real device when a Service Worker registered
 * on the same origin receives the `push` event and calls `showNotification`.
 * iOS 16.4+ requires the site to be added to the Home Screen; Android Chrome
 * works too. The page-side WebSocket notification stays the desktop fallback.
 *
 * @module @sidleo3/dsh-plugins-plus/notify-plus/push
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface PushSubscriptionKeys {
  p256dh: string
  auth: string
}

export interface PushSubscriptionRecord {
  endpoint: string
  expirationTime?: number | null
  keys: PushSubscriptionKeys
}

export interface VapidKeys {
  publicKey: string
  privateKey: string
}

export interface PushState {
  version: 1
  vapid: VapidKeys
  subscriptions: PushSubscriptionRecord[]
}

export interface PushPayload {
  id: string
  title: string
  subtitle?: string
  body: string
  sessionId?: string
}

export interface PushResult {
  endpoint: string
  ok: boolean
  status?: number
  remove?: boolean
  error?: string
}

/** VAPID contact claim: a URL the push service can use to reach the sender. */
const VAPID_SUBJECT = 'https://github.com/sidleo/dsh-plugins-plus'
/** Lifetime of the VAPID JWT (RFC 8292 requires at most 24 hours). */
const VAPID_TTL_SECONDS = 12 * 60 * 60
/** How long a push service may keep an undelivered message. */
const PUSH_TTL_SECONDS = 24 * 60 * 60
/** Push services accept at most 4096 bytes; keep a single small record. */
const MAX_RECORD_BYTES = 4096
/** A browser can register several installations; keep stale ones bounded. */
const MAX_SUBSCRIPTIONS = 20
/** Per-request timeout for one push service call. */
const PUSH_REQUEST_TIMEOUT_MS = 5000
/** Bound concurrent push requests so one slow service cannot block the rest. */
const PUSH_CONCURRENCY = 4
/** How long a mutation waits for the cross-process state lock. */
const STATE_LOCK_TIMEOUT_MS = 2000
/** A lock older than this is considered abandoned by a crashed process. */
const STATE_LOCK_STALE_MS = 10_000

type FetchLike = typeof fetch

/** Persistence path for the VAPID keys and device subscriptions. */
export function pushStatePath(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured && configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'notify-plus', 'push.json')
}

/** Whether a P-256 uncompressed point (0x04 || X || Y) lies on the curve. */
function isValidP256Point(publicKey: Buffer): boolean {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) return false
  try {
    const ecdh = createECDH('prime256v1')
    const scalar = Buffer.alloc(32)
    scalar[31] = 1
    ecdh.setPrivateKey(scalar)
    ecdh.computeSecret(publicKey)
    return true
  } catch {
    return false
  }
}

/** Validate that the stored public/private VAPID pair is a matching P-256 pair. */
function isVapidKeys(value: unknown): value is VapidKeys {
  if (!value || typeof value !== 'object') return false
  const keys = value as Record<string, unknown>
  if (typeof keys.publicKey !== 'string' || typeof keys.privateKey !== 'string') return false
  if (!/^[A-Za-z0-9_-]+$/.test(keys.publicKey) || !/^[A-Za-z0-9_-]+$/.test(keys.privateKey)) return false
  const publicKey = Buffer.from(keys.publicKey, 'base64url')
  const privateKey = Buffer.from(keys.privateKey, 'base64url')
  if (publicKey.length !== 65 || publicKey[0] !== 0x04 || privateKey.length !== 32) return false
  try {
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(privateKey)
    const derived = ecdh.getPublicKey()
    return derived.length === publicKey.length && derived.equals(publicKey)
  } catch {
    return false
  }
}

/**
 * Validate one browser PushSubscription (`toJSON()` shape). Endpoints must be
 * HTTPS and keys must be a P-256 uncompressed point on the curve plus a
 * 16-byte auth secret.
 * @param input - untrusted subscription JSON from the browser.
 * @returns a clean record, or undefined when the shape is invalid.
 */
export function normalizeSubscription(input: unknown): PushSubscriptionRecord | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, any>
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : ''
  if (endpoint.length === 0 || endpoint.length > 2048) return undefined
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0) return undefined
  const keys = raw.keys
  if (!keys || typeof keys !== 'object') return undefined
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh : ''
  const auth = typeof keys.auth === 'string' ? keys.auth : ''
  if (!/^[A-Za-z0-9_-]+=*$/.test(p256dh) || !/^[A-Za-z0-9_-]+=*$/.test(auth)) return undefined
  const publicKey = Buffer.from(p256dh, 'base64url')
  const authSecret = Buffer.from(auth, 'base64url')
  if (authSecret.length !== 16 || !isValidP256Point(publicKey)) return undefined
  const record: PushSubscriptionRecord = { endpoint, keys: { p256dh, auth } }
  if (raw.expirationTime === null || typeof raw.expirationTime === 'number') {
    record.expirationTime = raw.expirationTime as number | null
  }
  return record
}

interface ParsedState {
  state?: PushState
  /** Why a present file was rejected; absent when the file simply did not exist. */
  reason?: string
  /** Subscriptions that were structurally valid even though the state was not. */
  subscriptions: PushSubscriptionRecord[]
}

function parseState(text: string): ParsedState {
  let raw: Record<string, any>
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { reason: '根节点不是对象', subscriptions: [] }
    }
    raw = parsed as Record<string, any>
  } catch {
    return { reason: '不是有效 JSON', subscriptions: [] }
  }
  const subscriptions = Array.isArray(raw.subscriptions)
    ? raw.subscriptions
        .map(normalizeSubscription)
        .filter((item): item is PushSubscriptionRecord => item !== undefined)
        .slice(-MAX_SUBSCRIPTIONS)
    : []
  if (!isVapidKeys(raw.vapid)) {
    const reason = raw.vapid === undefined ? '缺少 VAPID 密钥' : 'VAPID 密钥无效或公私钥不匹配'
    return { reason, subscriptions }
  }
  return {
    state: {
      version: 1,
      vapid: { publicKey: raw.vapid.publicKey, privateKey: raw.vapid.privateKey },
      subscriptions,
    },
    subscriptions,
  }
}

interface LoadedState {
  state?: PushState
  missing: boolean
  reason?: string
  subscriptions: PushSubscriptionRecord[]
}

function readStateFromDisk(file: string, onWarn?: (message: string) => void): LoadedState {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { missing: true, subscriptions: [] }
    const message = error instanceof Error ? error.message : String(error)
    onWarn?.(`notify-plus: 读取推送状态失败（${message}）`)
    return { missing: false, reason: `读取失败：${message}`, subscriptions: [] }
  }
  const parsed = parseState(text)
  if (parsed.state !== undefined) return { state: parsed.state, missing: false, subscriptions: parsed.subscriptions }
  const reason = parsed.reason ?? '状态无效'
  onWarn?.(`notify-plus: 推送状态文件无效（${reason}）`)
  return { missing: false, reason, subscriptions: parsed.subscriptions }
}

/** Read persisted state without creating a key pair (used when sending). */
export function readPushState(onWarn?: (message: string) => void): PushState | undefined {
  return readStateFromDisk(pushStatePath(), onWarn).state
}

function writeState(file: string, state: PushState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // Temp file was not created or is already gone.
    }
    throw error
  }
}

function sleepSync(ms: number): void {
  const wait = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(wait, 0, 0, ms)
}

/** Serialize state mutations across processes sharing one DSH_HOME. */
function withStateLock<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const lock = `${file}.lock`
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      closeSync(fd)
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw error
      try {
        const info = statSync(lock)
        if (Date.now() - info.mtimeMs > STATE_LOCK_STALE_MS) {
          unlinkSync(lock)
          continue
        }
      } catch {
        // The lock disappeared or is unreadable; retry below.
      }
      if (Date.now() >= deadline) {
        throw new Error(`推送状态文件被另一个进程占用：${lock}`)
      }
      sleepSync(10)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      // Lock was already removed.
    }
  }
}

function backupInvalidState(file: string, onWarn?: (message: string) => void): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let backup = `${file}.corrupt-${stamp}-${process.pid}.bak`
  let counter = 0
  while (existsSync(backup)) {
    counter += 1
    backup = `${file}.corrupt-${stamp}-${process.pid}-${counter}.bak`
  }
  renameSync(file, backup)
  onWarn?.(`notify-plus: 已备份无效的推送状态到 ${backup}`)
  return backup
}

function createVapidState(subscriptions: PushSubscriptionRecord[]): PushState {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    version: 1,
    vapid: {
      publicKey: ecdh.getPublicKey().toString('base64url'),
      privateKey: ecdh.getPrivateKey().toString('base64url'),
    },
    subscriptions: subscriptions.slice(-MAX_SUBSCRIPTIONS),
  }
}

/** Read the state under the lock, repairing a missing/invalid file safely. */
function readOrRepairLocked(file: string, onWarn?: (message: string) => void): PushState {
  const loaded = readStateFromDisk(file, onWarn)
  if (loaded.state !== undefined) return loaded.state
  // An unreadable file (permission error) must not be replaced blindly.
  if (!loaded.missing && loaded.reason?.startsWith('读取失败')) {
    throw new Error(loaded.reason)
  }
  if (!loaded.missing) backupInvalidState(file, onWarn)
  // Keep subscriptions that could still be parsed from a VAPID-invalid file;
  // a corrupt JSON file has none, but its bytes remain in the backup above.
  const next = createVapidState(loaded.missing ? [] : loaded.subscriptions)
  writeState(file, next)
  return next
}

/** Load the state, generating and persisting a VAPID key pair on first use. */
export function ensurePushState(onWarn?: (message: string) => void): PushState {
  const file = pushStatePath()
  return withStateLock(file, () => readOrRepairLocked(file, onWarn))
}

/**
 * Compatibility no-op: push state is no longer cached in module memory, so
 * every read already sees the current file. Kept for callers/tests that reset
 * state between temporary DSH_HOME switches.
 */
export function resetPushStateCache(): void {
  // Intentionally empty.
}

/**
 * Store (or refresh) a device subscription and persist it. The state is
 * re-read under the cross-process lock so concurrent Hosts cannot lose each
 * other's subscriptions with an old snapshot.
 * @param input - untrusted subscription JSON.
 * @param onWarn - optional warning sink for state repair diagnostics.
 * @returns the stored record and the new count, or undefined for an invalid subscription.
 */
export function addPushSubscription(
  input: unknown,
  onWarn?: (message: string) => void,
): { subscription: PushSubscriptionRecord; count: number } | undefined {
  const subscription = normalizeSubscription(input)
  if (subscription === undefined) return undefined
  const file = pushStatePath()
  return withStateLock(file, () => {
    const state = readOrRepairLocked(file, onWarn)
    const subscriptions = state.subscriptions.filter(item => item.endpoint !== subscription.endpoint)
    subscriptions.push(subscription)
    const next: PushState = { ...state, subscriptions: subscriptions.slice(-MAX_SUBSCRIPTIONS) }
    writeState(file, next)
    return { subscription, count: next.subscriptions.length }
  })
}

/** Remove one subscription by endpoint; returns whether anything changed. */
export function removePushSubscription(endpoint: string, onWarn?: (message: string) => void): boolean {
  const file = pushStatePath()
  return withStateLock(file, () => {
    const loaded = readStateFromDisk(file, onWarn)
    const state = loaded.state
    if (state === undefined) return false
    const subscriptions = state.subscriptions.filter(item => item.endpoint !== endpoint)
    if (subscriptions.length === state.subscriptions.length) return false
    writeState(file, { ...state, subscriptions })
    return true
  })
}

/** Stored subscriptions without creating a key pair when none exist yet. */
export function listPushSubscriptions(onWarn?: (message: string) => void): PushSubscriptionRecord[] {
  return readPushState(onWarn)?.subscriptions ?? []
}

/**
 * Encrypt one Web Push payload per RFC 8291 / RFC 8188 (`aes128gcm`).
 * `options` fixes the ephemeral key and salt for the RFC test vector only.
 * @param plaintext - UTF-8 payload (the push service must not see it in clear).
 * @param subscription - user-agent public key and auth secret.
 * @param options - test-only fixed ephemeral private key and salt.
 * @returns the request body: header (salt, rs, keyid) followed by ciphertext.
 */
export function encryptPushPayload(
  plaintext: string | Buffer,
  subscription: PushSubscriptionRecord,
  options: { asPrivateKey?: string; salt?: Buffer } = {},
): Buffer {
  const uaPublic = Buffer.from(subscription.keys.p256dh, 'base64url')
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url')
  const ecdh = createECDH('prime256v1')
  if (options.asPrivateKey !== undefined) ecdh.setPrivateKey(Buffer.from(options.asPrivateKey, 'base64url'))
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic])
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32))
  const salt = options.salt ?? randomBytes(16)
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16),
  )
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12),
  )
  // RFC 8291 §4: exactly one record, ending with the 0x02 padding delimiter.
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])])
  if (data.length + 16 + 21 + asPublic.length > MAX_RECORD_BYTES) {
    throw new Error('推送内容超过 4096 字节上限。')
  }
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(MAX_RECORD_BYTES, 16)
  header[20] = asPublic.length
  return Buffer.concat([header, asPublic, ciphertext])
}

/**
 * Build the VAPID (`Authorization: vapid t=…, k=…`) header for one endpoint.
 * @param endpoint - push subscription endpoint (its origin is the JWT `aud`).
 * @param vapid - persisted VAPID key pair.
 * @param now - current time in milliseconds (tests can pin it).
 */
export function vapidHeaders(endpoint: string, vapid: VapidKeys, now = Date.now()): Record<string, string> {
  const url = new URL(endpoint)
  const encode = (value: string | Buffer): string => Buffer.from(value).toString('base64url')
  const header = encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const payload = encode(
    JSON.stringify({
      aud: url.origin,
      exp: Math.floor(now / 1000) + VAPID_TTL_SECONDS,
      sub: VAPID_SUBJECT,
    }),
  )
  const input = `${header}.${payload}`
  const publicKey = Buffer.from(vapid.publicKey, 'base64url')
  const privateKey = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: publicKey.subarray(1, 33).toString('base64url'),
      y: publicKey.subarray(33, 65).toString('base64url'),
      d: vapid.privateKey,
    },
    format: 'jwk',
  })
  const signature = sign('sha256', Buffer.from(input, 'ascii'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  })
  return { Authorization: `vapid t=${input}.${encode(signature)}, k=${vapid.publicKey}` }
}

/**
 * Send one encrypted notification to one subscription.
 * @param subscription - target device subscription.
 * @param payload - JSON payload read by the Service Worker `push` handler.
 * @param vapid - VAPID keys that created the subscription.
 * @param fetchImpl - injectable fetch (tests).
 * @param now - current time in milliseconds (tests).
 * @param signal - optional cancellation from the owning notification row.
 */
export async function deliverPush(
  subscription: PushSubscriptionRecord,
  payload: PushPayload,
  vapid: VapidKeys,
  fetchImpl: FetchLike = fetch,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<PushResult> {
  if (signal?.aborted) {
    return { endpoint: subscription.endpoint, ok: false, error: 'aborted' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const body = encryptPushPayload(JSON.stringify(payload), subscription)
    const response = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        ...vapidHeaders(subscription.endpoint, vapid, now),
        TTL: String(PUSH_TTL_SECONDS),
        Urgency: 'high',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
      },
      body: new Uint8Array(body),
      signal: controller.signal,
    })
    // Release the response body even when only its status was needed.
    try {
      await response.body?.cancel()
    } catch {
      // Already consumed or cancellation unsupported in a test double.
    }
    return {
      endpoint: subscription.endpoint,
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      remove: response.status === 404 || response.status === 410,
    }
  } catch (error) {
    return {
      endpoint: subscription.endpoint,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Push a notification to every stored subscription. Expired subscriptions
 * (HTTP 404/410) are removed; other failures only log so one dead device
 * cannot block the rest. Never call this before checking there are any
 * subscriptions: readPushState is disk-only and does not generate VAPID keys.
 * Requests run concurrently (bounded) so one slow push service delays only its
 * own device; the owning row's abort signal cancels outstanding requests.
 * @param payload - notification JSON for the Service Worker.
 * @param options - injectable fetch, logger, clock, cancellation and skip list for tests;
 *   `skipEndpoints` drops devices whose foreground page already shows the session.
 * @returns one result per subscription attempted.
 */
export async function sendPushToAll(
  payload: PushPayload,
  options: {
    fetchImpl?: FetchLike
    log?: (message: string) => void
    now?: number
    skipEndpoints?: ReadonlySet<string>
    signal?: AbortSignal
  } = {},
): Promise<PushResult[]> {
  const state = readPushState(options.log)
  if (state === undefined || state.subscriptions.length === 0) return []
  const targets = [...state.subscriptions].filter(item => !options.skipEndpoints?.has(item.endpoint))
  if (targets.length === 0) return []
  const results: Array<PushResult | undefined> = new Array(targets.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) return
      const index = next
      next += 1
      if (index >= targets.length) return
      const subscription = targets[index]
      const result = await deliverPush(
        subscription,
        payload,
        state.vapid,
        options.fetchImpl ?? fetch,
        options.now,
        options.signal,
      )
      results[index] = result
      if (!result.ok) {
        options.log?.(
          `notify-plus: Web Push 发送失败（${result.status ?? result.error ?? 'unknown'}）`,
        )
      }
      if (result.remove) {
        try {
          removePushSubscription(subscription.endpoint, options.log)
        } catch (error) {
          options.log?.(
            `notify-plus: 清理失效推送订阅失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }
  const workers = Array.from(
    { length: Math.min(PUSH_CONCURRENCY, targets.length) },
    () => worker(),
  )
  await Promise.all(workers)
  return results.filter((item): item is PushResult => item !== undefined)
}
