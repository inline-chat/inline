/**
 * Reactions are pushed live and never replayed by sync, so what changed while
 * the device was away is only in a fresh read of the message: a chat that is
 * open reads its messages again when the connection is back, one opened later
 * when it opens.
 */
import { Method } from "@inline-chat/protocol/core"
import type { MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const design = makeChatId(10)

const boot = async (setup?: (mh: ModelHost) => void) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "two" })
  setup?.(mh)
  await mh.seedDisk()
  await mh.start()
  await mh.synced()
  return mh
}

const openChat = (mh: ModelHost, subscription = 2) =>
  mh.ui.subscribeTo(subscription, { kind: "chatWindow", chatId: design, anchor: "latest" })

const reactionsOf = (mh: ModelHost, text: string, subscription = 2) =>
  ((mh.ui.rows(subscription) as MessageRow[]).find((row) => row.text === text)?.reactions ?? []).map(({ emoji, count }) => `${emoji}${count}`)

const goOffline = async (mh: ModelHost) => {
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
  await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
}
const goOnline = async (mh: ModelHost) => {
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
  await mh.until(() => mh.ui.core(1)?.connection === "connected", "online")
}

describe("reactions that changed while the device was away", () => {
  it("shows in an open chat once the connection is back", async () => {
    const mh = await boot()
    openChat(mh)
    await mh.until(() => (mh.ui.rows(2) as MessageRow[]).length === 2, "window")
    mh.model.addReaction(10n, 1n, 2n, "👍")
    await mh.until(() => reactionsOf(mh, "one").length === 1, "live reaction")

    await goOffline(mh)
    mh.model.removeReaction(10n, 1n, 2n, "👍")
    mh.model.addReaction(10n, 2n, 2n, "🎉")
    await goOnline(mh)
    await mh.until(() => reactionsOf(mh, "two").length === 1, "the new reaction")
    expect(reactionsOf(mh, "two")).toEqual(["🎉1"])
    expect(reactionsOf(mh, "one")).toEqual([])
  })

  it("asks once per connection, and not when the window's own page is on its way", async () => {
    const mh = await boot()
    openChat(mh)
    await mh.until(() => (mh.ui.rows(2) as MessageRow[]).length === 2, "window")
    await mh.synced()
    // Opened on this connection: its page has everything.
    expect(mh.transport.rpcs(Method.GET_MESSAGES)).toHaveLength(0)
    await goOffline(mh)
    await goOnline(mh)
    await mh.synced()
    expect(mh.transport.rpcs(Method.GET_MESSAGES)).toHaveLength(1)
    expect(mh.transport.rpcs(Method.GET_CHAT_HISTORY)).toHaveLength(1)

    // Opened without a connection: the page it asked for then is answered on the next one.
    mh.ui.post({ kind: "unsubscribe", sub: 2 })
    await goOffline(mh)
    openChat(mh, 3)
    await mh.until(() => (mh.ui.rows(3) as MessageRow[]).length === 2, "window offline")
    await goOnline(mh)
    await mh.synced()
    expect(mh.transport.rpcs(Method.GET_MESSAGES)).toHaveLength(1)
    expect(mh.transport.rpcs(Method.GET_CHAT_HISTORY)).toHaveLength(2)
  })

  it("shows in a chat that opens later", async () => {
    const mh = await boot((host) => host.model.addReaction(10n, 1n, 2n, "👍"))
    await goOffline(mh)
    mh.model.removeReaction(10n, 1n, 2n, "👍")
    await goOnline(mh)
    openChat(mh)
    await mh.until(() => (mh.ui.rows(2) as MessageRow[]).length === 2, "window")
    await mh.synced()
    expect(reactionsOf(mh, "one")).toEqual([])
  })

  it("does not bring back one that was taken back while the chat was not loaded", async () => {
    const mh = await boot()
    mh.model.addReaction(10n, 1n, 2n, "👍")
    mh.model.removeReaction(10n, 1n, 2n, "👍")
    await mh.synced()
    // Offline, the device's own copy is all there is.
    await goOffline(mh)
    openChat(mh)
    await mh.until(() => (mh.ui.rows(2) as MessageRow[]).length === 2, "window")
    expect(reactionsOf(mh, "one")).toEqual([])
  })
})
