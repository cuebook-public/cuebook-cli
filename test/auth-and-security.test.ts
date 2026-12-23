import { stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import { resolveBrowserCommand } from "../src/browser.js"
import { CatalogCacheStore, ConfigStore, PendingAuthStore } from "../src/config-store.js"
import { CLI_SCOPES, resolveServerOrigin, VERSION } from "../src/constants.js"
import { jsonResponse, makeSampleCatalog, runCapturedCli, withTempConfigDir } from "./helpers.js"

describe("Auth Split-Flow, origin guard, write confirmation & zero-retry safety", () => {
  it("defines exact 11 ordered CLI_SCOPES (including watch:read and watch:write) and strips legacy /mcp suffix", () => {
    expect(CLI_SCOPES).toEqual([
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
    ])
    expect(resolveServerOrigin(undefined, { CUEBOOK_MCP_URL: "https://cuebook.xyz/mcp" })).toBe(
      "https://cuebook.xyz",
    )
    expect(resolveServerOrigin(undefined, {})).toBe("https://cuebook.app")
  })

  it("requests all 11 scopes for --domain all, resolves --domain watch, and silently filters unknown scopes from credentials & whoami", async () => {
    await withTempConfigDir(async (configDir) => {
      // 1. --domain all requests the exact 11 scopes; --domain watch maps to watch:read + watch:write; unknown domain fails cleanly
      const fixedMs = 1_700_000_000_000
      let capturedAllScopes: string[] = []
      const allLogin = await runCapturedCli(
        ["auth", "login", "--domain", "all", "--no-wait", "--json"],
        {
          configDir,
          now: () => fixedMs,
          fetchImpl: async (_input, init) => {
            const reqBody = JSON.parse(String(init?.body))
            capturedAllScopes = reqBody.requestedScopes
            return jsonResponse({
              deviceCode: "dc_all_scopes_123",
              userCode: "ALL11-SCOP",
              verificationUrl: "https://cuebook.app/cli/auth",
              expiresAt: new Date(fixedMs + 600_000).toISOString(),
              expiresInSeconds: 600,
              intervalSeconds: 3,
              requestedScopes: reqBody.requestedScopes,
            })
          },
        },
      )
      expect(allLogin.exitCode).toBe(0)
      expect(capturedAllScopes).toEqual([...CLI_SCOPES])

      let capturedWatchScopes: string[] = []
      const watchLogin = await runCapturedCli(
        ["auth", "login", "--domain", "watch", "--replace", "--no-wait", "--json"],
        {
          configDir,
          now: () => fixedMs,
          fetchImpl: async (_input, init) => {
            const reqBody = JSON.parse(String(init?.body))
            capturedWatchScopes = reqBody.requestedScopes
            return jsonResponse({
              deviceCode: "dc_watch_scopes_123",
              userCode: "WTCH-SCOP",
              verificationUrl: "https://cuebook.app/cli/auth",
              expiresAt: new Date(fixedMs + 600_000).toISOString(),
              expiresInSeconds: 600,
              intervalSeconds: 3,
              requestedScopes: reqBody.requestedScopes,
            })
          },
        },
      )
      expect(watchLogin.exitCode).toBe(0)
      expect(capturedWatchScopes).toEqual(["watch:read", "watch:write"])

      const unknownDomain = await runCapturedCli(
        ["auth", "login", "--domain", "legacy_removed", "--no-wait"],
        {
          configDir,
        },
      )
      expect(unknownDomain.exitCode).toBe(1)
      expect(JSON.parse(unknownDomain.stderr).error.code).toBe("INVALID_DOMAIN")

      // 2. credentials.json retains watch:read / watch:write while silently filtering truly unknown scopes
      const credPath = join(configDir, "credentials.json")
      const nowMs = 1_700_000_000_000
      await writeFile(
        credPath,
        JSON.stringify({
          version: 2,
          profiles: {
            "https://cuebook.app": {
              tokenKind: "oauth_session",
              tokenId: "019-legacy",
              accessToken: "cbk_at_with_watch_and_unknown_scopes",
              refreshToken: "cbk_rt_with_watch_and_unknown_scopes",
              grantedScopes: [
                "market:read",
                "watch:read",
                "watch:write",
                "legacy:removed",
                "me:read",
              ],
              accessExpiresAt: new Date(nowMs + 3600_000).toISOString(),
              refreshExpiresAt: new Date(nowMs + 10 * 86400_000).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
            },
          },
        }),
        "utf8",
      )

      const store = new ConfigStore(credPath)
      const loaded = await store.getProfile("https://cuebook.app")
      expect(loaded?.grantedScopes).toEqual(["market:read", "watch:read", "watch:write", "me:read"])

      // 3. whoami / auth status / doctor keep watch scopes and silently filter unknown scopes from server response
      const whoamiPayloadWithUnknown = {
        user: { id: "u-legacy", email: "legacy@cuebook.app", handle: "legacy" },
        tokenKind: "oauth_session",
        scopes: ["market:read", "watch:read", "watch:write", "legacy:removed", "me:read"],
        accessTier: "pro_membership",
        subscriptionExpiresAt: null,
      }

      const whoamiRes = await runCapturedCli(["whoami", "--json"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async () => jsonResponse(whoamiPayloadWithUnknown),
      })
      expect(whoamiRes.exitCode).toBe(0)
      expect(JSON.parse(whoamiRes.stdout).data.scopes).toEqual([
        "market:read",
        "watch:read",
        "watch:write",
        "me:read",
      ])

      const statusRes = await runCapturedCli(["auth", "status", "--json"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async () => jsonResponse(whoamiPayloadWithUnknown),
      })
      expect(statusRes.exitCode).toBe(0)
      expect(JSON.parse(statusRes.stdout).data.scopes).toEqual([
        "market:read",
        "watch:read",
        "watch:write",
        "me:read",
      ])

      const doctorRes = await runCapturedCli(["doctor", "--json"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/catalog")) {
            return jsonResponse(makeSampleCatalog())
          }
          return jsonResponse(whoamiPayloadWithUnknown)
        },
      })
      expect(doctorRes.exitCode).toBe(0)
      expect(JSON.parse(doctorRes.stdout).data.checks.auth.scopes).toEqual([
        "market:read",
        "watch:read",
        "watch:write",
        "me:read",
      ])
    })
  })

  it("smoothly upgrades legacy v1 credentials.json as empty v2 config without throwing", async () => {
    await withTempConfigDir(async (configDir) => {
      const credPath = join(configDir, "credentials.json")
      await writeFile(
        credPath,
        JSON.stringify({ version: 1, profiles: { "https://cuebook.xyz/mcp": { tokens: {} } } }),
        "utf8",
      )
      const store = new ConfigStore(credPath)
      expect(await store.getProfile("https://cuebook.app")).toBeNull()
    })
  })

  it("executes Split-Flow with 0600 permissions, zero deviceCode stdout leak, scope union, and old slot revocation", async () => {
    await withTempConfigDir(async (configDir) => {
      const baseMs = 1_700_000_000_000
      const credStore = new ConfigStore(join(configDir, "credentials.json"))

      // Seed existing unexpired oauth_session with ["market:read"]
      await credStore.setProfile("https://cuebook.xyz", {
        tokenKind: "oauth_session",
        tokenId: "019-old",
        accessToken: "cbk_at_old_session_token_1234567890",
        refreshToken: "cbk_rt_old_refresh_token_1234567890",
        grantedScopes: ["market:read"],
        accessExpiresAt: new Date(baseMs + 3600_000).toISOString(),
        refreshExpiresAt: new Date(baseMs + 10 * 86400_000).toISOString(),
      })

      let capturedRequestedScopes: string[] = []
      const secretDeviceCode = "dc_SUPER_SECRET_NEVER_PRINT_ME_1234567890"

      // Step 1: --no-wait --json with --scope filings:read (without --replace -> merges with market:read!)
      const startRes = await runCapturedCli(
        [
          "auth",
          "login",
          "--server",
          "https://cuebook.xyz",
          "--scope",
          "filings:read",
          "--no-wait",
          "--json",
        ],
        {
          configDir,
          now: () => baseMs,
          fetchImpl: async (input, init) => {
            expect(String(input)).toBe("https://cuebook.xyz/api/v1/cli/device/start")
            const reqBody = JSON.parse(String(init?.body))
            capturedRequestedScopes = reqBody.requestedScopes
            return jsonResponse({
              deviceCode: secretDeviceCode,
              userCode: "WXYZ-6789",
              verificationUrl: "https://cuebook.xyz/cli/auth",
              expiresAt: new Date(baseMs + 600_000).toISOString(),
              expiresInSeconds: 600,
              intervalSeconds: 3,
              requestedScopes: reqBody.requestedScopes,
            })
          },
        },
      )

      expect(startRes.exitCode).toBe(0)
      expect(capturedRequestedScopes).toEqual(["market:read", "filings:read"])

      // CRITICAL: secret deviceCode must NEVER appear in stdout or stderr!
      expect(startRes.stdout).not.toContain(secretDeviceCode)
      expect(startRes.stderr).not.toContain(secretDeviceCode)
      const startJson = JSON.parse(startRes.stdout)
      expect(startJson).toEqual({
        ok: true,
        data: {
          userCode: "WXYZ-6789",
          verificationUrl: "https://cuebook.xyz/cli/auth",
          verificationUrlComplete: "https://cuebook.xyz/cli/auth?code=WXYZ-6789",
          expiresInSeconds: 600,
          intervalSeconds: 3,
          requestedScopes: ["market:read", "filings:read"],
        },
      })

      if (process.platform !== "win32") {
        const dirMode = (await stat(configDir)).mode & 0o777
        const pendingMode = (await stat(join(configDir, "pending-auth.json"))).mode & 0o777
        expect(dirMode).toBe(0o700)
        expect(pendingMode).toBe(0o600)
      }

      // Step 2: --complete exchanges deviceCode, computes local accessExpiresAt from accessExpiresInSeconds,
      // cleans pending-auth.json, and revokes previous token slot via DELETE /api/v1/cli/tokens/self!
      let revokedOldBearer: string | null = null
      const completeNowMs = baseMs + 5_000
      const completeRes = await runCapturedCli(
        ["auth", "login", "--server", "https://cuebook.xyz", "--complete", "--json"],
        {
          configDir,
          now: () => completeNowMs,
          fetchImpl: async (input, init) => {
            const url = String(input)
            if (url.endsWith("/api/v1/cli/device/poll")) {
              const pollReq = JSON.parse(String(init?.body))
              expect(pollReq.deviceCode).toBe(secretDeviceCode)
              return jsonResponse({
                status: "approved",
                tokenId: "019-new",
                tokenKind: "oauth_session",
                accessToken: "cbk_at_new_session_token_9999999999",
                refreshToken: "cbk_rt_new_refresh_token_9999999999",
                tokenPrefix: "cbk_at_new_ses",
                grantedScopes: ["market:read", "filings:read"],
                // Deliberately skewed server wall-clock to verify client uses completeNowMs + 7200*1000
                accessExpiresAt: new Date(completeNowMs + 365 * 86_400_000).toISOString(),
                accessExpiresInSeconds: 7200,
                refreshExpiresAt: new Date(completeNowMs + 30 * 86400_000).toISOString(),
                user: { id: "u-1", email: "dev@cuebook.app", handle: "born" },
              })
            }
            if (url.endsWith("/api/v1/cli/tokens/self") && init?.method === "DELETE") {
              revokedOldBearer = new Headers(init.headers).get("Authorization")
              return jsonResponse({ id: "019-old", revoked: true })
            }
            throw new Error(`Unexpected URL ${url}`)
          },
        },
      )

      expect(completeRes.exitCode).toBe(0)
      expect(completeRes.stdout).not.toContain("cbk_at_new_session_token_9999999999")
      expect(completeRes.stdout).not.toContain("cbk_rt_new_refresh_token_9999999999")
      expect(revokedOldBearer).toBe("Bearer cbk_at_old_session_token_1234567890")

      const saved = await credStore.getProfile("https://cuebook.xyz")
      expect(saved?.accessExpiresAt).toBe(new Date(completeNowMs + 7200 * 1000).toISOString())
      expect(saved?.grantedScopes).toEqual(["market:read", "filings:read"])

      const pendingStore = new PendingAuthStore(join(configDir, "pending-auth.json"))
      expect(await pendingStore.getPending("https://cuebook.xyz")).toBeNull()
    })
  })

  it("supports --token-stdin for static PAT and resolves native browser commands safely", async () => {
    await withTempConfigDir(async (configDir) => {
      const pat = "cbk_pat_abcdefghijklmnopqrstuvwxyz0123456789"
      const res = await runCapturedCli(["auth", "login", "--token-stdin"], {
        configDir,
        stdin: Readable.from([`${pat}\n`]),
      })
      expect(res.exitCode).toBe(0)
      const stored = await new ConfigStore(join(configDir, "credentials.json")).getProfile(
        "https://cuebook.app",
      )
      expect(stored?.tokenKind).toBe("pat")
      expect(stored?.accessToken).toBe(pat)
    })

    expect(resolveBrowserCommand("https://cuebook.app/cli/auth", "darwin")).toEqual({
      command: "open",
      args: ["https://cuebook.app/cli/auth"],
    })
    expect(resolveBrowserCommand("https://cuebook.app/cli/auth", "linux")).toEqual({
      command: "xdg-open",
      args: ["https://cuebook.app/cli/auth"],
    })
    expect(resolveBrowserCommand("https://cuebook.app/cli/auth", "win32")).toEqual({
      command: "cmd",
      args: ["/c", "start", "", "https://cuebook.app/cli/auth"],
    })
    expect(resolveBrowserCommand("https://cuebook.app/cli/auth&calc", "win32")).toBeNull()
  })

  it("blocks untrusted custom servers from receiving Authorization headers unless CUEBOOK_ALLOW_CUSTOM_SERVER=1", async () => {
    await withTempConfigDir(async (configDir) => {
      let networkCalls = 0
      const blocked = await runCapturedCli(
        ["whoami", "--server", "https://cuebook.app.evil.example"],
        {
          configDir,
          env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
          fetchImpl: async () => {
            networkCalls += 1
            return jsonResponse({})
          },
        },
      )
      expect(blocked.exitCode).toBe(1)
      expect(networkCalls).toBe(0)
      expect(JSON.parse(blocked.stderr).error.code).toBe("UNTRUSTED_SERVER_ORIGIN")

      const allowed = await runCapturedCli(
        ["whoami", "--server", "https://custom.enterprise.internal"],
        {
          configDir,
          env: {
            CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890",
            CUEBOOK_ALLOW_CUSTOM_SERVER: "1",
          },
          fetchImpl: async () =>
            jsonResponse({
              user: { id: "u1", email: "a@b.com", handle: null },
              tokenKind: "pat",
              scopes: ["market:read"],
              accessTier: "allowlist",
            }),
        },
      )
      expect(allowed.exitCode).toBe(0)
      expect(JSON.parse(allowed.stdout).ok).toBe(true)
    })
  })

  it("enforces exit 10 locally on unconfirmed writes and NEVER retries failed writes (attempts = 1)", async () => {
    await withTempConfigDir(async (configDir) => {
      const nowMs = 1_700_000_000_000
      await new CatalogCacheStore(join(configDir, "catalog-cache.json")).setEntry(
        "https://cuebook.app",
        makeSampleCatalog(),
        nowMs,
      )

      let writeNetworkCalls = 0
      const unconfirmed = await runCapturedCli(["mock", "mutate", "item-001"], {
        configDir,
        now: () => nowMs + 1_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        fetchImpl: async () => {
          writeNetworkCalls += 1
          return jsonResponse({})
        },
      })
      expect(unconfirmed.exitCode).toBe(10)
      expect(writeNetworkCalls).toBe(0)
      const errJson = JSON.parse(unconfirmed.stderr)
      expect(errJson).toEqual({
        ok: false,
        error: {
          type: "confirmation_required",
          code: "CONFIRMATION_REQUIRED",
          message: expect.any(String),
          hint: "add --yes to confirm",
          risk: {
            level: "high-risk-write",
            action: "mock.action.mutate",
          },
        },
      })

      // Confirmed write encountering transient ECONNRESET MUST NOT retry (strictly 1 attempt!)
      let confirmedWriteAttempts = 0
      const failedWrite = await runCapturedCli(["mock", "mutate", "item-001", "--yes"], {
        configDir,
        now: () => nowMs + 1_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        fetchImpl: async () => {
          confirmedWriteAttempts += 1
          const err = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
          throw err
        },
      })
      expect(failedWrite.exitCode).toBe(1)
      expect(confirmedWriteAttempts).toBe(1)

      // Conversely, read operation retries transient ECONNRESET and succeeds on attempt 3
      let readAttempts = 0
      const retriedRead = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => nowMs + 1_000,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        fetchImpl: async () => {
          readAttempts += 1
          if (readAttempts < 3) {
            throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })
          }
          return jsonResponse({
            ok: true,
            method: "market.quotes.get",
            asOf: "2026-12-02T10:00:00Z",
            accessTier: "allowlist",
            warnings: [],
            citations: [],
            data: { quotes: [{ symbol: "NVDA", price: 140 }] },
          })
        },
      })
      expect(retriedRead.exitCode).toBe(0)
      expect(readAttempts).toBe(3)
    })
  })

  it("validates 'cbk api' single-slash same-origin paths, write confirmation, INSUFFICIENT_SCOPE env hint, and doctor exit codes", async () => {
    await withTempConfigDir(async (configDir) => {
      // Forbid //evil.com and /\evil.com
      for (const badPath of ["//evil.com/steal", "/\\evil.com/steal", "api/v1/cli/whoami"]) {
        const bad = await runCapturedCli(["api", "GET", badPath], {
          configDir,
          env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        })
        expect(bad.exitCode).toBe(1)
        expect(JSON.parse(bad.stderr).error.code).toBe("INVALID_API_PATH")
      }

      // Non-GET cbk api without --yes returns exit 10 locally
      const apiPostNoYes = await runCapturedCli(
        ["api", "POST", "/api/v1/cli/invoke", "--data", '{"method":"market.overview.get"}'],
        {
          configDir,
          env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        },
      )
      expect(apiPostNoYes.exitCode).toBe(10)

      // INSUFFICIENT_SCOPE with CUEBOOK_ACCESS_TOKEN env gives PAT/env specific hint (with scopeArg) and passes missingScopes
      const scopeErr = await runCapturedCli(["api", "GET", "/api/v1/cli/whoami"], {
        configDir,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        fetchImpl: async () =>
          jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                reason: "INSUFFICIENT_SCOPE",
                message: "Missing required scope",
                missingScopes: ["filings:read"],
              },
            },
            403,
          ),
      })
      expect(scopeErr.exitCode).toBe(2)
      const parsedScopeErr = JSON.parse(scopeErr.stderr)
      expect(parsedScopeErr.error.missingScopes).toEqual(["filings:read"])
      expect(parsedScopeErr.error.hint).toBe(
        "Update CUEBOOK_ACCESS_TOKEN or issue a new PAT with required scopes (filings:read) at https://cuebook.app/cli/auth",
      )

      // INSUFFICIENT_SCOPE with stored file credentials emits incremental authorization hint
      const fixedMs = 1_700_000_000_000
      await new ConfigStore(join(configDir, "credentials.json")).setProfile("https://cuebook.app", {
        tokenKind: "oauth_session",
        tokenId: "019-file-scope",
        accessToken: "cbk_at_file_scope_1234567890",
        refreshToken: "cbk_rt_file_scope_1234567890",
        grantedScopes: ["market:read"],
        accessExpiresAt: new Date(fixedMs + 3600_000).toISOString(),
        refreshExpiresAt: new Date(fixedMs + 30 * 86_400_000).toISOString(),
        updatedAt: new Date(fixedMs).toISOString(),
      })
      const fileScopeErr = await runCapturedCli(["api", "GET", "/api/v1/cli/whoami"], {
        configDir,
        now: () => fixedMs,
        fetchImpl: async () =>
          jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                reason: "INSUFFICIENT_SCOPE",
                message: "Missing watch scopes",
                missingScopes: ["watch:read", "watch:write"],
              },
            },
            403,
          ),
      })
      expect(fileScopeErr.exitCode).toBe(2)
      expect(JSON.parse(fileScopeErr.stderr).error.hint).toBe(
        "Incremental authorization required — run: cbk auth login --scope watch:read,watch:write",
      )

      const fileAllDomainErr = await runCapturedCli(["api", "GET", "/api/v1/cli/whoami"], {
        configDir,
        now: () => fixedMs,
        fetchImpl: async () =>
          jsonResponse(
            {
              error: {
                code: "FORBIDDEN",
                reason: "INSUFFICIENT_SCOPE",
                message: "Missing unspecified scope",
              },
            },
            403,
          ),
      })
      expect(fileAllDomainErr.exitCode).toBe(2)
      expect(JSON.parse(fileAllDomainErr.stderr).error.hint).toBe(
        "Incremental authorization required — run: cbk auth login --domain all",
      )

      const helpRes = await runCapturedCli(["--help"], { configDir })
      expect(helpRes.exitCode).toBe(0)
      expect(helpRes.stdout).toContain(`Cuebook CLI (cbk) v${VERSION}`)
      expect(helpRes.stdout).toContain(
        "  watch     Compile, create, list, and stop asset watch sentinels",
      )
      expect(helpRes.stdout).toContain("Scopes (11):")

      // doctor returns exit 2 on missing subscription while writing structured report to stdout
      const docNoSub = await runCapturedCli(["doctor"], {
        configDir,
        env: { CUEBOOK_ACCESS_TOKEN: "cbk_pat_secret_1234567890" },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/catalog")) {
            return jsonResponse(makeSampleCatalog())
          }
          return jsonResponse({
            user: { id: "u1", email: "free@example.com", handle: null },
            tokenKind: "pat",
            scopes: ["market:read"],
            accessTier: "none",
            subscriptionExpiresAt: null,
          })
        },
      })
      expect(docNoSub.exitCode).toBe(2)
      expect(docNoSub.stderr).toBe("")
      const docJson = JSON.parse(docNoSub.stdout)
      expect(docJson.ok).toBe(false)
      expect(docJson.data.checks.subscription.code).toBe("SUBSCRIPTION_REQUIRED")
    })
  })

  it("cleans pending-auth.json on 404 DEVICE_CODE_NOT_FOUND and backs off on 429 RATE_LIMITED during device poll", async () => {
    await withTempConfigDir(async (configDir) => {
      const nowMs = 1_700_000_000_000
      const pendingStore = new PendingAuthStore(join(configDir, "pending-auth.json"))
      const origin = "https://cuebook.app"

      // 1. 404 DEVICE_CODE_NOT_FOUND -> deletes pending-auth.json and exits 2
      await pendingStore.setPending(origin, {
        deviceCode: "dc_missing_123",
        userCode: "ABCD-1234",
        verificationUrl: "https://cuebook.app/cli/auth",
        expiresAt: new Date(nowMs + 600_000).toISOString(),
        expiresAtMs: nowMs + 600_000,
        intervalSeconds: 3,
        requestedScopes: ["market:read"],
        createdAt: new Date(nowMs).toISOString(),
      })

      const notFoundRes = await runCapturedCli(["auth", "login", "--complete", "--json"], {
        configDir,
        now: () => nowMs + 1_000,
        fetchImpl: async () =>
          jsonResponse(
            {
              error: {
                code: "NOT_FOUND",
                reason: "DEVICE_CODE_NOT_FOUND",
                message: "Device code not found",
              },
            },
            404,
          ),
      })
      expect(notFoundRes.exitCode).toBe(2)
      const notFoundErr = JSON.parse(notFoundRes.stderr)
      expect(notFoundErr.error.code).toBe("DEVICE_CODE_NOT_FOUND")
      expect(notFoundErr.error.hint).toBe("Run: cbk auth login --no-wait")
      expect(await pendingStore.getPending(origin)).toBeNull()

      // 2. 429 RATE_LIMITED -> backs off by retryAfterSeconds and succeeds on subsequent poll
      await pendingStore.setPending(origin, {
        deviceCode: "dc_ratelimited_123",
        userCode: "EFGH-5678",
        verificationUrl: "https://cuebook.app/cli/auth",
        expiresAt: new Date(nowMs + 600_000).toISOString(),
        expiresAtMs: nowMs + 600_000,
        intervalSeconds: 3,
        requestedScopes: ["market:read"],
        createdAt: new Date(nowMs).toISOString(),
      })

      let currentNow = nowMs
      const sleepDelays: number[] = []
      let pollCount = 0

      const rateLimitedOk = await runCapturedCli(
        ["auth", "login", "--complete", "--wait-seconds", "20", "--json"],
        {
          configDir,
          now: () => currentNow,
          sleep: async (ms) => {
            sleepDelays.push(ms)
            currentNow += ms
          },
          fetchImpl: async () => {
            pollCount += 1
            if (pollCount === 1) {
              return jsonResponse(
                {
                  error: {
                    code: "TOO_MANY_REQUESTS",
                    reason: "RATE_LIMITED",
                    message: "Slow down",
                    retryAfterSeconds: 7,
                  },
                },
                429,
              )
            }
            return jsonResponse({
              status: "approved",
              tokenId: "019-rl",
              tokenKind: "oauth_session",
              accessToken: "cbk_at_after_ratelimit_1234567890",
              refreshToken: "cbk_rt_after_ratelimit_1234567890",
              grantedScopes: ["market:read"],
              accessExpiresInSeconds: 7200,
              refreshExpiresAt: new Date(currentNow + 30 * 86400_000).toISOString(),
            })
          },
        },
      )

      expect(rateLimitedOk.exitCode).toBe(0)
      expect(pollCount).toBe(2)
      expect(sleepDelays).toEqual([7_000])
      expect(await pendingStore.getPending(origin)).toBeNull()
    })
  })

  it("supports CBK_BASE_URL and CBK_TOKEN aliases as secondary fallbacks", async () => {
    expect(resolveServerOrigin(undefined, { CBK_BASE_URL: "https://cuebook.xyz" })).toBe(
      "https://cuebook.xyz",
    )
    expect(
      resolveServerOrigin(undefined, {
        CUEBOOK_SERVER_URL: "https://cuebook.app",
        CBK_BASE_URL: "https://cuebook.xyz",
      }),
    ).toBe("https://cuebook.app")

    await withTempConfigDir(async (configDir) => {
      let seenOrigin = ""
      let seenAuth: string | null = null
      const res = await runCapturedCli(["whoami"], {
        configDir,
        env: {
          CBK_BASE_URL: "https://cuebook.xyz",
          CBK_TOKEN: "cbk_pat_alias_fallback_token_123456",
        },
        fetchImpl: async (input, init) => {
          seenOrigin = new URL(String(input)).origin
          seenAuth = new Headers(init?.headers).get("Authorization")
          return jsonResponse({
            user: { id: "u1", email: "alias@cuebook.app", handle: null },
            tokenKind: "pat",
            scopes: ["market:read"],
            accessTier: "allowlist",
          })
        },
      })
      expect(res.exitCode).toBe(0)
      expect(seenOrigin).toBe("https://cuebook.xyz")
      expect(seenAuth).toBe("Bearer cbk_pat_alias_fallback_token_123456")

      const offlineStatus = await runCapturedCli(["auth", "status", "--offline"], {
        configDir,
        env: { CBK_TOKEN: "cbk_pat_alias_fallback_token_123456" },
      })
      expect(offlineStatus.exitCode).toBe(0)
      expect(JSON.parse(offlineStatus.stdout).data.source).toBe("env")
    })
  })

  it("prefers server verificationUrlComplete, constructs fallback with existing query params, and uses complete URL for stderr & browser", async () => {
    await withTempConfigDir(async (configDir) => {
      // 1. Server returns verificationUrlComplete -> use server value verbatim in --no-wait --json and pending-auth.json
      const serverCompleteRes = await runCapturedCli(["auth", "login", "--no-wait", "--json"], {
        configDir,
        fetchImpl: async () =>
          jsonResponse({
            deviceCode: "dc_server_complete_1",
            userCode: "SERV-1234",
            verificationUrl: "https://cuebook.app/cli/auth",
            verificationUrlComplete: "https://cuebook.app/cli/auth?code=SERV-1234&src=server",
            expiresInSeconds: 600,
            intervalSeconds: 3,
            requestedScopes: ["market:read"],
          }),
      })
      expect(serverCompleteRes.exitCode).toBe(0)
      const serverJson = JSON.parse(serverCompleteRes.stdout)
      expect(serverJson.data.verificationUrl).toBe("https://cuebook.app/cli/auth")
      expect(serverJson.data.verificationUrlComplete).toBe(
        "https://cuebook.app/cli/auth?code=SERV-1234&src=server",
      )
      const pendingStore = new PendingAuthStore(join(configDir, "pending-auth.json"))
      const pendingEntry = await pendingStore.getPending("https://cuebook.app")
      expect(pendingEntry?.verificationUrl).toBe("https://cuebook.app/cli/auth")
      expect(pendingEntry?.verificationUrlComplete).toBe(
        "https://cuebook.app/cli/auth?code=SERV-1234&src=server",
      )

      // 2. Legacy server omits verificationUrlComplete & verificationUrl already has query params
      const existingQueryRes = await runCapturedCli(["auth", "login", "--no-wait", "--json"], {
        configDir,
        fetchImpl: async () =>
          jsonResponse({
            deviceCode: "dc_legacy_query_2",
            userCode: "QURY-5678",
            verificationUrl: "https://cuebook.app/cli/auth?utm=cli",
            expiresInSeconds: 600,
            intervalSeconds: 3,
            requestedScopes: ["market:read"],
          }),
      })
      expect(existingQueryRes.exitCode).toBe(0)
      const existingQueryJson = JSON.parse(existingQueryRes.stdout)
      expect(existingQueryJson.data.verificationUrl).toBe("https://cuebook.app/cli/auth?utm=cli")
      expect(existingQueryJson.data.verificationUrlComplete).toBe(
        "https://cuebook.app/cli/auth?utm=cli&code=QURY-5678",
      )

      // 3. Interactive mode prints complete URL + fallback userCode on stderr and opens complete URL in browser
      const fixedMs = 1_700_000_000_000
      let openedUrl: string | null = null
      const interactiveRes = await runCapturedCli(["auth", "login", "--json"], {
        configDir,
        now: () => fixedMs,
        openBrowser: async (url) => {
          openedUrl = url
          return true
        },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/device/start")) {
            return jsonResponse({
              deviceCode: "dc_interactive_3",
              userCode: "INTC-9999",
              verificationUrl: "https://cuebook.app/cli/auth",
              expiresInSeconds: 600,
              intervalSeconds: 1,
              requestedScopes: ["market:read"],
            })
          }
          return jsonResponse({
            status: "approved",
            tokenKind: "oauth_session",
            accessToken: "cbk_at_interactive_complete_url_1234",
            refreshToken: "cbk_rt_interactive_complete_url_5678",
            grantedScopes: ["market:read"],
            accessExpiresInSeconds: 3600,
            refreshExpiresAt: new Date(fixedMs + 30 * 86_400_000).toISOString(),
          })
        },
      })
      expect(interactiveRes.exitCode).toBe(0)
      expect(openedUrl).toBe("https://cuebook.app/cli/auth?code=INTC-9999")
      expect(interactiveRes.stderr).toContain("https://cuebook.app/cli/auth?code=INTC-9999")
      expect(interactiveRes.stderr).toContain("INTC-9999")
    })
  })
})
