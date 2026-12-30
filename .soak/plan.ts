// The permission mode a Claude Code thread runs in before and after its session is let go: by /release, by a restart of
// the bridge, and by the bridge itself after 30 minutes without messages. Real Claude Code, stand-in model.
// Which mode ran comes from Claude Code's own session file. SOAK_PART = quick (release, restart) | idle (30 minutes) | both | quiet (nothing written between /plan and the end of the session, and /fork)
// | card (a restart while a plan waits for its answer, and what helps after a session has ended) | terminal (the session goes on in a terminal in another mode, then in Inline again).
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { type Said, Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const part = process.env.SOAK_PART || "both", minutes = Number(process.env.SOAK_ROUNDS || 33)
await up()
const account = await signIn("owner-p@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("p"), h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home")
let bot = 0, n = 0, version = ""
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(f.parentPath, f.name)) : []
const holds = (word: string) => files(join(h, ".claude/projects")).find((f) => !f.includes("/subagents/") && readFileSync(f, "utf8").includes(word))
/** The mode the turn with this word ran in, as Claude Code wrote it down. */
const ran = (word: string) => {
  const file = holds(word); if (!file) return "no file"; let mode = "not noted"
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) { const v = JSON.parse(line); if (v.permissionMode) mode = v.permissionMode; if (v.type === "user" && line.includes(word)) return v.permissionMode ?? mode }
  return mode
}
const context = (model?: string) => ({ botUserId: BigInt(bot), skills: [], configuration: { modelId: model, reasoningEffortId: undefined } })
const word = () => `p${Math.random().toString(36).slice(2, 7)}n${++n}x`
const requests = () => readFileSync(join(home, "model.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const buttons = (m?: Said) => JSON.stringify(m?.buttons.map((b) => b.text) ?? [])
class Thread extends Talk {
  name = ""; session = ""; modes: string[] = []
  /** One message, and the mode it ran in. */
  async ask() {
    const w = word(), id = await this.say(`@text ${w}`), all = await this.answer(id, (m) => m.text.includes(w) || /was not sent/.test(m.text), 120_000, 800), asked = requests().some((r) => r.last.includes(w)); await Bun.sleep(400)
    if (asked) this.session = basename(holds(w) ?? "", ".jsonl"); return asked ? ran(w) : `not run: ${all.map((m) => m.text).join(" | ").slice(0, 200)}`
  }
  async command(text: string) { const id = await this.say(text); return (await this.answer(id, /./, 60_000, 800)).map((m) => m.text).join(" | ") }
  model(model?: string) { return owner.client.invokeUncheckedRaw(Method.UPDATE_CHAT_INFO, { oneofKind: "updateChatInfo", updateChatInfo: { chatId: BigInt((this.target as any).chatId), agentContext: context(model) } }) }
  /** Claude hands in a plan: the message with its buttons. */
  async plan() { const id = await this.say(`@plan step ${word()}`); return (await this.answer(id, (m) => m.buttons.length > 0, 90_000, 800)).findLast((m) => m.buttons.length)! }
  /** Claude Code runs for this thread right now. */
  alive() { return !!this.session && spawnSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" }).stdout.split("\n").some((l) => l.includes(`=${this.session}`)) }
  /** A shell command that writes a file: does it run, and is the person asked first? */
  async write() {
    const f = join(pc.root, "project", `${word()}.txt`), id = await this.say(`@run echo hi > ${f}`); let card: Said | undefined
    await until("the command, its card or an answer", async () => { const all = await this.answers(id); card = all.findLast((m) => m.buttons.length); return existsSync(f) || !!card || all.some((m) => /RAN/.test(m.text)) }, 90_000, 400); await Bun.sleep(1_500)
    const before = existsSync(f); if (card) { await this.press(card, /^no\b/i); await Bun.sleep(4_000) } else await Bun.sleep(1_000)
    return before ? card ? "ran, asked too late" : "ran without asking" : card ? "asked first" : "refused"
  }
}
const thread = async (name: string) => {
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `p ${++n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: context() } })
  const t = new Thread(owner, { chatId: Number(made.createChat.chat.id) }, bot); t.name = name; return t
}
const list = async () => { const r: any = await owner.client.invokeUncheckedRaw(Method.GET_BOT_CONFIGURATION_CATALOG, { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: BigInt(bot) } }); return r.getBotConfigurationCatalog.catalog?.models as { options: any[]; defaultModelId?: string } | undefined }
await check("sign in, set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes("claude")).id; version = (await pc.run(["--version"])).out.trim(); return version
}, 8 * 60_000)
if (!bot) { await pc.off(); await down(); process.exit(1) }

if (part === "quiet") {
  const set: Thread[] = []
  await check("/plan, and nothing written after it", async () => { for (const name of ["/release", "a restart", `${minutes} minutes`]) { const t = await thread(name); const mode = await t.ask(); expect(mode === "bypassPermissions", `${name}: started in ${mode}`); set.push(t); } const told = await set[0]!.command("/plan"); await set[0]!.command("/release"); expect(!set[0]!.alive(), "still running"); const mode = await set[0]!.ask(); expect(mode === "plan", `after /release it ran in ${mode}`); return `${told}; after /release: ${mode}` }, 6 * 60_000)
  await check("the same with a restart of the bridge", async () => { await set[1]!.command("/plan"); const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000); const mode = await set[1]!.ask(); expect(mode === "plan", `after a restart it ran in ${mode}`); return mode }, 6 * 60_000)
  await check("a fork of a thread in plan mode", async () => { const t = set[0]!, before = await t.ask(), w = word(); await t.say(`/fork @text ${w}`); await until("the fork's message", () => requests().some((r) => r.last.includes(w)), 90_000, 500); await Bun.sleep(3_000); return `the thread: ${before}; its fork ran in ${ran(w)}` }, 5 * 60_000)
  await check(`the same with ${minutes} minutes without messages`, async () => { const t = set[2]!; await t.ask(); await t.command("/plan"); expect(t.alive(), "not running before the wait"); const from = Date.now(); await until("the end of the session", () => !t.alive(), minutes * 60_000, 10_000); const took = Math.round((Date.now() - from) / 6_000) / 10, mode = await t.ask(); expect(mode === "plan", `after ${took} minutes it was let go, then it ran in ${mode}`); return `let go after ${took} minutes; ${mode}` }, (minutes + 6) * 60_000)
  await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
}
if (part === "terminal") {
  /** The session goes on in a terminal, in the mode picked there. */
  const terminal = (t: Thread, mode: string) => { const file = files(join(h, ".claude/projects")).find((f) => f.endsWith(`${t.session}.jsonl`))!, cwd = JSON.parse(readFileSync(file, "utf8").split("\n").find((l) => l.includes('"cwd"'))!).cwd, w = word(); const r = spawnSync("claude", ["--resume", t.session, "--permission-mode", mode, "-p", `@text ${w}`], { cwd, env: pc.env, encoding: "utf8", timeout: 90_000 }); expect(r.status === 0, `the terminal said ${r.status}: ${(r.stderr || r.stdout).slice(0, 300)}`); return ran(w) }
  const went: string[] = []
  await check("/plan, /release, on in a terminal in another mode, then in Inline", async () => { const t = await thread("terminal"); went.push(await t.ask()); await t.command("/plan"); went.push(await t.ask()); await t.command("/release"); went.push(terminal(t, "acceptEdits")); went.push(await t.ask()); await t.command("/release"); went.push(await t.ask()); return `Inline ${went[0]}; after /plan ${went[1]}; terminal ${went[2]}; Inline ${went[3]}; after another /release ${went[4]}` }, 8 * 60_000)
  await check("the same, then a mode picked in Inline", async () => { const t = await thread("terminal 2"); await t.ask(); await t.command("/plan"); await t.ask(); await t.command("/release"); const there = terminal(t, "acceptEdits"); const told = await t.command("/permissions bypassPermissions"), mode = await t.ask(); await t.command("/release"); const after = await t.ask(); expect(mode === "bypassPermissions" && after === mode, `${mode}, ${after}`); return `terminal ${there}; "${told}"; Inline ${mode}; after another /release ${after}` }, 8 * 60_000)
  await check("the same without plan mode", async () => { const t = await thread("terminal 3"), first = await t.ask(); await t.command("/release"); const there = terminal(t, "acceptEdits"), mode = await t.ask(); return `Inline ${first}; terminal ${there}; Inline ${mode}` }, 8 * 60_000)
  await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
}
if (part === "card") {
  await check("a restart while a plan waits for its answer", async () => {
    const t = await thread("card"); await t.ask(); await t.command("/plan"); const c = await t.plan(), started = Date.now(), r = await pc.run(["bridge", "restart"], { timeout: 150_000 }), took = Math.round((Date.now() - started) / 1000); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000)
    const now = (await t.read()).find((m) => m.id === c.id); let press = "nothing to press"; if (now?.buttons.length) { press = "pressed"; await t.press(now, /^(yes|approve)/i).catch((e) => { press = String(e).slice(0, 200) }); await Bun.sleep(5_000) }
    const since = (await t.answers(c.id - 1)).map((m) => m.text.slice(0, 200)), mode = await t.ask(); say(`  buttons before: ${buttons(c)}, after: ${buttons(now)}, restart took ${took} s; ${press}; said: ${JSON.stringify(since)}`); return `the next message ran in ${mode}`
  }, 8 * 60_000)
  await check("a restart while a plan waits, and the person writes instead", async () => { const t = await thread("card 2"); await t.ask(); await t.command("/plan"); await t.plan(); const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000); const mode = await t.ask(); expect(mode === "plan", `the next message ran in ${mode}`); return mode }, 8 * 60_000)
  await check("/plan after the session has ended", async () => { const t = await thread("closed"); await t.ask(); await t.command("/plan"); await t.ask(); await t.command("/release"); const told = await t.command("/plan"), mode = await t.ask(); return `/plan said "${told}"; the next message ran in ${mode}` }, 5 * 60_000)
  await check("/permissions manual after the session has ended", async () => { const t = await thread("closed 2"); await t.ask(); await t.command("/plan"); await t.ask(); await t.command("/release"); const told = await t.command("/permissions manual"), mode = await t.ask(), wrote = await t.write(); expect(mode === "default", mode); return `it said "${told}"; ${mode}; a command that writes: ${wrote}` }, 5 * 60_000)
  await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
}
/** What a thread did before, and the mode every later message has to run in. */
const plain = "bypassPermissions", kinds: { name: string; mode: string; does: (t: Thread, other: string) => Promise<string> }[] = [
  { name: "never in plan mode", mode: plain, does: async () => "" },
  { name: "/plan", mode: "plan", does: async (t) => t.command("/plan") },
  { name: "/plan, plan turned down", mode: "plan", does: async (t) => { await t.command("/plan"); const c = await t.plan(); await t.press(c, /^(no\b|keep planning)/i); await Bun.sleep(4_000); return buttons(c) } },
  { name: "/plan, then another model", mode: "plan", does: async (t, other) => { await t.command("/plan"); await t.ask(); await t.model(other); return other } },
  { name: "/plan, then acceptEdits picked", mode: "acceptEdits", does: async (t) => { await t.command("/plan"); await t.ask(); return t.command("/permissions acceptEdits") } },
  { name: "/plan, then bypassPermissions picked", mode: plain, does: async (t) => { await t.command("/plan"); await t.ask(); return t.command("/permissions bypassPermissions") } },
  { name: "/plan, let go, then manual picked", mode: "default", does: async (t) => { await t.command("/plan"); await t.ask(); await t.command("/release"); return t.command("/permissions manual") } },
  { name: "manual picked, then /plan", mode: "plan", does: async (t) => { await t.command("/permissions manual"); expect(await t.ask() === "default", "manual didn't take"); return t.command("/plan") } },
]
const threads: Thread[] = [], first: Record<string, string> = {}
let approved: Thread | undefined, open: Thread | undefined, card: Said | undefined
await check("threads: what each did", async () => {
  const other = (await until("the models", async () => { const l = await list(); return l?.options.length ? l : undefined }, 60_000)).options.find((o) => !o.id.includes("default") && /haiku/.test(o.id))!.id
  // All start before anyone picks a mode: a pick is the default for threads that start later.
  for (const k of kinds) { const t = await thread(k.name); first[k.name] = await t.ask(); threads.push(t) }
  approved = await thread("/plan, plan approved"); first[approved.name] = await approved.ask(); open = await thread("/plan, plan not answered yet"); first[open.name] = await open.ask()
  say(`  before: ${JSON.stringify([...new Set(Object.values(first))])}`); expect(Object.values(first).every((m) => m === plain), `a new thread ran in ${JSON.stringify(first)}`)
  for (const [i, k] of kinds.entries()) { const told = await k.does(threads[i]!, other); say(`  ${k.name}: ${told.slice(0, 200)}`) }
  await approved.command("/plan"); const c = await approved.plan(), yes = c.buttons.find((b) => /^(yes|approve)/i.test(b.text))!; await approved.press(c, /^(yes|approve)/i); await Bun.sleep(5_000); say(`  plan approved: ${buttons(c)}, pressed "${yes.text}"; the next message ran in ${await approved.ask()}`)
  return `${threads.length + 2} threads`
}, 20 * 60_000)
/** Every thread once more; what isn't in its mode is listed. */
const round = async (what: string) => {
  const wrong: string[] = []
  for (const [i, t] of threads.entries()) { const mode = await t.ask(), wanted = kinds[i]!.mode; t.modes.push(mode); if (mode !== wanted) wrong.push(`${t.name}: ${mode}, not ${wanted}`) }
  say(`  ${what}: ${threads.map((t) => `${t.name} = ${t.modes.at(-1)}`).join("; ")}`); if (approved) say(`  ${what}: plan approved = ${await approved.ask()}`)
  expect(!wrong.length, wrong.join("; ")); return `${threads.length} of ${threads.length} in their mode`
}
await check("while the sessions are open", () => round("open"), 10 * 60_000)
const planned = () => threads.find((t) => t.name === "/plan")!, never = () => threads.find((t) => t.name === "never in plan mode")!
let writes = ""; await check("a command that writes, in plan mode and outside", async () => { writes = await planned().write(); return `plan mode: ${writes}; never in plan mode: ${await never().write()}` }, 5 * 60_000)
const same = async (what: string) => { const now = await planned().write(); expect(now === writes, `in plan mode a command that writes ${now} ${what}, before: ${writes}`); return now }
if (part !== "idle") {
  await check("after /release", async () => { for (const t of [...threads, approved!]) { await t.command("/release"); expect(!t.alive(), `${t.name}: Claude Code still runs`) } return `${await round("after /release")}; a command that writes: ${await same("after /release")}` }, 15 * 60_000)
  await check("after a restart of the bridge", async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000); return `${await round("after a restart")}; a command that writes: ${await same("after a restart")}` }, 15 * 60_000)
  await check("the second message after it", () => round("second message"), 10 * 60_000)
  await check("Claude Code's process dies in plan mode", async () => { const t = planned(); await t.ask(); const pids = spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes(`=${t.session}`)).map((l) => Number(l.trim().split(/\s+/)[0])); expect(pids.length, "no process"); for (const p of pids) try { process.kill(p, "SIGKILL") } catch {} ; await Bun.sleep(8_000); const mode = await t.ask(); expect(mode === "plan", `ran in ${mode}`); return mode }, 5 * 60_000)
  await check("a restart while a plan waits for its answer", async () => {
    await open!.ask(); await open!.command("/plan"); const c = await open!.plan(); const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000)
    const now = (await open!.read()).find((m) => m.id === c.id), after = (await open!.answers(c.id)).map((m) => m.text.slice(0, 160)); let press = "nothing to press"; if (now?.buttons.length) { await open!.press(now, /^(yes|approve)/i).catch((e) => { press = String(e).slice(0, 160) }); press = press === "nothing to press" ? "pressed" : press; await Bun.sleep(4_000) }
    const mode = await open!.ask(); say(`  the plan's buttons before: ${buttons(c)}, after: ${buttons(now)}; said since: ${JSON.stringify(after)}; ${press}`); expect(mode === "plan", `the next message ran in ${mode}`); return mode
  }, 6 * 60_000)
}
if (part !== "quick") {
  await check(`${minutes} minutes without messages`, async () => {
    await open!.ask(); await open!.command("/plan"); card = await open!.plan(); await round("before the wait"); const all = [...threads, approved!, open!]; expect(all.every((t) => t.alive()), `not running before the wait: ${all.filter((t) => !t.alive()).map((t) => t.name)}`)
    const from = Date.now(); let gone = 0
    while (Date.now() - from < minutes * 60_000) { await Bun.sleep(20_000); const left = all.filter((t) => t.alive()); if (!gone && left.length <= 1) { gone = Date.now(); say(`  the bridge let ${all.length - left.length} of ${all.length} sessions go within ${Math.round((gone - from) / 60_000 * 10) / 10} minutes; still running: ${left.map((t) => t.name)}`) } }
    const left = all.filter((t) => t.alive()).map((t) => t.name); expect(!left.some((l) => l !== open!.name), `still running, so nothing was tried: ${left}`); return `let go: ${all.length - left.length}; still running: ${left.join(", ") || "none"}`
  }, (minutes + 15) * 60_000)
  await check("after the wait", async () => `${await round("after the wait")}; a command that writes: ${await same("after the wait")}`, 15 * 60_000)
  await check("a plan that waited for its answer all that time", async () => { const now = (await open!.read()).find((m) => m.id === card!.id)!; expect(now.buttons.length, "its buttons are gone"); const id = Math.max(...(await open!.read()).map((m) => m.id)); await open!.press(now, /^(yes|approve)/i); await Bun.sleep(5_000); const said = (await open!.answers(card!.id - 1)).map((m) => m.text.slice(0, 120)); const mode = await open!.ask(); return `approved after the wait; said ${JSON.stringify(said)}; the next message ran in ${mode} (${id})` }, 5 * 60_000)
}
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
