import { expect, it, vi } from "vitest"
import { MemoryByteStore } from "./byte-store"
import { makingRoom } from "./room-store"

const full = () => Object.assign(new Error("no room"), { name: "QuotaExceededError" })
const text = async (store: MemoryByteStore, path: string) => new TextDecoder().decode(await store.read(path))
const bytes = new TextEncoder().encode("mine")

it("makes room once for a write the disk has no space for", async () => {
  const disk = new MemoryByteStore()
  const store = makingRoom(disk, async () => 10)
  vi.spyOn(disk, "write").mockRejectedValueOnce(full())
  await store.write("a/b", bytes)
  expect(await text(disk, "a/b")).toBe("mine")
})

it("says the disk is full when there was nothing to free, or it did not help, and leaves other errors alone", async () => {
  const disk = new MemoryByteStore()
  const write = vi.spyOn(disk, "write").mockRejectedValue(full())
  await expect(makingRoom(disk, async () => 0).write("a/b", bytes)).rejects.toMatchObject({ name: "QuotaExceededError" })
  expect(write).toHaveBeenCalledTimes(1)
  await expect(makingRoom(disk, async () => 10).write("a/b", bytes)).rejects.toMatchObject({ name: "QuotaExceededError" })
  expect(write).toHaveBeenCalledTimes(3)
  write.mockRejectedValue(new Error("closed"))
  const makeRoom = vi.fn(async () => 10)
  await expect(makingRoom(disk, makeRoom).write("a/b", bytes)).rejects.toThrow("closed")
  expect(makeRoom).not.toHaveBeenCalled()
})
