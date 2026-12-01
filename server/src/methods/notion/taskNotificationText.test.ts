import { describe, expect, test } from "bun:test"
import { notionTaskNotificationText } from "./taskNotificationText"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"

describe("Notion task notification text", () => {
  test("uses stored plaintext when present", () => {
    expect(notionTaskNotificationText({
      text: "  Stored task message  ",
      textEncrypted: null,
      textIv: null,
      textTag: null,
    })).toBe("Stored task message")
  })

  test("falls back without throwing when encrypted text is unreadable", () => {
    expect(notionTaskNotificationText({
      text: null,
      textEncrypted: Buffer.from("invalid"),
      textIv: Buffer.alloc(12),
      textTag: Buffer.alloc(16),
    })).toBe("A new task has been created from a message")
  })
  test("shows NUL in stored or decrypted text as U+FFFD", () => {
    process.env["ENCRYPTION_KEY"] ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    expect(notionTaskNotificationText({
      text: " fix\0 the build\0 ",
      textEncrypted: null,
      textIv: null,
      textTag: null,
    })).toBe("fix\uFFFD the build\uFFFD")

    const encrypted = encryptMessage("ship\0 it")
    expect(notionTaskNotificationText({
      text: null,
      textEncrypted: encrypted.encrypted,
      textIv: encrypted.iv,
      textTag: encrypted.authTag,
    })).toBe("ship\uFFFD it")
  })
})
