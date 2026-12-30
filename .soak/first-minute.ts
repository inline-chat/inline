// A new person runs `inline setup claude` and writes to the bot at once. From when on is a message answered by itself, and what does the person see until then?
// Everyone is new: own account, own computer, first bot. SOAK_CASES picks groups; SOAK_DELAY is the network's delay one way in ms.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { databaseUrl, down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
/** when: "seen" = ms after the bot shows up in the person's app; "done" = ms after setup ended. flap/for: from the bridge's start the connection breaks every `flap` ms for `for` ms; flap 0 = no network at all in that time. */
/** phone: how far that person's phone clock is off, in seconds. A wrong computer clock: SOAK_SERVER_CLOCK=-480 sets the test server's clock back, which makes everyone's computer eight minutes fast to it. */
type Case = { group: string; when: "seen" | "done"; ms: number; flap?: number; for?: number; phone?: number }
const all: Case[] = [
  ...[0, 500, 1_000, 2_000, 3_000, 5_000].map((ms) => ({ group: "stable", when: "seen" as const, ms })),
  ...[0, 0, 500, 2_000].map((ms) => ({ group: "stable", when: "done" as const, ms })),
  { group: "clock", when: "seen", ms: 1_000, phone: -100 },
  ...[[0, 5_000], [0, 20_000], [0, 60_000], [0, 100_000]].map(([flap, time]) => ({ group: "outage", when: "seen" as const, ms: 1_000, flap: flap!, for: time! })),
  ...[[500, 20_000], [1_000, 20_000], [1_500, 20_000], [2_000, 30_000], [3_000, 30_000], [1_000, 60_000], [2_000, 60_000], [3_000, 60_000]].map(([flap, time]) => ({ group: "stutter", when: "seen" as const, ms: 1_000, flap: flap!, for: time! })),
]
const groups = (process.env.SOAK_CASES ?? "stable,outage,stutter").split(","), only = process.env.SOAK_CASE_NO?.split(",").map(Number), cases = all.filter((c) => groups.includes(c.group)).filter((_, i) => !only || only.includes(i)), limit = Number(process.env.SOAK_LIMIT ?? 900_000)
await up()
const signedIn = new Set<object>(), people: { c: Case; email: string; owner: any; pc: Computer }[] = []
/** The server lets five sign-ins through per address in ten minutes, and here everyone has the same address. */
const room = async () => { await using sql = new Bun.SQL(databaseUrl); await sql`delete from inline_protocol_auth_challenges where consumed_at is not null` }
await check(`${cases.length} new people sign in`, async () => {
  for (const [i, c] of cases.entries()) { const a = await signIn(`new-${i}@example.test`); people.push({ c, email: a.email, owner: await Actor.connect(a.token, a.userId), pc: await Computer.create(`n${i}`) }); await Bun.sleep(1_500) }
  await Bun.sleep(45_000); for (const p of people) for (let n = 1; ; n++) { try { await room(); await p.pc.login(p.email); signedIn.add(p); await Bun.sleep(4_000); break } catch (e) { if (n > 6 || !/rate limited/i.test(String(e))) throw e; await Bun.sleep(30_000) } }
}, 1_800_000)
const results: { c: Case; line: string; alone: boolean }[] = [], ms = (n: number) => `${Math.round(n / 100) / 10} s`
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => typeof x === "bigint" ? Number(x) : x instanceof Uint8Array ? 0 : x))
/** The "hi" as an app sends it: with the phone's own time, here `off` seconds from the real one. */
const late = async (dm: Talk, owner: any, bot: number, off: number) => {
  await owner.client.invokeUncheckedRaw(Method.SEND_MESSAGE, { oneofKind: "sendMessage", sendMessage: { peerId: { type: { oneofKind: "user", user: { userId: BigInt(bot) } } }, message: "@text first1x0q", randomId: BigInt(Date.now()) * 1000n, temporarySendDate: BigInt(Math.floor(Date.now() / 1000) + off) } })
  const m = (await dm.read()).findLast((x) => x.from !== bot && x.text.includes("first1x0q"))!; say(`  sent with a date ${Math.round(Number(m.raw.date) - Date.now() / 1000)} s from now`); return m.id
}
const one = async (p: (typeof people)[number]) => {
  const { c, owner, pc } = p, account = () => { try { const v = JSON.parse(readFileSync(join(pc.root, "data/bridge", readdirSync(join(pc.root, "data/bridge")).includes("accounts") ? `accounts/${owner.userId}` : "", "config.json"), "utf8")); return v.providers?.[0] } catch { return undefined } }
  const began = Date.now(), at: Record<string, number> = {}, mark = (k: string) => { at[k] ??= Date.now() - began }
  let out = "", ran: any; const setup = pc.run(["setup", "claude", "--folder", join(pc.root, "project")], { timeout: 400_000 }).then((r) => { mark("done"); ran = r; out = r.out + r.err })
  let watching = true, stable = 0, from: number | undefined
  const files = (async () => { while (watching) { const a = account(); if (a) { mark("stamp"); from ??= Number(a.acceptMessagesAfter); if (a.initialCursorSeeded) mark("ready") } await Bun.sleep(40) } })()
  const network = (async () => {
    if (c.flap === undefined) return; while (!existsSync(join(pc.root, "launchd")) || !readdirSync(join(pc.root, "launchd")).some((f) => f.endsWith(".child"))) await Bun.sleep(30)
    mark("bridge started"); const until = Date.now() + c.for!
    if (!c.flap) { pc.network.mode = "refuse"; pc.network.cut(); await Bun.sleep(c.for!); pc.network.mode = "up" } else while (Date.now() < until) { await Bun.sleep(c.flap); pc.network.cut() }
    mark("network stable"); stable = Date.now()
  })()
  let bot = 0; while (!bot && Date.now() - began < 60_000) { const r = plain(await owner.client.invokeUncheckedRaw(Method.GET_CHATS, { oneofKind: "getChats", getChats: {} })).getChats; bot = r.users?.find((u: any) => u.bot && r.chats?.some((x: any) => x.peerId?.type?.user?.userId === u.id))?.id ?? 0; if (!bot) await Bun.sleep(200) }
  mark("seen"); if (!bot) { watching = false; const running = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,etime=,stat=,args="]).stdout.toString().split("\n").filter((l) => l.includes(pc.root) || / setup claude /.test(l)).map((l) => l.replaceAll(pc.root, "~").trim().slice(0, 160)); await Promise.race([setup, Bun.sleep(150_000)])
    const line = `no bot after 60 s; running then: ${JSON.stringify(running)}; setup ${ran ? `ended ${ran.code ?? ran.signal} after ${ms(at.done!)}` : "still running after 210 s"}: ${out.replace(/\s+/g, " ").slice(-900)}`; results.push({ c, line, alone: false }); say(`  ${line}`); return }
  if (c.when === "done") await setup; await Bun.sleep(c.ms)
  const dm = new Talk(owner, { userId: bot }, bot), first = c.phone ? await late(dm, owner, bot, c.phone) : await dm.say("@text first1x0q"); mark("said"); const words = ["first1x0q"]; let gave = "", silentAt = "", id = first
  const has = async () => { const m = await dm.answers(first); return words.filter((w) => m.some((x) => x.text.includes(w))) }
  const wait = async (time: number) => { const end = Date.now() + time; while (Date.now() < end) { if ((await has().catch(() => [])).length) return true; await Bun.sleep(300) } return false }
  // Alone first, until SOAK_SILENT s (80: two rounds of the server's repair) after setup ended and the network was fine; then the person writes again every 20 s.
  let ok = false; for (;;) { ok = await wait(2_000); if (ok) break; if (at.done !== undefined && (c.flap === undefined || stable) && Date.now() - began - Math.max(at.done, at["network stable"] ?? 0) > Number(process.env.SOAK_SILENT ?? 80) * 1000) break; if (Date.now() - began > limit) break }
  if (ok) mark("answered"); const alone = ok
  const shown = (await dm.read().catch(() => [])).filter((m) => m.from === bot).map((m) => m.text.slice(0, 120))
  for (let n = 2; !ok && Date.now() - began < limit; n++) { const w = `again${n}x0q`; words.push(w); await dm.say(`@text ${w}`); ok = await wait(20_000) } if (ok) mark("answered")
  await Bun.sleep(3_000); const found = await has(); await setup; await network; watching = false; await files
  const log = (() => { try { const f = join(pc.root, "data/bridge/accounts", String(owner.userId), "logs/bridge.error.log"); return readFileSync(f, "utf8").split("\n") } catch { return [] } })()
  const waits = log.flatMap((l) => /reconnecting in ([^:]*?) without[^:]*: (.*)/.exec(l)?.slice(1, 3).join(": ").slice(0, 60) ?? /retrying in ([^:]*)/.exec(l)?.[1]?.concat(" (owner)") ?? [])
  const net = c.flap === undefined ? "stable network" : c.flap ? `network breaks every ${c.flap / 1000} s for ${c.for! / 1000} s` : `no network for ${c.for! / 1000} s`
  const clocks = `${process.env.SOAK_SERVER_CLOCK ? `computer's clock ${-Number(process.env.SOAK_SERVER_CLOCK)} s ahead of the server's, ` : ""}${c.phone ? `phone's ${c.phone} s off, ` : ""}`, start = from === undefined || Number.isNaN(from) ? "no saved start time" : `saved start time ${Math.round(from - began / 1000) - Number(process.env.SOAK_SERVER_CLOCK ?? 0)} s from setup's real start by the server's clock`
  const line = `${clocks}${net}, "hi" ${c.ms / 1000} s after ${c.when === "seen" ? "the bot appears" : "setup ended"}: ${alone ? "ANSWERED BY ITSELF" : ok ? `silent until written again (${words.length - 1} times), first one ${found.includes("first1x0q") ? "answered then" : "never answered"}` : "NEVER ANSWERED"}; ${Object.entries(at).sort((a, b) => a[1] - b[1]).map(([k, v]) => `${k} ${ms(v)}`).join(", ")}; from "hi" to the answer ${at.answered === undefined ? "none" : ms(at.answered - at.said!)}; waits ${waits.join(" | ") || "none"}; refusals ${log.filter((l) => /retry after|RateLimit|rate limit/i.test(l)).length}; ${start}; setup ended ${ran.code}`
  results.push({ c, line, alone }); say(`  ${line}`); if (shown.length) say(`      the bot had said: ${JSON.stringify(shown)}`)
  say(`      the terminal's last lines: ${JSON.stringify(out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").filter((l) => l.trim()).slice(-5).map((l) => l.trim().slice(0, 160)))}`)
  await pc.off()
}
await check("set up and write", async () => { const width = Number(process.env.SOAK_WIDTH ?? 2), rest = people.filter((p) => signedIn.has(p)); await Promise.all(Array.from({ length: width }, async (_, k) => { await Bun.sleep(k * 5_000); for (let p; (p = rest.shift());) { try { await one(p) } catch (e) { say(`  FAILED ${JSON.stringify(p.c)}: ${String(e).slice(0, 300)}`) } } })); const alone = results.filter((r) => r.alone).length, text = `${alone} of ${cases.length} answered by itself, ${cases.length - results.length} never took part`; expect(alone === cases.length, text); return text }, 3 * 3_600_000)
const failed = finish(); await down(); process.exit(failed ? 1 : 0)
