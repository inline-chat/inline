import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import type { ServerUpdate } from "@in/server/protocol/server"
import { setupTestLifecycle } from "../setup"

setupTestLifecycle()

const archived = (chatId: number): ServerUpdate["update"] => ({
  oneofKind: "userDialogArchived",
  userDialogArchived: { peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } }, archived: true },
})

describe("numbering updates for several people", () => {
  // A row that names a person holds a shared lock on them until its transaction ends.
  test("does not deadlock when two transactions have just stored rows naming the same people", async () => {
    const owners = await db.insert(S.users).values([{ email: "locks-a@example.test" }, { email: "locks-b@example.test" }]).returning()
    const threads = await db.insert(S.chats).values([{ type: "thread" as const }, { type: "thread" as const }]).returning()

    let stored = 0
    const bothStored = Promise.withResolvers<void>()
    const results = await Promise.allSettled(
      threads.map((thread) =>
        db.transaction(async (tx) => {
          await tx.insert(S.dialogs).values(owners.map((owner) => ({ chatId: thread.id, userId: owner.id })))
          if (++stored === threads.length) bothStored.resolve()
          await bothStored.promise
          return await UserBucketUpdates.enqueueMany(
            owners.map((owner) => ({ userId: owner.id, update: archived(thread.id) })),
            { tx },
          )
        }),
      ),
    )

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
    for (const owner of owners) {
      const seqs = await db.select({ seq: S.updates.seq }).from(S.updates).where(eq(S.updates.entityId, owner.id))
      expect(seqs.map(({ seq }) => seq).sort()).toEqual([1, 2])
    }
  })
})
