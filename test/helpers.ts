import { execFile } from "node:child_process"
import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { CatalogMethod, CliCatalog } from "../src/catalog.js"
import { type CliRuntimeDeps, runCli } from "../src/runner.js"

const execFileAsync = promisify(execFile)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
let buildPromise: Promise<void> | null = null

export async function ensureBundleBuilt(): Promise<void> {
  try {
    await access(join(repoRoot, "dist", "cbk.mjs"))
    await access(join(repoRoot, "dist", "cbk.mjs.sha256"))
    return
  } catch {
    // Fall through to build once.
  }
  if (!buildPromise) {
    buildPromise = (async () => {
      const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc")
      await execFileAsync(process.execPath, [tscBin, "-p", "tsconfig.build.json"], {
        cwd: repoRoot,
      })
      await execFileAsync(process.execPath, [join(repoRoot, "scripts", "build-single-file.mjs")], {
        cwd: repoRoot,
      })
    })()
  }
  await buildPromise
}

export const SAMPLE_CATALOG_METHODS: CatalogMethod[] = [
  {
    id: "market.quotes.get",
    domain: "market",
    action: "quote",
    shortcut: false,
    summary: "Read real-time US equity and crypto quotes.",
    risk: "read",
    requiredScopes: ["market:read"],
    params: [
      {
        name: "tickers",
        flag: "--tickers",
        positional: true,
        variadic: true,
        required: true,
        type: "string_array",
        description: "1 to 20 canonical or display symbols (e.g. NVDA BTC 0700)",
      },
    ],
    examples: ["cbk market quote NVDA BTC 0700 --json"],
  },
  {
    id: "market.candles.get",
    domain: "market",
    action: "candles",
    summary: "Read OHLCV candles.",
    risk: "read",
    requiredScopes: ["market:read"],
    params: [
      { name: "ticker", flag: "--ticker", positional: true, required: true, type: "string" },
      { name: "interval", flag: "--interval", type: "string", default: "1d" },
      { name: "limit", flag: "--limit", type: "integer", default: 60 },
    ],
  },
  {
    id: "smart.insiders.list",
    domain: "smart",
    action: "insiders",
    summary: "List Form 4 insider transactions.",
    risk: "read",
    requiredScopes: ["smart:read"],
    params: [
      { name: "ticker", flag: "--ticker", positional: true, required: true, type: "string" },
      { name: "nonPlanOnly", flag: "--non-plan-only", type: "boolean", default: true },
      { name: "limit", flag: "--limit", type: "integer", default: 15 },
    ],
  },
  {
    id: "filings.announcements.list",
    domain: "filings",
    action: "list",
    summary: "List company announcements and regulatory filings.",
    risk: "read",
    requiredScopes: ["filings:read"],
    params: [
      { name: "ticker", flag: "--ticker", positional: true, required: true, type: "string" },
      { name: "kw", flag: "--kw", required: true, type: "string" },
      { name: "categories", flag: "--categories", type: "string_array" },
      { name: "limit", flag: "--limit", type: "integer", default: 5 },
    ],
  },
  {
    id: "pack.ticker.dossier",
    domain: "pack",
    action: "ticker",
    shortcut: true,
    summary: "Build one-shot ticker dossier.",
    risk: "read",
    requiredScopes: ["pack:read"],
    params: [
      { name: "ticker", flag: "--ticker", positional: true, required: true, type: "string" },
    ],
  },
  {
    id: "pack.variant.analyze",
    domain: "pack",
    action: "variant",
    shortcut: true,
    summary: "Analyze variant perception thesis.",
    risk: "read",
    requiredScopes: ["pack:read"],
    params: [
      { name: "thesis", flag: "--thesis", positional: true, required: true, type: "string" },
      { name: "tickers", flag: "--tickers", type: "string_array" },
    ],
  },
  {
    id: "calendar.events.upcoming",
    domain: "calendar",
    action: "upcoming",
    summary: "List upcoming corporate events.",
    risk: "read",
    requiredScopes: ["calendar:read"],
    params: [
      { name: "tickers", flag: "--tickers", type: "string_array" },
      { name: "days", flag: "--days", type: "integer", default: 14 },
      { name: "limit", flag: "--limit", type: "integer", default: 20 },
    ],
  },
  {
    id: "mock.action.mutate",
    domain: "mock",
    action: "mutate",
    summary: "Mock state-modifying action for write-guard tests.",
    risk: "high-risk-write",
    requiredScopes: ["me:read"],
    params: [
      { name: "itemId", flag: "--item-id", positional: true, required: true, type: "string" },
    ],
  },
]

export function makeSampleCatalog(extraMethods: CatalogMethod[] = []): CliCatalog {
  return {
    schemaVersion: "1.0.0",
    serviceVersion: "test-0.2.0",
    methods: [...SAMPLE_CATALOG_METHODS, ...extraMethods],
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

export async function withTempConfigDir<T>(fn: (configDir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "cbk-test-"))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface CapturedCliRun {
  exitCode: number
  stdout: string
  stderr: string
}

export async function runCapturedCli(
  argv: readonly string[],
  deps: Omit<CliRuntimeDeps, "stdout" | "stderr"> = {},
): Promise<CapturedCliRun> {
  let stdout = ""
  let stderr = ""
  const exitCode = await runCli(argv, {
    ...deps,
    env: deps.env ?? {},
    stdout: {
      write(chunk: string) {
        stdout += chunk
      },
    },
    stderr: {
      write(chunk: string) {
        stderr += chunk
      },
    },
  })
  return { exitCode, stdout, stderr }
}
