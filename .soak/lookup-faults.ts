// The bridge asks Inline several things before it takes a new thread's first message. Each of these calls fails in turn, one time or three, in every way a call can fail. Is the message still answered exactly once?
// Needs the server copy with src/soakCount.ts. SOAK_METHODS, SOAK_FAULTS, SOAK_TIMES and SOAK_CHATS narrow it down.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts")), counts = process.env.SOAK_SERVER_COUNT!, armed = process.env.SOAK_SERVER_FAULTS!, wait = Number(process.env.SOAK_WAIT ?? 50_000)
const list = (name: string, all: string) => (process.env[name] ?? all).split(",")
const methods = list("SOAK_METHODS", "GET_CHAT,GET_USERS,GET_AGENT_PARTICIPATIONS,GET_AGENT_SESSION,CONNECT_AGENT_SESSION,GET_UPDATES,GET_MESSAGES,SEND_COMPOSE_ACTION,UPDATE_AGENT_SESSION_STATE,SEND_MESSAGE,EDIT_MESSAGE,DELETE_MESSAGES")
const faults = list("SOAK_FAULTS", "refuse,error,cut,answerlost"), times = list("SOAK_TIMES", "1,3").map(Number), places = list("SOAK_CHATS", "thread,group") as ("thread" | "group")[]
writeFileSync(armed, "{}"); await up()
const account = await signIn("owner-f@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("f"); let bot: any, n = 0
const bridgeLog = () => { const a = join(pc.root, "data/bridge/accounts"), f = join(a, readdirSync(a)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8").split("\n") : [] }
const fired = (id: string) => existsSync(counts) ? readFileSync(counts, "utf8").split("\n").filter((l) => l.includes(`"fault"`) && l.includes(`"${id}"`)).length : 0
await check("sign in and set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", process.env.SOAK_AGENT ?? "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes(process.env.SOAK_AGENT ?? "claude")); expect(bot, "no bot"); return (await pc.run(["--version"])).out.trim()
})
const table: Record<string, number> = {}, tally = (k: string) => { table[k] = (table[k] ?? 0) + 1 }, dm = new Talk(owner, { userId: bot.id }, bot.id)
await check("each lookup fails in turn", async () => {
  for (const place of places) for (const method of methods) { let reached = true; for (const fault of faults) for (const many of times) {
    if (!reached) continue // this kind of chat never makes that call
    const word = `f${++n}x0q`, id = `case-${n}`
    const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `f ${n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot.id) }], ...(place === "thread" ? { agentContext: { botUserId: BigInt(bot.id), skills: [] } } : {}) } })
    await Bun.sleep(700)
    const t = new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot.id), from = bridgeLog().length
    writeFileSync(armed, JSON.stringify({ id, method, fault, times: many })); const sent = await t.say(place === "group" ? `@${bot.username}\n@text ${word}` : `@text ${word}`), at = Date.now()
    try { await t.answer(sent, new RegExp(word), wait, 0) } catch {}
    const seconds = Math.round((Date.now() - at) / 100) / 10; await Bun.sleep(1_500); const hits = fired(id); writeFileSync(armed, "{}")
    if (!hits) { if (fault === faults[0] && many === times[0]) { reached = false; say(`  ${place}, ${method}: not called`) } continue }
    const isAnswer = (m: { text: string }) => m.text.includes(word) && !/could not|can't/i.test(m.text), beside = (xs: { text: string }[]) => xs.filter((m) => !isAnswer(m)).map((m) => m.text.slice(0, 150))
    const all = await t.answers(sent), good = all.filter(isAnswer).length; let rest = beside(all), first = rest, gone = ""
    // Does an old progress line beside the answer go away by itself?
    if (good === 1 && rest.length) { const t0 = Date.now(); while (rest.length && Date.now() - t0 < 60_000) { await Bun.sleep(1_000); rest = beside(await t.answers(sent)) } if (!rest.length) gone = `${Math.round((Date.now() - at) / 1000 - seconds)} s after the answer` }
    const verdict = good === 1 ? (rest.length ? "answered, something left beside it" : "answered") : good ? "ANSWERED TWICE" : rest.length ? "LOST, the chat says something" : "LOST, nothing in the chat"
    if (gone) { tally(`${place}: answered, an old line beside it went away by itself`); say(`  ${place}, ${method} ${fault} x${many}: answered, the old line went away ${gone} ${JSON.stringify(first)}`) } else tally(`${place}: ${verdict}`)
    if (good !== 1 || rest.length || seconds > 10) say(`  ${place}, ${method} ${fault} x${many} (hit ${hits}): ${verdict} after ${seconds} s${rest.length ? " " + JSON.stringify(rest) : ""}`)
    if (good !== 1) for (const l of bridgeLog().slice(from).filter((l) => /WARN|ERROR/.test(l) && !/LiveConflict|run state/.test(l)).slice(0, 4)) say(`      ${l.slice(1, 260)}`)
    // The next case starts with a bridge that answers again.
    const w = `d${n}x1q`, d = await dm.say(`@text ${w}`); try { await dm.answer(d, new RegExp(w), 90_000, 0) } catch { tally("the direct chat stayed silent for 90 s after a case"); say(`  after case ${n} the direct chat stayed silent for 90 s`) }
  } }
}, 3 * 3_600_000)
for (const [k, v] of Object.entries(table)) say(`= ${k}: ${v}`)
await pc.off(); const failed = finish(); await down(); process.exit(failed || Object.keys(table).some((k) => /LOST|TWICE/.test(k)) ? 1 : 0)
