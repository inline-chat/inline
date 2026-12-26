import type { Update } from "@inline-chat/protocol/core"
import type { ComposeSuggestionResource, Intent } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { chatPeer } from "../../testing/server-model/protocol"
import { ModelHost } from "./model-host"

/** A bot's suggested next message, through the real host: one per chat, stale once the chat moved on. */

const chat = makeChatId(10)
const BOT = 2n

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(BOT, "Codex")
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Checkout", participants: [BOT, 3n] })
  for (const text of ["Hi", "Fix it", "Done"]) mh.model.postMessage({ chatId: 10n, fromId: BOT, text })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(5, { kind: "composeSuggestion", chatId: chat })
  await mh.synced()
  const suggest = async (text: string, after?: bigint, userId = BOT) => {
    const composeSuggestion = { userId, peerId: chatPeer(10n), text, ...(after !== undefined ? { afterMessageId: after } : {}) }
    await mh.transport.pushUpdates([{ update: { oneofKind: "composeSuggestion", composeSuggestion } } as Update])
    await mh.synced()
  }
  const says = async (fromId: bigint, message: string) => {
    mh.model.postMessage({ chatId: 10n, fromId, text: message })
    await mh.synced()
  }
  return { mh, suggest, says, text: () => (mh.ui.state.resources.get(5) as ComposeSuggestionResource).text }
}

describe("a suggested message", () => {
  it("is shown trimmed, replaced by the next one, and taken back only by its bot", async () => {
    const { suggest, text } = await boot()
    expect(text()).toBeUndefined()
    await suggest(" Run the tests \n", 3n)
    expect(text()).toBe("Run the tests")
    await suggest("", undefined, 3n)
    expect(text()).toBe("Run the tests")
    await suggest("Ship it", 3n)
    expect(text()).toBe("Ship it")
    await suggest("")
    expect(text()).toBeUndefined()
  })

  it("stays for the bot's own messages and ends with anyone else's", async () => {
    const { suggest, says, text } = await boot()
    await suggest("Ship it", 3n)
    await says(BOT, "One more thing")
    expect(text()).toBe("Ship it")
    await says(3n, "Wait")
    expect(text()).toBeUndefined()
    // Late: it answers a message from before that.
    await suggest("Ship it", 4n)
    expect(text()).toBeUndefined()
    await suggest("Why?", 5n)
    expect(text()).toBe("Why?")
    // The same without the message it follows.
    await suggest("What for?")
    await says(3n, "Never mind")
    expect(text()).toBeUndefined()
  })

  it("ends with this device's own send, and when dismissed", async () => {
    const { mh, suggest, text } = await boot()
    await suggest("Ship it", 3n)
    mh.intent("d", { kind: "dismissSuggestion", chatId: chat })
    await mh.until(() => mh.results("d").includes("confirmed"), "confirmed")
    await mh.synced()
    expect(text()).toBeUndefined()
    await suggest("Ship it", 3n)
    const intent = { kind: "sendText", chatId: chat, clientKey: "71", text: "👋", nudge: true, date: 1_790_000_000 } satisfies Intent
    mh.intent("s", intent)
    await mh.until(() => text() === undefined, "ended by the send")
  })
})
