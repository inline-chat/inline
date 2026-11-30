import { readFileSync } from "node:fs"
import { BUILD_VERSION } from "./build-version.js"

let cached: string | undefined | null = null

// Best-effort. Used for ConnectionInit.clientVersion.
//
// Built output carries the version as a literal, so the published files and any
// bundle made from them report it without resolving a package.json relative to
// wherever they end up. Only unbuilt source (monorepo dev and tests) reads it.
export const getSdkVersion = (): string | undefined => {
  if (cached !== null) return cached
  cached = BUILD_VERSION ?? readSourcePackageVersion()
  return cached
}

function readSourcePackageVersion(): string | undefined {
  try {
    // From `src/sdk/sdk-version.ts`, `../../package.json` is this package's root.
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string") {
      return parsed.version.trim() || undefined
    }
  } catch {
    // ignore
  }
  return undefined
}
