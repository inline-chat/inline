// Keeps one stack up and lets testers drive it over HTTP on 127.0.0.1:$SOAK_PORT+1. See README.md.
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { down, home, Network, query, serverPort, startServer, stopServer, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
await up()
const computers = new Map<string, Computer>()
// The server limits codes per address, and the CLI may just have used one.
const patient = async <T>(run: () => Promise<T>, tries = 9): Promise<T> => run().catch(async (e: Error) => { if (tries === 0 || !e.message.includes('FLOOD')) throw e; await Bun.sleep(10_000); return patient(run, tries - 1) })
const people = new Map<string, { userId: number; actor: any }>()
const person = async (email: string) => {
  if (!people.has(email)) { const a = await patient(() => signIn(email)); people.set(email, { userId: a.userId, actor: await Actor.connect(a.token, a.userId) }) }
  return people.get(email)!
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => typeof x === "bigint" ? Number(x) : x instanceof Uint8Array ? Buffer.from(x).toString("utf8") : x))
const steps: Record<string, (q: Record<string, string>) => Promise<unknown>> = {
  computer: async ({ name, cli }) => { if (!computers.has(name!)) computers.set(name!, await Computer.create(name!, cli || undefined)); const c = computers.get(name!)!; return { inline: join(c.root, "inline"), root: c.root, port: c.network.port } },
  login: async ({ name, email }) => { await computers.get(name!)!.login(email!); return computers.get(name!)!.json(["me"]) },
  net: async ({ name, mode }) => { const n = computers.get(name!)!.network; if (mode === "cut") n.cut(); else n.mode = mode as Network["mode"]; if (mode === "refuse") n.cut(); return { mode: n.mode, open: n.open(), opened: n.opened } },
  server: async ({ do: what }) => { if (what !== "start") await stopServer(what === "kill" ? "SIGKILL" : "SIGTERM"); if (what !== "stop") await startServer(); return what },
  person: async ({ email }) => ({ userId: (await person(email!)).userId }),
  send: async ({ email, chat, user, text, reply }) => plain(await (await person(email!)).actor.client.sendMessage({ ...(chat ? { chatId: Number(chat) } : { userId: Number(user) }), text: text!, ...(reply ? { replyToMsgId: Number(reply) } : {}) })),
  messages: async ({ email, chat, limit }) => plain(await (await person(email!)).actor.client.getMessages({ chatId: Number(chat), ...(limit ? { limit: Number(limit) } : {}) }).catch((e: Error) => ({ error: e.message }))),
  press: async ({ email, chat, message, action }) => plain(await (await person(email!)).actor.client.invokeMessageAction({ chatId: Number(chat), messageId: Number(message), actionId: action! })),
  events: async ({ email, since }) => plain((await person(email!)).actor.events.slice(Number(since ?? 0))),
  sql: async ({ q }) => query(q!),
  quit: async () => { setTimeout(stop, 100); return "bye" },
}
const stop = async () => { for (const c of computers.values()) await c.off().catch(() => {}); await down(); process.exit() }
process.on("SIGTERM", stop); process.on("SIGINT", stop)
Bun.serve({ port: serverPort + 1, hostname: "127.0.0.1", idleTimeout: 0, async fetch(r) {
  const url = new URL(r.url), step = steps[url.pathname.slice(1)]
  if (!step) return Response.json({ steps: Object.keys(steps) }, { status: 404 })
  const q = Object.fromEntries(url.searchParams); if (r.method === "POST") Object.assign(q, await r.json().catch(() => ({})))
  appendFileSync(join(home, "desk.jsonl"), JSON.stringify({ at: new Date().toISOString(), step: url.pathname.slice(1), ...q }) + "\n")
  try { return Response.json(await step(q) ?? null) } catch (e: any) { return Response.json({ error: String(e?.message ?? e).slice(0, 1500) }, { status: 500 }) }
} })
console.log("desk up")
