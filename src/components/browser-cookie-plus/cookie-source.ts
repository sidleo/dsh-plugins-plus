// Chrome/Edge cookie data source: browser/profile discovery, read-only cookie
// DB copies, macOS decryption, filtering, CDP conversion and summaries.
//
// Security red lines:
// - this module writes no logs;
// - error messages never include a cookie name or value;
// - the real browser database is only read (copied to a temp dir first).
//
// macOS decryption:
//   encrypted_value = 'v10' + AES-128-CBC(PKCS#7(sha256(host_key) || value))
//   key = PBKDF2-HMAC-SHA1(keychain password, 'saltysalt', 1003, 16), IV = 16 × 0x20.

import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args?: readonly string[],
  options?: Record<string, unknown>,
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>

const PLATFORM = process.platform
const IS_DARWIN = PLATFORM === 'darwin'
const HOME = os.homedir()

// Chrome/Edge timestamps: microseconds since 1601-01-01.
const CHROME_EPOCH_OFFSET_SECONDS = 11644473600
const MICROS_PER_SECOND = 1e6

// CDP Network.CookieParam.value limit is 4096 bytes; oversize cookies are skipped and counted.
const MAX_COOKIE_VALUE_BYTES = 4096

// macOS Safe Storage derivation parameters (measured Chrome 152 / Edge).
const KEYCHAIN_SALT = 'saltysalt'
const KEYCHAIN_ITERATIONS = 1003
const KEYCHAIN_KEY_LENGTH = 16
const AES_IV = Buffer.alloc(16, 0x20)
const ENCRYPTED_PREFIX_V10 = 'v10'

const SUPPORTED_PLATFORM_NOTE =
  'cookie 解密目前仅支持 macOS（Chrome/Edge Safe Storage，v10 + AES-128-CBC）'

// Windows Chrome/Edge user data root.
const WINDOWS_LOCAL_APP_DATA =
  typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA
    ? process.env.LOCALAPPDATA
    : path.join(HOME, 'AppData', 'Local')

/** Supported browsers; order is the `browser: 'auto'` priority (Edge, then Chrome). */
export interface BrowserMeta {
  id: 'edge' | 'chrome'
  name: string
  keychainService: string
  darwinDataDir: string
  winDataDir: string
  linuxDataDir: string
}

export const BROWSERS: readonly BrowserMeta[] = [
  {
    id: 'edge',
    name: 'Microsoft Edge',
    keychainService: 'Microsoft Edge Safe Storage',
    darwinDataDir: path.join(HOME, 'Library', 'Application Support', 'Microsoft Edge'),
    winDataDir: path.join(WINDOWS_LOCAL_APP_DATA, 'Microsoft', 'Edge', 'User Data'),
    linuxDataDir: path.join(HOME, '.config', 'microsoft-edge'),
  },
  {
    id: 'chrome',
    name: 'Google Chrome',
    keychainService: 'Chrome Safe Storage',
    darwinDataDir: path.join(HOME, 'Library', 'Application Support', 'Google', 'Chrome'),
    winDataDir: path.join(WINDOWS_LOCAL_APP_DATA, 'Google', 'Chrome', 'User Data'),
    linuxDataDir: path.join(HOME, '.config', 'google-chrome'),
  },
]

/** One decrypted cookie record. */
export interface CookieRecord {
  hostKey: string
  name: string
  value: string
  path: string
  expiresUtc: string
  expiresUnix: number
  secure: boolean
  httpOnly: boolean
  sameSite: 'Unspecified' | 'Strict' | 'Lax' | 'None'
  isPersistent: boolean
  topFrameSiteKey: string
  hasCrossSiteAncestor: boolean
  sourceScheme: number
}

/** One CDP `Network.CookieParam`. */
export interface CdpCookie {
  name: string
  value: string
  secure: boolean
  httpOnly: boolean
  url?: string
  domain?: string
  path?: string
  sameSite?: string
  expires?: number
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean }
}

export interface BrowserProfile {
  id: string
  name: string
  cookieCount: number
}

export interface BrowserCatalogEntry {
  id: string
  name: string
  installed: boolean
  dataDir: string
  keychainService: string
  keychainAvailable: boolean
  profiles: BrowserProfile[]
}

export interface CookieSummary {
  count: number
  domainCount: number
  httpOnly: number
  secure: number
  session: number
  topDomains: { domain: string; count: number }[]
}

export interface ReadCookiesResult {
  browser: string
  profile: string
  profileName: string
  cookies: CookieRecord[]
  skipped: { reason: string; count: number }[]
  durationMs: number
}

interface SqliteStatement {
  all(): any[]
  get(): any
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase
}

// TTLs for the component-owned keychain caches. Keychain existence is probed
// rarely; the derived AES key (never the plaintext password) is cached briefly
// and cleared on failure/unload so a rotated Safe Storage secret is picked up.
const KEYCHAIN_EXISTS_TTL_MS = 60_000
const KEYCHAIN_KEY_TTL_MS = 5 * 60_000

interface KeychainExistsEntry {
  available: boolean
  at: number
}

interface KeychainKeyEntry {
  key: Promise<Buffer>
  at: number
}

interface CookieSourceCache {
  keychainExists: Map<string, KeychainExistsEntry>
  keychainKeys: Map<string, KeychainKeyEntry>
  sqliteModule: Promise<SqliteModule> | null
}

/** Component-owned cookie source runtime; dispose clears all process caches. */
export interface CookieSourceRuntime {
  listBrowserCatalog(opts?: { includeCounts?: boolean }): Promise<BrowserCatalogEntry[]>
  readCookies(opts?: ReadCookiesOptions): Promise<ReadCookiesResult>
  dispose(): void
}

export function createCookieSourceRuntime(): CookieSourceRuntime {
  const cache: CookieSourceCache = {
    keychainExists: new Map(),
    keychainKeys: new Map(),
    sqliteModule: null,
  }
  return {
    listBrowserCatalog: opts => listBrowserCatalogWith(cache, opts),
    readCookies: opts => readCookiesWith(cache, opts),
    dispose() {
      cache.keychainExists.clear()
      cache.keychainKeys.clear()
      cache.sqliteModule = null
    },
  }
}

function browserDataDirForPlatform(browser: BrowserMeta): string {
  if (PLATFORM === 'darwin') return browser.darwinDataDir
  if (PLATFORM === 'win32') return browser.winDataDir
  return browser.linuxDataDir
}

function findBrowserById(id: string): BrowserMeta | null {
  return BROWSERS.find(browser => browser.id === id) || null
}

function asString(value: unknown): string {
  return value == null ? '' : String(value)
}

function toInteger(value: unknown, fallback = 0): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback
}

function bumpCounter(counters: Map<string, number>, reason: string): void {
  counters.set(reason, (counters.get(reason) || 0) + 1)
}

async function fileExists(target: string): Promise<boolean> {
  if (!target) return false
  try {
    const stat = await fs.stat(target)
    return stat.isFile()
  } catch {
    return false
  }
}

async function directoryExists(target: string): Promise<boolean> {
  if (!target) return false
  try {
    const stat = await fs.stat(target)
    return stat.isDirectory()
  } catch {
    return false
  }
}

async function readJsonFile(target: string): Promise<any> {
  try {
    return JSON.parse(await fs.readFile(target, 'utf8'))
  } catch {
    return null
  }
}

/** Read `profile.info_cache` (directory name → display name) from `<dataDir>/Local State`. */
async function readProfileInfoCache(dataDir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (!dataDir) return result
  const localState = await readJsonFile(path.join(dataDir, 'Local State'))
  const infoCache = localState && localState.profile && localState.profile.info_cache
  if (!infoCache || typeof infoCache !== 'object' || Array.isArray(infoCache)) return result
  for (const [dirName, info] of Object.entries(infoCache)) {
    if (typeof dirName !== 'string' || !dirName) continue
    const displayName =
      info && typeof (info as { name?: unknown }).name === 'string' && (info as { name: string }).name.trim()
        ? (info as { name: string }).name.trim()
        : dirName
    result.set(dirName, displayName)
  }
  return result
}

/** Cookie DB path inside a profile (`Cookies`, or `Network/Cookies` in newer versions). */
async function findCookieDbFile(profilePath: string): Promise<string | null> {
  const candidates = [path.join(profilePath, 'Cookies'), path.join(profilePath, 'Network', 'Cookies')]
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate
  }
  return null
}

/**
 * List profiles under one browser data directory: `Local State` first, then a
 * directory scan for folders that hold a cookie DB. `Default` comes first.
 */
async function listProfiles(dataDir: string): Promise<{ id: string; name: string }[]> {
  const profiles: { id: string; name: string }[] = []
  const seen = new Set<string>()

  const infoCache = await readProfileInfoCache(dataDir)
  for (const [id, name] of infoCache.entries()) {
    if (!(await directoryExists(path.join(dataDir, id)))) continue
    seen.add(id)
    profiles.push({ id, name })
  }

  let entries: { isDirectory(): boolean; name: string }[] = []
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const discovered: { id: string; name: string }[] = []
  await Promise.all(
    entries
      .filter(entry => entry.isDirectory() && !seen.has(entry.name))
      .map(async entry => {
        const dbPath = await findCookieDbFile(path.join(dataDir, entry.name))
        if (dbPath) discovered.push({ id: entry.name, name: entry.name })
      }),
  )
  discovered.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  profiles.push(...discovered)

  const defaultIndex = profiles.findIndex(profile => profile.id === 'Default')
  if (defaultIndex > 0) profiles.unshift(profiles.splice(defaultIndex, 1)[0])
  return profiles
}

/**
 * Copy `Cookies` / `Cookies-wal` / `Cookies-shm` to a temp dir so we do not
 * fight a running browser for locks.
 */
async function copyCookieDbToTemp(
  dbPath: string,
  includeWal = true,
): Promise<{ tmpDir: string; dest: string }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-'))
  const dest = path.join(tmpDir, 'Cookies')
  try {
    await fs.copyFile(dbPath, dest)
    if (includeWal) {
      for (const suffix of ['-wal', '-shm']) {
        try {
          await fs.copyFile(dbPath + suffix, dest + suffix)
        } catch {
          // A browser that is not running usually has neither file.
        }
      }
    }
    return { tmpDir, dest }
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function loadSqlite(cache: CookieSourceCache): Promise<SqliteModule> {
  if (!cache.sqliteModule) {
    // Keep the specifier in a variable: Node 22.19+ provides node:sqlite, while
    // older @types/node may not declare the module.
    const specifier = 'node:sqlite'
    const promise = import(specifier) as Promise<SqliteModule>
    cache.sqliteModule = promise
    // A failed import must not be cached forever; the next read retries.
    promise.catch(() => {
      if (cache.sqliteModule === promise) cache.sqliteModule = null
    })
  }
  return cache.sqliteModule
}

/**
 * Run a read-only query against a temp copy; if the WAL copy is inconsistent,
 * retry with only the main database file.
 */
async function withCookiesDbCopy<T>(
  dbPath: string,
  work: (db: SqliteDatabase) => T | Promise<T>,
  cache: CookieSourceCache,
): Promise<T> {
  const { DatabaseSync } = await loadSqlite(cache)
  let lastError: unknown = null
  for (const includeWal of [true, false]) {
    let tmpDir: string | null = null
    try {
      const copy = await copyCookieDbToTemp(dbPath, includeWal)
      tmpDir = copy.tmpDir
      const db = new DatabaseSync(copy.dest)
      try {
        return await work(db)
      } finally {
        try {
          db.close()
        } catch {
          // Close failure does not affect the result.
        }
      }
    } catch (error) {
      lastError = error
    } finally {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  const detail = lastError instanceof Error ? lastError.message : 'unknown error'
  throw new Error(`读取 cookie 数据库失败：${dbPath}（${detail}）`)
}

// Only these columns are needed; older databases may lack some, so column
// existence is checked and SQL fallbacks are used.
const COOKIE_DB_FIELDS: { name: string; fallback: string; castText?: boolean }[] = [
  { name: 'host_key', fallback: "''" },
  { name: 'name', fallback: "''" },
  { name: 'value', fallback: "''" },
  { name: 'encrypted_value', fallback: 'NULL' },
  { name: 'path', fallback: "''" },
  { name: 'expires_utc', fallback: "'0'", castText: true },
  { name: 'is_secure', fallback: '0' },
  { name: 'is_httponly', fallback: '0' },
  { name: 'has_expires', fallback: '1' },
  { name: 'is_persistent', fallback: '1' },
  { name: 'samesite', fallback: '-1' },
  { name: 'source_scheme', fallback: '2' },
  { name: 'top_frame_site_key', fallback: "''" },
  { name: 'has_cross_site_ancestor', fallback: '0' },
]

// expires_utc exceeds JS safe integers: CAST AS TEXT is required.
function buildCookieSelectSql(db: SqliteDatabase): string {
  let columns: any[] = []
  try {
    columns = db.prepare('PRAGMA table_info(cookies)').all()
  } catch {
    columns = []
  }
  if (!columns.length) throw new Error('不是 Chrome/Edge 的 cookie 数据库（缺少 cookies 表）')
  const available = new Set(columns.map(column => asString(column.name)))
  const selects = COOKIE_DB_FIELDS.map(field => {
    if (!available.has(field.name)) return `${field.fallback} AS ${field.name}`
    return field.castText ? `CAST(${field.name} AS TEXT) AS ${field.name}` : field.name
  })
  return `SELECT ${selects.join(', ')} FROM cookies`
}

async function readCookieRows(dbPath: string, cache: CookieSourceCache): Promise<any[]> {
  return withCookiesDbCopy(dbPath, db => db.prepare(buildCookieSelectSql(db)).all(), cache)
}

/** Cookie count for one profile; tolerate a busy/broken DB by returning 0. */
async function countCookiesSafe(dbPath: string, cache: CookieSourceCache): Promise<number> {
  try {
    return await withCookiesDbCopy(dbPath, db => {
      const row = db.prepare('SELECT count(*) AS count FROM cookies').get()
      return toInteger(row && row.count, 0)
    }, cache)
  } catch {
    return 0
  }
}

/**
 * Whether the keychain item exists. Attribute-only query (no `-w`), so it never
 * triggers a keychain permission prompt. The actual password read is in
 * {@link readKeychainPassword}.
 */
async function isKeychainItemAvailable(service: string, cache: CookieSourceCache): Promise<boolean> {
  if (!IS_DARWIN || !service) return false
  const now = Date.now()
  const cached = cache.keychainExists.get(service)
  if (cached && now - cached.at < KEYCHAIN_EXISTS_TTL_MS) return cached.available
  let available = false
  try {
    await execFileAsync('/usr/bin/security', ['find-generic-password', '-s', service], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    })
    available = true
  } catch {
    available = false
  }
  cache.keychainExists.set(service, { available, at: Date.now() })
  return available
}

/**
 * Read and derive the macOS Safe Storage AES key from the keychain. Only the
 * derived key is cached (component-owned, TTL-bounded); the plaintext password
 * never outlives the derivation step and is never logged or transmitted.
 */
function readKeychainKey(service: string, cache: CookieSourceCache): Promise<Buffer> {
  const cached = cache.keychainKeys.get(service)
  if (cached && Date.now() - cached.at < KEYCHAIN_KEY_TTL_MS) return cached.key
  cache.keychainKeys.delete(service)
  if (!IS_DARWIN) {
    return Promise.reject(new Error(SUPPORTED_PLATFORM_NOTE))
  }
  const promise = execFileAsync('/usr/bin/security', ['find-generic-password', '-w', '-s', service], {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 256 * 1024,
  })
    .then(({ stdout }) => {
      const password = asString(stdout).trim()
      if (!password) throw new Error(`钥匙串条目 “${service}” 的密码为空`)
      return deriveKey(password)
    })
    .catch((error: unknown) => {
      if (cache.keychainKeys.get(service)?.key === promise) cache.keychainKeys.delete(service)
      const details = error as { code?: string; stderr?: unknown; message?: string }
      const detail =
        details && details.code === 'ETIMEDOUT'
          ? '请求超时（可能需要在系统钥匙串弹窗中允许访问）'
          : asString(details?.stderr || details?.message || '未知错误').trim()
      throw new Error(`无法从 macOS 钥匙串读取 “${service}” 的密码：${detail}`)
    })
  cache.keychainKeys.set(service, { key: promise, at: Date.now() })
  return promise
}

function deriveKey(password: string): Buffer {
  return crypto.pbkdf2Sync(
    Buffer.from(asString(password), 'utf8'),
    KEYCHAIN_SALT,
    KEYCHAIN_ITERATIONS,
    KEYCHAIN_KEY_LENGTH,
    'sha1',
  )
}

function printableVersion(version: string): string {
  return /^[\x20-\x7e]{1,3}$/.test(version) ? version : `0x${Buffer.from(version).toString('hex')}`
}

/** Decrypt one macOS Chrome/Edge `encrypted_value`. */
function decryptCookieValue(
  encryptedValue: unknown,
  hostKey: string,
  key: Buffer,
): { ok: true; value: Buffer } | { ok: false; reason: string } {
  const blob = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue as any)
  if (blob.length < 4) return { ok: false, reason: 'undecryptable' }
  const version = blob.subarray(0, 3).toString('latin1')
  if (version !== ENCRYPTED_PREFIX_V10) {
    return { ok: false, reason: `unknown-version:${printableVersion(version)}` }
  }
  let plaintext: Buffer
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, AES_IV)
    decipher.setAutoPadding(false)
    plaintext = Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()])
  } catch {
    return { ok: false, reason: 'undecryptable' }
  }
  const padLength = plaintext.length ? plaintext[plaintext.length - 1] : 0
  if (!padLength || padLength > 16 || padLength > plaintext.length) {
    return { ok: false, reason: 'undecryptable' }
  }
  for (let index = plaintext.length - padLength; index < plaintext.length; index += 1) {
    if (plaintext[index] !== padLength) return { ok: false, reason: 'undecryptable' }
  }
  const payload = plaintext.subarray(0, plaintext.length - padLength)
  if (payload.length < 32) return { ok: false, reason: 'undecryptable' }
  const expectedHash = crypto.createHash('sha256').update(hostKey, 'utf8').digest()
  if (!crypto.timingSafeEqual(payload.subarray(0, 32), expectedHash)) {
    return { ok: false, reason: 'bad-host-hash' }
  }
  return { ok: true, value: payload.subarray(32) }
}

/** cookies.samesite column: -1 Unspecified / 0 None / 1 Lax / 2 Strict. */
function sameSiteName(rawValue: unknown): CookieRecord['sameSite'] {
  switch (toInteger(rawValue, -1)) {
    case 0:
      return 'None'
    case 1:
      return 'Lax'
    case 2:
      return 'Strict'
    default:
      return 'Unspecified'
  }
}

function normalizeProfileId(rawValue: unknown): string {
  const profileId = typeof rawValue === 'string' ? rawValue.trim() : ''
  if (!profileId) return 'Default'
  if (profileId === '.' || profileId === '..' || /[\\/\0]/.test(profileId)) {
    throw new Error(`profile 名不合法：${profileId}`)
  }
  return profileId
}

async function resolveBrowser(requestedId: string | undefined, dataDirOverride?: string): Promise<BrowserMeta> {
  const requested = typeof requestedId === 'string' && requestedId ? requestedId : 'auto'
  if (requested !== 'auto') {
    const browser = findBrowserById(requested)
    if (!browser) {
      throw new Error(
        `未知浏览器：${requested}（可选：${BROWSERS.map(item => item.id).join(' / ')} / auto）`,
      )
    }
    return browser
  }
  // auto: prefer Edge, then Chrome; a test dataDir override needs no install probe.
  if (typeof dataDirOverride === 'string' && dataDirOverride) return BROWSERS[0]
  for (const browser of BROWSERS) {
    if (await directoryExists(browserDataDirForPlatform(browser))) return browser
  }
  throw new Error('未找到已安装的 Microsoft Edge 或 Google Chrome')
}

/**
 * Browser/profile directory discovery.
 * @param opts - includeCounts=false skips cookie counting (default true)
 */
async function listBrowserCatalogWith(
  cache: CookieSourceCache,
  opts: { includeCounts?: boolean } = {},
): Promise<BrowserCatalogEntry[]> {
  const includeCounts = !opts || opts.includeCounts !== false
  const catalog: BrowserCatalogEntry[] = []
  for (const browser of BROWSERS) {
    const dataDir = browserDataDirForPlatform(browser)
    const installed = await directoryExists(dataDir)
    const profiles = installed ? await listProfiles(dataDir) : []
    const withCounts = await Promise.all(
      profiles.map(async profile => {
        let cookieCount = 0
        if (includeCounts) {
          const dbPath = await findCookieDbFile(path.join(dataDir, profile.id))
          if (dbPath) cookieCount = await countCookiesSafe(dbPath, cache)
        }
        return { id: profile.id, name: profile.name, cookieCount }
      }),
    )
    catalog.push({
      id: browser.id,
      name: browser.name,
      installed,
      dataDir,
      keychainService: browser.keychainService,
      keychainAvailable: await isKeychainItemAvailable(browser.keychainService, cache),
      profiles: withCounts,
    })
  }
  return catalog
}

/** Stateless convenience wrapper; the component uses an owned runtime instead. */
export async function listBrowserCatalog(
  opts: { includeCounts?: boolean } = {},
): Promise<BrowserCatalogEntry[]> {
  return createCookieSourceRuntime().listBrowserCatalog(opts)
}

export interface ReadCookiesOptions {
  browserId?: string
  profileId?: string
  browser?: string
  profile?: string
  /** Internal/test override of the browser data directory. */
  dataDir?: string
  /** Internal/test keychain password override. */
  password?: string
}

/**
 * Read and decrypt one browser profile's cookies (macOS).
 */
async function readCookiesWith(
  cache: CookieSourceCache,
  opts: ReadCookiesOptions = {},
): Promise<ReadCookiesResult> {
  const startedAt = Date.now()
  if (!IS_DARWIN) throw new Error(`${SUPPORTED_PLATFORM_NOTE}（当前平台：${PLATFORM}）`)

  const requestedBrowser =
    typeof opts.browserId === 'string' && opts.browserId
      ? opts.browserId
      : typeof opts.browser === 'string' && opts.browser
        ? opts.browser
        : 'auto'
  const browser = await resolveBrowser(requestedBrowser, opts.dataDir)
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir
      ? path.resolve(opts.dataDir)
      : browserDataDirForPlatform(browser)
  const rawProfileId = opts.profileId ?? opts.profile ?? ''
  const profileId = normalizeProfileId(typeof rawProfileId === 'string' ? rawProfileId : '')
  const dbPath = await findCookieDbFile(path.join(dataDir, profileId))
  if (!dbPath) {
    throw new Error(
      `未找到 ${browser.name} 的 cookie 数据库（profile: ${profileId}，目录: ${dataDir}）`,
    )
  }

  const key =
    typeof opts.password === 'string' && opts.password
      ? deriveKey(opts.password)
      : await readKeychainKey(browser.keychainService, cache)

  const infoCache = await readProfileInfoCache(dataDir)
  const profileName = infoCache.get(profileId) || profileId

  const rows = await readCookieRows(dbPath, cache)
  const cookies: CookieRecord[] = []
  const skippedCounters = new Map<string, number>()
  const nowUnix = Math.floor(Date.now() / 1000)
  let badHostHash = false

  for (const row of rows) {
    const hostKey = asString(row.host_key)
    const name = asString(row.name)
    const pathValue = asString(row.path)
    const encryptedValue = row.encrypted_value

    // encrypted_value first; some old databases put plaintext in value.
    const encryptedBuffer =
      encryptedValue == null
        ? null
        : Buffer.isBuffer(encryptedValue)
          ? encryptedValue
          : Buffer.from(encryptedValue)
    let value: string
    if (encryptedBuffer && encryptedBuffer.length > 0) {
      const decrypted = decryptCookieValue(encryptedBuffer, hostKey, key)
      if (!decrypted.ok) {
        if (decrypted.reason === 'bad-host-hash') badHostHash = true
        bumpCounter(skippedCounters, decrypted.reason)
        continue
      }
      if (decrypted.value.length > MAX_COOKIE_VALUE_BYTES) {
        bumpCounter(skippedCounters, 'too-large')
        continue
      }
      value = decrypted.value.toString('utf8')
    } else {
      value = asString(row.value)
      if (Buffer.byteLength(value, 'utf8') > MAX_COOKIE_VALUE_BYTES) {
        bumpCounter(skippedCounters, 'too-large')
        continue
      }
    }

    const expiresUtcText = asString(row.expires_utc) || '0'
    const hasExpires = toInteger(row.has_expires, 1) !== 0
    const expiresUtcNumber = Number(expiresUtcText)
    let expiresUnix = -1
    if (hasExpires && Number.isFinite(expiresUtcNumber) && expiresUtcNumber > 0) {
      const computed = Math.floor(expiresUtcNumber / MICROS_PER_SECOND - CHROME_EPOCH_OFFSET_SECONDS)
      // <=0 is a session cookie (contract: expiresUnix <= 0).
      expiresUnix = computed > 0 ? computed : -1
    }
    if (expiresUnix > 0 && expiresUnix < nowUnix) {
      bumpCounter(skippedCounters, 'expired')
      continue
    }

    cookies.push({
      hostKey,
      name,
      value,
      path: pathValue,
      expiresUtc: expiresUtcText,
      expiresUnix,
      secure: toInteger(row.is_secure, 0) !== 0,
      httpOnly: toInteger(row.is_httponly, 0) !== 0,
      sameSite: sameSiteName(row.samesite),
      isPersistent: toInteger(row.is_persistent, 1) !== 0,
      topFrameSiteKey: asString(row.top_frame_site_key),
      hasCrossSiteAncestor: toInteger(row.has_cross_site_ancestor, 0) !== 0,
      sourceScheme: toInteger(row.source_scheme, 2),
    })
  }

  // A stale cached Safe Storage key fails every cookie with bad-host-hash;
  // drop it so the next refresh re-reads the keychain instead of staying broken.
  if (badHostHash && !(typeof opts.password === 'string' && opts.password)) {
    cache.keychainKeys.delete(browser.keychainService)
  }

  return {
    browser: browser.id,
    profile: profileId,
    profileName,
    cookies,
    skipped: [...skippedCounters.entries()].map(([reason, count]) => ({ reason, count })),
    durationMs: Date.now() - startedAt,
  }
}

/** Stateless convenience wrapper; the component uses an owned runtime instead. */
export async function readCookies(opts: ReadCookiesOptions = {}): Promise<ReadCookiesResult> {
  return createCookieSourceRuntime().readCookies(opts)
}

function normalizeAllowDomains(domains: unknown): string[] {
  if (!Array.isArray(domains)) return []
  const normalized: string[] = []
  for (const item of domains) {
    if (typeof item !== 'string') continue
    const base = item
      .trim()
      .toLowerCase()
      .replace(/^\.+/, '')
      .replace(/\.+$/, '')
    if (base) normalized.push(base)
  }
  return normalized
}

function matchesAllowedDomains(hostKey: string, allowedDomains: string[]): boolean {
  const host = asString(hostKey).toLowerCase().replace(/^\.+/, '')
  if (!host) return false
  return allowedDomains.some(base => host === base || host.endsWith(`.${base}`))
}

/** Filter cookies by the configured scope and session-cookie switch. */
export function filterCookies(
  cookies: CookieRecord[],
  settings: { scope?: 'all' | 'allowlist'; domains?: readonly string[]; includeSessionCookies?: boolean } = {},
): CookieRecord[] {
  const list = Array.isArray(cookies) ? cookies : []
  const scope = settings && settings.scope === 'allowlist' ? 'allowlist' : 'all'
  const includeSession = !(settings && settings.includeSessionCookies === false)
  const allowedDomains = scope === 'allowlist' ? normalizeAllowDomains(settings && settings.domains) : []
  return list.filter(cookie => {
    if (!cookie || typeof cookie !== 'object') return false
    if (!includeSession && !(Number(cookie.expiresUnix) > 0)) return false
    if (scope === 'allowlist') return matchesAllowedDomains(cookie.hostKey, allowedDomains)
    return true
  })
}

/**
 * CookieRecord → CDP Network.CookieParam.
 * - host-only cookies (hostKey without a leading '.') use `url`; domain cookies use `domain` + `path`;
 * - sameSite is emitted only when not Unspecified; expires only when expiresUnix > 0;
 * - a non-empty topFrameSiteKey emits `partitionKey`.
 */
export function toCdpCookie(record: CookieRecord): CdpCookie | null {
  if (!record || typeof record !== 'object') return null
  const name = asString(record.name)
  const hostKey = asString(record.hostKey)
  if (!name || !hostKey) return null

  const value = asString(record.value)
  const cookiePath = asString(record.path) || '/'
  const secure = record.secure === true
  const httpOnly = record.httpOnly === true
  const cookie: CdpCookie = { name, value, secure, httpOnly }

  if (hostKey.startsWith('.')) {
    cookie.domain = hostKey
    cookie.path = cookiePath
  } else {
    cookie.url = `${secure ? 'https' : 'http'}://${hostKey}${cookiePath}`
  }

  if (record.sameSite && record.sameSite !== 'Unspecified') cookie.sameSite = record.sameSite
  const expiresUnix = Number(record.expiresUnix)
  if (Number.isFinite(expiresUnix) && expiresUnix > 0) cookie.expires = Math.floor(expiresUnix)
  if (record.topFrameSiteKey) {
    cookie.partitionKey = {
      topLevelSite: record.topFrameSiteKey,
      hasCrossSiteAncestor: Boolean(record.hasCrossSiteAncestor),
    }
  }
  return cookie
}

/** Cookie summary: count, domain count, HttpOnly/Secure/session counts, top domains. */
export function summarize(cookies: CookieRecord[], options: { top?: number } = {}): CookieSummary {
  const list = Array.isArray(cookies) ? cookies : []
  const topOption = Number(options && options.top)
  const top = Number.isFinite(topOption) ? Math.max(0, Math.floor(topOption)) : 20

  const domainCounts = new Map<string, number>()
  let httpOnly = 0
  let secure = 0
  let session = 0

  for (const cookie of list) {
    if (!cookie || typeof cookie !== 'object') continue
    if (cookie.httpOnly) httpOnly += 1
    if (cookie.secure) secure += 1
    if (!(Number(cookie.expiresUnix) > 0)) session += 1
    const domain = asString(cookie.hostKey)
    domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1)
  }

  const topDomains = [...domainCounts.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0))
    .slice(0, top)

  return { count: list.length, domainCount: domainCounts.size, httpOnly, secure, session, topDomains }
}
