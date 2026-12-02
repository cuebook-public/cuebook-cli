import type { FetchLike } from "./catalog.js"
import type { ConfigStore, StoredCredentialProfile } from "./config-store.js"
import {
  ACCESS_TOKEN_REFRESH_LEAD_MS,
  assertTrustedAuthOrigin,
  CLIENT_LABEL,
  type CliScope,
  isCliScope,
  REFRESH_TIMEOUT_MS,
} from "./constants.js"
import {
  authRequiredError,
  CliError,
  type CredentialSourceKind,
  mapApiErrorResponse,
} from "./errors.js"
import { acquireRefreshLock, type RefreshLockOptions } from "./refresh-lock.js"
import { withTransientRetry } from "./retry.js"
import { isRecord } from "./utils.js"

export interface ResolvedAuthToken {
  accessToken: string
  source: CredentialSourceKind
  profile?: StoredCredentialProfile
}

export interface ResolveAuthTokenOptions {
  serverOrigin: string
  store: ConfigStore
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  now?: () => number
  lockOptions?: RefreshLockOptions
}

export async function parseJsonBodySafe(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return { rawText: text }
  }
}

export async function resolveValidAccessToken(
  options: ResolveAuthTokenOptions,
): Promise<ResolvedAuthToken> {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  assertTrustedAuthOrigin(options.serverOrigin, env)

  const envToken = env.CUEBOOK_ACCESS_TOKEN?.trim()
  if (envToken) {
    return { accessToken: envToken, source: "env" }
  }

  const profile = await options.store.getProfile(options.serverOrigin)
  if (!profile) {
    throw authRequiredError()
  }

  if (profile.tokenKind === "pat") {
    const expiresMs = Date.parse(profile.accessExpiresAt)
    if (Number.isFinite(expiresMs) && expiresMs <= now()) {
      throw authRequiredError(
        "Stored Cuebook Personal Access Token has expired.",
        "ACCESS_TOKEN_EXPIRED",
        `Issue a new PAT at ${options.serverOrigin}/cli/auth or run: cbk auth login`,
      )
    }
    return { accessToken: profile.accessToken, source: "file", profile }
  }

  if (profile.refreshExpiresAt) {
    const refreshExpiresMs = Date.parse(profile.refreshExpiresAt)
    if (Number.isFinite(refreshExpiresMs) && refreshExpiresMs <= now()) {
      throw authRequiredError(
        "Cuebook CLI session has expired.",
        "CLI_AUTH_REQUIRED",
        "Run: cbk auth login",
      )
    }
  }

  const accessExpiresMs = Date.parse(profile.accessExpiresAt)
  if (Number.isFinite(accessExpiresMs) && accessExpiresMs - now() >= ACCESS_TOKEN_REFRESH_LEAD_MS) {
    return { accessToken: profile.accessToken, source: "file", profile }
  }

  // Single-flight pre-refresh under file lock with mandatory Double-Checked re-read.
  const lock = await acquireRefreshLock(options.store.configDir, options.serverOrigin, {
    ...options.lockOptions,
    now,
  })

  try {
    const reloaded = await options.store.getProfile(options.serverOrigin)
    if (!reloaded) {
      throw authRequiredError()
    }

    if (reloaded.tokenKind === "pat") {
      return { accessToken: reloaded.accessToken, source: "file", profile: reloaded }
    }

    const reloadedAccessExpiresMs = Date.parse(reloaded.accessExpiresAt)
    if (
      Number.isFinite(reloadedAccessExpiresMs) &&
      reloadedAccessExpiresMs - now() >= ACCESS_TOKEN_REFRESH_LEAD_MS
    ) {
      return { accessToken: reloaded.accessToken, source: "file", profile: reloaded }
    }

    const sentRefreshToken = reloaded.refreshToken
    if (!sentRefreshToken?.startsWith("cbk_rt_")) {
      throw authRequiredError(
        "Missing valid refresh token in local credentials.",
        "CLI_AUTH_REQUIRED",
        "Run: cbk auth login",
      )
    }

    const refreshUrl = new URL("/api/v1/cli/auth/refresh", options.serverOrigin).toString()
    let response: Response
    try {
      response = await fetchImpl(refreshUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": CLIENT_LABEL,
        },
        body: JSON.stringify({ refreshToken: sentRefreshToken }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      })
    } catch (error) {
      throw new CliError(
        `Token refresh request failed: ${error instanceof Error ? error.message : String(error)}`,
        { code: "NETWORK_ERROR" },
      )
    }

    const body = await parseJsonBodySafe(response)

    if (response.status === 409) {
      const errReason =
        isRecord(body) && isRecord(body.error) && typeof body.error.reason === "string"
          ? body.error.reason
          : undefined
      if (errReason === "REFRESH_CONCURRENT_RETRY") {
        const disk = await options.store.getProfile(options.serverOrigin)
        if (disk?.refreshToken && disk.refreshToken !== sentRefreshToken) {
          return { accessToken: disk.accessToken, source: "file", profile: disk }
        }
        throw authRequiredError(
          "Concurrent token refresh did not advance local refresh token; please sign in again.",
          "REFRESH_CONCURRENT_RETRY",
          "Run: cbk auth login",
        )
      }
    }

    if (!response.ok) {
      if (response.status === 401) {
        await options.store.deleteProfile(options.serverOrigin).catch(() => undefined)
      }
      throw mapApiErrorResponse(response.status, body, {
        serverOrigin: options.serverOrigin,
        credentialSource: "file",
        action: "POST /api/v1/cli/auth/refresh",
      })
    }

    if (
      !isRecord(body) ||
      typeof body.accessToken !== "string" ||
      typeof body.refreshToken !== "string" ||
      typeof body.accessExpiresInSeconds !== "number"
    ) {
      throw new CliError("Cuebook refresh endpoint returned an invalid response payload.", {
        code: "INVALID_REFRESH_RESPONSE",
      })
    }

    const grantedScopes = Array.isArray(body.grantedScopes)
      ? body.grantedScopes.filter((s): s is CliScope => typeof s === "string" && isCliScope(s))
      : reloaded.grantedScopes

    const localAccessExpiresAt = new Date(now() + body.accessExpiresInSeconds * 1000).toISOString()

    const updated = await options.store.setProfile(options.serverOrigin, {
      tokenKind: "oauth_session",
      ...(typeof body.tokenId === "string"
        ? { tokenId: body.tokenId }
        : reloaded.tokenId
          ? { tokenId: reloaded.tokenId }
          : {}),
      ...(typeof body.tokenPrefix === "string"
        ? { tokenPrefix: body.tokenPrefix }
        : reloaded.tokenPrefix
          ? { tokenPrefix: reloaded.tokenPrefix }
          : {}),
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      grantedScopes,
      accessExpiresAt: localAccessExpiresAt,
      refreshExpiresAt:
        typeof body.refreshExpiresAt === "string"
          ? body.refreshExpiresAt
          : (reloaded.refreshExpiresAt ?? null),
      ...(reloaded.user ? { user: reloaded.user } : {}),
    })

    return { accessToken: updated.accessToken, source: "file", profile: updated }
  } finally {
    await lock.release()
  }
}

export interface AuthenticatedRequestOptions {
  serverOrigin: string
  method: "GET" | "POST" | "DELETE"
  pathWithQuery: string
  body?: unknown
  allowRetry: boolean
  actionLabel: string
  store: ConfigStore
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  now?: () => number
  timeoutMs?: number
  lockOptions?: RefreshLockOptions
}

export async function performAuthenticatedJsonRequest(
  options: AuthenticatedRequestOptions,
): Promise<{ body: unknown; credentialSource: CredentialSourceKind }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 20_000

  const auth = await resolveValidAccessToken({
    serverOrigin: options.serverOrigin,
    store: options.store,
    env: options.env,
    fetchImpl,
    now: options.now,
    lockOptions: options.lockOptions,
  })

  const targetUrl = new URL(options.pathWithQuery, options.serverOrigin)
  if (targetUrl.origin !== options.serverOrigin) {
    throw new CliError("Cross-origin request path is forbidden.", {
      code: "CROSS_ORIGIN_PATH_FORBIDDEN",
    })
  }

  const executeOnce = async (): Promise<unknown> => {
    let response: Response
    try {
      response = await fetchImpl(targetUrl.toString(), {
        method: options.method,
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          Accept: "application/json",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
          "User-Agent": CLIENT_LABEL,
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      if (options.allowRetry) throw error
      throw new CliError(
        `Request failed (${options.actionLabel}): ${error instanceof Error ? error.message : String(error)}`,
        { code: "NETWORK_ERROR" },
      )
    }

    const parsed = await parseJsonBodySafe(response)
    if (!response.ok) {
      throw mapApiErrorResponse(response.status, parsed, {
        serverOrigin: options.serverOrigin,
        credentialSource: auth.source,
        action: options.actionLabel,
      })
    }
    return parsed
  }

  // Strict idempotency guard: non-read operations NEVER retry under any error!
  if (!options.allowRetry) {
    const result = await executeOnce()
    return { body: result, credentialSource: auth.source }
  }

  try {
    const result = await withTransientRetry(executeOnce)
    return { body: result, credentialSource: auth.source }
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(
      `Request failed (${options.actionLabel}): ${error instanceof Error ? error.message : String(error)}`,
      { code: "NETWORK_ERROR" },
    )
  }
}
