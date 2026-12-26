import { describe, expect, it, vi } from "vitest"
import { FakeOpfs } from "../../host/__tests__/fake-opfs"
import { testBytes } from "../testing/transfer-server"
import { OpfsByteStore } from "./opfs-byte-store"

/** A Safari before 26: files are written through sync access handles. */
describe.each([
  ["and moves files", true],
  ["and cannot move files", false],
])("a browser without writable streams %s", (_name, moves) => {
  const setup = () => {
    const fs = new FakeOpfs()
    fs.streams = false
    fs.moves = moves
    return { fs, store: new OpfsByteStore(async () => fs.root as unknown as FileSystemDirectoryHandle) }
  }

  it("writes, replaces, renames and lists files, with nothing left over", async () => {
    const { store } = setup()
    const large = testBytes(2_500_000)
    await store.write("a/one", large)
    // Compared at once: `toEqual` looks at each byte by itself.
    expect(Buffer.from((await store.read("a/one"))!).equals(large)).toBe(true)
    await store.write("a/one", testBytes(10))
    expect(await store.read("a/one")).toEqual(testBytes(10))
    await store.write("a/two", testBytes(5))
    await store.rename("a/one", "a/two")
    expect((await store.list("a/")).map(({ path, size }) => [path, size])).toEqual([["a/two", 10]])
  })

  it("appends, and goes back to the last checkpoint", async () => {
    const { store } = setup()
    const bytes = testBytes(300)
    const writer = await store.openWriter("a/part")
    await writer.write(bytes.subarray(0, 100))
    await writer.checkpoint()
    await writer.write(bytes.subarray(100, 200))
    expect(writer.size).toBe(200)
    await writer.abort()
    expect((await store.stat("a/part"))?.size).toBe(100)

    const next = await store.openWriter("a/part", { truncateTo: 50 })
    expect(next.size).toBe(50)
    await next.write(bytes.subarray(50))
    await next.close()
    expect(await store.read("a/part")).toEqual(bytes)
    await expect(next.write(bytes)).rejects.toThrow("closed")
  })

  it("leaves the file as it was when the disk is full", async () => {
    const { fs, store } = setup()
    if (!moves) return
    await store.write("a/one", testBytes(10))
    fs.short = true
    await expect(store.write("a/one", testBytes(20))).rejects.toMatchObject({ name: "QuotaExceededError" })
    fs.short = false
    expect(await store.read("a/one")).toEqual(testBytes(10))
    expect(await store.list("a/")).toHaveLength(1)
  })
})

it("writes in place when the browser refuses the move, so neither the old file nor the new one is lost", async () => {
  const fs = new FakeOpfs()
  fs.streams = false
  fs.moves = true
  const getFile = fs.root.getFileHandle.bind(fs.root)
  vi.spyOn(fs.root, "getFileHandle").mockImplementation(async (...args) => {
    const file = await getFile(...args)
    file.move = () => Promise.reject(new DOMException("locked", "NoModificationAllowedError"))
    return file
  })
  const store = new OpfsByteStore(async () => fs.root as unknown as FileSystemDirectoryHandle)
  await store.write("job", testBytes(10))
  await store.write("job", testBytes(20))
  expect(await store.read("job")).toEqual(testBytes(20))
  expect([...fs.root.children.keys()]).toEqual(["job"])
})
