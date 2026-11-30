import { validateLocalDatabaseTarget } from "./reset-db"

// `drizzle-kit push` rewrites a database's schema straight from the Drizzle schema, outside the
// migrations. It only runs against a database on this machine; everything else uses migrations.
if (import.meta.main) {
  try {
    validateLocalDatabaseTarget(process.env["DATABASE_URL"], "push the schema to")
  } catch (error) {
    console.error(`🔥 ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  const push = Bun.spawn(
    ["bunx", "drizzle-kit", "push", "--schema", "src/db/schema/index.ts", "--dialect", "postgresql", ...process.argv.slice(2)],
    { stdio: ["inherit", "inherit", "inherit"] },
  )
  process.exit(await push.exited)
}
