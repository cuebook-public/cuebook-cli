import type { CatalogCacheStore } from "./config-store.js"
import { CATALOG_SOFT_TTL_MS, type CliScope, isCliScope } from "./constants.js"
import { CliError, mapApiErrorResponse } from "./errors.js"
import { withTransientRetry } from "./retry.js"
import { isRecord } from "./utils.js"

export const PARAM_TYPES = [
  "string",
  "integer",
  "number",
  "boolean",
  "string_array",
  "json",
] as const

export type CatalogParamType = (typeof PARAM_TYPES)[number]
const PARAM_TYPE_SET = new Set<string>(PARAM_TYPES)

export type MethodRiskLevel = "read" | "write" | "high-risk-write"

export interface CatalogParam {
  name: string
  flag?: string
  positional?: boolean
  variadic?: boolean
  required?: boolean
  type: CatalogParamType
  default?: unknown
  description?: string
}

export interface CatalogMethod {
  id: string
  domain: string
  action: string
  shortcut?: boolean
  summary: string
  risk: MethodRiskLevel
  requiredScopes: CliScope[]
  params: CatalogParam[]
  examples?: string[]
}

export interface CliCatalog {
  schemaVersion: string
  serviceVersion: string
  methods: CatalogMethod[]
}

export type FetchLike = typeof globalThis.fetch

function parseCatalogMethod(raw: unknown): CatalogMethod | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.id !== "string" ||
    typeof raw.domain !== "string" ||
    typeof raw.action !== "string"
  ) {
    return null
  }
  const risk: MethodRiskLevel =
    raw.risk === "read" || raw.risk === "write" || raw.risk === "high-risk-write"
      ? raw.risk
      : "write"
  const requiredScopes = Array.isArray(raw.requiredScopes)
    ? raw.requiredScopes.filter((s): s is CliScope => typeof s === "string" && isCliScope(s))
    : []
  const params: CatalogParam[] = []
  if (Array.isArray(raw.params)) {
    for (const item of raw.params) {
      if (!isRecord(item) || typeof item.name !== "string") continue
      const paramType: CatalogParamType =
        typeof item.type === "string" && PARAM_TYPE_SET.has(item.type)
          ? (item.type as CatalogParamType)
          : "string"
      params.push({
        name: item.name,
        ...(typeof item.flag === "string" ? { flag: item.flag } : {}),
        ...(typeof item.positional === "boolean" ? { positional: item.positional } : {}),
        ...(typeof item.variadic === "boolean" ? { variadic: item.variadic } : {}),
        ...(typeof item.required === "boolean" ? { required: item.required } : {}),
        type: paramType,
        ...(item.default !== undefined ? { default: item.default } : {}),
        ...(typeof item.description === "string" ? { description: item.description } : {}),
      })
    }
  }
  const examples = Array.isArray(raw.examples)
    ? raw.examples.filter((item): item is string => typeof item === "string")
    : undefined

  return {
    id: raw.id,
    domain: raw.domain,
    action: raw.action,
    ...(typeof raw.shortcut === "boolean" ? { shortcut: raw.shortcut } : {}),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    risk,
    requiredScopes,
    params,
    ...(examples ? { examples } : {}),
  }
}

export function validateCatalogPayload(raw: unknown): CliCatalog {
  if (!isRecord(raw) || !Array.isArray(raw.methods)) {
    throw new CliError("Received malformed catalog payload from Cuebook server.", {
      code: "INVALID_CATALOG_PAYLOAD",
    })
  }
  const methods: CatalogMethod[] = []
  for (const item of raw.methods) {
    const parsed = parseCatalogMethod(item)
    if (parsed) methods.push(parsed)
  }
  return {
    schemaVersion: typeof raw.schemaVersion === "string" ? raw.schemaVersion : "1.0.0",
    serviceVersion: typeof raw.serviceVersion === "string" ? raw.serviceVersion : "unknown",
    methods,
  }
}

export function stripLeadingPlus(action: string): string {
  return action.startsWith("+") ? action.slice(1) : action
}

export function findCatalogMethod(
  catalog: CliCatalog,
  domain: string,
  rawAction: string,
): CatalogMethod | undefined {
  const normalizedAction = stripLeadingPlus(rawAction)
  return catalog.methods.find(
    (method) => method.domain === domain && method.action === normalizedAction,
  )
}

export function findCatalogMethodById(
  catalog: CliCatalog,
  methodId: string,
): CatalogMethod | undefined {
  return catalog.methods.find((method) => method.id === methodId)
}

export interface CatalogManagerOptions {
  serverOrigin: string
  cacheStore: CatalogCacheStore
  fetchImpl?: FetchLike
  userAgent: string
  softTtlMs?: number
  now?: () => number
}

export class CatalogManager {
  private fetchedLive = false
  private liveCatalog: CliCatalog | null = null
  private observedReloadedCatalog: CliCatalog | null = null
  private readonly reloadedForVersions = new Set<string>()
  private readonly fetchImpl: FetchLike
  private readonly softTtlMs: number
  private readonly now: () => number

  constructor(private readonly options: CatalogManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.softTtlMs = options.softTtlMs ?? CATALOG_SOFT_TTL_MS
    this.now = options.now ?? Date.now
  }

  hasFetchedLive(): boolean {
    return this.fetchedLive
  }

  getObservedReloadedCatalog(): CliCatalog | null {
    return this.observedReloadedCatalog
  }

  async getCatalog(forceRefresh = false): Promise<CliCatalog> {
    if (!forceRefresh && this.liveCatalog) {
      return this.liveCatalog
    }

    const cached = await this.options.cacheStore.getEntry(this.options.serverOrigin)
    const isFresh =
      cached !== null && cached.fetchedAtMs > 0 && this.now() - cached.fetchedAtMs <= this.softTtlMs

    if (!forceRefresh && isFresh && cached) {
      return cached.catalog
    }

    return this.fetchConditionalLive(cached ?? undefined, forceRefresh)
  }

  async revalidateCatalog(): Promise<CliCatalog> {
    if (this.fetchedLive && this.liveCatalog) {
      return this.liveCatalog
    }
    const cached = await this.options.cacheStore.getEntry(this.options.serverOrigin)
    return this.fetchConditionalLive(cached ?? undefined, false)
  }

  async refreshOnceIfAllowed(): Promise<CliCatalog | null> {
    if (this.fetchedLive) return this.liveCatalog
    return this.revalidateCatalog()
  }

  async reloadForObservedSchemaVersion(remoteSchemaVersion: string): Promise<CliCatalog | null> {
    const normalizedRemote = remoteSchemaVersion.trim()
    if (!normalizedRemote) {
      return null
    }

    const cached = await this.options.cacheStore.getEntry(this.options.serverOrigin)
    const localVersion = this.liveCatalog?.schemaVersion ?? cached?.catalog.schemaVersion

    if (!localVersion || localVersion === normalizedRemote) {
      return this.liveCatalog ?? cached?.catalog ?? null
    }

    if (this.reloadedForVersions.has(normalizedRemote)) {
      return this.liveCatalog
    }
    this.reloadedForVersions.add(normalizedRemote)

    const url = new URL("/api/v1/cli/catalog", this.options.serverOrigin).toString()

    try {
      const result = await withTransientRetry(
        async (): Promise<{ catalog: CliCatalog; etag?: string }> => {
          const response = await this.fetchImpl(url, {
            method: "GET",
            headers: {
              Accept: "application/json",
              "Cache-Control": "no-cache",
              "User-Agent": this.options.userAgent,
            },
            signal: AbortSignal.timeout(10_000),
          })

          const text = await response.text()
          let parsed: unknown = null
          if (text) {
            try {
              parsed = JSON.parse(text)
            } catch {
              parsed = null
            }
          }
          if (!response.ok) {
            throw mapApiErrorResponse(response.status, parsed, {
              serverOrigin: this.options.serverOrigin,
              credentialSource: "none",
              action: "GET /api/v1/cli/catalog",
            })
          }
          const nextEtag = response.headers.get("etag")?.trim() || undefined
          return {
            catalog: validateCatalogPayload(parsed),
            ...(nextEtag ? { etag: nextEtag } : {}),
          }
        },
      )

      if (result.catalog.schemaVersion === normalizedRemote) {
        this.liveCatalog = result.catalog
        this.fetchedLive = true
        this.observedReloadedCatalog = result.catalog
        await this.options.cacheStore
          .setEntry(this.options.serverOrigin, result.catalog, this.now(), result.etag)
          .catch(() => undefined)
        return result.catalog
      }

      // Rolling deploy hit an older pod: expire cache immediately instead of locking stale version for 5m.
      await this.options.cacheStore
        .setEntry(this.options.serverOrigin, cached?.catalog ?? result.catalog, 0, undefined)
        .catch(() => undefined)
      return null
    } catch {
      if (cached?.catalog) {
        await this.options.cacheStore
          .setEntry(this.options.serverOrigin, cached.catalog, 0, undefined)
          .catch(() => undefined)
      }
      return null
    }
  }

  private async fetchConditionalLive(
    cachedEntry?: {
      catalog: CliCatalog
      etag?: string
    },
    ignoreFetchedLiveGate = false,
  ): Promise<CliCatalog> {
    if (!ignoreFetchedLiveGate && this.fetchedLive && this.liveCatalog) {
      return this.liveCatalog
    }
    this.fetchedLive = true
    const url = new URL("/api/v1/cli/catalog", this.options.serverOrigin).toString()

    try {
      const result = await withTransientRetry(
        async (): Promise<{ catalog: CliCatalog; etag?: string }> => {
          const headers: Record<string, string> = {
            Accept: "application/json",
            "User-Agent": this.options.userAgent,
          }
          if (cachedEntry?.etag) {
            headers["If-None-Match"] = cachedEntry.etag
          }

          const response = await this.fetchImpl(url, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(10_000),
          })

          if (response.status === 304 && cachedEntry?.catalog) {
            const nextEtag = response.headers.get("etag")?.trim() || cachedEntry.etag
            return {
              catalog: cachedEntry.catalog,
              ...(nextEtag ? { etag: nextEtag } : {}),
            }
          }

          const text = await response.text()
          let parsed: unknown = null
          if (text) {
            try {
              parsed = JSON.parse(text)
            } catch {
              parsed = null
            }
          }
          if (!response.ok) {
            throw mapApiErrorResponse(response.status, parsed, {
              serverOrigin: this.options.serverOrigin,
              credentialSource: "none",
              action: "GET /api/v1/cli/catalog",
            })
          }
          const nextEtag = response.headers.get("etag")?.trim() || undefined
          return {
            catalog: validateCatalogPayload(parsed),
            ...(nextEtag ? { etag: nextEtag } : {}),
          }
        },
      )

      this.liveCatalog = result.catalog
      await this.options.cacheStore
        .setEntry(this.options.serverOrigin, result.catalog, this.now(), result.etag)
        .catch(() => undefined)
      return result.catalog
    } catch (error) {
      if (cachedEntry?.catalog) {
        this.liveCatalog = cachedEntry.catalog
        return cachedEntry.catalog
      }
      if (error instanceof CliError) throw error
      throw new CliError(
        `Failed to fetch Cuebook CLI catalog from ${this.options.serverOrigin}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "NETWORK_ERROR" },
      )
    }
  }
}
