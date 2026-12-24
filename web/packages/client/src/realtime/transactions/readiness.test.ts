import { Method, type InputPeer, type RpcCall } from "@inline-chat/protocol/core"
import { chatId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { chatOfContext } from "./helpers"
import { Query, type Transaction } from "./transaction"
import { Transactions } from "./transactions"

const about = (context: unknown): Transaction => ({
  method: Method.GET_ME,
  kind: Query(),
  context,
  input: () => ({ oneofKind: "getMe", getMe: {} }) as RpcCall["input"],
  apply: () => undefined,
})
const chatPeer: InputPeer = { type: { oneofKind: "chat", chat: { chatId: 901n } } }
const userPeer: InputPeer = { type: { oneofKind: "user", user: { userId: 7n } } }

describe("what is about a chat that is still being made", () => {
  it("waits, and holds up nothing else", () => {
    const queue = new Transactions()
    let made = false
    const next = () => queue.dequeue(({ context }) => (chatOfContext(context) === "901" && !made ? "waiting" : "ready"))
    queue.enqueue(about({ peerId: chatPeer }), { id: "read" })
    queue.enqueue(about({ chatId: chatId(5) }), { id: "other" })
    expect(next()).toMatchObject({ state: "ready", wrapper: { id: "other" } })
    expect(next()).toBeNull()
    made = true
    expect(next()).toMatchObject({ state: "ready", wrapper: { id: "read" } })
  })

  it("fails with it, without going out", () => {
    const queue = new Transactions()
    queue.enqueue(about({ peerId: chatPeer }), { id: "read" })
    expect(queue.dequeue(() => "failed")).toMatchObject({ state: "failed", wrapper: { id: "read" } })
    expect(queue.dequeue()).toBeNull()
  })

  it("is known by the chat a call names, or by the peer it goes to", () => {
    expect(chatOfContext({ chatId: chatId(5), peerId: chatPeer })).toBe("5")
    expect(chatOfContext({ peerId: chatPeer })).toBe("901")
    for (const context of [{ peerId: userPeer }, { peerId: undefined }, {}, undefined]) expect(chatOfContext(context)).toBeUndefined()
  })
})

it("only work that has not gone out can be taken from the queue", () => {
  const queue = new Transactions()
  queue.enqueue(about({}), { id: "queued" })
  expect(queue.cancelQueued(({ id }) => id === "queued")).toMatchObject([{ id: "queued" }])
  queue.enqueue(about({}), { id: "sent" })
  expect(queue.dequeue()).toMatchObject({ state: "ready", wrapper: { id: "sent" } })
  expect(queue.cancelQueued(({ id }) => id === "sent")).toEqual([])
})
