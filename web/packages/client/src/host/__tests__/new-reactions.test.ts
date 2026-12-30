import { Method } from "@inline-chat/protocol/core"
import { rowKey, type MessageRow, type ResourceValue } from "@inline/core-protocol"
import { chatId as makeChatId, dialogId, userId as makeUserId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * The `newReactions` feed: reactions to the account's own messages that were
 * pushed after the subscription started.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const FEED = 5

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: mh.model.selfUserId, text: "mine" })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "hers" })
  mh.model.postMessage({ chatId: 10n, fromId: mh.model.selfUserId, text: "mine too" })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(FEED, { kind: "newReactions" })
  await mh.until(() => mh.ui.state.lists.has(FEED), "feed subscribed")
  await mh.synced()
  return mh
}

const feed = (mh: ModelHost) => {
  const resource = mh.ui.state.resources.get(FEED) as Extract<ResourceValue, { kind: "newReactions" }> | undefined
  return (resource?.reactions ?? []).map(({ messageId, emoji }) => `${messageId}${emoji}`)
}

describe("newReactions", () => {
  it("lists a reaction to the account's message, in a chat no window shows, with the rows a notification needs", async () => {
    const mh = await boot()
    expect(feed(mh)).toEqual([])
    mh.model.addReaction(10n, 1n, 2n, "👍")
    await mh.until(() => feed(mh).length === 1, "live reaction")
    expect(feed(mh)).toEqual(["1👍"])
    expect((mh.ui.rows(FEED) as MessageRow[]).map((row) => row.text)).toEqual(["mine"])
    expect(mh.ui.state.rows.get(rowKey("chat", makeChatId(10)))).toMatchObject({ title: "Design" })
    expect(mh.ui.state.rows.get(rowKey("dialog", dialogId(10)))).toBeDefined()
    expect(mh.ui.state.rows.get(rowKey("user", makeUserId(2)))).toMatchObject({ firstName: "Ada" })
    expect(mh.transport.rpcs(Method.GET_MESSAGES)).toHaveLength(0)
  })

  it("leaves out the account's own reactions and those to somebody else's messages", async () => {
    const mh = await boot()
    mh.model.addReaction(10n, 2n, 2n, "👍")
    mh.model.addReaction(10n, 1n, mh.model.selfUserId, "🎉")
    mh.model.addReaction(10n, 3n, 2n, "👀")
    await mh.until(() => feed(mh).length === 1, "marker")
    await mh.synced()
    expect(feed(mh)).toEqual(["3👀"])
  })

  it("lists one that is taken back and given again once, and none that was only taken back", async () => {
    const mh = await boot()
    mh.model.addReaction(10n, 1n, 2n, "👍")
    await mh.until(() => feed(mh).length === 1, "live reaction")
    // Pushed again as it is: nothing new.
    mh.model.addReaction(10n, 1n, 2n, "👍")
    await mh.synced()
    expect(feed(mh)).toEqual(["1👍"])
    mh.model.removeReaction(10n, 1n, 2n, "👍")
    await mh.until(() => feed(mh).length === 0, "taken back")
    mh.model.addReaction(10n, 1n, 2n, "👍")
    await mh.until(() => feed(mh).length === 1, "given again")
  })

  it("leaves out what was given while the device was offline", async () => {
    const mh = await boot()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: makeChatId(10), anchor: "latest" })
    await mh.until(() => mh.ui.rows(2).length === 3, "window")
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
    mh.model.addReaction(10n, 1n, 2n, "👍")
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => (mh.ui.rows(2) as MessageRow[])[0]?.reactions?.length === 1, "the open chat reads it")
    await mh.synced()
    expect(feed(mh)).toEqual([])
  })
})
