import { execFile } from "node:child_process"

export interface BrowserCommandSpec {
  command: string
  args: string[]
}

const UNSAFE_WIN32_URL_CHARS = /[\r\n"&|<>^%!]/

export function resolveBrowserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserCommandSpec | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null
  }

  const normalized = parsed.toString()
  if (platform === "darwin") {
    return { command: "open", args: [normalized] }
  }
  if (platform === "win32") {
    if (UNSAFE_WIN32_URL_CHARS.test(normalized)) return null
    return { command: "cmd", args: ["/c", "start", "", normalized] }
  }
  return { command: "xdg-open", args: [normalized] }
}

export async function openUrlInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const spec = resolveBrowserCommand(url, platform)
  if (!spec) return false

  return new Promise<boolean>((resolve) => {
    try {
      const child = execFile(
        spec.command,
        spec.args,
        { windowsHide: true, timeout: 5_000 },
        (error) => {
          resolve(!error)
        },
      )
      child.unref()
    } catch {
      resolve(false)
    }
  })
}
