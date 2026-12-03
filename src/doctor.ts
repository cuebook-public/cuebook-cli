import { type FetchLike, validateCatalogPayload } from "./catalog.js"
import type { ConfigStore } from "./config-store.js"
import { CLIENT_LABEL, filterValidCliScopes, isTrustedAuthOrigin, VERSION } from "./constants.js"
import { CliError, EXIT_AUTH_OR_SCOPE, EXIT_ERROR, EXIT_OK } from "./errors.js"
import { parseJsonBodySafe, performAuthenticatedJsonRequest } from "./http-client.js"
import type { RefreshLockOptions } from "./refresh-lock.js"
import { withTransientRetry } from "./retry.js"
import { isRecord } from "./utils.js"

export interface DoctorDependencies {
  serverOrigin: string
  configStore: ConfigStore
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  now?: () => number
  lockOptions?: RefreshLockOptions
}

export interface DoctorExecutionResult {
  exitCode: number
  envelope: {
    ok: boolean
    data: Record<string, unknown>
  }
}

export async function executeDoctor(deps: DoctorDependencies): Promise<DoctorExecutionResult> {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const trustedOrigin = isTrustedAuthOrigin(deps.serverOrigin, env)

  let networkFailed = false
  let authOrSubFailed = false

  // 1. Probe public catalog
  let catalogCheck: Record<string, unknown>
  try {
    const catalogUrl = new URL("/api/v1/cli/catalog", deps.serverOrigin).toString()
    const catalog = await withTransientRetry(async () => {
      const response = await fetchImpl(catalogUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": CLIENT_LABEL,
        },
        signal: AbortSignal.timeout(10_000),
      })
      const body = await parseJsonBodySafe(response)
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      return validateCatalogPayload(body)
    })
    catalogCheck = {
      ok: true,
      schemaVersion: catalog.schemaVersion,
      serviceVersion: catalog.serviceVersion,
      methodCount: catalog.methods.length,
    }
  } catch (error) {
    networkFailed = true
    catalogCheck = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  // 2. Probe authentication & Pro subscription / allowlist via whoami
  let authCheck: Record<string, unknown>
  let subscriptionCheck: Record<string, unknown>

  if (!trustedOrigin) {
    networkFailed = true
    authCheck = {
      ok: false,
      code: "UNTRUSTED_SERVER_ORIGIN",
      error: `Refusing to send credentials to untrusted origin ${deps.serverOrigin}`,
    }
    subscriptionCheck = {
      ok: false,
      code: "UNTRUSTED_SERVER_ORIGIN",
    }
  } else {
    try {
      const { body, credentialSource } = await performAuthenticatedJsonRequest({
        serverOrigin: deps.serverOrigin,
        method: "GET",
        pathWithQuery: "/api/v1/cli/whoami",
        allowRetry: true,
        actionLabel: "GET /api/v1/cli/whoami",
        store: deps.configStore,
        env,
        fetchImpl,
        now: deps.now,
        lockOptions: deps.lockOptions,
      })

      const whoami = isRecord(body) ? body : {}
      const accessTier = typeof whoami.accessTier === "string" ? whoami.accessTier : "none"
      const hasAccess = accessTier === "allowlist" || accessTier === "pro_membership"

      authCheck = {
        ok: true,
        source: credentialSource,
        ...(typeof whoami.tokenKind === "string" ? { tokenKind: whoami.tokenKind } : {}),
        ...(Array.isArray(whoami.scopes) ? { scopes: filterValidCliScopes(whoami.scopes) } : {}),
        ...(isRecord(whoami.user) ? { user: whoami.user } : {}),
      }

      if (hasAccess) {
        subscriptionCheck = {
          ok: true,
          accessTier,
          subscriptionExpiresAt:
            typeof whoami.subscriptionExpiresAt === "string" ? whoami.subscriptionExpiresAt : null,
        }
      } else {
        authOrSubFailed = true
        subscriptionCheck = {
          ok: false,
          accessTier,
          code: "SUBSCRIPTION_REQUIRED",
          hint: `Activate Cuebook Pro at ${deps.serverOrigin}/cli/auth`,
        }
      }
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT_AUTH_OR_SCOPE) {
        authOrSubFailed = true
        authCheck = {
          ok: false,
          code: error.code,
          error: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
        }
        subscriptionCheck = {
          ok: false,
          code: error.code,
        }
      } else {
        networkFailed = true
        authCheck = {
          ok: false,
          code: error instanceof CliError ? error.code : "NETWORK_ERROR",
          error: error instanceof Error ? error.message : String(error),
        }
        subscriptionCheck = {
          ok: false,
          code: "UNKNOWN",
        }
      }
    }
  }

  const allOk = !networkFailed && !authOrSubFailed
  const exitCode = allOk ? EXIT_OK : networkFailed ? EXIT_ERROR : EXIT_AUTH_OR_SCOPE

  return {
    exitCode,
    envelope: {
      ok: allOk,
      data: {
        version: VERSION,
        nodeVersion: process.versions.node,
        serverOrigin: deps.serverOrigin,
        trustedOrigin,
        checks: {
          catalog: catalogCheck,
          auth: authCheck,
          subscription: subscriptionCheck,
        },
      },
    },
  }
}
