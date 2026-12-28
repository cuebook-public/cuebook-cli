import type { CatalogMethod, CliCatalog } from "./catalog.js"
import { CLI_SCOPES, DEFAULT_SERVER_ORIGIN, VERSION } from "./constants.js"
import { formatErrorEnvelope } from "./errors.js"
import { type ParsedGlobalOptions, paramToFlagName } from "./parser.js"
import { isRecord } from "./utils.js"

export interface WritableOutputLike {
  write(chunk: string): unknown
}

function getNestedValue(source: Record<string, unknown>, pathParts: readonly string[]): unknown {
  let current: unknown = source
  for (let idx = 0; idx < pathParts.length; idx += 1) {
    const part = pathParts[idx] as string
    if (Array.isArray(current)) {
      return current.map((item) =>
        isRecord(item) ? getNestedValue(item, pathParts.slice(idx)) : undefined,
      )
    }
    if (!isRecord(current) || !(part in current)) {
      return undefined
    }
    current = current[part]
  }
  return current
}

function projectSingleObject(
  record: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in record) {
      projected[field] = record[field]
      continue
    }
    if (field.includes(".")) {
      const parts = field.split(".").filter(Boolean)
      const val = getNestedValue(record, parts)
      if (val !== undefined) {
        projected[field] = val
      }
    }
  }
  return projected
}

export function projectDataFields(data: unknown, fields: readonly string[] | undefined): unknown {
  if (!fields || fields.length === 0) return data
  if (Array.isArray(data)) {
    return data.map((item) => (isRecord(item) ? projectSingleObject(item, fields) : item))
  }
  if (isRecord(data)) {
    const direct = projectSingleObject(data, fields)
    if (Object.keys(direct).length > 0) {
      return direct
    }
    // Convenience: if data wraps an array property like { items: [...] } or { quotes: [...] }, project inside it.
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value) && value.some((el) => isRecord(el))) {
        return {
          [key]: value.map((el) => (isRecord(el) ? projectSingleObject(el, fields) : el)),
        }
      }
    }
    return direct
  }
  return data
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "-"
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

export function renderAsciiTable(data: unknown): string {
  let rowsSource: Record<string, unknown>[] = []
  if (Array.isArray(data)) {
    rowsSource = data.filter(isRecord)
  } else if (isRecord(data)) {
    const firstArray = Object.values(data).find(
      (val): val is unknown[] => Array.isArray(val) && val.some(isRecord),
    )
    if (firstArray) {
      rowsSource = firstArray.filter(isRecord)
    } else {
      rowsSource = [data]
    }
  }

  if (rowsSource.length === 0) {
    return JSON.stringify(data, null, 2)
  }

  const columns: string[] = []
  for (const row of rowsSource) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key)
    }
  }

  const widths = columns.map((col) => {
    const maxCell = Math.max(
      col.length,
      ...rowsSource.map((row) => Math.min(64, formatCell(row[col]).length)),
    )
    return maxCell
  })

  const header = columns
    .map((col, idx) => col.toUpperCase().padEnd(widths[idx] ?? col.length))
    .join("  ")
  const divider = widths.map((w) => "-".repeat(w)).join("  ")
  const lines = [header, divider]

  for (const row of rowsSource) {
    const cells = columns.map((col, idx) => {
      const width = widths[idx] ?? col.length
      const raw = formatCell(row[col])
      const clipped = raw.length > 64 ? `${raw.slice(0, 63)}…` : raw
      return clipped.padEnd(width)
    })
    lines.push(cells.join("  "))
  }

  return lines.join("\n")
}

export function writeEnvelopeOutput(
  envelope: Record<string, unknown>,
  globals: ParsedGlobalOptions,
  stdout: WritableOutputLike = process.stdout,
): void {
  if (!globals.json && globals.format === "table") {
    const payload = "data" in envelope ? envelope.data : envelope
    stdout.write(`${renderAsciiTable(payload)}\n`)
    return
  }
  stdout.write(`${JSON.stringify(envelope, null, 2)}\n`)
}

export function writeStderrError(
  error: unknown,
  stderr: WritableOutputLike = process.stderr,
): void {
  const envelope = formatErrorEnvelope(error)
  stderr.write(`${JSON.stringify(envelope, null, 2)}\n`)
}

export function renderMainHelp(): string {
  return `Cuebook CLI (cbk) v${VERSION} — Real-time market intelligence for humans and AI agents

Usage:
  cbk <domain> [+]<action> [args...] [global-options]
  cbk <meta-command> [options]

Meta Commands:
  auth login              Authorize via Device Code (--no-wait / --complete) or --token-stdin
  auth status [--offline] Inspect local and remote session status
  auth logout             Revoke active CLI token and delete local credentials
  whoami                  Query authenticated identity, scopes, and Pro access tier
  schema [target]         Inspect live command catalog, domain methods, or method parameter schema
  tools list              List all exposed methods in the live Cuebook catalog
  call <method>           Invoke any catalog method by ID (--input <json> | --file <path>)
  api <GET|POST|DELETE> <path>  Send raw same-origin API request (--params <json> | --data <json>)
  doctor                  Run structured connectivity, auth, and Pro subscription diagnostics

Domains:
  market    Quotes, candles, technicals, flow, overview, options, short interest, ETF flows, crypto derivatives, and screener
  assets    Search, profile, 10-K chain, financials, discussion, lockups, DeFi on-chain, ETFs, comps, Form D private firms, guidance, and estimates
  filings   Company announcements, regulatory filings, and segmented earnings call transcripts
  smart     13F holders, Form 4 insiders, Form 144 notices, Congress trades, person profiles, and on-chain whale flows
  kol       Bull/bear stance ratios, recent stance shifts, and KOL track records
  scout     Hot event clusters, Cue feed, external web search, Polymarket odds, and structured market opportunities
  calendar  Upcoming earnings/lockups/FDA/corporate catalysts, IPO schedules, macro releases, vintages, and Fed nowcasts
  pack      One-shot workflows: +ticker dossier, +story timeline, +variant check
  me        Personal watchlist, followed assets & KOLs, and saved Cues
  watch     Compile, create, list, and stop asset watch sentinels

Global Options:
  --server <url>              Override Cuebook server origin (default: ${DEFAULT_SERVER_ORIGIN})
  --json                      Emit machine-readable JSON envelope
  --format <json|pretty|table> Select output presentation format
  --fields <a,b,c>            Project specific fields from response data
  --dry-run                   Validate and preview without mutating state
  --yes, --confirm            Confirm state-modifying operations
  -h, --help                  Show help for CLI, domain, or action
  -v, -V, --version           Print CLI version

Scopes (${CLI_SCOPES.length}):
  ${CLI_SCOPES.join(", ")}

Environment:
  CUEBOOK_SERVER_URL          Override Cuebook server origin
  CUEBOOK_ACCESS_TOKEN        Provide an external Bearer token (never written to disk)
  CUEBOOK_CONFIG_DIR          Override local credential/cache directory (~/.config/cuebook)
  CUEBOOK_ALLOW_CUSTOM_SERVER Set to 1 to allow sending Authorization headers to custom origins
`
}

export function renderDomainHelp(domain: string, methods: readonly CatalogMethod[]): string {
  const lines = [
    `Cuebook CLI — "${domain}" domain commands`,
    "",
    "Usage:",
    `  cbk ${domain} <action> [args...] [options]`,
    "",
    "Actions:",
  ]
  const actionWidth = Math.max(
    8,
    ...methods.map((m) => (m.shortcut ? `+${m.action}` : m.action).length),
  )
  for (const method of methods) {
    const label = method.shortcut ? `+${method.action}` : method.action
    const riskBadge = method.risk === "read" ? "" : ` [${method.risk}: requires --yes]`
    lines.push(`  ${label.padEnd(actionWidth)}  ${method.summary}${riskBadge}`)
  }
  lines.push("", `Run "cbk ${domain} <action> --help" for detailed parameter options.`)
  return `${lines.join("\n")}\n`
}

export function renderMethodHelp(method: CatalogMethod): string {
  const posUsage = method.params
    .filter((p) => p.positional)
    .map((p) => {
      const inner = p.variadic ? `${p.name}...` : p.name
      return p.required ? `<${inner}>` : `[${inner}]`
    })
    .join(" ")
  const actionDisplay = method.shortcut ? `[+]${method.action}` : method.action
  const lines = [
    `cbk ${method.domain} ${actionDisplay}${posUsage ? ` ${posUsage}` : ""}`,
    "",
    `Summary:  ${method.summary}`,
    `Method:   ${method.id}`,
    `Risk:     ${method.risk}${method.risk !== "read" ? " (requires --yes)" : ""}`,
    `Scopes:   ${method.requiredScopes.join(", ") || "none"}`,
  ]

  if (method.params.length > 0) {
    lines.push("", "Parameters:")
    for (const param of method.params) {
      const flag = paramToFlagName(param)
      const posTag = param.positional ? (param.variadic ? " (positional...)" : " (positional)") : ""
      const reqTag = param.required ? " [required]" : ""
      const defTag =
        param.default !== undefined ? ` [default: ${JSON.stringify(param.default)}]` : ""
      lines.push(
        `  ${flag} <${param.type}>${posTag}${reqTag}${defTag}${param.description ? ` — ${param.description}` : ""}`,
      )
    }
  }

  if (method.examples && method.examples.length > 0) {
    lines.push("", "Examples:")
    for (const ex of method.examples) {
      lines.push(`  $ ${ex}`)
    }
  }

  return `${lines.join("\n")}\n`
}

export function renderCatalogToolTable(catalog: CliCatalog): string {
  const rows = catalog.methods.map((method) => ({
    command: `${method.domain} ${method.shortcut ? `+${method.action}` : method.action}`,
    method: method.id,
    risk: method.risk,
    scopes: method.requiredScopes.join(","),
    summary: method.summary,
  }))
  return renderAsciiTable(rows)
}
