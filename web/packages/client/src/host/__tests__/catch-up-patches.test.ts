import { RpcError_Code } from "@inline-chat/protocol/core"
import { newClientKey, type ChatRow, type MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * A catch-up stores one chat at a time, and a large account has a thousand
 * of them in a row. Their changes share patches; what a page did or asked
 * for does not wait.
 */

const CHATS = 60

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

/** An account with a message missed in each of its chats, back online and not caught up yet. */
const catchingUp = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  for (let id = 1; id <= CHATS; id += 1) mh.model.addChat({ id: BigInt(id), title: `Chat ${id}`, participants: [2n] })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
  await mh.until(() => mh.ui.list(2).length === CHATS, "sidebar")
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
  await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
  await mh.time.advance(60_000)
  for (let id = 1; id <= CHATS; id += 1) mh.model.postMessage({ chatId: BigInt(id), fromId: 2n, text: `missed in ${id}` })
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
  return mh
}

const brought = (mh: ModelHost) =>
  Array.from(mh.ui.state.rows.values()).filter((row): row is ChatRow => row.kind === "chat" && row.lastMessageId != null).length

describe("patches during a catch-up", () => {
  it("many chats share a few patches, and nothing is left out", async () => {
    const mh = await catchingUp()
    const before = mh.ui.patches.length
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "caught up")
    await mh.synced()
    expect(brought(mh)).toBe(CHATS)
    expect(mh.ui.patches.length - before).toBeLessThan(15)
  })

  it("a message sent meanwhile shows at once", async () => {
    const mh = await catchingUp()
    // One chat's updates are refused for now: the account goes on catching up.
    mh.fail = (input) =>
      input.oneofKind === "getUpdates" &&
      input.getUpdates.bucket?.type.oneofKind === "chat" &&
      input.getUpdates.bucket.type.chat.peerId?.type.oneofKind === "chat" &&
      input.getUpdates.bucket.type.chat.peerId.type.chat.chatId === BigInt(CHATS)
        ? RpcError_Code.INTERNAL_ERROR
        : undefined
    await mh.until(() => brought(mh) === CHATS - 1, "all but one")
    expect(mh.ui.core(1)?.connection).toBe("updating")
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: makeChatId(1), anchor: "latest" })
    await mh.until(() => mh.ui.window(3)?.atLatest === true, "window")

    const now = mh.time.now()
    mh.intent("t1", { kind: "sendText", chatId: makeChatId(1), clientKey: newClientKey(), text: "mine" })
    await mh.time.settle()
    expect((mh.ui.rows(3) as MessageRow[]).map((row) => row.text)).toEqual(["missed in 1", "mine"])
    expect(mh.time.now()).toBe(now)
  })
})
