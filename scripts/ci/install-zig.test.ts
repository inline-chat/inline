import { spawnSync } from "bun"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const script = resolve(import.meta.dir, "install-zig.sh")
// Serves the mirror list unless FAKE_NO_MIRRORS is set, and junk for every tarball.
const fakeCurl = `#!/bin/bash
url=""; out=""
while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift;; http*) url="$1";; esac; shift; done
echo "$url" >> "$FAKE_LOG"
case "$url" in
  *community-mirrors.txt) [[ -z "\${FAKE_NO_MIRRORS:-}" ]] || exit 22; printf 'https://one.mirror/zig\\nhttps://two.mirror/zig\\nnot a mirror\\n' ;;
  *) echo junk > "$out" ;;
esac
`

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "inline-install-zig-"))
  mkdirSync(join(root, "bin"))
  writeFileSync(join(root, "bin/curl"), fakeCurl)
  chmodSync(join(root, "bin/curl"), 0o755)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function install(env: Record<string, string> = {}) {
  const result = spawnSync({
    cmd: ["bash", script, join(root, "zig")],
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, FAKE_LOG: join(root, "curl.log"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const log = existsSync(join(root, "curl.log")) ? readFileSync(join(root, "curl.log"), "utf8").trim().split("\n") : []
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), log }
}

describe("install-zig.sh", () => {
  test("tries every mirror, then ziglang.org, and installs nothing that fails the checksum", () => {
    const result = install()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("No source served Zig 0.17.1 with the pinned SHA-256.")
    const tarballs = result.log.slice(1)
    expect(tarballs).toHaveLength(3)
    expect(tarballs.slice(0, 2).sort()).toEqual([expect.stringMatching(/^https:\/\/one\.mirror\/zig\/zig-/), expect.stringMatching(/^https:\/\/two\.mirror\/zig\/zig-/)])
    expect(tarballs[2]).toMatch(/^https:\/\/ziglang\.org\/download\/0\.17\.1\/zig-(x86_64|aarch64)-linux-0\.17\.1\.tar\.xz\?source=inline-cli-release$/)
    expect(existsSync(join(root, "zig"))).toBe(false)
  })

  test("falls back to ziglang.org when the mirror list is unreachable", () => {
    const result = install({ FAKE_NO_MIRRORS: "1" })
    expect(result.exitCode).toBe(1)
    expect(result.log).toHaveLength(2)
    expect(result.log[1]).toStartWith("https://ziglang.org/download/0.17.1/")
  })

  test("refuses a machine with no pinned Zig before downloading", () => {
    writeFileSync(join(root, "bin/uname"), "#!/bin/sh\necho riscv64\n")
    chmodSync(join(root, "bin/uname"), 0o755)
    const result = install()
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("No Zig 0.17.1 is pinned for riscv64.")
    expect(result.log).toEqual([])
  })
})
