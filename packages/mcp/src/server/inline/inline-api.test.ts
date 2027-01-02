import { beforeEach, describe, expect, it, vi } from "vitest"
import { ChatListKind, ChatListOrder, ChatListScope, CreateSubthreadResult, ForwardMessagesResult, GetChatParticipantsResult, MessageSendMode, Method, RpcResult, Update } from "@inline-chat/protocol/core"
import type { Chat, GetChatsResult, GetSpaceMembersResult, Message, Space, User } from "@inline-chat/protocol/core"
import { ProtocolClientError } from "@inline-chat/realtime-sdk"
import { createInlineApi, resetSpaceLabelsForTests } from "./inline-api"

const realtimeSdk = vi.hoisted(() => {
  const client = {
    close: vi.fn(),
    connect: vi.fn(),
    events: vi.fn(),
    invoke: vi.fn(),
    invokeRaw: vi.fn(),
    sendMessage: vi.fn(),
    uploadFile: vi.fn(),
  }
  return {
    client,
    InlineSdkClient: vi.fn(function InlineSdkClient() {
      return client
    }),
  }
})

vi.mock("@inline-chat/realtime-sdk", async (importOriginal) => ({
  ...await importOriginal<typeof import("@inline-chat/realtime-sdk")>(),
  InlineSdkClient: realtimeSdk.InlineSdkClient,
}))

// RPCs travel over the stateless HTTP invoker; GET_USERS and CREATE_SUBTHREAD
// land on the invokeRaw mock.
vi.mock("./rpc-invoker", () => ({
  createHttpRpcInvoker: () => ({
    invoke: (method: Method, input: unknown) => [Method.GET_USERS, Method.CREATE_SUBTHREAD].includes(method)
      ? realtimeSdk.client.invokeRaw(method, input)
      : realtimeSdk.client.invoke(method, input),
  }),
}))

function space(id: bigint, name: string): Space {
  return { id, name, creator: false, date: 1n }
}

function user(id: bigint, firstName: string, lastName: string, username: string): User {
  return { id, firstName, lastName, username }
}

function spaceChat(id: bigint, title: string, spaceId: bigint, lastMsgId: bigint): Chat {
  return { id, title, spaceId, lastMsgId, date: 1n }
}

function message(id: bigint, chatId: bigint, fromId: bigint, text: string): Message {
  return { id, chatId, fromId, message: text, out: false, date: id }
}

describe("createInlineApi", () => {
  beforeEach(() => {
    resetSpaceLabelsForTests()
    realtimeSdk.InlineSdkClient.mockClear()
    realtimeSdk.client.close.mockReset().mockResolvedValue(undefined)
    realtimeSdk.client.connect.mockReset().mockResolvedValue(undefined)
    realtimeSdk.client.events.mockReset().mockReturnValue({
      async *[Symbol.asyncIterator]() {},
    })
    realtimeSdk.client.invoke.mockReset()
    realtimeSdk.client.invokeRaw.mockReset().mockImplementation((method, input) => realtimeSdk.client.invoke(method, input))
    realtimeSdk.client.sendMessage.mockReset().mockResolvedValue({ messageId: 300n })
    realtimeSdk.client.uploadFile.mockReset()
  })

  const sendCalls = () => realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.SEND_MESSAGE)

  it("loads only the credential-bound self profile, including email, without catalog access", async () => {
    const self = { ...user(42n, " Jonny ", " Person ", " jonny "), email: " jonny@example.test ", phoneNumber: "+123", bio: "Private bio" }
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      expect(method).toBe(Method.GET_ME)
      expect(input).toEqual({ oneofKind: "getMe", getMe: {} })
      return RpcResult.fromBinary(RpcResult.toBinary(RpcResult.create({ result: { oneofKind: "getMe", getMe: { user: self } } }))).result
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [], allowDms: false, allowHomeThreads: false } })
    try {
      await expect(api.getProfile()).resolves.toEqual({ id: 42n, name: "Jonny Person", email: "jonny@example.test", nickname: "jonny" })
      expect(realtimeSdk.InlineSdkClient).not.toHaveBeenCalled()
      expect(realtimeSdk.client.connect).not.toHaveBeenCalled()
      expect(realtimeSdk.client.invoke).toHaveBeenCalledTimes(1)
    } finally { await api.close() }
  })

  it("omits unavailable labels and reads fresh metadata without changing identity", async () => {
    realtimeSdk.client.invoke.mockResolvedValueOnce({ getMe: { user: { id: 42n, firstName: "  ", username: " " } } })
      .mockResolvedValueOnce({ getMe: { user: { id: 42n, firstName: "New name", email: "new@example.test" } } })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [] } })
    try {
      await expect(api.getProfile()).resolves.toEqual({ id: 42n })
      await expect(api.getProfile()).resolves.toEqual({ id: 42n, name: "New name", email: "new@example.test" })
      expect(realtimeSdk.client.invoke).toHaveBeenCalledTimes(2)
    } finally { await api.close() }
  })

  it.each([undefined, { id: 0n }, { id: -1n }])("rejects unavailable self identity without an invented profile", async (self) => {
    realtimeSdk.client.invoke.mockResolvedValue({ getMe: { user: self } })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [] } })
    try { await expect(api.getProfile()).rejects.toThrow("Authenticated Inline profile is unavailable") }
    finally { await api.close() }
  })

  it("propagates a self read failure instead of using a prior profile or catalog", async () => {
    const failure = new Error("Self read unavailable")
    realtimeSdk.client.invoke.mockResolvedValueOnce({ getMe: { user: { id: 42n, email: "jonny@example.test" } } })
      .mockRejectedValueOnce(failure)
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [] } })
    try {
      await expect(api.getProfile()).resolves.toEqual({ id: 42n, email: "jonny@example.test" })
      await expect(api.getProfile()).rejects.toBe(failure)
      expect(realtimeSdk.client.invoke.mock.calls.map(([method]) => method)).toEqual([Method.GET_ME, Method.GET_ME])
    } finally { await api.close() }
  })

  it("requests expanded discovery, filters grants, and keeps ordinary discovery unchanged", async () => {
    const root = spaceChat(1n, "Root", 10n, 1n)
    const child = { ...spaceChat(3n, "Hidden child", 10n, 2n), parentChatId: 1n }
    const outside = { ...spaceChat(4n, "Other context", 20n, 1n), parentChatId: 2n }
    const dm: Chat = { id: 5n, title: "DM", date: 1n, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    const home: Chat = { id: 6n, title: "Home", date: 1n, peerId: { type: { oneofKind: "chat", chat: { chatId: 6n } } } }
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      expect(method).toBe(Method.GET_CHATS)
      if (input.getChats.limit === undefined) {
        expect(input.getChats.includeSubthreads).toBeUndefined()
        return { getChats: { chats: [root], dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
      }
      // The server must not return out-of-grant rows; if it does they are dropped.
      return { getChats: { chats: [root, child, outside, dm, home], dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false } })
    try {
      expect((await api.getEligibleChats()).map((chat) => chat.chatId)).toEqual([1n])
      expect((await api.getEligibleChats({ includeSubthreads: true })).map((chat) => chat.chatId)).toEqual([3n, 1n])
      expect((await api.getEligibleChats()).map((chat) => chat.chatId)).toEqual([1n])
      expect(realtimeSdk.client.invoke.mock.calls.map(([, input]) => input.getChats.limit)).toEqual([undefined, 100])
      expect(realtimeSdk.client.invoke.mock.calls[1]?.[1]).toMatchObject({
        getChats: {
          scope: ChatListScope.ACCESSIBLE,
          order: ChatListOrder.ID,
          filter: { kinds: [ChatListKind.SPACE_THREAD], spaceIds: [10n] },
        },
      })
    } finally { await api.close() }
  })

  it("pages GetChats with the grant as kinds and space IDs and the server's cursor", async () => {
    const dmPeer = { ...user(2n, "Dena", "Person", "dena"), profilePhoto: { cdnUrl: "https://api.inline.chat/file?id=1&exp=2&sig=3" } }
    const pages = [
      {
        chats: [spaceChat(1n, "Root", 10n, 7n), { id: 5n, title: "", date: 1n, lastMsgId: 9n, peerId: { type: { oneofKind: "user" as const, user: { userId: 2n } } } }],
        dialogs: [{ chatId: 5n, archived: true, pinned: true, unreadCount: 3, readMaxId: 6n }],
        spaces: [space(10n, "Inline")],
        users: [dmPeer],
        messages: [{ chatId: 1n, id: 7n, date: 70n, fromId: 2n }, { chatId: 5n, id: 9n, date: 90n, fromId: 2n }],
        folders: [],
        nextOffset: { chatId: 5n },
      },
      { chats: [{ id: 8n, title: "Home", date: 1n, peerId: { type: { oneofKind: "chat" as const, chat: { chatId: 8n } } } }], dialogs: [], spaces: [], users: [], messages: [], folders: [] },
    ]
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      expect(method).toBe(Method.GET_CHATS)
      return { getChats: pages.shift() }
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n, 11n], allowDms: true, allowHomeThreads: true } })
    try {
      const first = await api.listChats!({ includeSubthreads: true, limit: 2 })
      expect(first.nextAfterChatId).toBe(5n)
      expect(first.chats).toEqual([
        expect.objectContaining({ chatId: 1n, kind: "space_chat", spaceName: "Inline", lastMessageId: 7n, lastMessageDate: 70n, unreadCount: 0 }),
        expect.objectContaining({
          chatId: 5n, kind: "dm", title: "Dena Person", peerUserId: 2n, peerUsername: "dena",
          archived: true, pinned: true, unreadCount: 3, readMaxId: 6n, lastMessageId: 9n, lastMessageDate: 90n,
        }),
      ])
      const second = await api.listChats!({ includeSubthreads: true, limit: 2, afterChatId: 5n, unreadOnly: true })
      expect(second).toEqual({ chats: [expect.objectContaining({ chatId: 8n, kind: "home_thread" })], nextAfterChatId: null })
      expect(realtimeSdk.client.invoke.mock.calls.map(([, input]) => input.getChats)).toEqual([
        expect.objectContaining({
          limit: 2,
          scope: ChatListScope.ACCESSIBLE,
          order: ChatListOrder.ID,
          filter: expect.objectContaining({
            kinds: [ChatListKind.SPACE_THREAD, ChatListKind.DM, ChatListKind.HOME_THREAD],
            spaceIds: [10n, 11n],
          }),
        }),
        expect.objectContaining({ offset: { chatId: 5n }, filter: expect.objectContaining({ unread: true }) }),
      ])

      realtimeSdk.client.invoke.mockClear()
      realtimeSdk.client.invoke.mockResolvedValue({ getChats: { chats: [], dialogs: [], spaces: [], users: [], messages: [], folders: [] } })
      await api.listChats!({ limit: 50, spaceId: 11n })
      await api.listChats!({ limit: 50, kind: "dm" })
      expect(realtimeSdk.client.invoke.mock.calls.map(([, input]) => input.getChats)).toEqual([
        expect.objectContaining({ scope: ChatListScope.DIALOGS, filter: expect.objectContaining({ kinds: [ChatListKind.SPACE_THREAD], spaceIds: [11n] }) }),
        expect.objectContaining({ filter: expect.objectContaining({ kinds: [ChatListKind.DM], spaceIds: [] }) }),
      ])
      await expect(api.listChats!({ limit: 50, spaceId: 99n })).rejects.toThrow("space is not in allowed context")
      expect(realtimeSdk.client.invoke.mock.calls.every(([, input]) => input.getChats.limit !== undefined)).toBe(true)
    } finally { await api.close() }
  })

  it("skips GetChats when the grant leaves nothing to list", async () => {
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [], allowDms: false, allowHomeThreads: true } })
    try {
      expect(await api.listChats!({ limit: 50, kind: "dm" })).toEqual({ chats: [], nextAfterChatId: null })
      expect(realtimeSdk.client.invoke).not.toHaveBeenCalled()
    } finally { await api.close() }
  })

  it("returns an empty expanded discovery result", async () => {
    realtimeSdk.client.invoke.mockResolvedValue({ getChats: { chats: [], dialogs: [], users: [], spaces: [], messages: [], folders: [] } })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [], allowDms: true, allowHomeThreads: true } })
    try { expect(await api.getEligibleChats({ includeSubthreads: true })).toEqual([]) } finally { await api.close() }
  })

  it("retains the confirmed creation receipt without a fallible catalog read", async () => {
    const api = createInlineApi({
      baseUrl: "https://api.inline.test", token: "test-token",
      allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false },
    })
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.CREATE_CHAT) return { createChat: { chat: spaceChat(777n, "Proposal review", 10n, 0n) } }
      throw new Error("Catalog unavailable after confirmed creation")
    })
    try {
      await expect(api.createChat({ title: "Proposal review", spaceId: 10n, isPublic: false, participantUserIds: [2n] }))
        .resolves.toMatchObject({ chatId: 777n, title: "Proposal review", spaceId: 10n, kind: "space_chat" })
      expect(realtimeSdk.client.invoke).toHaveBeenCalledTimes(1)
      // The creation receipt does not become a bypass for subsequent access.
      await expect(api.recentMessages({ chatId: 777n, freshChatAuthorization: true })).rejects.toThrow("Catalog unavailable")
    } finally { await api.close() }
  })

  it.each(["text", "caption", "blank caption"])("forwards %s through the send RPC without changing Markdown", async (kind) => {
    realtimeSdk.client.invoke.mockResolvedValue({ oneofKind: "sendMessage", sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }] } })
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: { allowedSpaceIds: [], allowDms: true, allowHomeThreads: false },
    })
    const text = kind === "blank caption" ? " \n\t " : "    code();\n\n**Ready** ~~old~~ ==new== <u>reviewed</u> $x^2$\n"
    const common = { userId: 2n, text, replyToMsgId: 9n, sendMode: "silent" as const, parseMarkdown: true }
    try {
      const sent = kind === "text" ? await api.sendMessage(common) : await api.sendMediaMessage({ ...common, media: { kind: "photo", id: 501n } })
      expect(sent.messageId).toBe(300n)
      expect(sendCalls()).toHaveLength(1)
      const input = sendCalls()[0]![1].sendMessage
      expect(input.randomId).not.toBe(0n)
      expect(input).toEqual({
        peerId: { type: { oneofKind: "user", user: { userId: 2n } } },
        randomId: input.randomId,
        replyToMsgId: 9n,
        sendMode: MessageSendMode.MODE_SILENT,
        ...(kind === "blank caption" ? {} : { message: text, parseMarkdown: true }),
        ...(kind === "text" ? {} : { media: { media: { oneofKind: "photo", photo: { photoId: 501n } } } }),
      })
    } finally {
      await api.close()
    }
  })

  it("authorizes chat sends with one chat read per chat, never the catalog", async () => {
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Launch", 10n, 3n) } }
      if (method === Method.GET_SPACE) return { getSpace: { space: { id: 10n, name: "Team" } } }
      if (method === Method.SEND_MESSAGE) return { sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }] } }
      throw new Error(`unexpected ${method}`)
    })
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false },
    })
    try {
      const first = await api.sendMessage({ chatId: 7n, text: "one", sendMode: "normal", parseMarkdown: false })
      await api.sendMessage({ chatId: 7n, text: "two", sendMode: "normal", parseMarkdown: false })
      expect(first.spaceId).toBe(10n)
      const methods = realtimeSdk.client.invoke.mock.calls.map(([method]) => method)
      expect(methods).not.toContain(Method.GET_CHATS)
      expect(methods.filter((method) => method === Method.GET_CHAT)).toHaveLength(1)
      expect(sendCalls()).toHaveLength(2)
    } finally { await api.close() }
  })

  it("rejects a chat send outside the grant from the chat read alone", async () => {
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Other", 99n, 3n) } }
      throw new Error(`unexpected ${method}`)
    })
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false },
    })
    try {
      await expect(api.sendMessage({ chatId: 7n, text: "x", sendMode: "normal", parseMarkdown: false })).rejects.toThrow()
      expect(sendCalls()).toHaveLength(0)
    } finally { await api.close() }
  })

  it("signs sends with the connection's agent", async () => {
    realtimeSdk.client.invoke.mockResolvedValue({ oneofKind: "sendMessage", sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }] } })
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: { allowedSpaceIds: [], allowDms: true, allowHomeThreads: false },
      viaApp: "chatgpt",
    })
    try {
      await api.sendMessage({ userId: 2n, text: "Booked the room", sendMode: "normal", parseMarkdown: true })
      await api.sendMediaMessage({ userId: 2n, text: "", sendMode: "normal", parseMarkdown: true, media: { kind: "photo", id: 501n } })
      for (const call of sendCalls()) {
        expect(call[1].sendMessage.via).toEqual({ source: { oneofKind: "app", app: "chatgpt" } })
      }
      expect(sendCalls()).toHaveLength(2)
    } finally {
      await api.close()
    }
  })

  it("leaves the signature off only when asked and allowed", async () => {
    realtimeSdk.client.invoke.mockResolvedValue({ oneofKind: "sendMessage", sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }] } })
    const send = async (allowUnsigned: boolean, unsigned: boolean) => {
      realtimeSdk.client.invoke.mockClear()
      const api = createInlineApi({
        baseUrl: "https://api.inline.test",
        token: "test-token",
        allowed: { allowedSpaceIds: [], allowDms: true, allowHomeThreads: false },
        viaApp: "chatgpt",
        allowUnsigned,
      })
      try {
        const sent = await api.sendMessage({ userId: 2n, text: "hi", sendMode: "normal", parseMarkdown: true, unsigned })
        return { signed: sent.signed, via: sendCalls()[0]![1].sendMessage.via }
      } finally {
        await api.close()
      }
    }

    expect(await send(true, true)).toEqual({ signed: false, via: undefined })
    expect(await send(false, true)).toEqual({ signed: true, via: { source: { oneofKind: "app", app: "chatgpt" } } })
    expect(await send(true, false)).toEqual({ signed: true, via: { source: { oneofKind: "app", app: "chatgpt" } } })
  })

  it("wraps a failed send like the SDK so tool errors are unchanged", async () => {
    const failure = new Error("Peer ID is invalid")
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.SEND_MESSAGE) throw failure
      throw new Error(`unexpected method ${method}`)
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [], allowDms: true } })
    try {
      const error = await api.sendMessage({ userId: 2n, text: "hi", replyToMsgId: 5n, sendMode: "normal", parseMarkdown: false }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe("sendMessage: request failed (Peer ID is invalid; target=user:2; media=none; textLen=2; replyTo=5)")
      expect((error as Error).cause).toBe(failure)
    } finally { await api.close() }
  })

  it("serves RPC reads without constructing a realtime client", async () => {
    realtimeSdk.client.invoke.mockResolvedValue({
      getChats: { dialogs: [], folders: [], chats: [], spaces: [], users: [], messages: [] },
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [] } })
    await api.listSpaces({ limit: 1 })
    await api.close()
    expect(realtimeSdk.InlineSdkClient).not.toHaveBeenCalled()
    expect(realtimeSdk.client.connect).not.toHaveBeenCalled()
    expect(realtimeSdk.client.close).not.toHaveBeenCalled()
  })

  it("aborts in-flight RPCs when closed so an interrupted request stops upstream work", async () => {
    let started!: () => void
    const dispatched = new Promise<void>((resolve) => { started = resolve })
    let seen: AbortSignal | undefined
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: { allowedSpaceIds: [] },
      rpc: {
        invoke: (_method, _input, options) => new Promise((_resolve, reject) => {
          seen = options?.signal
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
          started()
        }),
      },
    })
    const profile = api.getProfile().catch((error: unknown) => error)
    await dispatched
    expect(seen?.aborted).toBe(false)
    await api.close()
    expect(seen?.aborted).toBe(true)
    expect(await profile).toBeInstanceOf(Error)
  })

  it("opens one lazy upload socket, acknowledges its event stream and joins it on close", async () => {
    const next = vi.fn()
      .mockResolvedValueOnce({ value: { kind: "chat.updated" }, done: false })
      .mockResolvedValueOnce({ value: undefined, done: true })
    realtimeSdk.client.events.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next }),
    })

    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: {
        allowedSpaceIds: [],
        allowDms: false,
        allowHomeThreads: false,
      },
    })
    realtimeSdk.client.uploadFile.mockResolvedValue({ fileUniqueId: "f1", photoId: 9n })

    await expect(api.uploadFile({ type: "photo", file: new Uint8Array([1]) })).resolves.toEqual({ fileUniqueId: "f1", media: { kind: "photo", id: 9n } })
    await expect(api.uploadFile({ type: "photo", file: new Uint8Array([2]) })).resolves.toMatchObject({ fileUniqueId: "f1" })
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(2))
    await api.close()

    expect(realtimeSdk.InlineSdkClient).toHaveBeenCalledTimes(1)
    expect(realtimeSdk.client.connect).toHaveBeenCalledTimes(1)
    expect(realtimeSdk.client.events).toHaveBeenCalledTimes(1)
    expect(realtimeSdk.client.close).toHaveBeenCalledTimes(1)
  })

  it("closes a connecting upload socket and joins its event stream", async () => {
    let finishDrain: ((result: IteratorResult<unknown>) => void) | undefined
    realtimeSdk.client.events.mockReturnValue({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<unknown>>((resolve) => {
          finishDrain = resolve
        }),
      }),
    })
    realtimeSdk.client.close.mockImplementationOnce(async () => {
      finishDrain?.({ value: undefined, done: true })
    })
    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: {
        allowedSpaceIds: [],
        allowDms: false,
        allowHomeThreads: false,
      },
    })

    let finishConnect: (() => void) | undefined
    realtimeSdk.client.connect.mockImplementationOnce(() => new Promise<void>((resolve) => { finishConnect = resolve }))
    realtimeSdk.client.uploadFile.mockResolvedValue({ fileUniqueId: "f1", photoId: 9n })
    const upload = api.uploadFile({ type: "photo", file: new Uint8Array([1]) })
    await vi.waitFor(() => expect(realtimeSdk.client.connect).toHaveBeenCalledTimes(1))
    await api.close()
    finishConnect?.()
    await upload.catch(() => undefined)

    expect(realtimeSdk.client.close).toHaveBeenCalledTimes(1)
  })

  it("limits people search to users from allowed contexts", async () => {
    const allowedPayloadUser = user(2n, "Ali", "Allowed", "ali")
    const disallowedPayloadUser = user(3n, "Dena", "Secret", "dena")
    const allowedMemberUser = user(4n, "Sam", "Member", "sam")
    const requestedSpaceIds: bigint[] = []
    const getChats: GetChatsResult = {
      dialogs: [],
      folders: [],
      chats: [spaceChat(7n, "Allowed", 10n, 100n), spaceChat(8n, "Secret", 20n, 200n)],
      spaces: [space(10n, "Allowed Space"), space(20n, "Secret Space")],
      users: [allowedPayloadUser, disallowedPayloadUser],
      messages: [message(100n, 7n, 2n, "allowed"), message(200n, 8n, 3n, "secret")],
    }
    const getSpaceMembers: GetSpaceMembersResult = {
      members: [{ id: 1n, spaceId: 10n, userId: 4n, date: 1n, canAccessPublicChats: true }],
      users: [allowedMemberUser],
    }

    realtimeSdk.client.invoke.mockImplementation(async (method: Method, input: { getSpaceMembers?: { spaceId: bigint } }) => {
      if (method === Method.GET_CHATS) return { getChats }
      if (method === Method.GET_SPACE_MEMBERS) {
        const spaceId = input.getSpaceMembers?.spaceId
        if (spaceId == null) throw new Error("missing spaceId")
        requestedSpaceIds.push(spaceId)
        return { getSpaceMembers }
      }
      throw new Error(`unexpected method ${method}`)
    })

    const api = createInlineApi({
      baseUrl: "https://api.inline.test",
      token: "test-token",
      allowed: {
        allowedSpaceIds: [10n],
        allowDms: false,
        allowHomeThreads: false,
      },
    })

    const result = await api.searchPeople({ limit: 10 })

    expect(result.items.map((item) => item.userId)).toContain(2n)
    expect(result.items.map((item) => item.userId)).toContain(4n)
    expect(result.items.map((item) => item.userId)).not.toContain(3n)
    expect(requestedSpaceIds).toEqual([10n])
  })

  function fixtureApi(allowed = { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false }) {
    const chats = [spaceChat(7n, "Source", 10n, 100n), spaceChat(8n, "Destination", 10n, 90n)]
    realtimeSdk.client.invoke.mockImplementation(async (method: Method, input: any) => {
      if (method === Method.GET_CHATS) return { getChats: { chats, dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
      if (method === Method.GET_CHAT) return { getChat: { chat: chats.find((chat) => chat.id === input.getChat.peerId.type.chat.chatId) } }
      throw new Error(`unexpected method ${method}`)
    })
    return { chats, api: createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed }) }
  }

  function catalogReuseFixture() {
    const state: { payload: GetChatsResult } = {
      payload: {
        chats: [spaceChat(7n, "Allowed", 10n, 100n), spaceChat(8n, "Outside", 20n, 200n)],
        dialogs: [], folders: [], spaces: [space(10n, "Allowed Space"), space(20n, "Outside Space")],
        users: [user(2n, "Ali", "Allowed", "ali"), user(3n, "Dena", "Outside", "dena")],
        messages: [message(100n, 7n, 2n, "allowed"), message(200n, 8n, 3n, "outside")],
      },
    }
    realtimeSdk.client.invoke.mockImplementation(async (method: Method) => {
      if (method === Method.GET_CHATS) return { getChats: state.payload }
      if (method === Method.GET_SPACE_MEMBERS) return { getSpaceMembers: { members: [], users: [] } }
      throw new Error(`unexpected method ${method}`)
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n] } })
    const catalogCalls = () => realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)
    return { api, state, catalogCalls }
  }

  it.each(["listSpaces", "searchPeople"] as const)("reuses the mandatory catalog for a cold %s context", async (operation) => {
    const { api, catalogCalls } = catalogReuseFixture()
    try {
      if (operation === "listSpaces") {
        expect(await api.listSpaces({ limit: 10 })).toMatchObject([{ id: 10n, name: "Allowed Space", chatCount: 1 }])
      } else {
        expect((await api.searchPeople({ limit: 10 })).items.map((item) => item.userId)).toEqual([2n])
      }
      expect(catalogCalls()).toHaveLength(1)
      expect((await api.getEligibleChats()).map((chat) => chat.chatId)).toEqual([7n])
      expect(catalogCalls()).toHaveLength(1)
    } finally { await api.close() }
  })

  it("keeps a warm context's original expiry when a Space read fetches a newer catalog", async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
    const { api, state, catalogCalls } = catalogReuseFixture()
    try {
      expect(await api.listSpaces({})).toMatchObject([{ chatCount: 1 }])
      state.payload = { ...state.payload, chats: [], messages: [], users: [] }
      now = 5_000
      // The existing cache-first contract is unchanged. A mandatory catalog
      // fetch must not extend the original 15-second context lifetime.
      expect(await api.listSpaces({})).toMatchObject([{ chatCount: 1 }])
      now = 15_999
      expect((await api.getEligibleChats()).map((chat) => chat.chatId)).toEqual([7n])
      expect(catalogCalls()).toHaveLength(2)
      now = 16_000
      expect(await api.getEligibleChats()).toEqual([])
      expect(catalogCalls()).toHaveLength(3)
    } finally { await api.close(); clock.mockRestore() }
  })

  it("uses the supplied fresh snapshot after expiry and drops revoked catalog entries", async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
    const { api, state, catalogCalls } = catalogReuseFixture()
    try {
      expect((await api.getEligibleChats()).map((chat) => chat.chatId)).toEqual([7n])
      state.payload = { ...state.payload, chats: [], messages: [], users: [] }
      now = 16_000
      expect(await api.listSpaces({})).toMatchObject([{ chatCount: 0 }])
      expect(await api.getEligibleChats()).toEqual([])
      expect(catalogCalls()).toHaveLength(2)
    } finally { await api.close(); clock.mockRestore() }
  })

  it("does not launch another catalog request for concurrent cold Space and people reads", async () => {
    const { api, state, catalogCalls } = catalogReuseFixture()
    const finish: Array<() => void> = []
    realtimeSdk.client.invoke.mockImplementation(async (method: Method) => {
      if (method === Method.GET_CHATS) return await new Promise<{ getChats: GetChatsResult }>((resolve) => {
        finish.push(() => resolve({ getChats: state.payload }))
      })
      if (method === Method.GET_SPACE_MEMBERS) return { getSpaceMembers: { members: [], users: [] } }
      throw new Error(`unexpected method ${method}`)
    })
    const spaces = api.listSpaces({})
    const people = api.searchPeople({})
    try {
      await vi.waitFor(() => expect(finish).toHaveLength(2))
      for (const resolve of finish) resolve()
      expect(await spaces).toMatchObject([{ chatCount: 1 }])
      expect((await people).items.map((item) => item.userId)).toEqual([2n])
      expect(catalogCalls()).toHaveLength(2)
    } finally {
      for (const resolve of finish) resolve()
      await Promise.allSettled([spaces, people])
      await api.close()
    }
  })

  it("joins an existing context load instead of replacing it with the supplied payload", async () => {
    const { api, state, catalogCalls } = catalogReuseFixture()
    let finish: (() => void) | undefined
    realtimeSdk.client.invoke.mockImplementationOnce(async () => await new Promise<{ getChats: GetChatsResult }>((resolve) => {
      finish = () => resolve({ getChats: state.payload })
    }))
    const context = api.getEligibleChats()
    let spaces: ReturnType<typeof api.listSpaces> | undefined
    try {
      await vi.waitFor(() => expect(catalogCalls()).toHaveLength(1))
      spaces = api.listSpaces({})
      await vi.waitFor(() => expect(catalogCalls()).toHaveLength(2))
      finish?.()
      expect((await context).map((chat) => chat.chatId)).toEqual([7n])
      expect(await spaces).toMatchObject([{ chatCount: 1 }])
      expect(catalogCalls()).toHaveLength(2)
    } finally {
      finish?.()
      await Promise.allSettled([context, ...(spaces ? [spaces] : [])])
      await api.close()
    }
  })

  it.each(["listSpaces", "searchPeople"] as const)("preserves a mandatory %s catalog failure despite a warm context", async (operation) => {
    const { api, catalogCalls } = catalogReuseFixture()
    const failure = new Error("Catalog unavailable")
    try {
      await api.getEligibleChats()
      realtimeSdk.client.invoke.mockRejectedValueOnce(failure)
      await expect(operation === "listSpaces" ? api.listSpaces({}) : api.searchPeople({})).rejects.toBe(failure)
      expect(catalogCalls()).toHaveLength(2)
    } finally { await api.close() }
  })

  it.each(["conversation", "history", "context", "messages", "search"] as const)("legacy %s reads refuse missing DMs without invoking mutation-capable user-peer RPCs", async (operation) => {
    const { api } = fixtureApi({ allowedSpaceIds: [], allowDms: true, allowHomeThreads: false })
    const read = {
      conversation: () => api.getConversation({ userId: 2n }),
      history: () => api.recentMessages({ userId: 2n }),
      context: () => api.messageContext({ userId: 2n, anchorMessageId: 100n }),
      messages: () => api.getMessages({ userId: 2n, messageIds: [100n] }),
      search: () => api.searchMessages({ userId: 2n, query: "topic" }),
    }
    try {
      await expect(read[operation]()).rejects.toThrow("no existing approved DM conversation")
      expect(realtimeSdk.client.invoke.mock.calls.map(([method]) => method)).toEqual([Method.GET_CHATS])
      expect(sendCalls()).toHaveLength(0)
    } finally { await api.close() }
  })

  it("asks history for exactly the requested page when nothing is filtered", async () => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_SPACE) return { getSpace: { space: space(10n, "Team") } }
      if (method === Method.GET_CHAT_HISTORY) {
        const limit = input.getChatHistory.limit
        return { getChatHistory: { messages: Array.from({ length: limit }, (_, index) => message(100n - BigInt(index), 7n, 2n, "m")) } }
      }
      return invokeContext(method, input)
    })
    const historyLimits = () => realtimeSdk.client.invoke.mock.calls
      .filter(([method]) => method === Method.GET_CHAT_HISTORY)
      .map(([, input]) => input.getChatHistory.limit)
    try {
      const plain = await api.recentMessages({ chatId: 7n, limit: 20 })
      expect(plain.messages).toHaveLength(20)
      expect(plain.nextOffsetId).toBe(81n)
      expect(historyLimits()).toEqual([21])
      // A filter can skip messages, so filtered scans keep reading 50 at a time.
      await api.recentMessages({ chatId: 7n, limit: 20, direction: "sent" })
      expect(historyLimits()[1]).toBe(50)
      // A chat that ends exactly at the limit reports no further page.
      realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
        if (method === Method.GET_SPACE) return { getSpace: { space: space(10n, "Team") } }
        if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: Array.from({ length: 20 }, (_, index) => message(100n - BigInt(index), 7n, 2n, "m")) } }
        return invokeContext(method, input)
      })
      const exact = await api.recentMessages({ chatId: 7n, limit: 20 })
      expect(exact.messages).toHaveLength(20)
      expect(exact.nextOffsetId).toBeNull()
    } finally { await api.close() }
  })

  it.each(["conversation", "history", "context", "messages", "search"] as const)("legacy %s reads resolve approved existing DMs to a stable chat peer", async (operation) => {
    const { api, chats } = fixtureApi({ allowedSpaceIds: [], allowDms: true, allowHomeThreads: false })
    chats[0] = { ...chats[0]!, spaceId: undefined, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHAT_PARTICIPANTS) return { getChatParticipants: GetChatParticipantsResult.create() }
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: [] } }
      if (method === Method.GET_MESSAGES) return { getMessages: { messages: [] } }
      if (method === Method.SEARCH_MESSAGES) return { searchMessages: { messages: [] } }
      return invokeContext(method, input)
    })
    const read = {
      conversation: () => api.getConversation({ userId: 2n }),
      history: () => api.recentMessages({ userId: 2n }),
      context: () => api.messageContext({ userId: 2n, anchorMessageId: 100n }),
      messages: () => api.getMessages({ userId: 2n, messageIds: [100n] }),
      search: () => api.searchMessages({ userId: 2n, query: "topic" }),
    }
    try {
      expect(await read[operation]()).toMatchObject({ chat: { chatId: 7n, peerUserId: 2n } })
      const reads = realtimeSdk.client.invoke.mock.calls.filter(([method]) => method !== Method.GET_CHATS && method !== Method.GET_CHAT_PARTICIPANTS)
      expect(reads.length).toBeGreaterThan(0)
      for (const [, input] of reads) expect(input[input.oneofKind].peerId).toEqual({ type: { oneofKind: "chat", chat: { chatId: 7n } } })
    } finally { await api.close() }
  })

  it("refreshes existing-DM metadata rather than rejecting a DM created after the discovery cache warmed", async () => {
    const { api, chats } = fixtureApi({ allowedSpaceIds: [], allowDms: true, allowHomeThreads: false })
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => method === Method.GET_CHAT_HISTORY ? { getChatHistory: { messages: [] } } : invokeContext(method, input))
    try {
      expect(await api.getEligibleChats()).toEqual([])
      chats[0] = { ...chats[0]!, spaceId: undefined, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
      expect(await api.recentMessages({ userId: 2n })).toMatchObject({ chat: { chatId: 7n } })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(2)
    } finally { await api.close() }
  })

  it.each(["recent", "search", "filter-only search"])("%s includes only returned authors through bounded public profile lookup", async (operation) => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const messages = [message(100n, 7n, 2n, "Visible author"), message(99n, 7n, 4n, "Unknown author")]
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages } }
      if (method === Method.SEARCH_MESSAGES) return { searchMessages: { messages } }
      if (method === Method.GET_USERS) {
        expect(input.getUsers.userIds).toEqual([2n, 4n])
        return { oneofKind: "getUsers", getUsers: { users: [
          { ...user(2n, "Dena", "Example", "dena"), profilePhoto: { cdnUrl: "https://api.inline.chat/file?id=avatar_two&exp=1999999999&sig=fixture" } },
          { ...user(3n, "Unrelated", "Person", "other"), profilePhoto: { cdnUrl: "https://api.inline.chat/file?id=avatar_three&exp=1999999999&sig=fixture" } },
        ] } }
      }
      return invokeContext(method, input)
    })
    try {
      const result = operation === "recent"
        ? await api.recentMessages({ chatId: 7n })
        : await api.searchMessages({ chatId: 7n, query: operation === "search" ? "author" : undefined })
      expect(result.senderDisplayNames).toEqual({ "2": "Dena Example" })
      expect(result.senderAvatarUrls).toEqual({ "2": "https://api.inline.chat/file?id=avatar_two&exp=1999999999&sig=fixture" })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_USERS)).toHaveLength(1)
    } finally { await api.close() }
  })

  const canonicalReadOperations = ["conversation", "context", "recent context", "messages", "search", "filter-only search", "recent"] as const
  type CanonicalReadOperation = typeof canonicalReadOperations[number]
  function canonicalRead(api: ReturnType<typeof createInlineApi>, operation: CanonicalReadOperation) {
    switch (operation) {
      case "conversation": return api.getConversation({ chatId: 7n })
      case "context": return api.messageContext({ chatId: 7n, anchorMessageId: 100n })
      case "recent context": return api.messageContext({ chatId: 7n })
      case "messages": return api.getMessages({ chatId: 7n, messageIds: [100n, 100n, 99n] })
      case "search": return api.searchMessages({ chatId: 7n, query: "topic" })
      case "filter-only search": return api.searchMessages({ chatId: 7n })
      case "recent": return api.recentMessages({ chatId: 7n })
    }
  }

  function canonicalReadFixture(kind: "space" | "dm" = "space") {
    const peer = { ...user(2n, "Dena", "Example", "dena"), profilePhoto: { cdnUrl: "https://api.inline.chat/file?id=avatar_two&exp=1999999999&sig=fixture" } }
    const state = {
      chat: kind === "space" ? spaceChat(7n, "Source", 10n, 100n) : { ...spaceChat(7n, "DM", 10n, 100n), spaceId: undefined, peerId: { type: { oneofKind: "user" as const, user: { userId: 2n } } } },
      dialog: { chatId: 7n, archived: true, pinned: true, unreadCount: 2, readMaxId: 98n },
      failure: null as Error | null,
      missing: false,
      spaceFailure: false,
      usersFailure: false,
      authorUser: peer,
      spaceName: "Engineering",
    }
    const rows = [message(100n, 7n, 2n, "topic"), message(99n, 7n, 3n, "topic"), message(98n, 7n, 4n, "read topic")]
    const wire = (result: RpcResult["result"]) => RpcResult.fromBinary(RpcResult.toBinary(RpcResult.create({ result }))).result
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      switch (method) {
        case Method.GET_CHATS:
          return wire({ oneofKind: "getChats", getChats: { chats: [state.chat], dialogs: [state.dialog], users: [state.authorUser], spaces: [space(10n, state.spaceName)], messages: [rows[0]!], folders: [] } })
        case Method.GET_CHAT:
          expect(input.getChat.peerId).toEqual({ type: { oneofKind: "chat", chat: { chatId: 7n } } })
          expect(input.getChat.includeRecentMessages).not.toBe(true)
          if (state.failure) throw state.failure
          return wire({ oneofKind: "getChat", getChat: { chat: state.missing ? undefined : state.chat, dialog: state.dialog, user: kind === "dm" ? state.authorUser : undefined, pinnedMessageIds: [99n], messages: [] } })
        case Method.GET_SPACE:
          expect(input.getSpace.spaceId).toBe(10n)
          if (state.spaceFailure) throw new Error("SPACE_ID_INVALID")
          return wire({ oneofKind: "getSpace", getSpace: { space: space(10n, state.spaceName) } })
        case Method.GET_CHAT_PARTICIPANTS:
          return wire({ oneofKind: "getChatParticipants", getChatParticipants: GetChatParticipantsResult.create({ participants: [{ userId: 2n, date: 1n }], users: [state.authorUser], groupParticipants: [{ groupId: 20n, date: 1n }] }) })
        case Method.GET_MESSAGES:
          return wire({ oneofKind: "getMessages", getMessages: { messages: rows.filter((message) => input.getMessages.messageIds.includes(message.id)) } })
        case Method.GET_CHAT_HISTORY:
          return wire({ oneofKind: "getChatHistory", getChatHistory: { messages: rows } })
        case Method.SEARCH_MESSAGES:
          return wire({ oneofKind: "searchMessages", searchMessages: { messages: rows } })
        case Method.GET_USERS:
          if (state.usersFailure) throw new Error("RATE_LIMIT")
          return wire({ oneofKind: "getUsers", getUsers: { users: [state.authorUser].filter((user) => input.getUsers.userIds.includes(user.id)) } })
        default: throw new Error(`unexpected method ${method}`)
      }
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: true, allowHomeThreads: false } })
    return { api, state }
  }

  it.each(canonicalReadOperations)("cold canonical %s preserves wire metadata without a catalog read", async (operation) => {
    const { api } = canonicalReadFixture()
    try {
      const result = await canonicalRead(api, operation)
      expect(result.chat).toMatchObject({ chatId: 7n, title: "Source", spaceId: 10n, spaceName: "Engineering", archived: true, pinned: true, unreadCount: 2, readMaxId: 98n, lastMessageId: 100n, lastMessageDate: 100n })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHAT)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE)).toHaveLength(1)
      if (operation === "conversation") expect(result).toMatchObject({ pinnedMessageIds: [99n], groupParticipantCount: 1, participants: [{ userId: 2n, spaceNames: ["Engineering"] }] })
      expect(sendCalls()).toHaveLength(0)
      expect(realtimeSdk.client.invokeRaw.mock.calls.every(([method]) => method === Method.GET_USERS)).toBe(true)
    } finally { await api.close() }
  })

  it("reuses a space label across requests for one credential, never across credentials", async () => {
    const getSpaceCalls = () => realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE).length
    const { api: first } = canonicalReadFixture()
    await first.recentMessages({ chatId: 7n, freshChatAuthorization: true })
    await first.close()
    expect(getSpaceCalls()).toBe(1)

    // A new stateless request with the same credential authorizes the chat
    // again (GET_CHAT) but takes the label from the shared cache.
    const second = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: true, allowHomeThreads: false } })
    const reread = await second.recentMessages({ chatId: 7n, freshChatAuthorization: true })
    await second.close()
    expect(reread.chat).toMatchObject({ spaceName: "Engineering" })
    expect(getSpaceCalls()).toBe(1)
    expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHAT)).toHaveLength(2)

    const other = createInlineApi({ baseUrl: "https://api.inline.test", token: "other-token", allowed: { allowedSpaceIds: [10n], allowDms: true, allowHomeThreads: false } })
    await other.recentMessages({ chatId: 7n, freshChatAuthorization: true })
    await other.close()
    expect(getSpaceCalls()).toBe(2)
  })

  it.each(canonicalReadOperations)("cold canonical DM %s retains counterpart names without DM creation", async (operation) => {
    const { api } = canonicalReadFixture("dm")
    try {
      const result = await canonicalRead(api, operation)
      expect(result.chat).toMatchObject({ chatId: 7n, title: "Dena Example", chatTitle: "DM", kind: "dm", peerUserId: 2n, peerDisplayName: "Dena Example", peerUsername: "dena", archived: true, readMaxId: 98n, lastMessageDate: 100n })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS || method === Method.GET_SPACE)).toHaveLength(0)
      for (const [, input] of realtimeSdk.client.invoke.mock.calls) {
        const peerId = input[input.oneofKind]?.peerId
        if (peerId) expect(peerId.type.oneofKind).toBe("chat")
      }
    } finally { await api.close() }
  })

  it.each(canonicalReadOperations)("canonical %s fails closed on fresh revocation despite warm discovery", async (operation) => {
    const { api, state } = canonicalReadFixture()
    try {
      await api.getEligibleChats()
      realtimeSdk.client.invoke.mockClear()
      state.failure = new Error("CHAT_ID_INVALID")
      await expect(canonicalRead(api, operation)).rejects.toBe(state.failure)
      expect(realtimeSdk.client.invoke.mock.calls.map(([method]) => method)).toEqual([Method.GET_CHAT])
    } finally { await api.close() }
  })

  it.each(["denied", "missing", "unavailable", "wrong canonical ID"])("does not use stale metadata when fresh target is %s", async (failure) => {
    const { api, state } = canonicalReadFixture()
    try {
      await api.getEligibleChats()
      realtimeSdk.client.invoke.mockClear()
      if (failure === "denied") state.chat.spaceId = 20n
      if (failure === "missing") state.missing = true
      if (failure === "unavailable") state.failure = new Error("transport unavailable")
      if (failure === "wrong canonical ID") state.chat.id = 8n
      await expect(api.getConversation({ chatId: 7n })).rejects.toThrow(failure === "denied" ? "allowed context" : failure === "unavailable" ? "transport unavailable" : "missing chat")
      expect(realtimeSdk.client.invoke.mock.calls.map(([method]) => method)).toEqual([Method.GET_CHAT])
    } finally { await api.close() }
  })

  it("reads an authorized private chat even when its parent space cannot be read", async () => {
    const { api, state } = canonicalReadFixture()
    state.spaceFailure = true
    try {
      const result = await api.getConversation({ chatId: 7n })
      expect(result.chat).toMatchObject({ chatId: 7n, spaceId: 10n, spaceName: null, unreadCount: 2 })
      expect(result.participants[0]?.spaceNames).toEqual(["space 10"])
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE_MEMBERS || method === Method.GET_CHATS || method === Method.GET_USERS)).toHaveLength(0)
    } finally { await api.close() }
  })

  it("uses the fresh dialog read boundary without marking messages read", async () => {
    const { api } = canonicalReadFixture()
    try {
      const result = await api.recentMessages({ chatId: 7n, unreadOnly: true })
      expect(result.messages.map((message) => message.id)).toEqual([100n, 99n])
      expect(result.nextOffsetId).toBeNull()
      expect(result.chat.readMaxId).toBe(98n)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => ![Method.GET_CHAT, Method.GET_SPACE, Method.GET_MESSAGES, Method.GET_CHAT_HISTORY, Method.GET_USERS].includes(method))).toHaveLength(0)
      expect(realtimeSdk.client.invoke.mock.calls.find(([method]) => method === Method.GET_USERS)?.[1].getUsers.userIds).toEqual([2n, 3n])
    } finally { await api.close() }
  })

  it("omits unavailable optional public author labels while returning the authorized page", async () => {
    const { api, state } = canonicalReadFixture()
    state.usersFailure = true
    try {
      const result = await api.searchMessages({ chatId: 7n, query: "topic" })
      expect(result.messages.map((message) => message.id)).toEqual([100n, 99n, 98n])
      expect(result.senderDisplayNames).toEqual({})
      expect(result.senderAvatarUrls).toEqual({})
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
    } finally { await api.close() }
  })

  it("coalesces optional metadata for details and history while authorizing each read freshly", async () => {
    const { api } = canonicalReadFixture()
    try {
      await api.getConversation({ chatId: 7n })
      await api.recentMessages({ chatId: 7n })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHAT)).toHaveLength(2)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
    } finally { await api.close() }
  })

  it.each(["context", "recent context", "search", "filter-only search", "recent"] as const)("%s derives latest metadata from its actual page without another message RPC", async (operation) => {
    const { api } = canonicalReadFixture()
    try {
      const result = await canonicalRead(api, operation)
      expect(result.chat.lastMessageDate).toBe(100n)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)).toHaveLength(0)
    } finally { await api.close() }
  })

  it.each(["context", "search", "recent"] as const)("%s fetches missing latest metadata only after reading its older page", async (operation) => {
    const { api } = canonicalReadFixture()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: [message(99n, 7n, 2n, "older topic")] } }
      if (method === Method.SEARCH_MESSAGES) return { searchMessages: { messages: [message(99n, 7n, 2n, "older topic")] } }
      return invokeContext(method, input)
    })
    try {
      const result = await canonicalRead(api, operation)
      expect(result.chat.lastMessageDate).toBe(100n)
      const methods = realtimeSdk.client.invoke.mock.calls.map(([method]) => method)
      expect(methods.filter((method) => method === Method.GET_MESSAGES)).toHaveLength(1)
      expect(methods.indexOf(Method.GET_MESSAGES)).toBeGreaterThan(methods.indexOf(operation === "search" ? Method.SEARCH_MESSAGES : Method.GET_CHAT_HISTORY))
    } finally { await api.close() }
  })

  it("reuses authorized source-page metadata even when client filters omit its latest row", async () => {
    const { api } = canonicalReadFixture()
    try {
      const result = await api.searchMessages({ chatId: 7n, query: "topic", senderUserId: 3n })
      expect(result.messages.map((message) => message.id)).toEqual([99n])
      expect(result.chat.lastMessageDate).toBe(100n)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)).toHaveLength(0)
      expect(realtimeSdk.client.invokeRaw.mock.calls[0]?.[1].getUsers.userIds).toEqual([3n])
    } finally { await api.close() }
  })

  it("piggybacks latest metadata while preserving exact unique message selection and requested order", async () => {
    const { api } = canonicalReadFixture()
    try {
      const result = await api.getMessages({ chatId: 7n, messageIds: [99n, 98n, 99n] })
      expect(result.messages.map((message) => message.id)).toEqual([99n, 98n])
      expect(result.chat.lastMessageDate).toBe(100n)
      const queries = realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)
      expect(queries).toHaveLength(1)
      expect(queries[0]?.[1].getMessages.messageIds).toEqual([99n, 98n, 100n])
    } finally { await api.close() }
  })

  it.each([true, false])("respects the 1000-ID backend cap when the requested batch includes latest=%s", async (includesLatest) => {
    const { api, state } = canonicalReadFixture()
    if (!includesLatest) state.chat.lastMsgId = 2_000n
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_MESSAGES && input.getMessages.messageIds[0] === 2_000n) return { getMessages: { messages: [message(2_000n, 7n, 2n, "latest")] } }
      return invokeContext(method, input)
    })
    try {
      const result = await api.getMessages({ chatId: 7n, messageIds: Array.from({ length: 1_000 }, (_, index) => BigInt(index + 1)) })
      expect(result.messages.map((message) => message.id)).toEqual([98n, 99n, 100n])
      expect(result.chat.lastMessageDate).toBe(includesLatest ? 100n : 2_000n)
      const queries = realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)
      expect(queries.map(([, input]) => input.getMessages.messageIds.length)).toEqual(includesLatest ? [1_000] : [1_000, 1])
    } finally { await api.close() }
  })

  it("does not retry a latest row omitted from an already combined exact-message result", async () => {
    const { api } = canonicalReadFixture()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => method === Method.GET_MESSAGES ? { getMessages: { messages: [message(99n, 7n, 2n, "remaining")] } } : invokeContext(method, input))
    try {
      const result = await api.getMessages({ chatId: 7n, messageIds: [99n] })
      expect(result.messages.map((message) => message.id)).toEqual([99n])
      expect(result.chat.lastMessageDate).toBeNull()
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)).toHaveLength(1)
    } finally { await api.close() }
  })

  it("opens details and history with one fresh target and uses authorized participant profiles", async () => {
    const { api } = canonicalReadFixture()
    try {
      const result = await api.openConversation!({ chatId: 7n, limit: 2 })
      expect(result.details).toMatchObject({ chat: { lastMessageDate: 100n, unreadCount: 2, readMaxId: 98n }, pinnedMessageIds: [99n], groupParticipantCount: 1 })
      expect(result.history.messages.map((message) => message.id)).toEqual([100n, 99n])
      expect(result.history.nextOffsetId).toBe(99n)
      expect(result.history.senderDisplayNames).toEqual({ "2": "Dena Example" })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHAT)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES || method === Method.GET_CHATS)).toHaveLength(0)
      // Only an author missing from the authorized participant result needs lookup.
      expect(realtimeSdk.client.invokeRaw.mock.calls[0]?.[1].getUsers.userIds).toEqual([3n])
    } finally { await api.close() }
  })

  it("reauthorizes every logical open despite prior success and returns no stale payload on revocation", async () => {
    const { api, state } = canonicalReadFixture()
    try {
      await api.openConversation!({ chatId: 7n })
      realtimeSdk.client.invoke.mockClear()
      state.failure = new Error("CHAT_ID_INVALID")
      await expect(api.openConversation!({ chatId: 7n })).rejects.toBe(state.failure)
      expect(realtimeSdk.client.invoke.mock.calls.map(([method]) => method)).toEqual([Method.GET_CHAT])
    } finally { await api.close() }
  })

  it("starts both open readers after authorization and drains history before a details error", async () => {
    const { api } = canonicalReadFixture()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const failure = new Error("Participants unavailable")
    let finishHistory!: () => void
    const historyFinished = new Promise<void>((resolve) => { finishHistory = resolve })
    let participantsStarted = false
    let historyStarted = false
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHAT_PARTICIPANTS) { participantsStarted = true; throw failure }
      if (method === Method.GET_CHAT_HISTORY) { historyStarted = true; await historyFinished; return { getChatHistory: { messages: [] } } }
      return invokeContext(method, input)
    })
    try {
      let settled = false
      const opened = api.openConversation!({ chatId: 7n }).finally(() => { settled = true })
      const rejected = expect(opened).rejects.toBe(failure)
      await vi.waitFor(() => { expect(participantsStarted).toBe(true); expect(historyStarted).toBe(true) })
      expect(settled).toBe(false)
      finishHistory()
      await rejected
    } finally { finishHistory(); await api.close() }
  })

  it("keeps author lookup to one bounded batch for a full fifty-message page", async () => {
    const { api } = canonicalReadFixture()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const rows = Array.from({ length: 50 }, (_, index) => message(BigInt(100 - index), 7n, BigInt(index + 2), "topic"))
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: rows } }
      return invokeContext(method, input)
    })
    try {
      const result = await api.recentMessages({ chatId: 7n, limit: 50 })
      expect(result.messages).toHaveLength(50)
      const lookups = realtimeSdk.client.invokeRaw.mock.calls.filter(([method]) => method === Method.GET_USERS)
      expect(lookups).toHaveLength(1)
      expect(lookups[0]?.[1].getUsers.userIds).toEqual(rows.map((message) => message.fromId))
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
    } finally { await api.close() }
  })

  it("refreshes labels after discovery metadata expires while authorizing the canonical target first", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { api, state } = canonicalReadFixture()
    try {
      await api.getEligibleChats()
      vi.setSystemTime(15_001)
      state.spaceName = "Renamed engineering"
      state.authorUser = { ...state.authorUser, firstName: "Updated", lastName: "Author" }
      realtimeSdk.client.invoke.mockClear()
      const result = await api.searchMessages({ chatId: 7n, query: "topic" })
      expect(result.chat.spaceName).toBe("Renamed engineering")
      expect(result.senderDisplayNames).toEqual({ "2": "Updated Author" })
      expect(realtimeSdk.client.invoke.mock.calls[0]?.[0]).toBe(Method.GET_CHAT)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_USERS)).toHaveLength(1)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHATS)).toHaveLength(0)
    } finally { await api.close(); vi.useRealTimers() }
  })

  it("expires optional label reuse in a long-lived API without caching authorization", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { api, state } = canonicalReadFixture()
    try {
      await api.getConversation({ chatId: 7n })
      vi.setSystemTime(14_999)
      state.dialog.readMaxId = 99n
      const second = await api.recentMessages({ chatId: 7n, unreadOnly: true })
      expect(second.chat.readMaxId).toBe(99n)
      expect(second.messages.map((message) => message.id)).toEqual([100n])
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE)).toHaveLength(1)
      vi.setSystemTime(15_000)
      await api.getConversation({ chatId: 7n })
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_SPACE)).toHaveLength(2)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_MESSAGES)).toHaveLength(2)
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.GET_CHAT)).toHaveLength(3)
    } finally { await api.close(); vi.useRealTimers() }
  })

  it("continues recent history after the last consumed row without skipping the rest of a fetched page", async () => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const history = Array.from({ length: 100 }, (_, index) => message(BigInt(100 - index), 7n, index % 2 === 0 ? 2n : 3n, "text"))
    realtimeSdk.client.invoke.mockImplementation(async (method, input: any) => {
      if (method !== Method.GET_CHAT_HISTORY) return invokeContext(method, input)
      return { getChatHistory: { messages: history.filter((item) => input.getChatHistory.offsetId == null || item.id < input.getChatHistory.offsetId).slice(0, input.getChatHistory.limit) } }
    })
    try {
      const first = await api.recentMessages({ chatId: 7n, limit: 2, senderUserId: 2n })
      expect(first.messages.map((item) => item.id)).toEqual([100n, 98n])
      expect(first.nextOffsetId).toBe(98n)
      expect(first.scannedCount).toBe(3)
      const second = await api.recentMessages({ chatId: 7n, limit: 2, senderUserId: 2n, offsetId: first.nextOffsetId! })
      expect(second.messages.map((item) => item.id)).toEqual([96n, 94n])
      const last = await api.recentMessages({ chatId: 7n, offsetId: 4n, limit: 20 })
      expect(last.messages.map((item) => item.id)).toEqual([3n, 2n, 1n])
      expect(last.nextOffsetId).toBeNull()
    } finally { await api.close() }
  })

  it("filters and sorts conversation candidates before applying the requested limit", async () => {
    const { api, chats } = fixtureApi({ allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: true })
    chats[0]!.title = "Alpha"
    chats[1]!.title = "Alpha Roadmap"
    chats.push({ id: 9n, title: "Alpha", peerId: { type: { oneofKind: "chat", chat: { chatId: 9n } } }, date: 1n })
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      const result = await invokeContext(method, input)
      if (method === Method.GET_CHATS) {
        result.getChats.dialogs = [{ chatId: 8n, unreadCount: 2 }, { chatId: 9n, unreadCount: 2 }]
        result.getChats.messages = [message(100n, 7n, 1n, "read"), message(90n, 8n, 1n, "unread"), message(110n, 9n, 1n, "home")]
      }
      return result
    })
    try {
      const unread = await api.resolveConversation("Alpha", 1, { unreadOnly: true, spaceId: 10n, kind: "space_chat" })
      expect(unread.candidates.map((chat) => chat.chatId)).toEqual([8n])
      const recent = await api.resolveConversation("Alpha", 1, { sort: "recent" })
      expect(recent.candidates.map((chat) => chat.chatId)).toEqual([9n])
    } finally { await api.close() }
  })

  it("honors conversation limits above twenty within the advertised bound", async () => {
    const { api, chats } = fixtureApi()
    for (let index = 0; index < 30; index++) chats.push(spaceChat(BigInt(100 + index), "Alpha", 10n, 1n))
    try { expect((await api.resolveConversation("Alpha", 30)).candidates).toHaveLength(30) }
    finally { await api.close() }
  })

  it.each(["recent", "unread", "relevance"] as const)("keeps %s query order stable across limits with equal date and unread count", async (sort) => {
    const { api, chats } = fixtureApi({ allowedSpaceIds: [10n], allowDms: true, allowHomeThreads: false })
    chats[0] = { ...chats[0]!, title: "Alpha", spaceId: undefined, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    chats[1]!.title = "Alpha Roadmap"
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      const result = await invokeContext(method, input)
      if (method === Method.GET_CHATS) {
        result.getChats.dialogs = [{ chatId: 7n, unreadCount: 2 }, { chatId: 8n, unreadCount: 2 }]
        result.getChats.messages = [
          { ...message(100n, 7n, 2n, "exact DM match"), date: 1700000000n },
          { ...message(90n, 8n, 2n, "partial thread match"), date: 1700000000n },
        ]
      }
      return result
    })
    try {
      const one = await api.resolveConversation("Alpha", 1, { sort })
      const two = await api.resolveConversation("Alpha", 2, { sort })
      const expected = sort === "relevance" ? [7n, 8n] : [8n, 7n]
      expect(two.candidates.map((chat) => chat.chatId)).toEqual(expected)
      expect(one.selected?.chatId).toBe(expected[0])
      expect(two.selected?.chatId).toBe(one.selected?.chatId)
      expect(two.candidates.find((chat) => chat.chatId === 7n)!.score).toBeGreaterThan(two.candidates.find((chat) => chat.chatId === 8n)!.score)
    } finally { await api.close() }
  })

  it.each([{ name: "zero", groupIds: [] }, { name: "two", groupIds: [20n, 21n] }])("counts $name explicit group grants without expanding them into direct participants", async ({ groupIds }) => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method !== Method.GET_CHAT_PARTICIPANTS) return invokeContext(method, input)
      return { getChatParticipants: GetChatParticipantsResult.create({
        groupParticipants: groupIds.map((groupId) => ({ groupId, date: 1n })),
        users: [user(2n, "Group", "Member", "member")],
      }) }
    })
    try {
      const details = await api.getConversation({ chatId: 7n })
      expect(details.groupParticipantCount).toBe(groupIds.length)
      expect(details.participants).toEqual([])
    } finally { await api.close() }
  })

  it("keeps a search cursor on an empty page filtered by sender/time and forwards it to the next request", async () => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input: any) => {
      if (method !== Method.SEARCH_MESSAGES) return invokeContext(method, input)
      return { searchMessages: { messages: input.searchMessages.offsetId == null
        ? [message(100n, 7n, 3n, "topic"), message(99n, 7n, 3n, "topic")]
        : [message(98n, 7n, 2n, "topic")] } }
    })
    try {
      const first = await api.searchMessages({ chatId: 7n, query: "topic", limit: 2, senderUserId: 2n, until: 98n })
      expect(first.messages).toEqual([])
      expect(first.nextOffsetId).toBe(99n)
      expect(first.scannedCount).toBe(2)
      const second = await api.searchMessages({ chatId: 7n, query: "topic", limit: 2, senderUserId: 2n, until: 98n, offsetId: first.nextOffsetId! })
      expect(second.messages.map((item) => item.id)).toEqual([98n])
      expect(second.nextOffsetId).toBeNull()
      expect(realtimeSdk.client.invoke).toHaveBeenCalledWith(Method.SEARCH_MESSAGES, expect.objectContaining({ searchMessages: expect.objectContaining({ offsetId: 99n }) }))
    } finally { await api.close() }
  })

  it("creates a subthread through its actual wire result and preserves inherited context", async () => {
    const { api, chats } = fixtureApi()
    const child = { ...spaceChat(9n, "Child", 10n, 1n), parentChatId: 7n, parentMessageId: 100n }
    const wireResult = RpcResult.fromBinary(RpcResult.toBinary(RpcResult.create({ result: { oneofKind: "createSubthread", createSubthread: CreateSubthreadResult.create({ chat: child, anchorMessage: message(100n, 7n, 1n, "anchor") }) } }))).result
    realtimeSdk.client.invokeRaw.mockImplementation(async () => { chats.push(child); return wireResult })
    try {
      expect(await api.createSubthread({ parentChatId: 7n, parentMessageId: 100n, title: " Child ", participantUserIds: [2n, 2n] })).toMatchObject({ chat: { chatId: 9n, spaceId: 10n }, parentChatId: 7n, parentMessageId: 100n, anchorMessageId: 100n })
      expect(realtimeSdk.client.invokeRaw).toHaveBeenCalledWith(Method.CREATE_SUBTHREAD, expect.objectContaining({ createSubthread: expect.objectContaining({ parentChatId: 7n, parentMessageId: 100n, title: "Child", participants: [{ userId: 2n }] }) }))
    } finally { await api.close() }
  })

  it.each(["unavailable", "denied"])("retains the subthread receipt when a subsequent read is %s", async (failure) => {
    const { api } = fixtureApi()
    const child = { ...spaceChat(777n, "Confirmed child", 10n, 0n), parentChatId: 7n, parentMessageId: 100n }
    const wireResult = RpcResult.fromBinary(RpcResult.toBinary(RpcResult.create({ result: {
      oneofKind: "createSubthread",
      createSubthread: CreateSubthreadResult.create({ chat: child, anchorMessage: message(100n, 7n, 1n, "anchor") }),
    } }))).result
    let readsBeforeReceipt = 0
    realtimeSdk.client.invokeRaw.mockImplementation(async () => {
      readsBeforeReceipt = realtimeSdk.client.invoke.mock.calls.length
      realtimeSdk.client.invoke.mockImplementation(async (method) => {
        if (failure === "denied" && method === Method.GET_CHAT) return { getChat: { chat: { ...child, spaceId: 20n } } }
        throw new Error("Read unavailable after confirmed subthread creation")
      })
      return wireResult
    })
    try {
      await expect(api.createSubthread({ parentChatId: 7n, parentMessageId: 100n, title: "Confirmed child" }))
        .resolves.toMatchObject({ chat: { chatId: 777n, title: "Confirmed child", spaceId: 10n, kind: "space_chat" }, parentChatId: 7n, parentMessageId: 100n, anchorMessageId: 100n })
      expect(realtimeSdk.client.invokeRaw).toHaveBeenCalledTimes(1)
      expect(realtimeSdk.client.invoke).toHaveBeenCalledTimes(readsBeforeReceipt)
      // Creation invalidates discovery but never seeds an authorization bypass.
      await expect(api.getEligibleChats()).rejects.toThrow("Read unavailable")
      await expect(api.recentMessages({ chatId: 777n, freshChatAuthorization: true }))
        .rejects.toThrow(failure === "denied" ? "allowed context" : "Read unavailable")
    } finally { await api.close() }
  })

  it("rejects DM child creation without home access before invoking a mutation", async () => {
    const { api, chats } = fixtureApi({ allowedSpaceIds: [], allowDms: true, allowHomeThreads: false })
    chats[0] = { ...chats[0]!, spaceId: undefined, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    try {
      await expect(api.createSubthread({ parentChatId: 7n })).rejects.toThrow("requires home thread access")
      expect(realtimeSdk.client.invokeRaw).not.toHaveBeenCalled()
    } finally { await api.close() }
  })

  describe("threads under direct messages", () => {
    const thread = (id: bigint, title: string, parentChatId?: bigint): Chat =>
      ({ id, title, date: 1n, lastMsgId: 1n, ...(parentChatId != null ? { parentChatId } : {}), peerId: { type: { oneofKind: "chat", chat: { chatId: id } } } })
    const dm: Chat = { id: 20n, title: "Dena", date: 1n, lastMsgId: 1n, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    const underDm = thread(21n, "Plan under Dena", 20n)
    const deeper = thread(22n, "Plan deeper", 21n)
    const home = thread(30n, "Plan home")
    const underHome = thread(31n, "Plan under home", 30n)
    // Its parent is a chat this user can't open.
    const unknown = thread(41n, "Plan unknown", 40n)
    const all = [dm, underDm, deeper, home, underHome, unknown]

    const fixture = (grant: { allowDms: boolean; allowHomeThreads: boolean }, listed = all) => {
      realtimeSdk.client.invoke.mockImplementation(async (method: Method, input: any) => {
        if (method === Method.GET_CHATS) {
          return { getChats: { chats: listed, dialogs: listed.map((chat) => ({ chatId: chat.id, unreadCount: 1 })), users: [], spaces: [], messages: [], folders: [] } }
        }
        if (method === Method.GET_CHAT) {
          const chat = all.find((candidate) => candidate.id === input.getChat.peerId.type.chat.chatId)
          if (!chat) throw new ProtocolClientError("rpc-error", { code: 400, message: "Chat ID is invalid" })
          return { getChat: { chat } }
        }
        if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: [message(1n, input.getChatHistory.peerId.type.chat.chatId, 2n, "plan")] } }
        if (method === Method.GET_MESSAGES) return { getMessages: { messages: [] } }
        if (method === Method.SEARCH_MESSAGES) return { searchMessages: { messages: [] } }
        if (method === Method.GET_USERS) return { oneofKind: "getUsers", getUsers: { users: [] } }
        if (method === Method.GET_CHAT_PARTICIPANTS) return { getChatParticipants: GetChatParticipantsResult.create() }
        if (method === Method.SEND_MESSAGE) return { oneofKind: "sendMessage", sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }] } }
        throw new Error(`unexpected method ${Method[method]}`)
      })
      return createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [], ...grant } })
    }
    const lookedUp = () => realtimeSdk.client.invoke.mock.calls
      .filter(([method]) => method === Method.GET_CHAT)
      .map(([, input]) => input.getChat.peerId.type.chat.chatId)

    it("leaves them out of lists, title search and unread when direct messages are off", async () => {
      const api = fixture({ allowDms: false, allowHomeThreads: true })
      try {
        expect((await api.getEligibleChats()).map((chat) => chat.chatId).sort()).toEqual([30n, 31n])
        expect((await api.resolveConversation("plan", 20)).candidates.map((chat) => chat.chatId).sort()).toEqual([30n, 31n])
        expect((await api.unreadMessages({})).items.map((item) => item.chat.chatId).sort()).toEqual([30n, 31n])
        // Listed parents need no lookup; only the unlisted one is read.
        expect(lookedUp()).toEqual([40n])
      } finally { await api.close() }
    })

    it("leaves them out of archive pages and keeps the server's cursor", async () => {
      const api = fixture({ allowDms: false, allowHomeThreads: true }, [underDm, deeper, home, underHome, unknown])
      const invoke = realtimeSdk.client.invoke.getMockImplementation()!
      realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
        const result = await invoke(method, input)
        return method === Method.GET_CHATS ? { getChats: { ...result.getChats, nextOffset: { chatId: 41n } } } : result
      })
      try {
        const page = await api.listChats!({ includeSubthreads: true, limit: 5 })
        expect(page.chats.map((chat) => chat.chatId)).toEqual([30n, 31n])
        expect(page.nextAfterChatId).toBe(41n)
        expect(lookedUp().sort()).toEqual([20n, 40n])
      } finally { await api.close() }
    })

    const uses = (api: ReturnType<typeof createInlineApi>, chatId: bigint): Record<string, () => Promise<unknown>> => ({
      get: () => api.getConversation({ chatId }),
      open: () => api.openConversation!({ chatId }),
      history: () => api.recentMessages({ chatId }),
      context: () => api.messageContext({ chatId, anchorMessageId: 1n }),
      messages: () => api.getMessages({ chatId, messageIds: [1n] }),
      search: () => api.searchMessages({ chatId, query: "plan" }),
      send: () => api.sendMessage({ chatId, text: "hi", sendMode: "normal", parseMarkdown: true }),
      media: () => api.sendMediaMessage({ chatId, media: { kind: "photo", id: 5n }, sendMode: "normal", parseMarkdown: true }),
      forwardFrom: () => api.forwardMessages({ sourceChatId: chatId, destinationChatId: 30n, messageIds: [1n] }),
      forwardTo: () => api.forwardMessages({ sourceChatId: 30n, destinationChatId: chatId, messageIds: [1n] }),
      subthread: () => api.createSubthread({ parentChatId: chatId }),
    })

    it.each([[21n, "under a direct message"], [22n, "deeper under one"], [41n, "under a chat this user can't open"]])("refuses to read, search or write chat %s, %s", async (chatId) => {
      for (const use of Object.keys(uses(fixture({ allowDms: false, allowHomeThreads: true }), chatId))) {
        const api = fixture({ allowDms: false, allowHomeThreads: true })
        realtimeSdk.client.invoke.mockClear()
        await expect(uses(api, chatId)[use]!(), use).rejects.toThrow("not in an allowed context")
        // Refused on the chat itself, before any message or write.
        expect(realtimeSdk.client.invoke.mock.calls.every(([method]) => method === Method.GET_CHAT), use).toBe(true)
        await api.close()
      }
    })

    it("still opens home threads and threads under them", async () => {
      const api = fixture({ allowDms: false, allowHomeThreads: true })
      try {
        expect((await api.recentMessages({ chatId: 31n })).messages).toHaveLength(1)
        expect((await api.recentMessages({ chatId: 30n })).messages).toHaveLength(1)
        expect((await api.sendMessage({ chatId: 31n, text: "hi", sendMode: "normal", parseMarkdown: true })).messageId).toBe(300n)
      } finally { await api.close() }
    })

    it("reports a failed parent lookup instead of deciding without it, and asks again next time", async () => {
      const api = fixture({ allowDms: false, allowHomeThreads: true })
      const invoke = realtimeSdk.client.invoke.getMockImplementation()!
      let fail = true
      realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
        if (fail && method === Method.GET_CHAT && input.getChat.peerId.type.chat.chatId === 30n) {
          fail = false
          throw new ProtocolClientError("timeout")
        }
        return invoke(method, input)
      })
      try {
        await expect(api.recentMessages({ chatId: 31n })).rejects.toThrow("timeout")
        expect((await api.recentMessages({ chatId: 31n })).messages).toHaveLength(1)
      } finally { await api.close() }
    })

    it("reports a failed parent lookup in a list too", async () => {
      const api = fixture({ allowDms: false, allowHomeThreads: true }, [home, underDm])
      const invoke = realtimeSdk.client.invoke.getMockImplementation()!
      realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
        if (method === Method.GET_CHAT) throw new ProtocolClientError("rpc-error", { code: 429, message: "Too many requests" })
        return invoke(method, input)
      })
      try {
        await expect(api.listChats!({ includeSubthreads: true, limit: 5 })).rejects.toThrow("Too many requests")
      } finally { await api.close() }
    })

    it("follows a parent into a space, and closes threads whose parents form a loop", async () => {
      const inSpace: Chat = { ...thread(50n, "Plan in a space"), spaceId: 9n }
      const underSpace = thread(51n, "Plan under a space thread", 50n)
      const loopA = thread(60n, "Plan loop", 61n)
      const loopB = thread(61n, "Plan loop back", 60n)
      const many = Array.from({ length: 20 }, (_, index) => thread(BigInt(100 + index), "Plan many", index % 2 ? 20n : 30n))
      const api = fixture({ allowDms: false, allowHomeThreads: true }, [...all, inSpace, underSpace, loopA, loopB, ...many])
      try {
        const open = (await api.getEligibleChats()).map((chat) => chat.chatId)
        expect(open.sort()).toEqual([30n, 31n, 51n, ...many.filter((chat) => chat.parentChatId === 30n).map((chat) => chat.id)].sort())
      } finally { await api.close() }
    })

    it("changes nothing for the other choices, and looks nothing up", async () => {
      const both = fixture({ allowDms: true, allowHomeThreads: true })
      expect((await both.getEligibleChats()).map((chat) => chat.chatId).sort()).toEqual([20n, 21n, 22n, 30n, 31n, 41n])
      await both.recentMessages({ chatId: 22n })
      expect(lookedUp()).toEqual([22n])
      await both.close()
      realtimeSdk.client.invoke.mockClear()
      const onlyDms = fixture({ allowDms: true, allowHomeThreads: false })
      expect((await onlyDms.getEligibleChats()).map((chat) => chat.chatId)).toEqual([20n])
      await expect(onlyDms.recentMessages({ chatId: 21n })).rejects.toThrow("not in an allowed context")
      expect(lookedUp()).toEqual([21n])
      await onlyDms.close()
    })
  })

  describe("who a mention doesn't reach", () => {
    const person = (id: bigint, name: string) => user(id, name, "Ortiz", name.toLowerCase())
    const peer = (chatId: bigint) => ({ type: { oneofKind: "chat" as const, chat: { chatId } } })
    const launch: Chat = { ...spaceChat(7n, "Launch", 10n, 1n), peerId: peer(7n) }
    const reply: Chat = { ...spaceChat(8n, "Re: invoice", 10n, 1n), peerId: peer(8n), parentChatId: 7n }
    const general: Chat = { ...spaceChat(9n, "General", 10n, 1n), peerId: peer(9n), isPublic: true }
    const underGeneral: Chat = { ...spaceChat(11n, "Re: general", 10n, 1n), peerId: peer(11n), parentChatId: 9n }
    const underClosed: Chat = { ...spaceChat(12n, "Re: closed", 10n, 1n), peerId: peer(12n), parentChatId: 99n }
    const home: Chat = { id: 30n, title: "Trip", date: 1n, lastMsgId: 1n, peerId: peer(30n) }
    const dm: Chat = { id: 20n, title: "Dena", date: 1n, lastMsgId: 1n, peerId: { type: { oneofKind: "user", user: { userId: 2n } } } }
    const underDm: Chat = { id: 21n, title: "Re: Dena", date: 1n, lastMsgId: 1n, peerId: peer(21n), parentChatId: 20n }
    // 1 me, 2 Dena (in Launch), 3 Kim (in Launch through a group), 4 Sam (in the space),
    // 5 Guest (in the space, without its public threads), 6 Eve (outside), 41 Ann (only in the reply thread).
    const inThread: Record<string, { participants: bigint[]; groups?: bigint[] }> = {
      "7": { participants: [1n, 2n], groups: [3n] }, "8": { participants: [41n] }, "30": { participants: [1n] },
    }

    const fixture = (answers: Partial<Record<Method, (input: any) => unknown>> = {}) => {
      const chats = [launch, reply, general, underGeneral, underClosed, home, dm, underDm]
      const respond = async (method: Method, input: any): Promise<any> => {
        const answer = answers[method]
        if (answer) return answer(input)
        if (method === Method.GET_CHAT) {
          const chat = chats.find((candidate) => candidate.id === input.getChat.peerId.type.chat.chatId)
          if (!chat) throw new ProtocolClientError("rpc-error", { code: 400, message: "Chat ID is invalid" })
          return { getChat: { chat } }
        }
        if (method === Method.GET_SPACE) return { getSpace: { space: space(10n, "Acme") } }
        if (method === Method.GET_CHAT_PARTICIPANTS) {
          const people = inThread[input.getChatParticipants.chatId.toString()]
          return { getChatParticipants: GetChatParticipantsResult.create({
            participants: (people?.participants ?? []).map((userId) => ({ userId, date: 1n })),
            groups: people?.groups ? [{ id: 1n, spaceId: 10n, name: "Design", memberCount: 1, userIds: people.groups, currentUserIsMember: false, date: 1n }] : [],
          }) }
        }
        if (method === Method.GET_SPACE_MEMBERS) {
          return { getSpaceMembers: {
            members: [1n, 2n, 3n, 4n, 5n, 41n].map((userId) => ({ id: userId, spaceId: 10n, userId, date: 1n, canAccessPublicChats: userId !== 5n })),
            users: [person(4n, "Sam"), person(5n, "Guest")],
          } }
        }
        if (method === Method.GET_USERS) return { getUsers: { users: input.getUsers.userIds.includes(6n) ? [person(6n, "Eve")] : [] } }
        if (method === Method.SEND_MESSAGE) return { sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 300n, randomId: 1n } } }], addedUserIds: [4n], unaddedUserIds: [] } }
        throw new Error(`unexpected method ${Method[method]}`)
      }
      realtimeSdk.client.invoke.mockImplementation(respond)
      realtimeSdk.client.invokeRaw.mockImplementation(respond)
      return createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: true, allowHomeThreads: true } })
    }
    const outside = async (chatId: bigint, userIds: bigint[]) => {
      const api = fixture()
      try {
        return (await api.mentionOutsiders({ chatId, userIds, withNames: true })).people.map(({ name, addable }) => `${name}${addable ? "" : ", can't be added"}`)
      } finally { await api.close() }
    }

    it.each<[string, bigint, bigint[], string[]]>([
      ["in the thread, or in through a group", 7n, [2n, 3n], []],
      ["in the space only, and outside the space", 7n, [2n, 4n, 6n, 4n], ["Sam Ortiz", "Eve Ortiz, can't be added"]],
      ["a reply thread: its own people and its parent's", 8n, [41n, 2n, 3n, 4n], ["Sam Ortiz"]],
      ["a reply thread under a public thread", 11n, [4n, 5n], ["Guest Ortiz"]],
      ["a reply thread under a direct message", 21n, [2n, 6n], ["Eve Ortiz"]],
      ["a thread outside spaces takes anyone", 30n, [6n, 77n], ["Eve Ortiz", "user 77"]],
      ["unknown when a parent can't be opened", 12n, [4n], []],
      ["nobody can be added to a public thread", 9n, [6n], []],
      ["nor to a direct message", 20n, [6n], []],
    ])("%s", async (_, chatId, userIds, expected) => {
      expect(await outside(chatId, userIds)).toEqual(expected)
    })

    it("names the thread and the space, and leaves every name out when asked to", async () => {
      const api = fixture()
      try {
        expect(await api.mentionOutsiders({ chatId: 7n, userIds: [], withNames: true })).toEqual({ title: "Launch", spaceName: "Acme", people: [] })
        expect(await api.mentionOutsiders({ chatId: 7n, userIds: [4n, 6n], withNames: false })).toEqual({
          title: null, spaceName: null,
          people: [{ userId: 4n, name: "user 4", addable: true }, { userId: 6n, name: "user 6", addable: false }],
        })
        expect(realtimeSdk.client.invokeRaw).not.toHaveBeenCalled()
      } finally { await api.close() }
    })

    it("still answers when names can't be read, but not when access can't", async () => {
      const failing = () => { throw new ProtocolClientError("timeout") }
      const nameless = fixture({ [Method.GET_USERS]: failing })
      expect((await nameless.mentionOutsiders({ chatId: 30n, userIds: [6n], withNames: true })).people).toEqual([{ userId: 6n, name: "user 6", addable: true }])
      await nameless.close()
      const blind = fixture({ [Method.GET_CHAT_PARTICIPANTS]: failing })
      await expect(blind.mentionOutsiders({ chatId: 7n, userIds: [4n], withNames: true })).rejects.toThrow("timeout")
      await blind.close()
    })

    it("asks the server to add people only when told to, and reports who was added", async () => {
      const api = fixture()
      const common = { chatId: 7n, text: "[@Sam](inline://user?id=4) hi", sendMode: "normal" as const, parseMarkdown: true }
      const media = { kind: "photo" as const, id: 5n }
      try {
        expect(await api.sendMessage(common)).not.toHaveProperty("addedUserIds")
        expect(await api.sendMessage({ ...common, addMentionedUsers: true })).toMatchObject({ messageId: 300n, addedUserIds: [4n], unaddedUserIds: [] })
        expect(await api.sendMediaMessage({ ...common, media, addMentionedUsers: true })).toMatchObject({ addedUserIds: [4n] })
        await api.sendMediaMessage({ ...common, text: " ", media, addMentionedUsers: true })
        expect(sendCalls().map(([, input]) => input.sendMessage.addMentionedUsers)).toEqual([undefined, true, true, undefined])
      } finally { await api.close() }
    })
  })

  it("names a best match only when one person fits", async () => {
    const people = [user(1n, "Sam", "Ortiz", "samo"), user(2n, "Sam", "Lee", "samlee"), user(3n, "Samantha", "Ray", "sray"), user(4n, "Dena", "Ray", "sam")]
    realtimeSdk.client.invoke.mockImplementation(async (method: Method) => {
      // A DM with Sam Ortiz doesn't make them the Sam that was meant.
      if (method === Method.GET_CHATS) return { getChats: { dialogs: [], folders: [], spaces: [space(10n, "Acme")], users: people, messages: [], chats: [{ id: 20n, title: "", date: 1n, peerId: { type: { oneofKind: "user", user: { userId: 1n } } } }] } }
      if (method === Method.GET_SPACE_MEMBERS) return { getSpaceMembers: { members: [], users: people } }
      throw new Error(`unexpected method ${method}`)
    })
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: true } })
    const best = async (query?: string) => {
      const result = await api.searchPeople({ ...(query ? { query } : {}), limit: 1 })
      return result.bestMatch?.userId ?? null
    }
    try {
      expect(await best("sam")).toBeNull()
      expect(await best("Sam Ortiz")).toBe(1n)
      expect(await best("@samlee")).toBe(2n)
      expect(await best("sam o")).toBe(1n)
      expect(await best("samantha")).toBe(3n)
      expect(await best("ra")).toBeNull()
      expect(await best("4")).toBe(4n)
      expect(await best()).toBeNull()
      expect((await api.searchPeople({ query: "sam", limit: 10 })).items.map((person) => person.userId)).toContain(1n)
    } finally { await api.close() }
  })

  it("maps ordered forwarding receipts from protobuf updates, preserving repeated source IDs", async () => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const updates = [501n, 502n, 503n].map((messageId) => Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId, randomId: 0n } } }))
    const wireResult = ForwardMessagesResult.fromBinary(ForwardMessagesResult.toBinary(ForwardMessagesResult.create({ updates })))
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => method === Method.FORWARD_MESSAGES ? { forwardMessages: wireResult } : invokeContext(method, input))
    try {
      const result = await api.forwardMessages({ sourceChatId: 7n, destinationChatId: 8n, messageIds: [100n, 90n, 100n], shareForwardHeader: false })
      expect(result.messages).toEqual([{ sourceMessageId: 100n, destinationMessageId: 501n }, { sourceMessageId: 90n, destinationMessageId: 502n }, { sourceMessageId: 100n, destinationMessageId: 503n }])
      expect(realtimeSdk.client.invoke).toHaveBeenLastCalledWith(Method.FORWARD_MESSAGES, expect.objectContaining({ forwardMessages: expect.objectContaining({ messageIds: [100n, 90n, 100n], shareForwardHeader: false }) }))
    } finally { await api.close() }
  })

  it("names the forwarded messages that are gone and maps the rest", async () => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    const updates = [501n, 502n].map((messageId) => Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId, randomId: 0n } } }))
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.FORWARD_MESSAGES) return { forwardMessages: ForwardMessagesResult.create({ updates }) }
      if (method === Method.GET_MESSAGES) return { getMessages: { messages: [{ id: 100n }] } }
      return invokeContext(method, input)
    })
    try {
      const result = await api.forwardMessages({ sourceChatId: 7n, destinationChatId: 8n, messageIds: [100n, 90n, 100n] })
      expect(result.messages).toEqual([{ sourceMessageId: 100n, destinationMessageId: 501n }, { sourceMessageId: 100n, destinationMessageId: 502n }])
      expect(result.missingMessageIds).toEqual([90n])
    } finally { await api.close() }
  })

  it.each(["source", "destination"])("checks %s forwarding context before invoking a mutation", async (disallowed) => {
    const { api, chats } = fixtureApi()
    chats[disallowed === "source" ? 0 : 1]!.spaceId = 20n
    try {
      await expect(api.forwardMessages({ sourceChatId: 7n, destinationChatId: 8n, messageIds: [100n] })).rejects.toThrow("allowed context")
      expect(realtimeSdk.client.invoke.mock.calls.some(([method]) => method === Method.FORWARD_MESSAGES)).toBe(false)
    } finally { await api.close() }
  })

  it.each(["rpc error", "incomplete receipts", "a count that does not add up"])("reports possible partial delivery after %s", async (failure) => {
    const { api } = fixtureApi()
    const invokeContext = realtimeSdk.client.invoke.getMockImplementation()!
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_MESSAGES) return { getMessages: { messages: [{ id: 100n }, { id: 99n }] } }
      if (method !== Method.FORWARD_MESSAGES) return invokeContext(method, input)
      if (failure === "rpc error") throw new Error("MESSAGE_ID_INVALID")
      if (failure === "a count that does not add up") {
        return { forwardMessages: ForwardMessagesResult.create({ updates: [Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 501n, randomId: 0n } } })] }) }
      }
      return { forwardMessages: ForwardMessagesResult.create({ updates: [] }) }
    })
    try {
      await expect(api.forwardMessages({ sourceChatId: 7n, destinationChatId: 8n, messageIds: [100n, 99n] })).rejects.toThrow("Some messages may already have been delivered")
      expect(realtimeSdk.client.invoke.mock.calls.filter(([method]) => method === Method.FORWARD_MESSAGES)).toHaveLength(1)
    } finally { await api.close() }
  })

  it.each([
    "https://example.com/file?id=avatar&exp=1999999999&sig=fixture",
    "http://api.inline.chat/file?id=avatar&exp=1999999999&sig=fixture",
    "https://api.inline.chat/other?id=avatar&exp=1999999999&sig=fixture",
    "https://user:pass@api.inline.chat/file?id=avatar&exp=1999999999&sig=fixture",
    "https://api.inline.chat/file?id=avatar&exp=1999999999&sig=fixture#fragment",
    "https://api.inline.chat/file?id=avatar",
    "data:image/svg+xml,<svg/>",
  ])("omits unsupported profile image URL %s", async (cdnUrl) => {
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false } })
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.GET_CHATS) return { getChats: { chats: [spaceChat(7n, "Source", 10n, 100n)], dialogs: [], users: [{ ...user(2n, "Dena", "Example", "dena"), profilePhoto: { cdnUrl } }], spaces: [], messages: [], folders: [] } }
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Source", 10n, 100n) } }
      if (method === Method.GET_USERS) return { oneofKind: "getUsers", getUsers: { users: [{ ...user(2n, "Dena", "Example", "dena"), profilePhoto: { cdnUrl } }] } }
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: [message(100n, 7n, 2n, "Hello")] } }
      throw new Error(`unexpected method ${method}`)
    })
    try {
      const result = await api.recentMessages({ chatId: 7n })
      expect(result.senderAvatarUrls).toEqual({})
      expect(result.senderDisplayNames).toEqual({ "2": "Dena Example" })
    } finally { await api.close() }
  })

  it("continues after the last returned row when only 20 of 50 fetched rows fit", async () => {
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false } })
    const rows = Array.from({ length: 70 }, (_, index) => message(BigInt(100 - index), 7n, 2n, "Context"))
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHATS) return { getChats: { chats: [spaceChat(7n, "Source", 10n, 100n)], dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Source", 10n, 100n) } }
      if (method === Method.GET_CHAT_HISTORY) {
        const offset = input.getChatHistory.offsetId
        return { getChatHistory: { messages: rows.filter((row) => offset == null || row.id < offset).slice(0, input.getChatHistory.limit) } }
      }
      throw new Error(`unexpected method ${method}`)
    })
    try {
      const first = await api.recentMessages({ chatId: 7n, limit: 20 })
      expect(first.messages.map((row) => row.id)).toEqual(rows.slice(0, 20).map((row) => row.id))
      expect(first.nextOffsetId).toBe(81n)
      const second = await api.recentMessages({ chatId: 7n, limit: 20, offsetId: first.nextOffsetId! })
      expect(second.messages.map((row) => row.id)).toEqual(rows.slice(20, 40).map((row) => row.id))
    } finally { await api.close() }
  })

  it("reports an exhausted short history page so refresh can remove deleted oldest messages", async () => {
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false } })
    let rows = [message(100n, 7n, 2n, "Newer"), message(99n, 7n, 2n, "Oldest")]
    realtimeSdk.client.invoke.mockImplementation(async (method) => {
      if (method === Method.GET_CHATS) return { getChats: { chats: [spaceChat(7n, "Source", 10n, 100n)], dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Source", 10n, 100n) } }
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: rows } }
      throw new Error(`unexpected method ${method}`)
    })
    try {
      expect((await api.recentMessages({ chatId: 7n, limit: 50 })).nextOffsetId).toBeNull()
      rows = rows.slice(0, 1)
      const refreshed = await api.recentMessages({ chatId: 7n, limit: 50 })
      expect(refreshed.messages.map((row) => row.id)).toEqual([100n])
      expect(refreshed.nextOffsetId).toBeNull()
    } finally { await api.close() }
  })

  it.each(["search", "filter-only search"])("%s reports continuation only when the source may have more rows", async (operation) => {
    const api = createInlineApi({ baseUrl: "https://api.inline.test", token: "test-token", allowed: { allowedSpaceIds: [10n], allowDms: false, allowHomeThreads: false } })
    const rows = [message(100n, 7n, 2n, "Source"), message(99n, 7n, 2n, "Source")]
    realtimeSdk.client.invoke.mockImplementation(async (method, input) => {
      if (method === Method.GET_CHATS) return { getChats: { chats: [spaceChat(7n, "Source", 10n, 100n)], dialogs: [], users: [], spaces: [], messages: [], folders: [] } }
      if (method === Method.GET_CHAT) return { getChat: { chat: spaceChat(7n, "Source", 10n, 100n) } }
      if (method === Method.SEARCH_MESSAGES) return { searchMessages: { messages: rows } }
      if (method === Method.GET_CHAT_HISTORY) return { getChatHistory: { messages: input.getChatHistory.offsetId == null ? rows : [] } }
      throw new Error(`unexpected method ${method}`)
    })
    try {
      const found = await api.searchMessages({ chatId: 7n, limit: 2, query: operation === "search" ? "Source" : undefined, until: 90n })
      expect(found.messages).toEqual([])
      expect(found.nextOffsetId).toBe(operation === "search" ? 99n : null)
    } finally { await api.close() }
  })
})
