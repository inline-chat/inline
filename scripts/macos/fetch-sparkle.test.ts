import { spawnSync } from "bun";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "fetch-sparkle.sh");
// The zip a release build already downloaded, when this checkout has one.
const realZip = resolve(import.meta.dir, "../../.action/sparkle/2.9.3/sparkle.zip");
const pinned = "3a5d7fd698acc39c122e75764ed3614b472b284cc483f32ae7006d86c513370c";
// Unpacking the real zip can pass 5 s on a busy machine.
setDefaultTimeout(60_000);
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

/** A folder unpacked before the pin existed, with a file the zip does not have. */
function unchecked() {
  mkdirSync(join(root, "sparkle/Sparkle.xcframework"), { recursive: true });
  writeFileSync(join(root, "sparkle/Sparkle.xcframework/Info.plist"), "unchecked");
  writeFileSync(join(root, "sparkle/Sparkle.xcframework/extra.dylib"), "unchecked");
}

function expectReal() {
  expect(readFileSync(join(root, "sparkle/Sparkle.xcframework/Info.plist"), "utf8")).not.toBe("unchecked");
  expect(existsSync(join(root, "sparkle/Sparkle.xcframework/extra.dylib"))).toBe(false);
  expect(existsSync(join(root, "sparkle/bin/sign_update"))).toBe(true);
  expect(readFileSync(join(root, "sparkle/.sparkle-sha256"), "utf8")).toBe(`${pinned}\n`);
  expect(readdirSync(join(root, "sparkle")).filter((name) => name.startsWith(".sparkle-unpack"))).toEqual([]);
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

  test("uses a folder it checked without downloading", () => {
    unchecked();
    writeFileSync(join(root, "sparkle/.sparkle-sha256"), `${pinned}\n`);
    expect(fetch("2.9.3", join(root, "missing.zip")).exitCode).toBe(0);
    expect(existsSync(join(root, "curl.log"))).toBe(false);
  });

  test("never uses a folder it did not check when no matching zip comes", () => {
    unchecked();
    writeFileSync(join(root, "other.zip"), "not sparkle");
    const result = fetch("2.9.3", join(root, "other.zip"));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not the pinned");
    expect(existsSync(join(root, "sparkle/.sparkle-sha256"))).toBe(false);
  });

  test("forgets its marker as soon as it starts changing a folder", () => {
    writeFileSync(join(root, "other.zip"), "not sparkle");
    mkdirSync(join(root, "sparkle"));
    // Marked, but Info.plist is gone: an unpack that stopped halfway.
    writeFileSync(join(root, "sparkle/.sparkle-sha256"), `${pinned}\n`);
    expect(fetch("2.9.3", join(root, "other.zip")).exitCode).toBe(1);
    expect(existsSync(join(root, "sparkle/.sparkle-sha256"))).toBe(false);
  });

  test.skipIf(!existsSync(realZip))("unpacks a folder it did not check again from the matching zip beside it", () => {
    unchecked();
    copyFileSync(realZip, join(root, "sparkle/sparkle.zip"));
    expect(fetch("2.9.3", join(root, "missing.zip")).exitCode).toBe(0);
    expect(existsSync(join(root, "curl.log"))).toBe(false);
    expectReal();
  });

  test.skipIf(!existsSync(realZip))("replaces a folder it did not check, and a zip that does not match, with a checked download", () => {
    unchecked();
    writeFileSync(join(root, "sparkle/sparkle.zip"), "not sparkle");
    expect(fetch("2.9.3", realZip).exitCode).toBe(0);
    expect(readFileSync(join(root, "curl.log"), "utf8")).toBe("called\n");
    expectReal();
    expect(fetch("2.9.3", realZip).exitCode).toBe(0);
    expect(readFileSync(join(root, "curl.log"), "utf8")).toBe("called\n");
  });

  test.skipIf(!existsSync(realZip))("unpacks the real release zip", () => {
    const result = fetch("2.9.3", realZip);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(root, "sparkle/Sparkle.xcframework/Info.plist"))).toBe(true);
    expect(existsSync(join(root, "sparkle/bin/sign_update"))).toBe(true);
    expect(readFileSync(join(root, "sparkle/.sparkle-sha256"), "utf8")).toBe(`${pinned}\n`);
  });
});
