import { isRecord } from "./utils.js"

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_AUTH_OR_SCOPE = 2
export const EXIT_CONFIRMATION_REQUIRED = 10

export type CredentialSourceKind = "env" | "file" | "none"

export interface CliErrorRiskInfo {
  level: string
  action: string
}

export interface CliErrorOptions {
  exitCode?: number
  type?: string
  code?: string
  hint?: string
  traceId?: string
  retryAfterSeconds?: number
  risk?: CliErrorRiskInfo
  missingScopes?: string[]
}

export class CliError extends Error {
  readonly exitCode: number
  readonly type: string
  readonly code: string
  readonly hint?: string
  readonly traceId?: string
  readonly retryAfterSeconds?: number
  readonly risk?: CliErrorRiskInfo
  readonly missingScopes?: string[]

  constructor(message: string, options: CliErrorOptions = {}) {
    super(message)
    this.name = "CliError"
    this.exitCode = options.exitCode ?? EXIT_ERROR
    this.type = options.type ?? "cli_error"
    this.code = options.code ?? "CLI_ERROR"
    if (options.hint !== undefined) this.hint = options.hint
    if (options.traceId !== undefined) this.traceId = options.traceId
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds
    if (options.risk !== undefined) this.risk = options.risk
    if (options.missingScopes !== undefined) this.missingScopes = options.missingScopes
  }
}

export function confirmationRequiredError(action: string, riskLevel = "write"): CliError {
  return new CliError(`Action "${action}" requires explicit confirmation before modifying state.`, {
    exitCode: EXIT_CONFIRMATION_REQUIRED,
    type: "confirmation_required",
    code: "CONFIRMATION_REQUIRED",
    hint: "add --yes to confirm",
    risk: {
      level: riskLevel,
      action,
    },
  })
}

export function authRequiredError(
  message = "Cuebook authorization is required.",
  code = "CLI_AUTH_REQUIRED",
  hint = "Run: cbk auth login",
): CliError {
  return new CliError(message, {
    exitCode: EXIT_AUTH_OR_SCOPE,
    type: "auth_required",
    code,
    hint,
  })
}

export interface ApiErrorContext {
  serverOrigin: string
  credentialSource: CredentialSourceKind
  action: string
}

const AUTH_FAILURE_REASONS = new Set([
  "CLI_AUTH_REQUIRED",
  "ACCESS_TOKEN_EXPIRED",
  "REFRESH_TOKEN_REUSED",
  "REFRESH_CONCURRENT_RETRY",
])

export function mapApiErrorResponse(
  status: number,
  body: unknown,
  context: ApiErrorContext,
): CliError {
  const envelope = isRecord(body) && isRecord(body.error) ? body.error : undefined
  const code = typeof envelope?.code === "string" ? envelope.code : undefined
  const reason = typeof envelope?.reason === "string" ? envelope.reason : undefined
  const message =
    typeof envelope?.message === "string" && envelope.message.trim().length > 0
      ? envelope.message
      : `Cuebook API request failed with HTTP ${status}.`
  const traceId = typeof envelope?.traceId === "string" ? envelope.traceId : undefined
  const retryAfterSeconds =
    typeof envelope?.retryAfterSeconds === "number" ? envelope.retryAfterSeconds : undefined
  const riskLevel = typeof envelope?.risk === "string" ? envelope.risk : undefined
  const missingScopes = Array.isArray(envelope?.missingScopes)
    ? envelope.missingScopes.filter((item): item is string => typeof item === "string")
    : undefined

  if (reason === "CONFIRMATION_REQUIRED") {
    return new CliError(message, {
      exitCode: EXIT_CONFIRMATION_REQUIRED,
      type: "confirmation_required",
      code: "CONFIRMATION_REQUIRED",
      hint: "add --yes to confirm",
      traceId,
      retryAfterSeconds,
      risk: {
        level: riskLevel ?? "write",
        action: context.action,
      },
    })
  }

  if (reason === "INSUFFICIENT_SCOPE") {
    const scopeArg = missingScopes && missingScopes.length > 0 ? missingScopes.join(",") : undefined
    const hint =
      context.credentialSource === "env"
        ? `Update CUEBOOK_ACCESS_TOKEN or issue a new PAT with required scopes${scopeArg ? ` (${scopeArg})` : ""} at ${context.serverOrigin}/cli/auth`
        : scopeArg
          ? `Incremental authorization required — run: cbk auth login --scope ${scopeArg}`
          : "Incremental authorization required — run: cbk auth login --domain all"
    return new CliError(message, {
      exitCode: EXIT_AUTH_OR_SCOPE,
      type: "insufficient_scope",
      code: "INSUFFICIENT_SCOPE",
      hint,
      traceId,
      retryAfterSeconds,
      missingScopes,
    })
  }

  if (reason === "SUBSCRIPTION_REQUIRED") {
    return new CliError(message, {
      exitCode: EXIT_AUTH_OR_SCOPE,
      type: "subscription_required",
      code: "SUBSCRIPTION_REQUIRED",
      hint: `Activate Cuebook Pro at ${context.serverOrigin}/cli/auth`,
      traceId,
      retryAfterSeconds,
    })
  }

  if (reason === "GRACE_WINDOW_READ_ONLY") {
    return new CliError(message, {
      exitCode: EXIT_ERROR,
      type: "grace_window_read_only",
      code: "GRACE_WINDOW_READ_ONLY",
      hint: "Session token just rotated concurrently; verify current state and retry if needed.",
      traceId,
      retryAfterSeconds,
    })
  }

  if (status === 401 || (reason && AUTH_FAILURE_REASONS.has(reason)) || code === "UNAUTHORIZED") {
    const hint =
      context.credentialSource === "env"
        ? `Update CUEBOOK_ACCESS_TOKEN or issue a new PAT at ${context.serverOrigin}/cli/auth`
        : "Run: cbk auth login"
    return new CliError(message, {
      exitCode: EXIT_AUTH_OR_SCOPE,
      type: "auth_required",
      code: reason ?? code ?? "CLI_AUTH_REQUIRED",
      hint,
      traceId,
      retryAfterSeconds,
    })
  }

  return new CliError(message, {
    exitCode: EXIT_ERROR,
    type: "api_error",
    code: reason ?? code ?? `HTTP_${status}`,
    traceId,
    retryAfterSeconds,
    ...(missingScopes ? { missingScopes } : {}),
  })
}

export function formatErrorEnvelope(error: unknown): {
  ok: false
  error: Record<string, unknown>
} {
  if (error instanceof CliError) {
    return {
      ok: false,
      error: {
        type: error.type,
        code: error.code,
        message: error.message,
        ...(error.hint ? { hint: error.hint } : {}),
        ...(error.risk ? { risk: error.risk } : {}),
        ...(error.missingScopes ? { missingScopes: error.missingScopes } : {}),
        ...(error.traceId ? { traceId: error.traceId } : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      },
    }
  }

  const message = error instanceof Error ? error.message : String(error)
  return {
    ok: false,
    error: {
      type: "unexpected_error",
      code: "UNEXPECTED_ERROR",
      message,
    },
  }
}
