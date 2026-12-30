// The soak's own world: server, network (a proxy that can be cut), fake model, and people.
// Everything lives in $SOAK_HOME; the server is $SOAK_REPO's, without its env files.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import net from "node:net"
import { join } from "node:path"

export const home = process.env.SOAK_HOME!
export const repo = process.env.SOAK_REPO!
if (!home || !repo) throw new Error("SOAK_HOME and SOAK_REPO are required")
export const serverPort = Number(process.env.SOAK_PORT ?? 8460)
export const modelPort = serverPort + 2
export const db = process.env.SOAK_DB ?? "inline_cli_soak"
export const databaseUrl = process.env.SOAK_DATABASE_URL ?? `postgres://localhost:5432/${db}`
export const outbox = join(home, "outbox")
export const ring = join(home, "public-ring.json")
// actors.ts (the verify kit) reads these when it is imported.
process.env.VERIFY_PORT = String(serverPort)
process.env.VERIFY_HOME = home
mkdirSync(outbox, { recursive: true })

export const stopped: Array<() => void | Promise<void>> = []
const children = new Set<ReturnType<typeof spawn>>()
export const background = (name: string, cmd: string, args: string[], env: Record<string, string>, cwd = home) => {
  const out = openSync(join(home, `${name}.log`), "a")
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", out, out], detached: true })
  children.add(child)
  writeFileSync(join(home, `${name}.pid`), String(child.pid))
  child.on("exit", () => children.delete(child))
  return child
}
const base = { USER: process.env.USER ?? "postgres", PATH: process.env.PATH!, HOME: join(home, "server-home"), TMPDIR: process.env.TMPDIR ?? "/tmp" }

export const until = async <T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000, every = 200): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > end) throw new Error(`waited ${ms / 1000}s for ${what}`)
    await Bun.sleep(every)
  }
}

let serverEnv: Record<string, string>
// Each run needs a Redis of its own: servers that share one hear each other's messages, whatever the database number.
const redisPort = serverPort + 5, redisUrl = process.env.SOAK_REDIS_URL ?? `redis://127.0.0.1:${redisPort}/0`
let server: ReturnType<typeof spawn> | undefined
// As on the live server, the cluster services are on: they include the repair that brings a connected client what it wasn't sent. SOAK_CLUSTER=0 leaves them out, as a development server does.
export const startServer = async () => {
  const start = join(repo, "server/soak-cluster.ts"); if (process.env.SOAK_CLUSTER !== "0" && !existsSync(start)) writeFileSync(start, 'import { runServer } from "./src/index"\nawait runServer({ startClusterServices: true })\n')
  server = background("server", "bun", ["--no-env-file", ...(process.env.SOAK_SERVER_CLOCK ? ["--preload", join(import.meta.dir, "server-clock.ts")] : []), process.env.SOAK_CLUSTER === "0" ? "src/index.ts" : "soak-cluster.ts"], serverEnv, join(repo, "server"))
  await until("the server", async () => {
    if (server!.exitCode !== null) throw new Error(`the server ended with ${server!.exitCode}`)
    return (await fetch(`http://127.0.0.1:${serverPort}/health`).catch(() => undefined))?.ok
  }, 90_000)
}
export const stopServer = async (signal: NodeJS.Signals = "SIGTERM") => {
  const child = server
  if (!child || child.exitCode !== null) return
  const gone = new Promise((done) => child.once("exit", done))
  child.kill(signal)
  await Promise.race([gone, Bun.sleep(15_000).then(() => child.kill("SIGKILL"))])
}

/** One computer's way to the server, so it can lose its connection alone. */
export class Network {
  mode: "up" | "refuse" | "freeze" = "up"; opened = 0; port = 0
  /** With SOAK_WIRE: what passed on each connection, by size only. */
  readonly wire: { at: number; number: number; up: boolean; bytes: number }[] = []
  private readonly sockets = new Set<net.Socket>()
  /** Drops every connection; new ones work unless the mode says otherwise. */
  cut() { for (const socket of this.sockets) socket.destroy(); this.sockets.clear() }
  /** Pieces the server sent; at the `cutAt`th from now every connection is dropped before it arrives. */
  down = 0; cutAt = 0; dropped = 0; onCut = () => {}
  open = () => this.sockets.size / 2
  /** One way, in ms: 40 is an ordinary connection to a server on the same continent. */
  delay = Number(process.env.SOAK_DELAY ?? 0)
  start(port = 0) {
    return new Promise<this>((ready) => {
      const listener = net.createServer((client) => {
        if (this.mode === "refuse") return void client.destroy()
        const number = ++this.opened
        const upstream = net.connect(serverPort, "127.0.0.1")
        this.sockets.add(client); this.sockets.add(upstream)
        // A frozen network keeps sockets open and passes nothing, like a sleeping laptop.
        const pass = (from: net.Socket, to: net.Socket) => from.on("data", (d) => { if (from === upstream) { this.down++; if (this.cutAt > 0 && --this.cutAt === 0) { this.dropped++; this.onCut(); this.cut(); return } } if (process.env.SOAK_WIRE) this.wire.push({ at: Date.now(), number, up: from === client, bytes: d.length }); if (this.mode !== "freeze") { if (this.delay) setTimeout(() => { if (!to.destroyed) to.write(d) }, this.delay); else to.write(d) } })
        pass(client, upstream); pass(upstream, client)
        for (const [a, b] of [[client, upstream], [upstream, client]] as const) {
          a.on("error", () => {})
          a.on("close", () => { this.sockets.delete(a); if (this.delay) setTimeout(() => b.destroy(), this.delay + 5); else b.destroy() })
        }
      }).listen(port, "127.0.0.1", () => { this.port = (listener.address() as net.AddressInfo).port; ready(this) })
    })
  }
}

export const up = async () => {
  mkdirSync(base.HOME, { recursive: true })
  const keys = await import(join(repo, "server/scripts/inline-protocol-keys.ts"))
  const { makeInlineProtocolRsaSigner } = await import(join(repo, "server/src/modules/inlineProtocol/rsaSigner.ts")).catch(async () => {
    const path = readFileSync(join(repo, "server/scripts/inline-protocol-keys.ts"), "utf8").match(/makeInlineProtocolRsaSigner[^}]*} from "([^"]+)"/)![1]!
    return import(join(repo, "server/scripts", path))
  })
  const bundleFile = join(home, "keys.json")
  const bundle = existsSync(bundleFile) ? JSON.parse(readFileSync(bundleFile, "utf8")) : keys.createInlineProtocolKeyBundle()
  writeFileSync(bundleFile, JSON.stringify(bundle), { mode: 0o600 })
  writeFileSync(ring, JSON.stringify({ rsaPublicKeyRing: makeInlineProtocolRsaSigner(JSON.stringify(bundle.rsaPrivateKeys)).publicKeyRing }))
  serverEnv = {
    ...base, NODE_ENV: "development", PORT: String(serverPort), DATABASE_URL: databaseUrl, DATABASE_DIRECT_URL: databaseUrl,
    REDIS_URL: redisUrl, ENCRYPTION_KEY: "5".repeat(64),
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("SOAK_SERVER_"))) as Record<string, string>,
    ...(process.env.SOAK_SERVER_CLOCK ? { SOAK_SERVER_CLOCK: process.env.SOAK_SERVER_CLOCK } : {}),
    // With SOAK_TRUST_IP the server believes x-real-ip, so many test people don't count as one address.
    ...(process.env.SOAK_TRUST_IP ? { INLINE_TRUSTED_CLIENT_IP_HEADER: "x-real-ip" } : {}),
    INLINE_DEV_OUTBOX: outbox, SEND_EMAIL: "", SENTRY_DSN: "",
    // Placeholders some libraries want at start; nothing is sent with them.
    R2_ACCESS_KEY_ID: "soak", R2_SECRET_ACCESS_KEY: "soak", R2_BUCKET: "soak", R2_ENDPOINT: `http://127.0.0.1:${serverPort + 3}`,
    RESEND_API_KEY: "re_soak", PRELUDE_API_TOKEN: "soak", FILES_PROXY_SIGNING_KEY: "6".repeat(64),
    INLINE_PROTOCOL_RSA_PRIVATE_KEYS_JSON: JSON.stringify(bundle.rsaPrivateKeys),
    INLINE_PROTOCOL_AUTH_KEY_KEK_RING_JSON: JSON.stringify(bundle.authKeyKekRing),
    INLINE_PROTOCOL_AUTH_CODE_PEPPER_RING_JSON: JSON.stringify(bundle.authCodePepperRing),
  }
  const name = databaseUrl.split("/").at(-1)!, admin = databaseUrl.replace(/\/[^/]*$/, "/postgres")
  const sql = (url: string, q: string) => spawnSync("psql", [url, "-tAc", q], { encoding: "utf8" })
  if (sql(admin, `select 1 from pg_database where datname='${name}'`).stdout.trim() !== "1") sql(admin, `create database ${name}`)
  const migrated = spawnSync("bun", ["--no-env-file", "scripts/migrate.ts"], { cwd: join(repo, "server"), env: serverEnv, encoding: "utf8" })
  if (migrated.status !== 0) throw new Error(`migration failed: ${(migrated.stdout + migrated.stderr).slice(-2000)}`)
  background("storage", "bun", ["--no-env-file", join(import.meta.dir, "storage.ts")], { ...base, STORAGE_DIR: join(home, "storage"), STORAGE_PORT: String(serverPort + 3) })
  if (!process.env.SOAK_REDIS_URL) { mkdirSync(join(home, "redis"), { recursive: true }); background("redis", "redis-server", ["--port", String(redisPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", join(home, "redis")], base); await Bun.sleep(800) }
  await startServer()
  background("model", "bun", ["--no-env-file", join(import.meta.dir, "model.ts")], { ...base, MODEL_PORT: String(modelPort), MODEL_LOG: join(home, "model.jsonl") })
  await until("the model", async () => (await fetch(`http://127.0.0.1:${modelPort}/served`).catch(() => undefined))?.ok)
}
export const down = async () => {
  for (const stop of stopped.reverse()) await stop()
  await stopServer()
  for (const child of children) try { process.kill(-child.pid!, "SIGTERM") } catch {}
}
export const query = (q: string) => spawnSync("psql", [databaseUrl, "-tAF", "\t", "-c", q], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((l) => l.split("\t"))
