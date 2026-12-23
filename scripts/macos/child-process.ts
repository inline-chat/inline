import { spawnSync as bunSpawnSync } from "bun";

/** No child process needs the update signing key: sign_update reads it from a 0600 file. */
const signingKeyNames = ["SPARKLE_PRIVATE_KEY", "MACOS_SPARKLE_PRIVATE_KEY", "PREVIOUS_SPARKLE_PRIVATE_KEY"];

/**
 * The environment for every child of the release scripts. Bun gives a child the environment
 * this process started with unless it is passed one, even after process.env changes, so every
 * spawn passes this.
 */
export function childEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const name of signingKeyNames) delete env[name];
  return env;
}

/** Bun's spawnSync, object form only, with the signing key stripped from the child's environment. */
export const spawnSync = ((options: { env?: Record<string, string | undefined> }) =>
  bunSpawnSync({ ...options, env: childEnv(options.env) } as never)) as typeof bunSpawnSync;
