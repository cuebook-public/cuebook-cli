import { execFile } from "node:child_process"
import { copyFile, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { beforeAll, describe, expect, it } from "vitest"
import { VERSION } from "../src/constants.js"
import { ensureBundleBuilt, withTempConfigDir } from "./helpers.js"

const execFileAsync = promisify(execFile)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

beforeAll(async () => {
  await ensureBundleBuilt()
})

describe("Zero-dependency single-file cbk.mjs bundle & POSIX install.sh", () => {
  it("keeps runtime dependencies strictly empty and runs cbk.mjs standalone in an isolated directory", async () => {
    const pkgJson = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"))
    expect(pkgJson.version).toBe("0.2.0")
    expect(pkgJson.dependencies).toEqual({})

    const bundleSource = await readFile(join(repoRoot, "dist", "cbk.mjs"), "utf8")
    expect(bundleSource.startsWith("#!/usr/bin/env node\n")).toBe(true)
    expect(bundleSource).not.toMatch(/from\s+"\.?\.\//)

    await withTempConfigDir(async (isolatedDir) => {
      const standaloneMjs = join(isolatedDir, "cbk.mjs")
      await copyFile(join(repoRoot, "dist", "cbk.mjs"), standaloneMjs)

      const { stdout } = await execFileAsync(process.execPath, [standaloneMjs, "--version"])
      expect(stdout.trim()).toBe(VERSION)
    })
  })

  it("verifies SHA-256 & header magic in install.sh, installs into sandbox, and falls back when PINNED_NODE is removed", async () => {
    await withTempConfigDir(async (sandbox) => {
      const homeDir = join(sandbox, "home")
      const binDir = join(homeDir, ".local", "bin")
      const shareDir = join(homeDir, ".local", "share", "cuebook")
      const installScript = join(repoRoot, "install.sh")
      const installScriptSource = await readFile(installScript, "utf8")
      const expectedAnchor = [
        'RAW_ORIGIN="$',
        "{CUEBOOK_INSTALL_ORIGIN:-$",
        '{CUEBOOK_SERVER_URL:-https://cuebook.app}}"',
      ].join("")
      expect(installScriptSource).toContain(expectedAnchor)
      expect(installScriptSource).toContain("CBK_BASE_URL")
      const realBundle = join(repoRoot, "dist", "cbk.mjs")
      const realShaFile = join(repoRoot, "dist", "cbk.mjs.sha256")

      await mkdir(homeDir, { recursive: true })

      // 1. Tampered SHA-256 must fail closed
      await expect(
        execFileAsync("/bin/sh", [installScript], {
          env: {
            ...process.env,
            HOME: homeDir,
            CUEBOOK_INSTALL_DIR: binDir,
            CUEBOOK_SHARE_DIR: shareDir,
            CUEBOOK_BUNDLE_PATH: realBundle,
            CUEBOOK_EXPECTED_SHA256: "0".repeat(64),
          },
        }),
      ).rejects.toThrow()

      // 2. Invalid magic header (e.g. HTML error page) must fail closed
      const badBundle = join(sandbox, "bad.mjs")
      await writeFile(badBundle, "<html>502 Bad Gateway</html>\n", "utf8")
      await expect(
        execFileAsync("/bin/sh", [installScript], {
          env: {
            ...process.env,
            HOME: homeDir,
            CUEBOOK_INSTALL_DIR: binDir,
            CUEBOOK_SHARE_DIR: shareDir,
            CUEBOOK_BUNDLE_PATH: badBundle,
          },
        }),
      ).rejects.toThrow()

      // 3. Install with an ephemeral PINNED_NODE symlink, then delete that symlink to verify runtime fallback!
      const ephemeralNodeDir = join(sandbox, "ephemeral-node-bin")
      await mkdir(ephemeralNodeDir, { recursive: true })
      const ephemeralNode = join(ephemeralNodeDir, "node")
      await symlink(process.execPath, ephemeralNode)

      // Also create a mock nvm installation in $HOME/.nvm/versions/node/v24.99.0/bin/node
      // so fallback works on ANY machine even if PATH has no node and /opt/homebrew/bin/node is absent!
      const nvmNodeBinDir = join(homeDir, ".nvm", "versions", "node", "v24.99.0", "bin")
      await mkdir(nvmNodeBinDir, { recursive: true })
      await symlink(process.execPath, join(nvmNodeBinDir, "node"))

      const installRun = await execFileAsync("/bin/sh", [installScript], {
        env: {
          HOME: homeDir,
          PATH: "/usr/bin:/bin",
          CUEBOOK_NODE_BIN: ephemeralNode,
          CUEBOOK_INSTALL_DIR: binDir,
          CUEBOOK_SHARE_DIR: shareDir,
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
        },
      })
      expect(installRun.stdout).toContain(`v${VERSION}`)

      const wrapperContent = await readFile(join(binDir, "cbk"), "utf8")
      expect(wrapperContent).toContain(`PINNED_NODE='${ephemeralNode}'`)

      const cuebookLink = await lstat(join(binDir, "cuebook"))
      expect(cuebookLink.isSymbolicLink()).toBe(true)

      // Remove the pinned Node binary to simulate user uninstalling an old Node version
      await rm(ephemeralNodeDir, { recursive: true, force: true })

      // Wrapper must dynamically fall back to Homebrew / nvm Node >= 20 even with minimal PATH="/usr/bin:/bin"!
      const fallbackCbk = await execFileAsync(join(binDir, "cbk"), ["--version"], {
        env: {
          HOME: homeDir,
          PATH: "/usr/bin:/bin",
        },
      })
      expect(fallbackCbk.stdout.trim()).toBe(VERSION)

      const fallbackAlias = await execFileAsync(join(binDir, "cuebook"), ["--version"], {
        env: {
          HOME: homeDir,
          PATH: "/usr/bin:/bin",
        },
      })
      expect(fallbackAlias.stdout.trim()).toBe(VERSION)
    })
  })
})
