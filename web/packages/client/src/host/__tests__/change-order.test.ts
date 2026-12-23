/** Changes of one thing are done in the order they were made, whatever order the server gets to its calls in. */
import type { RpcCall } from "@inline-chat/protocol/core"
import type { Intent } from "@inline/core-protocol"
import { chatId, messageId, userId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { LANE_ANSWER_WAIT_MS } from "../../realtime/transactions/transactions"
import { encodeDialog } from "../../testing/server-model"
import { ModelHost } from "./model-host"

const plan = chatId(10)
const side = chatId(11)

let mh: ModelHost
afterEach(() => mh.dispose())

/** What the server was asked to change, in the order it did it. */
let done: string[]

const answers = (input: RpcCall["input"]): [change: string, answer?: object] | undefined => {
  const chat = (peer: unknown) => String((peer as { type: { chat: { chatId: bigint } } }).type.chat.chatId)
  switch (input.oneofKind) {
    case "updateDialogArchived": {
      const { peerId, archived } = input.updateDialogArchived
      return [`${chat(peerId)} ${archived ? "archive" : "unarchive"}`, { updateDialogArchived: { updates: [] } }]
    }
    case "updateDialogOpen": {
      const { peerId, open } = input.updateDialogOpen
      const row = mh.model.chats.get(BigInt(chat(peerId)))!
      const dialog = encodeDialog(row, { ...mh.model.requireDialog(row.id), open }, 0)
      return [`${chat(peerId)} ${open ? "open" : "close"}`, { updateDialogOpen: { chat: mh.model.encodeChat(row), dialog } }]
    }
    case "updateDialogNotificationSettings": {
      const { peerId, notificationSettings } = input.updateDialogNotificationSettings
      return [`${chat(peerId)} mode ${notificationSettings?.mode}`, { updateDialogNotificationSettings: { updates: [] } }]
    }
    case "readMessages":
      return [`${chat(input.readMessages.peerId)} read`]
    case "markAsUnread":
      return [`${chat(input.markAsUnread.peerId)} mark unread`, { markAsUnread: { updates: [] } }]
    case "addChatParticipant":
      return [`add ${input.addChatParticipant.userId}`]
    case "removeChatParticipant":
      return [`remove ${input.removeChatParticipant.userId}`]
    case "addReaction":
      return ["react"]
    case "deleteReaction":
      return ["take back"]
    case "editMessage":
      return [`edit ${input.editMessage.text}`]
    default:
      return undefined
  }
}

const boot = async (options: { online?: boolean } = {}) => {
  mh = new ModelHost()
  done = []
  for (const [id, name] of [[2n, "Ada"], [3n, "Bo"]] as const) mh.model.addUser(id, name)
  for (const id of [10n, 11n]) {
    mh.model.addChat({ id, title: `Chat ${id}`, participants: [2n, 3n] })
    mh.model.requireDialog(id).open = true
    mh.model.postMessage({ chatId: id, fromId: 2n, text: "one" })
    mh.model.postMessage({ chatId: id, fromId: 1n, text: "mine" })
  }
  mh.respond = (_method, input) => {
    const [change, answer] = answers(input) ?? []
    if (change) done.push(change)
    return answer && ({ result: { oneofKind: input.oneofKind, ...answer } } as never)
  }
  await mh.seedDisk()
  await mh.start(options)
  mh.endpoint.sideBySide = true
}

const goOnline = () => mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })

let made = 0
const change = async (intents: Intent[], online = true) => {
  const txs = intents.map((intent) => {
    const tx = `tx${made++}`
    mh.intent(tx, intent)
    return tx
  })
  const status = online ? "confirmed" : "accepted"
  await mh.until(() => txs.every((tx) => mh.ui.result(tx)?.status === status), status)
}

describe("two changes of the same thing", () => {
  const archived = (value: boolean, chat = plan): Intent => ({ kind: "setDialogArchived", chatId: chat, archived: value })
  const pairs: [what: string, changes: Intent[], done: string[]][] = [
    ["archived and taken back out", [archived(true), archived(false)], ["10 archive", "10 unarchive"]],
    ["read and marked unread", [{ kind: "markRead", chatId: plan, maxId: messageId(1) }, { kind: "markUnread", chatId: plan }], ["10 read", "10 mark unread"]],
    ["closed and opened again", [{ kind: "setDialogOpen", chatId: plan, open: false }, { kind: "setDialogOpen", chatId: plan, open: true }], ["10 close", "10 open"]],
    ["somebody removed and added again", [{ kind: "removeChatParticipant", chatId: plan, userId: userId(3) }, { kind: "addChatParticipants", chatId: plan, userIds: [userId(3)] }], ["remove 3", "add 3"]],
  ]

  it.each(pairs)("made offline: %s", async (_what, changes, order) => {
    await boot({ online: false })
    await change(changes, false)
    goOnline()
    await mh.until(() => done.length === 2, "both done")
    expect(done).toEqual(order)
  })

  it.each([
    ...pairs,
    ["a reaction and it taken back", ["add", "remove"].map((action): Intent => ({ kind: "react", chatId: plan, messageId: messageId(1), emoji: "👍", action: action as "add" })), ["react", "take back"]],
    ["edited twice", ["two", "three"].map((text): Intent => ({ kind: "editText", chatId: plan, messageId: messageId(2), text })), ["edit two", "edit three"]],
  ] as typeof pairs)("made right after each other: %s", async (_what, changes, order) => {
    await boot()
    await change(changes)
    expect(done).toEqual(order)
  })

  it("do not hold up other chats", async () => {
    await boot({ online: false })
    await change([archived(true), archived(false), archived(true, side)], false)
    goOnline()
    await mh.until(() => done.length === 3, "all done")
    // The model does the last of the calls that arrive together first.
    expect(done).toEqual(["11 archive", "10 archive", "10 unarchive"])
  })

  it("keep their order over a restart, whichever way each is stored", async () => {
    await boot({ online: false })
    await change([archived(true)], false)
    await mh.time.advance(1_000)
    await change([{ kind: "setDialogOpen", chatId: plan, open: true }], false)
    await mh.stop()
    await mh.start({ online: false })
    mh.endpoint.sideBySide = true
    goOnline()
    await mh.until(() => done.length === 2, "both done")
    expect(done).toEqual(["10 archive", "10 open"])
  })

  it("wait a moment only for one the server never answers", async () => {
    await boot()
    let lose = true
    mh.endpoint.interceptor = ({ message: { body } }) => {
      if (!lose || body.oneofKind !== "rpcResult" || body.rpcResult.result.oneofKind !== "updateDialogArchived") return "deliver"
      lose = false
      return "drop"
    }
    mh.intent("archive", archived(true))
    mh.intent("unarchive", archived(false))
    await mh.time.advance(LANE_ANSWER_WAIT_MS - 1_000)
    expect(done).toEqual(["10 archive"])
    await mh.time.advance(2_000)
    expect(done).toEqual(["10 archive", "10 unarchive"])
  })
})
