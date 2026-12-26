// The Android core against the real server: the core's LiveTest plays a new person on a phone, and
// this side plays Bob. The two tell each other what to do next by the messages they send.
import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Method } from "../../../packages/protocol/src/core.ts"
import { Actor, ensureDm, signIn, waitFor } from "../lib/actors.ts"
import type { Scenario } from "../lib/scenario.ts"
import { apiBaseUrl, outboxDir, repoRoot } from "../lib/stack.ts"

export const scenario: Scenario = {
  name: "android-core",
  title: "The Android core signs up, syncs, sends, catches up after being away, and keeps the threads of a chat it was added to again",
  async run(proof, ctx) {
    const mark = ctx.runId
    const bob = await proof.step("Bob signs in", async () => {
      const account = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      return actor
    })

    const phone = await proof.step("the Android core starts", () => {
      const run = spawn("bash", [join(repoRoot, "scripts/android/android.sh"), "test", "*LiveTest*"], {
        env: { ...process.env, INLINE_TEST_SERVER: apiBaseUrl, INLINE_TEST_FILES: outboxDir, INLINE_TEST_MARK: mark },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let output = ""
      run.stdout.on("data", (chunk) => (output += chunk))
      run.stderr.on("data", (chunk) => (output += chunk))
      const ended = new Promise<{ code: number | null; output: string }>((done) => run.on("close", (code) => done({ code, output })))
      ctx.cleanup(() => run.kill())
      return { ended }
    })
    // If the core's side ends early, say so at once instead of waiting for a message that never comes.
    const orEnded = <T>(work: Promise<T>) =>
      Promise.race([work, phone.ended.then(({ output }) => { throw new Error(`the core's test ended:\n${output.slice(-3000)}`) })])

    const { user, token } = await proof.step("a new person signs up on the phone", async () => {
      const file = join(outboxDir, `android-${mark}.user`)
      return orEnded(waitFor("the new person", () => {
        const [id, session] = existsSync(file) ? readFileSync(file, "utf8").split("\n") : []
        return session ? { user: Number(id), token: session } : undefined
      }, 180_000))
    })

    const sent = await proof.step("Bob writes sixty messages", async () => {
      await ensureDm(bob.token, user)
      const ids: bigint[] = []
      for (let i = 1; i <= 60; i++) ids.push((await bob.client.sendMessage({ userId: user, text: `${i} ${mark}` })).messageId!)
      return ids
    })
    const heard = (text: string) => orEnded(bob.waitForEvent("message.new", (e) => e.message.message === text, 60_000))

    await proof.step("the phone's message reaches Bob with its formatting", async () => {
      const { message } = await heard(`hello ${mark}`)
      proof.expect(message.entities?.entities.length === 1, "no formatting", message.entities)
      await bob.client.sendMessage({ userId: user, text: `answer ${mark}` })
    })

    await proof.step("while the phone is away, Bob edits, deletes and writes", async () => {
      await heard(`away ${mark}`)
      const peerId = { type: { oneofKind: "user", user: { userId: BigInt(user) } } }
      // The phone cuts its connection right after this message.
      await Bun.sleep(1_000)
      await bob.client.invokeUncheckedRaw(Method.EDIT_MESSAGE, {
        oneofKind: "editMessage", editMessage: { messageId: sent[0], peerId, text: `1 edited ${mark}` },
      } as never)
      await bob.client.invokeUncheckedRaw(Method.DELETE_MESSAGES, {
        oneofKind: "deleteMessages", deleteMessages: { messageIds: [sent[1]], peerId },
      } as never)
      for (let i = 1; i <= 3; i++) await bob.client.sendMessage({ userId: user, text: `back ${i} ${mark}` })
      writeFileSync(join(outboxDir, `android-${mark}.done`), "")
    })

    await proof.step("Bob takes the phone's person out of a chat with a thread, and back in", async () => {
      await heard(`ready ${mark}`)
      const call = async (actor: Actor, method: Method, input: unknown) => (await actor.client.invokeUncheckedRaw(method, input as never)) as any
      const made = await call(bob, Method.CREATE_CHAT, {
        oneofKind: "createChat",
        createChat: { title: `Plan ${mark}`, isPublic: false, participants: [{ userId: BigInt(bob.userId) }, { userId: BigInt(user) }] },
      })
      const chatId: bigint = made.createChat.chat.id
      const { messageId } = await bob.client.sendMessage({ chatId, text: `plan ${mark}` })
      const inside = await call(bob, Method.CREATE_SUBTHREAD, {
        oneofKind: "createSubthread", createSubthread: { parentChatId: chatId, parentMessageId: messageId, title: `Detail ${mark}` },
      })
      const thread: bigint = inside.createSubthread.chat.id
      await bob.client.sendMessage({ chatId: thread, text: `detail ${mark}` })
      // The person puts the thread in their list, somewhere else.
      const other = await Actor.connect(token, user)
      ctx.cleanup(() => other.close())
      await call(other, Method.SHOW_IN_CHAT_LIST, { oneofKind: "showInChatList", showInChatList: { peerId: { type: { oneofKind: "chat", chat: { chatId: thread } } } } })

      await heard(`both there ${mark}`)
      const who = { chatId, userId: BigInt(user) }
      await call(bob, Method.REMOVE_CHAT_PARTICIPANT, { oneofKind: "removeChatParticipant", removeChatParticipant: who })
      await heard(`both gone ${mark}`)
      await call(bob, Method.ADD_CHAT_PARTICIPANT, { oneofKind: "addChatParticipant", addChatParticipant: who })
    })

    await proof.step("the phone has all of it, and so does an empty phone that pages back", async () => {
      const { code, output } = await phone.ended
      proof.attach("core-test.txt", output)
      proof.expect(code === 0, `the core's test failed:\n${output.slice(-3000)}`)
    })
  },
}
