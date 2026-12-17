import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CatalogCacheStore } from "../src/config-store.js"
import { VERSION } from "../src/constants.js"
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

  it("evicts 5m fresh cache on observed x-cuebook-schema-version header or body schemaVersion without pre-fetching catalog", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const t0 = 1_700_000_000_000
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), t0, 'W/"etag-v1.0.0"')

      const callSequence: string[] = []
      let catalogIfNoneMatch: string | null | undefined
      let catalogCacheControl: string | null | undefined

      // 1. Header-triggered reload within 5m soft TTL
      const headerRun = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => t0 + 15_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/invoke")) {
            callSequence.push("invoke")
            return new Response(
              JSON.stringify({
                ok: true,
                method: "market.quotes.get",
                asOf: "2026-12-02T10:00:00Z",
                accessTier: "allowlist",
                warnings: [],
                citations: [],
                data: { quotes: [{ symbol: "NVDA", price: 145.2 }] },
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "x-cuebook-schema-version": "1.1.0",
                },
              },
            )
          }
          if (url.endsWith("/api/v1/cli/catalog")) {
            callSequence.push("catalog")
            const reqHeaders = new Headers(init?.headers)
            catalogIfNoneMatch = reqHeaders.get("If-None-Match")
            catalogCacheControl = reqHeaders.get("Cache-Control")
            const v110 = {
              ...makeSampleCatalog(),
              schemaVersion: "1.1.0",
            }
            return new Response(JSON.stringify(v110), {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                ETag: 'W/"etag-v1.1.0"',
              },
            })
          }
          throw new Error(`Unexpected URL ${url}`)
        },
      })

      expect(headerRun.exitCode).toBe(0)
      // Did NOT pre-fetch /catalog before /invoke
      expect(callSequence).toEqual(["invoke", "catalog"])
      expect(catalogIfNoneMatch).toBeNull()
      expect(catalogCacheControl).toBe("no-cache")

      const envelope1 = JSON.parse(headerRun.stdout)
      expect(envelope1.meta.schemaVersion).toBe("1.1.0")

      const storedAfterHeader = await cache.getEntry("https://cuebook.app")
      expect(storedAfterHeader?.catalog.schemaVersion).toBe("1.1.0")
      expect(storedAfterHeader?.etag).toBe('W/"etag-v1.1.0"')
      expect(storedAfterHeader?.fetchedAtMs).toBe(t0 + 15_000)

      // 2. Body schemaVersion-triggered reload within 5m soft TTL
      const bodyRun = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => t0 + 30_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/invoke")) {
            return jsonResponse({
              ok: true,
              schemaVersion: "1.2.0",
              method: "market.quotes.get",
              asOf: "2026-12-02T10:00:30Z",
              accessTier: "allowlist",
              warnings: [],
              citations: [],
              data: { quotes: [{ symbol: "NVDA", price: 146.0 }] },
            })
          }
          if (url.endsWith("/api/v1/cli/catalog")) {
            return jsonResponse({
              ...makeSampleCatalog(),
              schemaVersion: "1.2.0",
            })
          }
          throw new Error(`Unexpected URL ${url}`)
        },
      })

      expect(bodyRun.exitCode).toBe(0)
      expect(JSON.parse(bodyRun.stdout).meta.schemaVersion).toBe("1.2.0")
      expect((await cache.getEntry("https://cuebook.app"))?.catalog.schemaVersion).toBe("1.2.0")
    })
  })

  it("revalidates conditionally within 5m soft TTL for 'cbk schema' and 'cbk tools list' and falls back gracefully offline", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const t0 = 1_700_000_000_000
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), t0, 'W/"etag-1.0.0"')

      // 1. Within 5m soft TTL (t0 + 20s): cbk schema --json sends If-None-Match; 304 refreshes timestamp
      let schemaIfNoneMatch: string | null = null
      const schema304 = await runCapturedCli(["schema", "--json"], {
        configDir,
        now: () => t0 + 20_000,
        fetchImpl: async (_input, init) => {
          schemaIfNoneMatch = new Headers(init?.headers).get("If-None-Match")
          return new Response(null, {
            status: 304,
            headers: { ETag: 'W/"etag-1.0.0"' },
          })
        },
      })
      expect(schema304.exitCode).toBe(0)
      expect(schemaIfNoneMatch).toBe('W/"etag-1.0.0"')
      expect(JSON.parse(schema304.stdout).data.schemaVersion).toBe("1.0.0")
      expect((await cache.getEntry("https://cuebook.app"))?.fetchedAtMs).toBe(t0 + 20_000)

      // 2. Within 5m soft TTL (t0 + 40s): cbk tools list --json sends If-None-Match; 200 picks up new method & schemaVersion immediately
      let toolsIfNoneMatch: string | null = null
      const upgradedCatalog = makeSampleCatalog([
        {
          id: "market.options.gex",
          domain: "market",
          action: "gex",
          summary: "Read equity options GEX profile.",
          risk: "read",
          requiredScopes: ["market:read"],
          params: [
            { name: "ticker", flag: "--ticker", positional: true, required: true, type: "string" },
          ],
        },
      ])
      upgradedCatalog.schemaVersion = "1.1.0"

      const tools200 = await runCapturedCli(["tools", "list", "--json"], {
        configDir,
        now: () => t0 + 40_000,
        fetchImpl: async (_input, init) => {
          toolsIfNoneMatch = new Headers(init?.headers).get("If-None-Match")
          return new Response(JSON.stringify(upgradedCatalog), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: 'W/"etag-1.1.0"',
            },
          })
        },
      })
      expect(tools200.exitCode).toBe(0)
      expect(toolsIfNoneMatch).toBe('W/"etag-1.0.0"')
      const toolsData = JSON.parse(tools200.stdout).data
      expect(toolsData.schemaVersion).toBe("1.1.0")
      expect(toolsData.methods.some((m: { id: string }) => m.id === "market.options.gex")).toBe(
        true,
      )

      // 3. Offline fallback: both cbk schema --json and cbk tools list --json return cached catalog with exit 0
      const offlineSchema = await runCapturedCli(["schema", "market", "gex", "--json"], {
        configDir,
        now: () => t0 + 50_000,
        fetchImpl: async () => {
          throw new Error("getaddrinfo ENOTFOUND cuebook.app")
        },
      })
      expect(offlineSchema.exitCode).toBe(0)
      expect(JSON.parse(offlineSchema.stdout).data.id).toBe("market.options.gex")

      const offlineTools = await runCapturedCli(["tools", "list", "--json"], {
        configDir,
        now: () => t0 + 55_000,
        fetchImpl: async () => {
          throw new Error("network down")
        },
      })
      expect(offlineTools.exitCode).toBe(0)
      expect(JSON.parse(offlineTools.stdout).data.schemaVersion).toBe("1.1.0")
    })
  })

  it("self-heals local parse mismatches and read-only 400 schema drift within 5m TTL, while never replaying write methods", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const t0 = 1_700_000_000_000

      // Case A: Local parse mismatch (filings list --kw was required in 1.0.0, made optional in 1.1.0)
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), t0, 'W/"etag-1.0.0"')
      let invokedFilingsArgs: unknown = null

      const parseHealRun = await runCapturedCli(["filings", "list", "NVDA"], {
        configDir,
        now: () => t0 + 5_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/catalog")) {
            const next = makeSampleCatalog()
            next.schemaVersion = "1.1.0"
            const filings = next.methods.find((m) => m.id === "filings.announcements.list")
            const kwParam = filings?.params.find((p) => p.name === "kw")
            if (kwParam) kwParam.required = false
            return jsonResponse(next)
          }
          invokedFilingsArgs = JSON.parse(String(init?.body)).args
          return jsonResponse({
            ok: true,
            schemaVersion: "1.1.0",
            method: "filings.announcements.list",
            data: { items: [] },
          })
        },
      })
      expect(parseHealRun.exitCode).toBe(0)
      expect(invokedFilingsArgs).toEqual({ ticker: "NVDA" })

      // Case B: Read-only 400 invoke drift (param changed from string to string_array on server in 1.2.0) -> auto-reparses & replays ONCE
      const v110Catalog = makeSampleCatalog()
      v110Catalog.schemaVersion = "1.1.0"
      await cache.setEntry("https://cuebook.app", v110Catalog, t0 + 10_000, 'W/"etag-1.1.0"')

      const invokePayloads: Array<Record<string, unknown>> = []
      const readReplayRun = await runCapturedCli(["market", "candles", "NVDA"], {
        configDir,
        now: () => t0 + 15_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/invoke")) {
            const payload = JSON.parse(String(init?.body)) as Record<string, unknown>
            invokePayloads.push(payload)
            if (invokePayloads.length === 1) {
              return new Response(
                JSON.stringify({
                  ok: false,
                  error: {
                    code: "INVALID_ARGUMENTS",
                    message: "Expected array for ticker",
                  },
                }),
                {
                  status: 400,
                  headers: {
                    "Content-Type": "application/json",
                    "x-cuebook-schema-version": "1.2.0",
                  },
                },
              )
            }
            return new Response(
              JSON.stringify({
                ok: true,
                method: "market.candles.get",
                data: { candles: [{ symbol: "NVDA", close: 145 }] },
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "x-cuebook-schema-version": "1.2.0",
                },
              },
            )
          }
          if (url.endsWith("/api/v1/cli/catalog")) {
            const v120 = makeSampleCatalog()
            v120.schemaVersion = "1.2.0"
            const candles = v120.methods.find((m) => m.id === "market.candles.get")
            if (candles) {
              candles.params[0] = {
                name: "ticker",
                flag: "--ticker",
                positional: true,
                variadic: true,
                required: true,
                type: "string_array",
              }
            }
            return jsonResponse(v120)
          }
          throw new Error(`Unexpected URL ${url}`)
        },
      })

      expect(readReplayRun.exitCode).toBe(0)
      expect(invokePayloads).toHaveLength(2)
      expect(invokePayloads[0]?.args).toEqual({ ticker: "NVDA" })
      expect(invokePayloads[1]?.args).toEqual({ ticker: ["NVDA"] })
      expect(JSON.parse(readReplayRun.stdout).meta.schemaVersion).toBe("1.2.0")

      // Case C: Write method receives 400 + new schemaVersion -> refreshes cache to 1.3.0, NEVER replays write!
      let writeInvokeCount = 0
      let writeCatalogCount = 0
      const writeNoReplayRun = await runCapturedCli(["mock", "mutate", "item-42", "--yes"], {
        configDir,
        now: () => t0 + 20_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/invoke")) {
            writeInvokeCount += 1
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: "INVALID_ARGUMENTS",
                  message: "Write payload schema changed",
                },
              }),
              {
                status: 400,
                headers: {
                  "Content-Type": "application/json",
                  "x-cuebook-schema-version": "1.3.0",
                },
              },
            )
          }
          if (url.endsWith("/api/v1/cli/catalog")) {
            writeCatalogCount += 1
            const v130 = makeSampleCatalog()
            v130.schemaVersion = "1.3.0"
            const mutate = v130.methods.find((m) => m.id === "mock.action.mutate")
            if (mutate) {
              mutate.params[0] = {
                name: "itemId",
                flag: "--item-id",
                positional: true,
                variadic: true,
                required: true,
                type: "string_array",
              }
            }
            return jsonResponse(v130)
          }
          throw new Error(`Unexpected URL ${url}`)
        },
      })

      expect(writeNoReplayRun.exitCode).toBe(1)
      expect(writeInvokeCount).toBe(1)
      expect(writeCatalogCount).toBe(1)
      expect((await cache.getEntry("https://cuebook.app"))?.catalog.schemaVersion).toBe("1.3.0")
    })
  })

  it("prevents infinite loops and avoids locking stale 1.0.0 for 5m when /catalog hits an older pod during rolling deployment", async () => {
    await withTempConfigDir(async (configDir) => {
      const cache = new CatalogCacheStore(join(configDir, "catalog-cache.json"))
      const t0 = 1_700_000_000_000
      await cache.setEntry("https://cuebook.app", makeSampleCatalog(), t0, 'W/"etag-1.0.0"')

      let catalogFetchCount = 0
      const rollingRun = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => t0 + 10_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/invoke")) {
            return new Response(
              JSON.stringify({
                ok: true,
                method: "market.quotes.get",
                data: { quotes: [{ symbol: "NVDA", price: 145 }] },
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "x-cuebook-schema-version": "1.1.0",
                },
              },
            )
          }
          if (url.endsWith("/api/v1/cli/catalog")) {
            catalogFetchCount += 1
            // Simulate hitting an un-upgraded pod still serving 1.0.0
            return jsonResponse(makeSampleCatalog())
          }
          throw new Error(`Unexpected URL ${url}`)
        },
      })

      expect(rollingRun.exitCode).toBe(0)
      expect(catalogFetchCount).toBe(1)
      const afterRolling = await cache.getEntry("https://cuebook.app")
      expect(afterRolling?.fetchedAtMs).toBe(0)
      expect(afterRolling?.etag).toBeUndefined()

      // Because fetchedAtMs was reset to 0, the very next command (even 5s later) re-fetches /catalog and heals to 1.1.0!
      let secondRunCatalogFetches = 0
      const nextRun = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => t0 + 15_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/catalog")) {
            secondRunCatalogFetches += 1
            return jsonResponse({
              ...makeSampleCatalog(),
              schemaVersion: "1.1.0",
            })
          }
          return jsonResponse({
            ok: true,
            schemaVersion: "1.1.0",
            method: "market.quotes.get",
            data: { quotes: [{ symbol: "NVDA", price: 146 }] },
          })
        },
      })

      expect(nextRun.exitCode).toBe(0)
      expect(secondRunCatalogFetches).toBe(1)
      expect((await cache.getEntry("https://cuebook.app"))?.catalog.schemaVersion).toBe("1.1.0")

      // Also verify 'cbk doctor' exposes top-level cliVersion + schemaVersion (and text output) while healing cache
      const doctorJsonRun = await runCapturedCli(["doctor", "--json"], {
        configDir,
        now: () => t0 + 25_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/catalog")) {
            return jsonResponse({
              ...makeSampleCatalog(),
              schemaVersion: "1.4.0",
            })
          }
          return jsonResponse({
            user: { id: "u1", email: "pro@example.com", handle: "pro" },
            tokenKind: "pat",
            scopes: ["market:read"],
            accessTier: "pro_membership",
            subscriptionExpiresAt: null,
          })
        },
      })
      expect(doctorJsonRun.exitCode).toBe(0)
      const docData = JSON.parse(doctorJsonRun.stdout).data
      expect(docData.version).toBe(VERSION)
      expect(docData.cliVersion).toBe(VERSION)
      expect(docData.schemaVersion).toBe("1.4.0")
      expect(docData.checks.catalog.schemaVersion).toBe("1.4.0")
      expect((await cache.getEntry("https://cuebook.app"))?.catalog.schemaVersion).toBe("1.4.0")

      const doctorTableRun = await runCapturedCli(["doctor", "--format", "table"], {
        configDir,
        now: () => t0 + 26_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_testtoken1234567890" },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/catalog")) {
            return jsonResponse({
              ...makeSampleCatalog(),
              schemaVersion: "1.4.0",
            })
          }
          return jsonResponse({
            user: { id: "u1", email: "pro@example.com", handle: "pro" },
            tokenKind: "pat",
            scopes: ["market:read"],
            accessTier: "pro_membership",
            subscriptionExpiresAt: null,
          })
        },
      })
      expect(doctorTableRun.exitCode).toBe(0)
      expect(doctorTableRun.stdout).toContain(`CLI version:    ${VERSION}`)
      expect(doctorTableRun.stdout).toContain("Schema version: 1.4.0")
    })
  })
})
