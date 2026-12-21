import { spawnSync } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { assertSparkleKeyPair, generateSparkleKeyPair, retiredSparkleKeys, sparklePublicKey, sparkleVersion, verifiedUpdateSignature } from "./sparkle-keys";

/**
 * Replaces the key that signs macOS updates.
 *
 * 1Password gets the current and the new key first and both are read back, so no
 * later step can lose either one. scripts/.env is written before GitHub, so an
 * interrupted swap is finished by --resume instead of generating a second key.
 * Until it is finished, the release key check stops any build whose two halves do
 * not match.
 *
 * Private keys go to scripts/.env, and to `op` and `gh` over stdin. They are never
 * printed or passed as arguments.
 */

const repository = "inline-chat/inline";
const environment = "apple";
const vault = "Inline";
const releaseWorkflows = ["macos-tip-nightly.yml", "macos-beta.yml"];
const privateNames = ["SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PRIVATE_KEY"];
const publicNames = ["SPARKLE_PUBLIC_KEY", "MACOS_SPARKLE_PUBLIC_KEY"];
const previousName = "PREVIOUS_SPARKLE_PRIVATE_KEY";

const usage = `Usage: bun run macos:rotate-sparkle-key [--apply | --resume | --forget-previous]

  (no option)        Run every check and show what --apply would do.
  --apply            Create a new key and put it in 1Password, scripts/.env and GitHub.
  --resume           Finish an --apply that stopped before GitHub had both halves.
  --forget-previous  Delete the previous private key from scripts/.env, once old installs are seen updating.
                     1Password keeps its copy.`;

type Mode = "check" | "apply" | "resume" | "forget-previous";

function envName(line: string): string | undefined {
  return /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
}

/** Replaces each value in place and keeps the rest of the file byte for byte. */
function replaceEnvValues(text: string, names: string[], value?: string): { text: string; values: string[] } {
  const values: string[] = [];
  const lines = text.split("\n").map((line, index) => {
    const name = envName(line);
    if (!name || !names.includes(name)) return line;
    const match = /^([^=]+=)(["']?)([A-Za-z0-9+/]+=*)\2(\s*(?:#.*)?)$/.exec(line);
    if (!match) throw new Error(`scripts/.env line ${index + 1}: ${name} is not a plain base64 value.`);
    values.push(match[3]);
    return value === undefined ? line : `${match[1]}${match[2]}${value}${match[2]}${match[4]}`;
  });
  return { text: lines.join("\n"), values };
}

function envKey(text: string, names: string[]): string {
  const values = new Set(replaceEnvValues(text, names).values);
  if (values.size !== 1) {
    throw new Error(`scripts/.env must define one value for ${names.join(" / ")}, found ${values.size}.`);
  }
  return [...values][0];
}

function stagedEnvPath(path: string): string {
  return `${realpathSync(path)}.rotating`;
}

function writeEnv(path: string, text: string): void {
  const target = realpathSync(path);
  const staged = stagedEnvPath(path);
  try {
    writeFileSync(staged, text, { mode: statSync(target).mode & 0o777 });
    renameSync(staged, target);
  } finally {
    rmSync(staged, { force: true });
  }
}

function run(tool: "gh" | "op", args: string[], stdin?: string): string {
  // bun loads scripts/.env by itself; no child process needs the signing key.
  const env = { ...process.env };
  for (const name of [...privateNames, ...publicNames, previousName]) delete env[name];
  // `op` reads stdin only from a real pipe, and Bun connects children to a socket.
  const cmd = stdin === undefined ? [tool, ...args] : ["/bin/bash", "-c", 'set -o pipefail; cat | "$@"', "pipe", tool, ...args];
  const result = spawnSync({ cmd, env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${tool} ${args.slice(0, 3).join(" ")} failed: ${new TextDecoder().decode(result.stderr).trim()}`);
  }
  return new TextDecoder().decode(result.stdout);
}

const gh = (args: string[], stdin?: string) => run("gh", args, stdin);

/** Saves a key as its own item, or finds the one already there, then reads it back. Returns the item title. */
function saveTo1Password(privateKey: string, publicKey: string, note: string): string {
  const title = `Inline macOS update signing key ${publicKey}`;
  const items = JSON.parse(run("op", ["item", "list", "--vault", vault, "--format", "json"])) as { id: string; title: string }[];
  let id = items.find((item) => item.title === title)?.id;
  if (!id) {
    const item = {
      title,
      category: "API_CREDENTIAL",
      fields: [
        { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain", value: note },
        { id: "username", type: "STRING", label: "username", value: publicKey },
        { id: "credential", type: "CONCEALED", label: "credential", value: privateKey },
      ],
    };
    id = (JSON.parse(run("op", ["item", "create", "-", "--vault", vault, "--format", "json"], JSON.stringify(item))) as { id: string }).id;
  }
  if (run("op", ["read", `op://${vault}/${id}/credential`]).trim() !== privateKey) {
    throw new Error(`1Password did not return the same key for "${title}".`);
  }
  return title;
}

function assertGithubReady(): void {
  const { permissions } = JSON.parse(gh(["api", `repos/${repository}`])) as { permissions?: { admin?: boolean } };
  if (!permissions?.admin) throw new Error(`gh is not signed in as an admin of ${repository}.`);
  const secrets = JSON.parse(gh(["secret", "list", "--repo", repository, "--env", environment, "--json", "name"])) as { name: string }[];
  for (const name of ["MACOS_SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PUBLIC_KEY"]) {
    if (!secrets.some((secret) => secret.name === name)) throw new Error(`GitHub environment ${environment} has no ${name}.`);
  }
}

function assertNoReleaseRunning(root: string): void {
  const running = releaseWorkflows.flatMap((workflow) =>
    (JSON.parse(gh(["run", "list", "--repo", repository, "--workflow", workflow, "--limit", "20", "--json", "status,url"])) as { status: string; url: string }[])
      .filter((run) => run.status !== "completed")
      .map((run) => run.url));
  const lockRoot = resolve(root, "build/macos-release-locks");
  if (existsSync(lockRoot)) {
    running.push(...readdirSync(lockRoot).filter((name) => name.endsWith(".lockdir")).map((name) => resolve(lockRoot, name)));
  }
  if (running.length) throw new Error(`A macOS release is running. Try again when it is done:\n- ${running.join("\n- ")}`);
}

/**
 * For the Sparkle downloader and sign_update: nothing from scripts/.env, which bun loads into
 * this process. sign_update gets the key on stdin.
 */
function bareEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Proves Sparkle's own tool accepts the key, where the release tools are installed. */
function assertSparkleAccepts(root: string, privateKey: string, publicKey: string): boolean {
  const sparkleDir = resolve(root, `.action/sparkle/${sparkleVersion}`);
  const tool = resolve(sparkleDir, "bin/sign_update");
  if (!existsSync(tool)) return false;
  // The tool reads the private key, so it must come from a checked Sparkle zip.
  const checked = spawnSync({ cmd: ["bash", resolve(import.meta.dir, "fetch-sparkle.sh"), sparkleVersion, sparkleDir], env: bareEnv(), stdout: "ignore", stderr: "pipe" });
  if (checked.exitCode !== 0) {
    throw new Error(`Sparkle's tools at ${sparkleDir} do not match the pinned download: ${checked.stderr.toString().trim()} Nothing was changed.`);
  }
  const directory = mkdtempSync(resolve(tmpdir(), "inline-sparkle-key-"));
  try {
    const sample = resolve(directory, "sample.dmg");
    writeFileSync(sample, "inline");
    const result = spawnSync({ cmd: [tool, "--ed-key-file", "-", sample], env: bareEnv(), stdin: new TextEncoder().encode(privateKey), stdout: "pipe", stderr: "ignore" });
    if (result.exitCode !== 0) throw new Error("Sparkle's sign_update rejected the new key. Nothing was changed.");
    verifiedUpdateSignature(new TextDecoder().decode(result.stdout), readFileSync(sample), publicKey);
    return true;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function pushToGithub(privateKey: string, publicKey: string): void {
  for (const [name, value] of [["MACOS_SPARKLE_PRIVATE_KEY", privateKey], ["MACOS_SPARKLE_PUBLIC_KEY", publicKey]]) {
    try {
      gh(["secret", "set", name, "--repo", repository, "--env", environment], value);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nscripts/.env has the new key but GitHub does not have both halves. macOS releases stop at the key check until this is finished: run again with --resume.`);
    }
    console.log(`• GitHub ${environment}: set ${name}`);
  }
}

function main(argv: string[]): void {
  const rootIndex = argv.indexOf("--root");
  const root = rootIndex === -1 ? resolve(import.meta.dir, "../..") : resolve(argv[rootIndex + 1] ?? "");
  const options = rootIndex === -1 ? argv : argv.filter((_, index) => index !== rootIndex && index !== rootIndex + 1);
  if (options.length > 1 || (options[0] && !["--apply", "--resume", "--forget-previous"].includes(options[0]))) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const mode = (options[0]?.slice(2) ?? "check") as Mode;
  const envPath = resolve(root, "scripts/.env");
  const retiredPath = resolve(root, "scripts/macos/retired-sparkle-keys.json");
  if (!existsSync(envPath)) throw new Error(`No signing keys at ${envPath}. Run this in the checkout that has them.`);
  if (existsSync(stagedEnvPath(envPath))) {
    // A swap stopped between writing and renaming. scripts/.env was left as it was, and the
    // staged copy holds signing keys, so any option that changes things deletes it. A plain
    // check only reports it.
    if (mode === "check") {
      console.log("• scripts/.env.rotating was left by a swap that was stopped and holds signing keys. --apply, --resume or --forget-previous deletes it; scripts/.env was not changed by it.");
    } else {
      rmSync(stagedEnvPath(envPath), { force: true });
      console.log("• Deleted scripts/.env.rotating, left by a swap that was stopped. scripts/.env was not changed by it.");
    }
  }
  const env = readFileSync(envPath, "utf8");

  if (mode === "forget-previous") {
    const next = env.split("\n").filter((line) => envName(line) !== previousName).join("\n");
    if (next === env) {
      console.log("scripts/.env has no previous signing key.");
      return;
    }
    const previous = envKey(env, [previousName]);
    const title = saveTo1Password(previous, sparklePublicKey(previous), "Previous key for macOS updates.");
    writeEnv(envPath, next);
    console.log(`Deleted the previous signing key from scripts/.env. 1Password still has it in ${vault}: "${title}".`);
    return;
  }

  const privateKey = envKey(env, privateNames);
  const publicKey = envKey(env, publicNames);
  const retired = retiredSparkleKeys(retiredPath);
  // A retired key is fine to rotate away from, but never to publish again.
  assertSparkleKeyPair(privateKey, publicKey, mode === "resume" ? retired : {});
  if (mode !== "resume" && replaceEnvValues(env, [previousName]).values.length) {
    // A second swap would lose the key that installs from before the first one trust.
    throw new Error("scripts/.env still has the previous key from the last swap. Use --resume if that swap did not finish, or --forget-previous once old installs are seen updating.");
  }
  assertGithubReady();
  run("op", ["vault", "get", vault, "--format", "json"]);
  assertNoReleaseRunning(root);
  console.log(`Current public key: ${publicKey}`);

  if (mode === "resume") {
    pushToGithub(privateKey, publicKey);
    console.log("GitHub now has the same key as scripts/.env.");
    return;
  }
  if (mode === "check") {
    console.log("Ready. --apply will create a new key, put it in 1Password, scripts/.env and GitHub, and retire the one above.");
    return;
  }

  const next = generateSparkleKeyPair();
  if (!assertSparkleAccepts(root, next.privateKey, next.publicKey)) {
    console.log("• Sparkle's sign_update is not installed here, so the new key was checked without it");
  }
  const today = new Date().toISOString().slice(0, 10);
  const previousTitle = saveTo1Password(privateKey, publicKey, `Previous key for macOS updates, replaced on ${today}. Keep it until old installs are seen updating to a build signed with the new key.`);
  const nextTitle = saveTo1Password(next.privateKey, next.publicKey, `Signs macOS updates since ${today}. Also in scripts/.env and the GitHub environment "${environment}".`);
  console.log(`• 1Password ${vault}: saved and read back both keys\n    previous: ${previousTitle}\n    new: ${nextTitle}`);
  // Retire before scripts/.env changes: if this stops in between, running --apply again is safe.
  writeFileSync(retiredPath, `${JSON.stringify({ ...retired, [publicKey]: today }, null, 2)}\n`);
  let text = replaceEnvValues(env, privateNames, next.privateKey).text;
  text = replaceEnvValues(text, publicNames, next.publicKey).text;
  writeEnv(envPath, `${text.trimEnd()}\n${previousName}=${privateKey}\n`);
  console.log("• scripts/.env: new key in place, previous one kept until --forget-previous");
  pushToGithub(next.privateKey, next.publicKey);

  console.log(`New public key: ${next.publicKey}`);
  console.log(`\nCommit scripts/macos/retired-sparkle-keys.json to main. It stops any release from using the old key, and the Tip it triggers is the first one signed with the new key.`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
