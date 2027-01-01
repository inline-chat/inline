import { describe, expect, spyOn, test } from "bun:test"
import { eq, inArray, sql } from "drizzle-orm"
import { MessageEntity_Type, type Update } from "@inline-chat/protocol/core"
import { db, schema } from "@in/server/db"
import { UpdatesModel } from "@in/server/db/models/updates"
import { deleteChat, deleteEmptyUntitledThreadAfterClose } from "@in/server/functions/messages.deleteChat"
import { deleteMessage } from "@in/server/functions/messages.deleteMessage"
import { createSubthread } from "@in/server/functions/messages.createSubthread"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { clearChatHistory } from "@in/server/modules/historyClear"
import type { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { setupTestLifecycle, testUtils } from "../setup"

const TABLE = "# T\n\n| a | b |\n|---|---|\n| 1 | 2 |"

/** Deleting a thread takes every thread below it. */
describe("deleting a thread with threads below it", () => {
  setupTestLifecycle()

  for (const place of ["home", "space"] as const) {
    test(`takes them all and tells everyone who had one, deepest first (${place})`, async () => {
      const w = await world(place === "space")
      const pushed = await pushesDuring(() => remove(w.root, place === "space" ? w.admin.id : w.owner.id))

      expect(deletedFor(pushed, w.friend.id)).toEqual([w.nested, w.loose, w.reply, w.root])
      // Somebody who was only in the deepest thread hears about that one, and can catch up on it later.
      expect(deletedFor(pushed, w.guest.id)).toEqual([w.nested])
      const stored = (await db.select().from(schema.updates).where(eq(schema.updates.entityId, w.guest.id)))
        .map(UpdatesModel.decrypt)
        .flatMap(({ payload: { update } }) =>
          update.oneofKind === "userRemovedFromChat" ? [Number(update.userRemovedFromChat.chatId)] : [])
      expect(stored).toContain(w.nested)

      expect(await chatIds()).toEqual([])
      expect(await db.select().from(schema.messages)).toEqual([])
      expect(await db.select().from(schema.dialogs)).toEqual([])
      expect(await db.select().from(schema.blockContents)).toEqual([])
    })
  }

  test("takes the formatted text of a thread without any below it", async () => {
    const owner = await testUtils.createUser("alone@example.test")
    const root = await thread(null, owner.id, [owner.id])
    const other = await thread(null, owner.id, [owner.id])
    for (const id of [root, other]) await send(id, owner.id, TABLE, { parseMarkdown: true })
    expect(await db.select().from(schema.blockContents)).toHaveLength(2)
    await remove(root, owner.id)
    expect(await db.select().from(schema.blockContents)).toHaveLength(1)
  })

  test("takes a reply thread whose first message was deleted earlier", async () => {
    const w = await world(false)
    await deleteMessage({ peer: peer(w.root), messageIds: [BigInt(w.first)] } as never, as(w.owner.id))
    await remove(w.root, w.owner.id)
    expect(await chatIds()).toEqual([])
  })

  for (const place of ["home", "space"] as const) {
    test(`a thread below that lives in another space stays, with what is below it (parent in ${place})`, async () => {
      const w = await world(place === "space")
      const other = (await testUtils.createSpace("Other"))!.id
      await db.insert(schema.members).values({ userId: w.friend.id, spaceId: other, role: "member" })
      await db.update(schema.chats).set({ spaceId: other, threadNumber: 901 }).where(eq(schema.chats.id, w.reply))
      await db.update(schema.chats).set({ spaceId: other, threadNumber: 902 }).where(eq(schema.chats.id, w.nested))

      const pushed = await pushesDuring(() => remove(w.root, w.owner.id))

      expect(deletedFor(pushed, w.friend.id)).toEqual([w.loose, w.root])
      expect(await chatIds()).toEqual([w.reply, w.nested])
      const rows = await db.select().from(schema.chats).where(inArray(schema.chats.id, [w.reply, w.nested])).orderBy(schema.chats.id)
      expect(rows.map((row) => row.parentChatId)).toEqual([null, w.reply])
      expect(rows[0]!.parentMessageId).toBeNull()
      // Its formatted message stays too.
      expect(await db.select().from(schema.blockContents)).toHaveLength(1)
    })
  }

  test("only who may delete the thread itself: not someone who only replied", async () => {
    const w = await world(true)
    const before = await chatIds()
    await expect(remove(w.root, w.friend.id)).rejects.toThrow("Not allowed")
    expect(await chatIds()).toEqual(before)
  })

  for (const emptied of ["clear history", "delete its only message"] as const) {
    test(`an empty untitled thread keeps what is below it, whoever deletes it (${emptied})`, async () => {
      const w = await world(true)
      const shell = await thread(w.spaceId, w.owner.id, [w.owner.id, w.friend.id])
      await db.execute(sql`update chats set is_untitled = true where id = ${shell}`)
      const first = await send(shell, w.owner.id, "one")
      const below = await sub(shell, w.friend.id, first)
      await send(below, w.friend.id, "a friend's long answer")
      await settled()
      if (emptied === "clear history") {
        await clearChatHistory({ peer: peer(shell), keepLastDays: 0, deleteReplyThreads: false }, { currentUserId: w.owner.id })
      } else {
        await deleteMessage({ peer: peer(shell), messageIds: [BigInt(first)] } as never, as(w.owner.id))
      }

      // The apps send this by themselves when the creator goes back. 403 tells them to keep the thread.
      for (const user of [w.owner, w.admin, w.friend]) {
        const refused = await remove(shell, user.id).then(() => undefined, (error: RealtimeRpcError) => error)
        expect(refused).toMatchObject({ codeNumber: 403, message: "Delete child threads before deleting this thread" })
      }
      await db.update(schema.dialogs).set({ open: false }).where(eq(schema.dialogs.chatId, shell))
      await deleteEmptyUntitledThreadAfterClose(shell, as(w.owner.id))
      expect(await chatIds()).toEqual(expect.arrayContaining([shell, below]))

      // With a name it is a thread somebody meant to keep, so deleting it was meant too.
      await db.update(schema.chats).set({ title: "Named", isUntitled: false }).where(eq(schema.chats.id, shell))
      await remove(shell, w.owner.id)
      expect(await chatIds()).not.toContain(below)
    })
  }

  test("a bot is refused when a person wrote below its thread, at any depth", async () => {
    const person = await testUtils.createUser("person@example.test")
    const bot = await testUtils.createUser("bot@example.test")
    await db.update(schema.users).set({ bot: true }).where(eq(schema.users.id, bot.id))
    const root = await thread(null, bot.id, [bot.id, person.id])
    const reply = await sub(root, bot.id, await send(root, bot.id, "one"))
    const nested = await sub(reply, bot.id, await send(reply, bot.id, "from the bot"))
    const written = await send(nested, person.id, "a person's words")
    await settled()
    const before = await chatIds()

    const pushed = await pushesDuring(async () => {
      await expect(remove(root, bot.id)).rejects.toThrow("A bot can't delete this thread: people wrote in its reply threads")
    })
    expect(await chatIds()).toEqual(before)
    expect(pushed).toEqual([])

    // With only its own words below, it may.
    await deleteMessage({ peer: peer(nested), messageIds: [BigInt(written)] } as never, as(person.id))
    await remove(root, bot.id)
    expect(await chatIds()).toEqual([])
  })

  test("a \"Linked from\" line in another chat goes with the reply thread it points to", async () => {
    const w = await world(false)
    const other = await thread(null, w.owner.id, [w.owner.id])
    await send(w.reply, w.owner.id, "see Other", {
      entities: { entities: [{
        type: MessageEntity_Type.THREAD, offset: 4n, length: 5n,
        entity: { oneofKind: "thread", thread: { chatId: BigInt(other) } },
      }] },
    })
    const lines = () => db.select().from(schema.messages).where(eq(schema.messages.chatId, other))
    for (let i = 0; i < 400 && (await lines()).length === 0; i += 1) await Bun.sleep(10)
    expect(await lines()).toHaveLength(1)
    await remove(w.root, w.owner.id)
    expect(await lines()).toHaveLength(0)
  })

  test("waits its turn for people another change holds, without a deadlock", async () => {
    const people = [await testUtils.createUser("a@example.test"), await testUtils.createUser("b@example.test")]
    const [low, high] = people.map((user) => user.id).sort((a, b) => a - b) as [number, number]
    const root = await thread(null, low, [low, high])
    const reply = await sub(root, low, await send(root, low, "one"))
    await settled()
    // The reply thread stays in another space, and the one who only saw it through its parent loses it.
    const elsewhere = (await testUtils.createSpace("Elsewhere"))!.id
    await db.insert(schema.members).values(people.map(({ id }) => ({ userId: id, spaceId: elsewhere, role: "member" as const })))
    await db.insert(schema.chatParticipants).values({ chatId: reply, userId: low }).onConflictDoNothing()
    await db.update(schema.chats).set({ spaceId: elsewhere, threadNumber: 901 }).where(eq(schema.chats.id, reply))

    const holding = Promise.withResolvers<number>()
    const go = Promise.withResolvers<void>()
    const other = db.transaction(async (tx) => {
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid from users where id = ${low} for no key update`)
      holding.resolve(row!.pid)
      await go.promise
      await tx.execute(sql`select id from users where id = ${high} for no key update`)
    })
    const pid = await holding.promise
    const removing = remove(root, low).then(() => "deleted", (error: Error) => error.message)
    const both = Promise.allSettled([other, removing])
    await blockedBy(pid)
    go.resolve()
    expect(await both).toEqual([{ status: "fulfilled", value: undefined }, { status: "fulfilled", value: "deleted" }])
    expect(await chatIds()).toEqual([reply])
  })
})

const peer = (chatId: number) => ({ type: { oneofKind: "chat" as const, chat: { chatId: BigInt(chatId) } } })
const as = (userId: number) => testUtils.functionContext({ userId })
const remove = (chatId: number, userId: number) => deleteChat({ peer: peer(chatId) }, as(userId))
const chatIds = async () =>
  (await db.select({ id: schema.chats.id }).from(schema.chats).orderBy(schema.chats.id)).map((chat) => chat.id)
/** What a send does after it answered: parent summaries, dialogs. */
const settled = () => Bun.sleep(100)

async function send(chatId: number, userId: number, message: string, extra: object = {}): Promise<number> {
  const sent = await sendMessage({ peerId: peer(chatId), message, ...extra } as never, as(userId))
  const update = sent.updates[0]?.update
  if (update?.oneofKind !== "updateMessageId") throw new Error("Expected the sent message's id")
  return Number(update.updateMessageId.messageId)
}

async function thread(spaceId: number | null, createdBy: number, people: number[]): Promise<number> {
  const chat = (await testUtils.createChat(spaceId, "Thread", "thread", false, createdBy))!
  for (const userId of people) await testUtils.addParticipant(chat.id, userId)
  return chat.id
}

async function sub(parent: number, userId: number, message?: number): Promise<number> {
  const { chat } = await createSubthread({
    parentChatId: BigInt(parent), parentMessageId: message === undefined ? undefined : BigInt(message), title: "Below",
  } as never, as(userId))
  return Number(chat.id)
}

/** A thread with a reply thread, one below that with a guest in it, and one that hangs on no message. */
async function world(inSpace: boolean) {
  const [admin, owner, friend, guest] = [
    await testUtils.createUser("admin@example.test"), await testUtils.createUser("owner@example.test"),
    await testUtils.createUser("friend@example.test"), await testUtils.createUser("guest@example.test"),
  ]
  const spaceId = inSpace ? (await testUtils.createSpace("Space"))!.id : null
  if (spaceId !== null) {
    await db.insert(schema.members).values([
      { userId: owner.id, spaceId, role: "member" }, { userId: friend.id, spaceId, role: "member" },
      { userId: guest.id, spaceId, role: "member" }, { userId: admin.id, spaceId, role: "admin" },
    ])
  }
  const root = await thread(spaceId, owner.id, [owner.id, friend.id])
  const first = await send(root, owner.id, "one")
  const reply = await sub(root, friend.id, first)
  const nested = await sub(reply, owner.id, await send(reply, friend.id, TABLE, { parseMarkdown: true }))
  await testUtils.addParticipant(nested, guest.id)
  await send(nested, owner.id, "nested")
  const loose = await sub(root, friend.id)
  await send(loose, friend.id, "loose")
  await settled()
  return { admin, owner, friend, guest, spaceId, root, first, reply, nested, loose }
}

type Pushed = { userId: number; update: Update }[]

async function pushesDuring(run: () => Promise<unknown>): Promise<Pushed> {
  const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async () => {})
  try {
    await run()
    return push.mock.calls.flatMap(([userId, updates]) => updates.map((update) => ({ userId, update })))
  } finally {
    push.mockRestore()
  }
}

const deletedFor = (pushed: Pushed, userId: number) =>
  pushed.flatMap(({ userId: to, update: { update } }) =>
    to === userId && update.oneofKind === "deleteChat" && update.deleteChat.peerId?.type.oneofKind === "chat"
      ? [Number(update.deleteChat.peerId.type.chat.chatId)] : [])

async function blockedBy(pid: number) {
  for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(5)) {
    const [row] = await db.execute<{ blocked: boolean }>(sql`
      select exists (
        select 1 from pg_stat_activity
        where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))
      ) as blocked`)
    if (row?.blocked) return
  }
  throw new Error("Expected the deletion to wait")
}
