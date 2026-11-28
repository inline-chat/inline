import { describe, expect, it, vi } from "vitest"
import type { OpenClawConfig } from "openclaw/plugin-sdk"

describe("inline/message-tools", () => {
  it("nudges the current Inline chat when no target is provided", async () => {
    vi.resetModules()

    const connect = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const invokeRaw = vi.fn(async (method: number, _input: unknown) => {
      if (method !== 2) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      return {
        oneofKind: "sendMessage",
        sendMessage: {
          updates: [
            {
              update: {
                oneofKind: "newMessage",
                newMessage: {
                  message: { id: 901n },
                },
              },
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
          SEND_MESSAGE: 2,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = connect
          close = close
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:chat:77",
    })

    const tool = tools.find((item) => item.name === "inline_nudge")
    expect(tool).toBeDefined()

    const result = await tool?.execute("tool-1", {})

    expect(result).toMatchObject({
      details: {
        ok: true,
        nudged: true,
        target: "77",
        usedCurrentChatDefault: true,
        messageId: "901",
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        oneofKind: "sendMessage",
        sendMessage: expect.objectContaining({
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
          media: {
            media: {
              oneofKind: "nudge",
              nudge: {},
            },
          },
        }),
      }),
    )
    expect(connect).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it("nudges the current live Inline group session when no target is provided", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async () => ({
      oneofKind: "sendMessage",
      sendMessage: {
        updates: [],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          SEND_MESSAGE: 2,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:group:1022",
    })

    const tool = tools.find((item) => item.name === "inline_nudge")
    const result = await tool?.execute("tool-1", {})

    expect(result).toMatchObject({
      details: {
        ok: true,
        target: "1022",
        usedCurrentChatDefault: true,
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        sendMessage: expect.objectContaining({
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 1022n },
            },
          },
        }),
      }),
    )
  })

  it("nudges the current Inline reply-thread chat when no target is provided", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async () => ({
      oneofKind: "sendMessage",
      sendMessage: {
        updates: [],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          SEND_MESSAGE: 2,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:group:1022:thread:2044",
    })

    const tool = tools.find((item) => item.name === "inline_nudge")
    const result = await tool?.execute("tool-1", {})

    expect(result).toMatchObject({
      details: {
        ok: true,
        target: "2044",
        usedCurrentChatDefault: true,
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        sendMessage: expect.objectContaining({
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 2044n },
            },
          },
        }),
      }),
    )
  })

  it("does not advertise or send accompanying nudge text", async () => {
    vi.resetModules()

    const connect = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const invokeRaw = vi.fn(async () => ({
      oneofKind: "sendMessage",
      sendMessage: {
        updates: [
          {
            update: {
              oneofKind: "newMessage",
              newMessage: {
                message: { id: 901n },
              },
            },
          },
        ],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          SEND_MESSAGE: 2,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = connect
          close = close
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:chat:77",
    })

    const tool = tools.find((item) => item.name === "inline_nudge")
    expect(tool?.parameters).not.toHaveProperty("properties.message")
    expect(tool?.parameters).not.toHaveProperty("properties.text")
    await tool?.execute("tool-1", {
      message: "this unadvertised argument must be ignored",
    })

    expect(invokeRaw).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        sendMessage: expect.not.objectContaining({
          message: expect.any(String),
        }),
      }),
    )
  })

  it("sets bot presence for the current Inline chat", async () => {
    vi.resetModules()

    const connect = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const invokeRaw = vi.fn(async (method: number, _input: unknown) => {
      if (method !== 59) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      return {
        oneofKind: "setBotPresenceState",
        setBotPresenceState: {},
      }
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          SET_BOT_PRESENCE_STATE: 59,
        },
        BotPresenceState_Kind: {
          IDLE: 2,
          HAPPY: 3,
          WAVING: 4,
          JUMPING: 5,
          FAILED: 6,
          WAITING: 7,
          RUNNING: 8,
          REVIEW: 9,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = connect
          close = close
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:chat:77",
    })

    const tool = tools.find((item) => item.name === "inline_bot_presence")
    expect(tool).toBeDefined()

    const result = await tool?.execute("tool-4", {
      kind: "jumping",
      comment: "Done",
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        target: "77",
        usedCurrentChatDefault: true,
        kind: "jumping",
        comment: "Done",
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      59,
      expect.objectContaining({
        oneofKind: "setBotPresenceState",
        setBotPresenceState: {
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
          state: {
            kind: 5,
            comment: "Done",
          },
        },
      }),
    )
    expect(connect).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it("reads bot presence for the current Inline chat", async () => {
    vi.resetModules()

    const connect = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const invokeRaw = vi.fn(async (method: number, _input: unknown) => {
      if (method !== 58) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      return {
        oneofKind: "getBotPresence",
        getBotPresence: {
          botUserId: 42n,
          avatar: {
            id: "avatar-1",
            displayName: "Inline Bot",
          },
          state: {
            kind: 8,
            comment: "working",
          },
          peerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
        },
      }
    })

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          GET_BOT_PRESENCE: 58,
        },
        BotPresenceState_Kind: {
          IDLE: 2,
          HAPPY: 3,
          WAVING: 4,
          JUMPING: 5,
          FAILED: 6,
          WAITING: 7,
          RUNNING: 8,
          REVIEW: 9,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = connect
          close = close
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:chat:77",
    })

    const tool = tools.find((item) => item.name === "inline_bot_presence")
    const result = await tool?.execute("tool-presence-get", {
      action: "get",
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        action: "get",
        target: "77",
        usedCurrentChatDefault: true,
        botUserId: "42",
        kind: "running",
        comment: "working",
        avatar: {
          id: "avatar-1",
          displayName: "Inline Bot",
        },
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(58, {
      oneofKind: "getBotPresence",
      getBotPresence: {
        peerId: {
          type: {
            oneofKind: "chat",
            chat: { chatId: 77n },
          },
        },
      },
    })
    expect(connect).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it("forwards messages from an explicit source and defaults destination/account aliases correctly", async () => {
    vi.resetModules()

    const connect = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const invokeRaw = vi.fn(async (method: number, input: any) => {
      if (input.oneofKind === "getChatParticipants") {
        return { oneofKind: "getChatParticipants", getChatParticipants: { participants: [{ userId: 42n }], users: [] } }
      }
      if (method !== 29) {
        throw new Error(`unexpected method ${String(method)}`)
      }
      return {
        oneofKind: "forwardMessages",
        forwardMessages: {
          updates: [
            {
              update: {
                oneofKind: "newMessage",
                newMessage: {
                  message: { id: 902n },
                },
              },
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
          FORWARD_MESSAGES: 29,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = connect
          close = close
          invokeRaw = invokeRaw
          // The current chat 77 and source chat 55 share space 1.
          getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => ({ chatId, spaceId: 1n }))
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:chat:77",
      requesterSenderId: "42",
    })

    const tool = tools.find((item) => item.name === "inline_forward")
    expect(tool).toBeDefined()

    const result = await tool?.execute("tool-2", {
      to: "user:99",
      from: "chat:55",
      messageIds: ["10", "11"],
      shareForwardHeader: false,
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        from: "55",
        to: "user:99",
        messageIds: ["10", "11"],
        usedCurrentChatDefault: false,
        forwardedMessageId: "902",
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      29,
      expect.objectContaining({
        oneofKind: "forwardMessages",
        forwardMessages: {
          fromPeerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 55n },
            },
          },
          toPeerId: {
            type: {
              oneofKind: "user",
              user: { userId: 99n },
            },
          },
          messageIds: [10n, 11n],
          shareForwardHeader: false,
        },
      }),
    )
    expect(connect).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it("refuses to forward from a source the requester can't read", async () => {
    vi.resetModules()
    const invokeRaw = vi.fn(async (_method: number, input: any) => {
      if (input.oneofKind === "getChatParticipants") {
        return { oneofKind: "getChatParticipants", getChatParticipants: { participants: [{ userId: 7n }], users: [] } }
      }
      return { oneofKind: "forwardMessages", forwardMessages: { updates: [] } }
    })
    const chats: Record<string, Record<string, unknown>> = {
      "77": { chatId: 77n, spaceId: 1n },
      // A private group in another space.
      "300": { chatId: 300n, spaceId: 2n },
      // A private group in this space that the requester isn't in.
      "301": { chatId: 301n, spaceId: 1n },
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
    const { createInlineMessageTools } = await import("./message-tools")
    const config = { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } } as OpenClawConfig
    const forward = (ctx: Record<string, unknown>) =>
      createInlineMessageTools({ config, agentAccountId: "default", ...ctx })
        .find((item) => item.name === "inline_forward")!
    const inGroup = { messageChannel: "inline", sessionKey: "agent:main:inline:chat:77", requesterSenderId: "42" }

    await expect(forward(inGroup).execute("f", { to: "chat:77", from: "chat:300", messageIds: ["1"] }))
      .rejects.toThrow("is limited to chats in the current space")
    await expect(forward(inGroup).execute("f", { to: "chat:77", from: "chat:301", messageIds: ["1"] }))
      .rejects.toThrow("isn't a participant of")
    await expect(forward(inGroup).execute("f", { to: "chat:77", fromUserId: "99", messageIds: ["1"] }))
      .rejects.toThrow("of another person's DM is not allowed")
    // Another channel's turn can't reach Inline chats through this tool either.
    await expect(forward({ messageChannel: "slack", requesterSenderId: "42" })
      .execute("f", { to: "chat:77", from: "chat:300", messageIds: ["1"] }))
      .rejects.toThrow("from another channel's conversation is not allowed")
    expect(invokeRaw.mock.calls.some(([, input]) => input.oneofKind === "forwardMessages")).toBe(false)
  })

  it("acts only through the turn's own Inline account", async () => {
    vi.resetModules()
    const connect = vi.fn(async () => {})
    const invokeRaw = vi.fn(async () => ({ oneofKind: "sendMessage", sendMessage: { updates: [] } }))
    vi.doMock("@inline-chat/realtime-sdk", async () => ({
      ...await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk"),
      InlineSdkClient: class {
        connect = connect
        close = vi.fn(async () => {})
        invokeRaw = invokeRaw
      },
    }))
    const { createInlineMessageTools } = await import("./message-tools")
    const config = {
      channels: {
        inline: {
          baseUrl: "https://api.inline.chat",
          accounts: { a: { token: "token-a" }, b: { token: "token-b" } },
        },
      },
    } as unknown as OpenClawConfig
    const nudge = (agentAccountId?: string) =>
      createInlineMessageTools({
        config,
        ...(agentAccountId ? { agentAccountId } : {}),
        messageChannel: "inline",
        sessionKey: "agent:main:inline:chat:77",
      }).find((item) => item.name === "inline_nudge")!

    await expect(nudge("a").execute("n", { accountId: "b" }))
      .rejects.toThrow('inline_nudge: accountId "b" is not this conversation\'s Inline account')
    expect(connect).not.toHaveBeenCalled()
    await expect(nudge("a").execute("n", { accountId: "A" })).resolves.toMatchObject({ details: { accountId: "a" } })
    // Without a turn account (operator or CLI runs) the explicit account is used.
    await expect(nudge().execute("n", { accountId: "b" })).resolves.toMatchObject({ details: { accountId: "b" } })
  })

  it("defaults forward source chat from the current Inline session", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async () => ({
      oneofKind: "forwardMessages",
      forwardMessages: {
        updates: [],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          FORWARD_MESSAGES: 29,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:user:42",
    })

    const tool = tools.find((item) => item.name === "inline_forward")
    expect(tool).toBeDefined()

    const result = await tool?.execute("tool-3", {
      to: "chat:77",
      messageId: "10",
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        from: "user:42",
        to: "77",
        messageIds: ["10"],
        usedCurrentChatDefault: true,
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      29,
      expect.objectContaining({
        oneofKind: "forwardMessages",
        forwardMessages: expect.objectContaining({
          fromPeerId: {
            type: {
              oneofKind: "user",
              user: { userId: 42n },
            },
          },
          toPeerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 77n },
            },
          },
          messageIds: [10n],
        }),
      }),
    )
  })

  it("defaults forward source chat from the current Inline reply-thread session", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async () => ({
      oneofKind: "forwardMessages",
      forwardMessages: {
        updates: [],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          FORWARD_MESSAGES: 29,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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

    const tool = tools.find((item) => item.name === "inline_forward")
    const result = await tool?.execute("tool-3", {
      to: "chat:99",
      messageId: "10",
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        from: "88",
        to: "99",
        messageIds: ["10"],
        usedCurrentChatDefault: true,
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      29,
      expect.objectContaining({
        forwardMessages: expect.objectContaining({
          fromPeerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 88n },
            },
          },
          toPeerId: {
            type: {
              oneofKind: "chat",
              chat: { chatId: 99n },
            },
          },
        }),
      }),
    )
  })

  it("defaults forward source user from the current live Inline DM session", async () => {
    vi.resetModules()

    const invokeRaw = vi.fn(async () => ({
      oneofKind: "forwardMessages",
      forwardMessages: {
        updates: [],
      },
    }))

    vi.doMock("@inline-chat/realtime-sdk", async () => {
      const actual = await vi.importActual<Record<string, unknown>>("@inline-chat/realtime-sdk")
      return {
        ...actual,
        Method: {
          FORWARD_MESSAGES: 29,
        },
        InlineSdkClient: class {
          constructor(_opts: unknown) {}
          connect = vi.fn(async () => {})
          close = vi.fn(async () => {})
          invokeRaw = invokeRaw
        },
      }
    })

    const { createInlineMessageTools } = await import("./message-tools")

    const tools = createInlineMessageTools({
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
      sessionKey: "agent:main:inline:direct:1600",
    })

    const tool = tools.find((item) => item.name === "inline_forward")
    const result = await tool?.execute("tool-4", {
      to: "chat:77",
      messageId: "10",
    })

    expect(result).toMatchObject({
      details: {
        ok: true,
        from: "user:1600",
        to: "77",
        usedCurrentChatDefault: true,
      },
    })
    expect(invokeRaw).toHaveBeenCalledWith(
      29,
      expect.objectContaining({
        forwardMessages: expect.objectContaining({
          fromPeerId: {
            type: {
              oneofKind: "user",
              user: { userId: 1600n },
            },
          },
        }),
      }),
    )
  })

})
