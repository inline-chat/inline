import { spawnSync } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "resolve-ci-packages.sh");
// Stands in for xcodebuild: records its arguments, then succeeds or reports a stale Package.resolved.
const fakeXcodebuild = `#!/bin/bash
echo "$*" >> "$FAKE_XCODEBUILD_CALLS"
if [[ "$FAKE_XCODEBUILD" == stale ]]; then
  echo "xcodebuild: error: Could not resolve package dependencies:"
  echo "  an out-of-date resolved file was detected at Package.resolved, which is not allowed when automatic dependency resolution is disabled"
  exit 74
fi
echo "Resolved source packages:"
`;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "inline-resolve-packages-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/xcodebuild"), fakeXcodebuild);
  chmodSync(join(root, "bin/xcodebuild"), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(mode: "ok" | "stale") {
  const result = spawnSync({
    cmd: ["bash", script, "Inline.xcodeproj", "Inline (macOS)", join(root, "derived"), join(root, "logs/resolve.log")],
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, FAKE_XCODEBUILD: mode, FAKE_XCODEBUILD_CALLS: join(root, "calls") },
  });
  const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n");
  return { exitCode: result.exitCode, stderr: result.stderr.toString(), calls };
}

describe("resolve-ci-packages.sh", () => {
  test("resolves only the versions in Package.resolved", () => {
    const { exitCode, calls } = run("ok");
    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("-disableAutomaticPackageResolution");
    expect(calls[0]).toContain("-resolvePackageDependencies");
  });

  test("a Package.resolved that does not match the manifests fails at once", () => {
    const { exitCode, stderr, calls } = run("stale");
    expect(exitCode).toBe(1);
    expect(calls).toHaveLength(1);
    expect(stderr).toContain("Package.resolved does not match the package manifests");
  });

  test("the app builds that follow keep the same rule", () => {
    for (const path of ["build-ci-app.sh", "../macos/build-direct.sh"]) {
      expect(readFileSync(resolve(import.meta.dir, path), "utf8")).toContain("-disableAutomaticPackageResolution");
    }
  });
});
