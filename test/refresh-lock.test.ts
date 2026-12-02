import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { beforeAll, describe, expect, it } from "vitest"
import { CatalogCacheStore, ConfigStore } from "../src/config-store.js"
import { acquireRefreshLock, refreshLockPath } from "../src/refresh-lock.js"
import {
  ensureBundleBuilt,
  jsonResponse,
  makeSampleCatalog,
  runCapturedCli,
  withTempConfigDir,
} from "./helpers.js"

const execFileAsync = promisify(execFile)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

beforeAll(async () => {
  await ensureBundleBuilt()
})

describe("Lock-guarded single-flight refresh, deadlock recovery & 409 concurrency check", () => {
  it("recovers from dead PID (ESRCH) and >15s stale lock via atomic tmp+rename without clobbering on late release", async () => {
    await withTempConfigDir(async (configDir) => {
      const origin = "https://cuebook.app"
      const lockFile = refreshLockPath(configDir, origin)
      const nowMs = 1_700_000_000_000

      // 1. Dead PID lock (ESRCH)
      await writeFile(
        lockFile,
        JSON.stringify({ pid: 999_999_999, lockId: "dead-lock", createdAtMs: nowMs }),
        { mode: 0o600 },
      )

      const handle1 = await acquireRefreshLock(configDir, origin, {
        now: () => nowMs + 100,
        isProcessAlive: () => false,
      })
      const diskAfterDead = JSON.parse(await readFile(lockFile, "utf8"))
      expect(diskAfterDead.lockId).toBe(handle1.lockId)

      // 2. Simulate >15s stale lock stolen by handle2; handle1.release() MUST NOT delete handle2's lock!
      const handle2 = await acquireRefreshLock(configDir, origin, {
        now: () => nowMs + 16_000,
        staleMs: 15_000,
      })
      expect(handle2.lockId).not.toBe(handle1.lockId)

      await handle1.release()
      const stillOwnedBy2 = JSON.parse(await readFile(lockFile, "utf8"))
      expect(stillOwnedBy2.lockId).toBe(handle2.lockId)

      await handle2.release()
      await expect(readFile(lockFile, "utf8")).rejects.toThrow()
    })
  })

  it("handles HTTP 409 REFRESH_CONCURRENT_RETRY by asserting disk.refreshToken !== sentRefreshToken", async () => {
    await withTempConfigDir(async (configDir) => {
      const nowMs = 1_700_000_000_000
      const origin = "https://cuebook.app"
      const store = new ConfigStore(join(configDir, "credentials.json"))

      // Case A: Disk refreshToken DID advance during concurrent refresh -> reuses new token and succeeds
      await store.setProfile(origin, {
        tokenKind: "oauth_session",
        accessToken: "cbk_at_expiring_1",
        refreshToken: "cbk_rt_initial_1",
        grantedScopes: ["market:read"],
        accessExpiresAt: new Date(nowMs + 60_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 86400_000).toISOString(),
      })

      const okRes = await runCapturedCli(["whoami"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/auth/refresh")) {
            // Simulate sibling process updating disk right before 409 arrives
            await store.setProfile(origin, {
              tokenKind: "oauth_session",
              accessToken: "cbk_at_fresh_from_sibling",
              refreshToken: "cbk_rt_rotated_by_sibling",
              grantedScopes: ["market:read"],
              accessExpiresAt: new Date(nowMs + 7200_000).toISOString(),
              refreshExpiresAt: new Date(nowMs + 86400_000).toISOString(),
            })
            return jsonResponse(
              {
                error: {
                  code: "CONFLICT",
                  reason: "REFRESH_CONCURRENT_RETRY",
                  message: "Concurrent refresh in grace window",
                },
              },
              409,
            )
          }
          expect(new Headers(init?.headers).get("Authorization")).toBe(
            "Bearer cbk_at_fresh_from_sibling",
          )
          return jsonResponse({
            user: { id: "u1", email: "u@cuebook.app", handle: "u1" },
            tokenKind: "oauth_session",
            scopes: ["market:read"],
            accessTier: "allowlist",
          })
        },
      })
      expect(okRes.exitCode).toBe(0)

      // Case B: Disk refreshToken did NOT change on 409 -> strictly fails with exit 2 (no infinite loop!)
      await store.setProfile(origin, {
        tokenKind: "oauth_session",
        accessToken: "cbk_at_expiring_2",
        refreshToken: "cbk_rt_stuck_same",
        grantedScopes: ["market:read"],
        accessExpiresAt: new Date(nowMs + 60_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 86400_000).toISOString(),
      })

      const failRes = await runCapturedCli(["whoami"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async () =>
          jsonResponse(
            {
              error: {
                code: "CONFLICT",
                reason: "REFRESH_CONCURRENT_RETRY",
                message: "Concurrent refresh",
              },
            },
            409,
          ),
      })
      expect(failRes.exitCode).toBe(2)
      expect(JSON.parse(failRes.stderr).error.code).toBe("REFRESH_CONCURRENT_RETRY")
    })
  })

  it("passively refreshes & replays READ once on 401 ACCESS_TOKEN_EXPIRED, heals local token WITHOUT replaying WRITE, and surfaces exit 1 on GRACE_WINDOW_READ_ONLY", async () => {
    await withTempConfigDir(async (configDir) => {
      const nowMs = 1_700_000_000_000
      const origin = "https://cuebook.app"
      const store = new ConfigStore(join(configDir, "credentials.json"))
      await new CatalogCacheStore(join(configDir, "catalog-cache.json")).setEntry(
        origin,
        makeSampleCatalog(),
        nowMs,
      )

      // 1. READ request with unexpired local timestamp hits server 401 ACCESS_TOKEN_EXPIRED -> refreshes & replays once!
      await store.setProfile(origin, {
        tokenKind: "oauth_session",
        accessToken: "cbk_at_server_expired_early",
        refreshToken: "cbk_rt_valid_for_passive_1",
        grantedScopes: ["market:read", "watch:write"],
        accessExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 30 * 86400_000).toISOString(),
      })

      let readInvokeCalls = 0
      let passiveRefreshCalls = 0
      const readRes = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async (input, init) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/auth/refresh")) {
            passiveRefreshCalls += 1
            return jsonResponse({
              tokenId: "019-pr1",
              tokenKind: "oauth_session",
              accessToken: "cbk_at_fresh_after_401",
              refreshToken: "cbk_rt_fresh_after_401",
              grantedScopes: ["market:read", "watch:write"],
              accessExpiresInSeconds: 7200,
              refreshExpiresAt: new Date(nowMs + 30 * 86400_000).toISOString(),
            })
          }
          readInvokeCalls += 1
          const authHeader = new Headers(init?.headers).get("Authorization")
          if (readInvokeCalls === 1) {
            expect(authHeader).toBe("Bearer cbk_at_server_expired_early")
            return jsonResponse(
              {
                error: {
                  code: "UNAUTHORIZED",
                  reason: "ACCESS_TOKEN_EXPIRED",
                  message: "Access token expired",
                },
              },
              401,
            )
          }
          expect(authHeader).toBe("Bearer cbk_at_fresh_after_401")
          return jsonResponse({
            ok: true,
            method: "market.quotes.get",
            asOf: "2026-12-02T10:00:00Z",
            accessTier: "allowlist",
            warnings: [],
            citations: [],
            data: { quotes: [{ symbol: "NVDA", price: 145 }] },
          })
        },
      })
      expect(readRes.exitCode).toBe(0)
      expect(passiveRefreshCalls).toBe(1)
      expect(readInvokeCalls).toBe(2)

      // 2. Static PAT or env token MUST NEVER call /api/v1/cli/auth/refresh on 401 ACCESS_TOKEN_EXPIRED
      let envRefreshCalls = 0
      const env401 = await runCapturedCli(["market", "quote", "NVDA"], {
        configDir,
        now: () => nowMs,
        env: { CBK_TOKEN: "cbk_pat_static_token_123456" },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/api/v1/cli/auth/refresh")) {
            envRefreshCalls += 1
          }
          return jsonResponse(
            {
              error: {
                code: "UNAUTHORIZED",
                reason: "ACCESS_TOKEN_EXPIRED",
                message: "Expired PAT",
              },
            },
            401,
          )
        },
      })
      expect(env401.exitCode).toBe(2)
      expect(envRefreshCalls).toBe(0)

      // 3. WRITE request hitting 401 GRACE_WINDOW_READ_ONLY: NEVER replays write (invokeCalls === 1),
      // heals local credentials via refresh, and returns exitCode = 1 with retry/verify hint!
      await store.setProfile(origin, {
        tokenKind: "oauth_session",
        accessToken: "cbk_at_in_grace_window",
        refreshToken: "cbk_rt_ready_to_heal",
        grantedScopes: ["watch:write"],
        accessExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 30 * 86400_000).toISOString(),
      })

      let writeInvokeCalls = 0
      let healRefreshCalls = 0
      const writeGraceErr = await runCapturedCli(["watch", "stop", "todo-999", "--yes"], {
        configDir,
        now: () => nowMs,
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/v1/cli/auth/refresh")) {
            healRefreshCalls += 1
            return jsonResponse({
              tokenId: "019-healed",
              tokenKind: "oauth_session",
              accessToken: "cbk_at_healed_for_next_command",
              refreshToken: "cbk_rt_healed_for_next_command",
              grantedScopes: ["watch:write"],
              accessExpiresInSeconds: 7200,
              refreshExpiresAt: new Date(nowMs + 30 * 86400_000).toISOString(),
            })
          }
          writeInvokeCalls += 1
          return jsonResponse(
            {
              error: {
                code: "UNAUTHORIZED",
                reason: "GRACE_WINDOW_READ_ONLY",
                message: "Grace-window token cannot perform state-modifying operations",
              },
            },
            401,
          )
        },
      })

      expect(writeInvokeCalls).toBe(1)
      expect(healRefreshCalls).toBe(1)
      expect(writeGraceErr.exitCode).toBe(1)
      const graceErrJson = JSON.parse(writeGraceErr.stderr)
      expect(graceErrJson.error.code).toBe("GRACE_WINDOW_READ_ONLY")
      expect(graceErrJson.error.hint).toContain("verify current state")
      expect(graceErrJson.error.hint).not.toContain("auth login")

      const healedDisk = await store.getProfile(origin)
      expect(healedDisk?.accessToken).toBe("cbk_at_healed_for_next_command")
    })
  })

  it("performs true multi-process single-flight refresh with Double-Checked reload across 4 concurrent OS processes", async () => {
    await withTempConfigDir(async (configDir) => {
      let refreshHits = 0
      let whoamiHits = 0

      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const bodyText = Buffer.concat(chunks).toString("utf8")

        if (req.method === "POST" && req.url === "/api/v1/cli/auth/refresh") {
          refreshHits += 1
          const parsed = JSON.parse(bodyText)
          if (parsed.refreshToken !== "cbk_rt_seed_multiprocess_token") {
            res.writeHead(401, { "Content-Type": "application/json" })
            res.end(
              JSON.stringify({
                error: {
                  code: "UNAUTHORIZED",
                  reason: "REFRESH_TOKEN_REUSED",
                  message: "Refresh token reused!",
                },
              }),
            )
            return
          }
          // Hold lock briefly so sibling OS processes queue on refresh-<hash>.lock
          await new Promise((resolve) => setTimeout(resolve, 120))
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              tokenId: "019-mp",
              tokenKind: "oauth_session",
              accessToken: "cbk_at_rotated_multiprocess_winner",
              refreshToken: "cbk_rt_rotated_multiprocess_winner",
              tokenPrefix: "cbk_at_rotated",
              grantedScopes: ["market:read"],
              accessExpiresAt: new Date(Date.now() + 7200_000).toISOString(),
              accessExpiresInSeconds: 7200,
              refreshExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
            }),
          )
          return
        }

        if (req.method === "GET" && req.url === "/api/v1/cli/whoami") {
          whoamiHits += 1
          if (req.headers.authorization !== "Bearer cbk_at_rotated_multiprocess_winner") {
            res.writeHead(401, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Stale token" } }))
            return
          }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              user: { id: "u-mp", email: "mp@cuebook.app", handle: "mp" },
              tokenId: "019-mp",
              tokenKind: "oauth_session",
              scopes: ["market:read"],
              accessExpiresAt: new Date(Date.now() + 7200_000).toISOString(),
              refreshExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
              accessTier: "allowlist",
            }),
          )
          return
        }

        res.writeHead(404)
        res.end()
      })

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
      try {
        const port = (server.address() as AddressInfo).port
        const origin = `http://127.0.0.1:${port}`
        const store = new ConfigStore(join(configDir, "credentials.json"))

        // Expiring in 90s (< 5min lead window) -> all 4 processes will want pre-refresh
        await store.setProfile(origin, {
          tokenKind: "oauth_session",
          accessToken: "cbk_at_seed_about_to_expire",
          refreshToken: "cbk_rt_seed_multiprocess_token",
          grantedScopes: ["market:read"],
          accessExpiresAt: new Date(Date.now() + 90_000).toISOString(),
          refreshExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
        })

        const cliEntry = join(repoRoot, "dist", "cbk.mjs")
        const results = await Promise.all(
          Array.from({ length: 4 }, () =>
            execFileAsync(process.execPath, [cliEntry, "whoami", "--server", origin, "--json"], {
              env: {
                ...process.env,
                CUEBOOK_CONFIG_DIR: configDir,
              },
            }),
          ),
        )

        expect(refreshHits).toBe(1)
        expect(whoamiHits).toBe(4)
        for (const r of results) {
          expect(JSON.parse(r.stdout).ok).toBe(true)
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })
})
