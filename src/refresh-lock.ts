import { createHash, randomUUID } from "node:crypto"
import { chmod, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ensureSecureConfigDir } from "./config-store.js"
import { REFRESH_LOCK_STALE_MS, resolveServerOrigin } from "./constants.js"
import { CliError } from "./errors.js"
import { isRecord, sleepMs } from "./utils.js"

export interface RefreshLockRecord {
  pid: number
  lockId: string
  createdAtMs: number
}

export interface RefreshLockHandle {
  lockPath: string
  lockId: string
  release: () => Promise<void>
}

export interface RefreshLockOptions {
  staleMs?: number
  maxWaitMs?: number
  pollIntervalMs?: number
  now?: () => number
  isProcessAlive?: (pid: number) => boolean
}

export function computeOriginHash(serverOrigin: string): string {
  const normalized = resolveServerOrigin(serverOrigin, {})
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16)
}

export function refreshLockPath(configDir: string, serverOrigin: string): string {
  return join(configDir, `refresh-${computeOriginHash(serverOrigin)}.lock`)
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return false
    }
    return true
  }
}

async function readLockRecord(lockPath: string): Promise<RefreshLockRecord | null | "missing"> {
  let raw: string
  try {
    raw = await readFile(lockPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"
    throw error
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      isRecord(parsed) &&
      typeof parsed.pid === "number" &&
      typeof parsed.lockId === "string" &&
      typeof parsed.createdAtMs === "number"
    ) {
      return {
        pid: parsed.pid,
        lockId: parsed.lockId,
        createdAtMs: parsed.createdAtMs,
      }
    }
    return null
  } catch {
    return null
  }
}

function makeReleaseHandle(lockPath: string, lockId: string): RefreshLockHandle {
  let released = false
  return {
    lockPath,
    lockId,
    release: async () => {
      if (released) return
      released = true
      const current = await readLockRecord(lockPath).catch(() => "missing" as const)
      if (current !== "missing" && current !== null && current.lockId === lockId) {
        await unlink(lockPath).catch(() => undefined)
      }
    },
  }
}

export async function acquireRefreshLock(
  configDir: string,
  serverOrigin: string,
  options: RefreshLockOptions = {},
): Promise<RefreshLockHandle> {
  const staleMs = options.staleMs ?? REFRESH_LOCK_STALE_MS
  const maxWaitMs = options.maxWaitMs ?? staleMs + 3_000
  const pollIntervalMs = options.pollIntervalMs ?? 50
  const now = options.now ?? Date.now
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive

  await ensureSecureConfigDir(configDir)
  const lockPath = refreshLockPath(configDir, serverOrigin)
  const deadline = now() + maxWaitMs

  while (true) {
    const myLockId = randomUUID()
    const record: RefreshLockRecord = {
      pid: process.pid,
      lockId: myLockId,
      createdAtMs: now(),
    }
    const serialized = `${JSON.stringify(record)}\n`

    try {
      await writeFile(lockPath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" })
      if (process.platform !== "win32") {
        await chmod(lockPath, 0o600).catch(() => undefined)
      }
      return makeReleaseHandle(lockPath, myLockId)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error
      }
    }

    const existing = await readLockRecord(lockPath)
    if (existing === "missing") {
      continue
    }

    const currentMs = now()
    const isStale =
      existing === null || currentMs - existing.createdAtMs > staleMs || !isAlive(existing.pid)

    if (isStale) {
      const replacementId = randomUUID()
      const replacement: RefreshLockRecord = {
        pid: process.pid,
        lockId: replacementId,
        createdAtMs: now(),
      }
      const tempPath = `${lockPath}.${process.pid}.${replacementId}.tmp`
      try {
        await writeFile(tempPath, `${JSON.stringify(replacement)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        })
        if (process.platform !== "win32") {
          await chmod(tempPath, 0o600).catch(() => undefined)
        }
        await rename(tempPath, lockPath)
      } catch {
        await rm(tempPath, { force: true }).catch(() => undefined)
      }

      const verify = await readLockRecord(lockPath)
      if (verify !== "missing" && verify !== null && verify.lockId === replacementId) {
        return makeReleaseHandle(lockPath, replacementId)
      }
    }

    if (now() >= deadline) {
      throw new CliError("Timed out waiting for local Cuebook token refresh lock.", {
        code: "REFRESH_LOCK_TIMEOUT",
      })
    }

    await sleepMs(pollIntervalMs)
  }
}
