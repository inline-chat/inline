import { Chat, Dialog, Method } from "@inline-chat/protocol/core"
import { chatId, dialogId, messageId, spaceId, userId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { AuthStore } from "../../auth"
import { Db } from "../../database"
import { HISTORY_TOP } from "../../database/history-coverage"
import { DbObjectKind, messageDraftKey } from "../../database/models"
import { createChat } from "./create-chat"
import { decodePendingTransaction } from "./transaction-registry"

describe("CreateChatTransaction", () => {
  it("encodes Inline's untitled private-thread input without inventing a title", () => {
    const transaction = createChat({
      title: "  \n ",
      spaceId: spaceId("9007199254740993"),
      isPublic: false,
      participants: [{ userId: 9007199254740995n }],
    })

    expect(transaction.method).toBe(Method.CREATE_CHAT)
    expect(transaction.kind).toEqual({
      kind: "mutation",
      config: {},
    })
    expect(transaction.persistence).toBeUndefined()
    expect(transaction.input(transaction.context)).toEqual({
      oneofKind: "createChat",
      createChat: {
        title: undefined,
        spaceId: 9007199254740993n,
        description: undefined,
        emoji: undefined,
        isPublic: false,
        participants: [{ userId: 9007199254740995n }],
      },
    })
  })

  it("requires the authoritative chat and dialog before committing either", () => {
    const db = new Db({ autoHydrate: false })
    const transaction = createChat({ isPublic: false })

    expect(() =>
      transaction.apply(
        {
          oneofKind: "createChat",
          createChat: {
            chat: Chat.create({ id: 801n, title: "Thread" }),
          },
        },
        db,
      ),
    ).toThrow("invalid")
    expect(
      db.get(db.ref(DbObjectKind.Chat, chatId(801))),
    ).toBeUndefined()

    expect(() =>
      transaction.apply(
        {
          oneofKind: "createChat",
          createChat: {
            chat: Chat.create({ id: 801n, title: "Thread" }),
            dialog: Dialog.create({ chatId: 802n }),
          },
        },
        db,
      ),
    ).toThrow("invalid")
  })

  it("maps the server chat and dialog with exact Inline IDs", () => {
    const db = new Db({ autoHydrate: false })
    const transaction = createChat({ isPublic: false })

    transaction.apply(
      {
        oneofKind: "createChat",
        createChat: {
          chat: Chat.create({
            id: 801n,
            title: "",
            untitled: true,
            createdBy: 31n,
          }),
          dialog: Dialog.create({
            chatId: 801n,
            peer: {
              type: {
                oneofKind: "chat",
                chat: { chatId: 801n },
              },
            },
            open: false,
          }),
        },
      },
      db,
    )

    expect(
      db.get(db.ref(DbObjectKind.Chat, chatId(801))),
    ).toMatchObject({
      id: chatId(801),
      untitled: true,
      createdBy: userId(31),
    })
    expect(
      db.get(db.ref(DbObjectKind.Dialog, dialogId(-801))),
    ).toMatchObject({
      chatId: chatId(801),
      peerThreadId: chatId(801),
      open: false,
    })
  })

  it("atomically claims a reserved ID and creates Inline's optimistic models", () => {
    const db = new Db({ autoHydrate: false })
    const auth = new AuthStore()
    void auth.login({ token: "token", userId: userId(31) })
    const reservedChatId = chatId(901)
    db.insert({
      kind: DbObjectKind.ReservedChatID,
      id: reservedChatId,
      chatId: reservedChatId,
      expiresAt: Math.floor(Date.now() / 1_000) + 60,
      createdAt: Date.now(),
    })
    const transaction = createChat({
      title: "  ",
      spaceId: spaceId(71),
      isPublic: false,
      participants: [{ userId: 31n }],
      reservedChatId,
    })

    db.batch(() => {
      transaction.prepare?.(db)
      transaction.optimistic?.(db, auth)
    })

    expect(transaction.persistence).toEqual({
      type: "create_chat",
      replayPolicy: "idempotent",
    })
    expect(transaction.kind).toEqual({
      kind: "mutation",
      config: {
        retryAfterTransportLoss: true,
        retryAfterAck: true,
      },
    })
    expect(transaction.context.reservationClaimed).toBe(true)
    expect(
      db.get(db.ref(DbObjectKind.ReservedChatID, reservedChatId)),
    ).toBeUndefined()
    expect(db.get(db.ref(DbObjectKind.Chat, reservedChatId))).toMatchObject({
      id: reservedChatId,
      spaceId: spaceId(71),
      createdBy: userId(31),
      untitled: true,
      createState: "pending",
    })
    expect(
      db.get(db.ref(DbObjectKind.Dialog, dialogId(-901))),
    ).toMatchObject({
      chatId: reservedChatId,
      peerThreadId: reservedChatId,
      open: false,
    })
    // Nobody has written in it: its history is known to be empty.
    expect(db.historyCoverage(reservedChatId)).toEqual([[1n, HISTORY_TOP]])
    expect(transaction.input(transaction.context)).toMatchObject({
      oneofKind: "createChat",
      createChat: { reservedChatId: 901n },
    })
  })

  it("restores only a create that claimed its ID", () => {
    const reservedChatId = chatId(902)
    expect(
      decodePendingTransaction({
        kind: DbObjectKind.PendingTransaction,
        id: "unsafe-create",
        type: "create_chat",
        replayPolicy: "idempotent",
        context: { isPublic: false, reservedChatId },
        createdAt: 1,
        status: "pending",
      }),
    ).toBeUndefined()

    const restored = decodePendingTransaction({
      kind: DbObjectKind.PendingTransaction,
      id: "accepted-create",
      type: "create_chat",
      replayPolicy: "idempotent",
      context: {
        isPublic: false,
        reservedChatId,
        reservationClaimed: true,
      },
      createdAt: 2,
      status: "pending",
    })
    expect(restored).toBeDefined()
  })

  it("leaves nothing of a refused thread, unless something was written in it", () => {
    const id = chatId(903)
    const made = (written?: (db: Db) => void) => {
      const db = new Db({ autoHydrate: false })
      const auth = new AuthStore()
      const transaction = createChat({ title: "Launch", isPublic: false, reservedChatId: id })
      db.insert({ kind: DbObjectKind.ReservedChatID, id, chatId: id, expiresAt: Math.floor(Date.now() / 1_000) + 300, createdAt: Date.now() })
      db.batch(() => {
        transaction.prepare(db)
        transaction.optimistic(db, auth)
        written?.(db)
        transaction.failed({ kind: "rpc-error" }, db)
      })
      return {
        createState: db.get(db.ref(DbObjectKind.Chat, id))?.createState,
        dialog: db.get(db.ref(DbObjectKind.Dialog, dialogId(-903))) !== undefined,
        history: db.historyCoverage(id).length,
      }
    }
    const kept = { createState: "failed", dialog: true, history: 1 }
    expect(made()).toEqual({ createState: undefined, dialog: false, history: 0 })
    expect(made((db) => db.update({ kind: DbObjectKind.Chat, id, lastMsgId: messageId(-1) }))).toEqual(kept)
    const draft = (text: string) => (db: Db) =>
      db.insert({
        kind: DbObjectKind.MessageDraft,
        id: messageDraftKey({ peerKind: "chat", peerThreadId: id }),
        peerKind: "chat",
        peerThreadId: id,
        text,
        revision: 1,
        updatedAt: 1,
      })
    expect(made(draft("Half a tho"))).toEqual(kept)
    expect(made(draft(""))).toMatchObject({ createState: undefined })
  })
})
