// One person starts several threads at the same moment and writes the first message in each: does every message get through?
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, signIn } from "./people.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const a = await signIn("chats-a@example.test"), b = await signIn("chats-b@example.test"), ann = await Actor.connect(a.token, a.userId), bob = await Actor.connect(b.token, b.userId), rounds = Number(process.env.SOAK_ROUNDS ?? 60), many = Number(process.env.SOAK_MANY ?? 6)
await check(`${rounds} times ${many} new threads at once`, async () => {
  let ok = 0; const bad: string[] = [], slow: number[] = []
  for (let i = 0; i < rounds; i++) await Promise.all(Array.from({ length: many }, async (_, k) => {
    const at = performance.now()
    try { const made: any = await ann.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `c ${i}-${k}`, isPublic: false, participants: [{ userId: BigInt(a.userId) }, { userId: BigInt(b.userId) }] } }); await ann.client.sendMessage({ chatId: Number(made.createChat.chat.id), text: `first ${i}-${k}`, parseMarkdown: false }); await bob.client.sendMessage({ chatId: Number(made.createChat.chat.id), text: `answer ${i}-${k}`, parseMarkdown: false }); await ann.client.sendMessage({ chatId: Number(made.createChat.chat.id), text: `again ${i}-${k}`, parseMarkdown: false }); ok++ } catch (e: any) { bad.push(`${new Date().toISOString().slice(11, 23)} ${i}-${k} ${String(e.message).slice(0, 90)}`) }
    slow.push(performance.now() - at)
  }))
  slow.sort((x, y) => x - y); const text = `${ok} sent, ${bad.length} failed; half within ${Math.round(slow[slow.length >> 1]!)} ms, slowest ${Math.round(slow.at(-1)!)} ms`; expect(!bad.length, `${text}: ${JSON.stringify(bad.slice(0, 12))}`); return text
}, 10 * 60_000)
const bad = finish(); await down(); process.exit(bad ? 1 : 0)
