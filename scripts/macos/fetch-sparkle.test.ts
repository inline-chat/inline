import { spawnSync } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "fetch-sparkle.sh");
// The zip a release build already downloaded, when this checkout has one.
const realZip = resolve(import.meta.dir, "../../.action/sparkle/2.9.3/sparkle.zip");
const fakeCurl = `#!/bin/bash
while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out="$2"; shift; done
echo called >> "$FAKE_CURL_LOG"
cat "$FAKE_SPARKLE_ZIP" > "$out"
`;

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "inline-fetch-sparkle-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/curl"), fakeCurl);
  chmodSync(join(root, "bin/curl"), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fetch(version: string, zip: string) {
  const result = spawnSync({
    cmd: ["bash", script, version, join(root, "sparkle")],
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, FAKE_SPARKLE_ZIP: zip, FAKE_CURL_LOG: join(root, "curl.log") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

describe("fetch-sparkle.sh", () => {
  test("refuses a download that does not match the pinned checksum", () => {
    writeFileSync(join(root, "other.zip"), "not sparkle");
    const result = fetch("2.9.3", join(root, "other.zip"));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not the pinned 3a5d7fd6");
    expect(readdirSync(join(root, "sparkle"))).toEqual([]);
  });

  test("refuses a version with no pinned checksum before downloading", () => {
    const result = fetch("2.9.4", join(root, "missing.zip"));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("No SHA-256 pinned for Sparkle 2.9.4");
    expect(existsSync(join(root, "curl.log"))).toBe(false);
  });

  test("uses a folder unpacked earlier without downloading", () => {
    mkdirSync(join(root, "sparkle/Sparkle.xcframework"), { recursive: true });
    writeFileSync(join(root, "sparkle/Sparkle.xcframework/Info.plist"), "");
    expect(fetch("2.9.3", join(root, "missing.zip")).exitCode).toBe(0);
    expect(existsSync(join(root, "curl.log"))).toBe(false);
  });

  test.skipIf(!existsSync(realZip))("unpacks the real release zip", () => {
    const result = fetch("2.9.3", realZip);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(root, "sparkle/Sparkle.xcframework/Info.plist"))).toBe(true);
    expect(existsSync(join(root, "sparkle/bin/sign_update"))).toBe(true);
  });
});
