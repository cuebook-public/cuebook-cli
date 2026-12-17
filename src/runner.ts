import { join } from "node:path"
import { runAuthLogin, runAuthLogout, runAuthStatus } from "./auth-flow.js"
import {
  CatalogManager,
  type FetchLike,
  findCatalogMethod,
  findCatalogMethodById,
  type MethodRiskLevel,
} from "./catalog.js"
import {
  CatalogCacheStore,
  ConfigStore,
  PendingAuthStore,
  resolveConfigDir,
} from "./config-store.js"
import { CLIENT_LABEL, filterValidCliScopes, resolveServerOrigin, VERSION } from "./constants.js"
import { executeDoctor, renderDoctorTextReport } from "./doctor.js"
import { CliError, confirmationRequiredError, EXIT_ERROR, EXIT_OK } from "./errors.js"
import { getCliErrorHttpStatus, performAuthenticatedJsonRequest } from "./http-client.js"
import {
  projectDataFields,
  renderCatalogToolTable,
  renderDomainHelp,
  renderMainHelp,
  renderMethodHelp,
  type WritableOutputLike,
  writeEnvelopeOutput,
  writeStderrError,
} from "./output.js"
import {
  extractGlobalOptions,
  type ParsedGlobalOptions,
  parseAuthLoginArgs,
  parseCallInputArgs,
  parseDynamicMethodArgs,
  parseJsonObjectOption,
  UnknownMethodFlagError,
} from "./parser.js"
import type { RefreshLockOptions } from "./refresh-lock.js"
import { isRecord } from "./utils.js"

const PARSE_MISMATCH_REVALIDATE_CODES = new Set([
  "UNEXPECTED_POSITIONAL_ARG",
  "MISSING_REQUIRED_ARG",
  "INVALID_ARGUMENT_TYPE",
])

const REPLAYABLE_SCHEMA_MISMATCH_STATUSES = new Set([400, 404, 409, 422])

function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(",")}]`
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

function normalizeWhoamiResponseBody(body: unknown): unknown {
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

export interface CliRuntimeDeps {
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  stdout?: WritableOutputLike
  stderr?: WritableOutputLike
  stdin?: AsyncIterable<Uint8Array | string>
  openBrowser?: (url: string) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  configDir?: string
  lockOptions?: RefreshLockOptions
}

interface InvokeExecutionParams {
  methodId: string
  risk: MethodRiskLevel
  args: Record<string, unknown>
  globals: ParsedGlobalOptions
  serverOrigin: string
  configStore: ConfigStore
  deps: CliRuntimeDeps
  stdout: WritableOutputLike
  catalogSchemaVersion?: string
  onSchemaVersionObserved?: (schemaVersion: string) => Promise<void>
}

async function executeInvokeMethod(params: InvokeExecutionParams): Promise<number> {
  // Fail-closed local write guard BEFORE touching refresh lock or network!
  if (params.risk !== "read" && !params.globals.confirmed && !params.globals.dryRun) {
    throw confirmationRequiredError(params.methodId, params.risk)
  }

  const { body, responseSchemaVersion } = await performAuthenticatedJsonRequest({
    serverOrigin: params.serverOrigin,
    method: "POST",
    pathWithQuery: "/api/v1/cli/invoke",
    body: {
      method: params.methodId,
      args: params.args,
      confirmed: params.globals.confirmed,
      dryRun: params.globals.dryRun,
    },
    allowRetry: params.risk === "read",
    actionLabel: params.methodId,
    store: params.configStore,
    env: params.deps.env,
    fetchImpl: params.deps.fetchImpl,
    now: params.deps.now,
    lockOptions: params.deps.lockOptions,
    onSchemaVersionObserved: params.onSchemaVersionObserved,
  })

  const invokeBody = isRecord(body) ? body : {}
  const rawData = "data" in invokeBody ? invokeBody.data : invokeBody
  const projectedData = projectDataFields(rawData, params.globals.fields)
  const citations = Array.isArray(invokeBody.citations) ? invokeBody.citations : []
  const warnings = Array.isArray(invokeBody.warnings) ? invokeBody.warnings : []

  const bodySchemaVersion =
    typeof invokeBody.schemaVersion === "string" && invokeBody.schemaVersion.trim().length > 0
      ? invokeBody.schemaVersion.trim()
      : undefined
  const headerSchemaVersion =
    typeof responseSchemaVersion === "string" && responseSchemaVersion.trim().length > 0
      ? responseSchemaVersion.trim()
      : undefined
  const fallbackCatalogVersion =
    typeof params.catalogSchemaVersion === "string" && params.catalogSchemaVersion.trim().length > 0
      ? params.catalogSchemaVersion.trim()
      : undefined
  const resolvedSchemaVersion = bodySchemaVersion ?? headerSchemaVersion ?? fallbackCatalogVersion

  const meta: Record<string, unknown> = {
    method: typeof invokeBody.method === "string" ? invokeBody.method : params.methodId,
    ...(resolvedSchemaVersion ? { schemaVersion: resolvedSchemaVersion } : {}),
    ...(typeof invokeBody.asOf === "string" ? { asOf: invokeBody.asOf } : {}),
    ...(typeof invokeBody.accessTier === "string" ? { accessTier: invokeBody.accessTier } : {}),
    ...(invokeBody.dryRun === true || params.globals.dryRun ? { dryRun: true } : {}),
  }

  writeEnvelopeOutput(
    {
      ok: true,
      identity: "user",
      data: projectedData,
      citations,
      warnings,
      meta,
    },
    params.globals,
    params.stdout,
  )

  return EXIT_OK
}

function parseCallSubcommand(tokens: readonly string[]): {
  methodId: string
  inline?: string
  file?: string
} {
  let methodId: string | undefined
  let inline: string | undefined
  let file: string | undefined

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    if (token === "--input") {
      const next = tokens[i + 1]
      if (next === undefined) {
        throw new CliError("Missing value for --input <json>.", { code: "MISSING_FLAG_VALUE" })
      }
      inline = next
      i += 1
      continue
    }
    if (token.startsWith("--input=")) {
      inline = token.slice("--input=".length)
      continue
    }
    if (token === "--file") {
      const next = tokens[i + 1]
      if (next === undefined) {
        throw new CliError("Missing value for --file <path>.", { code: "MISSING_FLAG_VALUE" })
      }
      file = next
      i += 1
      continue
    }
    if (token.startsWith("--file=")) {
      file = token.slice("--file=".length)
      continue
    }
    if (token.startsWith("-")) {
      throw new CliError(`Unknown option "${token}" for "call".`, { code: "UNKNOWN_FLAG" })
    }
    if (!methodId) {
      methodId = token
      continue
    }
    throw new CliError(`Unexpected argument "${token}" for "call".`, {
      code: "UNEXPECTED_POSITIONAL_ARG",
    })
  }

  if (!methodId) {
    throw new CliError("Missing required <method> argument for 'cbk call <method>'.", {
      code: "MISSING_REQUIRED_ARG",
    })
  }

  return { methodId, inline, file }
}

function parseApiSubcommand(tokens: readonly string[]): {
  httpMethod: "GET" | "POST" | "DELETE"
  rawPath: string
  paramsJson?: string
  dataJson?: string
} {
  const positionals: string[] = []
  let paramsJson: string | undefined
  let dataJson: string | undefined

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue

    if (token === "--params") {
      const next = tokens[i + 1]
      if (next === undefined) {
        throw new CliError("Missing value for --params <json>.", { code: "MISSING_FLAG_VALUE" })
      }
      paramsJson = next
      i += 1
      continue
    }
    if (token.startsWith("--params=")) {
      paramsJson = token.slice("--params=".length)
      continue
    }

    if (token === "--data") {
      const next = tokens[i + 1]
      if (next === undefined) {
        throw new CliError("Missing value for --data <json>.", { code: "MISSING_FLAG_VALUE" })
      }
      dataJson = next
      i += 1
      continue
    }
    if (token.startsWith("--data=")) {
      dataJson = token.slice("--data=".length)
      continue
    }

    if (token.startsWith("-")) {
      throw new CliError(`Unknown option "${token}" for "api".`, { code: "UNKNOWN_FLAG" })
    }

    positionals.push(token)
  }

  const rawMethod = positionals[0]?.toUpperCase()
  const rawPath = positionals[1]

  if (!rawMethod || !rawPath) {
    throw new CliError(
      "Usage: cbk api <GET|POST|DELETE> <path> [--params <json>] [--data <json>]",
      {
        code: "MISSING_REQUIRED_ARG",
      },
    )
  }
  if (positionals.length > 2) {
    throw new CliError(`Unexpected positional argument "${positionals[2]}" for "api".`, {
      code: "UNEXPECTED_POSITIONAL_ARG",
    })
  }
  if (rawMethod !== "GET" && rawMethod !== "POST" && rawMethod !== "DELETE") {
    throw new CliError(
      `Unsupported HTTP method "${positionals[0]}". Allowed methods: GET, POST, DELETE.`,
      { code: "INVALID_HTTP_METHOD" },
    )
  }

  // Enforce single leading "/" and forbid "//", "/\", or control characters.
  if (
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.startsWith("/\\") ||
    /[\r\n]/.test(rawPath)
  ) {
    throw new CliError(
      `API <path> must start with a single '/' and stay on the same origin (received "${rawPath}").`,
      { code: "INVALID_API_PATH" },
    )
  }

  return {
    httpMethod: rawMethod,
    rawPath,
    paramsJson,
    dataJson,
  }
}

export async function runCli(
  rawArgv: readonly string[],
  deps: CliRuntimeDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr

  try {
    const { globals, remaining } = extractGlobalOptions(rawArgv)

    if (globals.version) {
      stdout.write(`${VERSION}\n`)
      return EXIT_OK
    }

    if (remaining.length === 0) {
      stdout.write(renderMainHelp())
      return EXIT_OK
    }

    const head = remaining[0] as string
    if (head === "--" || head.startsWith("-")) {
      if (globals.help) {
        stdout.write(renderMainHelp())
        return EXIT_OK
      }
      throw new CliError(`Unknown option or command "${head}".`, {
        code: "UNKNOWN_COMMAND",
        hint: "Run: cbk --help",
      })
    }

    const serverOrigin = resolveServerOrigin(globals.server, env)
    const configDir = deps.configDir ?? resolveConfigDir(env)
    const configStore = new ConfigStore(join(configDir, "credentials.json"))
    const pendingStore = new PendingAuthStore(join(configDir, "pending-auth.json"))
    const catalogCacheStore = new CatalogCacheStore(join(configDir, "catalog-cache.json"))

    const catalogManager = new CatalogManager({
      serverOrigin,
      cacheStore: catalogCacheStore,
      fetchImpl: deps.fetchImpl,
      userAgent: CLIENT_LABEL,
      now: deps.now,
    })

    const onSchemaVersionObserved = async (observedVersion: string): Promise<void> => {
      await catalogManager.reloadForObservedSchemaVersion(observedVersion)
    }

    const authDeps = {
      serverOrigin,
      configStore,
      pendingStore,
      env,
      fetchImpl: deps.fetchImpl,
      stdin: deps.stdin,
      stderr,
      openBrowser: deps.openBrowser,
      sleep: deps.sleep,
      now: deps.now,
      lockOptions: deps.lockOptions,
    }

    // 1. Meta command: auth
    if (head === "auth") {
      const sub = remaining[1]
      if (!sub || globals.help) {
        stdout.write(
          `Usage:
  cbk auth login [--no-wait] [--complete] [--wait-seconds <n>] [--domain <d1,d2|all>] [--scope <s1,s2>] [--replace] [--token-stdin] [--no-browser]
  cbk auth status [--offline]
  cbk auth logout
`,
        )
        return EXIT_OK
      }

      const subArgs = remaining.slice(2)
      if (sub === "login") {
        const loginOpts = parseAuthLoginArgs(subArgs)
        const envelope = await runAuthLogin(loginOpts, authDeps)
        writeEnvelopeOutput(envelope, globals, stdout)
        return EXIT_OK
      }

      if (sub === "status") {
        let offline = false
        for (const tok of subArgs) {
          if (tok === "--offline") offline = true
          else {
            throw new CliError(`Unknown option "${tok}" for "auth status".`, {
              code: "UNKNOWN_FLAG",
            })
          }
        }
        const envelope = await runAuthStatus(offline, authDeps)
        writeEnvelopeOutput(envelope, globals, stdout)
        return EXIT_OK
      }

      if (sub === "logout") {
        if (subArgs.length > 0) {
          throw new CliError(`Unexpected argument "${subArgs[0]}" for "auth logout".`, {
            code: "UNKNOWN_FLAG",
          })
        }
        const envelope = await runAuthLogout(authDeps)
        writeEnvelopeOutput(envelope, globals, stdout)
        return EXIT_OK
      }

      throw new CliError(`Unknown auth subcommand "${sub}". Expected: login, status, logout.`, {
        code: "UNKNOWN_COMMAND",
      })
    }

    // 2. Meta command: whoami
    if (head === "whoami") {
      if (globals.help) {
        stdout.write("Usage: cbk whoami [--json]\n")
        return EXIT_OK
      }
      if (remaining.length > 1) {
        throw new CliError(`Unexpected argument "${remaining[1]}" for "whoami".`, {
          code: "UNEXPECTED_POSITIONAL_ARG",
        })
      }
      const { body } = await performAuthenticatedJsonRequest({
        serverOrigin,
        method: "GET",
        pathWithQuery: "/api/v1/cli/whoami",
        allowRetry: true,
        actionLabel: "GET /api/v1/cli/whoami",
        store: configStore,
        env,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        lockOptions: deps.lockOptions,
        onSchemaVersionObserved,
      })
      const envelope: Record<string, unknown> = {
        ok: true,
        identity: "user",
        data: projectDataFields(normalizeWhoamiResponseBody(body), globals.fields),
      }
      writeEnvelopeOutput(envelope, globals, stdout)
      return EXIT_OK
    }

    // 3. Meta command: tools list
    if (head === "tools") {
      const sub = remaining[1]
      if (globals.help) {
        stdout.write("Usage: cbk tools list [--json] [--format table]\n")
        return EXIT_OK
      }
      if (sub !== "list" || remaining.length > 2) {
        throw new CliError("Usage: cbk tools list", { code: "UNKNOWN_COMMAND" })
      }
      const catalog = await catalogManager.revalidateCatalog()
      if (!globals.json && globals.format === "table") {
        stdout.write(`${renderCatalogToolTable(catalog)}\n`)
        return EXIT_OK
      }
      writeEnvelopeOutput(
        {
          ok: true,
          data: {
            schemaVersion: catalog.schemaVersion,
            serviceVersion: catalog.serviceVersion,
            methods: projectDataFields(catalog.methods, globals.fields),
          },
        },
        globals,
        stdout,
      )
      return EXIT_OK
    }

    // 4. Meta command: schema [domain_or_method]
    if (head === "schema") {
      if (globals.help) {
        stdout.write("Usage: cbk schema [domain | method_id | <domain> <action>]\n")
        return EXIT_OK
      }
      const args = remaining.slice(1)
      if (args.length > 2) {
        throw new CliError(`Unexpected argument "${args[2]}" for "schema".`, {
          code: "UNEXPECTED_POSITIONAL_ARG",
        })
      }
      const catalog = await catalogManager.revalidateCatalog()

      if (args.length === 0) {
        const domains = Array.from(new Set(catalog.methods.map((m) => m.domain)))
        writeEnvelopeOutput(
          {
            ok: true,
            data: {
              schemaVersion: catalog.schemaVersion,
              serviceVersion: catalog.serviceVersion,
              domains,
              methods: projectDataFields(catalog.methods, globals.fields),
            },
          },
          globals,
          stdout,
        )
        return EXIT_OK
      }

      const resolveSchemaTarget = () => {
        if (args.length === 2) {
          const matched = findCatalogMethod(catalog, args[0] as string, args[1] as string)
          return matched ? { kind: "method" as const, method: matched } : null
        }
        const single = args[0] as string
        const byId = findCatalogMethodById(catalog, single)
        if (byId) return { kind: "method" as const, method: byId }

        const dotParts = single.split(".")
        if (dotParts.length === 2 && dotParts[0] && dotParts[1]) {
          const byShortPair = findCatalogMethod(catalog, dotParts[0], dotParts[1])
          if (byShortPair) return { kind: "method" as const, method: byShortPair }
        }

        const domainMethods = catalog.methods.filter((m) => m.domain === single)
        if (domainMethods.length > 0) {
          return { kind: "domain" as const, domain: single, methods: domainMethods }
        }
        return null
      }

      const resolved = resolveSchemaTarget()

      if (!resolved) {
        throw new CliError(`Unknown schema target "${args.join(" ")}".`, {
          code: "UNKNOWN_SCHEMA_TARGET",
          hint: "Run: cbk tools list",
        })
      }

      const data =
        resolved.kind === "method"
          ? projectDataFields(resolved.method, globals.fields)
          : {
              domain: resolved.domain,
              methods: projectDataFields(resolved.methods, globals.fields),
            }

      writeEnvelopeOutput({ ok: true, data }, globals, stdout)
      return EXIT_OK
    }

    // 5. Meta command: call <method> [--input <json>] [--file <path>]
    if (head === "call") {
      if (globals.help) {
        stdout.write("Usage: cbk call <method> [--input <json>] [--file <path>] [--yes]\n")
        return EXIT_OK
      }
      const { methodId, inline, file } = parseCallSubcommand(remaining.slice(1))
      const callArgs = await parseCallInputArgs({ inline, file })

      let risk: MethodRiskLevel = "write"
      let catalogSchemaVersion: string | undefined
      try {
        let catalog = await catalogManager.getCatalog(false)
        catalogSchemaVersion = catalog.schemaVersion
        let method = findCatalogMethodById(catalog, methodId)
        if (!method && !catalogManager.hasFetchedLive()) {
          catalog = await catalogManager.revalidateCatalog()
          catalogSchemaVersion = catalog.schemaVersion
          method = findCatalogMethodById(catalog, methodId)
        }
        if (method) {
          risk = method.risk
        }
      } catch (catalogErr) {
        // If unconfirmed, fail closed with exit 10 even when offline; if confirmed, propagate real network error on invoke.
        if (!globals.confirmed && !globals.dryRun) {
          throw confirmationRequiredError(methodId, "write")
        }
        if (catalogErr instanceof CliError && catalogErr.code !== "NETWORK_ERROR") {
          throw catalogErr
        }
      }

      return await executeInvokeMethod({
        methodId,
        risk,
        args: callArgs,
        globals,
        serverOrigin,
        configStore,
        deps,
        stdout,
        catalogSchemaVersion,
        onSchemaVersionObserved,
      })
    }

    // 6. Meta command: api <GET|POST|DELETE> <path> [--params <json>] [--data <json>]
    if (head === "api") {
      if (globals.help) {
        stdout.write(
          "Usage: cbk api <GET|POST|DELETE> <path> [--params <json>] [--data <json>] [--yes]\n",
        )
        return EXIT_OK
      }
      const { httpMethod, rawPath, paramsJson, dataJson } = parseApiSubcommand(remaining.slice(1))

      if (httpMethod === "GET" && dataJson !== undefined) {
        throw new CliError("GET requests cannot include --data; use --params <json> instead.", {
          code: "INVALID_ARGUMENT_TYPE",
        })
      }

      const targetUrl = new URL(rawPath, serverOrigin)
      if (targetUrl.origin !== serverOrigin) {
        throw new CliError(
          `Cross-origin API path "${rawPath}" is forbidden (resolved origin ${targetUrl.origin} !== ${serverOrigin}).`,
          { code: "CROSS_ORIGIN_PATH_FORBIDDEN" },
        )
      }

      if (paramsJson !== undefined) {
        const queryObj = await parseJsonObjectOption(paramsJson, "--params")
        for (const [key, val] of Object.entries(queryObj)) {
          if (val === undefined || val === null) continue
          if (Array.isArray(val)) {
            for (const item of val) {
              if (item !== undefined && item !== null) {
                targetUrl.searchParams.append(key, String(item))
              }
            }
          } else {
            targetUrl.searchParams.set(key, String(val))
          }
        }
      }

      let parsedData: unknown
      if (dataJson !== undefined) {
        try {
          parsedData = JSON.parse(dataJson)
        } catch (error) {
          throw new CliError(
            `--data must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            { code: "INVALID_JSON_ARGUMENT" },
          )
        }
      }

      const pathWithQuery = `${targetUrl.pathname}${targetUrl.search}`
      const actionLabel = `${httpMethod} ${targetUrl.pathname}`

      if (httpMethod !== "GET" && !globals.confirmed && !globals.dryRun) {
        throw confirmationRequiredError(actionLabel, "write")
      }

      if (globals.dryRun) {
        writeEnvelopeOutput(
          {
            ok: true,
            dryRun: true,
            data: {
              method: httpMethod,
              url: targetUrl.toString(),
              body: parsedData ?? null,
            },
          },
          globals,
          stdout,
        )
        return EXIT_OK
      }

      const { body } = await performAuthenticatedJsonRequest({
        serverOrigin,
        method: httpMethod,
        pathWithQuery,
        ...(parsedData !== undefined ? { body: parsedData } : {}),
        allowRetry: httpMethod === "GET",
        actionLabel,
        store: configStore,
        env,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        lockOptions: deps.lockOptions,
        onSchemaVersionObserved,
      })

      writeEnvelopeOutput(
        {
          ok: true,
          identity: "user",
          data: projectDataFields(body, globals.fields),
        },
        globals,
        stdout,
      )
      return EXIT_OK
    }

    // 7. Meta command: doctor
    if (head === "doctor") {
      if (globals.help) {
        stdout.write("Usage: cbk doctor [--server <url>] [--json] [--format table]\n")
        return EXIT_OK
      }
      if (remaining.length > 1) {
        throw new CliError(`Unexpected argument "${remaining[1]}" for "doctor".`, {
          code: "UNEXPECTED_POSITIONAL_ARG",
        })
      }
      const diagnosis = await executeDoctor({
        serverOrigin,
        configStore,
        catalogCacheStore,
        env,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        lockOptions: deps.lockOptions,
      })
      if (!globals.json && globals.format === "table") {
        stdout.write(`${renderDoctorTextReport(diagnosis.envelope)}\n`)
        return diagnosis.exitCode
      }
      writeEnvelopeOutput(diagnosis.envelope, globals, stdout)
      return diagnosis.exitCode
    }

    // 8. Dynamic business command: <domain> [+]<action> [args...]
    const domain = head
    const rawAction = remaining[1]

    if (!rawAction || rawAction === "--" || rawAction.startsWith("-")) {
      let catalog = globals.help
        ? await catalogManager.revalidateCatalog()
        : await catalogManager.getCatalog(false)
      let domainMethods = catalog.methods.filter((m) => m.domain === domain)
      if (domainMethods.length === 0 && !catalogManager.hasFetchedLive()) {
        catalog = await catalogManager.revalidateCatalog()
        domainMethods = catalog.methods.filter((m) => m.domain === domain)
      }
      if (domainMethods.length === 0) {
        throw new CliError(`Unknown command or domain "${domain}".`, {
          code: "UNKNOWN_COMMAND",
          hint: "Run: cbk tools list",
        })
      }
      if (globals.help) {
        stdout.write(renderDomainHelp(domain, domainMethods))
        return EXIT_OK
      }
      const actionsList = domainMethods.map((m) => (m.shortcut ? `+${m.action}` : m.action))
      throw new CliError(
        `Missing action for domain "${domain}". Available actions: ${actionsList.join(", ")}`,
        {
          code: "MISSING_ACTION",
          hint: `Run: cbk ${domain} --help`,
        },
      )
    }

    if (globals.help) {
      const catalog = await catalogManager.revalidateCatalog()
      const method = findCatalogMethod(catalog, domain, rawAction)
      if (!method) {
        throw new CliError(`Unknown command "${domain} ${rawAction}".`, {
          code: "UNKNOWN_COMMAND",
          hint: `Run: cbk ${domain} --help`,
        })
      }
      stdout.write(renderMethodHelp(method))
      return EXIT_OK
    }

    let catalog = await catalogManager.getCatalog(false)
    let method = findCatalogMethod(catalog, domain, rawAction)
    if (!method && !catalogManager.hasFetchedLive()) {
      catalog = await catalogManager.revalidateCatalog()
      method = findCatalogMethod(catalog, domain, rawAction)
    }

    if (!method) {
      throw new CliError(`Unknown command "${domain} ${rawAction}".`, {
        code: "UNKNOWN_COMMAND",
        hint: "Run: cbk tools list",
      })
    }

    const actionTokens = remaining.slice(2)
    let parsedArgs: Record<string, unknown>
    try {
      parsedArgs = parseDynamicMethodArgs(method, actionTokens)
    } catch (error) {
      const shouldRevalidateOnParseError =
        !catalogManager.hasFetchedLive() &&
        (error instanceof UnknownMethodFlagError ||
          (error instanceof CliError && PARSE_MISMATCH_REVALIDATE_CODES.has(error.code)))

      if (shouldRevalidateOnParseError) {
        const refreshed = await catalogManager.revalidateCatalog()
        catalog = refreshed
        const updatedMethod = findCatalogMethod(refreshed, domain, rawAction)
        if (!updatedMethod) {
          throw new CliError(
            `Command "${domain} ${rawAction}" is no longer available in Cuebook schema v${refreshed.schemaVersion}.`,
            {
              code: "UNKNOWN_COMMAND",
              hint: "Run: cbk tools list",
            },
          )
        }
        method = updatedMethod
        parsedArgs = parseDynamicMethodArgs(method, actionTokens)
      } else {
        throw error
      }
    }

    const catalogVersionBeforeInvoke = catalog.schemaVersion
    try {
      return await executeInvokeMethod({
        methodId: method.id,
        risk: method.risk,
        args: parsedArgs,
        globals,
        serverOrigin,
        configStore,
        deps,
        stdout,
        catalogSchemaVersion: catalog.schemaVersion,
        onSchemaVersionObserved,
      })
    } catch (error) {
      const latestCatalog = catalogManager.getObservedReloadedCatalog()
      if (
        error instanceof CliError &&
        latestCatalog !== null &&
        latestCatalog.schemaVersion !== catalogVersionBeforeInvoke
      ) {
        const updatedMethod = findCatalogMethod(latestCatalog, domain, rawAction)
        if (!updatedMethod) {
          throw new CliError(
            `Command "${domain} ${rawAction}" is no longer available in Cuebook schema v${latestCatalog.schemaVersion}.`,
            {
              code: "UNKNOWN_COMMAND",
              hint: "Run: cbk tools list",
            },
          )
        }

        const httpStatus = getCliErrorHttpStatus(error)
        if (
          method.risk === "read" &&
          httpStatus !== undefined &&
          REPLAYABLE_SCHEMA_MISMATCH_STATUSES.has(httpStatus) &&
          updatedMethod.risk === "read"
        ) {
          const reparsedArgs = parseDynamicMethodArgs(updatedMethod, actionTokens)
          if (
            updatedMethod.id !== method.id ||
            stableJsonStringify(reparsedArgs) !== stableJsonStringify(parsedArgs)
          ) {
            return await executeInvokeMethod({
              methodId: updatedMethod.id,
              risk: updatedMethod.risk,
              args: reparsedArgs,
              globals,
              serverOrigin,
              configStore,
              deps,
              stdout,
              catalogSchemaVersion: latestCatalog.schemaVersion,
              onSchemaVersionObserved,
            })
          }
        }
      }
      throw error
    }
  } catch (error) {
    writeStderrError(error, stderr)
    if (error instanceof CliError) {
      return error.exitCode
    }
    return EXIT_ERROR
  }
}
