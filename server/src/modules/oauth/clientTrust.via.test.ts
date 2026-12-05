import { describe, expect, it } from "bun:test"
import { oauthClientViaApp } from "@in/server/modules/oauth/clientTrust"

const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect"
const CLAUDE = "https://claude.ai/api/mcp/auth_callback"

describe("oauthClientViaApp", () => {
  it("names hosted assistants by their verified callback, not their claimed name", () => {
    expect(oauthClientViaApp({ redirectUris: [CHATGPT], clientName: "Anything" })).toBe("chatgpt")
    expect(oauthClientViaApp({ redirectUris: [CLAUDE], clientName: null })).toBe("claude")
    // Inline's published ChatGPT app connector sends as ChatGPT; other connectors do not.
    expect(oauthClientViaApp({ redirectUris: ["https://chatgpt.com/connector/oauth/88ba_DMdKte-"], clientName: "ChatGPT" })).toBe("chatgpt")
    expect(oauthClientViaApp({ redirectUris: ["https://chatgpt.com/connector/oauth/someone_else"], clientName: "ChatGPT" })).toBe("agent")
  })

  it("stays generic when any callback is unverified or they disagree", () => {
    expect(oauthClientViaApp({ redirectUris: [CHATGPT, "https://evil.example/cb"], clientName: "ChatGPT" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: [CHATGPT, CLAUDE], clientName: "ChatGPT" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: ["https://chatgpt.com/g/custom-action"], clientName: "ChatGPT" })).toBe("agent")
  })

  it("names local clients by the known agent they registered as", () => {
    const local = "http://127.0.0.1:33418/callback"
    expect(oauthClientViaApp({ redirectUris: [local], clientName: "Claude Code" })).toBe("claude-code")
    expect(oauthClientViaApp({ redirectUris: [local], clientName: "codex" })).toBe("codex")
    expect(oauthClientViaApp({ redirectUris: [local], clientName: "Inline Support" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: [local], clientName: null })).toBe("agent")
  })

  it("ignores the server label MCP clients add to their name", () => {
    // Registered names seen in production.
    expect(oauthClientViaApp({ redirectUris: ["http://localhost:3118/callback"], clientName: "Claude Code (Inline)" })).toBe("claude-code")
    expect(oauthClientViaApp({ redirectUris: ["http://localhost:49986/callback"], clientName: "Claude Code (inline-family)" })).toBe("claude-code")
    expect(oauthClientViaApp({ redirectUris: ["http://127.0.0.1:27890/callback"], clientName: "Hermes Agent" })).toBe("hermes-agent")
    expect(oauthClientViaApp({ redirectUris: ["http://127.0.0.1:50738/callback"], clientName: "mcporter (Inline)" })).toBe("agent")
  })

  it("names Grok by its published callbacks and Grok Build by its local name", () => {
    expect(oauthClientViaApp({ redirectUris: ["https://grok.com/connectors-oauth-exchange-code/"], clientName: "Grok" })).toBe("grok")
    expect(oauthClientViaApp({ redirectUris: ["https://console.x.ai/connectors-oauth-exchange-code/"], clientName: null })).toBe("grok")
    expect(oauthClientViaApp({ redirectUris: ["http://127.0.0.1:8787/callback"], clientName: "Grok" })).toBe("grok-build")
    expect(oauthClientViaApp({ redirectUris: ["https://grok.com/other"], clientName: "Grok" })).toBe("agent")
  })

  it("never lets a name claim a hosted assistant", () => {
    const local = "http://127.0.0.1:33418/callback"
    expect(oauthClientViaApp({ redirectUris: [local], clientName: "ChatGPT" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: [local], clientName: "Claude (Inline)" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: ["https://e.wnv.app/api/oauth/callback"], clientName: "ChatGPT" })).toBe("agent")
  })

  it("names self-hosted agents from their own server, and nothing else from an unverified host", () => {
    expect(oauthClientViaApp({ redirectUris: ["https://e.wnv.app/api/oauth/callback"], clientName: "Executor" })).toBe("executor")
    expect(oauthClientViaApp({ redirectUris: ["https://thecraftagents.com/auth/callback"], clientName: "Claude Code (Craft Agent)" })).toBe("agent")
    expect(oauthClientViaApp({ redirectUris: ["https://www.sim.ai/api/mcp/oauth/callback"], clientName: "Sim" })).toBe("agent")
    // A self-hosted name can't ride along with a verified callback.
    expect(oauthClientViaApp({ redirectUris: [CHATGPT, "https://e.wnv.app/api/oauth/callback"], clientName: "Executor" })).toBe("agent")
  })
})
