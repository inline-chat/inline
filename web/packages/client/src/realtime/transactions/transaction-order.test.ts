import { Method, type RpcCall } from "@inline-chat/protocol/core"
import { describe, expect, it } from "vitest"
import type { Db } from "../../database"
import { Query, type Transaction } from "./transaction"
import { Transactions } from "./transactions"

const transaction = (name: string): Transaction<{ name: string }> => ({
  method: Method.GET_ME,
  kind: Query(),
  context: { name },
  blockers: [],
  input: () => ({ oneofKind: "getMe", getMe: {} }) as RpcCall["input"],
  apply: (_result, _db: Db) => undefined,
})

const drain = (queue: Transactions): string[] => {
  const ids: string[] = []
  for (;;) {
    const next = queue.dequeue(() => "blocked")
    if (!next) return ids
    ids.push(next.wrapper.id)
  }
}

/**
 * The server numbers a message when it stores it, and starts each call as it
 * arrives, so a send that is retried must go out, and be answered, before the
 * sends queued after it (`SendOrder`; Telegram chains a chat's sends with
 * `invokeAfterMsg` for the same reason).
 */
describe("Transaction order across retries", () => {
  it("a send whose write failed goes out before the ones queued after it", () => {
    const queue = new Transactions()
    queue.enqueue(transaction("a"), { id: "a" })
    queue.enqueue(transaction("b"), { id: "b" })
    expect(queue.dequeue(() => "blocked")?.wrapper.id).toBe("a")
    queue.running("a", 1n)
    queue.requeue("a")
    expect(drain(queue)).toEqual(["a", "b"])
  })

  it("after a reconnect, in-flight and sent work keeps its place ahead of work queued while offline", () => {
    const queue = new Transactions()
    queue.enqueue(transaction("a"), { id: "a" })
    queue.enqueue(transaction("b"), { id: "b" })
    expect(drain(queue)).toEqual(["a", "b"])
    queue.running("a", 1n)
    queue.running("b", 2n)
    queue.ack(1n)
    queue.enqueue(transaction("c"), { id: "c" })
    queue.requeueAll()
    expect(drain(queue)).toEqual(["a", "b", "c"])
  })
})
