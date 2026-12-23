import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { metadataMismatches, type BuiltAppMetadata } from "./app-release-metadata";
import { macosReleaseSourceDiffPaths, macosReleaseSourceStatusLines } from "./macos-source-snapshot";
import {
  appcastXmlForBuildAllocation,
  assertRemoteDmgKeyInUse,
  usePinnedCreateDmg,
  assertNightlyMainStillSelected,
  decideAppcastFetch,
  firstVacantMacBuild,
  nextMacArtifactBuild,
  releaseIntegrityGateErrors,
  safeResumeTask,
} from "./release-app";
import { childEnv } from "./child-process";

const releaseAppSource = readFileSync(resolve(import.meta.dir, "release-app.ts"), "utf8");
const buildDirectSource = readFileSync(resolve(import.meta.dir, "build-direct.sh"), "utf8");
const sourceSnapshotSource = readFileSync(resolve(import.meta.dir, "macos-source-snapshot.ts"), "utf8");
const updateAppcastSource = readFileSync(resolve(import.meta.dir, "update_appcast.py"), "utf8");

function gitFixture(rootDir: string, args: string[]): void {
  const result = spawnSync({ cmd: ["git", "-C", rootDir, ...args], stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr).trim());
  }
}

function metadata(overrides: Partial<BuiltAppMetadata> = {}): BuiltAppMetadata {
  return {
    infoPlist: "/fixture/Inline.app/Contents/Info.plist",
    buildNumber: "4766",
    version: "1.2.3",
    commit: "abc1234",
    feedUrl: "https://updates.invalid/mac/tip/appcast.xml",
    minimumSystemVersion: "15.2",
    sparklePublicKey: "app-key",
    ...overrides,
  };
}

describe("release integrity helpers", () => {
  test("the publishing guard qualifies the exact source and channel again, and stops on red CI", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "inline-macos-channel-guard-"));
    const scripts = join(rootDir, "scripts/ci");
    mkdirSync(scripts, { recursive: true });
    const policy = join(scripts, "nightly-tip-gate.py");
    const sha = "a".repeat(40);
    const original = { ...process.env };
    try {
      process.env.INLINE_NIGHTLY_MAIN_SHA = sha;
      process.env.EXPECTED_SHA = "b".repeat(40);
      process.env.MACOS_RELEASE_CHANNEL = "tip";
      writeFileSync(policy, `import os,sys\nassert sys.argv[1] == 'qualify-macos'\nassert os.environ['EXPECTED_SHA'] == '${sha}'\nassert os.environ['MACOS_RELEASE_CHANNEL'] == 'beta'\n`);
      const ctx = { rootDir, channel: "beta" as const, experimentalTip: false, sourceCommit: sha };
      expect(() => assertNightlyMainStillSelected(ctx)).not.toThrow();
      expect(() => assertNightlyMainStillSelected({ ...ctx, sourceCommit: "b".repeat(40) })).toThrow("does not match");
      expect(() => assertNightlyMainStillSelected({ ...ctx, experimentalTip: true })).toThrow("does not match");
      expect(() => assertNightlyMainStillSelected({ ...ctx, channel: "stable" })).toThrow("does not match");
      writeFileSync(policy, "raise ValueError('selected commit is no longer green')\n");
      expect(() => assertNightlyMainStillSelected(ctx)).toThrow("no longer green");
    } finally {
      for (const name of ["INLINE_NIGHTLY_MAIN_SHA", "EXPECTED_SHA", "MACOS_RELEASE_CHANNEL"]) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("resume restarts from the nearest durable prerequisite", () => {
    expect(safeResumeTask("build", "release")).toBe("build");
    expect(safeResumeTask("upload-dmg", "release")).toBe("post-check");
    expect(safeResumeTask("gen-appcast", "release")).toBe("post-check");
    expect(safeResumeTask("validate-appcast", "release")).toBe("post-check");
    expect(safeResumeTask("upload-appcast", "release")).toBe("post-check");
    expect(safeResumeTask("github", "release")).toBe("post-check");
    expect(safeResumeTask("validate-appcast", "rollback")).toBe("fetch-appcast");
    expect(safeResumeTask("upload-appcast", "drop-build")).toBe("fetch-appcast");
  });

  test("appcast history is created only from an explicit confirmed 404", () => {
    expect(decideAppcastFetch(0, 200, false)).toBe("use-existing");
    expect(decideAppcastFetch(0, 404, true)).toBe("create-new");
    expect(() => decideAppcastFetch(0, 200, true)).toThrow("already exists");
    expect(() => decideAppcastFetch(0, 404, false)).toThrow("does not exist");
    expect(() => decideAppcastFetch(28, 0, true)).toThrow("Refusing to replace feed history");
    expect(() => decideAppcastFetch(28, 404, true)).toThrow("curl exit 28");
    expect(() => decideAppcastFetch(22, 500, false)).toThrow("HTTP 500");
  });

  test("first tip publication does not read a missing appcast", () => {
    let readCount = 0;
    const readExisting = () => {
      readCount += 1;
      return "<rss><channel><item><sparkle:version>5225</sparkle:version></item></channel></rss>";
    };

    expect(appcastXmlForBuildAllocation("create-new", readExisting)).toBeUndefined();
    expect(readCount).toBe(0);
    expect(appcastXmlForBuildAllocation("use-existing", readExisting)).toContain("5225");
    expect(readCount).toBe(1);
  });

  test("tip and beta builds stay integer and advance past feed collisions", () => {
    const appcast = (versions: string[]) => `<rss><channel>${versions.map((version) => `<item><sparkle:version>${version}</sparkle:version></item>`).join("")}</channel></rss>`;
    expect(nextMacArtifactBuild("5226", undefined, false)).toBe("5226");
    expect(nextMacArtifactBuild("5226", undefined, true)).toBe("5227");
    expect(nextMacArtifactBuild("5226", appcast(["5182"]), false)).toBe("5226");
    expect(nextMacArtifactBuild("5226", appcast(["5182"]), true)).toBe("5227");
    expect(nextMacArtifactBuild("5227", appcast(["5227"]), false)).toBe("5228");
    expect(nextMacArtifactBuild("5226", appcast(["5229"]), true)).toBe("5230");
    expect(() => nextMacArtifactBuild("5226", appcast([]), false)).toThrow("has no versions");
    expect(() => nextMacArtifactBuild("5226", appcast(["5226.1"]), true)).toThrow("unsupported");
  });

  test("channel build allocation skips DMGs orphaned before appcast publication", async () => {
    const checked: string[] = [];
    const build = await firstVacantMacBuild("5226", async (candidate) => {
      checked.push(candidate);
      return candidate === "5226" || candidate === "5227";
    });
    expect(build).toBe("5228");
    expect(checked).toEqual(["5226", "5227", "5228"]);
  });

  test("channel and DerivedData ownership use exclusive filesystem locks", () => {
    expect(releaseAppSource).toContain('mkdirSync(path, { mode: 0o700 })');
    expect(releaseAppSource).toContain('`channel-${ctx.channel}.lockdir`');
    expect(releaseAppSource).toContain('pathLockName("derived-data", ctx.derivedData)');
    expect(releaseAppSource).toContain("existsSync(path) ? realpathSync(path) : resolve(path)");
    expect(releaseAppSource).toContain("if (handlingInterrupt) throw new Error");
    expect(releaseAppSource).toContain("release locks were intentionally preserved");
  });

  test("publication cannot skip its integrity gates", () => {
    const base = { releaseTag: "tip", skipGithubRelease: false };
    expect(releaseIntegrityGateErrors({ ...base, skip: new Set() })).toEqual([]);
    expect(releaseIntegrityGateErrors({
      ...base,
      skip: new Set(["post-check", "verify-dmg", "gen-appcast", "validate-appcast"]),
    })).toEqual([
      "post-check cannot be skipped while publishing a DMG or appcast",
      "verify-dmg cannot be skipped while publishing to R2",
      "gen-appcast cannot be skipped while uploading appcast.xml",
      "validate-appcast cannot be skipped while uploading appcast.xml",
    ]);
    expect(releaseIntegrityGateErrors({
      releaseTag: "",
      skipGithubRelease: true,
      skip: new Set(["upload-dmg", "upload-appcast", "post-check", "verify-dmg", "gen-appcast", "validate-appcast"]),
    })).toEqual([]);
  });

  test("publication binds frozen source and exact local/remote artifacts", () => {
    expect(releaseAppSource).toContain('EXPECTED_SOURCE_COMMIT: ctx.experimentalTip ? "" : ctx.sourceCommit');
    expect(releaseAppSource).toContain('EXPECTED_SOURCE_BUILD: ctx.experimentalTip ? "" : ctx.sourceBuild');
    expect(releaseAppSource).toContain('APP_PATH: ""');
    expect(releaseAppSource).toContain('remoteSha256 !== ctx.dmgSha256');
    expect(releaseAppSource).toContain('APPCAST_EXPECTED_ETAG: ctx.appcastExpectedEtag');
    expect(releaseAppSource).toContain('RELEASE_CHANNEL_LOCK_TOKEN: ctx.channelLockToken');
    expect(releaseAppSource).toContain("Artifact provenance not found");
    expect(releaseAppSource).toContain("provenance.appExecutableSha256 === executableSha256");
    expect(releaseAppSource).toContain('"Latest Sparkle release", ctx.sourceCommit');
    expect(releaseAppSource).toContain("Public macOS releases require clean frozen release inputs on every channel");
    expect(releaseAppSource).toContain("macosReleaseSourceStatusLines(ctx.rootDir)");
    expect(releaseAppSource).toContain('ctx.experimentalTip ? "1" : "0"');
    expect(releaseAppSource).toContain('provenance.sourceState === "experimental-tip"');
    expect(releaseAppSource).toContain('experimental-${ctx.sourceSnapshot.slice(0, 12)}');
    expect(releaseAppSource).toContain("stageMacosSourceSnapshot(ctx.rootDir, ctx.sourceRoot, ctx.sourceManifestPath)");
    expect(releaseAppSource).toContain('resolve(ctx.sourceRoot || ctx.rootDir, "scripts/macos/build-direct.sh")');
    expect(buildDirectSource).toContain('verify_frozen_source');
    expect(buildDirectSource).toContain('"sourceClean": source_clean == "1"');
    expect(buildDirectSource).toContain('"sourceSnapshotSha256": source_snapshot');
    expect(buildDirectSource).toContain('bun run "${ROOT_DIR}/scripts/macos/macos-source-snapshot.ts"');
    expect(buildDirectSource).toContain('--root "${ROOT_DIR}" --status');
    expect(buildDirectSource).toContain('--diff-from-commit "${EXPECTED_SOURCE_COMMIT}"');
    expect(buildDirectSource).not.toContain("Source commit changed during release");
    expect(buildDirectSource).toContain('--manifest "${SOURCE_SNAPSHOT_MANIFEST}"');
    expect(buildDirectSource).toContain('RELEASE_CONFIG_ROOT=${RELEASE_CONFIG_ROOT:-"${ROOT_DIR}"}');
    expect(sourceSnapshotSource).toContain('["apple", "scripts/apple", "scripts/macos", "bun.lock"]');
    expect(sourceSnapshotSource).toContain('component === ".env" || component.startsWith(".env.")');
    expect(sourceSnapshotSource).toContain("assertSafeSymlink(rootDir, relativePath, absolutePath)");
    expect(sourceSnapshotSource).toContain("copiedPaths.length !== finalPaths.length");
    expect(sourceSnapshotSource).toContain('sourceSha256 !== stagedSha256 || sourceSha256 !== sourceSha256AfterVerification');
    expect(buildDirectSource).toContain('Artifact provenance: ${ARTIFACT_PROVENANCE_PATH}');
  });

  test("publication checks the signing key before the build, before upload, and on the signed DMG", () => {
    const preflight = releaseAppSource.slice(releaseAppSource.indexOf("const runPreflight"), releaseAppSource.indexOf('id: "preflight"'));
    expect(preflight).toContain("assertSparkleKeyPair(privateKey,");
    const identity = releaseAppSource.slice(releaseAppSource.indexOf("function verifyArtifactIdentity"), releaseAppSource.indexOf("function assertFrozenSource"));
    expect(identity).toContain("assertSparkleKeyPair(sparklePrivateKey(), appMetadata.sparklePublicKey)");
    expect(identity).toContain("assertSparkleKeyInUse(appMetadata.sparklePublicKey)");
    expect(releaseAppSource).toContain('verifiedUpdateSignature(readFileSync(ctx.signUpdatePath, "utf8"), readFileSync(ctx.dmgPath), appPublicKey)');
    expect(releaseAppSource).toContain('"--require-signature", ctx.updateSignature');
  });

  test.skipIf(process.platform !== "darwin")("rollback and drop-build refuse a DMG with a retired update key", () => {
    const dir = mkdtempSync(join(tmpdir(), "inline-rollback-dmg-"));
    try {
      const source = join(dir, "source");
      mkdirSync(source);
      const app = join(source, "Inline.app");
      const copy = spawnSync({ cmd: ["cp", "-R", resolve(import.meta.dir, "test-fixtures/app-release-metadata"), app] });
      expect(copy.exitCode).toBe(0);
      const dmg = join(dir, "Inline.dmg");
      const create = spawnSync({ cmd: ["hdiutil", "create", "-quiet", "-srcfolder", source, "-volname", "Inline", "-format", "UDZO", dmg], stderr: "pipe" });
      expect(create.exitCode).toBe(0);
      const url = `file://${dmg}`;
      const download = join(dir, "remote-Inline.dmg");
      const appKey = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
      expect(assertRemoteDmgKeyInUse(url, "4766", download, {}).sparklePublicKey).toBe(appKey);
      expect(() => assertRemoteDmgKeyInUse(url, "4766", download, { [appKey]: "2026-12-20" })).toThrow("Build 4766 would be the newest item");
      expect(() => assertRemoteDmgKeyInUse(url, "4767", download, {})).toThrow("holds build 4766, not build 4767");
      expect(() => assertRemoteDmgKeyInUse(`file://${dir}/missing.dmg`, "4766", download, {})).toThrow("DMG not reachable");
      expect(existsSync(download)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000); // hdiutil plus curl retrying the missing file for ~15 s

  test("no child process gets the update signing key, and the app build drops release-only keys", () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { SPARKLE_PRIVATE_KEY: "a", MACOS_SPARKLE_PRIVATE_KEY: "b", PREVIOUS_SPARKLE_PRIVATE_KEY: "c", MACOS_SPARKLE_PUBLIC_KEY: "d" });
      const env = childEnv({ CHANNEL: "tip" });
      expect([env.SPARKLE_PRIVATE_KEY, env.MACOS_SPARKLE_PRIVATE_KEY, env.PREVIOUS_SPARKLE_PRIVATE_KEY]).toEqual([undefined, undefined, undefined]);
      expect([env.MACOS_SPARKLE_PUBLIC_KEY, env.CHANNEL]).toEqual(["d", "tip"]);
    } finally {
      for (const name of ["SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PRIVATE_KEY", "PREVIOUS_SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PUBLIC_KEY"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
    expect(releaseAppSource).not.toMatch(/env: \{ \.\.\.process\.env/);
    const build = readFileSync(resolve(import.meta.dir, "build-direct.sh"), "utf8");
    const drop = build.indexOf("unset MACOS_SPARKLE_PRIVATE_KEY SPARKLE_PRIVATE_KEY PREVIOUS_SPARKLE_PRIVATE_KEY");
    expect(drop).toBeGreaterThan(build.indexOf('source "${RELEASE_CONFIG_ROOT}/scripts/.env"'));
    expect(build.slice(drop, build.indexOf("\n", build.indexOf("export -n", drop)))).toMatch(/PUBLIC_RELEASES_R2_SECRET_ACCESS_KEY SENTRY_AUTH_TOKEN GH_TOKEN GITHUB_TOKEN\nexport -n APPLE_NOTARIZATION_KEY APPLE_PASSWORD$/);
    for (const tool of ["create-dmg --version", "xcodebuild \\", "bun run"]) expect(build.indexOf(tool), tool).toBeGreaterThan(drop);
  });

  test("releases prefer the pinned create-dmg when it is installed", () => {
    const dir = mkdtempSync(join(tmpdir(), "inline-pinned-create-dmg-"));
    try {
      const empty: Record<string, string | undefined> = { PATH: "/usr/bin" };
      usePinnedCreateDmg(dir, empty);
      expect(empty).toEqual({ PATH: "/usr/bin" });
      mkdirSync(join(dir, "scripts/macos/dmg/node_modules/create-dmg"), { recursive: true });
      writeFileSync(join(dir, "scripts/macos/dmg/node_modules/create-dmg/package.json"), "{}");
      const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
      usePinnedCreateDmg(dir, env);
      expect(env.CREATE_DMG_DIR).toBe(join(dir, "scripts/macos/dmg/node_modules/create-dmg"));
      expect(env.PATH).toBe(`${join(dir, "scripts/macos/dmg/node_modules/.bin")}:/usr/bin`);
      const chosen: Record<string, string | undefined> = { PATH: "/usr/bin", CREATE_DMG_DIR: "/chosen" };
      usePinnedCreateDmg(dir, chosen);
      expect(chosen).toEqual({ PATH: "/usr/bin", CREATE_DMG_DIR: "/chosen" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rollback checks the DMG it makes newest; drop-build never changes the newest", () => {
    const rollback = releaseAppSource.slice(releaseAppSource.indexOf('id: "verify-rollback-dmg"'), releaseAppSource.indexOf('id: "validate-appcast"', releaseAppSource.indexOf('id: "verify-rollback-dmg"')));
    expect(rollback).toContain("assertRemoteDmgKeyInUse(ctx.dmgUrl, ctx.rollbackSelectedBuild,");
    expect(releaseAppSource).not.toContain('id: "verify-prune-dmg"');
    expect(readFileSync(resolve(import.meta.dir, "prune_appcast.py"), "utf8")).toContain("Refusing to drop the latest appcast item");
  });

  test("source cleanliness ignores unrelated work and catches every macOS release input", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "inline-macos-release-status-"));
    for (const directory of ["apple", "landing", "scripts/apple", "scripts/macos"]) {
      mkdirSync(resolve(rootDir, directory), { recursive: true });
    }
    const fixtures = {
      "apple/App.swift": "let releaseFixture = 1\n",
      "landing/index.ts": "export const landingFixture = 1;\n",
      "scripts/apple/helper.ts": "export const appleHelper = 1;\n",
      "scripts/macos/release-app.ts": "export const releaseHelper = 1;\n",
      "bun.lock": "fixture\n",
    };
    for (const [path, contents] of Object.entries(fixtures)) {
      writeFileSync(resolve(rootDir, path), contents);
    }
    gitFixture(rootDir, ["init", "--quiet"]);
    gitFixture(rootDir, ["config", "user.name", "Inline Test"]);
    gitFixture(rootDir, ["config", "user.email", "inline-test@example.invalid"]);
    gitFixture(rootDir, ["add", "."]);
    gitFixture(rootDir, ["commit", "--quiet", "--no-gpg-sign", "-m", "fixture"]);
    const sourceCommit = new TextDecoder().decode(spawnSync({
      cmd: ["git", "-C", rootDir, "rev-parse", "HEAD"],
      stdout: "pipe",
    }).stdout).trim();

    writeFileSync(resolve(rootDir, "landing/index.ts"), "export const landingFixture = 2;\n");
    expect(macosReleaseSourceStatusLines(rootDir)).toEqual([]);
    gitFixture(rootDir, ["add", "landing/index.ts"]);
    gitFixture(rootDir, ["commit", "--quiet", "--no-gpg-sign", "-m", "unrelated landing change"]);
    expect(macosReleaseSourceDiffPaths(rootDir, sourceCommit)).toEqual([]);

    for (const path of ["apple/App.swift", "scripts/apple/helper.ts", "scripts/macos/release-app.ts", "bun.lock"] as const) {
      writeFileSync(resolve(rootDir, path), `${fixtures[path]}// changed\n`);
      expect(macosReleaseSourceStatusLines(rootDir).some((line) => line.endsWith(path))).toBe(true);
      expect(macosReleaseSourceDiffPaths(rootDir, sourceCommit)).toContain(path);
      writeFileSync(resolve(rootDir, path), fixtures[path]);
    }

    writeFileSync(resolve(rootDir, "apple/Untracked.swift"), "let untracked = true\n");
    expect(macosReleaseSourceStatusLines(rootDir)).toContain("?? apple/Untracked.swift");
  });

  test("experimental mode is tip-only and never enables GitHub", () => {
    expect(releaseAppSource).toContain('die("--experimental-tip can publish only to --channel tip.")');
    expect(releaseAppSource).toContain('skipGithubRelease: parsed0.experimentalTip ||');
    expect(releaseAppSource).toContain('parsed0.rollback || parsed0.dropBuild || parsed0.experimentalTip');
    expect(releaseAppSource).toContain('? "experimental-tip"');
    expect(updateAppcastSource).toContain('description.text = f"<p>Experimental tip build {build}.</p>"');
    expect(updateAppcastSource).toContain("elif commit:");
  });

  test("release dSYM upload is default and never blocks publication", () => {
    expect(releaseAppSource).not.toContain('if (!uploadSentryDsyms) {\n      skip.add("upload-sentry-dsyms");');
    const taskStart = releaseAppSource.indexOf('id: "upload-sentry-dsyms"');
    const taskEnd = releaseAppSource.indexOf('id: "post-check"', taskStart);
    const taskSource = releaseAppSource.slice(taskStart, taskEnd);
    expect(taskSource).toContain("softFail: true");
    expect(taskSource).toContain("authenticated modern `sentry` CLI");
  });

  test("app and DMG identity compares every release-bearing field", () => {
    expect(metadataMismatches(metadata(), metadata())).toEqual([]);
    expect(metadataMismatches(metadata(), metadata({
      buildNumber: "4765",
      version: "1.2.2",
      commit: "def5678",
      feedUrl: "https://updates.invalid/mac/beta/appcast.xml",
      minimumSystemVersion: "15.0",
      sparklePublicKey: "other-key",
    }))).toEqual([
      "buildNumber is 4765, expected 4766",
      "version is 1.2.2, expected 1.2.3",
      "commit is def5678, expected abc1234",
      "feedUrl is https://updates.invalid/mac/beta/appcast.xml, expected https://updates.invalid/mac/tip/appcast.xml",
      "minimumSystemVersion is 15.0, expected 15.2",
      "sparklePublicKey is other-key, expected app-key",
    ]);
  });
});
