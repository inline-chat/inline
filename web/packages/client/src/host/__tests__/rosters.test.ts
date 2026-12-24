import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import { type RosterResource } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * Who is in a chat, for a list that stays subscribed (the chat's header keeps
 * its own): it is asked for again when what was asked can no longer be right.
 */

const plan = makeChatId(10)
const side = makeChatId(11)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

/** The device has `plan` with two people. `side` is a thread it does not have. */
const boot = async (options: { online?: boolean } = {}) => {
  const mh = new ModelHost({ host: { sessionCatalog: true } })
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Plan", participants: [2n, 3n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "start" })
  await mh.seedDisk()
  mh.model.addChat({ id: 11n, title: "Side", participants: [2n, 3n], parent: { chatId: 10n, messageId: 1n } })
  mh.model.importMessage({ id: 1n, chatId: 11n, fromId: 2n, text: "aside", date: 1n, reactions: [] })
  mh.model.setBucketHead("chat:11", 60, 1)
  await mh.start(options)
  return mh
}

const roster = (mh: ModelHost, sub: number) => mh.ui.state.resources.get(sub) as RosterResource | undefined
const people = (mh: ModelHost, sub: number) => mh.ui.list(sub).map((key) => key.split(":").at(-1)).sort()
const asked = (mh: ModelHost) => mh.model.rpcLog.filter((entry) => entry.method === Method.GET_CHAT_PARTICIPANTS).length

describe("the people of a chat", () => {
  it("are here for a chat the device did not have, whichever answer comes first", async () => {
    const mh = await boot()
    // Asked for before the chat itself, so answered before it.
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: side })
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: side, anchor: "latest" })
    await mh.until(() => people(mh, 2).length === 3, "people")
    expect(roster(mh, 2)).toMatchObject({ complete: true, loading: false })
  })

  it("are all back when the account is", async () => {
    const mh = await boot()
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => people(mh, 2).length === 3, "people")
    await mh.synced()
    mh.model.removeSelf(10n)
    await mh.until(() => people(mh, 2).length === 0, "taken away")
    mh.model.addSelf(10n)
    await mh.until(() => people(mh, 2).length === 3, "back")
    expect(roster(mh, 2)).toMatchObject({ complete: true, loading: false })
    // Once more, for the account itself came in while the list was on its way.
    expect(asked(mh)).toBe(3)
  })

  it("are there once the account is let in, for a chat it could not reach before", async () => {
    const mh = await boot()
    mh.model.removeSelf(11n)
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: side })
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: side, anchor: "latest" })
    await mh.until(() => mh.ui.window(3)?.noAccess === true, "refused")
    await mh.synced()
    mh.model.addSelf(11n)
    await mh.until(() => people(mh, 2).length === 3, "people")
    expect(roster(mh, 2)?.failed).toBeUndefined()
  })

  it("come on the next connection when they were asked for offline", async () => {
    const mh = await boot({ online: false })
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: plan })
    await mh.time.settle()
    expect(asked(mh)).toBe(0)
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => people(mh, 2).length === 3, "people")
  })

  it("are asked for again on the next connection when the server could not answer", async () => {
    const mh = await boot()
    let broken = true
    mh.fail = (input) => (broken && input.oneofKind === "getChatParticipants" ? RpcError_Code.INTERNAL_ERROR : undefined)
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => roster(mh, 2)?.failed === true, "failed")
    broken = false
    await mh.transport.disconnect()
    await mh.until(() => people(mh, 2).length === 3, "people")
    expect(roster(mh, 2)?.failed).toBeUndefined()
  })

  it("are asked for again after an absence so long that the changes since are gone", async () => {
    const mh = await boot()
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => people(mh, 2).length === 3, "people")
    await mh.synced()
    await mh.stop()
    // Bo leaves, among more than the server keeps.
    mh.model.chats.get(10n)!.participants = [1n, 2n]
    for (let i = 0; i < 40; i++) mh.model.postMessage({ chatId: 10n, fromId: 2n, text: `later ${i}` })
    mh.model.pruneJournal("chat:10", mh.model.bucketSeq("chat:10") - 5)
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "chatParticipants", chatId: plan })
    await mh.until(() => people(mh, 2).length === 2, "without Bo")
    expect(roster(mh, 2)).toMatchObject({ complete: true, loading: false })
  })
})
