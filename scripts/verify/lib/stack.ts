// Local verification stack: an isolated database and a dev server with the dev outbox on.
import { spawn, spawnSync } from "node:child_process"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const repoRoot = resolve(import.meta.dir, "../../..")
export const verifyHome = process.env.VERIFY_HOME ?? join(repoRoot, ".verify")
export const outboxDir = join(verifyHome, "outbox")
export const serverLog = join(verifyHome, "server.log")
const serverPidFile = join(verifyHome, "server.pid")
const runningFile = join(repoRoot, ".running")

export const port = Number(process.env.VERIFY_PORT ?? 8000)
export const dbName = process.env.VERIFY_DB ?? "inline_verify"
export const databaseUrl = `postgres://localhost:5432/${dbName}`
export const apiBaseUrl = `http://localhost:${port}`

const sh = (cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd ?? repoRoot,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
  })
  return { ok: result.status === 0, out: (result.stdout ?? "") + (result.stderr ?? "") }
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const serverPid = (): number | undefined => {
  if (!existsSync(serverPidFile)) return undefined
  const pid = Number(readFileSync(serverPidFile, "utf8").trim())
  return pid && pidAlive(pid) ? pid : undefined
}

/** Who listens on the port: our server, someone else's, or nobody. */
export const portOwner = (): "ours" | "other" | "free" => {
  const r = sh("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
  const pids = r.out.split("\n").map((l) => Number(l.trim())).filter(Boolean)
  if (pids.length === 0) return "free"
  const ours = serverPid()
  if (!ours) return "other"
  // bun --watch-free server: the listener is our pid or its child.
  const children = sh("pgrep", ["-P", String(ours)]).out.split("\n").map(Number).filter(Boolean)
  return pids.some((p) => p === ours || children.includes(p)) ? "ours" : "other"
}

export const healthy = async (): Promise<boolean> => {
  try {
    const res = await fetch(`${apiBaseUrl}/health`, { signal: AbortSignal.timeout(2_000) })
    return res.ok
  } catch {
    return false
  }
}

const markRunning = (line: string | undefined) => {
  if (!existsSync(runningFile)) return
  const tag = "claude(verify): verify stack server"
  const kept = readFileSync(runningFile, "utf8").split("\n").filter((l) => !l.includes(tag))
  if (line) kept.push(`${new Date().toISOString()} ${tag} ${line}`)
  writeFileSync(runningFile, kept.filter((l, i) => l || i < kept.length - 1).join("\n") + "\n")
}

export const ensureDatabase = (log: (s: string) => void) => {
  const exists = sh("psql", ["-h", "localhost", "-d", "postgres", "-tAc", `select 1 from pg_database where datname='${dbName}'`])
  if (!exists.ok) throw new Error(`PostgreSQL on localhost:5432 is not reachable:\n${exists.out}`)
  if (exists.out.trim() !== "1") {
    log(`creating database ${dbName}`)
    const created = sh("createdb", ["-h", "localhost", dbName])
    if (!created.ok) throw new Error(`createdb failed:\n${created.out}`)
  }
  log("migrating")
  const migrated = sh("bun", ["run", "db:migrate"], {
    cwd: join(repoRoot, "server"),
    env: { DATABASE_URL: databaseUrl, DATABASE_DIRECT_URL: databaseUrl, NODE_ENV: "development" },
  })
  if (!migrated.ok) throw new Error(`migration failed:\n${migrated.out.slice(-4000)}`)
}

/**
 * Realtime V3 needs keys of the server's own. When server/.env has none, the kit makes some and keeps
 * them, since devices that signed in stay in the database. They are worth nothing anywhere else.
 */
const realtimeV3Keys = (): Record<string, string> => {
  // Bun reads server/.env there, as it does for the server.
  const has = sh("bun", ["-e", "process.exit(process.env.INLINE_PROTOCOL_RSA_PRIVATE_KEYS_JSON ? 0 : 1)"], { cwd: join(repoRoot, "server"), env: { NODE_ENV: "development" } })
  if (has.ok) return {}
  const file = join(verifyHome, "realtime-v3-keys.json")
  if (!existsSync(file)) {
    const rsa = () => ({ privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) })
    const ring = () => JSON.stringify({ activeId: "verify", keys: { verify: randomBytes(32).toString("base64") } })
    writeFileSync(file, JSON.stringify({
      INLINE_PROTOCOL_RSA_PRIVATE_KEYS_JSON: JSON.stringify([rsa(), rsa()]),
      INLINE_PROTOCOL_AUTH_KEY_KEK_RING_JSON: ring(),
      INLINE_PROTOCOL_AUTH_CODE_PEPPER_RING_JSON: ring(),
    }), { mode: 0o600 })
  }
  return JSON.parse(readFileSync(file, "utf8"))
}

export type UpOptions = { watch?: boolean; fresh?: boolean; log?: (s: string) => void }

export const up = async ({ watch = false, fresh = false, log = console.log }: UpOptions = {}) => {
  mkdirSync(outboxDir, { recursive: true })
  if (fresh) await reset({ log })
  if (serverPid() && (await healthy())) {
    log(`server already up on ${apiBaseUrl} (pid ${serverPid()})`)
    return
  }
  const owner = portOwner()
  if (owner === "other") {
    throw new Error(
      `port ${port} is held by another server (lsof -iTCP:${port} -sTCP:LISTEN). ` +
        `Stop it, or set VERIFY_PORT for API-only runs (the debug apps always use 8000).`,
    )
  }
  ensureDatabase(log)
  const out = openSync(serverLog, "a")
  appendFileSync(serverLog, `\n==== verify server start ${new Date().toISOString()} ====\n`)
  const args = watch ? ["--watch", "src/index.ts"] : ["src/index.ts"]
  const child = spawn("bun", args, {
    cwd: join(repoRoot, "server"),
    // Explicit variables win over server/.env, which still supplies keys and secrets.
    env: {
      ...process.env,
      ...realtimeV3Keys(),
      NODE_ENV: "development",
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      DATABASE_DIRECT_URL: databaseUrl,
      INLINE_DEV_OUTBOX: outboxDir,
      // Real APNs (sandbox) too: simulators hold real development tokens. VERIFY_APNS=0 turns it off.
      INLINE_DEV_OUTBOX_APNS: process.env.VERIFY_APNS === "0" ? "" : "1",
      SEND_EMAIL: "",
      STICKERS_ENABLED: "true",
      GIFS_ENABLED: "true",
      // Off by default. The `gifs` scenario sends one.
      INLINE_CONFIG_GIFS_KLIPY: "on",
    },
    detached: true,
    stdio: ["ignore", out, out],
  })
  child.unref()
  writeFileSync(serverPidFile, String(child.pid))
  markRunning(`pid ${child.pid} :${port} db ${dbName}`)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (await healthy()) {
      log(`server up on ${apiBaseUrl} (pid ${child.pid}, db ${dbName}, outbox ${outboxDir})`)
      return
    }
    if (!pidAlive(child.pid!)) break
    await Bun.sleep(500)
  }
  throw new Error(`server did not become healthy; tail of ${serverLog}:\n${tail(serverLog, 40)}`)
}

export const down = async ({ log = console.log }: { log?: (s: string) => void } = {}) => {
  const pid = serverPid()
  if (pid) {
    try {
      process.kill(-pid, "SIGTERM")
    } catch {
      process.kill(pid, "SIGTERM")
    }
    for (let i = 0; i < 40 && pidAlive(pid); i++) await Bun.sleep(250)
    if (pidAlive(pid)) process.kill(pid, "SIGKILL")
    log(`server stopped (pid ${pid})`)
  }
  rmSync(serverPidFile, { force: true })
  markRunning(undefined)
}

/** Stops the server, drops the database, clears the outbox and saved accounts. */
export const reset = async ({ log = console.log }: { log?: (s: string) => void } = {}) => {
  await down({ log })
  const dropped = sh("dropdb", ["-h", "localhost", "--if-exists", dbName])
  if (!dropped.ok) throw new Error(`dropdb failed:\n${dropped.out}`)
  rmSync(outboxDir, { recursive: true, force: true })
  rmSync(join(verifyHome, "accounts.json"), { force: true })
  log(`reset: dropped ${dbName}, cleared outbox and accounts`)
}

export const tail = (file: string, lines: number) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(-lines).join("\n") : ""

/** Runs read-only SQL against the verify database; rows as arrays of strings. */
export const sql = (query: string): string[][] => {
  const r = sh("psql", ["-h", "localhost", "-d", dbName, "-tAF", "\t", "-c", query])
  if (!r.ok) throw new Error(`sql failed: ${r.out}`)
  return r.out.split("\n").filter(Boolean).map((line) => line.split("\t"))
}
