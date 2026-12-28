/**
 * Web Push transport for notify-plus — no runtime dependency.
 *
 * VAPID (RFC 8292) signs a short-lived ES256 JWT for every push endpoint;
 * payloads are encrypted with the RFC 8291 / RFC 8188 `aes128gcm` scheme.
 * The VAPID key pair and the device subscriptions are persisted under
 * `$DSH_HOME/notify-plus/push.json` (mode 0600), because a subscription is
 * bound to the VAPID public key that created it.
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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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

type FetchLike = typeof fetch

let cached: PushState | undefined
let cachedFile: string | undefined

/** Persistence path for the VAPID keys and device subscriptions. */
export function pushStatePath(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured && configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'notify-plus', 'push.json')
}

function isVapidKeys(value: unknown): value is VapidKeys {
  if (!value || typeof value !== 'object') return false
  const keys = value as Record<string, unknown>
  if (typeof keys.publicKey !== 'string' || typeof keys.privateKey !== 'string') return false
  const publicKey = Buffer.from(keys.publicKey, 'base64url')
  const privateKey = Buffer.from(keys.privateKey, 'base64url')
  return publicKey.length === 65 && publicKey[0] === 0x04 && privateKey.length === 32
}

/**
 * Validate one browser PushSubscription (`toJSON()` shape). Endpoints must be
 * HTTPS and keys must be a P-256 uncompressed point plus a 16-byte auth secret.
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
  if (publicKey.length !== 65 || publicKey[0] !== 0x04 || authSecret.length !== 16) return undefined
  const record: PushSubscriptionRecord = { endpoint, keys: { p256dh, auth } }
  if (raw.expirationTime === null || typeof raw.expirationTime === 'number') {
    record.expirationTime = raw.expirationTime as number | null
  }
  return record
}

function parseState(text: string): PushState | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, any>
    if (!raw || typeof raw !== 'object' || !isVapidKeys(raw.vapid)) return undefined
    const subscriptions = Array.isArray(raw.subscriptions)
      ? raw.subscriptions
          .map(normalizeSubscription)
          .filter((item): item is PushSubscriptionRecord => item !== undefined)
          .slice(-MAX_SUBSCRIPTIONS)
      : []
    return { version: 1, vapid: raw.vapid, subscriptions }
  } catch {
    return undefined
  }
}

/** Read persisted state without creating a key pair (used when sending). */
export function readPushState(): PushState | undefined {
  const file = pushStatePath()
  if (cached !== undefined && cachedFile === file) return cached
  try {
    const parsed = parseState(readFileSync(file, 'utf8'))
    if (parsed === undefined) return undefined
    cached = parsed
    cachedFile = file
    return cached
  } catch {
    return undefined
  }
}

function writeState(file: string, state: PushState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/** Load the state, generating and persisting a VAPID key pair on first use. */
export function ensurePushState(): PushState {
  const existing = readPushState()
  if (existing !== undefined) return existing
  const file = pushStatePath()
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const next: PushState = {
    version: 1,
    vapid: {
      publicKey: ecdh.getPublicKey().toString('base64url'),
      privateKey: ecdh.getPrivateKey().toString('base64url'),
    },
    subscriptions: [],
  }
  writeState(file, next)
  cached = next
  cachedFile = file
  return next
}

/** Forget the in-memory cache; the next access re-reads the state file. */
export function resetPushStateCache(): void {
  cached = undefined
  cachedFile = undefined
}

/**
 * Store (or refresh) a device subscription and persist it.
 * @param input - untrusted subscription JSON.
 * @returns the stored record and the new count, or undefined for an invalid subscription.
 */
export function addPushSubscription(input: unknown): { subscription: PushSubscriptionRecord; count: number } | undefined {
  const subscription = normalizeSubscription(input)
  if (subscription === undefined) return undefined
  const state = ensurePushState()
  const subscriptions = state.subscriptions.filter(item => item.endpoint !== subscription.endpoint)
  subscriptions.push(subscription)
  const next: PushState = { ...state, subscriptions: subscriptions.slice(-MAX_SUBSCRIPTIONS) }
  const file = pushStatePath()
  writeState(file, next)
  cached = next
  cachedFile = file
  return { subscription, count: next.subscriptions.length }
}

/** Remove one subscription by endpoint; returns whether anything changed. */
export function removePushSubscription(endpoint: string): boolean {
  const state = readPushState()
  if (state === undefined) return false
  const subscriptions = state.subscriptions.filter(item => item.endpoint !== endpoint)
  if (subscriptions.length === state.subscriptions.length) return false
  const next: PushState = { ...state, subscriptions }
  const file = pushStatePath()
  writeState(file, next)
  cached = next
  cachedFile = file
  return true
}

/** Stored subscriptions without creating a key pair when none exist yet. */
export function listPushSubscriptions(): PushSubscriptionRecord[] {
  return readPushState()?.subscriptions ?? []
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
 */
export async function deliverPush(
  subscription: PushSubscriptionRecord,
  payload: PushPayload,
  vapid: VapidKeys,
  fetchImpl: FetchLike = fetch,
  now = Date.now(),
): Promise<PushResult> {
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
      signal: AbortSignal.timeout(10_000),
    })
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
  }
}

/**
 * Push a notification to every stored subscription. Expired subscriptions
 * (HTTP 404/410) are removed; other failures only log so one dead device
 * cannot block the rest. Never call this before checking there are any
 * subscriptions: readPushState is disk-only and does not generate VAPID keys.
 * @param payload - notification JSON for the Service Worker.
 * @param options - injectable fetch, logger, clock and skip list for tests;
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
  } = {},
): Promise<PushResult[]> {
  const state = readPushState()
  if (state === undefined || state.subscriptions.length === 0) return []
  const results: PushResult[] = []
  for (const subscription of [...state.subscriptions]) {
    if (options.skipEndpoints?.has(subscription.endpoint)) continue
    const result = await deliverPush(subscription, payload, state.vapid, options.fetchImpl ?? fetch, options.now)
    results.push(result)
    if (!result.ok) {
      options.log?.(
        `notify-plus: Web Push 发送失败（${result.status ?? result.error ?? 'unknown'}）`,
      )
    }
    if (result.remove) {
      try {
        removePushSubscription(subscription.endpoint)
      } catch (error) {
        options.log?.(
          `notify-plus: 清理失效推送订阅失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }
  return results
}
