import { spawnSync } from "bun";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateSparkleKeyPair, sparklePublicKey } from "./sparkle-keys";

const command = resolve(import.meta.dir, "rotate-sparkle-key.ts");
const secretNames = ["MACOS_SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PUBLIC_KEY"] as const;

// Each test starts the command several times, which is slow on a busy machine.
setDefaultTimeout(60_000);

// Every key here is generated for the test. `gh` and `op` are stand-ins that record what they were given.
let root: string;
let old: { privateKey: string; publicKey: string };
const envFile = () => join(root, "scripts/.env");
const retiredFile = () => join(root, "scripts/macos/retired-sparkle-keys.json");
const github = (name: string) => join(root, "github", name);

const fakeGh = `#!/bin/bash
set -eu
state="$FAKE_GH_STATE"
printf '%s\\n' "$*" >> "$state/calls"
if env | grep -q '^\\(MACOS_\\|PREVIOUS_\\)\\{0,1\\}SPARKLE_'; then echo "signing key reached gh" >&2; exit 9; fi
case "$1 $2" in
  "api repos/inline-chat/inline") cat "$state/repo.json" ;;
  "secret list") echo '[{"name":"MACOS_SPARKLE_PRIVATE_KEY"},{"name":"MACOS_SPARKLE_PUBLIC_KEY"}]' ;;
  "run list") cat "$state/runs.json" ;;
  "secret set")
    if [[ -f "$state/fail-$3" ]]; then echo "HTTP 502" >&2; exit 1; fi
    cat > "$state/$3" ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;

const fakeOp = `#!/usr/bin/env python3
import json, os, pathlib, stat, sys
state = pathlib.Path(os.environ["FAKE_OP_STATE"])
args = sys.argv[1:]
with open(state / "calls", "a") as calls: calls.write(" ".join(args) + "\\n")
if any("SPARKLE_" in name for name in os.environ): sys.exit("signing key reached op")
items = sorted(state.glob("item-*.json"))
if args[:2] == ["vault", "get"]: print("{}")
elif args[:2] == ["item", "list"]: print(json.dumps([{"id": p.stem, "title": json.loads(p.read_text())["title"]} for p in items]))
elif args[:2] == ["item", "create"]:
    if not stat.S_ISFIFO(os.fstat(0).st_mode): sys.exit("provide the item category with '--category' flag")
    if len(items) >= int((state / "limit").read_text()): sys.exit("authorization timeout")
    path = state / f"item-{len(items)}.json"
    path.write_text(sys.stdin.read())
    print(json.dumps({"id": path.stem}))
elif args[0] == "read":
    if (state / "garbled").exists(): print("something else"); sys.exit()
    fields = json.loads((state / (args[1].split("/")[3] + ".json")).read_text())["fields"]
    print(next(field["value"] for field in fields if field["id"] == "credential"))
else: sys.exit("unexpected op call")
`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "inline-rotate-sparkle-"));
  old = generateSparkleKeyPair();
  for (const directory of ["scripts/macos", "github", "op", "bin"]) mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, "bin/gh"), fakeGh);
  chmodSync(join(root, "bin/gh"), 0o755);
  writeFileSync(join(root, "bin/op"), fakeOp);
  chmodSync(join(root, "bin/op"), 0o755);
  writeFileSync(join(root, "op/limit"), "9");
  writeFileSync(github("repo.json"), '{"permissions":{"admin":true}}');
  writeFileSync(github("runs.json"), '[{"status":"completed","url":"https://github.invalid/1"}]');
  writeFileSync(github(secretNames[0]), old.privateKey);
  writeFileSync(github(secretNames[1]), old.publicKey);
  writeFileSync(retiredFile(), "{}\n");
  writeFileSync(envFile(), `# macOS\nMACOS_SPARKLE_PUBLIC_KEY="${old.publicKey}"\nOTHER=a=b # keep\nexport MACOS_SPARKLE_PRIVATE_KEY=${old.privateKey} # signing\nLAST='x y'\n`, { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync({
    cmd: [process.execPath, "--no-env-file", command, "--root", root, ...args],
    // Bun loads scripts/.env by itself in normal use, so the old key starts in the environment.
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, FAKE_GH_STATE: join(root, "github"), FAKE_OP_STATE: join(root, "op"), MACOS_SPARKLE_PRIVATE_KEY: old.privateKey },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

function value(name: string): string {
  return new RegExp(`^(?:export )?${name}=["']?([^"'\\s]+)`, "m").exec(readFileSync(envFile(), "utf8"))?.[1] ?? "";
}

function snapshot() {
  return [envFile(), retiredFile(), github(secretNames[0]), github(secretNames[1])].map((path) => readFileSync(path, "utf8"));
}

/** Public key and private key of every 1Password item, in the order they were saved. */
function saved(): { username: string; credential: string }[] {
  return readdirSync(join(root, "op")).filter((name) => name.startsWith("item-")).sort().map((name) => {
    const { fields } = JSON.parse(readFileSync(join(root, "op", name), "utf8")) as { fields: { id: string; value: string }[] };
    const field = (id: string) => fields.find((candidate) => candidate.id === id)?.value ?? "";
    return { username: field("username"), credential: field("credential") };
  });
}

/** Reports only true or false so a failure never prints a key. */
function leaks(output: string): boolean {
  return [old.privateKey, value("MACOS_SPARKLE_PRIVATE_KEY")].some((key) => key !== "" && output.includes(key));
}

describe("Sparkle key swap", () => {
  test("without an option it checks everything and changes nothing", () => {
    const before = snapshot();
    const result = run();
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`Current public key: ${old.publicKey}`);
    expect(leaks(result.output)).toBe(false);
    expect(snapshot().every((text, index) => text === before[index])).toBe(true);
    expect(readFileSync(github("calls"), "utf8")).not.toContain("secret set");
    expect(saved().length).toBe(0);
  });

  test("--apply puts one new pair in scripts/.env and GitHub and retires the old key", () => {
    const result = run("--apply");
    expect(result.exitCode).toBe(0);
    const privateKey = value("MACOS_SPARKLE_PRIVATE_KEY");
    const publicKey = value("MACOS_SPARKLE_PUBLIC_KEY");
    expect(privateKey !== old.privateKey).toBe(true);
    expect(sparklePublicKey(privateKey)).toBe(publicKey);
    expect(readFileSync(github(secretNames[0]), "utf8") === privateKey).toBe(true);
    expect(readFileSync(github(secretNames[1]), "utf8")).toBe(publicKey);
    expect(Object.keys(JSON.parse(readFileSync(retiredFile(), "utf8")))).toEqual([old.publicKey]);
    expect(value("PREVIOUS_SPARKLE_PRIVATE_KEY") === old.privateKey).toBe(true);
    expect(result.output).toContain(`New public key: ${publicKey}`);
    expect(leaks(result.output)).toBe(false);
    expect(leaks(readFileSync(github("calls"), "utf8"))).toBe(false);
    expect(leaks(readFileSync(join(root, "op/calls"), "utf8"))).toBe(false);
    expect(saved().map((item) => item.username)).toEqual([old.publicKey, publicKey]);
    expect(saved()[0].credential === old.privateKey && saved()[1].credential === privateKey).toBe(true);

    const env = readFileSync(envFile(), "utf8").replaceAll(privateKey, "PRIVATE").replaceAll(publicKey, "PUBLIC").replaceAll(old.privateKey, "OLD");
    expect(env).toBe(`# macOS\nMACOS_SPARKLE_PUBLIC_KEY="PUBLIC"\nOTHER=a=b # keep\nexport MACOS_SPARKLE_PRIVATE_KEY=PRIVATE # signing\nLAST='x y'\nPREVIOUS_SPARKLE_PRIVATE_KEY=OLD\n`);
    expect(statSync(envFile()).mode & 0o777).toBe(0o600);
    expect(existsSync(`${envFile()}.rotating`)).toBe(false);
  });

  test("nothing changes unless 1Password holds both keys", () => {
    const before = snapshot();
    for (const [file, text, expected] of [["limit", "0", "authorization timeout"], ["limit", "1", "authorization timeout"], ["garbled", "", "did not return the same key"]]) {
      writeFileSync(join(root, "op/limit"), "9");
      writeFileSync(join(root, "op", file), text);
      const result = run("--apply");
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain(expected);
      expect(leaks(result.output)).toBe(false);
      expect(snapshot().every((content, index) => content === before[index])).toBe(true);
    }
    expect(readFileSync(github("calls"), "utf8")).not.toContain("secret set");
  });

  test("a failed GitHub update is finished by --resume with the same key", () => {
    writeFileSync(github("fail-MACOS_SPARKLE_PUBLIC_KEY"), "");
    const failed = run("--apply");
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain("run again with --resume");
    expect(leaks(failed.output)).toBe(false);
    const publicKey = value("MACOS_SPARKLE_PUBLIC_KEY");
    expect(readFileSync(github(secretNames[1]), "utf8")).toBe(old.publicKey);

    const again = run("--apply");
    expect(again.exitCode).toBe(1);
    expect(again.output).toContain("--resume");
    expect(value("PREVIOUS_SPARKLE_PRIVATE_KEY") === old.privateKey).toBe(true);

    rmSync(github("fail-MACOS_SPARKLE_PUBLIC_KEY"));
    expect(run("--resume").exitCode).toBe(0);
    expect(value("MACOS_SPARKLE_PUBLIC_KEY")).toBe(publicKey);
    expect(readFileSync(github(secretNames[1]), "utf8")).toBe(publicKey);
    expect(sparklePublicKey(readFileSync(github(secretNames[0]), "utf8"))).toBe(publicKey);
  });

  test("--resume never sends a retired key back to GitHub", () => {
    writeFileSync(retiredFile(), JSON.stringify({ [old.publicKey]: "2026-12-20" }));
    const result = run("--resume");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("retired on 2026-12-20");
    expect(existsSync(github("calls"))).toBe(false);
  });

  test("--forget-previous removes only the local copy, and only while 1Password has the key", () => {
    run("--apply");
    writeFileSync(join(root, "op/garbled"), "");
    expect(run("--forget-previous").exitCode).toBe(1);
    expect(value("PREVIOUS_SPARKLE_PRIVATE_KEY") === old.privateKey).toBe(true);
    rmSync(join(root, "op/garbled"));
    const current = value("MACOS_SPARKLE_PRIVATE_KEY");
    expect(run("--forget-previous").exitCode).toBe(0);
    expect(readFileSync(envFile(), "utf8").includes(old.privateKey)).toBe(false);
    expect(value("MACOS_SPARKLE_PRIVATE_KEY") === current).toBe(true);
    expect(saved()[0].credential === old.privateKey).toBe(true);
    expect(run().exitCode).toBe(0);
  });

  test("the Sparkle downloader gets none of the environment the swap loaded", () => {
    // sign_update is there but unchecked, so the swap checks it and fetch-sparkle.sh downloads.
    mkdirSync(join(root, ".action/sparkle/2.9.3/bin"), { recursive: true });
    writeFileSync(join(root, ".action/sparkle/2.9.3/bin/sign_update"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(root, ".action/sparkle/2.9.3/bin/sign_update"), 0o755);
    writeFileSync(join(root, "bin/curl"), `#!/bin/sh\nenv > "${join(root, "curl.env")}"\nexit 22\n`);
    chmodSync(join(root, "bin/curl"), 0o755);
    const before = snapshot();
    const result = run("--apply");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("do not match the pinned download");
    const seen = readFileSync(join(root, "curl.env"), "utf8");
    expect(seen.includes(old.privateKey)).toBe(false);
    expect(seen).not.toMatch(/SPARKLE|FAKE_GH_STATE|FAKE_OP_STATE/);
    expect(snapshot()).toEqual(before);
  });

  test("--forget-previous also finds an exported previous key", () => {
    run("--apply");
    writeFileSync(envFile(), readFileSync(envFile(), "utf8").replace("PREVIOUS_SPARKLE_PRIVATE_KEY=", "export PREVIOUS_SPARKLE_PRIVATE_KEY="));
    expect(value("PREVIOUS_SPARKLE_PRIVATE_KEY") === old.privateKey).toBe(true);
    expect(run("--forget-previous").exitCode).toBe(0);
    expect(readFileSync(envFile(), "utf8").includes(old.privateKey)).toBe(false);
  });

  test("a staged copy left by a stopped swap is reported by a check and deleted by the next change", () => {
    const before = readFileSync(envFile(), "utf8");
    writeFileSync(`${envFile()}.rotating`, `${before}PREVIOUS_SPARKLE_PRIVATE_KEY=${old.privateKey}\n`, { mode: 0o600 });
    const check = run();
    expect(check.exitCode).toBe(0);
    expect(check.output).toContain("scripts/.env.rotating was left by a swap that was stopped");
    expect(existsSync(`${envFile()}.rotating`)).toBe(true);
    const forget = run("--forget-previous");
    expect(forget.exitCode).toBe(0);
    expect(forget.output).toContain("Deleted scripts/.env.rotating");
    expect(existsSync(`${envFile()}.rotating`)).toBe(false);
    expect(readFileSync(envFile(), "utf8")).toBe(before);
  });

  test("it stops before any change when the swap is not safe to start", () => {
    const cases: [string, () => void][] = [
      ["A macOS release is running", () => writeFileSync(github("runs.json"), '[{"status":"in_progress","url":"https://github.invalid/2"}]')],
      ["A macOS release is running", () => {
        writeFileSync(github("runs.json"), "[]");
        mkdirSync(join(root, "build/macos-release-locks/channel-stable.lockdir"), { recursive: true });
      }],
      ["not signed in as an admin", () => writeFileSync(github("repo.json"), '{"permissions":{"admin":false}}')],
      ["not to", () => writeFileSync(envFile(), `MACOS_SPARKLE_PUBLIC_KEY=${generateSparkleKeyPair().publicKey}\nMACOS_SPARKLE_PRIVATE_KEY=${old.privateKey}\n`)],
      ["line 2: MACOS_SPARKLE_PRIVATE_KEY is not a plain base64 value", () => writeFileSync(envFile(), `MACOS_SPARKLE_PUBLIC_KEY=${old.publicKey}\nMACOS_SPARKLE_PRIVATE_KEY=${old.privateKey} junk\n`)],
    ];
    for (const [expected, arrange] of cases) {
      arrange();
      const before = snapshot();
      const result = run("--apply");
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain(expected);
      expect(result.output.includes(old.privateKey)).toBe(false);
      expect(snapshot().every((text, index) => text === before[index])).toBe(true);
    }
  });
});
