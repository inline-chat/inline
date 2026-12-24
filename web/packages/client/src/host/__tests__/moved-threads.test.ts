import type { ServerProtocolMessage } from "@inline-chat/protocol/core"
import type { DialogRow } from "@inline/core-protocol"
import { spaceId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { ModelHost } from "./model-host"

/**
 * Threads that move between spaces, or home: one is listed where it is now.
 * The notice of a move has no sequence. The chat in it says when it is from.
 */

let mh: ModelHost
afterEach(() => mh.dispose())

const OLD = 50n
const NEW = 51n

/** The account has a thread in one space. Subscription 2 is the whole sidebar, 3 and 4 are the two spaces. */
const boot = async () => {
  mh = new ModelHost({ host: { sessionCatalog: true } })
  mh.model.addUser(2n, "Ada")
  mh.model.addSpace(OLD, "Old")
  mh.model.addSpace(NEW, "New")
  mh.model.addChat({ id: 10n, title: "Plan", participants: [2n], spaceId: OLD })
  mh.model.requireDialog(10n).open = true
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "one" })
  await mh.seedDisk(
    [OLD, NEW].map((id) => ({ kind: DbObjectKind.Space, id: spaceId(id), name: `Space ${id}`, creator: false, date: 1 }) as const),
  )
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
  mh.ui.subscribeTo(3, { kind: "sidebar", mode: "all", spaceId: spaceId(OLD) })
  mh.ui.subscribeTo(4, { kind: "sidebar", mode: "all", spaceId: spaceId(NEW) })
  await mh.synced()
  expect(lists()).toEqual([["10"], ["10"], []])
}

const lists = () => [2, 3, 4].map((sub) => mh.ui.rows(sub).map((row) => (row as DialogRow).chatId))

/** Now, and after a reconnect. */
const listed = async (expected: string[][]) => {
  await mh.synced()
  expect(lists()).toEqual(expected)
  await mh.reconnect()
  expect(lists()).toEqual(expected)
}

/** What the server sends during `change` arrives with the last first. */
const swapped = async (change: () => void) => {
  mh.transport.hold()
  change()
  await mh.transport.release(mh.transport.held().map((_, index) => index).reverse())
}

describe("a thread that moves to another space", () => {
  it("is listed there, and stays when the account leaves the one it was in", async () => {
    await boot()
    mh.model.moveChat(10n, NEW)
    await listed([["10"], [], ["10"]])

    mh.model.spaces.delete(OLD)
    mh.model.recordForAccount({ oneofKind: "spaceMemberDelete", spaceMemberDelete: { spaceId: OLD, userId: 1n } })
    await listed([["10"], [], ["10"]])
  })

  it("is listed there when it moved while the device was away", async () => {
    await boot()
    await mh.transport.disconnect("away")
    mh.model.moveChat(10n, NEW)
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "connected")
    await listed([["10"], [], ["10"]])
  })

  it("is listed there when an answer from before the move comes after it", async () => {
    await boot()
    const answer = mh.late("getChat")
    mh.ui.subscribeTo(5, { kind: "chat", chatId: "10" as never })
    await mh.until(answer.held, "asked")
    mh.model.moveChat(10n, NEW)
    await mh.time.advance(1_000)
    await answer.arrive()
    await listed([["10"], [], ["10"]])
  })

  it("is listed where it went last when the notices of two moves come swapped", async () => {
    await boot()
    await swapped(() => {
      mh.model.moveChat(10n, NEW)
      mh.model.moveChat(10n, undefined)
    })
    await listed([["10"], [], []])
  })
})

describe("the notice of a move, about a chat that is not here", () => {
  it("brings nothing back, not for a moment, when the account was just taken out of it", async () => {
    await boot()
    let notice: ServerProtocolMessage | undefined
    mh.endpoint.interceptor = ({ message }) => {
      notice = message
      return "drop"
    }
    mh.model.moveChat(10n, NEW)
    mh.endpoint.interceptor = () => "deliver"
    mh.model.removeSelf(10n)
    await mh.synced()
    expect(lists()).toEqual([[], [], []])

    const seen = new Set<number>()
    mh.ui.observe(() => void seen.add(lists()[0]!.length))
    await mh.transport.deliver(notice!)
    await listed([[], [], []])
    expect(seen).not.toContain(1)
  })

  it("brings the chat when the account was just added to it", async () => {
    await boot()
    mh.model.removeSelf(10n)
    await mh.synced()
    expect(lists()).toEqual([[], [], []])
    await swapped(() => {
      mh.model.addSelf(10n)
      mh.model.moveChat(10n, NEW)
    })
    await listed([["10"], [], ["10"]])
  })
})
