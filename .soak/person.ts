// First messages to people never written to: does each arrive, exactly once?
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish } from "./check.ts"
import { down, up } from "./stack.ts"
import { Actor, Computer, ensureDm, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const account = await signIn("owner-p@example.test"), pc = await Computer.create("p"), file = join(pc.root, "note.txt")
writeFileSync(file, "a note\n")
await check("sign in", async () => { await Bun.sleep(61_000); await pc.login(account.email); return (await pc.run(["--version"])).out.trim() })
if (process.exitCode) process.exit(1)
const people: { actor: any; userId: number; token: string }[] = []
for (let i = 0; i < 8; i++) { const a = await signIn(`new-${i}@example.test`); people.push({ actor: await Actor.connect(a.token, a.userId), userId: a.userId, token: a.token }) }
const got = async (i: number) => { await Bun.sleep(1_500); try { return (await new Talk(people[i]!.actor, { userId: account.userId }, account.userId).read()).filter((m) => m.from === account.userId) } catch (e) { return [] } }
const send = (i: number, ...rest: string[]) => pc.run(["messages", "send", "--user-id", String(people[i]!.userId), ...rest, "--json"])
for (const [i, name, rest] of [[0, "text", ["--text", "hello 0"]], [1, "text and a file", ["--text", "hello 1", "--attach", file]], [2, "only a file", ["--attach", file]], [3, "from a text file", ["--text-file", file]]] as const) await check(`the first message to someone: ${name}`, async () => { const r = await send(i, ...rest); expect(r.code === 0, (r.err || r.out).slice(0, 400)); const m = await got(i); expect(m.length === 1, `they have ${m.length} messages`); return JSON.stringify(m.map((x) => x.text)) })
await check("two first messages at the same moment", async () => { const r = await Promise.all([send(4, "--text", "one"), send(4, "--text", "two")]); const m = await got(4); const sent = r.filter((x) => x.code === 0).length; expect(m.length === sent && sent === 2, `${sent} reported sent, ${m.length} arrived: ${r.map((x) => (x.err || x.out).slice(0, 160)).join(" | ")}`) })
await check("the second message to the same person", async () => { const r = await send(0, "--text", "again"); expect(r.code === 0, r.err || r.out); expect((await got(0)).length === 2, "not two") })
await check("they answered first, then the first message goes out", async () => { await ensureDm(people[5]!.token, account.userId); await new Talk(people[5]!.actor, { userId: account.userId }, account.userId).say("hi, I'm new"); const r = await send(5, "--text", "hello 5"); expect(r.code === 0, r.err || r.out); expect((await got(5)).length === 1, "not one") })
await check("someone who doesn't exist", async () => { const r = await pc.run(["messages", "send", "--user-id", "99999999", "--text", "x", "--json"]); expect(r.code !== 0, "it says it was sent"); return (r.err || r.out).replace(/\s+/g, " ").slice(0, 200) })
const bad = finish(); await down(); process.exit(bad ? 1 : 0)
