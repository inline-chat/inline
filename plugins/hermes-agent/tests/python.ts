import { spawnSync } from "node:child_process"

// Hermes requires Python >= 3.11 (asyncio primitives created outside a running loop, among
// other things). A bare `python3` on macOS is often Xcode's 3.9, which fails for reasons that
// have nothing to do with the adapter. Prefer an explicit override, then the newest supported
// interpreter on PATH, and fail loudly instead of running on an unsupported one.
const MIN_MINOR = 11
const CANDIDATES = ["python3.14", "python3.13", "python3.12", "python3.11", "python3"]

function supported(bin: string): boolean {
  const probe = spawnSync(bin, ["-c", "import sys; print(sys.version_info[0], sys.version_info[1])"], {
    encoding: "utf8",
  })
  if (probe.status !== 0) return false
  const [major, minor] = probe.stdout.trim().split(" ").map(Number)
  return major === 3 && (minor ?? 0) >= MIN_MINOR
}

function resolvePython(): string {
  const override = process.env.INLINE_HERMES_TEST_PYTHON?.trim()
  if (override) {
    if (!supported(override)) throw new Error(`INLINE_HERMES_TEST_PYTHON=${override} is not Python >= 3.${MIN_MINOR}`)
    return override
  }
  const found = CANDIDATES.find(supported)
  if (!found) {
    throw new Error(`Hermes tests need Python >= 3.${MIN_MINOR}; set INLINE_HERMES_TEST_PYTHON to one`)
  }
  return found
}

export const python = resolvePython()
