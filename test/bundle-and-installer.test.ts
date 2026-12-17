import { execFile } from "node:child_process"
import { copyFile, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { beforeAll, describe, expect, it } from "vitest"
import { VERSION } from "../src/constants.js"
import { ensureBundleBuilt, withTempConfigDir } from "./helpers.js"

const execFileAsync = promisify(execFile)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function buildSingleEntryTarGz(entryName: string, content: string): Buffer {
  const payload = Buffer.from(content, "utf8")
  const header = Buffer.alloc(512, 0)
  header.write(entryName, 0, 100, "utf8")
  header.write("0000644\0", 100, 8, "ascii")
  header.write("0000000\0", 108, 8, "ascii")
  header.write("0000000\0", 116, 8, "ascii")
  header.write(`${payload.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
  header.write("00000000000\0", 136, 12, "ascii")
  header.fill(0x20, 148, 156)
  header.write("0", 156, 1, "ascii")
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")

  let checksum = 0
  for (const byte of header) {
    checksum += byte
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")

  const dataBlocks = Math.max(1, Math.ceil(payload.length / 512)) * 512
  const data = Buffer.alloc(dataBlocks, 0)
  payload.copy(data)
  const eof = Buffer.alloc(1024, 0)

  return gzipSync(Buffer.concat([header, data, eof]))
}

beforeAll(async () => {
  await ensureBundleBuilt()
})

describe("Zero-dependency single-file cbk.mjs bundle & POSIX install.sh", () => {
  it("keeps runtime dependencies strictly empty and runs cbk.mjs standalone in an isolated directory", async () => {
    const pkgJson = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"))
    expect(pkgJson.version).toBe(VERSION)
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
      expect(installScriptSource).toContain(
        ['CLI_RELEASE_REPO="$', '{CUEBOOK_CLI_RELEASE_REPO:-cuebook-public/cuebook-cli}"'].join(""),
      )
      expect(installScriptSource).toContain(
        ['CLI_VERSION="$', '{CUEBOOK_CLI_VERSION:-latest}"'].join(""),
      )
      expect(installScriptSource).toContain("CUEBOOK_CLI_DOWNLOAD_BASE")
      expect(installScriptSource).toContain(
        ["https://github.com/$", "{CLI_RELEASE_REPO}/releases/latest/download"].join(""),
      )
      expect(installScriptSource).toContain(
        ["https://github.com/$", "{CLI_RELEASE_REPO}/releases/download/$", "{TAG}"].join(""),
      )
      expect(installScriptSource).toContain(
        ['SERVER_ORIGIN="$', '{CUEBOOK_SERVER_URL:-https://cuebook.app}"'].join(""),
      )
      expect(installScriptSource).not.toContain("/cli/cbk.mjs")
      expect(installScriptSource).not.toContain("/cli/install.sh")

      const readmeSource = await readFile(join(repoRoot, "README.md"), "utf8")
      expect(readmeSource).toContain(
        "https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh",
      )
      expect(readmeSource).toContain(
        "https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1",
      )
      expect(readmeSource).toContain(`CUEBOOK_CLI_VERSION=v${VERSION}`)
      expect(readmeSource).not.toContain("/cli/install.sh")
      expect(readmeSource).not.toContain("/cli/install.ps1")
      expect(readmeSource).not.toContain("/cli/cbk.mjs")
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
          CUEBOOK_SKIP_SKILLS: "1",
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

  it("installs 5 official Cuebook Skills via install.sh, preserves user skills, syncs ~/.claude, supports --no-skills, and degrades safely on bad archives", async () => {
    await withTempConfigDir(async (sandbox) => {
      const installScript = join(repoRoot, "install.sh")
      const realBundle = join(repoRoot, "dist", "cbk.mjs")
      const realShaFile = join(repoRoot, "dist", "cbk.mjs.sha256")
      const officialSkills = [
        "query-cuebook",
        "variant-hunter",
        "chain-dispersion",
        "morning-desk-brief",
        "portfolio-watch",
      ]

      // Build a valid mock cuebook-skills tarball matching cuebook-public/cuebook-skills main layout
      const archiveRoot = join(sandbox, "archive-src")
      for (const skill of officialSkills) {
        const dir = join(archiveRoot, "cuebook-skills-main", "skills", skill)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\nversion: new\n`, "utf8")
      }
      const validTarball = join(sandbox, "cuebook-skills-main.tar.gz")
      await execFileAsync("tar", ["-czf", validTarball, "-C", archiveRoot, "cuebook-skills-main"])

      // 1. Default install with valid skills tarball + existing custom skill + ~/.claude directory
      const homeDir = join(sandbox, "home-skills")
      const binDir = join(homeDir, ".local", "bin")
      const shareDir = join(homeDir, ".local", "share", "cuebook")
      const customSkillDir = join(homeDir, ".agents", "skills", "my-custom-skill")
      const oldOfficialDir = join(homeDir, ".agents", "skills", "query-cuebook")
      const claudeCustomDir = join(homeDir, ".claude", "skills", "user-claude-skill")

      await mkdir(customSkillDir, { recursive: true })
      await writeFile(join(customSkillDir, "SKILL.md"), "# custom\n", "utf8")
      await mkdir(oldOfficialDir, { recursive: true })
      await writeFile(join(oldOfficialDir, "SKILL.md"), "# old\n", "utf8")
      await writeFile(join(oldOfficialDir, "stale.txt"), "stale", "utf8")
      await mkdir(claudeCustomDir, { recursive: true })
      await writeFile(join(claudeCustomDir, "SKILL.md"), "# claude custom\n", "utf8")

      const run1 = await execFileAsync("/bin/sh", [installScript], {
        env: {
          ...process.env,
          HOME: homeDir,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: binDir,
          CUEBOOK_SHARE_DIR: shareDir,
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
          CUEBOOK_SKILLS_TARBALL_PATH: validTarball,
        },
      })
      expect(run1.stdout).toContain(`Installed Cuebook CLI v${VERSION}`)
      expect(run1.stdout).toContain("query-cuebook")
      expect(run1.stdout).toContain("cbk auth login")

      for (const skill of officialSkills) {
        const md = await readFile(join(homeDir, ".agents", "skills", skill, "SKILL.md"), "utf8")
        expect(md).toContain("version: new")
        const claudeLink = await lstat(join(homeDir, ".claude", "skills", skill))
        expect(claudeLink.isSymbolicLink()).toBe(true)
      }
      // Old stale file inside replaced official skill must be cleaned up, while user skills remain intact
      await expect(lstat(join(oldOfficialDir, "stale.txt"))).rejects.toThrow()
      expect(await readFile(join(customSkillDir, "SKILL.md"), "utf8")).toBe("# custom\n")
      expect(await readFile(join(claudeCustomDir, "SKILL.md"), "utf8")).toBe("# claude custom\n")

      // 2. --no-skills skips skills installation
      const homeNoSkills = join(sandbox, "home-no-skills")
      await mkdir(homeNoSkills, { recursive: true })
      const runNoSkills = await execFileAsync("/bin/sh", [installScript, "--no-skills"], {
        env: {
          ...process.env,
          HOME: homeNoSkills,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: join(homeNoSkills, ".local", "bin"),
          CUEBOOK_SHARE_DIR: join(homeNoSkills, ".local", "share", "cuebook"),
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
          CUEBOOK_SKILLS_TARBALL_PATH: validTarball,
        },
      })
      expect(runNoSkills.stdout).toContain("Skipped official Cuebook Skills")
      await expect(lstat(join(homeNoSkills, ".agents", "skills"))).rejects.toThrow()

      // 3. Path traversal tarball is rejected with warning, without blocking cbk install (exit 0)
      const evilTarball = join(sandbox, "evil.tar.gz")
      await writeFile(evilTarball, buildSingleEntryTarGz("../escape.txt", "evil"))

      const homeEvil = join(sandbox, "home-evil")
      await mkdir(homeEvil, { recursive: true })
      const runEvil = await execFileAsync("/bin/sh", [installScript], {
        env: {
          ...process.env,
          HOME: homeEvil,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: join(homeEvil, ".local", "bin"),
          CUEBOOK_SHARE_DIR: join(homeEvil, ".local", "share", "cuebook"),
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
          CUEBOOK_SKILLS_TARBALL_PATH: evilTarball,
        },
      })
      expect(runEvil.stdout).toContain(`Installed Cuebook CLI v${VERSION}`)
      expect(runEvil.stderr).toContain("unsafe path traversal")
      await expect(lstat(join(homeEvil, ".agents", "skills"))).rejects.toThrow()

      // 4. Missing/unreachable skills archive degrades gracefully with warning & exit 0
      const homeMissing = join(sandbox, "home-missing")
      await mkdir(homeMissing, { recursive: true })
      const runMissing = await execFileAsync("/bin/sh", [installScript], {
        env: {
          ...process.env,
          HOME: homeMissing,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: join(homeMissing, ".local", "bin"),
          CUEBOOK_SHARE_DIR: join(homeMissing, ".local", "share", "cuebook"),
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
          CUEBOOK_SKILLS_TARBALL_PATH: join(sandbox, "does-not-exist.tar.gz"),
        },
      })
      expect(runMissing.stdout).toContain(`Installed Cuebook CLI v${VERSION}`)
      expect(runMissing.stderr).toContain("Manual Skills install")

      // 5. Same physical directory (~/.claude/skills -> ~/.agents/skills symlink) must not self-delete into broken symlinks
      const homeSamePhys = join(sandbox, "home-same-phys")
      const sameAgentsDir = join(homeSamePhys, ".agents", "skills")
      await mkdir(sameAgentsDir, { recursive: true })
      await mkdir(join(homeSamePhys, ".claude"), { recursive: true })
      await symlink(sameAgentsDir, join(homeSamePhys, ".claude", "skills"))

      const runSamePhys = await execFileAsync("/bin/sh", [installScript], {
        env: {
          ...process.env,
          HOME: homeSamePhys,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: join(homeSamePhys, ".local", "bin"),
          CUEBOOK_SHARE_DIR: join(homeSamePhys, ".local", "share", "cuebook"),
          CUEBOOK_BUNDLE_PATH: realBundle,
          CUEBOOK_SHA256_PATH: realShaFile,
          CUEBOOK_SKILLS_TARBALL_PATH: validTarball,
        },
      })
      expect(runSamePhys.stdout).toContain(`Installed Cuebook CLI v${VERSION}`)
      for (const skill of officialSkills) {
        const skillStat = await lstat(join(sameAgentsDir, skill))
        expect(skillStat.isDirectory()).toBe(true)
        expect(skillStat.isSymbolicLink()).toBe(false)
        const md = await readFile(join(sameAgentsDir, skill, "SKILL.md"), "utf8")
        expect(md).toContain("version: new")
      }
    })
  })

  it("downloads cbk.mjs over HTTP 302 redirects via CUEBOOK_CLI_DOWNLOAD_BASE, verifies SHA-256, and blocks tampered digests or unsafe release params", async () => {
    const installScript = join(repoRoot, "install.sh")
    const realBundleBuf = await readFile(join(repoRoot, "dist", "cbk.mjs"))
    const realShaBuf = await readFile(join(repoRoot, "dist", "cbk.mjs.sha256"))
    const visitedPaths: string[] = []

    const server = createServer((req, res) => {
      const reqUrl = req.url ?? "/"
      visitedPaths.push(reqUrl)
      const hostHeader = req.headers.host ?? "127.0.0.1"

      if (reqUrl === "/releases/latest/download/cbk.mjs") {
        res.writeHead(302, { Location: `http://${hostHeader}/objects/cbk.mjs` })
        res.end()
        return
      }
      if (reqUrl === "/releases/latest/download/cbk.mjs.sha256") {
        res.writeHead(302, { Location: `http://${hostHeader}/objects/cbk.mjs.sha256` })
        res.end()
        return
      }
      if (reqUrl === "/tampered/cbk.mjs") {
        res.writeHead(302, { Location: `http://${hostHeader}/objects/cbk.mjs` })
        res.end()
        return
      }
      if (reqUrl === "/tampered/cbk.mjs.sha256") {
        res.writeHead(302, { Location: `http://${hostHeader}/objects/tampered.sha256` })
        res.end()
        return
      }
      if (reqUrl === "/objects/cbk.mjs") {
        res.writeHead(200, { "Content-Type": "application/javascript" })
        res.end(realBundleBuf)
        return
      }
      if (reqUrl === "/objects/cbk.mjs.sha256") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
        res.end(realShaBuf)
        return
      }
      if (reqUrl === "/objects/tampered.sha256") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
        res.end(`${"f".repeat(64)}  cbk.mjs\n`)
        return
      }

      res.writeHead(404, { "Content-Type": "text/plain" })
      res.end("Not Found")
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(0, "127.0.0.1", () => resolveListen())
    })

    try {
      const { port } = server.address() as AddressInfo

      await withTempConfigDir(async (sandbox) => {
        // 1. Valid 302 redirect download + SHA-256 verification succeeds end-to-end
        const okHome = join(sandbox, "home-302-ok")
        const okBin = join(okHome, ".local", "bin")
        const okShare = join(okHome, ".local", "share", "cuebook")
        await mkdir(okHome, { recursive: true })

        const okEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: okHome,
          CUEBOOK_NODE_BIN: process.execPath,
          CUEBOOK_INSTALL_DIR: okBin,
          CUEBOOK_SHARE_DIR: okShare,
          CUEBOOK_CLI_DOWNLOAD_BASE: `http://127.0.0.1:${port}/releases/latest/download/`,
          CUEBOOK_SKIP_SKILLS: "1",
        }
        delete okEnv.CUEBOOK_BUNDLE_PATH
        delete okEnv.CUEBOOK_SHA256_PATH
        delete okEnv.CUEBOOK_EXPECTED_SHA256

        const okRun = await execFileAsync("/bin/sh", [installScript], { env: okEnv })
        expect(okRun.stdout).toContain(`Installed Cuebook CLI v${VERSION}`)
        expect(visitedPaths).toContain("/releases/latest/download/cbk.mjs")
        expect(visitedPaths).toContain("/objects/cbk.mjs")
        expect(visitedPaths).toContain("/releases/latest/download/cbk.mjs.sha256")
        expect(visitedPaths).toContain("/objects/cbk.mjs.sha256")

        const installedVer = await execFileAsync(join(okBin, "cbk"), ["--version"], {
          env: { ...process.env, HOME: okHome },
        })
        expect(installedVer.stdout.trim()).toBe(VERSION)

        // 2. Tampered remote SHA-256 digest over 302 redirect must fail closed
        const badHome = join(sandbox, "home-302-tampered")
        const badBin = join(badHome, ".local", "bin")
        const badShare = join(badHome, ".local", "share", "cuebook")
        await mkdir(badHome, { recursive: true })

        const badEnv: NodeJS.ProcessEnv = {
          ...okEnv,
          HOME: badHome,
          CUEBOOK_INSTALL_DIR: badBin,
          CUEBOOK_SHARE_DIR: badShare,
          CUEBOOK_CLI_DOWNLOAD_BASE: `http://127.0.0.1:${port}/tampered`,
        }

        await expect(execFileAsync("/bin/sh", [installScript], { env: badEnv })).rejects.toThrow(
          /SHA-256 checksum mismatch/,
        )
        await expect(lstat(join(badBin, "cbk"))).rejects.toThrow()

        // 3. Unsafe repo, version traversal, or non-loopback HTTP download base must fail closed
        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_RELEASE_REPO: "cuebook-public/../evil",
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_RELEASE_REPO/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_VERSION: `../v${VERSION}`,
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_VERSION/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_DOWNLOAD_BASE: "http://127.0.0.1.evil.example/releases/latest/download",
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_DOWNLOAD_BASE/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_DOWNLOAD_BASE: "http://127.0.0.1:80@evil.example/cli",
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_DOWNLOAD_BASE/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_DOWNLOAD_BASE: "https://user:pass@evil.example/cli",
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_DOWNLOAD_BASE/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_CLI_DOWNLOAD_BASE: "http://127.0.0.1:80.evil.example/cli",
            },
          }),
        ).rejects.toThrow(/Invalid CUEBOOK_CLI_DOWNLOAD_BASE/)

        await expect(
          execFileAsync("/bin/sh", [installScript], {
            env: {
              ...okEnv,
              CUEBOOK_EXPECTED_SHA256: `aaaa${"z".repeat(60)}`,
            },
          }),
        ).rejects.toThrow(/Malformed expected SHA-256 digest/)

        const legacyOriginHome = join(sandbox, "home-legacy-origin")
        await mkdir(legacyOriginHome, { recursive: true })
        const legacyEnv: NodeJS.ProcessEnv = {
          ...okEnv,
          HOME: legacyOriginHome,
          CUEBOOK_INSTALL_DIR: join(legacyOriginHome, ".local", "bin"),
          CUEBOOK_SHARE_DIR: join(legacyOriginHome, ".local", "share", "cuebook"),
          CUEBOOK_BUNDLE_PATH: join(repoRoot, "dist", "cbk.mjs"),
          CUEBOOK_SHA256_PATH: join(repoRoot, "dist", "cbk.mjs.sha256"),
          CUEBOOK_INSTALL_ORIGIN: "https://legacy.example",
        }
        delete legacyEnv.CUEBOOK_CLI_DOWNLOAD_BASE
        const legacyRun = await execFileAsync("/bin/sh", [installScript], { env: legacyEnv })
        expect(legacyRun.stderr).toContain("CUEBOOK_INSTALL_ORIGIN is deprecated and ignored")
      })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it("ships a valid UTF-8 Windows PowerShell installer (install.ps1) with GitHub Releases download source, SHA-256 verification, PATH update, and safe skills install", async () => {
    const ps1Path = join(repoRoot, "install.ps1")
    const ps1Buf = await readFile(ps1Path)
    // Pure UTF-8 without BOM and without replacement characters
    expect(ps1Buf[0] === 0xef && ps1Buf[1] === 0xbb && ps1Buf[2] === 0xbf).toBe(false)
    const ps1Source = ps1Buf.toString("utf8")
    expect(ps1Source).not.toContain("\uFFFD")

    // GitHub Releases download variables & server origin decoupling aligned with install.sh
    expect(ps1Source).toContain(
      "https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1",
    )
    expect(ps1Source).toContain("CUEBOOK_CLI_RELEASE_REPO")
    expect(ps1Source).toContain("CUEBOOK_CLI_VERSION")
    expect(ps1Source).toContain("CUEBOOK_CLI_DOWNLOAD_BASE")
    expect(ps1Source).toContain("embedded credentials are not allowed")
    expect(ps1Source).toContain("CUEBOOK_INSTALL_ORIGIN is deprecated and ignored")
    expect(ps1Source).toContain("CUEBOOK_SERVER_URL")
    expect(ps1Source).toContain("$SERVER_ORIGIN")
    expect(ps1Source).toContain("https://cuebook.app")
    expect(ps1Source).toContain("releases/latest/download")
    expect(ps1Source).toContain("releases/download/$TAG")
    expect(ps1Source).not.toContain("/cli/install.ps1")
    expect(ps1Source).not.toContain("/cli/cbk.mjs")

    // Node >= 20 check, SHA-256 verification, cmd wrappers (goto without parenthesized %ERRORLEVEL%, CRLF), and array-safe user PATH update
    expect(ps1Source).toContain("Get-FileHash")
    expect(ps1Source).toContain("SHA256")
    expect(ps1Source).toContain("cbk.cmd")
    expect(ps1Source).toContain("cuebook.cmd")
    expect(ps1Source).toContain("goto :run_pinned")
    expect(ps1Source).toContain("goto :run_path_node")
    expect(ps1Source).toContain("goto :no_node")
    expect(ps1Source).toContain('($wrapperLines -join "`r`n")')
    expect(ps1Source).toContain('[Environment]::SetEnvironmentVariable("Path"')
    expect(ps1Source).toContain("(@($entries) + @($DirToAdd)) -join ';'")

    // Safe for `irm ... | iex`: never call bare `exit 0` or `exit 1` in PowerShell host scope
    expect(ps1Source).not.toMatch(/^\s*exit\s+[01]\s*$/m)
    expect(ps1Source).toContain('throw "cbk-install error: $Message"')

    // Official 5 skills + .zip suffix for PS 5.1 Expand-Archive + zip traversal safety + physical path dedupe + skip flag
    expect(ps1Source).toContain("CUEBOOK_SKIP_SKILLS")
    expect(ps1Source).toContain(".cbk-skills.tmp.$PID_STR.zip")
    expect(ps1Source).toContain("Expand-Archive")
    expect(ps1Source).toContain("Test-ZipArchiveSafe")
    expect(ps1Source).toContain("Resolve-PhysicalPath")
    expect(ps1Source).toContain("query-cuebook")
    expect(ps1Source).toContain("variant-hunter")
    expect(ps1Source).toContain("chain-dispersion")
    expect(ps1Source).toContain("morning-desk-brief")
    expect(ps1Source).toContain("portfolio-watch")
    expect(ps1Source).toContain("Copy the 5 directories")
    expect(ps1Source).toContain("cuebook-skills/archive/refs/heads/main.zip")
  })
})
