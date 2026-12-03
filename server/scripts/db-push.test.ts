import { describe, expect, test } from "bun:test"
import { pushSchemaToLocalDatabase } from "./db-push"

const LOCAL_URL = "postgres://me@localhost:5432/inline_test"

const recordingSpawn = () => {
  const calls: { command: string[]; env: Record<string, string | undefined> }[] = []
  const spawn = (command: string[], options: { env: Record<string, string | undefined> }) => {
    calls.push({ command, env: options.env })
    return { exited: Promise.resolve(0) }
  }
  return { calls, spawn }
}

describe("db:push", () => {
  test("passes the validated DATABASE_URL to drizzle-kit as --url", async () => {
    const { calls, spawn } = recordingSpawn()
    const code = await pushSchemaToLocalDatabase(["--force"], {
      env: { DATABASE_URL: LOCAL_URL, NODE_ENV: "development" },
      spawn,
    })

    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toEqual([
      "bunx",
      "drizzle-kit",
      "push",
      "--schema",
      "src/db/schema/index.ts",
      "--dialect",
      "postgresql",
      "--url",
      LOCAL_URL,
      "--force",
    ])
    expect(calls[0]!.env["DATABASE_URL"]).toBe(LOCAL_URL)
  })

  test("refuses caller flags that choose another database, without spawning drizzle-kit", async () => {
    for (const args of [
      ["--url", "postgres://db.example.com/inline"],
      ["--url=postgres://db.example.com/inline"],
      ["--config", "remote.config.ts"],
      ["--host", "db.example.com"],
      ["--database", "inline"],
      ["dotenv_config_path=../.env.production", "dotenv_config_override=true"],
      ["--verbose", "--port", "6543"],
    ]) {
      const { calls, spawn } = recordingSpawn()
      await expect(
        pushSchemaToLocalDatabase(args, { env: { DATABASE_URL: LOCAL_URL }, spawn }),
      ).rejects.toThrow("Refusing db:push arguments")
      expect(calls).toHaveLength(0)
    }
  })

  test("refuses a non-local DATABASE_URL, production and CI, without spawning drizzle-kit", async () => {
    for (const env of [
      { DATABASE_URL: "postgres://db.example.com/inline" },
      { DATABASE_URL: "postgres://localhost/inline?host=db.example.com" },
      { DATABASE_URL: LOCAL_URL, NODE_ENV: "production" },
      { DATABASE_URL: LOCAL_URL, CI: "true" },
      {},
    ]) {
      const { calls, spawn } = recordingSpawn()
      await expect(pushSchemaToLocalDatabase([], { env, spawn })).rejects.toThrow()
      expect(calls).toHaveLength(0)
    }
  })
})
