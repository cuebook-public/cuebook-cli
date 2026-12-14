import { CliError } from "./errors.js"

export const VERSION = "0.3.0"
export const DEFAULT_SERVER_ORIGIN = "https://cuebook.app"
export const CLIENT_LABEL = `cbk/${VERSION} ${process.platform}-${process.arch}`

export const CATALOG_SOFT_TTL_MS = 5 * 60_000
export const ACCESS_TOKEN_REFRESH_LEAD_MS = 5 * 60_000
export const REFRESH_LOCK_STALE_MS = 15_000
export const REFRESH_TIMEOUT_MS = 8_000

export const CLI_SCOPES = [
  "market:read",
  "assets:read",
  "filings:read",
  "smart:read",
  "kol:read",
  "scout:read",
  "calendar:read",
  "pack:read",
  "me:read",
  "watch:read",
  "watch:write",
] as const

export type CliScope = (typeof CLI_SCOPES)[number]

const CLI_SCOPE_SET = new Set<string>(CLI_SCOPES)

export const DOMAIN_SCOPES_MAP: Record<string, readonly CliScope[]> = {
  market: ["market:read"],
  assets: ["assets:read"],
  filings: ["filings:read"],
  smart: ["smart:read"],
  kol: ["kol:read"],
  scout: ["scout:read"],
  calendar: ["calendar:read"],
  pack: ["pack:read"],
  me: ["me:read"],
  watch: ["watch:read", "watch:write"],
}

export function isCliScope(value: string): value is CliScope {
  return CLI_SCOPE_SET.has(value)
}

export function filterValidCliScopes(values: readonly unknown[]): CliScope[] {
  return values.filter((value): value is CliScope => typeof value === "string" && isCliScope(value))
}

export function mergeScopes(first: readonly string[], second: readonly string[] = []): CliScope[] {
  const combined = new Set<string>([...first, ...second])
  return CLI_SCOPES.filter((scope) => combined.has(scope))
}

export function resolveRequestedScopes(options: {
  domains?: readonly string[]
  scopes?: readonly string[]
}): CliScope[] {
  const domainTokens = (options.domains ?? [])
    .flatMap((raw) => raw.split(","))
    .map((item) => item.trim())
    .filter(Boolean)
  const scopeTokens = (options.scopes ?? [])
    .flatMap((raw) => raw.split(","))
    .map((item) => item.trim())
    .filter(Boolean)

  if (domainTokens.length === 0 && scopeTokens.length === 0) {
    return [...CLI_SCOPES]
  }

  const selected = new Set<CliScope>()

  for (const domain of domainTokens) {
    if (domain === "all") {
      for (const scope of CLI_SCOPES) selected.add(scope)
      continue
    }
    const mapped = DOMAIN_SCOPES_MAP[domain]
    if (!mapped) {
      throw new CliError(
        `Unknown authorization domain "${domain}". Valid domains: all, ${Object.keys(DOMAIN_SCOPES_MAP).join(", ")}`,
        { code: "INVALID_DOMAIN" },
      )
    }
    for (const scope of mapped) selected.add(scope)
  }

  for (const scope of scopeTokens) {
    if (!isCliScope(scope)) {
      throw new CliError(
        `Unknown authorization scope "${scope}". Valid scopes: ${CLI_SCOPES.join(", ")}`,
        { code: "INVALID_SCOPE" },
      )
    }
    selected.add(scope)
  }

  return CLI_SCOPES.filter((scope) => selected.has(scope))
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
}

export function resolveEnvAccessToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CUEBOOK_ACCESS_TOKEN?.trim() || env.CBK_TOKEN?.trim() || undefined
}

export function resolveServerOrigin(
  explicitServer?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate =
    explicitServer?.trim() ||
    env.CUEBOOK_SERVER_URL?.trim() ||
    env.CBK_BASE_URL?.trim() ||
    env.CUEBOOK_MCP_URL?.trim() ||
    DEFAULT_SERVER_ORIGIN

  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    throw new CliError(`Invalid Cuebook server URL: "${candidate}"`, {
      code: "INVALID_SERVER_URL",
    })
  }

  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHostname(url.hostname))
  ) {
    throw new CliError(
      "Cuebook server URL must use HTTPS unless targeting a local loopback server (http://127.0.0.1 or http://localhost).",
      { code: "INSECURE_SERVER_URL" },
    )
  }

  if (url.username || url.password) {
    throw new CliError("Cuebook server URL must not embed credentials.", {
      code: "INVALID_SERVER_URL",
    })
  }

  const normalizedPath = url.pathname.replace(/\/+$/, "")
  if (normalizedPath !== "" && normalizedPath !== "/mcp") {
    throw new CliError(
      `Cuebook server URL should be an origin without path (received path "${url.pathname}").`,
      { code: "INVALID_SERVER_URL" },
    )
  }

  return url.origin
}

export function isTrustedAuthOrigin(
  serverOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.CUEBOOK_ALLOW_CUSTOM_SERVER === "1") return true
  let url: URL
  try {
    url = new URL(serverOrigin)
  } catch {
    return false
  }
  if (
    url.protocol === "https:" &&
    url.port === "" &&
    (url.hostname === "cuebook.app" || url.hostname === "cuebook.xyz")
  ) {
    return true
  }
  if ((url.protocol === "http:" || url.protocol === "https:") && isLoopbackHostname(url.hostname)) {
    return true
  }
  return false
}

export function assertTrustedAuthOrigin(
  serverOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isTrustedAuthOrigin(serverOrigin, env)) return
  throw new CliError(
    `Refusing to send or bind Cuebook credentials to untrusted server origin "${serverOrigin}".`,
    {
      exitCode: 1,
      type: "untrusted_server_origin",
      code: "UNTRUSTED_SERVER_ORIGIN",
      hint: "Use https://cuebook.app or https://cuebook.xyz, or set CUEBOOK_ALLOW_CUSTOM_SERVER=1 if you intentionally trust this server.",
    },
  )
}
