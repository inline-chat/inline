import { describe, expect, it } from "vitest"
import { memoryStorage } from "../test-fixtures"
import { BOOT_SNAPSHOT_FORMAT, BOOT_SNAPSHOT_KEY, BOOT_SNAPSHOT_SHAPE, type BootSnapshot } from "./format"
import { eraseBootSnapshot, readBootSnapshot, writeBootSnapshot } from "./storage"
import { dialog, uid } from "./test-support"

const client = {
  format: 1,
  queries: [{ sub: 2, query: { kind: "sidebar", mode: "inbox" } }],
  store: { format: 1, revision: 4, lists: [{ sub: 2, keys: ["dialog:1"] as unknown[] }], rows: [dialog(1)] as unknown[] },
}

const snapshot = (extra: Partial<Record<keyof BootSnapshot, unknown>> = {}) => ({
  format: BOOT_SNAPSHOT_FORMAT,
  shape: BOOT_SNAPSHOT_SHAPE,
  user: uid(7),
  savedAt: 1,
  client,
  ...extra,
})

const stored = (value: unknown) => {
  const local = memoryStorage()
  local.setItem(BOOT_SNAPSHOT_KEY, typeof value === "string" ? value : JSON.stringify(value))
  return local
}

describe("reading the boot snapshot", () => {
  it("reads a snapshot written with the same row types", () => {
    const local = stored(snapshot())
    const read = readBootSnapshot(local)
    expect(read.kind).toBe("snapshot")
    if (read.kind === "snapshot") expect(read.snapshot.user).toBe(uid(7))
    expect(local.getItem(BOOT_SNAPSHOT_KEY)).not.toBeNull()
  })

  it("reads one with the sidebar's folders", () => {
    const keys = ["folder:9", "dialog:1"]
    const local = stored(snapshot({ client: { ...client, store: { ...client.store, lists: [{ sub: 2, keys }], rows: [{ kind: "folder", id: "9", title: "Team", order: "a" }, dialog(1)] } } }))
    expect(readBootSnapshot(local).kind).toBe("snapshot")
  })

  it.each([
    ["damaged JSON", "{\"format\": \"inline.boot-snap", "damaged"],
    ["someone else's value", { hello: 1 }, "damaged"],
    ["one written with other row types", snapshot({ shape: "other" }), "shape"],
    ["a user ID that is not one", snapshot({ user: 7 }), "damaged"],
    ["a row without a kind", snapshot({ client: { ...client, store: { ...client.store, rows: [{ id: "1" }] } } }), "damaged"],
    ["a list that is not keys", snapshot({ client: { ...client, store: { ...client.store, lists: [{ sub: 2, keys: [3] }] } } }), "damaged"],
  ])("ignores and removes %s, without throwing", (_name, value, reason) => {
    const local = stored(value)
    expect(readBootSnapshot(local)).toEqual({ kind: "discarded", reason })
    expect(local.getItem(BOOT_SNAPSHOT_KEY)).toBeNull()
    expect(readBootSnapshot(local)).toEqual({ kind: "none" })
  })

  it("erases it unread when a sign-out has not finished", () => {
    const local = stored(snapshot())
    expect(readBootSnapshot(local, { signedOut: () => true })).toEqual({ kind: "discarded", reason: "signedOut" })
    expect(local.getItem(BOOT_SNAPSHOT_KEY)).toBeNull()
  })

  it("treats missing or throwing storage as empty", () => {
    expect(readBootSnapshot(undefined)).toEqual({ kind: "none" })
    const blocked = {
      getItem: () => {
        throw new Error("SecurityError")
      },
      setItem: () => {
        throw new Error("QuotaExceededError")
      },
      removeItem: () => {
        throw new Error("SecurityError")
      },
    }
    expect(readBootSnapshot(blocked)).toEqual({ kind: "none" })
    expect(writeBootSnapshot(blocked, "{}")).toBe(false)
    expect(() => eraseBootSnapshot(blocked)).not.toThrow()
  })

  it("leaves nothing stale when a write is refused", () => {
    const local = stored(snapshot())
    const full = { ...local, setItem: () => {
      throw new Error("QuotaExceededError")
    } }
    expect(writeBootSnapshot(full, JSON.stringify(snapshot({ savedAt: 2 })))).toBe(false)
    expect(local.getItem(BOOT_SNAPSHOT_KEY)).toBeNull()
  })
})
