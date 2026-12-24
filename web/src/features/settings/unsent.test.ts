import type { ChatRow, DialogRow, MessageRow, MessageRowId, MessageState, Row } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import type { ChatID, DialogID, UserID } from "@inline/ids"
import { createScheduler, createStoreClient, manualTime } from "@inline/reactive"
import { scriptedEndpoint } from "@inline/reactive/testing"
import { expect, it } from "vitest"
import { UnsentMessages } from "./unsent"

const chat = (n: number, state: MessageState, out = true) => {
  const chatId = String(n) as ChatID
  const last = `m${n}` as MessageRowId
  return {
    dialog: { kind: "dialog", id: `d${n}` as DialogID, chatId, unreadCount: 0, unreadMark: false, pinned: false, archived: false, open: true } as DialogRow,
    rows: [
      { kind: "chat", id: chatId, lastMessageRowId: last } as ChatRow,
      { kind: "message", id: last, chatId, fromId: "1" as UserID, out, date: 1, text: "hi", state } as MessageRow,
    ] as Row[],
  }
}

it("counts the chats whose newest message is not sent yet, and follows them", () => {
  const time = manualTime()
  const endpoint = scriptedEndpoint()
  const client = createStoreClient({ endpoint, scheduler: createScheduler({ clock: time, frames: time.frames, idleSource: time.idleSource }) })
  const unsent = new UnsentMessages(client)
  expect(unsent.count.peek()).toBe(0)
  const command = endpoint.posted.find((posted) => posted.kind === "subscribe")
  if (command?.kind !== "subscribe") throw new Error("no subscription")
  const chats = [chat(1, "sending"), chat(2, "failed"), chat(3, "sent"), chat(4, "sent", false)]
  const upsert = (rows: Row[]) => rows.map((row) => ({ op: "upsert" as const, row }))
  endpoint.patch({
    rows: upsert(chats.flatMap(({ dialog, rows }) => [dialog, ...rows])),
    lists: [{ sub: command.sub, op: "replace", keys: chats.map(({ dialog }) => rowKeyOf(dialog)) }],
  })
  time.frame()
  expect(unsent.count.peek()).toBe(2)
  endpoint.patch({ rows: upsert(chat(1, "sent").rows) })
  time.frame()
  expect(unsent.count.peek()).toBe(1)
  unsent.dispose()
  expect(endpoint.posted.at(-1)).toEqual({ kind: "unsubscribe", sub: command.sub })
})
