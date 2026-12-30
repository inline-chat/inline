// A command that runs on after a second message: what ends it?
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish } from "./check.ts"
import { down, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const kind = process.env.SOAK_AGENT ?? "claude", account = await signIn("owner-b@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("b")
let dm!: Talk, n = 40_000 + Math.floor(Math.random() * 9000)
const alive = (s: number) => spawnSync("ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((l) => new RegExp(`sleep ${s}\\b`).test(l) && !/ps -ax/.test(l)).map((l) => l.trim().slice(0, 60))
const start = async () => { const s = n++; await dm.say(`@run sleep ${s}`); await until("the command", () => alive(s).length > 0, 40_000); return s }
const over = async (s: number, after: string) => { for (let i = 0; i < 24 && alive(s).length; i++) await Bun.sleep(500); const left = alive(s); expect(!left.length, `12s after ${after} still running: ${JSON.stringify(left)}`) }
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); const bot = (await pc.json(["bots", "list"])).bots[0].id; dm = new Talk(owner, { userId: bot }, bot) })
const behind = async () => { const s = await start(); await Bun.sleep(5_000); const id = await dm.say("@text meanwhile"); await dm.answer(id, /meanwhile|RAN/, 40_000); expect(alive(s).length, "the second message ended it"); return s }
await check("/stop ends a command in front", async () => { const s = await start(); await Bun.sleep(1_000); await dm.say("/stop"); await over(s, "/stop") })
await check("/stop ends a command moved to the background", async () => { const s = await behind(); await dm.say("/stop"); await over(s, "/stop") })
await check("bridge restart with a command in front", async () => { const s = await start(); await Bun.sleep(1_000); expect((await pc.run(["bridge", "restart"], { timeout: 90_000 })).code === 0, "restart"); await over(s, "restart"); await Bun.sleep(4_000) })
await check("bridge restart with a command in the background", async () => { const s = await behind(); expect((await pc.run(["bridge", "restart"], { timeout: 90_000 })).code === 0, "restart"); await over(s, "restart"); await Bun.sleep(4_000) })
await check("/new with a command in the background", async () => { const s = await behind(); await dm.say("/new"); await Bun.sleep(8_000); const left = alive(s); await dm.say("/stop"); await over(s, "/new and /stop"); return `after /new: ${left.length ? "still running" : "ended"}` })
await check("bridge stop with a command in the background", async () => { const s = await behind(); expect((await pc.run(["bridge", "stop"], { timeout: 90_000 })).code === 0, "stop"); await over(s, "bridge stop") })
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
