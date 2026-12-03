import { validateLocalDatabaseTarget } from "./reset-db"

// `drizzle-kit push` rewrites a database's schema straight from the Drizzle schema, outside the
// migrations. It only runs against a database on this machine; everything else uses migrations.

// Flags that only shape the push. Any other flag (--config, --url, --host, dotenv_config_path=...)
// could point drizzle-kit at a database other than the one validated here.
const ALLOWED_FLAGS = new Set(["--verbose", "--strict", "--force"])

type Spawn = (
  command: string[],
  options: { env: Record<string, string | undefined> },
) => { exited: Promise<number> }

type PushOptions = {
  env?: Record<string, string | undefined>
  spawn?: Spawn
}

const spawnInheritingStdio: Spawn = (command, { env }) =>
  Bun.spawn(command, { env, stdio: ["inherit", "inherit", "inherit"] })

/** Runs `drizzle-kit push` against the validated local DATABASE_URL, passed to it as `--url`. */
export const pushSchemaToLocalDatabase = async (
  args: string[],
  { env = process.env, spawn = spawnInheritingStdio }: PushOptions = {},
): Promise<number> => {
  const databaseUrl = env["DATABASE_URL"]
  validateLocalDatabaseTarget(databaseUrl, "push the schema to", { nodeEnv: env["NODE_ENV"], ci: env["CI"] })

  const refused = args.filter((arg) => !ALLOWED_FLAGS.has(arg))
  if (refused.length > 0) {
    throw new Error(
      `Refusing db:push arguments ${refused.join(" ")}; it pushes to DATABASE_URL and takes only ${[...ALLOWED_FLAGS].join(", ")}.`,
    )
  }

  const push = spawn(
    [
      "bunx",
      "drizzle-kit",
      "push",
      "--schema",
      "src/db/schema/index.ts",
      "--dialect",
      "postgresql",
      "--url",
      databaseUrl!,
      ...args,
    ],
    { env: { ...env, DATABASE_URL: databaseUrl } },
  )
  return await push.exited
}

if (import.meta.main) {
  try {
    process.exit(await pushSchemaToLocalDatabase(process.argv.slice(2)))
  } catch (error) {
    console.error(`🔥 ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
