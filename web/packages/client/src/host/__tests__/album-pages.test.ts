/**
 * Pages of history whose edge falls inside an album. The server completes the
 * album, so such a page has more messages than were asked for: it is still
 * unbroken history, and the next page goes on from its end.
 */
import type { MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { SeededRandom } from "../../testing/rng"
import { ModelHost } from "./model-host"

const CHAT = 1000n
const chat = makeChatId(CHAT)
const PAGE = 20

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

/** `albums`: the size of the album that starts at a message. The chat is not on the device yet. */
const open = async (count: number, albums: ReadonlyMap<number, number>, deleted: readonly number[] = [], anchor: "latest" | { around: number } = "latest") => {
  mh = new ModelHost({ host: { pageSize: PAGE } })
  const host = mh
  await host.seedDisk()
  host.model.addUser(2n, "Ada")
  host.model.addUser(3n, "Lin")
  host.model.addChat({ id: CHAT, title: "Plans", participants: [2n, 3n] })
  let left = 0
  let group = 0n
  for (let id = 1; id <= count; id += 1) {
    const size = albums.get(id)
    if (size) {
      left = size
      group = BigInt(id)
    }
    host.model.postMessage({ chatId: CHAT, fromId: 2n, text: `m${id}`, ...(left > 0 ? { groupedId: group } : {}) })
    left -= 1
  }
  for (const id of deleted) host.model.chats.get(CHAT)!.messages.delete(BigInt(id))
  await host.start()
  host.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: anchor === "latest" ? anchor : { around: makeMessageId(anchor.around) } })
  await host.until(() => host.ui.window(2)?.loading === "none" && host.ui.list(2).length > 0, "open")
  await host.synced()
  return host
}

const shown = (host: ModelHost) =>
  host.ui.list(2).flatMap((key) => {
    const row = host.ui.state.rows.get(key) as MessageRow | undefined
    return row?.kind === "message" ? [Number(row.messageId)] : []
  })

const onServer = (host: ModelHost) => host.model.chatState(CHAT).messages.map(({ id }) => Number(id)).sort((a, b) => a - b)

/** Asks for one more page at an end. False when it brought nothing. */
const more = async (host: ModelHost, range: "older" | "newer") => {
  const before = host.ui.list(2).length
  host.ui.post({ kind: "ensure", sub: 2, range })
  await host.synced()
  await host.until(() => host.ui.window(2)?.loading === "none", "loaded")
  return host.ui.list(2).length > before
}

/** The list has every message the server has between its ends. */
const expectNoHole = (host: ModelHost, why: string) => {
  const list = shown(host)
  expect(list, why).toEqual(onServer(host).filter((id) => id >= list[0]! && id <= list.at(-1)!))
}

describe("a page of history that ends inside an album", () => {
  // 100 messages, 20 a page: pages would start at 81, 61, 41, 21 and 1.
  it.each([
    ["the first page, two of four on each side", 79, 4, 79],
    ["the first page, two of ten on it", 73, 10, 73],
    ["the second page, two of four on each side", 59, 4, 81],
    ["the second page, one of ten on it", 52, 10, 81],
    ["the first message of all", 1, 10, 81],
  ])("goes on to the oldest message: %s", async (_name, start, size, first) => {
    const host = await open(100, new Map([[start, size]]))
    expect(shown(host)[0]).toBe(first)
    let pages = 0
    while (pages < 10 && (await more(host, "older"))) pages += 1
    expect(shown(host)).toEqual(onServer(host))
    expect(pages).toBe(4)
    expect(host.ui.window(2)).toMatchObject({ hasOlder: false, atLatest: true })
  })

  it("goes on to the newest message", async () => {
    // Around 50: 40..60, and 60 is the first of ten.
    const host = await open(100, new Map([[60, 10], [35, 6]]), [], { around: 50 })
    expect(shown(host)).toEqual(onServer(host).filter((id) => id >= 35 && id <= 69))
    let pages = 0
    while (pages < 10 && (await more(host, "newer"))) pages += 1
    expect(shown(host).at(-1)).toBe(100)
    expectNoHole(host, "newer")
    expect(host.ui.window(2)).toMatchObject({ hasNewer: false, atLatest: true })
  })

  it("with albums and deleted messages anywhere, reaches both ends without a hole", async () => {
    let completed = 0
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = new SeededRandom(seed)
      const count = random.int(60, 130)
      const albums = new Map<number, number>()
      for (let id = random.int(1, 6); id <= count; ) {
        const size = random.int(2, 10)
        albums.set(id, size)
        id += size + random.int(0, 6)
      }
      const deleted = Array.from({ length: random.int(0, 12) }, () => random.int(1, count))
      const host = await open(count, albums, deleted, random.bool() ? "latest" : { around: random.int(1, count) })
      for (let page = 0; page < 40; page += 1) {
        expectNoHole(host, `seed ${seed}, page ${page}`)
        const before = shown(host)
        const range = random.bool() ? "older" : "newer"
        const other = range === "older" ? "newer" : "older"
        if (!(await more(host, range)) && !(await more(host, other))) break
        if (shown(host).length - before.length > PAGE) completed += 1
      }
      expect(shown(host), `seed ${seed}`).toEqual(onServer(host))
      expect(host.ui.window(2), `seed ${seed}`).toMatchObject({ hasOlder: false, hasNewer: false })
      await host.dispose()
      mh = undefined
    }
    // The pages this is about did come up.
    expect(completed).toBeGreaterThan(25)
  })
})
