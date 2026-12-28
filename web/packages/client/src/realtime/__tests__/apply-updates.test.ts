import { describe, expect, it } from "vitest"
import { Update, UserGroup } from "@inline-chat/protocol/core"
import { chatId, dialogId, messageId, spaceId, userId } from "@inline/ids"
import {
  Db,
  DbObjectKind,
  DbQueryPlanType,
  messageKey,
  UpdateApplicationError,
} from "../../index"
import { createSqliteMemoryPersistenceStore } from "../../database/sqlite/openers"
import { getMessages } from "../transactions"
import { applyUpdates, applyUpdateSidecars } from "../updates"

const chatPeer = (chatId: bigint) => ({
  type: {
    oneofKind: "chat" as const,
    chat: { chatId },
  },
})

const threadChatId = chatId(801)
const threadDialogId = dialogId(-801)

describe("realtime update application", () => {
  it("uses the native thread dialog identity for inbox updates", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({
      kind: DbObjectKind.Dialog,
      id: threadDialogId,
      chatId: threadChatId,
      peerThreadId: threadChatId,
      unreadMark: false,
    })

    applyUpdates(db, [
      {
        update: {
          oneofKind: "markAsUnread",
          markAsUnread: {
            peerId: chatPeer(801n),
            unreadMark: true,
          },
        },
      } as Update,
    ])

    expect(
      db.get(db.ref(DbObjectKind.Dialog, threadDialogId))?.unreadMark,
    ).toBe(true)
  })

  it("updates chat recency when a new message arrives", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({
      kind: DbObjectKind.Chat,
      id: threadChatId,
      title: "Thread",
      lastMsgId: messageId(40),
      date: 100,
    })

    applyUpdates(db, [
      {
        update: {
          oneofKind: "newMessage",
          newMessage: {
            message: {
              id: 41n,
              chatId: 801n,
              fromId: 7n,
              message: "Latest",
              date: 101n,
            },
          },
        },
      } as Update,
    ])

    expect(db.get(db.ref(DbObjectKind.Chat, threadChatId))).toMatchObject({
      lastMsgId: messageId(41),
      date: 101,
    })
  })

  it("does not leave a deleted last message as the sidebar preview", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({
      kind: DbObjectKind.Chat,
      id: threadChatId,
      title: "Thread",
      lastMsgId: messageId(42),
      date: 102,
    })
    db.insert({
      kind: DbObjectKind.Message,
      id: messageKey(threadChatId, messageId(41)),
      messageId: messageId(41),
      chatId: threadChatId,
      fromId: userId(7),
      message: "Previous",
      date: 101,
    })
    db.insert({
      kind: DbObjectKind.Message,
      id: messageKey(threadChatId, messageId(42)),
      messageId: messageId(42),
      chatId: threadChatId,
      fromId: userId(7),
      message: "Deleted",
      date: 102,
    })

    applyUpdates(db, [
      {
        update: {
          oneofKind: "deleteMessages",
          deleteMessages: {
            peerId: chatPeer(801n),
            messageIds: [42n],
          },
        },
      } as Update,
    ])

    expect(db.get(db.ref(DbObjectKind.Chat, threadChatId))).toMatchObject({
      lastMsgId: messageId(41),
      date: 101,
    })
  })

  it("takes the date of the message it falls back to when older history is cleared", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({ kind: DbObjectKind.Chat, id: threadChatId, title: "Thread", lastMsgId: messageId(42), date: 100 })
    // Message 42 was sent from a device whose clock was behind, so the older message has the later date.
    for (const [id, date] of [[41, 102], [42, 100]] as const) {
      db.insert({ kind: DbObjectKind.Message, id: messageKey(threadChatId, messageId(id)), messageId: messageId(id), chatId: threadChatId, fromId: userId(7), date })
    }

    applyUpdates(db, [
      Update.create({
        update: {
          oneofKind: "clearChatHistory",
          clearChatHistory: {
            target: { oneofKind: "peerId", peerId: chatPeer(801n) },
            beforeDate: 101n,
            deleteReplyThreads: false,
            deletedChatIds: [],
            orphanedChatIds: [],
            detachedChatIds: [],
          },
        },
      }),
    ])

    expect(db.get(db.ref(DbObjectKind.Chat, threadChatId))).toMatchObject({ lastMsgId: messageId(41), date: 102 })
  })

  it("lets a pin go with its message, and with a message the server no longer has", () => {
    const db = new Db({ autoHydrate: false })
    const pins = () => db.get(db.ref(DbObjectKind.Chat, threadChatId))?.pinnedMessageIds
    db.insert({ kind: DbObjectKind.Chat, id: threadChatId, title: "Thread", lastMsgId: messageId(45), date: 105, pinnedMessageIds: [40, 42, 41, 43, 44].map(messageId) })
    for (const id of [41, 42, 43, 44, 45]) {
      db.insert({ kind: DbObjectKind.Message, id: messageKey(threadChatId, messageId(id)), messageId: messageId(id), chatId: threadChatId, fromId: userId(7), date: 60 + id })
    }
    const cleared = (beforeDate?: bigint) =>
      Update.create({
        date: 200n,
        update: {
          oneofKind: "clearChatHistory",
          clearChatHistory: {
            target: { oneofKind: "peerId", peerId: chatPeer(801n) },
            ...(beforeDate ? { beforeDate } : {}),
            deleteReplyThreads: false,
            deletedChatIds: [],
            orphanedChatIds: [],
            detachedChatIds: [],
          },
        },
      })

    applyUpdates(db, [Update.create({ update: { oneofKind: "deleteMessages", deleteMessages: { peerId: chatPeer(801n), messageIds: [43n] } } })])
    expect(pins()).toEqual([40, 42, 41, 44].map(messageId))
    // Messages 41 and 42 are from before; 40 never came to this device.
    applyUpdates(db, [cleared(103n)])
    expect(pins()).toEqual([40, 44].map(messageId))
    // The chat's view asks for it.
    getMessages({ peerId: chatPeer(801n), messageIds: [messageId(40)] }).apply({ oneofKind: "getMessages", getMessages: { messages: [] } }, db)
    expect(pins()).toEqual([messageId(44)])
    applyUpdates(db, [cleared()])
    expect(pins()).toEqual([])
  })

  it("removes the mapped thread dialog when the chat is deleted", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({
      kind: DbObjectKind.Chat,
      id: threadChatId,
      title: "Thread",
    })
    db.insert({
      kind: DbObjectKind.Dialog,
      id: threadDialogId,
      chatId: threadChatId,
      peerThreadId: threadChatId,
    })

    applyUpdates(db, [
      {
        update: {
          oneofKind: "deleteChat",
          deleteChat: {
            peerId: chatPeer(801n),
          },
        },
      } as Update,
    ])

    expect(db.get(db.ref(DbObjectKind.Chat, threadChatId))).toBeUndefined()
    expect(
      db.get(db.ref(DbObjectKind.Dialog, threadDialogId)),
    ).toBeUndefined()
  })

  it("retains unsupported durable updates as lossless protobuf payloads", () => {
    const db = new Db({ autoHydrate: false })
    const update = Update.create({
      seq: 17,
      date: 1_020n,
      update: {
        oneofKind: "updateReaction",
        updateReaction: {
          reaction: {
            emoji: "👍",
            userId: 7n,
            messageId: 41n,
            chatId: 801n,
            date: 1_020n,
          },
        },
      },
    })

    expect(applyUpdates(db, [update])).toEqual({
      applied: 0,
      ephemeral: 0,
      syncHint: 0,
      deferred: 1,
      failed: 0,
    })

    const deferred = db.queryCollection(
      DbQueryPlanType.Objects,
      DbObjectKind.DeferredUpdate,
    )
    expect(deferred).toHaveLength(1)
    expect(deferred[0]).toMatchObject({
      bucketId: "chat:chat:801",
      seq: 17,
      date: 1_020,
      payloadType: "Update",
      updateType: "updateReaction",
    })
    expect(
      Update.fromBinary(deferred[0]!.payload),
    ).toEqual(update)
  })

  it("keeps acknowledgement updates on disk, out of memory, and applies translation to the stored dialog", async () => {
    const store = createSqliteMemoryPersistenceStore()
    const db = new Db({ autoHydrate: false, persistenceStore: store })
    db.insert({
      kind: DbObjectKind.Dialog,
      id: threadDialogId,
      chatId: threadChatId,
      peerThreadId: threadChatId,
    })
    const acknowledgement = Update.create({
      seq: 18,
      date: 1_021n,
      update: {
        oneofKind: "acknowledgement",
        acknowledgement: {
          chatId: 801n,
          userId: 7n,
          maxId: 41n,
          revision: 1n,
          cleared: false,
        },
      },
    })
    const translation = Update.create({
      seq: 19,
      date: 1_022n,
      update: {
        oneofKind: "dialogTranslation",
        dialogTranslation: {
          peerId: chatPeer(801n),
          enabled: true,
        },
      },
    })

    expect(applyUpdates(db, [acknowledgement, translation])).toEqual({
      applied: 1,
      ephemeral: 0,
      syncHint: 0,
      deferred: 1,
      failed: 0,
    })

    // Every changed message goes through the resident ones: an update that is not a message's own never joins them.
    expect(db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.DeferredUpdate)).toEqual([])
    await db.flushPersistence()
    const deferred = await store.collection(DbObjectKind.DeferredUpdate).getAll()
    expect(deferred.map((item) => [item.bucketId, item.updateType])).toEqual([
      ["chat:chat:801", "acknowledgement"],
    ])
    expect(Update.fromBinary(deferred[0]!.payload)).toEqual(acknowledgement)
    expect(
      db.get(db.ref(DbObjectKind.Dialog, threadDialogId))?.translationEnabled,
    ).toBe(true)
  })

  it("applies a space profile at or after the stored space's sequence", () => {
    const db = new Db({ autoHydrate: false })
    const profile = (seq: number, photo: string) =>
      Update.create({
        seq,
        date: 1_023n,
        update: {
          oneofKind: "spaceProfile",
          spaceProfile: { spaceId: 42n, photoFileUniqueId: photo, isPro: true },
        },
      })

    // A space not stored yet: its snapshot carries the profile.
    expect(applyUpdates(db, [profile(20, "early")])).toMatchObject({
      applied: 1,
      deferred: 0,
    })
    expect(db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Space)).toEqual([])

    db.insert({
      kind: DbObjectKind.Space,
      id: spaceId(42),
      name: "Space",
      creator: false,
      date: 1,
      seq: 20,
    })
    applyUpdates(db, [profile(21, "new"), profile(19, "stale")])
    expect(db.get(db.ref(DbObjectKind.Space, spaceId(42)))).toMatchObject({
      photoFileUniqueId: "new",
      isPro: true,
      seq: 21,
    })
  })

  it("applies reaction inserts and deletes to a resident message aggregate", () => {
    const db = new Db({ autoHydrate: false })
    const key = messageKey(threadChatId, messageId(41))
    db.insert({
      kind: DbObjectKind.Message,
      id: key,
      messageId: messageId(41),
      chatId: threadChatId,
      fromId: userId(8),
      message: "React to this",
    })
    const add = Update.create({
      update: {
        oneofKind: "updateReaction",
        updateReaction: {
          reaction: {
            emoji: "👍",
            userId: 7n,
            messageId: 41n,
            chatId: 801n,
            date: 1_020n,
          },
        },
      },
    })

    expect(applyUpdates(db, [add])).toMatchObject({ applied: 1, deferred: 0 })
    expect(db.get(db.ref(DbObjectKind.Message, key))?.reactions?.reactions).toEqual([
      add.update.oneofKind === "updateReaction"
        ? add.update.updateReaction.reaction
        : undefined,
    ])

    const replace = Update.create({
      update: {
        oneofKind: "updateReaction",
        updateReaction: {
          reaction: {
            emoji: "👍",
            userId: 7n,
            messageId: 41n,
            chatId: 801n,
            date: 1_021n,
          },
        },
      },
    })
    applyUpdates(db, [replace])
    expect(db.get(db.ref(DbObjectKind.Message, key))?.reactions?.reactions).toHaveLength(1)
    expect(db.get(db.ref(DbObjectKind.Message, key))?.reactions?.reactions[0]?.date).toBe(1_021n)

    expect(applyUpdates(db, [Update.create({
      update: {
        oneofKind: "deleteReaction",
        deleteReaction: {
          emoji: "👍",
          userId: 7n,
          messageId: 41n,
          chatId: 801n,
        },
      },
    })])).toMatchObject({ applied: 1, deferred: 0 })
    expect(db.get(db.ref(DbObjectKind.Message, key))?.reactions).toBeUndefined()
  })

  it("classifies transient presence and sync hints without persisting them", () => {
    const db = new Db({ autoHydrate: false })
    const report = applyUpdates(db, [
      Update.create({
        update: {
          oneofKind: "updateComposeAction",
          updateComposeAction: {
            userId: 7n,
            peerId: chatPeer(801n),
            action: 1,
          },
        },
      }),
      Update.create({
        update: {
          oneofKind: "chatHasNewUpdates",
          chatHasNewUpdates: {
            chatId: 801n,
            peerId: chatPeer(801n),
            updateSeq: 20,
          },
        },
      }),
      Update.create({
        update: { oneofKind: "userHasNewUpdates", userHasNewUpdates: { updateSeq: 42 } },
      }),
    ])

    expect(report).toEqual({
      applied: 0,
      ephemeral: 1,
      syncHint: 2,
      deferred: 0,
      failed: 0,
    })
    expect(
      db.queryCollection(
        DbQueryPlanType.Objects,
        DbObjectKind.DeferredUpdate,
      ),
    ).toEqual([])
  })

  it("stores user-group sidecars as groups", () => {
    const db = new Db({ autoHydrate: false })
    const group = UserGroup.create({
      id: 12n,
      spaceId: 4n,
      name: "Design",
      memberCount: 2,
      userIds: [7n, 8n],
      currentUserIsMember: true,
      date: 1_100n,
    })

    expect(
      applyUpdateSidecars(db, {
        users: [],
        chats: [],
        dialogs: [],
        spaces: [],
        userGroups: [group],
      }),
    ).toMatchObject({
      applied: 1,
      deferred: 0,
      failed: 0,
    })

    expect(
      db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.DeferredUpdate),
    ).toEqual([])
    expect(
      db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.UserGroup),
    ).toEqual([
      {
        kind: DbObjectKind.UserGroup,
        id: "12",
        spaceId: spaceId(4),
        name: "Design",
        memberCount: 2,
        userIds: [userId(7), userId(8)],
        currentUserIsMember: true,
        date: 1_100,
      },
    ])
  })

  it("rolls back the whole page when an update cannot be classified", () => {
    const db = new Db({ autoHydrate: false })
    db.insert({
      kind: DbObjectKind.Chat,
      id: threadChatId,
      title: "Before",
    })

    expect(() =>
      applyUpdates(db, [
        Update.create({
          update: {
            oneofKind: "chatInfo",
            chatInfo: {
              chatId: 801n,
              title: "Must roll back",
            },
          },
        }),
        Update.create(),
      ]),
    ).toThrow(UpdateApplicationError)

    expect(
      db.get(db.ref(DbObjectKind.Chat, threadChatId))?.title,
    ).toBe("Before")
  })
})
