import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const packageVersion = (JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as { version: string }).version

describe("sdk-version", () => {
  afterEach(() => {
    vi.doUnmock("node:fs")
    vi.doUnmock("./build-version.js")
    vi.resetModules()
  })

  it("reports this package's version from source", async () => {
    vi.resetModules()
    const { getSdkVersion } = await import("./sdk-version.js")
    expect(getSdkVersion()).toBe(packageVersion)
  })

  it("prefers the build-stamped version without reading package.json", async () => {
    vi.resetModules()
    const readFileSync = vi.fn(() => JSON.stringify({ version: "9.8.7" }))
    vi.doMock("node:fs", () => ({ readFileSync }))
    vi.doMock("./build-version.js", () => ({ BUILD_VERSION: "1.2.3" }))

    const { getSdkVersion } = await import("./sdk-version.js")
    expect(getSdkVersion()).toBe("1.2.3")
    expect(getSdkVersion()).toBe("1.2.3")
    expect(readFileSync).not.toHaveBeenCalled()
  })

  it("reads and caches the source package.json version", async () => {
    vi.resetModules()
    const readFileSync = vi.fn(() => JSON.stringify({ version: "9.8.7" }))
    vi.doMock("node:fs", () => ({ readFileSync }))

    const { getSdkVersion } = await import("./sdk-version.js")
    expect(getSdkVersion()).toBe("9.8.7")
    expect(getSdkVersion()).toBe("9.8.7")
    expect(readFileSync).toHaveBeenCalledTimes(1)
  })

  it("omits the version when package.json cannot be parsed", async () => {
    vi.resetModules()
    const readFileSync = vi.fn(() => "{ invalid")
    vi.doMock("node:fs", () => ({ readFileSync }))

    const { getSdkVersion } = await import("./sdk-version.js")
    expect(getSdkVersion()).toBeUndefined()
  })

  it("stamps the package version into the built module", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "inline-sdk-stamp-"))
    try {
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: " 4.5.6-alpha.1 " }))
      mkdirSync(path.join(root, "dist", "sdk"), { recursive: true })
      writeFileSync(path.join(root, "dist", "sdk", "build-version.js"), "export const BUILD_VERSION = undefined;\n")

      execFileSync(process.execPath, [path.join(packageRoot, "scripts", "stamp-version.mjs"), root])

      const built = (await import(pathToFileURL(path.join(root, "dist", "sdk", "build-version.js")).href)) as {
        BUILD_VERSION: unknown
      }
      expect(built.BUILD_VERSION).toBe("4.5.6-alpha.1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
