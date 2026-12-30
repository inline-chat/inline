// A person updates while their agent is working. SOAK_TO = the channel they update from (alpha), SOAK_NEW = the version that has to arrive.
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish } from "./check.ts"
import { down, home, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const kind = process.env.SOAK_AGENT ?? "claude", account = await signIn("owner-u@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("u")
const to = process.env.SOAK_TO || "alpha", wanted = process.env.SOAK_NEW
let dm!: Talk, stable = "", alpha = ""
const mark = () => Math.random().toString(36).slice(2, 8).toUpperCase(), count = (a: { text: string }[], t: string) => a.reduce((n, m) => n + m.text.split(t).length - 1, 0)
const fine = async (ms = 60_000) => { const m = mark(), id = await dm.say(`@text fine ${m}`), a = await dm.answer(id, new RegExp(m), ms); expect(count(a, m) === 1, `answered ${count(a, m)} times`) }
const turns = () => readFileSync(join(home, "model.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.tools > 0).at(-1)?.turns ?? 0
const activation = () => { const d = join(pc.root, "data/bridge/accounts"); return JSON.parse(readFileSync(join(d, readdirSync(d)[0]!, "activation.json"), "utf8")) }
const status = async () => (await pc.json(["bridge", "status"]))[0]
await check("sign in and set up on the version before", async () => {
  stable = (await pc.run(["--version"])).out.trim(); await Bun.sleep(61_000); await pc.login(account.email); const reg = await pc.run(["update", "config", "--register", "--json"]); expect(reg.code === 0, reg.err)
  const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); const s = await status(); const bot = (await pc.json(["bots", "list"])).bots[0].id; dm = new Talk(owner, { userId: bot }, bot); await fine(); await fine(); return `${stable}; ${s.detail}`
})
await check("update while the agent is writing: the answer still arrives whole", async () => {
  const id = await dm.say("@slow 300"); await Bun.sleep(4_000); const r = await pc.run(["update", "--channel", to, "--json"], { timeout: 240_000 }); expect(r.code === 0, `update ended ${r.code ?? r.signal}: ${r.err || r.out}`)
  alpha = (await pc.run(["--version"])).out.trim(); expect(alpha !== stable && (wanted ? alpha === `inline ${wanted}` : /alpha/.test(alpha)), `${stable} → ${alpha}, wanted ${wanted ?? "an alpha"}`); const a = await dm.answer(id, /w300/, 90_000); expect(count(a, "w300") === 1 && count(a, "w1 ") === 1, `w1 ${count(a, "w1 ")}×, w300 ${count(a, "w300")}×`); return `${stable} → ${alpha}`
})
await check("the bridge moves to the new version by itself", async () => { const v = alpha.replace("inline ", ""); await until(`the bridge on ${v}`, async () => { const a = activation(); return a.current?.version === v && a.phase === "committed" && (await status()).healthy }, 300_000, 3_000).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(activation()).slice(0, 900)}`) }); return (await status()).detail }, 330_000)
await check("the conversation goes on with its history", async () => { const before = turns(); await fine(90_000); expect(turns() > 2, `the model saw ${turns()} earlier messages (before: ${before})`); return `${turns()} messages in context` })
await check("two minutes without a connection don't undo the update", async () => { const v = activation().current.version; for (let i = 0; i < 4; i++) { pc.network.mode = "refuse"; pc.network.cut(); await Bun.sleep(25_000); pc.network.mode = "up"; await Bun.sleep(4_000) } await Bun.sleep(5_000); expect(activation().current.version === v, JSON.stringify(activation()).slice(0, 600)); await fine(120_000); return v })
await check("restart, then roll back, then update again", async () => {
  expect((await pc.run(["bridge", "restart", "--json"], { timeout: 90_000 })).code === 0, "restart"); await fine(90_000); const r = await pc.run(["bridge", "rollback", "--json"], { timeout: 120_000 }); const from = Date.now(), old = stable.replace("inline ", "")
  // The command only asks for it: wait until the old version really runs, and answers.
  await until(`the bridge back on ${old}`, async () => activation().current?.version === old && (await status()).healthy, 200_000, 2_000).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(activation()).slice(0, 900)}`) }); const took = Math.round((Date.now() - from) / 1000); await fine(120_000); const ran = activation().current?.version; expect(ran === old, `answered on ${ran}`)
  const again = await pc.run(["update", "--channel", to, "--json"], { timeout: 240_000 }); await Bun.sleep(20_000); await fine(120_000); return `rollback ${r.code}: ${(r.err || r.out).replace(/\s+/g, " ").slice(0, 200)}; ${ran} ran ${took} s later and answered; again ${again.code}: ${activation().current?.version}`
})
await check("bridge doctor, logs and update status are readable", async () => { const out: string[] = []; for (const a of [["bridge", "doctor"], ["bridge", "logs"], ["update", "status"], ["doctor"]]) { const r = await pc.run(a); expect(r.code === 0 && r.out.length > 10, `${a}: ${r.code} ${r.err.slice(0, 200)}`); out.push(`${a.join(" ")}: ${r.out.split("\n").length} lines`) } return out.join(", ") })
await check("back to the stable channel", async () => { const r = await pc.run(["update", "--channel", "stable", "--json"], { timeout: 240_000 }); await Bun.sleep(15_000); await fine(120_000); return `${r.code}: ${(r.err || r.out).replace(/\s+/g, " ").slice(0, 300)}; now ${(await pc.run(["--version"])).out.trim()}, bridge ${activation().current?.version}` })
await check("uninstall removes the service and keeps the bot", async () => { const r = await pc.run(["bridge", "uninstall", "--json"], { timeout: 90_000 }); expect(r.code === 0, r.err); await Bun.sleep(3_000); const left = spawnSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes(pc.root + "/data")); expect(!left.length, left.join("\n")); const units = [".config/systemd/user", "Library/LaunchAgents"].map((d) => join(pc.env.HOME!, d)).filter(existsSync).flatMap((d) => readdirSync(d)).filter((f) => /inline/.test(f)); expect(!units.length, `left: ${units}`); expect((await pc.json(["bots", "list"])).bots.length === 1, "bot gone") })
await check("set up again after uninstalling", async () => { const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err); expect((await pc.json(["bots", "list"])).bots.length === 1, "a second bot appeared"); await fine() })
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
