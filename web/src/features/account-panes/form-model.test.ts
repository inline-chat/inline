import { describe, expect, it } from "vitest"
import { inviteTokenFrom } from "./form-model"

describe("inviteTokenFrom", () => {
  it("reads the token from an invite link the server makes, with or without a trailing slash or query", () => {
    expect(inviteTokenFrom("https://inline.chat/invite/iv1_VaPu-4AhEQY4CzrbNJ8Zr")).toBe("iv1_VaPu-4AhEQY4CzrbNJ8Zr")
    expect(inviteTokenFrom("  https://app.inline.chat/invite/iv1_abcdef/?ref=x ")).toBe("iv1_abcdef")
  })

  it("takes a bare token and refuses anything else", () => {
    expect(inviteTokenFrom("iv1_abcdef")).toBe("iv1_abcdef")
    expect(inviteTokenFrom("")).toBeUndefined()
    expect(inviteTokenFrom("https://inline.chat/s/acme")).toBeUndefined()
    expect(inviteTokenFrom("not a token!")).toBeUndefined()
  })
})
