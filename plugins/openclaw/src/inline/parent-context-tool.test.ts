import { describe, expect, it, vi } from "vitest"
import type { OpenClawConfig } from "openclaw/plugin-sdk"

describe("inline/parent-context-tool", () => {
  it.each([
    { sender: "51", session: "agent:main:inline:direct:51:thread:8912:inline-agent:researcher", allowed: true },
    { sender: "52", session: "agent:main:inline:direct:52:thread:8912", allowed: false },
    { sender: undefined, session: "agent:main:inline:direct:51:thread:8912", allowed: false },
    { sender: "51", session: "agent:main:main", allowed: true },
    { sender: "52", session: "agent:main:main", allowed: false },
  ])("checks the actual parent DM peer for $sender in $session", async ({ sender, session, allowed }) => {
    vi.resetModules()
    const invokeRaw = vi.fn(async (_method: number, input: any) => {
      if (input.oneofKind === "getChat") return {
        oneofKind: "getChat", getChat: { chat: { id: 8912n, parentChatId: 89n, parentMessageId: 12n } },
      }
      return { oneofKind: "getChatHistory", getChatHistory: { messages: [] } }
    })
    const getChat = vi.fn(async () => ({
      peer: { type: { oneofKind: "user", user: { userId: 51n } } },
    }))
    vi.doMock("@inline-chat/realtime-sdk", async () => ({
      ...await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk"),
      InlineSdkClient: class {
        connect = vi.fn(async () => {})
        close = vi.fn(async () => {})
        invokeRaw = invokeRaw
        getChat = getChat
      },
    }))
    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } },
      messageChannel: "inline", sessionKey: session, requesterSenderId: sender,
      deliveryContext: { threadId: "8912" },
    })!
    if (allowed) {
      await expect(tool.execute("parent", {})).resolves.toMatchObject({
        details: { ok: true, parentChatId: "89", threadId: "8912", usedCurrentThreadDefault: true },
      })
    } else {
      await expect(tool.execute("parent", {})).rejects.toThrow("parent DM history is unavailable")
      expect(invokeRaw.mock.calls.some(([, input]) => input.oneofKind === "getChatHistory")).toBe(false)
    }
    expect(getChat).toHaveBeenCalledWith({ chatId: 89n })
  })

  it("checks explicit parent overrides and fails closed when parent metadata is unavailable", async () => {
    vi.resetModules()
    const invokeRaw = vi.fn()
    let metadataAvailable = true
    const getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => {
      if (!metadataAvailable) throw new Error("metadata unavailable")
      return chatId === 7n
        ? { chatId, spaceId: 1n }
        : { chatId, peer: { type: { oneofKind: "user", user: { userId: 51n } } } }
    })
    vi.doMock("@inline-chat/realtime-sdk", async () => ({
      ...await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk"),
      InlineSdkClient: class {
        connect = vi.fn(async () => {})
        close = vi.fn(async () => {})
        invokeRaw = invokeRaw
        getChat = getChat
      },
    }))
    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } },
      messageChannel: "inline", sessionKey: "agent:main:inline:group:7", requesterSenderId: "52",
    })!
    await expect(tool.execute("parent", { parentChatId: "89" }))
      .rejects.toThrow("of a DM or its threads is allowed only for that DM's user")
    metadataAvailable = false
    await expect(tool.execute("parent", { parentChatId: "89" })).rejects.toThrow("metadata unavailable")
    expect(invokeRaw).not.toHaveBeenCalled()
  })

  it("applies the read guard to parent chats other than the current thread's own", async () => {
    vi.resetModules()
    const invokeRaw = vi.fn(async (_method: number, input: any) => {
      if (input.oneofKind === "getChatParticipants") {
        return { oneofKind: "getChatParticipants", getChatParticipants: { participants: [{ userId: 99n }], users: [] } }
      }
      if (input.oneofKind === "getSpaceMembers") {
        return {
          oneofKind: "getSpaceMembers",
          getSpaceMembers: { members: [{ userId: 52n, canAccessPublicChats: true }], users: [] },
        }
      }
      if (input.oneofKind === "getChat") {
        // Reply thread 400 hangs off the private group 300 in another space.
        return { oneofKind: "getChat", getChat: { chat: { id: 400n, parentChatId: 300n, parentMessageId: 1n } } }
      }
      return { oneofKind: "getChatHistory", getChatHistory: { messages: [] } }
    })
    const chats: Record<string, Record<string, unknown>> = {
      "7": { chatId: 7n, spaceId: 1n },
      "300": { chatId: 300n, spaceId: 2n },
      "301": { chatId: 301n, spaceId: 1n },
      "302": { chatId: 302n, spaceId: 1n, isPublic: true },
      "400": { chatId: 400n, spaceId: 2n, parentChatId: 300n },
    }
    vi.doMock("@inline-chat/realtime-sdk", async () => ({
      ...await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk"),
      InlineSdkClient: class {
        connect = vi.fn(async () => {})
        close = vi.fn(async () => {})
        invokeRaw = invokeRaw
        getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => chats[String(chatId)])
      },
    }))
    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const config = { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } } as OpenClawConfig
    const inGroup = createInlineParentContextTool({
      config, messageChannel: "inline", sessionKey: "agent:main:inline:group:7", requesterSenderId: "52",
    })!
    const history = () => invokeRaw.mock.calls.filter(([, input]) => input.oneofKind === "getChatHistory")

    await expect(inGroup.execute("parent", { parentChatId: "300" }))
      .rejects.toThrow("is limited to chats in the current space")
    await expect(inGroup.execute("parent", { threadId: "400" }))
      .rejects.toThrow("is limited to chats in the current space")
    await expect(inGroup.execute("parent", { chatId: "301" })).rejects.toThrow("isn't a participant of")
    expect(history()).toHaveLength(0)
    await expect(inGroup.execute("parent", { parentChatId: "302" }))
      .resolves.toMatchObject({ details: { ok: true, parentChatId: "302" } })
    expect(history()).toHaveLength(1)

    // A turn that isn't on Inline gets no bypass.
    const fromSlack = createInlineParentContextTool({
      config, messageChannel: "slack", requesterSenderId: "52",
    })!
    await expect(fromSlack.execute("parent", { parentChatId: "302" }))
      .rejects.toThrow("from another channel's conversation is not allowed")
    expect(history()).toHaveLength(1)
  })

  it("fetches parent chat context for the current Inline reply-thread session", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async (method: number, input: any) => {
      if (method === 25) {
        return {
          oneofKind: "getChat",
          getChat: {
            chat: {
              id: 88n,
              title: "Re: launch plan",
              parentChatId: 77n,
              parentMessageId: 20n,
            },
          },
        }
      }
      if (method === 5) {
        expect(input).toMatchObject({
          oneofKind: "getChatHistory",
          getChatHistory: {
            peerId: {
              type: {
                oneofKind: "chat",
                chat: { chatId: 77n },
              },
            },
            mode: 4,
            anchorId: 20n,
            beforeLimit: 49,
            afterLimit: 0,
            includeAnchor: true,
            limit: 50,
          },
        })
        return {
          oneofKind: "getChatHistory",
          getChatHistory: {
            messages: [
              {
                id: 20n,
                fromId: 42n,
                date: 1_700_000_020n,
                message: "@inlinebot can you answer from the discussion above?",
              },
              {
                id: 19n,
                fromId: 41n,
                date: 1_700_000_019n,
                message: "we should ship after qa signs off",
              },
            ],
          },
        }
      }
      throw new Error(`unexpected method ${String(method)}`)
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          GET_CHAT: 25,
          GET_CHAT_HISTORY: 5,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
          getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => ({
            peer: { type: { oneofKind: "chat", chat: { chatId } } },
          }))
        },
      }
    })

    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: {
        channels: {
          inline: {
            token: "token",
            baseUrl: "https://api.inline.chat",
          },
        },
      } satisfies OpenClawConfig,
      agentAccountId: "default",
      messageChannel: "inline",
      sessionKey: "agent:main:inline:group:77:thread:88",
    })

    expect(tool).toBeDefined()
    const result = await tool?.execute("tool-parent", {})

    expect(result).toMatchObject({
      details: {
        ok: true,
        accountId: "default",
        parentChatId: "77",
        threadId: "88",
        threadTitle: "Re: launch plan",
        parentMessageId: "20",
        mode: "around",
        aroundMessageId: "20",
        beforeLimit: 49,
        afterLimit: 0,
        limit: 50,
        includeAnchor: true,
        usedCurrentThreadDefault: true,
        nextBeforeMessageId: "19",
        nextAfterMessageId: "20",
        messages: [
          expect.objectContaining({
            id: "19",
            text: "we should ship after qa signs off",
            isAnchor: false,
          }),
          expect.objectContaining({
            id: "20",
            text: "@inlinebot can you answer from the discussion above?",
            isAnchor: true,
          }),
        ],
      },
    })
  })

  it("fetches explicit around-message windows and marks the requested anchor", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async (method: number, input: any) => {
      if (method === 25) {
        return {
          oneofKind: "getChat",
          getChat: {
            chat: {
              id: 88n,
              title: "Re: reused id",
              parentChatId: 77n,
              parentMessageId: 20n,
            },
          },
        }
      }
      if (method === 5) {
        expect(input).toMatchObject({
          oneofKind: "getChatHistory",
          getChatHistory: {
            peerId: {
              type: {
                oneofKind: "chat",
                chat: { chatId: 77n },
              },
            },
            mode: 4,
            anchorId: 18n,
            beforeLimit: 1,
            afterLimit: 1,
            includeAnchor: true,
            limit: 50,
          },
        })
        return {
          oneofKind: "getChatHistory",
          getChatHistory: {
            messages: [
              {
                id: 19n,
                fromId: 41n,
                date: 1_700_000_019n,
                message: "follow-up after the question",
              },
              {
                id: 18n,
                fromId: 42n,
                date: 1_700_000_018n,
                message: "the question to inspect",
              },
              {
                id: 17n,
                fromId: 41n,
                date: 1_700_000_017n,
                message: "setup before the question",
              },
            ],
          },
        }
      }
      throw new Error(`unexpected method ${String(method)}`)
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          GET_CHAT: 25,
          GET_CHAT_HISTORY: 5,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
          getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => ({
            peer: { type: { oneofKind: "chat", chat: { chatId } } },
          }))
        },
      }
    })

    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: {
        channels: {
          inline: {
            token: "token",
            baseUrl: "https://api.inline.chat",
          },
        },
      } satisfies OpenClawConfig,
      agentAccountId: "default",
      messageChannel: "inline",
      sessionKey: "agent:main:inline:group:77:thread:88",
    })

    const result = await tool?.execute("tool-parent", {
      messageId: "18",
      beforeLimit: 1,
      afterLimit: 1,
    })

    expect(result).toMatchObject({
      details: {
        parentMessageId: "20",
        mode: "around",
        aroundMessageId: "18",
        beforeLimit: 1,
        afterLimit: 1,
        nextBeforeMessageId: "17",
        nextAfterMessageId: "19",
        messages: [
          expect.objectContaining({ id: "17", text: "setup before the question", isAnchor: false }),
          expect.objectContaining({ id: "18", text: "the question to inspect", isAnchor: true }),
          expect.objectContaining({ id: "19", text: "follow-up after the question", isAnchor: false }),
        ],
      },
    })
  })

  it("accepts chat-prefixed parent targets for explicit parent history lookup", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async (method: number, input: any) => {
      if (method !== 5) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      expect(input).toMatchObject({
        oneofKind: "getChatHistory",
        getChatHistory: {
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
          mode: 2,
          beforeId: 55n,
          offsetId: 55n,
          limit: 2,
        },
      })
      return {
        oneofKind: "getChatHistory",
        getChatHistory: {
          messages: [
            {
              id: 54n,
              fromId: 41n,
              date: 1_700_000_054n,
              message: "second parent line",
            },
            {
              id: 53n,
              fromId: 42n,
              date: 1_700_000_053n,
              message: "first parent line",
            },
          ],
        },
      }
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          GET_CHAT_HISTORY: 5,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
          getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => ({
            peer: { type: { oneofKind: "chat", chat: { chatId } } },
          }))
        },
      }
    })

    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: {
        channels: {
          inline: {
            token: "token",
            baseUrl: "https://api.inline.chat",
          },
        },
      } satisfies OpenClawConfig,
      agentAccountId: "default",
      messageChannel: "inline",
      sessionKey: "agent:main:inline:group:77",
    })

    const result = await tool?.execute("tool-parent", {
      parentChatId: "chat:77",
      beforeMessageId: "55",
      limit: 2,
      includeAnchor: false,
    })

    expect(invokeRaw).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      details: {
        ok: true,
        parentChatId: "77",
        parentMessageId: null,
        mode: "older",
        beforeMessageId: "55",
        limit: 2,
        includeAnchor: false,
        usedCurrentThreadDefault: false,
        nextBeforeMessageId: "53",
        nextAfterMessageId: "54",
        messages: [
          expect.objectContaining({ id: "53", text: "first parent line", isAnchor: false }),
          expect.objectContaining({ id: "54", text: "second parent line", isAnchor: false }),
        ],
      },
    })
  })

  it("fetches newer parent-chat context after a message id", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async (method: number, input: any) => {
      if (method !== 5) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      expect(input).toMatchObject({
        oneofKind: "getChatHistory",
        getChatHistory: {
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
          mode: 3,
          afterId: 55n,
          limit: 2,
        },
      })
      return {
        oneofKind: "getChatHistory",
        getChatHistory: {
          messages: [
            {
              id: 57n,
              fromId: 41n,
              date: 1_700_000_057n,
              message: "newest parent line",
            },
            {
              id: 56n,
              fromId: 42n,
              date: 1_700_000_056n,
              message: "newer parent line",
            },
          ],
        },
      }
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          GET_CHAT_HISTORY: 5,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
          getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => ({
            peer: { type: { oneofKind: "chat", chat: { chatId } } },
          }))
        },
      }
    })

    const { createInlineParentContextTool } = await import("./parent-context-tool")
    const tool = createInlineParentContextTool({
      config: {
        channels: {
          inline: {
            token: "token",
            baseUrl: "https://api.inline.chat",
          },
        },
      } satisfies OpenClawConfig,
      agentAccountId: "default",
      messageChannel: "inline",
      sessionKey: "agent:main:inline:group:77",
    })

    const result = await tool?.execute("tool-parent", {
      parentChatId: "chat:77",
      afterMessageId: "55",
      limit: 2,
    })

    expect(invokeRaw).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      details: {
        ok: true,
        parentChatId: "77",
        parentMessageId: null,
        mode: "newer",
        afterMessageId: "55",
        limit: 2,
        nextBeforeMessageId: "56",
        nextAfterMessageId: "57",
        messages: [
          expect.objectContaining({ id: "56", text: "newer parent line", isAnchor: false }),
          expect.objectContaining({ id: "57", text: "newest parent line", isAnchor: false }),
        ],
      },
    })
  })
})
