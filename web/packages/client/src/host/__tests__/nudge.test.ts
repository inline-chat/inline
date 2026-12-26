import type { SendMessageInput } from "@inline-chat/protocol/core"
import { optimisticMessageRow, rowKey, type Intent, type MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost, self } from "./model-host"

/** A Nudge is a send like any other: shown at once, kept while offline, sent once with its media. */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

describe("a nudge", () => {
  it("waits offline, over a restart too, and goes out once", async () => {
    const mh = new ModelHost()
    running.push(mh)
    mh.model.addUser(2n, "Ada")
    mh.model.addChat({ id: 10n, title: "Ada", participants: [2n] })
    const sent: SendMessageInput[] = []
    mh.respond = (_method, input) => {
      if (input.oneofKind === "sendMessage") sent.push(input.sendMessage)
      return undefined
    }
    await mh.seedDisk()
    await mh.start({ online: false })
    const intent = { kind: "sendText", chatId: makeChatId(10), clientKey: "991", text: "👋", nudge: true, date: 1_790_000_000 } satisfies Intent
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: makeChatId(10), anchor: "latest" } as never)
    mh.intent("n", intent)
    await mh.until(() => mh.results("n").includes("accepted"), "accepted")
    await mh.synced()
    const shown = () => mh.ui.state.rows.get(rowKey("message", optimisticMessageRow(intent, self, 0).id)) as MessageRow | undefined
    expect(shown()).toEqual(optimisticMessageRow(intent, self, intent.date, "n"))
    expect(shown()?.media).toEqual({ kind: "nudge" })
    expect(sent).toEqual([])
    await mh.stop()
    await mh.start()
    await mh.until(() => sent.length > 0, "sent")
    await mh.synced()
    await mh.reconnect()
    expect(sent.map(({ message, media, randomId }) => ({ message, media, randomId }))).toEqual([
      { message: "👋", media: { media: { oneofKind: "nudge", nudge: {} } }, randomId: 991n },
    ])
  })
})
