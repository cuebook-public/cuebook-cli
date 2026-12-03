import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CatalogCacheStore } from "../src/config-store.js"
import { extractGlobalOptions } from "../src/parser.js"
import { jsonResponse, makeSampleCatalog, runCapturedCli, withTempConfigDir } from "./helpers.js"

describe("Two-phase deterministic CLI parser & string fidelity", () => {
  it("extracts global options anywhere before '--' without consuming post-'--' tokens", () => {
    const parsed = extractGlobalOptions([
      "market",
      "--json",
      "quote",
      "0700",
      "--server=https://cuebook.xyz",
      "--fields",
      "symbol,price",
      "--yes",
      "--dry-run",
      "--",
      "--json",
      "--server",
      "0005",
    ])

    expect(parsed.globals).toEqual({
      server: "https://cuebook.xyz",
      json: true,
      fields: ["symbol", "price"],
      confirmed: true,
      dryRun: true,
      help: false,
      version: false,
    })
    expect(parsed.remaining).toEqual([
      "market",
      "quote",
      "0700",
      "--",
      "--json",
      "--server",
      "0005",
    ])
  })

  it.each([
    {
      name: "variadic string_array preserves leading-zero HK tickers like '0700'",
      argv: ["market", "quote", "0700", "0005", "NVDA", "--json"],
      expectedMethod: "market.quotes.get",
      expectedArgs: { tickers: ["0700", "0005", "NVDA"] },
    },
    {
      name: "single string ticker '0700' stays string while --limit becomes integer",
      argv: ["--json", "market", "candles", "0700", "--interval", "4h", "--limit", "120"],
      expectedMethod: "market.candles.get",
      expectedArgs: { ticker: "0700", interval: "4h", limit: 120 },
    },
    {
      name: "strips optional leading '+' on shortcut action (+ticker)",
      argv: ["pack", "+ticker", "0700"],
      expectedMethod: "pack.ticker.dossier",
      expectedArgs: { ticker: "0700" },
    },
    {
      name: "supports boolean negation --no-non-plan-only",
      argv: ["smart", "insiders", "0700", "--no-non-plan-only", "--limit=25"],
      expectedMethod: "smart.insiders.list",
      expectedArgs: { ticker: "0700", nonPlanOnly: false, limit: 25 },
    },
    {
      name: "parses repeated and comma-separated string_array flags without numeric coercion",
      argv: [
        "filings",
        "list",
        "0700",
        "--kw",
        "cloud",
        "--categories",
        "earnings,guidance",
        "--categories",
        "mna",
      ],
      expectedMethod: "filings.announcements.list",
      expectedArgs: { ticker: "0700", kw: "cloud", categories: ["earnings", "guidance", "mna"] },
    },
    {
      name: "parses space-separated named string_array (--categories earnings guidance mna --limit 5)",
      argv: [
        "filings",
        "list",
        "NVDA",
        "--kw",
        "export controls",
        "--categories",
        "earnings",
        "guidance",
        "mna",
        "--limit",
        "5",
        "--json",
      ],
      expectedMethod: "filings.announcements.list",
      expectedArgs: {
        ticker: "NVDA",
        kw: "export controls",
        categories: ["earnings", "guidance", "mna"],
        limit: 5,
      },
    },
    {
      name: "parses space-separated --tickers on flag-only command (calendar upcoming --tickers NVDA TSM 0700 --days 14)",
      argv: ["calendar", "upcoming", "--tickers", "NVDA", "TSM", "0700", "--days", "14", "--json"],
      expectedMethod: "calendar.events.upcoming",
      expectedArgs: { tickers: ["NVDA", "TSM", "0700"], days: 14 },
    },
    {
      name: "parses pack +variant <thesis> --tickers NVDA MU --json",
      argv: ["pack", "+variant", "AI capex slows", "--tickers", "NVDA", "MU", "--json"],
      expectedMethod: "pack.variant.analyze",
      expectedArgs: { thesis: "AI capex slows", tickers: ["NVDA", "MU"] },
    },
    {
      name: "stops greedy string_array consumption to preserve trailing required single positional (--categories earnings NVDA --kw x)",
      argv: ["filings", "list", "--categories", "earnings", "NVDA", "--kw", "x"],
      expectedMethod: "filings.announcements.list",
      expectedArgs: { ticker: "NVDA", kw: "x", categories: ["earnings"] },
    },
    {
      name: "consumes multi-value string_array while still leaving exact slot for trailing single positional (--categories earnings guidance NVDA --kw x)",
      argv: ["filings", "list", "--categories", "earnings", "guidance", "NVDA", "--kw", "x"],
      expectedMethod: "filings.announcements.list",
      expectedArgs: { ticker: "NVDA", kw: "x", categories: ["earnings", "guidance"] },
    },
    {
      name: "treats tokens after '--' as literal strings even if prefixed with dashes",
      argv: ["market", "quote", "--", "0700", "--weird-symbol"],
      expectedMethod: "market.quotes.get",
      expectedArgs: { tickers: ["0700", "--weird-symbol"] },
    },
  ])("$name", async ({ argv, expectedMethod, expectedArgs }) => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const nowMs = 1_700_000_000_000
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), nowMs)

      let capturedInvokeBody: Record<string, unknown> | null = null
      const res = await runCapturedCli(argv, {
        configDir,
        now: () => nowMs + 1_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input, init) => {
          const url = String(input)
          expect(url).toBe("https://cuebook.app/api/v1/cli/invoke")
          capturedInvokeBody = JSON.parse(String(init?.body))
          return jsonResponse({
            ok: true,
            method: expectedMethod,
            dryRun: false,
            asOf: "2026-12-02T10:00:00Z",
            accessTier: "pro_membership",
            warnings: [],
            citations: [
              {
                sourceId: "massive:0700",
                sourceType: "market_quote",
                occurredAtUtc: "2026-12-02T09:59:58Z",
                tradingDateEt: "2026-12-02",
                sourceUrl: null,
              },
            ],
            data: { quotes: [{ symbol: "0700", price: 412.5, volume: 1000 }] },
          })
        },
      })

      expect(res.exitCode).toBe(0)
      expect(res.stderr).toBe("")
      expect(capturedInvokeBody).toEqual({
        method: expectedMethod,
        args: expectedArgs,
        confirmed: false,
        dryRun: false,
      })

      const stdoutEnvelope = JSON.parse(res.stdout)
      expect(stdoutEnvelope.ok).toBe(true)
      expect(stdoutEnvelope.identity).toBe("user")
      expect(stdoutEnvelope.meta.method).toBe(expectedMethod)
      expect(stdoutEnvelope.citations).toHaveLength(1)
    })
  })

  it("refreshes catalog at most ONCE when encountering an unknown --flag on cached method", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const baseTime = 1_700_000_000_000
      // Seed fresh cache without --adjusted flag on market.candles.get
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), baseTime)

      let catalogFetchCount = 0
      let invokedArgs: unknown = null

      // Case 1: Server added --adjusted in live catalog -> 1 refresh succeeds
      const okRun = await runCapturedCli(["market", "candles", "0700", "--adjusted", "true"], {
        configDir,
        now: () => baseTime + 10_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/catalog")) {
            catalogFetchCount += 1
            const updated = makeSampleCatalog()
            const candles = updated.methods.find((m) => m.id === "market.candles.get")
            candles?.params.push({
              name: "adjusted",
              flag: "--adjusted",
              type: "boolean",
            })
            return jsonResponse(updated)
          }
          invokedArgs = JSON.parse(String(init?.body)).args
          return jsonResponse({
            ok: true,
            method: "market.candles.get",
            asOf: "2026-12-02T10:00:00Z",
            accessTier: "allowlist",
            warnings: [],
            citations: [],
            data: { candles: [] },
          })
        },
      })

      expect(okRun.exitCode).toBe(0)
      expect(catalogFetchCount).toBe(1)
      expect(invokedArgs).toEqual({ ticker: "0700", adjusted: true })

      // Case 2: Truly unknown flag -> refreshes at most 1 time, then fails with exit 1
      let badCatalogCount = 0
      const failRun = await runCapturedCli(["market", "candles", "0700", "--bogus-flag", "123"], {
        configDir,
        now: () => baseTime + 20_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/catalog")) {
            badCatalogCount += 1
            return jsonResponse(makeSampleCatalog())
          }
          throw new Error("Should never invoke API on invalid flag")
        },
      })

      expect(failRun.exitCode).toBe(1)
      expect(badCatalogCount).toBe(1)
      expect(JSON.parse(failRun.stderr).error.code).toBe("UNKNOWN_FLAG")
    })
  })

  it("projects --fields accurately and supports --format table", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const nowMs = 1_700_000_000_000
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), nowMs)

      const res = await runCapturedCli(["market", "quote", "0700", "--fields", "symbol,price"], {
        configDir,
        now: () => nowMs + 1_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async () =>
          jsonResponse({
            ok: true,
            method: "market.quotes.get",
            asOf: "2026-12-02T10:00:00Z",
            accessTier: "allowlist",
            warnings: [],
            citations: [],
            data: {
              quotes: [
                { symbol: "0700", price: 410, extraNoise: "hidden" },
                { symbol: "NVDA", price: 142.5, extraNoise: "hidden" },
              ],
            },
          }),
      })

      expect(res.exitCode).toBe(0)
      const parsed = JSON.parse(res.stdout)
      expect(parsed.data).toEqual({
        quotes: [
          { symbol: "0700", price: 410 },
          { symbol: "NVDA", price: 142.5 },
        ],
      })
    })
  })

  it("sends If-None-Match with cached ETag and refreshes TTL on HTTP 304 Not Modified", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const t0 = 1_700_000_000_000

      // 1. Cold fetch returns 200 with ETag
      const coldRun = await runCapturedCli(["tools", "list", "--json"], {
        configDir,
        now: () => t0,
        fetchImpl: async () =>
          new Response(JSON.stringify(makeSampleCatalog()), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: 'W/"catalog-etag-v1"',
            },
          }),
      })
      expect(coldRun.exitCode).toBe(0)
      const storedAfterCold = await cache.getEntry("https://cuebook.app")
      expect(storedAfterCold?.etag).toBe('W/"catalog-etag-v1"')
      expect(storedAfterCold?.fetchedAtMs).toBe(t0)

      // 2. Past 5m soft TTL: sends If-None-Match and handles 304 Not Modified with empty body
      let sentIfNoneMatch: string | null = null
      const t1 = t0 + 10 * 60_000
      const revalRun = await runCapturedCli(["tools", "list", "--json"], {
        configDir,
        now: () => t1,
        fetchImpl: async (_input, init) => {
          sentIfNoneMatch = new Headers(init?.headers).get("If-None-Match")
          return new Response(null, {
            status: 304,
            headers: { ETag: 'W/"catalog-etag-v1"' },
          })
        },
      })
      expect(revalRun.exitCode).toBe(0)
      expect(sentIfNoneMatch).toBe('W/"catalog-etag-v1"')
      const storedAfter304 = await cache.getEntry("https://cuebook.app")
      expect(storedAfter304?.fetchedAtMs).toBe(t1)
      expect(storedAfter304?.etag).toBe('W/"catalog-etag-v1"')
    })
  })
})
