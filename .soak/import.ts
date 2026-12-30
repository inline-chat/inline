// Opening a Claude Code or Codex session from this computer in Inline (/sessions, or its id pasted into the direct chat).
// Sessions are made with the real agent and the stand-in model. Is the whole conversation there once, in order, does it go on,
// and is there still one thread when the connection drops or the bridge is killed while it opens?
import { Database } from "bun:sqlite"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, query, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const kind = process.env.SOAK_AGENT ?? "claude", rounds = Number(process.env.SOAK_ROUNDS ?? 12)
await up()
const account = await signIn("owner-i@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("i")
const project = join(pc.root, "project"), config = join(pc.env.HOME!, kind === "claude" ? ".claude" : ".codex")
let bot = 0, dm!: Talk, n = 0
const word = (k: string) => `${k}${++n}x0q`
const files = (d: string): string[] => existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]) : []
const fileOf = (id: string) => files(join(config, kind === "claude" ? "projects" : "sessions")).find((f) => f.endsWith(".jsonl") && f.includes(id))
/** The agent in the terminal: one turn, in a new session or in `id`. */
const turn = (text: string, id?: string) => new Promise<string>((done, failed) => {
  const args = kind === "claude" ? ["-p", text, "--output-format", "json", ...(id ? ["--resume", id] : [])] : ["exec", ...(id ? ["resume", id] : []), "--json", "--skip-git-repo-check", text]
  const env: Record<string, string> = { ...pc.env, CLAUDE_CONFIG_DIR: join(pc.env.HOME!, ".claude"), CODEX_HOME: join(pc.env.HOME!, ".codex") }
  const child = spawn(kind, args, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] }); let out = "", err = ""
  child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d)); const timer = setTimeout(() => child.kill("SIGKILL"), 60_000)
  child.on("close", (code) => { clearTimeout(timer); const got = kind === "claude" ? out.match(/"session_id":"([^"]+)"/)?.[1] : out.match(/"thread_id":"([^"]+)"/)?.[1] ?? id; if (code !== 0 || !got) failed(new Error(`${kind} ended ${code}: ${(err || out).slice(-500)}`)); else done(got) })
})
/** The list leaves out scripted sessions, so this one is marked as made in the terminal. */
const asTyped = (id: string) => { const f = fileOf(id); if (!f) throw new Error(`no file for ${id}`); writeFileSync(f, readFileSync(f, "utf8").replaceAll('"entrypoint":"sdk-cli"', '"entrypoint":"cli"').replace('"source":"exec"', '"source":"cli"'))
  if (kind === "codex") for (const d of files(config).filter((x) => /state_\d+\.sqlite$/.test(x))) { const db = new Database(d); db.run("pragma busy_timeout = 5000"); db.run("update threads set source = 'cli', has_user_event = 1 where id = ?", [id]); db.close() } }
type Made = { id: string; words: string[]; name: string }
const make = async (turns: number, big = 0): Promise<Made> => {
  const name = word("name"), words: string[] = []; let id: string | undefined
  for (let i = 0; i < turns; i++) { const w = word("t"); words.push(w); id = await turn(`${i ? "" : `${name}\n`}@text answer ${w}${big && i === 1 ? `\n@big ${big}` : ""}`, id) }
  asTyped(id!); return { id: id!, words, name }
}
const linked = (raw: unknown) => Number(JSON.stringify(raw).match(/chat\?id=(\d+)/)?.[1] ?? 0)
const threadsNamed = (name: string) => query(`select id from chats where title ilike '%${name}%'`).map((r) => Number(r[0]))
/** Everything in the thread, oldest first, and what's wrong with it. */
const wrong = async (chat: number, made: Made) => {
  const all = await new Talk(owner, { chatId: chat }, bot).read(100), faults: string[] = []; let last = 0
  for (const w of made.words) {
    const asked = all.filter((m) => m.from === owner.userId && m.text.includes(w)), told = all.filter((m) => m.from === bot && m.text.includes(w))
    if (asked.length !== 1) faults.push(`question ${w} ${asked.length}×`)
    if (told.length !== 1 && !(made.words.indexOf(w) === 1 && big)) faults.push(`answer ${w} ${told.length}×`)
    if (asked[0] && asked[0].id < last) faults.push(`${w} out of order`); last = asked[0]?.id ?? last
  }
  return faults
}
let big = 0
const settled = async (chat: number, made: Made, ms: number) => { let faults: string[] = []; const end = Date.now() + ms; do { faults = await wrong(chat, made); if (!faults.length) return faults; await Bun.sleep(1_500) } while (Date.now() < end); return faults }
/** Opens a session by its id, as someone pastes it. */
const paste = (made: Made) => dm.say(kind === "claude" ? `claude --resume ${made.id}` : `codex resume ${made.id}`)
const goesOn = async (chat: number, made: Made) => {
  const talk = new Talk(owner, { chatId: chat }, bot), w = word("on"), sent = await talk.say(`@text ${w}`); await talk.answer(sent, new RegExp(w), 90_000)
  const log = readFileSync(join(home, "model.jsonl"), "utf8").trim().split("\n"), asked = log.filter((l) => l.includes(w)).at(-1) ?? ""; let turns = 0; try { turns = JSON.parse(asked).turns ?? 0 } catch {}
  await Bun.sleep(1_500); const count = (await talk.answers(sent)).filter((m) => m.text.includes(w)).length; expect(count === 1, `answered ${count} times`); expect(turns === 0 || turns >= made.words.length, `the model saw only ${turns} earlier messages`); return turns
}
/** SOAK_BACK: the computer starts on an older version, opens its sessions on the newest alpha, goes back, and updates again. */
const back = process.env.SOAK_BACK === "1"; let old = "", now = ""
const version = async () => (await pc.run(["--version"])).out.trim().replace("inline ", "")
const activation = () => { const d = join(pc.root, "data/bridge/accounts"); return join(d, readdirSync(d)[0]!, "activation.json") }
const active = () => JSON.parse(readFileSync(activation(), "utf8")).current?.version
const runs = async (v: string) => { await until(`the bridge on ${v}`, async () => active() === v && (await pc.json(["bridge", "status"]))[0].healthy, 200_000, 2_000); const w = word("run"); await dm.answer(await dm.say(`@text ${w}`), new RegExp(w), 120_000) }
const update = async () => { const r = await pc.run(["update", "--channel", "alpha", "--json"], { timeout: 240_000 }); expect(r.code === 0, `update ended ${r.code ?? r.signal}: ${(r.err || r.out).slice(0, 400)}`); now = await version(); await runs(now) }
const pid = () => Number(spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").find((l) => l.includes(`${pc.root}/`) && / bridge run /.test(l))?.trim().split(/\s+/)[0] ?? 0)

await check("sign in, set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", project, "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes(kind)).id; dm = new Talk(owner, { userId: bot }, bot); const w = word("s"); await dm.answer(await dm.say(`@text ${w}`), new RegExp(w), 90_000); return (await pc.run(["--version"])).out.trim()
})
let first!: Made, chat = 0; const made: Made[] = []
if (back) await check("update to the newest alpha", async () => { old = await version(); await update(); expect(now !== old, `still ${now}`); return `${old} → ${now}` }, 600_000)
await check("ten sessions in the terminal", async () => { for (let i = 0; i < 9; i++) made.push(await make(1)); first = await make(4); made.push(first); return `${made.length} sessions` }, 600_000)
await check("/sessions lists them, a page at a time", async () => {
  const sent = await dm.say("/sessions"), all = await dm.answer(sent, (m) => m.buttons.length > 0, 60_000), card = all.find((m) => m.buttons.length)!, names = (c: typeof card) => made.filter((x) => JSON.stringify(c.raw).includes(x.name)).length
  const page1 = names(card); await dm.press(card, /more/i); await Bun.sleep(4_000); const next = (await dm.read()).find((m) => m.id === card.id)!; return `${page1} on the first page, ${names(next)} after "${card.buttons.at(-1)?.text}", buttons ${card.buttons.length} then ${next.buttons.length}`
})
await check("a tap opens a session, with its whole conversation", async () => {
  const sent = await dm.say(`/sessions ${first.name}`), all = await dm.answer(sent, (m) => m.buttons.length > 0, 60_000), card = all.find((m) => m.buttons.length)!
  await dm.press(card, new RegExp(first.name)); const from = Date.now(); const said = await dm.answer(card.id, (m) => /Opened|Couldn't/.test(m.text), 90_000); const told = said.find((m) => /Opened|Couldn't/.test(m.text))!; const took = Math.round((Date.now() - from) / 100) / 10
  expect(/Opened/.test(told.text), told.text); chat = linked(told.raw) || threadsNamed(first.name)[0]!; expect(chat, `no thread in ${JSON.stringify(told.raw).slice(0, 600)}`)
  const faults = await settled(chat, first, 20_000); expect(!faults.length, faults.join(", ")); return `${took} s, ${first.words.length} turns, "${told.text}"`
})
await check("it goes on there, with everything said before", async () => `${await goesOn(chat, first)} earlier messages reached the model`)
await check("opening it again says where it is", async () => { const sent = await paste(first), all = await dm.answer(sent, /already has|Opened|Couldn't/, 60_000); const t = threadsNamed(first.name); expect(t.length === 1, `${t.length} threads`); chat ||= t[0]!; return all.at(-1)!.text })
await check("a turn in the terminal shows up in the thread once", async () => {
  await Bun.sleep(kind === "codex" ? 75_000 : 5_000); const w = word("term"); await turn(`@text answer ${w}`, first.id); first.words.push(w); const from = Date.now(), faults = await settled(chat, first, 150_000); expect(!faults.length, faults.join(", "))
  const seconds = Math.round((Date.now() - from) / 1000); await goesOn(chat, first); const after = await wrong(chat, first); expect(!after.length, after.join(", ")); return `after ${seconds} s, and the agent goes on from it`
}, 400_000)
await check("a long session", async () => { const long = await make(25); const sent = await paste(long); const told = (await dm.answer(sent, /Opened|Couldn't/, 120_000)).find((m) => /Opened|Couldn't/.test(m.text))!; const c = linked(told.raw) || threadsNamed(long.name)[0]!; const faults = await settled(c, long, 60_000); expect(!faults.length, faults.slice(0, 8).join(", ")); return `25 turns, "${told.text}"` }, 600_000)

if (back) {
  const never = await make(3)
  await check("go back to the older version", async () => { const r = await pc.run(["bridge", "rollback", "--json"], { timeout: 120_000 }); expect(r.code === 0, `${r.code}: ${(r.err || r.out).slice(0, 400)}`); await runs(old); return `the bridge runs ${active()}` }, 600_000)
  await check("the thread opened on the newer version goes on there", async () => { const before = await wrong(chat, first); const turns = await goesOn(chat, first); const after = await wrong(chat, first); expect(!after.length, `before: ${before.join(", ") || "whole"}; after: ${after.join(", ")}`); return `${turns} earlier messages reached the model` }, 300_000)
  await check("a turn in the terminal shows up there", async () => {
    await Bun.sleep(kind === "codex" ? 75_000 : 5_000); const w = word("term"); await turn(`@text answer ${w}`, first.id); first.words.push(w); const from = Date.now(), faults = await settled(chat, first, 150_000); expect(!faults.length, faults.join(", ")); return `after ${Math.round((Date.now() - from) / 1000)} s`
  }, 400_000)
  await check("opening the same session again, and another one", async () => {
    const again = (await dm.answer(await paste(first), /already has|Opened|Couldn't/, 90_000)).at(-1)!.text, t = threadsNamed(first.name); const other = (await dm.answer(await paste(never), /Opened|Couldn't/, 120_000)).find((m) => /Opened|Couldn't/.test(m.text))!, c = linked(other.raw) || threadsNamed(never.name)[0] || 0
    const faults = c ? await settled(c, never, 40_000) : ["no thread"]; say(`  again: ${again}; ${t.length} thread(s); another: ${other.text}; ${faults.join(", ") || "whole"}`); expect(t.length === 1, `${t.length} threads for the first session`); return `"${again}", another: ${faults.length ? faults.slice(0, 4).join(", ") : "whole"}`
  }, 400_000)
  await check("update again: both threads are as they were and go on", async () => {
    const was = await wrong(chat, first)
    // A version someone went back from isn't offered to them again; they return with the next one. Forgetting that here stands in for it.
    await pc.run(["bridge", "stop", "--json"], { timeout: 90_000 }); await Bun.sleep(3_000); const f = activation(); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), rejected: [] })); await pc.run(["bridge", "start", "--json"], { timeout: 90_000 }); await runs(old); await update(); const c = threadsNamed(never.name)[0]!; const said = [`first: ${(await settled(chat, first, 30_000)).join(", ") || "whole"} (on the older version ${was.join(", ") || "whole"})`, `another: ${c ? (await settled(c, never, 30_000)).join(", ") || "whole" : "no thread"}`]
    const turns = [await goesOn(chat, first), ...(c ? [await goesOn(c, never)] : [])]; say(`  ${said.join("; ")}`); expect(!(await wrong(chat, first)).length, said[0]!); expect(threadsNamed(first.name).length === 1, "a second thread"); return `${active()}; ${said.join("; ")}; ${turns.join(" and ")} earlier messages`
  }, 700_000)
}
const table: Record<string, number> = {}, bad: string[] = []
const disturb = async (name: string, how: (made: Made) => Promise<void>) => {
  const m = await make(3), from = Date.now(); await how(m); let threads: number[] = [], faults = ["no thread"]; const end = Date.now() + 90_000
  while (Date.now() < end) { threads = threadsNamed(m.name); if (threads.length) { faults = await wrong(threads[0]!, m).catch((e) => [String(e.message).slice(0, 80)]); if (!faults.length) break } else if ((await dm.answers(sentAt).catch(() => [])).some((x) => /Couldn't|Send it again|Try again/.test(x.text))) break; await Bun.sleep(1_500) }
  const seconds = Math.round((Date.now() - from) / 1000), told = (await dm.answers(sentAt).catch(() => [])).map((x) => x.text.slice(0, 160)); await Bun.sleep(3_000); threads = threadsNamed(m.name); let verdict = !threads.length ? told.some((t) => /Couldn't|again/.test(t)) ? "not opened, and the chat says so" : "NOT OPENED, NOTHING SAID" : threads.length > 1 ? `${threads.length} THREADS` : faults.length ? "INCOMPLETE" : "open and whole"
  if (/chat says so|INCOMPLETE/.test(verdict) || threads.length > 1) { // the person tries again
    const again = await paste(m); await dm.answer(again, /Opened|already has|Couldn't/, 60_000).catch(() => []); const t2 = threadsNamed(m.name); let f2 = ["no thread"]; for (const c of t2.toReversed()) { f2 = await settled(c, m, 15_000); if (!f2.length) break }; verdict += `; after trying again: ${f2.length ? `INCOMPLETE (${f2.slice(0, 3).join(", ")})` : "whole"}${t2.length > 1 ? `, BESIDE ${t2.length - 1} EMPTY THREAD` : ""}`
  }
  if (!/^open and whole$/.test(verdict)) bad.push(`${name}: ${verdict}`); table[verdict] = (table[verdict] ?? 0) + 1
  const t = threads[0]; let on = ""; if (t && !faults.length) on = await goesOn(t, m).then((x) => `goes on (${x})`).catch((e) => { bad.push(`${name}: does not go on: ${e.message}`); return `DOES NOT GO ON: ${String(e.message).slice(0, 160)}` })
  say(`  ${name}: ${verdict} after ${seconds} s; ${on}; said ${JSON.stringify(told)}`)
}
let sentAt = 0
if (!back) await check("the connection drops while a session opens", async () => {
  for (let i = 0; i < rounds; i++) { const piece = 1 + i; await disturb(`dropped at piece ${piece} after the message`, async (m) => { pc.network.down = 0; pc.network.cutAt = piece; sentAt = await paste(m) }); pc.network.cutAt = 0 }
  const r = JSON.stringify(table); expect(!Object.keys(table).some((k) => /THREADS|INCOMPLETE|NOTHING SAID/.test(k)), `${r}; ${bad.slice(0, 6).join(" | ")}`); return r
}, 3_000_000)
for (const k of Object.keys(table)) delete table[k]
if (!back) await check("the bridge is killed while a session opens", async () => {
  for (let i = 0; i < Math.ceil(rounds / 2); i++) { const ms = 60 + i * 90; await disturb(`killed ${ms} ms after the message`, async (m) => { const before = pid(); expect(before, "no bridge"); sentAt = await paste(m); await Bun.sleep(ms); process.kill(before, "SIGKILL"); await until("a new bridge", () => pid() > 0 && pid() !== before, 60_000) }) }
  const r = JSON.stringify(table); expect(!Object.keys(table).some((k) => /THREADS|INCOMPLETE|NOTHING SAID/.test(k)), `${r}; ${bad.slice(-6).join(" | ")}`); return r
}, 3_000_000)
if (bad.length) say(`not plain: ${bad.join(" | ")}`)
const failed = finish(); await pc.off(); await down(); process.exit(failed ? 1 : 0)
