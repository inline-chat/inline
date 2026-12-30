// The connection drops during a bridge's very first start, one time or several times in a row. How long are its waits, when does it answer again, and does it answer what was said while it was still trying?
// SOAK_END: seconds to wait longer when messages in the busy chat are still open at the end of a case (0).
// SOAK_BUSY=1: people keep writing in another chat of the bot meanwhile. SOAK_PIECES, SOAK_DROPS and SOAK_DOWN choose the cases.
// sent before the very first start → no answer; answered before a restart → still one; sent while it was down → one; new → one.
// Claude (its direct chat, an agent thread, a group that names it) and, with SOAK_GROK=1 and a build that reads SOAK_GROK_URL, two Grok bots.
// The bridge runs as `inline bridge run`, a child of this test. A drop comes just before the n-th piece the server sends after the start.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { background, down, home, repo, serverPort, startServer, stopServer, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const GROK = process.env.SOAK_GROK === "1", FIRST = Number(process.env.SOAK_FIRST ?? 14), ROUNDS = Number(process.env.SOAK_ROUNDS ?? 20), OLD = Number(process.env.SOAK_OLD ?? 30)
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
  bridge = spawn(pc.bin, ["bridge", "run", "--config", config, ...(process.env.SOAK_TRACE ? ["--trace"] : [])], { cwd: join(pc.root, "project"), env: { ...pc.env, RUST_LOG: "info" }, stdio: ["ignore", out, out], detached: true }); writeFileSync(join(home, "bridge.pid"), String(bridge.pid))
}
/** Setup stamps this moment into the bridge's settings; Claude's bridge drops every message from before it. The Grok bot has no such limit. */
const setupNow = () => { const v = JSON.parse(readFileSync(config, "utf8")); const walk = (x: any): void => { if (x && typeof x === "object") { if ("acceptMessagesAfter" in x) x.acceptMessagesAfter = Math.floor(Date.now() / 1000); Object.values(x).forEach(walk) } }; walk(v); writeFileSync(config, JSON.stringify(v, null, 2)) }
/** "end": asked to stop; "crash": killed, and like launchd its leftover children too. */
const stop = async (how: "end" | "crash") => {
  if (!bridge) return
  const b = bridge; if (b.exitCode === null && b.signalCode === null) { const gone = new Promise((d) => b.once("exit", d)); b.kill(how === "end" ? "SIGTERM" : "SIGKILL"); await Promise.race([gone, Bun.sleep(40_000)]) }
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
  // On an overloaded computer setup can end before it saved anything: then once more, as a person would.
  const saved = () => { try { const a = join(data, "bridge/accounts"); return existsSync(join(a, readdirSync(a)[0]!, "config.json")) } catch { return false } }
  for (let n = 1; !saved(); n++) { expect(n <= 5, "setup saved nothing in five tries"); const held = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); say(`  setup without a start ended ${held.code} after ${Math.round(held.ms / 1000)} s: ${(held.err || held.out).replace(/\s+/g, " ").slice(0, 200)}`) }
  if (GROK) { mkdirSync(join(data, "grokbot"), { recursive: true, mode: 0o700 }); writeFileSync(join(data, "grokbot/session.json"), JSON.stringify({ sso: "stand-in" }), { mode: 0o600 }); await run(["setup", "grok-bot", "--no-service", "--chrome", "/usr/bin/false", "--json"]) }
  const accounts = join(data, "bridge/accounts"); config = join(accounts, readdirSync(accounts)[0]!, "config.json"); copy(data, never)
  const bots = (await pc.json(["bots", "list"])).bots, claude = bots.find((b: any) => /claude/i.test(b.username)); expect(claude, JSON.stringify(bots).slice(0, 500))
  chat("Claude's direct chat", { userId: claude.id }, claude.id); chat("an agent thread", { chatId: await make("m thread", claude.id, true) }, claude.id)
  chat("a group", { chatId: await make("m group", claude.id, false) }, claude.id, (w) => `@${claude.username}\n@text ${w}`)
  if (GROK) { const main = bots.find((b: any) => /grokbot/i.test(b.username)); expect(main, "no Grok bot"); chat("Grok's direct chat", { userId: main.id }, main.id) }
  return `${(await pc.run(["--version"])).out.trim()}, ${chats.map((c) => c.name).join(", ")}`
})

const list = (name: string, all: string) => (process.env[name] ?? all).split(",").map(Number)
const pieces = list("SOAK_PIECES", "2,8,14,17,19,20,21,22,23,24,26,28,31,35"), drops = list("SOAK_DROPS", "1,2,3,5"), downs = list("SOAK_DOWN", "0"), busy = process.env.SOAK_BUSY === "1", limit = Number(process.env.SOAK_LIMIT ?? 600_000), END = Number(process.env.SOAK_END ?? 0)
const bridgeLog = () => { const a = join(data, "bridge/accounts"); try { return readFileSync(join(a, readdirSync(a)[0]!, "logs/bridge.error.log"), "utf8").split("\n") } catch { return [] } }
const refusals = () => (readFileSync(join(home, "server.log"), "utf8").match(/errorCodeName: "RATE_LIMIT"/g) ?? []).length
await check("30 older messages per chat", async () => { for (let i = 0; i < OLD; i++) await all("old", 0) })
/** What the stand-in model was asked so far; the file is only there after the first question. */
const record = () => { try { return readFileSync(join(home, "model.jsonl"), "utf8") } catch { return "" } }
/** Which of `mine` the agent first got inside the block of earlier conversation, before they were ever its request: the bridge took them for history. */
const asHistory = (mine: string[], from: number) => {
  const asked = new Set<string>(), early = new Set<string>()
  for (const line of record().split("\n").slice(from)) {
    let said: string[] = []; try { said = JSON.parse(line).said ?? [] } catch { continue }
    for (const x of said) { const at = x.lastIndexOf("</inline-context>"), before = at < 0 ? "" : x.slice(0, at), now = at < 0 ? x : x.slice(at); for (const w of mine) { if (before.includes(w) && !asked.has(w)) early.add(w); if (now.includes(`@text ${w}`)) asked.add(w) } }
  }
  return { early: [...early], never: [...early].filter((w) => !asked.has(w)) }
}
let tookAsHistory = 0, neverAsked = 0, wroteAll = 0, badRounds = 0
const took: number[] = [], slow: string[] = []; let silent = 0, starts2 = 0
await check(`drops during the first start${busy ? ", while people keep writing" : ""}`, async () => {
  for (const off of downs) for (const many of drops) for (const piece of pieces) {
    await stop("crash"); await stopServer(); await startServer(); await Bun.sleep(1_500); copy(never, data); await Bun.sleep(2_200); setupNow(); await Bun.sleep(1_000)
    const refusedBefore = refusals(), linesBefore = bridgeLog().length, askedBefore = record().split("\n").length - 1; let left = many
    start(piece, 0); let lastDrop = Date.now(); starts2++
    // The next connections drop at the same place until `many` are gone.
    pc.network.onCut = () => { left--; lastDrop = Date.now(); if (off) { pc.network.mode = "refuse"; setTimeout(() => (pc.network.mode = "up"), off) } if (left > 0) pc.network.cutAt = piece }
    let writing = busy; const wrote: string[] = [], writer = (async () => { while (writing) { await tell(chats[2]!, "busy", 1).then((w) => wrote.push(w)).catch(() => {}); await Bun.sleep(2_500) } })()
    await Bun.sleep(1_500); const first = await tell(chats[0]!, "waiting", 1), alone = await answered([first], 30_000), probes: string[] = []; const began = Date.now()
    // If the first message stays open, ask again every 15 s: is the bridge still away, or does it only not see that message?
    let open = alone.length > 0; while (open && Date.now() - began < limit) { probes.push(await tell(chats[0]!, "probe", 1)); open = (await answered([probes.at(-1)!], 15_000)).length > 0 && (await answered(probes, 1)).length === probes.length }
    const seconds = Math.round((Date.now() - lastDrop - off) / 100) / 10, late = (await answered([first], 45_000)).length > 0; writing = false; await writer; const names = (xs: { word: string }[]) => xs.map((w) => w.word), openAt = busy ? names(await answered(wrote, 15_000)) : [], unread = openAt.length
    // Later or never? Up to SOAK_END seconds more, then one new message: does that bring the rest?
    let end = ""; if (unread && END) { const t = Date.now(), rest = names(await answered(openAt, END * 1_000)), after = Math.round((Date.now() - t) / 1000); end = rest.length ? `, ${rest.length} still after ${END} s more` : `, all answered ${after} s later`
      if (rest.length) { const more = await tell(chats[2]!, "more", 1), quiet = (await answered([more], 60_000)).length, left2 = names(await answered(rest, 45_000)); end += `; a new message there was ${quiet ? "not answered either" : "answered"}, then ${left2.length} of them open (${left2.map((w) => `${w} at place ${wrote.indexOf(w) + 1}`).join(", ")} of ${wrote.length})` } }
    const mine = [first, ...probes, ...wrote], hist = asHistory(mine, askedBefore); wroteAll += mine.length; tookAsHistory += hist.early.length; neverAsked += hist.never.length; if (hist.early.length) badRounds++
    const lines = bridgeLog().slice(linesBefore), waits = lines.flatMap((l) => /reconnecting in ([^:]*?) without[^:]*: (.*)/.exec(l)?.slice(1, 3).join(": ").slice(0, 70) ?? /retrying in ([^:]*)/.exec(l)?.[1]?.concat(" (owner)") ?? []), owner = lines.filter((l) => l.startsWith("Owner connection failed")).length, conflicts = lines.filter((l) => /LiveConflict/.test(l)).length, n = pc.network.dropped
    if (alone.length) silent++; took.push(seconds); const text = `${n} of ${many} drops at piece ${piece}${off ? `, ${off / 1000} s without network` : ""}: ${open ? `STILL SILENT after ${limit / 1000} s` : alone.length ? `answers again ${seconds} s after the last drop, asked ${probes.length} more times; the first message ${late ? "still open 45 s after that" : "answered only then"}` : `answered ${seconds} s after the last drop`}${busy ? `; ${unread} of ${wrote.length} in the busy group open${end}` : ""}; taken as history ${hist.early.length} of ${mine.length} (${hist.never.length} never asked${hist.early.length ? `: ${hist.early.join(", ")}` : ""}); refused ${refusals() - refusedBefore}, owner failures ${owner}, conflicts ${conflicts}, waits: ${waits.join(" | ") || "none"}`
    say(`  ${text}`); if (open || seconds > 60) slow.push(text); pc.network.cutAt = 0; pc.network.onCut = () => {}
  }
  const s = [...took].sort((a, b) => a - b); return `${starts2} starts, ${tookAsHistory} of ${wroteAll} messages written after a start taken as history, in ${badRounds} rounds, ${neverAsked} of them never asked; middle ${s[s.length >> 1]} s, slowest ${s.at(-1)} s, first message open after 30 s: ${silent}, over 60 s: ${slow.length}`
}, 6 * 3_600_000)
await stop("end"); const failed = finish(); await down(); process.exit(failed ? 1 : 0)
