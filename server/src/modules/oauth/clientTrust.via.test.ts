import { describe, expect, it } from "bun:test"
import { oauthClientViaApp } from "@in/server/modules/oauth/clientTrust"

const via = (clientName: string | null) => oauthClientViaApp({ clientName })

describe("oauthClientViaApp", () => {
  it("names a known agent by the name it registered, as a best-effort hint", () => {
    // Registered names seen in production.
    expect(via("ChatGPT")).toBe("chatgpt")
    expect(via("Claude")).toBe("claude")
    expect(via("Executor")).toBe("executor")
    expect(via("Codex")).toBe("codex")
    expect(via("Hermes Agent")).toBe("hermes-agent")
    expect(via("Grok")).toBe("grok")
    expect(via("Cursor")).toBe("cursor-agent")
  })

  it("drops the server label MCP clients add to their name", () => {
    expect(via("Claude Code (Inline)")).toBe("claude-code")
    expect(via("Claude Code (inline-family)")).toBe("claude-code")
    expect(via("mcporter (Inline)")).toBe("agent")
  })

  it("calls anything else an AI agent", () => {
    expect(via("Inline Support")).toBe("agent")
    expect(via("msgvault")).toBe("agent")
    expect(via("  ")).toBe("agent")
    expect(via(null)).toBe("agent")
  })
})
