// Writes this package's version into the compiled build-version module, so built
// and bundled consumers report it without a runtime package.json read.
// Usage: bun scripts/stamp-version.mjs [packageRoot]
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const packageRoot = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."))
const { version } = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"))
if (typeof version !== "string" || !version.trim()) {
  throw new Error(`${packageRoot}/package.json has no version`)
}
const target = path.join(packageRoot, "dist", "sdk", "build-version.js")
readFileSync(target) // Fail loudly if tsc did not emit the module first.
writeFileSync(target, `export const BUILD_VERSION = ${JSON.stringify(version.trim())};\n`)
