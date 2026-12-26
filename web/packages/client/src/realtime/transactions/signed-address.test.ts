import { describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { Db } from "../../database"
import { userId } from "@inline/ids"
import { upsertUser } from "./mappers"
import { settledAddress } from "./signed-address"

const DAY = 24 * 60 * 60
const now = Date.UTC(2026, 11, 26)
const address = (days: number, id = "INP1", host = "api.inline.chat") => {
  const exp = now / 1_000 + days * DAY
  return `https://${host}/file?id=${id}&exp=${exp}&sig=s${exp}`
}

describe("settledAddress", () => {
  it("keeps the address of a file while its signature lasts for more than a day", () => {
    expect(settledAddress(address(5), address(7), now)).toBe(address(5))
    expect(settledAddress(address(1.01), address(7), now)).toBe(address(1.01))
  })

  it("takes the new one over in the last day, and after it", () => {
    expect(settledAddress(address(1), address(7), now)).toBe(address(7))
    expect(settledAddress(address(-3), address(7), now)).toBe(address(7))
  })

  it("takes the address of another file or another server", () => {
    expect(settledAddress(address(5), address(7, "INP2"), now)).toBe(address(7, "INP2"))
    expect(settledAddress(address(5), address(7, "INP1", "cdn.inline.chat"), now)).toBe(address(7, "INP1", "cdn.inline.chat"))
  })

  it("leaves addresses that are not signed alone", () => {
    expect(settledAddress("https://cdn/a.png", "https://cdn/b.png", now)).toBe("https://cdn/b.png")
    expect(settledAddress(undefined, address(7), now)).toBe(address(7))
    expect(settledAddress(address(5), undefined, now)).toBeUndefined()
    expect(settledAddress("not an address", address(7), now)).toBe(address(7))
  })

  it("a person's photo keeps its address when the same photo comes again, and changes with the photo", () => {
    const db = new Db({ autoHydrate: false })
    const soon = Math.floor(Date.now() / 1_000)
    const url = (id: string, days: number) => `https://api.inline.chat/file?id=${id}&exp=${soon + days * DAY}&sig=${days}`
    const store = (id: string, days: number, min = false) =>
      upsertUser(db, { id: 7n, firstName: "Ava", min, profilePhoto: { fileUniqueId: id, cdnUrl: url(id, days) } } as never)
    const stored = () => db.get(db.ref(DbObjectKind.User, userId(7)))?.profilePhoto?.cdnUrl
    store("INP1", 6)
    store("INP1", 7)
    store("INP1", 7, true)
    expect(stored()).toBe(url("INP1", 6))
    store("INP2", 7)
    expect(stored()).toBe(url("INP2", 7))
  })

  it("a copy that names the same photo without its address leaves the address", () => {
    const db = new Db({ autoHydrate: false })
    const store = (photo: bigint, cdnUrl?: string) => upsertUser(db, { id: 7n, firstName: "Ava", profilePhoto: { photoId: photo, cdnUrl } } as never)
    const stored = () => db.get(db.ref(DbObjectKind.User, userId(7)))?.profilePhoto?.cdnUrl
    store(1n, "https://cdn/a.png")
    store(1n)
    expect(stored()).toBe("https://cdn/a.png")
    store(2n)
    expect(stored()).toBeUndefined()
  })
})
