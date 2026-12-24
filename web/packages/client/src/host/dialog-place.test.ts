import { chatId as makeChatId, dialogId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { Db } from "../database"
import { DbObjectKind, type Dialog } from "../database/models"
import { dialogPlace, orderBetween } from "./dialog-place"

describe("an order between two", () => {
  it("lies between them, at any depth and at both ends", () => {
    let seed = 7
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const orders: string[] = [orderBetween(undefined, undefined)!]
    for (let step = 0; step < 400; step++) {
      const at = Math.floor(random() * (orders.length + 1))
      const order = orderBetween(orders[at - 1], orders[at])
      expect(order).toBeDefined()
      orders.splice(at, 0, order!)
    }
    expect([...orders].sort()).toEqual(orders)
    expect(new Set(orders).size).toBe(orders.length)
  })

  it("is what the server and the Mac make", () => {
    expect(orderBetween(undefined, undefined)).toBe("U")
    expect(orderBetween("U", undefined)).toBe("j")
    expect(orderBetween(undefined, "U")).toBe("F")
    expect(orderBetween("U", "V")).toBe("UU")
  })

  it("is none where there is no room, where the two are out of order, and beside an order this device made up", () => {
    expect(orderBetween("a", "a0")).toBeUndefined()
    expect(orderBetween("b", "a")).toBeUndefined()
    expect(orderBetween("a", "a")).toBeUndefined()
    expect(orderBetween("~local:pin:1", undefined)).toBeUndefined()
    expect(orderBetween("", "a")).toBeUndefined()
    // The server takes 128 characters.
    expect(orderBetween("a".repeat(128), `${"a".repeat(127)}b`)).toBeUndefined()
  })
})

describe("a chat's new place in the sidebar", () => {
  const boot = (dialogs: Partial<Dialog>[]) => {
    const db = new Db({ autoHydrate: false })
    dialogs.forEach((dialog, index) =>
      db.insert({
        kind: DbObjectKind.Dialog,
        id: dialogId(-(index + 1)),
        chatId: makeChatId(index + 1),
        peerThreadId: makeChatId(index + 1),
        open: true,
        pinned: false,
        ...dialog,
      } as Dialog),
    )
    return db
  }
  const chat = makeChatId

  it("is one order between its neighbors, and nothing else when it stays among its own", () => {
    const db = boot([{ order: "B" }, { order: "D" }, { order: "F" }])
    expect(dialogPlace(db, { chatId: chat(3), pinned: false, after: chat(1), before: chat(2) })).toEqual({ order: "C" })
    expect(dialogPlace(db, { chatId: chat(3), pinned: false, before: chat(1) })).toEqual({ order: "5" })
    expect(dialogPlace(db, { chatId: chat(1), pinned: false, after: chat(3) })).toEqual({ order: "c" })
  })

  it("pins a chat put among the pinned ones, and unpins one put among the others", () => {
    const db = boot([{ pinned: true, pinnedOrder: "B", order: "x" }, { pinned: true, pinnedOrder: "D", order: "a" }, { order: "F" }])
    expect(dialogPlace(db, { chatId: chat(3), pinned: true, after: chat(1), before: chat(2) })).toEqual({ pinned: true, pinnedOrder: "C" })
    expect(dialogPlace(db, { chatId: chat(1), pinned: false, after: chat(3) })).toEqual({ pinned: false, order: "c" })
    expect(dialogPlace(db, { chatId: chat(1), pinned: true, after: chat(2) })).toEqual({ pinnedOrder: "b" })
  })

  it("keeps a chat that was only on screen because it is open: it becomes one of the list", () => {
    const db = boot([{ order: "B" }, { open: false }])
    expect(dialogPlace(db, { chatId: chat(2), pinned: false, after: chat(1) })).toEqual({ pinned: false, order: "a" })
  })

  it("is none beside a chat that left, changed lanes or has no order", () => {
    const db = boot([{ order: "B" }, { pinned: true, pinnedOrder: "D" }, {}, { order: "~local:4" }, { order: "F" }])
    expect(dialogPlace(db, { chatId: chat(5), pinned: false, after: chat(9) })).toBeUndefined()
    expect(dialogPlace(db, { chatId: chat(5), pinned: false, after: chat(2) })).toBeUndefined()
    expect(dialogPlace(db, { chatId: chat(5), pinned: false, after: chat(3) })).toBeUndefined()
    expect(dialogPlace(db, { chatId: chat(5), pinned: false, after: chat(4) })).toBeUndefined()
    expect(dialogPlace(db, { chatId: chat(9), pinned: false, after: chat(1) })).toBeUndefined()
  })
})
