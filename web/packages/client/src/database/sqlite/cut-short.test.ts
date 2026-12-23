import { readFile } from "node:fs/promises"
import { chatId, messageId, userId } from "@inline/ids"
import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { FakeOpfs } from "../../host/__tests__/fake-opfs"
import { DbObjectKind, messageKey, type Message, type User } from "../models"
import type { InlinePersistenceOperation } from "../persistence"
import { SQLitePersistenceStore } from "./SQLitePersistenceStore"

/**
 * The worker's process ends in the middle of a commit: at each write SQLite
 * makes, in turn. The next start finds all of the commit or none of it. On
 * the SAH-pool VFS the app ships, with the journal it keeps between commits.
 */

let sqlite3: Sqlite3Static
let workers = 0

beforeAll(async () => {
  const dist = new URL("../../../node_modules/@sqlite.org/sqlite-wasm/dist/", import.meta.url)
  const { default: initialize } = (await import(/* @vite-ignore */ new URL("index.mjs", dist).href)) as {
    default: (module: object) => Promise<Sqlite3Static>
  }
  sqlite3 = await initialize({ wasmBinary: await readFile(new URL("sqlite3.wasm", dist)) })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A worker starts on this disk. */
const start = async (disk: FakeOpfs) => {
  disk.install()
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: `worker-${++workers}`, directory: "/replica", initialCapacity: 6 })
  const store = new SQLitePersistenceStore(async () => new pool.OpfsSAHPoolDb("/replica.sqlite3"))
  return { store, db: await store.database(), files: () => pool.getFileNames().sort() }
}

const MESSAGES = 40
/** One commit that touches many pages: a person's name, and every message of a chat. */
const commit = (text: string): InlinePersistenceOperation[] => [
  { type: "put", object: { kind: DbObjectKind.User, id: userId(1), firstName: text } as User },
  ...Array.from({ length: MESSAGES }, (_, index): InlinePersistenceOperation => {
    const id = messageId(index + 1)
    return {
      type: "put",
      object: {
        kind: DbObjectKind.Message,
        id: messageKey(chatId(10), id),
        chatId: chatId(10),
        messageId: id,
        fromId: userId(1),
        out: false,
        date: index,
        message: `${text} ${"long ".repeat(60)}`,
      } as Message,
    }
  }),
]

const stored = async ({ store, db }: Awaited<ReturnType<typeof start>>) => {
  expect(db.selectValue("PRAGMA integrity_check")).toBe("ok")
  const [user] = (await store.collection(DbObjectKind.User).getAll()) as User[]
  const messages = (await store.collection(DbObjectKind.Message).getAll()) as Message[]
  expect(messages).toHaveLength(MESSAGES)
  expect(new Set(messages.map((message) => message.message?.split(" ")[0]))).toEqual(new Set([user!.firstName]))
  return user!.firstName
}

describe("a commit cut short", () => {
  it("at any write leaves all of it or none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const disk = new FakeOpfs()
    const first = await start(disk)
    await first.store.write(commit("before"))
    expect(first.db.selectValue("PRAGMA journal_mode")).toBe("persist")
    expect(first.files()).toEqual(["/replica.sqlite3", "/replica.sqlite3-journal"])

    const found: Array<string | undefined> = []
    for (let writes = 0; ; writes += 1) {
      const copy = disk.copy()
      const worker = await start(copy)
      let left = writes
      copy.write = () => {
        if (left === 0) throw new DOMException("gone", "InvalidStateError")
        left -= 1
      }
      const done = await worker.store.write(commit("after")).then(
        () => true,
        () => false,
      )
      // The process is gone: nothing it still wanted to write or roll back reached the disk.
      copy.write = undefined
      const name = await stored(await start(copy))
      expect(name).toBe(done ? "after" : name)
      found.push(name)
      if (done) break
    }
    // Many places to stop at, nothing kept until the last few.
    expect(found.length).toBeGreaterThan(20)
    expect(found[0]).toBe("before")
    expect(found.indexOf("after")).toBeGreaterThan(found.length - 4)
  })
})
