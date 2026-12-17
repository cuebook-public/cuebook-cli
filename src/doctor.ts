import { type CliCatalog, type FetchLike, validateCatalogPayload } from "./catalog.js"
import type { CatalogCacheStore, ConfigStore } from "./config-store.js"
import { CLIENT_LABEL, filterValidCliScopes, isTrustedAuthOrigin, VERSION } from "./constants.js"
import { CliError, EXIT_AUTH_OR_SCOPE, EXIT_ERROR, EXIT_OK } from "./errors.js"
import { parseJsonBodySafe, performAuthenticatedJsonRequest } from "./http-client.js"
import type { RefreshLockOptions } from "./refresh-lock.js"
import { withTransientRetry } from "./retry.js"
import { isRecord } from "./utils.js"

export interface DoctorDependencies {
  serverOrigin: string
  configStore: ConfigStore
  catalogCacheStore?: CatalogCacheStore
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

export function renderDoctorTextReport(envelope: DoctorExecutionResult["envelope"]): string {
  const data = envelope.data
  const checks = isRecord(data.checks) ? data.checks : {}
  const catalog = isRecord(checks.catalog) ? checks.catalog : {}
  const auth = isRecord(checks.auth) ? checks.auth : {}
  const subscription = isRecord(checks.subscription) ? checks.subscription : {}

  const cliVersion = typeof data.cliVersion === "string" ? data.cliVersion : VERSION
  const schemaVersion =
    typeof data.schemaVersion === "string" && data.schemaVersion.length > 0
      ? data.schemaVersion
      : "unavailable"

  const lines = [
    `Cuebook CLI Doctor (${envelope.ok ? "OK" : "ISSUES DETECTED"})`,
    `CLI version:    ${cliVersion}`,
    `Schema version: ${schemaVersion}`,
    `Node version:   ${typeof data.nodeVersion === "string" ? data.nodeVersion : process.versions.node}`,
    `Server origin:  ${String(data.serverOrigin ?? "")} (trusted: ${String(Boolean(data.trustedOrigin))})`,
    `Catalog check:  ${catalog.ok === true ? `ok (methods: ${String(catalog.methodCount ?? 0)}, service: ${String(catalog.serviceVersion ?? "unknown")})` : `failed (${String(catalog.error ?? "unknown")})`}`,
    `Auth check:     ${auth.ok === true ? `ok (source: ${String(auth.source ?? "unknown")})` : `failed (${String(auth.code ?? auth.error ?? "unknown")})`}`,
    `Subscription:   ${subscription.ok === true ? `ok (tier: ${String(subscription.accessTier ?? "unknown")})` : `failed (${String(subscription.code ?? "unknown")})`}`,
  ]
  return lines.join("\n")
}

export async function executeDoctor(deps: DoctorDependencies): Promise<DoctorExecutionResult> {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const now = deps.now ?? Date.now
  const trustedOrigin = isTrustedAuthOrigin(deps.serverOrigin, env)

  let networkFailed = false
  let authOrSubFailed = false
  let catalogSchemaVersion: string | null = null

  // 1. Probe public catalog (and opportunistically heal local catalog-cache.json)
  let catalogCheck: Record<string, unknown>
  try {
    const catalogUrl = new URL("/api/v1/cli/catalog", deps.serverOrigin).toString()
    const { catalog, etag } = await withTransientRetry(
      async (): Promise<{ catalog: CliCatalog; etag?: string }> => {
        const response = await fetchImpl(catalogUrl, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache",
            "User-Agent": CLIENT_LABEL,
          },
          signal: AbortSignal.timeout(10_000),
        })
        const body = await parseJsonBodySafe(response)
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const nextEtag = response.headers.get("etag")?.trim() || undefined
        return {
          catalog: validateCatalogPayload(body),
          ...(nextEtag ? { etag: nextEtag } : {}),
        }
      },
    )
    catalogSchemaVersion = catalog.schemaVersion
    await deps.catalogCacheStore
      ?.setEntry(deps.serverOrigin, catalog, now(), etag)
      .catch(() => undefined)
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
      const { body, credentialSource, responseSchemaVersion } =
        await performAuthenticatedJsonRequest({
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

      if (!catalogSchemaVersion && responseSchemaVersion) {
        catalogSchemaVersion = responseSchemaVersion
      }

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
        cliVersion: VERSION,
        schemaVersion: catalogSchemaVersion,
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
