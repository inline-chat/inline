import { describe, expect, it } from "vitest"
import { parseCurrentInlineSession, resolveInlineToolAccountId } from "./tool-targets"

describe("inline/tool-targets", () => {
  it.each(["direct", "group"])("keeps specialized %s child tools in the child", (kind) => {
    expect(parseCurrentInlineSession({
      messageChannel: "inline",
      sessionKey: `agent:main:inline:${kind}:51:thread:8912:inline-agent:researcher`,
    })).toEqual({
      target: { normalized: "8912", peerId: { type: { oneofKind: "chat", chat: { chatId: 8912n } } } },
      parentChatId: kind === "group" ? 51n : null,
      threadId: 8912n,
    })
  })

  it("keeps ordinary specialized DMs as user targets", () => {
    expect(parseCurrentInlineSession({
      messageChannel: "inline", sessionKey: "agent:main:inline:direct:51:inline-agent:researcher",
    })?.target.peerId).toEqual({ type: { oneofKind: "user", user: { userId: 51n } } })
  })

  it("honours a tool's accountId only for the turn's own account", () => {
    const resolve = (requested: unknown, agentAccountId?: string) =>
      resolveInlineToolAccountId({ tool: "inline_x", requested, agentAccountId })
    expect(resolve(undefined, "a")).toBe("a")
    expect(resolve("  ", "a")).toBe("a")
    expect(resolve("A", "a")).toBe("a")
    expect(resolve("b")).toBe("b")
    expect(resolve(undefined)).toBeNull()
    expect(() => resolve("b", "a")).toThrow('inline_x: accountId "b" is not this conversation\'s Inline account')
  })
})
