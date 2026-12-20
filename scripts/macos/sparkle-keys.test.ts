import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSparkleKeyInUse, assertSparkleKeyPair, generateSparkleKeyPair, retiredSparkleKeys, sparklePublicKey, sparkleVersion, verifiedUpdateSignature } from "./sparkle-keys";

const helper = resolve(import.meta.dir, "sparkle-keys.ts");
const fixtureApp = resolve(import.meta.dir, "test-fixtures/app-release-metadata");
const signUpdate = resolve(import.meta.dir, `../../.action/sparkle/${sparkleVersion}/bin/sign_update`);
// RFC 8032 test 1. The fixture app embeds the matching public key.
const rfcPrivateKey = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex").toString("base64");
const rfcPublicKey = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";

function message(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

function checkPair(privateKey: string) {
  const result = spawnSync({
    cmd: [process.execPath, "--no-env-file", helper, "check-pair", "--app-path", fixtureApp],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SPARKLE_PRIVATE_KEY: privateKey },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

describe("Sparkle signing keys", () => {
  test("derives the public key Sparkle embeds", () => {
    expect(sparklePublicKey(rfcPrivateKey)).toBe(rfcPublicKey);
  });

  test("a private key from another pair is refused without printing it", () => {
    const a = generateSparkleKeyPair();
    const b = generateSparkleKeyPair();
    expect(() => assertSparkleKeyPair(a.privateKey, a.publicKey, {})).not.toThrow();
    const error = message(() => assertSparkleKeyPair(b.privateKey, a.publicKey, {}));
    expect(error).toContain("Installed apps would reject this update");
    expect(error.includes(b.privateKey)).toBe(false);
  });

  test("a retired key is refused even when its pair matches", () => {
    const { privateKey, publicKey } = generateSparkleKeyPair();
    const retired = { [publicKey]: "2026-12-20" };
    expect(() => assertSparkleKeyPair(privateKey, publicKey, retired)).toThrow("retired on 2026-12-20");
    expect(() => assertSparkleKeyInUse(publicKey, retired)).toThrow("retired on 2026-12-20");
    expect(() => assertSparkleKeyInUse(publicKey, {})).not.toThrow();
  });

  test("the tracked retired list holds only public keys and dates", () => {
    for (const [key, date] of Object.entries(retiredSparkleKeys())) {
      expect(Buffer.from(key, "base64").length).toBe(32);
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("a malformed key is refused without printing it", () => {
    for (const bad of ["", "not base64!", `${rfcPrivateKey}\n`, Buffer.alloc(31).toString("base64")]) {
      const error = message(() => sparklePublicKey(bad));
      expect(error).toBe("The Sparkle private key is not a base64 32-byte Ed25519 key.");
    }
  });

  test("the command line check passes only for the app's own key", () => {
    expect(checkPair(rfcPrivateKey)).toEqual({ exitCode: 0, output: "" });
    const other = generateSparkleKeyPair();
    const refused = checkPair(other.privateKey);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("Installed apps would reject this update");
    expect(refused.output.includes(other.privateKey)).toBe(false);
  });

  test.skipIf(!existsSync(signUpdate))("Sparkle's sign_update output verifies only for the exact file and key", () => {
    const directory = mkdtempSync(join(tmpdir(), "inline-sparkle-keys-"));
    try {
      const pair = generateSparkleKeyPair();
      const file = join(directory, "Inline.dmg");
      writeFileSync(file, "update bytes");
      const signed = spawnSync({ cmd: [signUpdate, "--ed-key-file", "-", file], stdin: new TextEncoder().encode(pair.privateKey), stdout: "pipe", stderr: "pipe" });
      expect(signed.exitCode).toBe(0);
      const output = signed.stdout.toString();
      const signature = verifiedUpdateSignature(output, readFileSync(file), pair.publicKey);
      expect(Buffer.from(signature, "base64").length).toBe(64);
      expect(() => verifiedUpdateSignature(output, readFileSync(file), generateSparkleKeyPair().publicKey)).toThrow("does not verify");
      expect(() => verifiedUpdateSignature(output, Buffer.from("other bytes"), pair.publicKey)).toThrow("does not verify");
      expect(() => verifiedUpdateSignature("", readFileSync(file), pair.publicKey)).toThrow("did not return");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
