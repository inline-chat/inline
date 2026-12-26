import type { ChatRow } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { canDeleteChat, chatExit } from "./chat-exit"

const me = "5" as UserID
const chat = (extra: Partial<ChatRow>): ChatRow => ({ kind: "chat", id: "9" as ChatID, ...extra }) as ChatRow

describe("chatExit (Mac ChatDestructiveActionResolver)", () => {
  it("lets the creator delete, and anyone else leave a private space thread", () => {
    expect(chatExit(chat({ createdBy: me }), me)).toBe("delete")
    expect(chatExit(chat({}), me)).toBe("delete")
    expect(chatExit(chat({ createdBy: "7" as UserID, spaceId: "3" as SpaceID }), me)).toBe("leave")
    expect(chatExit(chat({ createdBy: "7" as UserID, spaceId: "3" as SpaceID, isPublic: true }), me)).toBeUndefined()
    expect(chatExit(chat({ createdBy: "7" as UserID }), me)).toBeUndefined()
    expect(chatExit(chat({ peerUserId: "7" as UserID }), me)).toBeUndefined()
    expect(chatExit(chat({ createdBy: me, parentChatId: "8" as ChatID }), me)).toBeUndefined()
    expect(chatExit(undefined, me)).toBeUndefined()
  })
})

it("lets a thread's creator and its space's admins delete it (the server's rule)", () => {
  const theirs = chat({ createdBy: "7" as UserID, spaceId: "3" as SpaceID, isPublic: true })
  expect(canDeleteChat(theirs, me, "member")).toBe(false)
  expect(canDeleteChat(theirs, me, undefined)).toBe(false)
  expect(canDeleteChat(theirs, me, "admin")).toBe(true)
  expect(canDeleteChat(theirs, me, "owner")).toBe(true)
  expect(canDeleteChat(chat({ createdBy: me, parentChatId: "8" as ChatID }), me, undefined)).toBe(true)
  // Home has no admins, and nobody deletes a direct chat.
  expect(canDeleteChat(chat({ createdBy: "7" as UserID }), me, "owner")).toBe(false)
  expect(canDeleteChat(chat({ peerUserId: "7" as UserID }), me, undefined)).toBe(false)
})
