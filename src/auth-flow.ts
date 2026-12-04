import { openUrlInBrowser } from "./browser.js"
import type { FetchLike } from "./catalog.js"
import type { ConfigStore, PendingAuthStore } from "./config-store.js"
import {
  assertTrustedAuthOrigin,
  CLI_SCOPES,
  CLIENT_LABEL,
  type CliScope,
  filterValidCliScopes,
  isCliScope,
  mergeScopes,
  resolveEnvAccessToken,
  resolveRequestedScopes,
} from "./constants.js"
import { authRequiredError, CliError, mapApiErrorResponse } from "./errors.js"
import { parseJsonBodySafe, performAuthenticatedJsonRequest } from "./http-client.js"
import type { WritableOutputLike } from "./output.js"
import type { AuthLoginCommandOptions } from "./parser.js"
import type { RefreshLockOptions } from "./refresh-lock.js"
import { isRecord, readStreamText, sleepMs } from "./utils.js"

export interface AuthFlowDependencies {
  serverOrigin: string
  configStore: ConfigStore
  pendingStore: PendingAuthStore
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  stdin?: AsyncIterable<Uint8Array | string>
  stderr?: WritableOutputLike
  openBrowser?: (url: string) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  lockOptions?: RefreshLockOptions
}

const STATIC_PAT_PATTERN = /^cbk_pat_[A-Za-z0-9_-]{12,}$/
const TERMINAL_POLL_ERROR_CODES = new Set([
  "AUTHORIZATION_DENIED",
  "DEVICE_CODE_EXPIRED",
  "DEVICE_CODE_NOT_FOUND",
])

async function bestEffortRevokePreviousToken(
  serverOrigin: string,
  previousAccessToken: string | undefined,
  newAccessToken: string,
  fetchImpl: FetchLike,
): Promise<void> {
  if (!previousAccessToken || previousAccessToken === newAccessToken) return
  try {
    const revokeUrl = new URL("/api/v1/cli/tokens/self", serverOrigin).toString()
    await fetchImpl(revokeUrl, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${previousAccessToken}`,
        Accept: "application/json",
        "User-Agent": CLIENT_LABEL,
      },
      signal: AbortSignal.timeout(5_000),
    })
  } catch {
    // Best-effort cleanup of replaced token slot; never fail the new login.
  }
}

interface PollApprovedPayload {
  status: "approved"
  tokenId?: string
  tokenKind?: string
  accessToken: string
  refreshToken: string
  tokenPrefix?: string
  grantedScopes: CliScope[]
  accessExpiresAt?: string
  accessExpiresInSeconds: number
  refreshExpiresAt?: string | null
  user?: {
    id: string
    email: string
    handle: string | null
  }
}

async function pollUntilResolved(options: {
  serverOrigin: string
  deviceCode: string
  intervalSeconds: number
  maxWaitMs: number
  fetchImpl: FetchLike
  sleep: (ms: number) => Promise<void>
  now: () => number
}): Promise<PollApprovedPayload> {
  const pollUrl = new URL("/api/v1/cli/device/poll", options.serverOrigin).toString()
  const deadline = options.now() + Math.max(0, options.maxWaitMs)
  let intervalMs = Math.max(1_000, Math.floor(options.intervalSeconds * 1000))

  while (true) {
    let response: Response
    try {
      response = await options.fetchImpl(pollUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": CLIENT_LABEL,
        },
        body: JSON.stringify({ deviceCode: options.deviceCode }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new CliError(
        `Device authorization poll failed: ${error instanceof Error ? error.message : String(error)}`,
        { code: "NETWORK_ERROR" },
      )
    }

    const body = await parseJsonBodySafe(response)
    if (!response.ok) {
      const errEnvelope = isRecord(body) && isRecord(body.error) ? body.error : undefined
      const errReason = typeof errEnvelope?.reason === "string" ? errEnvelope.reason : undefined

      if (response.status === 404 && errReason === "DEVICE_CODE_NOT_FOUND") {
        const msg =
          typeof errEnvelope?.message === "string" && errEnvelope.message.trim().length > 0
            ? errEnvelope.message
            : "Device authorization code was not found or has already been consumed."
        throw authRequiredError(msg, "DEVICE_CODE_NOT_FOUND", "Run: cbk auth login --no-wait")
      }

      if (response.status === 429 || errReason === "RATE_LIMITED") {
        const retryAfterSec =
          typeof errEnvelope?.retryAfterSeconds === "number" && errEnvelope.retryAfterSeconds > 0
            ? errEnvelope.retryAfterSeconds
            : 5
        intervalMs = Math.max(intervalMs, Math.floor(retryAfterSec * 1000))
        if (options.now() + intervalMs > deadline) {
          throw authRequiredError(
            "Device authorization is still pending browser approval.",
            "AUTHORIZATION_PENDING",
            "Approve the code in your browser, then run: cbk auth login --complete",
          )
        }
        await options.sleep(intervalMs)
        continue
      }

      throw mapApiErrorResponse(response.status, body, {
        serverOrigin: options.serverOrigin,
        credentialSource: "none",
        action: "POST /api/v1/cli/device/poll",
      })
    }

    if (!isRecord(body) || typeof body.status !== "string") {
      throw new CliError("Invalid response from /api/v1/cli/device/poll.", {
        code: "INVALID_POLL_RESPONSE",
      })
    }

    if (body.status === "approved") {
      if (
        typeof body.accessToken !== "string" ||
        typeof body.refreshToken !== "string" ||
        typeof body.accessExpiresInSeconds !== "number"
      ) {
        throw new CliError("Approved device poll response is missing token fields.", {
          code: "INVALID_POLL_RESPONSE",
        })
      }
      const grantedScopes = Array.isArray(body.grantedScopes)
        ? body.grantedScopes.filter((s): s is CliScope => typeof s === "string" && isCliScope(s))
        : []
      const user =
        isRecord(body.user) &&
        typeof body.user.id === "string" &&
        typeof body.user.email === "string"
          ? {
              id: body.user.id,
              email: body.user.email,
              handle: typeof body.user.handle === "string" ? body.user.handle : null,
            }
          : undefined

      return {
        status: "approved",
        ...(typeof body.tokenId === "string" ? { tokenId: body.tokenId } : {}),
        ...(typeof body.tokenKind === "string" ? { tokenKind: body.tokenKind } : {}),
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        ...(typeof body.tokenPrefix === "string" ? { tokenPrefix: body.tokenPrefix } : {}),
        grantedScopes,
        ...(typeof body.accessExpiresAt === "string"
          ? { accessExpiresAt: body.accessExpiresAt }
          : {}),
        accessExpiresInSeconds: body.accessExpiresInSeconds,
        refreshExpiresAt: typeof body.refreshExpiresAt === "string" ? body.refreshExpiresAt : null,
        ...(user ? { user } : {}),
      }
    }

    if (body.status === "denied") {
      throw authRequiredError(
        "Device authorization was denied in the browser.",
        "AUTHORIZATION_DENIED",
        "Run: cbk auth login",
      )
    }

    if (body.status === "expired") {
      throw authRequiredError(
        "Device authorization code expired before approval.",
        "DEVICE_CODE_EXPIRED",
        "Run: cbk auth login",
      )
    }

    if (typeof body.intervalSeconds === "number" && body.intervalSeconds > 0) {
      intervalMs = Math.max(1_000, Math.floor(body.intervalSeconds * 1000))
    }

    if (options.now() + intervalMs > deadline) {
      throw authRequiredError(
        "Device authorization is still pending browser approval.",
        "AUTHORIZATION_PENDING",
        "Approve the code in your browser, then run: cbk auth login --complete",
      )
    }

    await options.sleep(intervalMs)
  }
}

export function buildVerificationUrlComplete(
  verificationUrl: string,
  userCode: string,
  serverCompleteUrl?: unknown,
): string {
  if (typeof serverCompleteUrl === "string" && serverCompleteUrl.trim().length > 0) {
    return serverCompleteUrl.trim()
  }
  try {
    const parsed = new URL(verificationUrl)
    parsed.searchParams.set("code", userCode)
    return parsed.toString()
  } catch {
    const sep = verificationUrl.includes("?") ? "&" : "?"
    return `${verificationUrl}${sep}code=${encodeURIComponent(userCode)}`
  }
}

export async function runAuthLogin(
  cmdOptions: AuthLoginCommandOptions,
  deps: AuthFlowDependencies,
): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const sleep = deps.sleep ?? sleepMs
  const now = deps.now ?? Date.now
  const stderr = deps.stderr ?? process.stderr

  assertTrustedAuthOrigin(deps.serverOrigin, env)

  // Mode 1: --token-stdin (static PAT)
  if (cmdOptions.tokenStdin) {
    const stdinStream = deps.stdin ?? process.stdin
    const rawToken = (await readStreamText(stdinStream)).trim()
    if (!STATIC_PAT_PATTERN.test(rawToken)) {
      throw new CliError(
        "Expected a valid Cuebook static Personal Access Token starting with 'cbk_pat_' on stdin.",
        { code: "INVALID_PAT_TOKEN" },
      )
    }
    const existing = await deps.configStore.getProfile(deps.serverOrigin)
    // Far-future default local timestamp; authoritative expiration is enforced by server.
    const defaultPatExpiry = new Date(now() + 180 * 24 * 60 * 60 * 1000).toISOString()
    const saved = await deps.configStore.setProfile(deps.serverOrigin, {
      tokenKind: "pat",
      tokenPrefix: rawToken.slice(0, 14),
      accessToken: rawToken,
      grantedScopes: [...CLI_SCOPES],
      accessExpiresAt: defaultPatExpiry,
      refreshExpiresAt: null,
    })
    await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)
    if (existing?.accessToken) {
      await bestEffortRevokePreviousToken(
        deps.serverOrigin,
        existing.accessToken,
        rawToken,
        fetchImpl,
      )
    }
    return {
      ok: true,
      data: {
        connected: true,
        serverOrigin: deps.serverOrigin,
        tokenKind: saved.tokenKind,
        tokenPrefix: saved.tokenPrefix,
      },
    }
  }

  // Mode 2: --complete (Split-Flow phase 2)
  if (cmdOptions.complete) {
    const pending = await deps.pendingStore.getPending(deps.serverOrigin)
    if (!pending) {
      throw authRequiredError(
        `No pending device authorization found for ${deps.serverOrigin}.`,
        "NO_PENDING_AUTH",
        "Run: cbk auth login --no-wait",
      )
    }
    if (now() >= pending.expiresAtMs) {
      await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)
      throw authRequiredError(
        "Pending device authorization code has expired.",
        "DEVICE_CODE_EXPIRED",
        "Run: cbk auth login --no-wait",
      )
    }

    const remainingMs = Math.max(0, pending.expiresAtMs - now())
    const maxWaitMs =
      cmdOptions.waitSeconds !== undefined
        ? Math.min(remainingMs, cmdOptions.waitSeconds * 1000)
        : Math.min(remainingMs, 30_000)

    let approved: PollApprovedPayload
    try {
      approved = await pollUntilResolved({
        serverOrigin: deps.serverOrigin,
        deviceCode: pending.deviceCode,
        intervalSeconds: pending.intervalSeconds,
        maxWaitMs,
        fetchImpl,
        sleep,
        now,
      })
    } catch (error) {
      if (error instanceof CliError && TERMINAL_POLL_ERROR_CODES.has(error.code)) {
        await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)
      }
      throw error
    }

    const currentBeforeOverwrite = await deps.configStore.getProfile(deps.serverOrigin)
    const tokenToRevoke = currentBeforeOverwrite?.accessToken ?? pending.previousAccessToken

    const localAccessExpiresAt = new Date(
      now() + approved.accessExpiresInSeconds * 1000,
    ).toISOString()

    const saved = await deps.configStore.setProfile(deps.serverOrigin, {
      tokenKind: "oauth_session",
      ...(approved.tokenId ? { tokenId: approved.tokenId } : {}),
      tokenPrefix: approved.tokenPrefix ?? approved.accessToken.slice(0, 14),
      accessToken: approved.accessToken,
      refreshToken: approved.refreshToken,
      grantedScopes: approved.grantedScopes,
      accessExpiresAt: localAccessExpiresAt,
      refreshExpiresAt: approved.refreshExpiresAt ?? null,
      ...(approved.user ? { user: approved.user } : {}),
    })

    await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)

    await bestEffortRevokePreviousToken(
      deps.serverOrigin,
      tokenToRevoke,
      approved.accessToken,
      fetchImpl,
    )

    return {
      ok: true,
      data: {
        connected: true,
        serverOrigin: deps.serverOrigin,
        ...(saved.tokenId ? { tokenId: saved.tokenId } : {}),
        tokenKind: saved.tokenKind,
        tokenPrefix: saved.tokenPrefix,
        grantedScopes: saved.grantedScopes,
        accessExpiresAt: saved.accessExpiresAt,
        refreshExpiresAt: saved.refreshExpiresAt ?? null,
        ...(saved.user ? { user: saved.user } : {}),
      },
    }
  }

  // Mode 3: Start Device Code Flow (--no-wait or interactive wait)
  let requestedScopes = resolveRequestedScopes({
    domains: cmdOptions.domains,
    scopes: cmdOptions.scopes,
  })

  const existingProfile = await deps.configStore.getProfile(deps.serverOrigin)
  let previousAccessToken: string | undefined
  if (existingProfile) {
    previousAccessToken = existingProfile.accessToken
    const isUnexpiredOAuth =
      existingProfile.tokenKind === "oauth_session" &&
      (!existingProfile.refreshExpiresAt || Date.parse(existingProfile.refreshExpiresAt) > now())
    if (isUnexpiredOAuth && !cmdOptions.replace) {
      requestedScopes = mergeScopes(existingProfile.grantedScopes, requestedScopes)
    }
  }

  const startUrl = new URL("/api/v1/cli/device/start", deps.serverOrigin).toString()
  let startResponse: Response
  try {
    startResponse = await fetchImpl(startUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": CLIENT_LABEL,
      },
      body: JSON.stringify({
        clientLabel: CLIENT_LABEL,
        requestedScopes,
      }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    throw new CliError(
      `Failed to start device authorization: ${error instanceof Error ? error.message : String(error)}`,
      { code: "NETWORK_ERROR" },
    )
  }

  const startBody = await parseJsonBodySafe(startResponse)
  if (!startResponse.ok) {
    throw mapApiErrorResponse(startResponse.status, startBody, {
      serverOrigin: deps.serverOrigin,
      credentialSource: "none",
      action: "POST /api/v1/cli/device/start",
    })
  }

  if (
    !isRecord(startBody) ||
    typeof startBody.deviceCode !== "string" ||
    typeof startBody.userCode !== "string" ||
    typeof startBody.verificationUrl !== "string" ||
    typeof startBody.expiresInSeconds !== "number" ||
    typeof startBody.intervalSeconds !== "number"
  ) {
    throw new CliError("Invalid response from /api/v1/cli/device/start.", {
      code: "INVALID_DEVICE_START_RESPONSE",
    })
  }

  const verificationUrlComplete = buildVerificationUrlComplete(
    startBody.verificationUrl,
    startBody.userCode,
    startBody.verificationUrlComplete,
  )

  const returnedScopes = Array.isArray(startBody.requestedScopes)
    ? startBody.requestedScopes.filter((s): s is CliScope => typeof s === "string" && isCliScope(s))
    : requestedScopes

  const expiresAtMs = now() + startBody.expiresInSeconds * 1000
  const expiresAtIso =
    typeof startBody.expiresAt === "string"
      ? startBody.expiresAt
      : new Date(expiresAtMs).toISOString()

  await deps.pendingStore.setPending(deps.serverOrigin, {
    deviceCode: startBody.deviceCode,
    userCode: startBody.userCode,
    verificationUrl: startBody.verificationUrl,
    verificationUrlComplete,
    expiresAt: expiresAtIso,
    expiresAtMs,
    intervalSeconds: startBody.intervalSeconds,
    requestedScopes: returnedScopes,
    ...(previousAccessToken ? { previousAccessToken } : {}),
    createdAt: new Date(now()).toISOString(),
  })

  // Split-Flow Phase 1: NEVER emit secret deviceCode to stdout!
  if (cmdOptions.noWait) {
    return {
      ok: true,
      data: {
        userCode: startBody.userCode,
        verificationUrl: startBody.verificationUrl,
        verificationUrlComplete,
        expiresInSeconds: startBody.expiresInSeconds,
        intervalSeconds: startBody.intervalSeconds,
        requestedScopes: returnedScopes,
      },
    }
  }

  stderr.write(
    `Open ${verificationUrlComplete} in your browser (verification code: ${startBody.userCode})\n`,
  )

  if (!cmdOptions.noBrowser) {
    const opener = deps.openBrowser ?? ((url: string) => openUrlInBrowser(url))
    await opener(verificationUrlComplete).catch(() => false)
  }

  const maxWaitMs =
    cmdOptions.waitSeconds !== undefined
      ? Math.min(startBody.expiresInSeconds * 1000, cmdOptions.waitSeconds * 1000)
      : startBody.expiresInSeconds * 1000

  let approved: PollApprovedPayload
  try {
    approved = await pollUntilResolved({
      serverOrigin: deps.serverOrigin,
      deviceCode: startBody.deviceCode,
      intervalSeconds: startBody.intervalSeconds,
      maxWaitMs,
      fetchImpl,
      sleep,
      now,
    })
  } catch (error) {
    if (error instanceof CliError && TERMINAL_POLL_ERROR_CODES.has(error.code)) {
      await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)
    }
    throw error
  }

  const localAccessExpiresAt = new Date(
    now() + approved.accessExpiresInSeconds * 1000,
  ).toISOString()

  const saved = await deps.configStore.setProfile(deps.serverOrigin, {
    tokenKind: "oauth_session",
    ...(approved.tokenId ? { tokenId: approved.tokenId } : {}),
    tokenPrefix: approved.tokenPrefix ?? approved.accessToken.slice(0, 14),
    accessToken: approved.accessToken,
    refreshToken: approved.refreshToken,
    grantedScopes: approved.grantedScopes,
    accessExpiresAt: localAccessExpiresAt,
    refreshExpiresAt: approved.refreshExpiresAt ?? null,
    ...(approved.user ? { user: approved.user } : {}),
  })

  await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)

  await bestEffortRevokePreviousToken(
    deps.serverOrigin,
    previousAccessToken,
    approved.accessToken,
    fetchImpl,
  )

  return {
    ok: true,
    data: {
      connected: true,
      serverOrigin: deps.serverOrigin,
      ...(saved.tokenId ? { tokenId: saved.tokenId } : {}),
      tokenKind: saved.tokenKind,
      tokenPrefix: saved.tokenPrefix,
      grantedScopes: saved.grantedScopes,
      accessExpiresAt: saved.accessExpiresAt,
      refreshExpiresAt: saved.refreshExpiresAt ?? null,
      ...(saved.user ? { user: saved.user } : {}),
    },
  }
}

function sanitizeWhoamiPayload(body: unknown): unknown {
  if (!isRecord(body)) return body
  const hasScopes = Array.isArray(body.scopes)
  const hasGrantedScopes = Array.isArray(body.grantedScopes)
  if (!hasScopes && !hasGrantedScopes) return body
  return {
    ...body,
    ...(hasScopes ? { scopes: filterValidCliScopes(body.scopes as readonly unknown[]) } : {}),
    ...(hasGrantedScopes
      ? { grantedScopes: filterValidCliScopes(body.grantedScopes as readonly unknown[]) }
      : {}),
  }
}

export async function runWhoami(deps: AuthFlowDependencies): Promise<Record<string, unknown>> {
  const { body } = await performAuthenticatedJsonRequest({
    serverOrigin: deps.serverOrigin,
    method: "GET",
    pathWithQuery: "/api/v1/cli/whoami",
    allowRetry: true,
    actionLabel: "GET /api/v1/cli/whoami",
    store: deps.configStore,
    env: deps.env,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
    lockOptions: deps.lockOptions,
  })
  return {
    ok: true,
    identity: "user",
    data: sanitizeWhoamiPayload(body),
  }
}

export async function runAuthStatus(
  offline: boolean,
  deps: AuthFlowDependencies,
): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now

  if (offline) {
    const envToken = resolveEnvAccessToken(env)
    if (envToken) {
      return {
        ok: true,
        data: {
          connected: true,
          offline: true,
          serverOrigin: deps.serverOrigin,
          source: "env",
          tokenPrefix: envToken.slice(0, 14),
        },
      }
    }
    const profile = await deps.configStore.getProfile(deps.serverOrigin)
    if (!profile) {
      return {
        ok: true,
        data: {
          connected: false,
          offline: true,
          serverOrigin: deps.serverOrigin,
          source: "none",
        },
      }
    }
    const sessionExpired = Boolean(
      profile.refreshExpiresAt && Date.parse(profile.refreshExpiresAt) <= now(),
    )
    return {
      ok: true,
      data: {
        connected: !sessionExpired,
        offline: true,
        serverOrigin: deps.serverOrigin,
        source: "file",
        tokenKind: profile.tokenKind,
        ...(profile.tokenId ? { tokenId: profile.tokenId } : {}),
        ...(profile.tokenPrefix ? { tokenPrefix: profile.tokenPrefix } : {}),
        grantedScopes: profile.grantedScopes,
        accessExpiresAt: profile.accessExpiresAt,
        refreshExpiresAt: profile.refreshExpiresAt ?? null,
        ...(profile.user ? { user: profile.user } : {}),
      },
    }
  }

  const { body, credentialSource } = await performAuthenticatedJsonRequest({
    serverOrigin: deps.serverOrigin,
    method: "GET",
    pathWithQuery: "/api/v1/cli/whoami",
    allowRetry: true,
    actionLabel: "GET /api/v1/cli/whoami",
    store: deps.configStore,
    env: deps.env,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
    lockOptions: deps.lockOptions,
  })

  const sanitized = sanitizeWhoamiPayload(body)

  return {
    ok: true,
    identity: "user",
    data: {
      connected: true,
      serverOrigin: deps.serverOrigin,
      source: credentialSource,
      ...(isRecord(sanitized) ? sanitized : { whoami: sanitized }),
    },
  }
}

export async function runAuthLogout(deps: AuthFlowDependencies): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch

  assertTrustedAuthOrigin(deps.serverOrigin, env)

  const existing = await deps.configStore.getProfile(deps.serverOrigin)
  let remoteRevoked = false
  let warning: string | undefined

  if (existing?.accessToken) {
    const revokeUrl = new URL("/api/v1/cli/tokens/self", deps.serverOrigin).toString()
    try {
      const response = await fetchImpl(revokeUrl, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${existing.accessToken}`,
          Accept: "application/json",
          "User-Agent": CLIENT_LABEL,
        },
        signal: AbortSignal.timeout(8_000),
      })
      if (response.ok || response.status === 401 || response.status === 404) {
        remoteRevoked = true
      } else {
        warning = `Server returned HTTP ${response.status} while revoking token.`
      }
    } catch (error) {
      warning = error instanceof Error ? error.message : String(error)
    }
  }

  const deletedCreds = await deps.configStore.deleteProfile(deps.serverOrigin)
  await deps.pendingStore.deletePending(deps.serverOrigin).catch(() => undefined)

  return {
    ok: true,
    data: {
      serverOrigin: deps.serverOrigin,
      hadCredentials: deletedCreds,
      remoteRevoked,
      ...(warning ? { warning } : {}),
    },
  }
}
