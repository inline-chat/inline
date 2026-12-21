import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { codeFileName, devOutboxDir, recordDevEmail, recordDevPush } from "./devOutbox"

describe("dev outbox", () => {
  it("is on only for a development server with a directory", () => {
    expect(devOutboxDir({ INLINE_DEV_OUTBOX: "/tmp/x" }, "development")).toBe("/tmp/x")
    expect(devOutboxDir({ INLINE_DEV_OUTBOX: "/tmp/x" }, "production")).toBeUndefined()
    expect(devOutboxDir({ INLINE_DEV_OUTBOX: "/tmp/x" }, "test")).toBeUndefined()
    expect(devOutboxDir({ INLINE_DEV_OUTBOX: " " }, "development")).toBeUndefined()
    expect(devOutboxDir({}, "development")).toBeUndefined()
  })

  it("writes emails and the latest sign-in code per address", () => {
    const dir = mkdtempSync(join(tmpdir(), "outbox-"))
    expect(recordDevEmail({ to: "A@inline.test", subject: "Code", text: "123456", code: "123456" }, dir)).toBe(true)
    expect(recordDevEmail({ to: "a@inline.test", subject: "Code", text: "654321", code: "654321" }, dir)).toBe(true)
    expect(readFileSync(join(dir, "codes", codeFileName("a@inline.test")), "utf8")).toBe("654321")
    const lines = readFileSync(join(dir, "emails.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(lines.map((line) => line.code)).toEqual(["123456", "654321"])
    expect(codeFileName("../x/y@z")).toBe(".._x_y@z.txt")
  })

  it("writes pushes as replayable records", () => {
    const dir = mkdtempSync(join(tmpdir(), "outbox-"))
    recordDevPush({ userId: 1, sessionId: 2, token: "abc", topic: "t", headers: {}, payload: { aps: { alert: "x" } } }, dir)
    const [line] = readFileSync(join(dir, "pushes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(line.payload).toEqual({ aps: { alert: "x" } })
    expect(line.token).toBe("abc")
  })

  it("does nothing without a directory", () => {
    expect(recordDevEmail({ to: "a@b", subject: "", text: "" }, undefined)).toBe(false)
    expect(recordDevPush({ userId: 1, sessionId: 1, token: "", headers: {}, payload: {} }, undefined)).toBe(false)
  })
})
