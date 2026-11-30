import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { files, users } from "@in/server/db/schema"
import { DataTaskSkip } from "../dataTask"
import task from "./2026-11-29-profile-photo-graphs"

describe("2026-11-29-profile-photo-graphs", () => {
  setupTestLifecycle()

  test("selects users with an original and no graph, and skips items that changed or can't render", async () => {
    const person = await testUtils.createUser("graph-backfill-person@example.test")
    const none = await testUtils.createUser("graph-backfill-none@example.test")
    const [file] = await db.insert(files).values({
      fileUniqueId: "INP_graph_backfill", userId: person.id, fileType: "photo", fileSize: 10,
    }).returning()
    await db.update(users).set({ photoFileId: file!.id }).where(eq(users.id, person.id))

    const items = await task.select(db)
    expect(items.map((item) => item.key)).toEqual([`user:${person.id}`])
    expect(items[0]?.tier).toBe("person")
    expect(items.some((item) => item.key === `user:${none.id}`)).toBe(false)

    // The original has no stored bytes here, so the item skips and the user keeps the original.
    await expect(db.transaction((tx) => task.apply(tx, items[0]!))).rejects.toBeInstanceOf(DataTaskSkip)

    // A photo changed after the plan skips too.
    await db.update(users).set({ photoFileId: null }).where(eq(users.id, person.id))
    await expect(db.transaction((tx) => task.apply(tx, items[0]!))).rejects.toThrow("photo changed since the plan")
    expect((await db.select().from(users).where(eq(users.id, person.id)))[0]?.photoId).toBeNull()
  })
})
