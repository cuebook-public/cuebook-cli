import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { CliCatalog } from "./catalog.js"
import { type CliScope, isCliScope, resolveServerOrigin } from "./constants.js"
import { CliError } from "./errors.js"
import { isRecord } from "./utils.js"

export interface StoredUserSummary {
  id: string
  email: string
  handle: string | null
}

export interface StoredCredentialProfile {
  tokenKind: "oauth_session" | "pat"
  tokenId?: string
  tokenPrefix?: string
  accessToken: string
  refreshToken?: string
  grantedScopes: CliScope[]
  accessExpiresAt: string
  refreshExpiresAt?: string | null
  user?: StoredUserSummary
  updatedAt: string
}

interface CredentialsFileV2 {
  version: 2
  profiles: Record<string, StoredCredentialProfile>
}

export interface PendingDeviceAuth {
  deviceCode: string
  userCode: string
  verificationUrl: string
  verificationUrlComplete?: string
  expiresAt: string
  expiresAtMs: number
  intervalSeconds: number
  requestedScopes: CliScope[]
  previousAccessToken?: string
  createdAt: string
}

interface PendingAuthFileV1 {
  version: 1
  origins: Record<string, PendingDeviceAuth>
}

export interface CachedCatalogEntry {
  fetchedAtMs: number
  catalog: CliCatalog
  etag?: string
}

interface CatalogCacheFileV1 {
  version: 1
  origins: Record<string, CachedCatalogEntry>
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CUEBOOK_CONFIG_DIR?.trim()
  if (override) return override
  if (process.platform === "win32" && env.APPDATA) {
    return join(env.APPDATA, "Cuebook")
  }
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config")
  return join(base, "cuebook")
}

export function defaultCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir(env), "credentials.json")
}

export function defaultPendingAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir(env), "pending-auth.json")
}

export function defaultCatalogCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir(env), "catalog-cache.json")
}

export async function ensureSecureConfigDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") {
    await chmod(directory, 0o700)
  }
}

export async function writeAtomicSecureJson(filePath: string, payload: unknown): Promise<void> {
  const directory = dirname(filePath)
  await ensureSecureConfigDir(directory)
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const content = `${JSON.stringify(payload, null, 2)}\n`
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 })
    if (process.platform !== "win32") {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, filePath)
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600)
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function normalizeOriginBucketKey(serverUrl: string): string {
  return resolveServerOrigin(serverUrl, {})
}

function sanitizeStoredProfile(raw: unknown): StoredCredentialProfile | null {
  if (!isRecord(raw)) return null
  if (raw.tokenKind !== "oauth_session" && raw.tokenKind !== "pat") return null
  if (typeof raw.accessToken !== "string" || !raw.accessToken) return null
  if (typeof raw.accessExpiresAt !== "string" || !raw.accessExpiresAt) return null
  const grantedScopes = Array.isArray(raw.grantedScopes)
    ? raw.grantedScopes.filter((s): s is CliScope => typeof s === "string" && isCliScope(s))
    : []
  const user =
    isRecord(raw.user) && typeof raw.user.id === "string" && typeof raw.user.email === "string"
      ? {
          id: raw.user.id,
          email: raw.user.email,
          handle: typeof raw.user.handle === "string" ? raw.user.handle : null,
        }
      : undefined
  return {
    tokenKind: raw.tokenKind,
    ...(typeof raw.tokenId === "string" ? { tokenId: raw.tokenId } : {}),
    ...(typeof raw.tokenPrefix === "string" ? { tokenPrefix: raw.tokenPrefix } : {}),
    accessToken: raw.accessToken,
    ...(typeof raw.refreshToken === "string" ? { refreshToken: raw.refreshToken } : {}),
    grantedScopes,
    accessExpiresAt: raw.accessExpiresAt,
    ...(raw.refreshExpiresAt === null || typeof raw.refreshExpiresAt === "string"
      ? { refreshExpiresAt: raw.refreshExpiresAt }
      : {}),
    ...(user ? { user } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  }
}

export class ConfigStore {
  readonly configDir: string

  constructor(readonly path = defaultCredentialsPath()) {
    this.configDir = dirname(path)
  }

  async getProfile(serverOrigin: string): Promise<StoredCredentialProfile | null> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    const entry = state.profiles[key]
    return entry ? { ...entry, grantedScopes: [...entry.grantedScopes] } : null
  }

  async setProfile(
    serverOrigin: string,
    profile: Omit<StoredCredentialProfile, "updatedAt"> & { updatedAt?: string },
  ): Promise<StoredCredentialProfile> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    const saved: StoredCredentialProfile = {
      ...profile,
      grantedScopes: [...profile.grantedScopes],
      updatedAt: profile.updatedAt ?? new Date().toISOString(),
    }
    state.profiles[key] = saved
    await writeAtomicSecureJson(this.path, state)
    return { ...saved, grantedScopes: [...saved.grantedScopes] }
  }

  async deleteProfile(serverOrigin: string): Promise<boolean> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    if (!(key in state.profiles)) return false
    delete state.profiles[key]
    await writeAtomicSecureJson(this.path, state)
    return true
  }

  private async readState(): Promise<CredentialsFileV2> {
    let raw: string
    try {
      raw = await readFile(this.path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 2, profiles: {} }
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new CliError(`Malformed Cuebook credentials file: ${this.path}`, {
        code: "CORRUPT_CONFIG_FILE",
      })
    }

    if (!isRecord(parsed)) {
      throw new CliError(`Malformed Cuebook credentials file: ${this.path}`, {
        code: "CORRUPT_CONFIG_FILE",
      })
    }

    // Legacy v1 MCP OAuth config: smoothly upgrade as empty v2 state without throwing.
    if (parsed.version === 1) {
      return { version: 2, profiles: {} }
    }

    if (parsed.version !== 2 || !isRecord(parsed.profiles)) {
      throw new CliError(`Unsupported Cuebook credentials version in: ${this.path}`, {
        code: "UNSUPPORTED_CONFIG_VERSION",
      })
    }

    const profiles: Record<string, StoredCredentialProfile> = {}
    for (const [origin, value] of Object.entries(parsed.profiles)) {
      const sanitized = sanitizeStoredProfile(value)
      if (sanitized) profiles[origin] = sanitized
    }

    return { version: 2, profiles }
  }
}

export class PendingAuthStore {
  constructor(readonly path = defaultPendingAuthPath()) {}

  async getPending(serverOrigin: string): Promise<PendingDeviceAuth | null> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    const entry = state.origins[key]
    return entry ? { ...entry, requestedScopes: [...entry.requestedScopes] } : null
  }

  async setPending(serverOrigin: string, pending: PendingDeviceAuth): Promise<void> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    state.origins[key] = {
      ...pending,
      requestedScopes: [...pending.requestedScopes],
    }
    await writeAtomicSecureJson(this.path, state)
  }

  async deletePending(serverOrigin: string): Promise<boolean> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    if (!(key in state.origins)) return false
    delete state.origins[key]
    await writeAtomicSecureJson(this.path, state)
    return true
  }

  private async readState(): Promise<PendingAuthFileV1> {
    let raw: string
    try {
      raw = await readFile(this.path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, origins: {} }
      }
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { version: 1, origins: {} }
    }

    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.origins)) {
      return { version: 1, origins: {} }
    }

    const origins: Record<string, PendingDeviceAuth> = {}
    for (const [origin, value] of Object.entries(parsed.origins)) {
      if (
        isRecord(value) &&
        typeof value.deviceCode === "string" &&
        typeof value.userCode === "string" &&
        typeof value.verificationUrl === "string" &&
        typeof value.expiresAt === "string" &&
        typeof value.expiresAtMs === "number" &&
        typeof value.intervalSeconds === "number" &&
        Array.isArray(value.requestedScopes)
      ) {
        origins[origin] = {
          deviceCode: value.deviceCode,
          userCode: value.userCode,
          verificationUrl: value.verificationUrl,
          ...(typeof value.verificationUrlComplete === "string"
            ? { verificationUrlComplete: value.verificationUrlComplete }
            : {}),
          expiresAt: value.expiresAt,
          expiresAtMs: value.expiresAtMs,
          intervalSeconds: value.intervalSeconds,
          requestedScopes: value.requestedScopes.filter(
            (s): s is CliScope => typeof s === "string" && isCliScope(s),
          ),
          ...(typeof value.previousAccessToken === "string"
            ? { previousAccessToken: value.previousAccessToken }
            : {}),
          createdAt: typeof value.createdAt === "string" ? value.createdAt : value.expiresAt,
        }
      }
    }

    return { version: 1, origins }
  }
}

export class CatalogCacheStore {
  constructor(readonly path = defaultCatalogCachePath()) {}

  async getEntry(serverOrigin: string): Promise<CachedCatalogEntry | null> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    return state.origins[key] ?? null
  }

  async setEntry(
    serverOrigin: string,
    catalog: CliCatalog,
    fetchedAtMs = Date.now(),
    etag?: string,
  ): Promise<void> {
    const state = await this.readState()
    const key = normalizeOriginBucketKey(serverOrigin)
    state.origins[key] = {
      fetchedAtMs,
      catalog,
      ...(etag ? { etag } : {}),
    }
    await writeAtomicSecureJson(this.path, state)
  }

  private async readState(): Promise<CatalogCacheFileV1> {
    let raw: string
    try {
      raw = await readFile(this.path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, origins: {} }
      }
      throw error
    }

    try {
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.origins)) {
        return { version: 1, origins: {} }
      }
      const origins: Record<string, CachedCatalogEntry> = {}
      for (const [origin, value] of Object.entries(parsed.origins)) {
        if (
          isRecord(value) &&
          typeof value.fetchedAtMs === "number" &&
          isRecord(value.catalog) &&
          Array.isArray(value.catalog.methods)
        ) {
          origins[origin] = {
            fetchedAtMs: value.fetchedAtMs,
            catalog: value.catalog as unknown as CliCatalog,
            ...(typeof value.etag === "string" && value.etag ? { etag: value.etag } : {}),
          }
        }
      }
      return { version: 1, origins }
    } catch {
      return { version: 1, origins: {} }
    }
  }
}
