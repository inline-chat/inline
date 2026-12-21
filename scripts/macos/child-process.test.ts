import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const releaseModules = ["release-app.ts", "app-release-metadata.ts", "macos-source-snapshot.ts", "release-direct.ts"];

describe("release child processes", () => {
  test("never get the update signing key, even one this process started with", () => {
    // Bun hands a child the environment its parent started with unless it is given one,
    // so the key has to be in the real environment here, not only in process.env.
    const script = `
      import { spawnSync } from ${JSON.stringify(resolve(import.meta.dir, "child-process.ts"))};
      const shown = spawnSync({ cmd: ["sh", "-c", 'echo "\${SPARKLE_PRIVATE_KEY:-gone} \${MACOS_SPARKLE_PRIVATE_KEY:-gone} \${PREVIOUS_SPARKLE_PRIVATE_KEY:-gone} \${MACOS_SPARKLE_PUBLIC_KEY:-gone} \${EXTRA:-gone}"'], env: { EXTRA: "extra" }, stdout: "pipe" });
      console.log(shown.stdout.toString().trim());
    `;
    const result = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "-e", script],
      env: { ...process.env, SPARKLE_PRIVATE_KEY: "a", MACOS_SPARKLE_PRIVATE_KEY: "b", PREVIOUS_SPARKLE_PRIVATE_KEY: "c", MACOS_SPARKLE_PUBLIC_KEY: "public" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString().trim()).toBe("gone gone gone public extra");
  });

  test("start only through the helper that strips it", () => {
    for (const name of releaseModules) {
      const source = readFileSync(resolve(import.meta.dir, name), "utf8");
      expect(source, name).not.toMatch(/import \{[^}]*\bspawn(Sync)?\b[^}]*\} from "bun"/);
      expect(source, name).not.toMatch(/Bun\.spawnSync\(|from "(node:)?child_process"/);
      for (const call of source.matchAll(/Bun\.spawn\(/g)) {
        expect(source.slice(call.index, source.indexOf("});", call.index)), name).toContain("env: childEnv(");
      }
    }
  });
});
