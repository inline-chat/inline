import { describe, expect, it } from "vitest"
import { takeProviderReturn } from "./provider-return"

const addressBar = (href: string) => {
  const bar = {
    location: { href },
    history: {
      state: { key: "k" } as unknown,
      replaceState(state: unknown, _: string, url?: string | URL | null) {
        bar.history.state = state
        if (url) bar.location.href = new URL(String(url), bar.location.href).toString()
      },
    },
  }
  return bar
}

describe("the provider hand-off on the address bar", () => {
  it("is taken off at once and kept whole for the sign-in model", () => {
    const bar = addressBar("https://alpha.inline.chat/?ticket=T&code_challenge=C&keep=1")
    expect(takeProviderReturn(bar)).toBe("https://alpha.inline.chat/?ticket=T&code_challenge=C&keep=1")
    expect(bar.location.href).toBe("https://alpha.inline.chat/")
    expect(bar.history.state).toEqual({ key: "k" })
  })

  it("takes an error hand-off too", () => {
    const bar = addressBar("https://app.inline.chat/?error=cancelled&code_challenge=C")
    expect(takeProviderReturn(bar)).toBe("https://app.inline.chat/?error=cancelled&code_challenge=C")
    expect(bar.location.href).toBe("https://app.inline.chat/")
  })

  it("leaves an address without a challenge alone", () => {
    const bar = addressBar("https://app.inline.chat/settings?error=x")
    expect(takeProviderReturn(bar)).toBeNull()
    expect(bar.location.href).toBe("https://app.inline.chat/settings?error=x")
  })
})
