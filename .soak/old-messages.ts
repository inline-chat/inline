// Does a bridge take old messages for new ones when it starts, starts again or loses its connection right after? Counted per message:
// sent before the very first start → no answer; answered before a restart → still one; sent while it was down → one; new → one.
// Claude (its direct chat, an agent thread, a group that names it) and, with SOAK_GROK=1 and a build that reads SOAK_GROK_URL, two Grok bots.
// The bridge runs as `inline bridge run`, a child of this test. A drop comes just before the n-th piece the server sends after the start.
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { background, down, home, repo, serverPort, startServer, stopServer, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const GROK = process.env.SOAK_GROK === "1", FIRST = Number(process.env.SOAK_FIRST ?? 14), ROUNDS = Number(process.env.SOAK_ROUNDS ?? 20), OLD = Number(process.env.SOAK_OLD ?? 30)
// SOAK_NEW_WAIT: seconds to wait for the answer to a new message after a first start (60).
// SOAK_FIRST_AT="50,56": where the first starts are dropped, instead of evenly spread. After a wrong first start the bridge's log is kept as first-<n>.log.
// SOAK_EARLY rounds of messages between setup and the start, waiting SOAK_WAIT s for an answer by itself. SOAK_AT="45-60": every restart has messages meanwhile, a drop at one of these pieces and 4 s without network.
const EARLY = Number(process.env.SOAK_EARLY ?? 2), WAIT = Number(process.env.SOAK_WAIT ?? 18), AT = process.env.SOAK_AT?.split("-").map(Number), FIRST_AT = process.env.SOAK_FIRST_AT?.split(",").map(Number), NEW_WAIT = Number(process.env.SOAK_NEW_WAIT ?? 60) * 1_000
let state = Number(process.env.SOAK_SEED ?? 1); const random = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff }
await up()
const account = await signIn("owner-m@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("m")
const grokLog = join(home, "grok.jsonl"); writeFileSync(grokLog, "")
if (GROK) { background("grok", "bun", ["--no-env-file", join(import.meta.dir, "grok.ts")], { PATH: process.env.PATH!, GROK_PORT: String(serverPort + 4), GROK_LOG: grokLog }); pc.env.SOAK_GROK_URL = `ws://127.0.0.1:${serverPort + 4}/ws/bot/` }

// ---- the bridge
const data = join(pc.root, "data"), never = join(pc.root, "never-started"); let config = "", bridge: ReturnType<typeof spawn> | undefined, starts = 0
const copy = (from: string, to: string) => { rmSync(to, { recursive: true, force: true }); const r = spawnSync("cp", [process.platform === "darwin" ? "-Rc" : "-R", from, to]); if (r.status !== 0) throw new Error(String(r.stderr)) }
const log = join(home, "bridge.log")
const start = (cutAt = 0, refuse = 0) => {
  Object.assign(pc.network, { down: 0, dropped: 0, cutAt, mode: "up", onCut: () => { if (refuse) { pc.network.mode = "refuse"; setTimeout(() => (pc.network.mode = "up"), refuse) } } })
  const out = openSync(log, "a"); starts++
  if (process.env.SOAK_VERBOSE) writeFileSync(out, `==== start ${starts} ${new Date().toISOString()}, dropped at ${cutAt}\n`)
  bridge = spawn(pc.bin, [...(process.env.SOAK_VERBOSE ? ["--verbose", "--verbose"] : []), "bridge", "run", "--config", config], { cwd: join(pc.root, "project"), env: { ...pc.env, RUST_LOG: "info" }, stdio: ["ignore", out, out], detached: true }); writeFileSync(join(home, "bridge.pid"), String(bridge.pid))
}
/** Setup stamps this moment into the bridge's settings; Claude's bridge drops every message from before it. The Grok bot has no such limit. */
const setupNow = () => { const v = JSON.parse(readFileSync(config, "utf8")); const walk = (x: any): void => { if (x && typeof x === "object") { if ("acceptMessagesAfter" in x) x.acceptMessagesAfter = Math.floor(Date.now() / 1000); Object.values(x).forEach(walk) } }; walk(v); writeFileSync(config, JSON.stringify(v, null, 2)) }
/** "end": asked to stop; "crash": killed, and like launchd its leftover children too. */
const stop = async (how: "end" | "crash") => {
  const b = bridge!; if (b.exitCode === null && b.signalCode === null) { const gone = new Promise((d) => b.once("exit", d)); b.kill(how === "end" ? "SIGTERM" : "SIGKILL"); await Promise.race([gone, Bun.sleep(40_000)]) }
  try { process.kill(-b.pid!, "SIGKILL") } catch {}
}

// ---- the chats and what was said in them
type Chat = { name: string; talk: Talk; bot: number; form: (word: string) => string; n: number; seen: Map<number, string> }
type Word = { word: string; chat: Chat; kind: string; want: 0 | 1; at: number }
const chats: Chat[] = [], words: Word[] = []
const chat = (name: string, target: any, bot: number, form = (w: string) => `@text ${w}`) => { const c = { name, talk: new Talk(owner, target, bot), bot, form, n: chats.length, seen: new Map() }; chats.push(c); return c }
const make = async (title: string, bot: number, agent: boolean) => Number(((await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], ...(agent ? { agentContext: { botUserId: BigInt(bot), skills: [] } } : {}) } })) as any).createChat.chat.id)
let count = 0
const tell = async (c: Chat, kind: string, want: 0 | 1) => { const word = `${kind[0]}${++count}x${c.n}q`; words.push({ word, chat: c, kind, want, at: Date.now() }); await c.talk.say(c.form(word)); return word }
const all = (kind: string, want: 0 | 1, to = chats) => Promise.all(to.map((c) => tell(c, kind, want)))
const look = async () => { await Promise.all(chats.map(async (c) => { for (const m of await c.talk.read(100)) if (m.from === c.bot) c.seen.set(m.id, m.text) })) }
const answers = (w: Word) => [...w.chat.seen.values()].filter((t) => new RegExp(`\\b${w.word}\\b`).test(t)).length
const answered = async (some: string[], ms: number) => { const end = Date.now() + ms, mine = words.filter((w) => some.includes(w.word)); for (;;) { await look(); if (mine.every((w) => answers(w) > 0) || Date.now() > end) return mine.filter((w) => answers(w) === 0); await Bun.sleep(700) } }
const told = new Set<string>()
/** Says at once what is wrong so far, each thing one time, one line per chat. */
const wrong = () => {
  const bad = words.filter((w) => answers(w) !== w.want && !told.has(w.word + answers(w))), by = new Map<string, Word[]>()
  for (const w of bad) { told.add(w.word + answers(w)); const k = `${w.kind} in ${w.chat.name}, answered ${answers(w)} times instead of ${w.want}`; by.set(k, [...(by.get(k) ?? []), w]) }
  for (const [k, ws] of by) say(`   <<<< ${k}: ${ws.length} (${ws.slice(-3).map((w) => `${w.word} sent ${new Date(w.at).toISOString().slice(11, 23)}`).join(", ")})`)
  return bad.length
}

await check("sign in, set up without starting", async () => {
  await Bun.sleep(61_000); await pc.login(account.email)
  const run = async (args: string[]) => { const r = await pc.run(args, { timeout: 150_000 }); expect(r.code === 0, `${args.join(" ")}: ${(r.err || r.out).slice(0, 600)}`) }
  // Setup saves everything and asks launchd to start; the stand-in for launchd doesn't, so setup gives up waiting.
  mkdirSync(pc.env.SOAK_SHIM_DIR!, { recursive: true }); writeFileSync(join(pc.env.SOAK_SHIM_DIR!, "hold"), "")
  // On Linux systemd would really start it, and then nothing here is "before the first start": this one says yes and starts nothing.
  if (process.platform === "linux") writeFileSync(join(pc.root, "bin", "systemctl"), '#!/bin/sh\ncase "$*" in *is-active*) exit 3;; esac\nexit 0\n', { mode: 0o755 })
  const held = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); say(`  setup without a start ended ${held.code} after ${Math.round(held.ms / 1000)} s: ${(held.err || held.out).replace(/\s+/g, " ").slice(0, 200)}`)
  if (GROK) { mkdirSync(join(data, "grokbot"), { recursive: true, mode: 0o700 }); writeFileSync(join(data, "grokbot/session.json"), JSON.stringify({ sso: "stand-in" }), { mode: 0o600 }); await run(["setup", "grok-bot", "--no-service", "--chrome", "/usr/bin/false", "--json"]) }
  const accounts = join(data, "bridge/accounts"); config = join(accounts, readdirSync(accounts)[0]!, "config.json"); copy(data, never)
  const bots = (await pc.json(["bots", "list"])).bots, claude = bots.find((b: any) => /claude/i.test(b.username)); expect(claude, JSON.stringify(bots).slice(0, 500))
  chat("Claude's direct chat", { userId: claude.id }, claude.id); chat("an agent thread", { chatId: await make("m thread", claude.id, true) }, claude.id)
  chat("a group", { chatId: await make("m group", claude.id, false) }, claude.id, (w) => `@${claude.username}\n@text ${w}`)
  if (GROK) { const main = bots.find((b: any) => /grokbot/i.test(b.username)); expect(main, "no Grok bot"); chat("Grok's direct chat", { userId: main.id }, main.id) }
  return `${(await pc.run(["--version"])).out.trim()}, ${chats.map((c) => c.name).join(", ")}`
})
/** Per chat, the seconds until each message had its answer, or "-". */
const took = async (some: Word[], ms: number) => {
  const from = Date.now(), at = new Map<Word, number>()
  for (;;) { await look(); for (const w of some) if (!at.has(w) && answers(w)) at.set(w, (Date.now() - from) / 1000); if (at.size === some.length || Date.now() - from > ms) break; await Bun.sleep(400) }
  return chats.map((c) => `${c.name} ${some.filter((w) => w.chat === c).map((w) => at.get(w)?.toFixed(0) ?? "-").join(" ")}`).join(", ")
}
const settle = async (ms: number) => { await Bun.sleep(ms); await look() }
let pieces = 30
await check(`the very first start, ${OLD} older messages per chat, the last ones 60, 15 and 5 s before it`, async () => {
  for (let i = 0; i < OLD - 3; i++) await all("old", 0)
  for (const wait of [45_000, 10_000]) { await all("old", 0); await Bun.sleep(wait) }
  await all("old", 0); await Bun.sleep(3_900); setupNow(); await Bun.sleep(1_100); start(); await settle(60_000); pieces = pc.network.down
  expect(bridge!.exitCode === null, `the bridge ended with ${bridge!.exitCode}`)
  const early = words.filter((w) => w.kind === "old" && answers(w)).length, extra = chats.map((c) => c.seen.size), by = chats.map((c) => words.filter((w) => w.kind === "old" && w.chat === c && answers(w)).length)
  const open = await answered(await all("new", 1), NEW_WAIT); await settle(15_000); const bad = wrong()
  say(`  answered of ${OLD} old ones, in 60 s without a new message: ${by.join(" ")}; after one new message: ${chats.map((c) => words.filter((w) => w.kind === "old" && w.chat === c && answers(w)).length).join(" ")} (${chats.map((c) => c.name).join(", ")})`)
  expect(!bad, `${early} old messages answered before the new one, ${bad} wrong in all, ${open.length} new ones not answered`); return `${pieces} pieces from the server; other agent messages after the start ${extra.join(" ")}`
}, 900_000)
if (GROK) await check("the second Grok bot", async () => {
  const find = async () => (await pc.json(["bots", "list"])).bots.filter((b: any) => /grokbot/i.test(b.username)).find((b: any) => b.id !== chats.at(-1)!.bot); const second = await until("the second bot", find, 90_000, 3_000)
  chat("the second Grok bot's chat", { userId: second.id }, second.id); const open = await answered(await all("new", 1, [chats.at(-1)!]), 60_000); expect(!open.length, "no answer")
})
// Again and again from the state just after setup, so everything said so far is old. "early" ones came after setup but before the start: they are for the bot, so each is answered once.
for (let i = 0; i < FIRST + EARLY; i++) { const early = i >= FIRST, at = FIRST_AT && !early ? FIRST_AT[i % FIRST_AT.length]! : i < 2 || early ? 0 : 1 + Math.round(((i - 2) / Math.max(1, FIRST - 3)) * Math.min(pieces, 60)), refuse = i % 3 === 2 ? 4_000 : 0
  await check(`first start again ${i + 1}: ${early ? "messages between setup and the start" : at ? `dropped at piece ${at}${refuse ? ", 4 s without network" : ""}` : "no drop"}`, async () => {
    // The server slows a bot that reads everything from the beginning a third time; a fresh server has forgotten that.
    await stop(i % 2 ? "crash" : "end"); await stopServer(); await startServer(); await Bun.sleep(2_000); copy(never, data); if (early) { setupNow(); await Bun.sleep(1_100) }
    const kind = early ? "early" : "old"; const want = early ? 1 : 0; await all(kind, want); await Bun.sleep(3_000); await all(kind, want); await Bun.sleep(2_200) /* the server rounds a message's time to the next whole second */; if (!early) { setupNow(); await Bun.sleep(1_000) }
    start(at, refuse); const by = early ? await took(words.filter((w) => w.kind === "early").slice(-2 * chats.length), WAIT * 1000) : ""; if (!early) await settle(18_000); const dropped = pc.network.dropped; pc.network.cutAt = 0;
    if (early) { const mine = words.filter((w) => w.kind === "early").slice(-2 * chats.length); say(`  seconds after the start, two messages per chat: ${by}`); say(`  answered before anything new was said: ${chats.map((c) => `${mine.filter((w) => w.chat === c && answers(w)).length} of 2`).join(", ")} (${chats.map((c) => c.name).join(", ")})`) }
    const open = await answered(await all("new", 1), NEW_WAIT); await settle(6_000); const bad = wrong(); if (bad) for (const a of readdirSync(join(data, "bridge/accounts"))) { const f = join(data, "bridge/accounts", a, "logs/bridge.error.log"); if (existsSync(f)) copyFileSync(f, join(home, `first-${i + 1}.log`)) }
    expect(!bad, `${bad} wrong, ${open.length} new ones not answered, ${dropped} drops`); return `${dropped} drops`
  }, 240_000 + NEW_WAIT) }
for (let i = 0; i < ROUNDS; i++) { const how = i % 2 ? "crash" : "end", away = !!AT || i % 4 > 1, at = AT ? AT[0]! + Math.floor(random() * (AT[1]! - AT[0]! + 1)) : i % 5 === 0 ? 0 : 1 + Math.floor(random() * Math.min(pieces, 60)), refuse = AT || i % 3 === 2 ? 4_000 : 0, pause = Math.round(random() * 3_000)
  await check(`restart ${i + 1}: ${how === "end" ? "stopped" : "killed"} ${pause} ms after the answers${away ? ", messages meanwhile" : ""}${at ? `, dropped at piece ${at}${refuse ? ", 4 s without network" : ""}` : ""}`, async () => {
    const before = await answered(await all("before", 1), 60_000); await Bun.sleep(pause); await stop(how)
    const meanwhile = away ? await all("meanwhile", 1) : []; if (away) await Bun.sleep(1_000)
    start(at, refuse); const by = AT ? await took(words.filter((w) => meanwhile.includes(w.word)), 100_000) : "", open = await answered(meanwhile, AT ? 1 : 60_000); if (by) say(`  seconds after the restart: ${by}; dropped ${pc.network.dropped}`); await settle(12_000); const dropped = pc.network.dropped; pc.network.cutAt = 0; const bad = wrong()
    expect(!bad, `${bad} wrong; not answered before the restart ${before.length}, sent meanwhile and open ${open.length}`); return `${dropped} drops`
  }) }
await settle(20_000); wrong(); await stop("end")
const table: Record<string, Record<string, number>> = {}
for (const w of words) { const row = (table[`${w.kind} (want ${w.want}), ${w.chat.name}`] ??= { messages: 0, "not answered": 0, "answered once": 0, "answered more often": 0 }); row.messages!++; row[["not answered", "answered once"][answers(w)] ?? "answered more often"]!++ }
for (const [k, v] of Object.entries(table)) say(`= ${k}: ${Object.entries(v).map(([a, b]) => `${a} ${b}`).join(", ")}`)
if (GROK) {
  const prompts = readFileSync(grokLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)), kinds = new Map(words.map((w) => [w.word, w])), rows: Record<string, number> = {}
  for (const p of prompts) for (const x of String(p.prompt).match(/\b[a-z]+\d+x\d+q\b/g) ?? []) { const w = kinds.get(x); if (w) { const k = `${w.kind}, ${p.repeat ? "sent to Grok again with the same ID" : "sent to Grok"}`; rows[k] = (rows[k] ?? 0) + 1 } }
  for (const [k, n] of Object.entries(rows)) say(`= Grok, ${k}: ${n}`)
}
say(`= ${starts} starts of the bridge`); const failed = finish(); await down(); process.exit(failed ? 1 : 0)
