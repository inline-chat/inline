import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readBuiltAppMetadata } from "./app-release-metadata";

/**
 * Sparkle signs updates with an Ed25519 key: the private key is the base64 of its
 * 32-byte seed, and the app embeds the base64 public key as SUPublicEDKey.
 *
 * Errors from this module name the problem, never a private key value.
 */

export const sparkleVersion = "2.9.3";

/** Public keys that must never sign or ship in another release, with the date each was retired. */
export const retiredSparkleKeysPath = resolve(import.meta.dir, "retired-sparkle-keys.json");

const pkcs8Ed25519Prefix = Buffer.from("302e020100300506032b657004220420", "hex");

function decodeKey(value: string, name: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== value) {
    throw new Error(`${name} is not a base64 32-byte Ed25519 key.`);
  }
  return bytes;
}

export function sparklePublicKey(privateKey: string): string {
  const seed = decodeKey(privateKey, "The Sparkle private key");
  const key = createPrivateKey({ key: Buffer.concat([pkcs8Ed25519Prefix, seed]), type: "pkcs8", format: "der" });
  return Buffer.from(createPublicKey(key).export({ format: "jwk" }).x!, "base64url").toString("base64");
}

export function generateSparkleKeyPair(): { privateKey: string; publicKey: string } {
  const { d } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const privateKey = Buffer.from(d!, "base64url").toString("base64");
  return { privateKey, publicKey: sparklePublicKey(privateKey) };
}

export function retiredSparkleKeys(path = retiredSparkleKeysPath): Record<string, string> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
}

export function assertSparkleKeyInUse(publicKey: string, retired = retiredSparkleKeys()): void {
  decodeKey(publicKey, "The Sparkle public key");
  if (retired[publicKey]) {
    throw new Error(`Sparkle key ${publicKey} was retired on ${retired[publicKey]} and cannot be used for another release.`);
  }
}

/** Installs reject every update from a release whose private key does not match its embedded public key. */
export function assertSparkleKeyPair(privateKey: string, publicKey: string, retired = retiredSparkleKeys()): void {
  const derived = sparklePublicKey(privateKey);
  if (derived !== publicKey) {
    throw new Error(`The Sparkle private key belongs to public key ${derived}, not to ${publicKey}. Installed apps would reject this update.`);
  }
  assertSparkleKeyInUse(publicKey, retired);
}

/** Returns the signature in `sign_update` output once it verifies the exact file with the app's public key. */
export function verifiedUpdateSignature(signUpdateOutput: string, file: Uint8Array, publicKey: string): string {
  const signature = /sparkle:edSignature="([^"]+)"/.exec(signUpdateOutput)?.[1];
  if (!signature) throw new Error("sign_update did not return an EdDSA signature.");
  const x = decodeKey(publicKey, "The Sparkle public key").toString("base64url");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
  if (!verify(null, file, key, Buffer.from(signature, "base64"))) {
    throw new Error(`The update signature does not verify with the app's public key ${publicKey}. Installed apps would reject this update.`);
  }
  return signature;
}

function cli(argv: string[]): number {
  const valueAfter = (flag: string): string => {
    const index = argv.indexOf(flag);
    return index === -1 ? "" : argv[index + 1] ?? "";
  };
  const appPath = valueAfter("--app-path");
  const dmgPath = valueAfter("--dmg-path");
  const signUpdatePath = valueAfter("--sign-update");
  const command = argv[0];
  const valid = appPath && (command === "check-pair" || (command === "verify-update" && dmgPath && signUpdatePath));
  if (!valid) {
    console.error("Usage: bun run sparkle-keys.ts check-pair --app-path <app>   (reads SPARKLE_PRIVATE_KEY)");
    console.error("       bun run sparkle-keys.ts verify-update --app-path <app> --dmg-path <dmg> --sign-update <output>");
    return 2;
  }
  try {
    const { sparklePublicKey: publicKey } = readBuiltAppMetadata(appPath);
    if (command === "check-pair") {
      const privateKey = process.env.SPARKLE_PRIVATE_KEY?.trim();
      if (!privateKey) throw new Error("Missing required env var: SPARKLE_PRIVATE_KEY");
      assertSparkleKeyPair(privateKey, publicKey);
    } else {
      console.log(verifiedUpdateSignature(readFileSync(signUpdatePath, "utf8"), readFileSync(dmgPath), publicKey));
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = cli(process.argv.slice(2));
}
