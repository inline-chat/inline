import { Method, type ServerProtocolMessage } from "@inline-chat/protocol/core"
import type { MessageRow } from "@inline/core-protocol"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * The server reads a history page, then a message in it changes, and the
 * change arrives first. The page must not undo it (InlineKit's
 * `staleHistory`): the cursor is already past the change, so nothing would
 * ever bring it again.
 */

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

const kindOf = (message: ServerProtocolMessage) =>
  message.body.oneofKind === "rpcResult" ? message.body.rpcResult.result.oneofKind : message.body.oneofKind

const shown = () => mh!.ui.rows(3).map((row) => [(row as MessageRow).messageId, (row as MessageRow).text])

/** Open a chat of five messages; `change` happens after the server read its page and overtakes it. */
const overtake = async (change: () => void) => {
  mh = new ModelHost()
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, participants: [2n] })
  for (let i = 1; i <= 5; i += 1) mh.model.postMessage({ chatId: 10n, fromId: 2n, text: `m${i}` })
  await mh.seedDisk()
  await mh.start()
  mh.transport.hold()
  mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: chatId(10), anchor: "latest" })
  await mh.until(() => mh!.transport.held().some((message) => kindOf(message) === "getChatHistory"), "the page was read")
  change()
  await mh.synced()
  const held = mh.transport.held().map((message, index) => ({ index, push: kindOf(message) === "message" }))
  expect(held.some(({ push }) => push)).toBe(true)
  await mh.transport.release([...held.filter(({ push }) => push), ...held.filter(({ push }) => !push)].map(({ index }) => index))
  await mh.synced()
}

describe("a history page read before a change that arrived first", () => {
  it("does not undo an edit", async () => {
    await overtake(() => mh!.model.editMessage(10n, 5n, "final text"))
    expect(shown().at(-1)).toEqual(["5", "final text"])
    // Asked once more, not over and over.
    expect(mh!.transport.rpcs(Method.GET_CHAT_HISTORY)).toHaveLength(2)
  })

  it("does not bring a deleted message back", async () => {
    await overtake(() => mh!.model.deleteMessages(10n, [4n]))
    expect(shown().map(([id]) => id)).toEqual(["1", "2", "3", "5"])
  })
})
