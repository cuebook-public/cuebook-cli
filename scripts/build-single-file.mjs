import { createHash } from "node:crypto"
import { chmod, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const distDir = resolve(repoRoot, "dist")
const entryFile = resolve(distDir, "cli.js")
const outBundle = resolve(distDir, "cbk.mjs")
const outSha256 = resolve(distDir, "cbk.mjs.sha256")

const IMPORT_STATEMENT_RE = /^import\s+([\s\S]*?)\s+from\s+"([^"]+)"\s*;?\s*$/gm
const TOP_LEVEL_DECL_RE =
  /^(?:export\s+)?(?:async\s+function|function|class|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm

function parseNamedSpecifiers(clause) {
  const match = clause.match(/\{([\s\S]*)\}/)
  if (!match?.[1]) {
    throw new Error(`Unsupported import clause in bundle input: "${clause}"`)
  }
  return match[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
}

async function bundleFromDist() {
  const visited = new Set()
  const visiting = new Set()
  const orderedModules = []
  const nodeBuiltinImports = new Map()

  async function visitModule(filePath, isEntry = false) {
    if (visited.has(filePath)) return
    if (visiting.has(filePath)) {
      throw new Error(`Circular runtime dependency detected while bundling: ${filePath}`)
    }
    visiting.add(filePath)

    const rawSource = await readFile(filePath, "utf8")
    const localDeps = []

    const strippedImports = rawSource
      .replace(/^#!\/usr\/bin\/env node\r?\n/, "")
      .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
      .replace(IMPORT_STATEMENT_RE, (_full, clause, specifier) => {
        if (specifier.startsWith("node:")) {
          const names = parseNamedSpecifiers(clause)
          const set = nodeBuiltinImports.get(specifier) ?? new Set()
          for (const name of names) set.add(name)
          nodeBuiltinImports.set(specifier, set)
          return ""
        }
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
          const depPath = resolve(dirname(filePath), specifier)
          localDeps.push(depPath)
          return ""
        }
        throw new Error(
          `Forbidden external runtime dependency "${specifier}" found in ${filePath}. Runtime must have zero third-party dependencies.`,
        )
      })

    for (const dep of localDeps) {
      await visitModule(dep, false)
    }

    const transformedBody = isEntry
      ? strippedImports.trim()
      : strippedImports
          .replace(/^export\s+(?=(?:async\s+function|function|class|const|let)\s+)/gm, "")
          .trim()

    if (/^export\s+/m.test(transformedBody)) {
      throw new Error(`Unhandled export syntax remaining in ${filePath}`)
    }

    visiting.delete(filePath)
    visited.add(filePath)
    orderedModules.push({ filePath, body: transformedBody })
  }

  await visitModule(entryFile, true)

  // Verify no duplicate top-level identifier declarations across modules.
  const declaredIdentifiers = new Map()
  for (const mod of orderedModules) {
    for (const match of mod.body.matchAll(TOP_LEVEL_DECL_RE)) {
      const ident = match[1]
      if (!ident) continue
      const existingOwner = declaredIdentifiers.get(ident)
      if (existingOwner && existingOwner !== mod.filePath) {
        throw new Error(
          `Duplicate top-level identifier "${ident}" between ${existingOwner} and ${mod.filePath}`,
        )
      }
      declaredIdentifiers.set(ident, mod.filePath)
    }
  }

  const builtinLines = Array.from(nodeBuiltinImports.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([specifier, namesSet]) => {
      const names = Array.from(namesSet).sort((a, b) => a.localeCompare(b))
      return `import { ${names.join(", ")} } from "${specifier}"`
    })

  const sections = [
    "#!/usr/bin/env node",
    "// Generated single-file zero-dependency Cuebook CLI bundle (cbk.mjs)",
    builtinLines.join("\n"),
    ...orderedModules.map((mod) => mod.body).filter(Boolean),
  ]

  const finalCode = `${sections.join("\n\n")}\n`
  await writeFile(outBundle, finalCode, { encoding: "utf8", mode: 0o755 })
  await chmod(outBundle, 0o755)

  const sha256Hex = createHash("sha256").update(finalCode, "utf8").digest("hex")
  await writeFile(outSha256, `${sha256Hex}  cbk.mjs\n`, { encoding: "utf8" })
}

await bundleFromDist()
