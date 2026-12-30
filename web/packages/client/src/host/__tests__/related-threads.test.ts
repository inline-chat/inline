import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import { rowKey, type ChatRow, type MessageRow, type RelatedThreadsResource } from "@inline/core-protocol"
import { chatId as makeChatId, userId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { ModelHost } from "./model-host"

/**
 * `relatedThreads` against the real host: the threads started in a chat, the
 * device's at once and then the server's pages, and those shared with a
 * person.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const design = makeChatId(10)
const direct = makeChatId(50)

const titles = (mh: ModelHost, sub: number) => (mh.ui.rows(sub) as ChatRow[]).map((row) => row.title)
const state = (mh: ModelHost, sub: number) => {
  const value = mh.ui.state.resources.get(sub)
  return value?.kind === "relatedThreads" ? (value as RelatedThreadsResource) : undefined
}
const asked = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length

const boot = async (options: { online?: boolean; threads?: number } = {}) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.addChat({ id: 11n, title: "Here already", participants: [2n], parent: { chatId: 10n, messageId: 1n }, createdAt: 5n })
  mh.model.importMessage({ id: 1n, chatId: 11n, fromId: 2n, text: "first", date: 100n, reactions: [] })
  await mh.seedDisk([{ kind: DbObjectKind.Chat, id: direct, title: "Ada", peerUserId: userId(2) }])
  // Started while this device was away; their last messages go the other way than their IDs.
  for (let index = 0; index < (options.threads ?? 2); index += 1) {
    const id = 20n + BigInt(index)
    mh.model.addChat({ id, title: `Thread ${id}`, participants: [2n], parent: { chatId: 10n, messageId: 1n }, createdAt: 5n })
    mh.model.importMessage({ id: 1n, chatId: id, fromId: 2n, text: `in ${id}`, date: 1_000n - id, reactions: [] })
  }
  await mh.start({ online: options.online ?? true })
  return mh
}

describe("relatedThreads", () => {
  it("lists the device's threads of a chat at once, and the server's once their last messages are here, latest first", async () => {
    const mh = await boot({ online: false })
    const lists: string[] = []
    mh.ui.observe(() => {
      const now = titles(mh, 5).join()
      if (state(mh, 5) && lists.at(-1) !== now) lists.push(now)
    })
    mh.ui.subscribeTo(5, { kind: "relatedThreads", chatId: design })
    await mh.until(() => state(mh, 5) != null, "first result")
    expect(titles(mh, 5)).toEqual(["Here already"])
    expect(state(mh, 5)).toEqual({ kind: "relatedThreads", loading: false, hasMore: true, fetched: false })

    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => state(mh, 5)?.fetched === true, "the server's page")
    expect(state(mh, 5)).toEqual({ kind: "relatedThreads", loading: false, hasMore: false, fetched: true })
    // In one step: no list in another order on the way.
    expect(lists).toEqual(["Here already", "Thread 20,Thread 21,Here already"])
    const [first] = mh.ui.rows(5) as ChatRow[]
    const last = mh.ui.state.rows.get(rowKey("message", first!.lastMessageRowId!)) as MessageRow | undefined
    expect(last?.text).toBe("in 20")
  })

  it("asks for the next page only when wanted, and says when there are no more", async () => {
    const mh = await boot({ threads: 31 })
    mh.ui.subscribeTo(5, { kind: "relatedThreads", chatId: design })
    await mh.until(() => state(mh, 5)?.fetched === true, "first page")
    expect(titles(mh, 5)).toHaveLength(31)
    expect(state(mh, 5)).toMatchObject({ hasMore: true, loading: false })
    mh.ui.post({ kind: "ensure", sub: 5, range: "older" })
    await mh.until(() => state(mh, 5)?.hasMore === false, "last page")
    expect(titles(mh, 5)).toHaveLength(32)
    expect(asked(mh, Method.GET_THREAD_SUBTHREADS)).toBe(2)
  })

  it("says that a page failed, and asks again on request", async () => {
    const mh = await boot()
    mh.fail = (input) => (input.oneofKind === "getThreadSubthreads" ? RpcError_Code.INTERNAL_ERROR : undefined)
    mh.ui.subscribeTo(5, { kind: "relatedThreads", chatId: design })
    await mh.until(() => state(mh, 5)?.failed === true, "refused")
    expect(titles(mh, 5)).toEqual(["Here already"])
    mh.fail = undefined
    mh.ui.post({ kind: "ensure", sub: 5, range: "older" })
    await mh.until(() => state(mh, 5)?.fetched === true, "answered")
    expect(state(mh, 5)?.failed).toBeUndefined()
    expect(titles(mh, 5)).toHaveLength(3)
  })

  it("lists the threads shared with a direct chat's person, as the server orders them", async () => {
    const mh = await boot()
    mh.respond = (_method, input) =>
      input.oneofKind === "getCommonChats" && input.getCommonChats.userId !== 2n ? { error: { code: RpcError_Code.BAD_REQUEST, message: "somebody else" } } : undefined
    mh.ui.subscribeTo(5, { kind: "relatedThreads", chatId: direct })
    await mh.until(() => state(mh, 5)?.fetched === true, "the server's page")
    expect(asked(mh, Method.GET_COMMON_CHATS)).toBe(1)
    expect(titles(mh, 5)).toEqual(["Design", "Thread 20", "Thread 21", "Here already"])
  })
})
