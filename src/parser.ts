import { readFile } from "node:fs/promises"
import type { CatalogMethod, CatalogParam } from "./catalog.js"
import { CliError } from "./errors.js"
import { isRecord } from "./utils.js"

export type OutputFormat = "json" | "pretty" | "table"

export interface ParsedGlobalOptions {
  server?: string
  json: boolean
  format?: OutputFormat
  fields?: string[]
  dryRun: boolean
  confirmed: boolean
  help: boolean
  version: boolean
}

export interface Phase1ParseResult {
  globals: ParsedGlobalOptions
  remaining: string[]
}

export class UnknownMethodFlagError extends CliError {
  constructor(readonly flag: string) {
    super(`Unknown option "${flag}".`, { code: "UNKNOWN_FLAG" })
    this.name = "UnknownMethodFlagError"
  }
}

function parseFieldsCsv(raw: string): string[] {
  const fields = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  if (fields.length === 0) {
    throw new CliError("--fields requires at least one field name.", {
      code: "INVALID_FIELDS",
    })
  }
  return fields
}

function parseOutputFormat(raw: string): OutputFormat {
  if (raw === "json" || raw === "pretty" || raw === "table") {
    return raw
  }
  throw new CliError(`Invalid --format "${raw}". Expected one of: json, pretty, table.`, {
    code: "INVALID_FORMAT",
  })
}

export function extractGlobalOptions(argv: readonly string[]): Phase1ParseResult {
  const globals: ParsedGlobalOptions = {
    json: false,
    dryRun: false,
    confirmed: false,
    help: false,
    version: false,
  }
  const remaining: string[] = []

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue

    // Everything from "--" onward belongs exclusively to Phase 2 positional arguments.
    if (token === "--") {
      remaining.push(...argv.slice(index))
      break
    }

    if (token === "--json") {
      globals.json = true
      continue
    }
    if (token === "--dry-run") {
      globals.dryRun = true
      continue
    }
    if (token === "--yes" || token === "--confirm") {
      globals.confirmed = true
      continue
    }
    if (token === "-h" || token === "--help") {
      globals.help = true
      continue
    }
    if (token === "-v" || token === "-V" || token === "--version") {
      globals.version = true
      continue
    }

    if (token === "--server") {
      const value = argv[index + 1]
      if (value === undefined || value === "--") {
        throw new CliError("Missing value for --server <url>.", { code: "MISSING_FLAG_VALUE" })
      }
      globals.server = value
      index += 1
      continue
    }
    if (token.startsWith("--server=")) {
      const value = token.slice("--server=".length)
      if (!value) {
        throw new CliError("Missing value for --server=<url>.", { code: "MISSING_FLAG_VALUE" })
      }
      globals.server = value
      continue
    }

    if (token === "--format") {
      const value = argv[index + 1]
      if (value === undefined || value === "--") {
        throw new CliError("Missing value for --format <json|pretty|table>.", {
          code: "MISSING_FLAG_VALUE",
        })
      }
      globals.format = parseOutputFormat(value)
      index += 1
      continue
    }
    if (token.startsWith("--format=")) {
      globals.format = parseOutputFormat(token.slice("--format=".length))
      continue
    }

    if (token === "--fields") {
      const value = argv[index + 1]
      if (value === undefined || value === "--") {
        throw new CliError("Missing value for --fields <a,b,c>.", { code: "MISSING_FLAG_VALUE" })
      }
      globals.fields = parseFieldsCsv(value)
      index += 1
      continue
    }
    if (token.startsWith("--fields=")) {
      globals.fields = parseFieldsCsv(token.slice("--fields=".length))
      continue
    }

    remaining.push(token)
  }

  return { globals, remaining }
}

export function paramToFlagName(param: CatalogParam): string {
  if (param.flag?.startsWith("--")) return param.flag
  const kebab = param.name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()
  return `--${kebab}`
}

function coerceScalarParam(param: CatalogParam, raw: string, sourceLabel: string): unknown {
  switch (param.type) {
    case "string":
      return raw
    case "integer": {
      if (!/^-?\d+$/.test(raw.trim())) {
        throw new CliError(`Expected an integer for ${sourceLabel}, received "${raw}".`, {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }
      const num = Number(raw.trim())
      if (!Number.isSafeInteger(num)) {
        throw new CliError(`Integer out of safe range for ${sourceLabel}: "${raw}".`, {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }
      return num
    }
    case "number": {
      const trimmed = raw.trim()
      if (!trimmed) {
        throw new CliError(`Expected a number for ${sourceLabel}.`, {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }
      const num = Number(trimmed)
      if (!Number.isFinite(num)) {
        throw new CliError(`Expected a finite number for ${sourceLabel}, received "${raw}".`, {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }
      return num
    }
    case "boolean": {
      const lower = raw.trim().toLowerCase()
      if (lower === "true" || lower === "1") return true
      if (lower === "false" || lower === "0") return false
      throw new CliError(`Expected true or false for ${sourceLabel}, received "${raw}".`, {
        code: "INVALID_ARGUMENT_TYPE",
      })
    }
    case "string_array": {
      const items = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      return items
    }
    case "json": {
      try {
        return JSON.parse(raw)
      } catch (error) {
        throw new CliError(
          `Invalid JSON for ${sourceLabel}: ${error instanceof Error ? error.message : String(error)}`,
          { code: "INVALID_JSON_ARGUMENT" },
        )
      }
    }
  }
}

function looksLikeFlagToken(token: string): boolean {
  if (token === "-" || token === "--") return false
  if (token.startsWith("--")) return true
  if (token.startsWith("-") && !/^-\d+(\.\d+)?$/.test(token)) return true
  return false
}

function inspectRemainingTokens(
  tokens: readonly string[],
  startIndex: number,
  flagMap: ReadonlyMap<string, { param: CatalogParam; negated: boolean }>,
): { freePositionalCount: number; explicitParamNames: Set<string> } {
  let freePositionalCount = 0
  const explicitParamNames = new Set<string>()
  let afterDashDash = false

  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === undefined) continue
    if (!afterDashDash && tok === "--") {
      afterDashDash = true
      continue
    }
    if (afterDashDash || !looksLikeFlagToken(tok)) {
      freePositionalCount += 1
      continue
    }

    const eqIdx = tok.indexOf("=")
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok
    const hasInline = eqIdx >= 0
    const entry = flagMap.get(flagName)
    if (!entry) continue

    explicitParamNames.add(entry.param.name)
    if (entry.param.type === "boolean") {
      if (!entry.negated && !hasInline) {
        const next = tokens[i + 1]
        if (next === "true" || next === "false") i += 1
      }
      continue
    }
    if (!hasInline && i + 1 < tokens.length && tokens[i + 1] !== "--") {
      i += 1
    }
  }

  return { freePositionalCount, explicitParamNames }
}

export function parseDynamicMethodArgs(
  method: CatalogMethod,
  tokens: readonly string[],
): Record<string, unknown> {
  const flagMap = new Map<string, { param: CatalogParam; negated: boolean }>()
  for (const param of method.params) {
    const primaryFlag = paramToFlagName(param)
    flagMap.set(primaryFlag, { param, negated: false })
    if (param.type === "boolean") {
      const bare = primaryFlag.slice(2)
      flagMap.set(`--no-${bare}`, { param, negated: true })
    }
  }

  const args: Record<string, unknown> = {}
  const positionalTokens: string[] = []
  let afterDoubleDash = false

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) continue

    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true
      continue
    }

    if (afterDoubleDash || !looksLikeFlagToken(token)) {
      positionalTokens.push(token)
      continue
    }

    const eqIndex = token.indexOf("=")
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

    const entry = flagMap.get(flagName)
    if (!entry) {
      throw new UnknownMethodFlagError(flagName)
    }

    const { param, negated } = entry
    if (param.type === "boolean") {
      if (negated) {
        if (inlineValue !== undefined) {
          throw new CliError(`Option ${flagName} does not take a value.`, {
            code: "INVALID_ARGUMENT_TYPE",
          })
        }
        args[param.name] = false
        continue
      }
      if (inlineValue !== undefined) {
        args[param.name] = coerceScalarParam(param, inlineValue, flagName)
        continue
      }
      const next = tokens[index + 1]
      if (next === "true" || next === "false") {
        args[param.name] = next === "true"
        index += 1
        continue
      }
      args[param.name] = true
      continue
    }

    let rawValue = inlineValue
    if (rawValue === undefined) {
      const next = tokens[index + 1]
      if (next === undefined || next === "--") {
        throw new CliError(`Missing value for ${flagName}.`, { code: "MISSING_FLAG_VALUE" })
      }
      rawValue = next
      index += 1
    }

    if (param.type === "string_array") {
      const collectedItems = [...(coerceScalarParam(param, rawValue, flagName) as string[])]
      if (inlineValue === undefined) {
        while (index + 1 < tokens.length) {
          const peek = tokens[index + 1]
          if (peek === undefined || peek === "--" || looksLikeFlagToken(peek)) {
            break
          }
          const { freePositionalCount, explicitParamNames } = inspectRemainingTokens(
            tokens,
            index + 1,
            flagMap,
          )
          const pendingSinglePositionals = method.params.filter(
            (p) =>
              p.positional &&
              !p.variadic &&
              p.name !== param.name &&
              args[p.name] === undefined &&
              !explicitParamNames.has(p.name),
          ).length
          const unfilledPositionalNeeded = Math.max(
            0,
            pendingSinglePositionals - positionalTokens.length,
          )
          if (freePositionalCount <= unfilledPositionalNeeded) {
            break
          }
          index += 1
          collectedItems.push(...(coerceScalarParam(param, peek, flagName) as string[]))
        }
      }
      const prev = Array.isArray(args[param.name]) ? (args[param.name] as string[]) : []
      args[param.name] = [...prev, ...collectedItems]
    } else {
      args[param.name] = coerceScalarParam(param, rawValue, flagName)
    }
  }

  const positionalParams = method.params.filter((param) => param.positional)
  let posCursor = 0

  for (const param of positionalParams) {
    if (args[param.name] !== undefined) {
      continue
    }
    if (posCursor >= positionalTokens.length) {
      break
    }
    if (param.variadic) {
      const slice = positionalTokens.slice(posCursor)
      posCursor = positionalTokens.length
      if (param.type === "string_array") {
        const collected: string[] = []
        for (const item of slice) {
          if (item.includes(",")) {
            for (const part of item.split(",")) {
              const trimmed = part.trim()
              if (trimmed.length > 0) collected.push(trimmed)
            }
          } else {
            collected.push(item)
          }
        }
        args[param.name] = collected
      } else {
        args[param.name] = slice
      }
    } else {
      const raw = positionalTokens[posCursor] as string
      posCursor += 1
      args[param.name] = coerceScalarParam(param, raw, `<${param.name}>`)
    }
  }

  if (posCursor < positionalTokens.length) {
    throw new CliError(
      `Unexpected positional argument "${positionalTokens[posCursor]}" for "${method.domain} ${method.action}".`,
      { code: "UNEXPECTED_POSITIONAL_ARG" },
    )
  }

  for (const param of method.params) {
    if (!param.required) continue
    const val = args[param.name]
    const isEmptyArray = Array.isArray(val) && val.length === 0
    if (val === undefined || isEmptyArray) {
      const hintFlag = paramToFlagName(param)
      throw new CliError(
        `Missing required argument "${param.name}" (${param.positional ? `<${param.name}> or ${hintFlag}` : hintFlag}).`,
        { code: "MISSING_REQUIRED_ARG" },
      )
    }
  }

  return args
}

export interface AuthLoginCommandOptions {
  noWait: boolean
  complete: boolean
  waitSeconds?: number
  domains: string[]
  scopes: string[]
  replace: boolean
  tokenStdin: boolean
  noBrowser: boolean
}

export function parseAuthLoginArgs(tokens: readonly string[]): AuthLoginCommandOptions {
  const options: AuthLoginCommandOptions = {
    noWait: false,
    complete: false,
    domains: [],
    scopes: [],
    replace: false,
    tokenStdin: false,
    noBrowser: false,
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) continue

    if (token === "--no-wait") {
      options.noWait = true
      continue
    }
    if (token === "--complete") {
      options.complete = true
      continue
    }
    if (token === "--replace") {
      options.replace = true
      continue
    }
    if (token === "--token-stdin") {
      options.tokenStdin = true
      continue
    }
    if (token === "--no-browser") {
      options.noBrowser = true
      continue
    }

    const eqIdx = token.indexOf("=")
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    const inline = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    if (flag === "--wait-seconds") {
      const raw = inline ?? tokens[index + 1]
      if (inline === undefined) index += 1
      if (raw === undefined || !/^\d+$/.test(raw.trim())) {
        throw new CliError("--wait-seconds must be a non-negative integer.", {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }
      options.waitSeconds = Number(raw.trim())
      continue
    }

    if (flag === "--domain") {
      const raw = inline ?? tokens[index + 1]
      if (inline === undefined) index += 1
      if (!raw) {
        throw new CliError("Missing value for --domain.", { code: "MISSING_FLAG_VALUE" })
      }
      options.domains.push(raw)
      continue
    }

    if (flag === "--scope") {
      const raw = inline ?? tokens[index + 1]
      if (inline === undefined) index += 1
      if (!raw) {
        throw new CliError("Missing value for --scope.", { code: "MISSING_FLAG_VALUE" })
      }
      options.scopes.push(raw)
      continue
    }

    throw new CliError(`Unknown option "${token}" for "auth login".`, { code: "UNKNOWN_FLAG" })
  }

  if (options.noWait && options.complete) {
    throw new CliError("Cannot combine --no-wait and --complete in the same command.", {
      code: "CONFLICTING_FLAGS",
    })
  }
  if (options.tokenStdin && (options.noWait || options.complete)) {
    throw new CliError("Cannot combine --token-stdin with --no-wait or --complete.", {
      code: "CONFLICTING_FLAGS",
    })
  }

  return options
}

export async function parseJsonObjectOption(
  rawJson: string | undefined,
  label: string,
): Promise<Record<string, unknown>> {
  if (rawJson === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    throw new CliError(
      `${label} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { code: "INVALID_JSON_ARGUMENT" },
    )
  }
  if (!isRecord(parsed)) {
    throw new CliError(`${label} must be a JSON object.`, { code: "INVALID_JSON_ARGUMENT" })
  }
  return parsed
}

export async function parseCallInputArgs(options: {
  inline?: string
  file?: string
}): Promise<Record<string, unknown>> {
  if (options.inline !== undefined && options.file !== undefined) {
    throw new CliError("Provide either --input or --file, not both.", {
      code: "CONFLICTING_FLAGS",
    })
  }
  if (options.file !== undefined) {
    let content: string
    try {
      content = await readFile(options.file, "utf8")
    } catch (error) {
      throw new CliError(
        `Unable to read --file "${options.file}": ${error instanceof Error ? error.message : String(error)}`,
        { code: "FILE_READ_ERROR" },
      )
    }
    return parseJsonObjectOption(content, `--file (${options.file})`)
  }
  return parseJsonObjectOption(options.inline, "--input")
}
