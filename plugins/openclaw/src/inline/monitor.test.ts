import os from "node:os"
import path from "node:path"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { renameSync, unlinkSync, writeFileSync } from "node:fs"
import { InlineInboundInbox } from "./inbound-inbox.js"
import { noteInlineQuestionAsked } from "./active-thread-route.js"
import { clearInlineReplyThreadRouteCacheForTest, rememberInlineReplyThreadRoute } from "./thread-routes.js"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import {
  INLINE_ACTION_CALLBACK_DATA_MAX_BYTES,
  INLINE_ACTION_LABEL_MAX_LENGTH,
} from "./outbound-sanitize"

const modelRuntimeMocks = vi.hoisted(() => ({
  buildModelsProviderData: vi.fn(),
  resolveDefaultModelForAgent: vi.fn(),
  getSessionEntryAsync: vi.fn(),
  applySessionEntryPatch: vi.fn(),
  applyModelOverrideToSessionEntry: vi.fn(),
}))

const SET_BOT_PRESENCE_STATE = 59
const BOT_PRESENCE_IDLE = 2
const BOT_PRESENCE_HAPPY = 3
const BOT_PRESENCE_WAVING = 4
const BOT_PRESENCE_JUMPING = 5
const BOT_PRESENCE_FAILED = 6
const BOT_PRESENCE_WAITING = 7
const BOT_PRESENCE_RUNNING = 8
const BOT_PRESENCE_REVIEW = 9
const UPDATE_DIALOG_FOLLOW_MODE = 60

vi.mock("openclaw/plugin-sdk/models-provider-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/models-provider-runtime")>(
    "openclaw/plugin-sdk/models-provider-runtime",
  )
  return {
    ...actual,
    buildModelsProviderData: modelRuntimeMocks.buildModelsProviderData,
  }
})

vi.mock("openclaw/plugin-sdk/agent-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/agent-runtime")>(
    "openclaw/plugin-sdk/agent-runtime",
  )
  return {
    ...actual,
    resolveDefaultModelForAgent: modelRuntimeMocks.resolveDefaultModelForAgent,
  }
})

vi.mock("openclaw/plugin-sdk/session-store-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
    "openclaw/plugin-sdk/session-store-runtime",
  )
  return {
    ...actual,
    getSessionEntryAsync: modelRuntimeMocks.getSessionEntryAsync,
    applySessionEntryPatch: modelRuntimeMocks.applySessionEntryPatch,
  }
})

vi.mock("openclaw/plugin-sdk/model-session-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/model-session-runtime")>(
    "openclaw/plugin-sdk/model-session-runtime",
  )
  return {
    ...actual,
    applyModelOverrideToSessionEntry: modelRuntimeMocks.applyModelOverrideToSessionEntry,
  }
})

type MonitorHarness = {
  stateDir: string
  monitorInlineProvider: typeof import("./monitor")["monitorInlineProvider"]
  agentEventListenerCount: () => number
  calls: {
    sendMessage: ReturnType<typeof vi.fn>
    invokeRaw: ReturnType<typeof vi.fn>
    uploadFile: ReturnType<typeof vi.fn>
    readRemoteMediaBuffer: ReturnType<typeof vi.fn>
    saveMediaBuffer: ReturnType<typeof vi.fn>
    resolveAgentRoute: ReturnType<typeof vi.fn>
    recordInboundSession: ReturnType<typeof vi.fn>
    finalizeInboundContext: ReturnType<typeof vi.fn>
    dispatchReply: ReturnType<typeof vi.fn>
    enqueueSystemEvent: ReturnType<typeof vi.fn>
    answerMessageAction: ReturnType<typeof vi.fn>
    answerBotChatSettings: ReturnType<typeof vi.fn>
    mutateConfigFile: ReturnType<typeof vi.fn>
    setMyBotCapabilities: ReturnType<typeof vi.fn>
    closeClient: ReturnType<typeof vi.fn>
    triggerAuthenticationError: ReturnType<typeof vi.fn>
    upsertPairingRequest: ReturnType<typeof vi.fn>
    buildPairingReply: ReturnType<typeof vi.fn>
    readAllowFromStore: ReturnType<typeof vi.fn>
  }
}

type MonitorSetup = {
  onEventsConsumed?: () => void
  stateDir?: string
  eventClient?: import("@inline-chat/realtime-sdk").InlineSdkClient
  me?: {
    userId?: bigint
    username?: string
  }
  events: Array<
    | {
        kind: "message.new"
        chatId: bigint
        message: {
          id: bigint
          date: bigint
          fromId: bigint
          message: string
          out?: boolean
          mentioned?: boolean
          replyToMsgId?: bigint
        }
        seq?: number
        /** Holds this and later events until it resolves. */
        waitFor?: () => Promise<void>
      }
    | {
        kind: "message.edit"
        chatId: bigint
        message: {
          id: bigint
          date: bigint
          fromId: bigint
          message: string
          out?: boolean
          mentioned?: boolean
          replyToMsgId?: bigint
        }
        seq?: number
      }
    | {
        kind: "message.delete"
        chatId: bigint
        messageIds: bigint[]
        seq?: number
        date?: bigint
      }
    | {
        kind: "reaction.add"
        chatId: bigint
        reaction: {
          emoji: string
          userId: bigint
          messageId: bigint
          chatId: bigint
          date: bigint
        }
        seq?: number
        date?: bigint
      }
    | {
        kind: "reaction.delete"
        chatId: bigint
        emoji: string
        userId: bigint
        messageId: bigint
        seq?: number
        date?: bigint
      }
    | {
        kind: "chat.participant.add"
        chatId: bigint
        participant?: {
          userId?: bigint
          date?: bigint
        }
        seq?: number
        date?: bigint
      }
    | {
        kind: "message.action.invoke"
        chatId: bigint
        interactionId: bigint
        messageId: bigint
        actorUserId: bigint
        actionId: string
        data: Uint8Array
        widgetCall?: { name: string; payload: Uint8Array }
        seq?: number
        date?: bigint
      }
    | {
        kind: "bot.chatSettings.request"
        requestId: bigint
        chatId: bigint
        actorUserId: bigint
        version: number
      }
    | {
        kind: "bot.chatSettings.item.invoke"
        requestId: bigint
        chatId: bigint
        actorUserId: bigint
        version: number
        itemId: string
        value?: {
          value: {
            oneofKind: "stringValue"
            stringValue: string
          }
        }
        documentRevision: string
      }
  >
  eventLoopError?: Error | (() => Promise<Error>)
  chats: Record<string, {
    kind: "direct" | "group"
    title?: string
    peerUserId?: bigint
    parentChatId?: bigint
    parentMessageId?: bigint
    lastMsgId?: bigint
    dialogFollowMode?: number
  }>
  participants?: Record<string, Array<{
    id: bigint
    username?: string
    firstName?: string
    lastName?: string
    bot?: boolean
  }>>
  directoryUsers?: Array<{
    id: bigint
    username?: string
    firstName?: string
    lastName?: string
    bot?: boolean
  }>
  participantLookupError?: Error
  directoryLookupError?: Error
  historyByChat?: Record<string, Array<{
    id: bigint
    date: bigint
    fromId: bigint
    message?: string
    out?: boolean
    replyToMsgId?: bigint
    entities?: unknown
    replies?: { chatId: bigint; replyCount: number; hasUnread: boolean; recentReplierUserIds: bigint[] }
  }>>
  /** Messages too old for the page of recent history. */
  olderMessagesByChat?: MonitorSetup["historyByChat"]
  mediaByUrl?: Record<string, { contentType?: string; fileName?: string; buffer?: Uint8Array | Buffer }>
  mediaLoadErrors?: Record<string, Error>
  mediaLoadDelayMs?: number
  mediaLoadDelayMsByUrl?: Record<string, number>
  mediaLoadCompletionLog?: string[]
  mentionRegexes?: RegExp[]
  matchesMentionPatterns?: (text: string, regexes: RegExp[]) => boolean
  sendTyping?: (params: { chatId: bigint; typing: boolean }) => Promise<void>
  hasControlCommand?: (text?: string) => boolean
  shouldHandleTextCommands?: (params: {
    cfg: unknown
    surface: string
    commandSource?: "text" | "native"
  }) => boolean
  skillCommands?: Array<{ name: string; description: string }>
  pluginCommands?: Array<{ name: string; description: string }>
  onDispatchReply?: () => void
  dispatchReplyPayload?: {
    isError?: boolean
    text?: string
    replyToId?: string
    mediaUrl?: string
    mediaUrls?: string[]
    isReasoning?: boolean
    buttons?: Array<Array<{ text?: string; callback_data?: string }>>
    interactive?: unknown
    channelData?: Record<string, unknown>
  }
  dispatchReplyPayloads?: Array<{
    text?: string
    replyToId?: string
    mediaUrl?: string
    mediaUrls?: string[]
    isReasoning?: boolean
    buttons?: Array<Array<{ text?: string; callback_data?: string }>>
    interactive?: unknown
    channelData?: Record<string, unknown>
  }>
  observedDeliveryBeforeDispatchError?: boolean
  dispatchReplyResult?: {
    counts?: Partial<Record<"tool" | "block" | "final", number>>
    settledReceipt?: {
      anyVisibleDelivered: boolean
      counts: Partial<Record<"tool" | "block" | "final", { delivered: number; failedAfterSend: number }>>
    }
    deferredToActiveRun?: "steer" | "followup"
    queuedFinal?: boolean
    observedReplyDelivery?: boolean
    noVisibleReplyFallbackDelivered?: boolean
    noVisibleReplyFallbackEligible?: boolean
    deliberateSilentTerminalReply?: boolean
    sourceReplyDeliveryMode?: string
    sendPolicyDenied?: boolean
  }
  deliveryResults?: unknown[]
  replyPipeline?: {
    onModelSelected?: (ctx: unknown) => void
    responsePrefix?: string
    responsePrefixContextProvider?: () => unknown
    transformReplyPayload?: (payload: Record<string, unknown>) => Record<string, unknown> | null
    typingCallbacks?: {
      onReplyStart: () => Promise<void>
      onIdle?: () => void
      onCleanup?: () => void
    }
  }
  dispatchTypingLifecycle?: boolean
  partialReplies?: Array<{
    text?: string
    mediaUrl?: string
    mediaUrls?: string[]
    replyToId?: string
    channelData?: Record<string, unknown>
    interactive?: unknown
    isReasoning?: boolean
  }>
  reasoningReplies?: Array<{ text?: string; mediaUrls?: string[]; isReasoning?: boolean }>
  partialRepliesConcurrent?: boolean
  assistantMessageStartAfterPartials?: boolean
  delayBeforeReplyPayloadMs?: number
  assistantMessageStartBeforePayloadIndexes?: number[]
  toolStartBeforePayloadIndexes?: number[]
  itemEventBeforePayloadIndexes?: number[]
  compactionStartBeforePayloadIndexes?: number[]
  compactionEndBeforePayloadIndexes?: number[]
  payloadInfoKinds?: Array<"final" | "partial" | "error">
  skipInfos?: Array<{ reason?: string }>
  dispatchErrorInfos?: Array<{ kind?: string }>
  dispatchReplyErrors?: Error[]
  resolveControlCommandGate?: (params: any) => { shouldBlock: boolean; commandAuthorized: boolean }
  dispatchReplyBlocker?: (params: {
    ctx: unknown
    dispatcherOptions: any
    replyOptions: any
    emitAgentEvent: (event: { runId: string; stream: string; data: Record<string, unknown> }) => void
  }) => Promise<void> | void
  captureSdkLogger?: (logger: {
    debug?: (msg: string, meta?: unknown) => void
    info?: (msg: string, meta?: unknown) => void
    warn?: (msg: string, meta?: unknown) => void
    error?: (msg: string, meta?: unknown) => void
  }) => void
  getDiagnostics?: () => unknown
  sendMessageDelayMs?: number
  sendMessageErrors?: Error[]
  editMessageDelayMs?: number
  editMessageErrors?: Error[]
  partialReplyDelayMs?: number
  runtimeConfig?: Record<string, unknown>
  createSubthreadError?: string
  getChatErrors?: Record<string, string | Error>
  followModeError?: string
  getMeError?: Error
  connectAuthenticationError?: "UNAUTHORIZED" | "INVALID_AUTH" | "SESSION_REVOKED"
  openKeyedStore?: ReturnType<typeof vi.fn>
  /** The bot's AgentOutputMode default (0 unspecified = Detailed, 1 Detailed, 2 Friendly). */
  agentOutputMode?: number
  /** Per-chat AgentOutputMode overrides for this bot, by chat ID. */
  chatOutputModes?: Record<string, number>
  agentSettingsError?: Error
}

const OUTPUT_DETAILED = 1
const OUTPUT_FRIENDLY = 2

function buildAccount(overrides?: {
  experimentalAgentActivity?: boolean
  dmPolicy?: "pairing" | "allowlist" | "open" | "disabled"
  groupPolicy?: "allowlist" | "open" | "disabled"
  allowFrom?: string[]
  groupAllowFrom?: string[]
  systemPrompt?: string
  groups?: Record<string, {
    requireMention?: boolean
    replyThreadMode?: "auto" | "thread" | "main"
    replyThreadAutoCreateMinMessages?: number
    replyThreadRequireExplicitMention?: boolean
    replyThreadParentHistoryLimit?: number
    systemPrompt?: string
    tools?: { allow?: string[]; deny?: string[] }
    toolsBySender?: Record<string, { allow?: string[]; deny?: string[] }>
  }>
  replyThreadMode?: "auto" | "thread" | "main"
  replyThreadAutoCreateMinMessages?: number
  replyThreadRequireExplicitMention?: boolean
  replyThreadParentHistoryLimit?: number
  requireMention?: boolean
  replyToBotWithoutMention?: boolean
  dropPendingOnColdBoot?: boolean
  historyLimit?: number
  dmHistoryLimit?: number
  parseMarkdown?: boolean
  reactionNotifications?: "off" | "own" | "all" | "allowlist"
  reactionAllowlist?: string[]
  streaming?: boolean | string | Record<string, unknown>
  streamMode?: "off" | "partial" | "block" | "progress"
  blockStreaming?: boolean
  streamViaEditMessage?: boolean
  mediaMaxMb?: number
  debounceMs?: number
  voiceTranscriptWaitMs?: number
  replyThreads?: boolean
  commands?: { native?: boolean | "auto"; nativeSkills?: boolean | "auto" }
  execApprovals?: Record<string, unknown>
}) {
  return {
    accountId: "default",
    name: "default",
    enabled: true,
    configured: true,
    baseUrl: "https://api.inline.chat",
    token: "token",
    tokenFile: null,
    config: {
      enabled: true,
      baseUrl: "https://api.inline.chat",
      token: "token",
      tokenFile: undefined,
      dmPolicy: overrides?.dmPolicy ?? "open",
      allowFrom: overrides?.allowFrom ?? [],
      groupPolicy: overrides?.groupPolicy ?? "open",
      groupAllowFrom: overrides?.groupAllowFrom ?? [],
      systemPrompt: overrides?.systemPrompt,
      groups: overrides?.groups,
      requireMention: overrides?.requireMention ?? true,
      replyThreadMode: overrides?.replyThreadMode,
      replyThreadAutoCreateMinMessages: overrides?.replyThreadAutoCreateMinMessages,
      replyThreadRequireExplicitMention: overrides?.replyThreadRequireExplicitMention,
      replyThreadParentHistoryLimit: overrides?.replyThreadParentHistoryLimit,
      replyToBotWithoutMention: overrides?.replyToBotWithoutMention,
      dropPendingOnColdBoot: overrides?.dropPendingOnColdBoot ?? false,
      historyLimit: overrides?.historyLimit,
      dmHistoryLimit: overrides?.dmHistoryLimit,
      parseMarkdown: overrides?.parseMarkdown ?? true,
      experimentalAgentActivity: overrides?.experimentalAgentActivity,
      reactionNotifications: overrides?.reactionNotifications,
      reactionAllowlist: overrides?.reactionAllowlist,
      streaming: overrides?.streaming,
      streamMode: overrides?.streamMode,
      blockStreaming: overrides?.blockStreaming,
      streamViaEditMessage: overrides?.streamViaEditMessage,
      mediaMaxMb: overrides?.mediaMaxMb,
      debounceMs: overrides?.debounceMs,
      voiceTranscriptWaitMs: overrides?.voiceTranscriptWaitMs,
      commands: overrides?.commands,
      execApprovals: overrides?.execApprovals,
      capabilities: overrides?.replyThreads != null ? { replyThreads: overrides.replyThreads } : undefined,
      textChunkLimit: 4000,
    },
  } as any
}

async function waitFor(assertion: () => void, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  let lastError: unknown
  while (Date.now() - start <= timeoutMs) {
    try {
      assertion()
      return
    } catch (err) {
      lastError = err
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  throw lastError
}

async function waitForMockPromise(mock: ReturnType<typeof vi.fn>, callIndex = 0): Promise<void> {
  await waitFor(() => {
    expect(mock.mock.results[callIndex]?.type).toBe("return")
  })
  const result = mock.mock.results[callIndex]
  if (result?.type === "return") {
    await result.value
  }
}

async function setupMonitorHarness(setup: MonitorSetup): Promise<MonitorHarness> {
  vi.resetModules()
  const stateDir = setup.stateDir ?? path.join(
    os.tmpdir(),
    "openclaw-inline-tests",
    `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )

  const resolveMockModelRef = (cfg?: any) => {
    const raw = typeof cfg?.agents?.defaults?.model === "string" ? cfg.agents.defaults.model.trim() : ""
    const slashIndex = raw.indexOf("/")
    if (slashIndex > 0 && slashIndex < raw.length - 1) {
      return {
        provider: raw.slice(0, slashIndex),
        model: raw.slice(slashIndex + 1),
      }
    }
    return {
      provider: "openai",
      model: "gpt-4.1",
    }
  }

  modelRuntimeMocks.buildModelsProviderData.mockReset().mockImplementation(async (cfg?: any) => {
    const ref = resolveMockModelRef(cfg)
    return {
      byProvider: new Map([[ref.provider, new Set([ref.model])]]),
      providers: [ref.provider],
      resolvedDefault: ref,
    }
  })
  modelRuntimeMocks.resolveDefaultModelForAgent.mockReset().mockImplementation(({ cfg }: any) => resolveMockModelRef(cfg))
  modelRuntimeMocks.getSessionEntryAsync.mockReset().mockReturnValue(undefined)
  modelRuntimeMocks.applySessionEntryPatch.mockReset().mockImplementation(async ({ fallbackEntry, patch }: any) => ({
    ...structuredClone(fallbackEntry ?? { sessionId: "test-session", updatedAt: 1 }),
    ...patch,
  }))
  modelRuntimeMocks.applyModelOverrideToSessionEntry.mockReset().mockImplementation(({ entry, selection }: any) => {
    entry.provider = selection.provider
    entry.model = selection.model
    entry.isDefault = selection.isDefault
    return { updated: true }
  })
  let runtimeConfig = structuredClone(setup.runtimeConfig ?? {})
  const mutateConfigFile = vi.fn(async ({ mutate }: any) => {
    const draft = structuredClone(runtimeConfig)
    await mutate(draft)
    runtimeConfig = draft
    return { nextConfig: runtimeConfig }
  })

  let nextSentMessageId = 1n
  // Progress messages go through invokeRaw; their IDs stay clear of sendMessage's.
  let nextProgressMessageId = 1000n
  const sendMessage = vi.fn(async () => {
    if (setup.sendMessageDelayMs != null && setup.sendMessageDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, setup.sendMessageDelayMs))
    }
    const sendError = setup.sendMessageErrors?.shift()
    if (sendError) throw sendError
    const messageId = nextSentMessageId
    nextSentMessageId += 1n
    return { messageId }
  })
  const sendTyping = vi.fn(setup.sendTyping ?? (async () => {}))
  const uploadFile = vi.fn(async () => ({ fileUniqueId: "INP_1", photoId: 200n }))
  const answerMessageAction = vi.fn(async () => {})
  const answerBotChatSettingsMock = vi.fn(async () => {})
  const setMyBotCapabilitiesMock = vi.fn(async () => ({}))
  const closeClient = vi.fn(async () => {})
  let onAuthenticationError: ((error: Error) => void) | undefined
  const triggerAuthenticationError = vi.fn((code: "UNAUTHORIZED" | "INVALID_AUTH" | "SESSION_REVOKED") => {
    const error = new Error(`Inline authentication failed: ${code}`)
    error.name = "InlineSdkAuthenticationError"
    onAuthenticationError?.(error)
  })
  const readRemoteMediaBuffer = vi.fn(async ({ url }: { url: string }) => {
    const media = setup.mediaByUrl?.[url]
    return {
      buffer: Buffer.from(media?.buffer ?? [1, 2, 3]),
      contentType: media?.contentType ?? "image/jpeg",
      fileName: media?.fileName,
    }
  })
  const saveMediaBuffer = vi.fn(
    async (
      _buffer: Buffer,
      contentType?: string,
      _subdir?: string,
      _maxBytes?: number,
      originalFilename?: string,
    ) => ({
      id: "saved-media",
      path: originalFilename ? `/tmp/${originalFilename}` : "/tmp/saved-media.bin",
      size: 3,
      contentType,
    }),
  )
  const resolveAgentRoute = vi.fn((input: any) => ({
    agentId: "main",
    channel: "inline",
    accountId: input.accountId ?? "default",
    sessionKey: `agent:main:inline:${String(input.peer?.kind ?? "unknown")}:${String(input.peer?.id ?? "unknown")}`,
    mainSessionKey: "agent:main:main",
    lastRoutePolicy: "session",
    matchedBy: "default",
  }))
  const recordInboundSession = vi.fn(async () => {})
  const finalizeInboundContext = vi.fn((ctx: any) => ctx)
  const enqueueSystemEvent = vi.fn(() => true)
  const agentEventListeners = new Set<(event: unknown) => void>()
  const emitAgentEvent = (event: { runId: string; stream: string; data: Record<string, unknown> }) => {
    for (const listener of agentEventListeners) listener(event)
  }
  const dispatchReply = vi.fn(async ({ ctx, dispatcherOptions, replyOptions }: any) => {
    await setup.dispatchReplyBlocker?.({ ctx, dispatcherOptions, replyOptions, emitAgentEvent })
    const dispatchError = setup.dispatchReplyErrors?.shift()
    if (setup.observedDeliveryBeforeDispatchError) await replyOptions?.onObservedReplyDelivery?.()
    if (dispatchError) throw dispatchError
    if (setup.dispatchTypingLifecycle) {
      await (dispatcherOptions.onReplyStart ?? dispatcherOptions.typingCallbacks?.onReplyStart)?.()
    }
    if (setup.partialRepliesConcurrent) {
      await Promise.all((setup.partialReplies ?? []).map((partial) => replyOptions?.onPartialReply?.(partial)))
    } else {
      for (const partial of setup.partialReplies ?? []) {
        await replyOptions?.onPartialReply?.(partial)
        if (setup.partialReplyDelayMs != null && setup.partialReplyDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, setup.partialReplyDelayMs))
        }
      }
    }
    if (setup.assistantMessageStartAfterPartials) {
      await replyOptions?.onAssistantMessageStart?.()
    }
    for (const partial of setup.reasoningReplies ?? []) {
      await replyOptions?.onReasoningStream?.(partial)
    }
    if ((setup.reasoningReplies?.length ?? 0) > 0) {
      await replyOptions?.onReasoningEnd?.()
    }
    if (setup.delayBeforeReplyPayloadMs != null && setup.delayBeforeReplyPayloadMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, setup.delayBeforeReplyPayloadMs))
    }
    const payloads = [...(setup.dispatchReplyPayloads ?? []), ...(setup.dispatchReplyPayload ? [setup.dispatchReplyPayload] : [])]
    for (let index = 0; index < payloads.length; index += 1) {
      if (setup.assistantMessageStartBeforePayloadIndexes?.includes(index)) {
        await replyOptions?.onAssistantMessageStart?.()
      }
      if (setup.toolStartBeforePayloadIndexes?.includes(index)) {
        await replyOptions?.onToolStart?.({ name: "exec", args: { command: "ls" } })
      }
      if (setup.itemEventBeforePayloadIndexes?.includes(index)) {
        await replyOptions?.onItemEvent?.({
          kind: "command",
          name: "exec",
          phase: "end",
          status: "done",
          progressText: "listed files",
        })
      }
      if (setup.compactionStartBeforePayloadIndexes?.includes(index)) {
        await replyOptions?.onCompactionStart?.()
      }
      if (setup.compactionEndBeforePayloadIndexes?.includes(index)) {
        await replyOptions?.onCompactionEnd?.()
      }
      setup.onDispatchReply?.()
      const payload = payloads[index]
      if (!payload) continue
      const transformed = dispatcherOptions.transformReplyPayload?.(payload) ?? payload
      const kind = setup.payloadInfoKinds?.[index]
      let deliveryResult: unknown
      if (kind) {
        deliveryResult = await dispatcherOptions.deliver(transformed, { kind })
      } else {
        deliveryResult = await dispatcherOptions.deliver(transformed)
      }
      setup.deliveryResults?.push(deliveryResult)
    }
    for (const skipInfo of setup.skipInfos ?? []) {
      await dispatcherOptions.onSkip?.({ isError: false }, skipInfo)
    }
    for (const errInfo of setup.dispatchErrorInfos ?? []) {
      await dispatcherOptions.onError?.(new Error("dispatch error"), { kind: errInfo.kind ?? "final" })
    }
    if (setup.dispatchTypingLifecycle) {
      ;(dispatcherOptions.onIdle ?? dispatcherOptions.typingCallbacks?.onIdle)?.()
      ;(dispatcherOptions.onCleanup ?? dispatcherOptions.typingCallbacks?.onCleanup)?.()
    }
    return setup.dispatchReplyResult
  })
  const upsertPairingRequest = vi.fn(async () => ({ code: "PAIR-123", created: true }))
  const buildPairingReply = vi.fn(() => "PAIRING_REPLY")
  const readAllowFromStore = vi.fn(async () => [])
  const invokeRaw = vi.fn(async (
    method: number,
    input: {
      oneofKind?: string
      sendComposeAction?: { peerId: { type: { chat: { chatId: bigint } } }; action?: number }
      getMe?: Record<string, never>
      getChatParticipants?: { chatId?: bigint }
      getChats?: Record<string, never>
      getChatHistory?: { peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } } }
      getChat?: { peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } } }
      editMessage?: {
        messageId?: bigint
        peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } }
        text?: string
        parseMarkdown?: boolean
        blockContent?: unknown
      }
      sendMessage?: {
        peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } }
        message?: string
        randomId?: bigint
        sendMode?: number
        parseMarkdown?: boolean
        blockContent?: unknown
      }
      getAgentParticipations?: { peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } } }
      getMessages?: {
        peerId?: { type?: { oneofKind?: string; chat?: { chatId?: bigint } } }
        messageIds?: bigint[]
      }
      createSubthread?: {
        parentChatId?: bigint
        parentMessageId?: bigint
      }
    },
  ) => {
    if (method === 20 && input.oneofKind === "sendComposeAction") {
      const compose = input.sendComposeAction!
      if (compose.action !== undefined) expect(compose.action).toBe(6)
      await sendTyping({ chatId: compose.peerId.type.chat.chatId, typing: compose.action === 6 })
      return { oneofKind: "sendComposeAction", sendComposeAction: {} }
    }
    if (method === UPDATE_DIALOG_FOLLOW_MODE && input?.oneofKind === "updateDialogFollowMode") {
      if (setup.followModeError) {
        throw new Error(setup.followModeError)
      }
      const followPeer = input.updateDialogFollowMode.peerId?.type
      const followedChat = followPeer?.oneofKind === "chat"
        ? setup.chats?.[String(followPeer.chat.chatId)]
        : undefined
      if (followedChat) followedChat.dialogFollowMode = input.updateDialogFollowMode.followMode
      return {
        oneofKind: "updateDialogFollowMode",
        updateDialogFollowMode: {},
      }
    }
    if (method === 1 && input?.oneofKind === "getMe") {
      if (setup.getMeError) {
        throw setup.getMeError
      }
      return {
        oneofKind: "getMe",
        getMe: {
          user: {
            id: setup.me?.userId ?? 777n,
            ...(setup.me?.username ? { username: setup.me.username } : {}),
          },
        },
      }
    }
    if (method === 17 && input?.oneofKind === "getChats") {
      if (setup.directoryLookupError) throw setup.directoryLookupError
      return {
        oneofKind: "getChats",
        getChats: {
          chats: [],
          dialogs: [],
          users: setup.directoryUsers ?? [],
        },
      }
    }
    if (method === 138 && input?.oneofKind === "getUsers") {
      if (setup.directoryLookupError) throw setup.directoryLookupError
      const ids = new Set((input.getUsers?.userIds ?? []).map(String))
      return {
        oneofKind: "getUsers",
        getUsers: { users: (setup.directoryUsers ?? []).filter((user: any) => ids.has(String(user.id))) },
      }
    }
    if (method === 13 && input?.oneofKind === "getChatParticipants") {
      if (setup.participantLookupError) throw setup.participantLookupError
      const chatId = String(input.getChatParticipants?.chatId ?? "")
      return {
        oneofKind: "getChatParticipants",
        getChatParticipants: {
          participants: [],
          users: setup.participants?.[chatId] ?? [],
        },
      }
    }
    if (method === 5 && input?.oneofKind === "getChatHistory") {
      const chatId = String(input.getChatHistory?.peerId?.type?.chat?.chatId ?? "")
      // Without a history of its own, the chat holds what its events brought and did not delete.
      const { offsetId, limit = 50 } = (input.getChatHistory ?? {}) as { offsetId?: bigint; limit?: number }
      const deleted = new Set(
        setup.events.flatMap((event: any) => (event.kind === "message.delete" && String(event.chatId) === chatId ? event.messageIds : [])),
      )
      const told = setup.events
        .flatMap((event: any) => (event.kind === "message.new" && String(event.chatId) === chatId ? [event.message] : []))
        .filter((message: any) => (offsetId == null || message.id < offsetId) && !deleted.has(message.id))
        .slice(-limit)
      return {
        oneofKind: "getChatHistory",
        getChatHistory: {
          messages: setup.historyByChat?.[chatId] ?? told,
        },
      }
    }
    if (method === 25 && input?.oneofKind === "getChat") {
      const chatId = String(input.getChat?.peerId?.type?.chat?.chatId ?? "")
      const getChatError = setup.getChatErrors?.[chatId]
      if (getChatError) throw typeof getChatError === "string" ? new Error(getChatError) : getChatError
      const info = setup.chats[chatId]
      if (!info) {
        return {
          oneofKind: "getChat",
          getChat: {},
        }
      }
      if (info.kind === "direct") {
        return {
          oneofKind: "getChat",
          getChat: {
            chat: {
              id: BigInt(chatId),
              title: info.title ?? `chat-${chatId}`,
              peerId: {
                type: {
                  oneofKind: "user",
                  user: { userId: info.peerUserId ?? 42n },
                },
              },
            },
          },
        }
      }
      return {
        oneofKind: "getChat",
        getChat: {
          chat: {
            id: BigInt(chatId),
            title: info.title ?? `chat-${chatId}`,
            ...(info.parentChatId != null ? { parentChatId: info.parentChatId } : {}),
            ...(info.parentMessageId != null ? { parentMessageId: info.parentMessageId } : {}),
            ...(info.lastMsgId != null ? { lastMsgId: info.lastMsgId } : {}),
          },
          ...(info.dialogFollowMode != null
            ? { dialog: { chatId: BigInt(chatId), followMode: info.dialogFollowMode } }
            : {}),
        },
      }
    }
    if (method === 38 && input?.oneofKind === "getMessages") {
      const chatId = String(input.getMessages?.peerId?.type?.chat?.chatId ?? "")
      const messageIds = input.getMessages?.messageIds ?? []
      const known = [...(setup.historyByChat?.[chatId] ?? []), ...(setup.olderMessagesByChat?.[chatId] ?? [])]
      const byId = new Map(known.map((message) => [String(message.id), message]))
      return {
        oneofKind: "getMessages",
        getMessages: {
          messages: messageIds
            .map((id) => byId.get(String(id)))
            .filter((message): message is NonNullable<typeof message> => Boolean(message)),
        },
      }
    }
    if (method === 42 && input?.oneofKind === "createSubthread") {
      if (setup.createSubthreadError) {
        throw new Error(setup.createSubthreadError)
      }
      const parentChatId = input.createSubthread?.parentChatId ?? 0n
      const parentMessageId = input.createSubthread?.parentMessageId ?? 0n
      const childChatId = BigInt(`${String(parentChatId)}${String(parentMessageId)}`)
      return {
        oneofKind: "createSubthread",
        createSubthread: {
          chat: {
            id: childChatId,
            parentChatId,
            parentMessageId,
          },
          dialog: { chatId: childChatId },
          anchorMessage: setup.historyByChat?.[String(parentChatId)]?.find((message) => message.id === parentMessageId),
        },
      }
    }
    if (method === 2 && input?.oneofKind === "sendMessage") {
      const messageId = nextProgressMessageId
      nextProgressMessageId += 1n
      return {
        oneofKind: "sendMessage",
        sendMessage: { updates: [{ update: { oneofKind: "updateMessageId", updateMessageId: { messageId, randomId: input.sendMessage?.randomId } } }] },
      }
    }
    if (method === 164 && input?.oneofKind === "getAgentSettings") {
      if (setup.agentSettingsError) throw setup.agentSettingsError
      return {
        oneofKind: "getAgentSettings",
        getAgentSettings: { settings: { botUserId: setup.me?.userId ?? 777n, defaultOutputMode: setup.agentOutputMode ?? 0, revision: 0n } },
      }
    }
    if (method === 158 && input?.oneofKind === "getAgentParticipations") {
      const chatId = String(input.getAgentParticipations?.peerId?.type?.chat?.chatId ?? "")
      const override = setup.chatOutputModes?.[chatId]
      return {
        oneofKind: "getAgentParticipations",
        getAgentParticipations: {
          participations: override === undefined ? [] : [{ botUserId: setup.me?.userId ?? 777n, outputMode: override, mode: 0, revision: 0n, date: 0n }],
        },
      }
    }
    if (method === 8 && input?.oneofKind === "editMessage") {
      if (setup.editMessageDelayMs != null && setup.editMessageDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, setup.editMessageDelayMs))
      }
      const error = setup.editMessageErrors?.shift()
      if (error) throw error
      return {
        oneofKind: "editMessage",
        editMessage: { updates: [] },
      }
    }
    if (method === 4 && input?.oneofKind === "deleteMessages") {
      return {
        oneofKind: "deleteMessages",
        deleteMessages: { updates: [] },
      }
    }
    return { oneofKind: undefined }
  })

  vi.doMock("@inline-chat/realtime-sdk", () => {
    class InlineSdkAuthenticationError extends Error {
      readonly terminal = true as const

      constructor(readonly code: "UNAUTHORIZED" | "INVALID_AUTH" | "SESSION_REVOKED") {
        super(`Inline authentication failed: ${code}`)
        this.name = "InlineSdkAuthenticationError"
      }
    }

    async function* eventsGenerator() {
      for (const event of setup.events) {
        if (event.kind === "message.new") {
          await event.waitFor?.()
          yield {
            kind: event.kind,
            chatId: event.chatId,
            message: {
              ...event.message,
              out: event.message.out ?? false,
            },
            seq: event.seq ?? 1,
            date: event.message.date,
          }
          continue
        }

        if (event.kind === "message.edit") {
          yield {
            kind: event.kind,
            chatId: event.chatId,
            message: {
              ...event.message,
              out: event.message.out ?? false,
            },
            seq: event.seq ?? 1,
            date: event.message.date,
          }
          continue
        }

        if (event.kind === "message.delete") {
          yield {
            kind: event.kind,
            chatId: event.chatId,
            messageIds: event.messageIds,
            seq: event.seq ?? 1,
            date: event.date ?? 1_700_000_000n,
          }
          continue
        }

        if (event.kind === "reaction.add") {
          yield {
            kind: event.kind,
            chatId: event.chatId,
            reaction: event.reaction,
            seq: event.seq ?? 1,
            date: event.date ?? event.reaction.date,
          }
          continue
        }

        if (event.kind === "message.action.invoke") {
          yield {
            kind: event.kind,
            chatId: event.chatId,
            interactionId: event.interactionId,
            messageId: event.messageId,
            actorUserId: event.actorUserId,
            actionId: event.actionId,
            data: event.data,
            ...(event.widgetCall ? { widgetCall: event.widgetCall } : {}),
            seq: event.seq ?? 1,
            date: event.date ?? 1_700_000_000n,
          }
          continue
        }

        if (event.kind === "chat.participant.add") {
          yield {
            kind: event.kind,
            chatId: event.chatId,
            participant: event.participant,
            seq: event.seq ?? 1,
            date: event.date ?? event.participant?.date ?? 1_700_000_000n,
          }
          continue
        }

        if (
          event.kind === "bot.chatSettings.request" ||
          event.kind === "bot.chatSettings.item.invoke"
        ) {
          yield event
          continue
        }

        yield {
          kind: event.kind,
          chatId: event.chatId,
          emoji: event.emoji,
          userId: event.userId,
          messageId: event.messageId,
          seq: event.seq ?? 1,
          date: event.date ?? 1_700_000_000n,
        }
      }
      if (setup.eventLoopError) {
        throw typeof setup.eventLoopError === "function" ? await setup.eventLoopError() : setup.eventLoopError
      }
    }

    return {
      registerBotCapabilitiesWithRetry: async ({ register }: { register: () => Promise<unknown> }) => {
        try {
          await register()
          return true
        } catch {
          return false
        }
      },
      AgentOutputMode: { UNSPECIFIED: 0, DETAILED: 1, FRIENDLY: 2 },
      BotCapability_Kind: { CHAT_SETTINGS: 1, OUTPUT_MODE: 3 },
      MessageSendMode: { MODE_UNSPECIFIED: 0, MODE_SILENT: 1 },
      BotChatSettingsInfo_Tone: { TONE_UNSPECIFIED: 0, NEUTRAL: 1, SUCCESS: 2, WARNING: 3, ERROR: 4 },
      BotChatSettingsProblem_Code: {
        CODE_UNSPECIFIED: 0,
        UNAVAILABLE: 1,
        INVALID_VALUE: 2,
        STALE: 3,
        FAILED: 4,
        UNREACHABLE: 5,
      },
      JsonFileStateStore: class {
        constructor(_path: string) {}
      },
      Method: {
        GET_ME: 1,
        SEND_MESSAGE: 2,
        GET_AGENT_PARTICIPATIONS: 158,
        GET_AGENT_SETTINGS: 164,
        SEND_COMPOSE_ACTION: 20,
        DELETE_MESSAGES: 4,
        GET_CHAT_HISTORY: 5,
        GET_CHAT: 25,
        GET_CHAT_PARTICIPANTS: 13,
        GET_CHATS: 17,
        GET_USERS: 138,
        EDIT_MESSAGE: 8,
        CREATE_SUBTHREAD: 42,
        GET_MESSAGES: 38,
        INVOKE_MESSAGE_ACTION: 48,
        ANSWER_MESSAGE_ACTION: 49,
        SET_BOT_PRESENCE_STATE,
        UPDATE_DIALOG_FOLLOW_MODE,
      },
      UpdateComposeAction_ComposeAction: { WORKING: 6 },
      DialogFollowMode: {
        DIALOG_FOLLOW_MODE_UNSPECIFIED: 0,
        FOLLOWING: 1,
        UNFOLLOWED: 2,
      },
      BotPresenceState_Kind: {
        IDLE: BOT_PRESENCE_IDLE,
        HAPPY: BOT_PRESENCE_HAPPY,
        WAVING: BOT_PRESENCE_WAVING,
        JUMPING: BOT_PRESENCE_JUMPING,
        FAILED: BOT_PRESENCE_FAILED,
        WAITING: BOT_PRESENCE_WAITING,
        RUNNING: BOT_PRESENCE_RUNNING,
        REVIEW: BOT_PRESENCE_REVIEW,
      },
      InlineSdkAuthenticationError,
      InlineSdkClient: class {
        constructor(opts: any) {
          setup.captureSdkLogger?.(opts.logger)
          onAuthenticationError = opts.onAuthenticationError
        }
        connect = vi.fn(async () => {
          if (setup.connectAuthenticationError) {
            throw new InlineSdkAuthenticationError(setup.connectAuthenticationError)
          }
        })
        getMe = vi.fn(async () => ({ userId: setup.me?.userId ?? 777n }))
        getChat = vi.fn(async ({ chatId }: { chatId: bigint }) => {
          const key = String(chatId)
          const getChatError = setup.getChatErrors?.[key]
          if (getChatError) throw typeof getChatError === "string" ? new Error(getChatError) : getChatError
          const info = setup.chats[key] ?? { kind: "group", title: `chat-${key}` }
          if (info.kind === "direct") {
            return {
              chatId,
              title: info.title ?? "Direct",
              peer: { type: { oneofKind: "user", user: { userId: info.peerUserId ?? 42n } } },
            }
          }
          return {
            chatId,
            title: info.title ?? "Group",
            peer: { type: { oneofKind: "chat", chat: { chatId } } },
            ...(info.parentChatId != null ? { parentChatId: info.parentChatId } : {}),
            ...(info.parentMessageId != null ? { parentMessageId: info.parentMessageId } : {}),
            ...(info.lastMsgId != null ? { lastMsgId: info.lastMsgId } : {}),
            ...(info.dialogFollowMode != null ? { dialogFollowMode: info.dialogFollowMode } : {}),
          }
        })
        sendMessage = sendMessage
        uploadFile = uploadFile
        sendTyping = sendTyping
        answerMessageAction = answerMessageAction
        setMyBotCapabilities = setMyBotCapabilitiesMock
        answerBotChatSettings = answerBotChatSettingsMock
        invokeRaw = invokeRaw
        invokeUncheckedRaw = this.invokeRaw
        getDiagnostics = vi.fn(() => setup.getDiagnostics?.() ?? ({
          protocol: {
            state: "open",
            ping: {
              lastPongAt: Date.now(),
            },
          },
        }))
        close = async () => {
          await closeClient()
          await setup.eventClient?.close()
        }
        events = vi.fn(() => setup.eventClient?.events() ?? eventsGenerator())
        consumeEvents = async (handle: (event: any) => Promise<void>) => {
          if (setup.eventClient) return setup.eventClient.consumeEvents(handle)
          for await (const event of eventsGenerator()) await handle(event)
          setup.onEventsConsumed?.()
        }
      },
    }
  })

  vi.doMock("../openclaw-compat.js", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("../openclaw-compat.js")
    return {
      ...actual,
      resolveControlCommandGate: vi.fn(
        setup.resolveControlCommandGate ?? actual.resolveControlCommandGate as (params: any) => unknown,
      ),
    }
  })
  vi.doMock("openclaw/plugin-sdk/channel-outbound", async () => {
    const actual = await vi.importActual<Record<string, unknown>>(
      "openclaw/plugin-sdk/channel-outbound",
    )
    return {
      ...actual,
      createChannelMessageReplyPipeline: vi.fn((params: any) => {
        const typingCallbacks =
          setup.replyPipeline?.typingCallbacks ??
          (params.typing
            ? {
                onReplyStart: params.typing.start,
                ...(params.typing.stop
                  ? {
                      onIdle: () => void params.typing.stop(),
                      onCleanup: () => void params.typing.stop(),
                    }
                  : {}),
              }
            : undefined)
        return {
          onModelSelected: vi.fn(),
          ...(typingCallbacks ? { typingCallbacks } : {}),
          ...setup.replyPipeline,
        }
      }),
    }
  })
  vi.doMock("openclaw/plugin-sdk/skill-commands-runtime", async () => {
    const actual = await vi.importActual<Record<string, unknown>>(
      "openclaw/plugin-sdk/skill-commands-runtime",
    )
    return {
      ...actual,
      prepareSkillCommandsForAgents: vi.fn(() => setup.skillCommands ?? []),
    }
  })
  vi.doMock("openclaw/plugin-sdk/plugin-runtime", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("openclaw/plugin-sdk/plugin-runtime")
    return {
      ...actual,
      getPluginCommandSpecs: vi.fn(() => setup.pluginCommands ?? []),
    }
  })
  vi.doMock("openclaw/plugin-sdk/web-media", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("openclaw/plugin-sdk/web-media")
    return {
      ...actual,
      loadWebMedia: vi.fn(async () => ({
        buffer: Buffer.from([1, 2, 3]),
        contentType: "image/png",
        kind: "image",
        fileName: "image.png",
      })),
    }
  })
  vi.doMock("openclaw/plugin-sdk/media-runtime", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("openclaw/plugin-sdk/media-runtime")
    return {
      ...actual,
      detectMime: vi.fn(async () => "image/png"),
      extensionForMime: vi.fn((mime: string | undefined) => {
        if (mime === "image/png") return "png"
        if (mime === "image/jpeg") return "jpg"
        if (mime === "video/mp4") return "mp4"
        return undefined
      }),
    }
  })

  const runtimeMod = await import("../runtime")
  runtimeMod.setInlineRuntime({
    version: "test",
    events: {
      onAgentEvent: (listener: (event: unknown) => void) => {
        agentEventListeners.add(listener)
        return () => agentEventListeners.delete(listener)
      },
    },
    config: {
      current: () => runtimeConfig,
      mutateConfigFile,
    },
    state: {
      resolveStateDir: () => stateDir,
      ...(setup.openKeyedStore ? { openKeyedStore: setup.openKeyedStore } : {}),
    },
    media: {
      loadWebMedia: vi.fn(async (mediaUrl: string) => {
        const loadDelayMs = setup.mediaLoadDelayMsByUrl?.[mediaUrl] ?? setup.mediaLoadDelayMs
        if (loadDelayMs != null && loadDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, loadDelayMs))
        }
        setup.mediaLoadCompletionLog?.push(mediaUrl)
        const error = setup.mediaLoadErrors?.[mediaUrl]
        if (error) throw error
        const media = setup.mediaByUrl?.[mediaUrl]
        return {
          buffer: Buffer.from(media?.buffer ?? [1, 2, 3]),
          contentType: media?.contentType ?? "image/png",
          kind: "image",
          fileName: media?.fileName ?? "image.png",
        }
      }),
      detectMime: vi.fn(async () => "image/png"),
    },
    system: {
      enqueueSystemEvent,
    },
    channel: {
      pairing: {
        readAllowFromStore,
        upsertPairingRequest,
        buildPairingReply,
      },
      commands: {
        shouldHandleTextCommands: setup.shouldHandleTextCommands ?? (() => true),
      },
      media: {
        readRemoteMediaBuffer,
        saveMediaBuffer,
      },
      text: {
        hasControlCommand: setup.hasControlCommand ?? ((text?: string) => /^\/\S+/.test((text ?? "").trim())),
      },
      routing: {
        resolveAgentRoute,
      },
      mentions: {
        buildMentionRegexes: () => setup.mentionRegexes ?? [],
        matchesMentionPatterns: (text: string, regexes: RegExp[]) => {
          if (setup.matchesMentionPatterns) {
            return setup.matchesMentionPatterns(text, regexes)
          }
          return regexes.some((regex) => regex.test(text))
        },
      },
      session: {
        resolveStorePath: () => path.join(stateDir, "sessions.json"),
        readSessionUpdatedAt: () => null,
        recordInboundSession,
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({ mode: "compact" }),
        formatAgentEnvelope: ({ body }: { body: string }) => body,
        formatInboundEnvelope: ({ body }: { body: string }) => body,
        finalizeInboundContext,
        dispatchReplyWithBufferedBlockDispatcher: dispatchReply,
      },
    },
  } as any)

  const mod = await import("./monitor")
  const routeMod = await import("./thread-routes")
  routeMod.clearInlineReplyThreadRouteCacheForTest()
  return {
    stateDir,
    monitorInlineProvider: mod.monitorInlineProvider,
    agentEventListenerCount: () => agentEventListeners.size,
    calls: {
      sendMessage,
      sendTyping,
      invokeRaw,
      uploadFile,
      readRemoteMediaBuffer,
      saveMediaBuffer,
      resolveAgentRoute,
      recordInboundSession,
      finalizeInboundContext,
      dispatchReply,
      enqueueSystemEvent,
      answerMessageAction,
      answerBotChatSettings: answerBotChatSettingsMock,
      mutateConfigFile,
      setMyBotCapabilities: setMyBotCapabilitiesMock,
      closeClient,
      triggerAuthenticationError,
      upsertPairingRequest,
      buildPairingReply,
      readAllowFromStore,
    },
  }
}

describe("inline/monitor", () => {
  it("registers capability and answers a DM settings request", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 81n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig: {
        agents: { defaults: { model: "openai/gpt-5" } },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      statusSink: vi.fn(),
    })

    await waitFor(() => {
      expect(harness.calls.setMyBotCapabilities).toHaveBeenCalledWith({
        capabilities: [{ kind: 1, version: 1 }, { kind: 3, version: 1 }],
      })
      expect(harness.calls.answerBotChatSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 81n,
          response: expect.objectContaining({
            result: expect.objectContaining({ oneofKind: "document" }),
          }),
        }),
      )
    })
    const response = harness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(response?.result.document.sections.flatMap((section) => section.items).map((item) => item.id))
      .not.toContain("following")

    await handle.stop()
  })

  it("persists reply mode without restarting the channel that must answer", async () => {
    const runtimeConfig = {
      agents: { defaults: { model: "openai/gpt-5" } },
      channels: {
        inline: {
          groups: { "7": { replyThreadMode: "auto" } },
        },
      },
    }
    const chats = {
      "7": { kind: "direct" as const, title: "Alice", peerUserId: 42n },
    }
    const requestHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 811n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats,
      runtimeConfig,
    })
    const requestHandle = await requestHarness.monitorInlineProvider({
      cfg: runtimeConfig as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => {
      expect(requestHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const revision = requestHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]
      ?.response?.result?.document?.revision
    expect(revision).toBeTypeOf("string")
    await requestHandle.stop()

    const mutationHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.item.invoke",
        requestId: 812n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
        itemId: "reply-threads",
        value: {
          value: { oneofKind: "stringValue", stringValue: "on" },
        },
        documentRevision: revision as string,
      }],
      chats,
      runtimeConfig,
    })
    const mutationHandle = await mutationHarness.monitorInlineProvider({
      cfg: runtimeConfig as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(mutationHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    expect(mutationHarness.calls.mutateConfigFile).toHaveBeenCalledWith(expect.objectContaining({
      afterWrite: {
        mode: "none",
        reason: "Inline applies chat settings in-process without restarting the channel.",
      },
    }))
    const response = mutationHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    const replyThreads = response?.result.document.sections
      .flatMap((section: any) => section.items)
      .find((item: any) => item.id === "reply-threads")
    expect(replyThreads?.control).toMatchObject({
      oneofKind: "select",
      select: { value: "on" },
    })

    await mutationHandle.stop()
  })

  it("shows the selected primary and active automatic fallback in settings", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 82n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig: {
        agents: { defaults: { model: "openai/gpt-5.6-sol" } },
      },
    })
    modelRuntimeMocks.getSessionEntryAsync.mockReturnValue({
      sessionId: "fallback-session",
      updatedAt: Date.now(),
      providerOverride: "minimax",
      modelOverride: "MiniMax-M2.7",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "openai",
      modelOverrideFallbackOriginModel: "gpt-5.5",
      modelProvider: "minimax",
      model: "MiniMax-M2.7",
    } as any)

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const response = harness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(response?.result.oneofKind).toBe("document")
    const modelItem = response?.result.document.sections[0]?.items[0]
    expect(modelItem).toMatchObject({
      id: "model",
      description:
        "This session. Using backup minimax/MiniMax-M2.7 after openai/gpt-5.5 failed.",
      control: {
        oneofKind: "select",
        select: { value: "openai/gpt-5.5" },
      },
    })

    await handle.stop()
  })

  it("uses OpenClaw's auth-filtered model catalog for settings choices", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 821n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig: {
        agents: { defaults: { model: "openai/gpt-5.5" } },
      },
    })
    modelRuntimeMocks.buildModelsProviderData.mockResolvedValue({
      byProvider: new Map([["openai", new Set(["gpt-5.5"])]]),
      providers: ["openai"],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const response = harness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    const options = response?.result.document.sections[0]?.items[0]?.control.select.options
    expect(options).toEqual([
      expect.objectContaining({ value: "openai/gpt-5.5", disabled: false }),
    ])

    await handle.stop()
  })

  it("bounds OpenClaw model discovery inside the settings model-list deadline", async () => {
    vi.useFakeTimers()
    let handle: Awaited<ReturnType<MonitorHarness["monitorInlineProvider"]>> | undefined
    try {
      const harness = await setupMonitorHarness({
        events: [{
          kind: "bot.chatSettings.request",
          requestId: 823n,
          chatId: 7n,
          actorUserId: 42n,
          version: 1,
        }],
        chats: {
          "7": { kind: "direct", title: "Alice", peerUserId: 42n },
        },
        runtimeConfig: {
          agents: { defaults: { model: "openai/gpt-5.5" } },
        },
      })
      modelRuntimeMocks.buildModelsProviderData.mockImplementation(
        () => new Promise(() => {}),
      )
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

      handle = await harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log,
      })

      for (let attempt = 0; attempt < 20 && modelRuntimeMocks.buildModelsProviderData.mock.calls.length === 0; attempt += 1) {
        await Promise.resolve()
      }
      expect(modelRuntimeMocks.buildModelsProviderData).toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(5_000)
      expect(harness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("model list timed out"))
    } finally {
      await handle?.stop()
      vi.useRealTimers()
    }
  })

  it("includes OpenClaw-routed Codex models returned by the host catalog", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 822n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig: {
        agents: { defaults: { model: "openai/gpt-5.5" } },
      },
    })
    modelRuntimeMocks.buildModelsProviderData.mockResolvedValue({
      byProvider: new Map([
        ["openai", new Set(["gpt-5.5", "gpt-5.6-sol", "gpt-5.4-mini", "gpt-4.1"])],
      ]),
      providers: ["openai"],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const response = harness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    const options = response?.result.document.sections[0]?.items[0]?.control.select.options
    expect(options).toEqual([
      expect.objectContaining({ value: "openai/gpt-5.5", disabled: false }),
      expect.objectContaining({ value: "openai/gpt-4.1", disabled: false }),
      expect.objectContaining({ value: "openai/gpt-5.4-mini", disabled: false }),
      expect.objectContaining({ value: "openai/gpt-5.6-sol", disabled: false }),
    ])
    await handle.stop()
  })

  it("changes a reply-thread model through OpenClaw's command transaction", async () => {
    const chats = {
      "1068": { kind: "group" as const, title: "Exchange" },
      "5376": {
        kind: "group" as const,
        title: "Boba test reply",
        parentChatId: 1068n,
        parentMessageId: 1798n,
      },
    }
    const historyByChat = {
      "1068": [{
        id: 1798n,
        date: 1_786_678_153n,
        fromId: 14_800n,
        message: "hey boba this is a test please reply",
      }],
    }
    const runtimeConfig = {
      agents: { defaults: { model: "openai/gpt-5.6-sol" } },
    }
    const configureCatalog = () => {
      modelRuntimeMocks.buildModelsProviderData.mockResolvedValue({
        byProvider: new Map([
          ["openai", new Set(["gpt-5.6-sol"])],
          ["minimax", new Set(["MiniMax-M3"])],
        ]),
        providers: ["openai", "minimax"],
        resolvedDefault: { provider: "openai", model: "gpt-5.6-sol" },
      })
    }

    const requestHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 83n,
        chatId: 5376n,
        actorUserId: 14_800n,
        version: 1,
      }],
      chats,
      historyByChat,
      runtimeConfig,
    })
    configureCatalog()
    const requestHandle = await requestHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => {
      expect(requestHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const requestResponse = requestHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(requestResponse?.result.oneofKind).toBe("document")
    const revision = requestResponse?.result.document.revision
    expect(revision).toBeTypeOf("string")
    await requestHandle.stop()

    let selectedEntry: Record<string, unknown> | undefined
    const mutationHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.item.invoke",
        requestId: 84n,
        chatId: 5376n,
        actorUserId: 14_800n,
        version: 1,
        itemId: "model",
        value: {
          value: {
            oneofKind: "stringValue",
            stringValue: "minimax/MiniMax-M3",
          },
        },
        documentRevision: revision as string,
      }],
      chats,
      historyByChat,
      runtimeConfig,
      dispatchReplyBlocker: ({ ctx }) => {
        expect(ctx).toMatchObject({
          BodyForCommands: "/model minimax/MiniMax-M3",
          CommandBody: "/model minimax/MiniMax-M3",
          SessionKey: "agent:main:inline:group:1068:thread:5376",
          ParentSessionKey: "agent:main:inline:group:1068",
          MessageThreadId: "5376",
          CommandAuthorized: true,
          CommandTurn: {
            kind: "text-slash",
            source: "text",
            authorized: true,
          },
        })
        selectedEntry = {
          sessionId: "thread-session",
          updatedAt: Date.now(),
          providerOverride: "minimax",
          modelOverride: "MiniMax-M3",
          modelOverrideSource: "user",
        }
      },
    })
    configureCatalog()
    modelRuntimeMocks.getSessionEntryAsync.mockImplementation(() => selectedEntry as any)
    const mutationHandle = await mutationHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(mutationHarness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(mutationHarness.calls.answerBotChatSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 84n,
          response: expect.objectContaining({
            result: expect.objectContaining({ oneofKind: "document" }),
          }),
        }),
      )
    })
    const mutationResponse = mutationHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(mutationResponse?.result.document.sections[0]?.items[0]?.control).toMatchObject({
      oneofKind: "select",
      select: { value: "minimax/MiniMax-M3" },
    })
    expect(modelRuntimeMocks.applySessionEntryPatch).not.toHaveBeenCalled()

    await mutationHandle.stop()
  })

  it("returns OpenClaw's command explanation when a model change does not stick", async () => {
    const runtimeConfig = {
      agents: { defaults: { model: "openai/gpt-5.5" } },
    }
    const configureCatalog = () => {
      modelRuntimeMocks.buildModelsProviderData.mockResolvedValue({
        byProvider: new Map([
          ["openai", new Set(["gpt-5.5"])],
          ["minimax", new Set(["MiniMax-M3"])],
        ]),
        providers: ["openai", "minimax"],
      })
    }
    const requestHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 841n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig,
    })
    configureCatalog()
    const requestHandle = await requestHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => {
      expect(requestHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const revision = requestHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]
      ?.response?.result?.document?.revision
    await requestHandle.stop()

    const mutationHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.item.invoke",
        requestId: 842n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
        itemId: "model",
        value: {
          value: { oneofKind: "stringValue", stringValue: "minimax/MiniMax-M3" },
        },
        documentRevision: revision as string,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig,
      dispatchReplyPayload: {
        text: "Model unavailable: MiniMax credentials are missing.",
      },
    })
    configureCatalog()
    const mutationHandle = await mutationHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(mutationHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const response = mutationHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(response?.result).toMatchObject({
      oneofKind: "problem",
      problem: {
        message: "OpenClaw is missing credentials for this model. Configure the provider and try again.",
      },
    })

    await mutationHandle.stop()
  })

  it("returns a concise authentication error when OpenClaw rejects a model change", async () => {
    const runtimeConfig = {
      agents: { defaults: { model: "openai/gpt-5.5" } },
    }
    const configureCatalog = () => {
      modelRuntimeMocks.buildModelsProviderData.mockResolvedValue({
        byProvider: new Map([
          ["openai", new Set(["gpt-5.5", "gpt-5.4-mini"])],
        ]),
        providers: ["openai"],
      })
    }
    const requestHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.request",
        requestId: 843n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig,
    })
    configureCatalog()
    const requestHandle = await requestHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => {
      expect(requestHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const revision = requestHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]
      ?.response?.result?.document?.revision
    await requestHandle.stop()

    const mutationHarness = await setupMonitorHarness({
      events: [{
        kind: "bot.chatSettings.item.invoke",
        requestId: 844n,
        chatId: 7n,
        actorUserId: 42n,
        version: 1,
        itemId: "model",
        value: {
          value: { oneofKind: "stringValue", stringValue: "openai/gpt-5.4-mini" },
        },
        documentRevision: revision as string,
      }],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      runtimeConfig,
      dispatchReplyBlocker: () => {
        throw new Error("OpenAI OAuth token refresh failed (401): invalid_refresh_token secret detail")
      },
    })
    configureCatalog()
    const mutationHandle = await mutationHarness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(mutationHarness.calls.answerBotChatSettings).toHaveBeenCalledTimes(1)
    })
    const response = mutationHarness.calls.answerBotChatSettings.mock.calls[0]?.[0]?.response
    expect(response?.result).toMatchObject({
      oneofKind: "problem",
      problem: {
        message:
          "OpenClaw authentication failed. Re-authenticate the model provider and try again.",
      },
    })

    await mutationHandle.stop()
  })

  it("publishes connected and inbound transport status", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "hello",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "hi",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      statusSink: (patch: Record<string, unknown>) => {
        statusPatches.push(patch)
      },
    })

    await waitFor(() => {
      expect(statusPatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            connected: true,
            lastError: null,
          }),
        ]),
      )
      const connected = statusPatches.find((patch) => patch.connected === true)
      expect(typeof connected?.lastConnectedAt).toBe("number")
      expect(typeof connected?.lastEventAt).toBe("number")
      expect(typeof connected?.lastTransportActivityAt).toBe("number")
    })

    await waitFor(() => {
      const inbound = statusPatches.find((patch) => typeof patch.lastInboundAt === "number")
      expect(typeof inbound?.lastEventAt).toBe("number")
      expect(typeof inbound?.lastTransportActivityAt).toBe("number")
    })

    await handle.stop()
  })

  it("marks the monitor disconnected and surfaces an unexpected event-loop failure", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const eventLoopError = new Error("event stream failed")
    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
      eventLoopError,
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      statusSink: (patch: Record<string, unknown>) => {
        statusPatches.push(patch)
      },
    })

    await expect(handle.done).rejects.toThrow("event stream failed")
    expect(statusPatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ connected: false, lastError: "Error: event stream failed" }),
    ]))
    expect(harness.calls.closeClient).toHaveBeenCalled()
    await handle.stop()
  })

  it("clears recoverable websocket errors after diagnostics show recovery", async () => {
    vi.useFakeTimers()
    const statusPatches: Array<Record<string, unknown>> = []
    const reconnectMessage =
      "WebSocket reconnect scheduled (attempt=3, delayMs=2278, cause=socket-error:Error: connect ECONNREFUSED 127.0.0.1:8000 (code=ECONNREFUSED))"
    let sdkLogger: {
      warn?: (msg: string, meta?: unknown) => void
    } | null = null

    try {
      const harness = await setupMonitorHarness({
        events: [],
        chats: {},
        captureSdkLogger: (logger) => {
          sdkLogger = logger
        },
        getDiagnostics: () => ({
          protocol: {
            state: "open",
            ping: {
              pendingCount: 0,
              lastPongAt: Date.now(),
            },
            transport: {
              state: "connected",
              socketReadyState: 1,
            },
          },
        }),
      })

      const handle = await harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        statusSink: (patch: Record<string, unknown>) => {
          statusPatches.push(patch)
        },
      })

      expect(sdkLogger?.warn).toBeTypeOf("function")
      sdkLogger?.warn?.(reconnectMessage)

      const errorIndex = statusPatches.findIndex((patch) => patch.lastError === reconnectMessage)
      expect(errorIndex).toBeGreaterThanOrEqual(0)

      await vi.advanceTimersByTimeAsync(15_000)

      expect(statusPatches.slice(errorIndex + 1)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            lastError: null,
          }),
        ]),
      )

      await handle.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not publish best-effort cursor initialization warnings as lastError", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const warningMessage = "GET_UPDATES_STATE failed (continuing without date cursor)"
    let sdkLogger: {
      warn?: (msg: string, meta?: unknown) => void
    } | null = null

    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
      captureSdkLogger: (logger) => {
        sdkLogger = logger
      },
      getDiagnostics: () => ({
        protocol: {
          state: "open",
          ping: {
            pendingCount: 0,
          },
          transport: {
            state: "connected",
            socketReadyState: 1,
          },
        },
      }),
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      statusSink: (patch: Record<string, unknown>) => {
        statusPatches.push(patch)
      },
    })

    expect(sdkLogger?.warn).toBeTypeOf("function")
    sdkLogger?.warn?.(warningMessage, new Error("timeout"))

    expect(statusPatches).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lastError: expect.stringContaining(warningMessage),
        }),
      ]),
    )

    await handle.stop()
  })

  it.each([
    "Sync recovery scheduled",
    "Sync bucket unavailable",
    "Sync discovery unavailable",
  ])("keeps the %s SDK recovery diagnostic out of sticky channel errors", async (message) => {
    const statusPatches: Array<Record<string, unknown>> = []
    let sdkLogger: {
      error?: (msg: string, meta?: unknown) => void
    } | null = null
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
      captureSdkLogger: (logger) => {
        sdkLogger = logger
      },
      getDiagnostics: () => ({
        protocol: { state: "open" },
        sync: { state: "degraded", degradedBuckets: [{ kind: "user" }] },
      }),
    })

    const handle = await harness.monitorInlineProvider({
      account: buildAccount(),
      cfg: {},
      runtime: {} as any,
      abortSignal: new AbortController().signal,
      log,
      statusSink: (patch: Record<string, unknown>) => {
        statusPatches.push(patch)
      },
    })

    expect(sdkLogger?.error).toBeTypeOf("function")
    const priorPatchCount = statusPatches.length
    sdkLogger?.error?.(message, { bucketKind: "user", reason: "request_failed" })

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining(message))
    expect(statusPatches.slice(priorPatchCount)).toEqual([
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          sync: { state: "degraded", degradedBuckets: [{ kind: "user" }] },
        }),
      }),
    ])
    expect(statusPatches.slice(priorPatchCount)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lastError: expect.anything(),
        }),
      ]),
    )

    await handle.stop()
  })

  it("publishes terminal authentication failures after startup", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      statusSink: (patch: Record<string, unknown>) => {
        statusPatches.push(patch)
      },
    })

    harness.calls.triggerAuthenticationError("UNAUTHORIZED")

    expect(statusPatches.at(-1)).toEqual(expect.objectContaining({
      connected: false,
      lastError: "inline authentication failed: InlineSdkAuthenticationError: Inline authentication failed: UNAUTHORIZED",
    }))

    await handle.stop()
  })

  it("surfaces startup getMe failures with operation context and closes the client", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const getMeError = new Error("Internal server error")
    getMeError.name = "ProtocolClientError:rpc-error"
    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
      getMeError,
    })

    await expect(
      harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        statusSink: (patch: Record<string, unknown>) => {
          statusPatches.push(patch)
        },
      }),
    ).rejects.toThrow(
      "inline startup getMe failed: ProtocolClientError:rpc-error: Internal server error",
    )

    expect(statusPatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connected: false,
          lastError: "inline startup getMe failed: ProtocolClientError:rpc-error: Internal server error",
        }),
      ]),
    )
    expect(harness.calls.closeClient).toHaveBeenCalledTimes(1)
  })

  it("stops sharing the client when saved input can't be loaded at startup", async () => {
    const stateDir = path.join(
      os.tmpdir(),
      "openclaw-inline-tests",
      `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    const identity = { baseUrl: "https://api.inline.chat", accountId: "default", botUserId: 777n }
    await (await InlineInboundInbox.open(stateDir, identity)).accept("saved", { chatId: 7n })
    const inboxDir = path.join(stateDir, "channels", "inline", "inbox")
    for (const file of await readdir(inboxDir)) {
      unlinkSync(path.join(inboxDir, file))
      await mkdir(path.join(inboxDir, file))
    }
    const harness = await setupMonitorHarness({ events: [], chats: {}, stateDir })

    await expect(
      harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }),
    ).rejects.toThrow("EISDIR")

    expect(harness.calls.closeClient).toHaveBeenCalledTimes(1)
    const { getSharedInlineAccountClient } = await import("./client-registry")
    expect(getSharedInlineAccountClient({
      accountId: "default", baseUrl: "https://api.inline.chat", token: "token",
    })).toBeUndefined()
  })

  it("preserves terminal SDK authentication errors during startup", async () => {
    const statusPatches: Array<Record<string, unknown>> = []
    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
      connectAuthenticationError: "SESSION_REVOKED",
    })

    await expect(
      harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        statusSink: (patch: Record<string, unknown>) => {
          statusPatches.push(patch)
        },
      }),
    ).rejects.toMatchObject({
      name: "InlineSdkAuthenticationError",
      code: "SESSION_REVOKED",
      terminal: true,
    })

    expect(statusPatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connected: false,
          lastError: "inline startup connect failed: InlineSdkAuthenticationError: Inline authentication failed: SESSION_REVOKED",
        }),
      ]),
    )
    expect(harness.calls.closeClient).toHaveBeenCalledTimes(1)
  })

  it("registers native approval runtime context when Inline approvals are configured", async () => {
    const register = vi.fn(() => ({ dispose: vi.fn() }))
    const harness = await setupMonitorHarness({
      events: [],
      chats: {},
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            token: "token",
            execApprovals: {
              approvers: ["51"],
            },
          },
        },
      } as any,
      account: buildAccount({
        dmPolicy: "open",
        parseMarkdown: false,
        execApprovals: {
          approvers: ["51"],
        },
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      channelRuntime: {
        runtimeContexts: {
          register,
          get: vi.fn(),
          watch: vi.fn(),
        },
      } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: "inline",
          accountId: "default",
          capability: "approval.native",
          context: expect.objectContaining({
            parseMarkdown: false,
          }),
        }),
      )
    })
    await Promise.resolve()

    const presenceCalls = harness.calls.invokeRaw.mock.calls.filter(
      ([method]) => method === SET_BOT_PRESENCE_STATE,
    )
    expect(presenceCalls).not.toEqual(
      expect.arrayContaining([
        [
          SET_BOT_PRESENCE_STATE,
          expect.objectContaining({
            setBotPresenceState: expect.objectContaining({
              state: { kind: BOT_PRESENCE_JUMPING },
            }),
          }),
        ],
      ]),
    )
    expect(presenceCalls).not.toEqual(
      expect.arrayContaining([
        [
          SET_BOT_PRESENCE_STATE,
          expect.objectContaining({
            setBotPresenceState: expect.objectContaining({
              state: { kind: BOT_PRESENCE_IDLE },
            }),
          }),
        ],
      ]),
    )

    await handle.stop()
  })

  it.each([
    { source: "channel", inbound: { debounceMs: 0, byChannel: { inline: 20 } }, account: {} },
    { source: "global", inbound: { debounceMs: 20 }, account: {} },
    { source: "account", inbound: { debounceMs: 0 }, account: { debounceMs: 20 } },
  ])("batches rapid inbound text using the $source debounce setting", async ({ inbound, account }) => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "first line",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "second line",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "batched reply",
      },
    })

    // Both real receipt writes must finish before the simulated 20 ms elapse.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let handle: Awaited<ReturnType<MonitorHarness["monitorInlineProvider"]>> | undefined
    try {
      handle = await harness.monitorInlineProvider({
        cfg: { messages: { inbound } } as any,
        account: buildAccount({ dmPolicy: "open", ...account }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
      await handle.done
      await vi.advanceTimersByTimeAsync(19)
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      await waitFor(() => {
        expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
        expect(harness.calls.resolveAgentRoute).toHaveBeenCalledTimes(1)
        expect(harness.calls.finalizeInboundContext).toHaveBeenCalledTimes(1)
        expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
          expect.objectContaining({
            RawBody: "first line\nsecond line",
            MessageSid: "1002",
            MessageSids: ["1001", "1002"],
            MessageSidFirst: "1001",
            MessageSidLast: "1002",
            From: "inline:42",
            To: "inline:7",
          }),
        )
      })

    } finally {
      vi.useRealTimers()
      await handle?.stop()
    }
  }, 30_000)

  it("lets Inline account debounceMs 0 disable global inbound debounce", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "first unbatched line",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "second unbatched line",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "unbatched reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            debounceMs: 40,
          },
        },
      } as any,
      account: buildAccount({
        dmPolicy: "open",
        debounceMs: 0,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "first unbatched line",
          MessageSid: "1001",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "second unbatched line",
          MessageSid: "1002",
        }),
      )
    })
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        RawBody: "first unbatched line\nsecond unbatched line",
      }),
    )

    await handle.stop()
  }, 30_000)

  it("keeps rapid inbound text from different senders in separate debounce turns", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "first sender",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 43n,
            message: "second sender",
          },
        },
      ],
      chats: {
        "7": { kind: "group", title: "Ops" },
      },
      dispatchReplyPayload: {
        text: "reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 30,
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: false,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "first sender",
          MessageSid: "1001",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "second sender",
          MessageSid: "1002",
        }),
      )
    })
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        RawBody: "first sender\nsecond sender",
      }),
    )

    await handle.stop()
  })

  it("keeps rapid inbound text from different chats in separate debounce turns", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "first chat",
          },
        },
        {
          kind: "message.new",
          chatId: 8n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "second chat",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
        "8": { kind: "direct", title: "Alice Thread" },
      },
      dispatchReplyPayload: {
        text: "reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 30,
            },
          },
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "first chat",
          MessageSid: "1001",
          To: "inline:7",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "second chat",
          MessageSid: "1002",
          To: "inline:8",
        }),
      )
    })
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        RawBody: "first chat\nsecond chat",
      }),
    )

    await handle.stop()
  })

  it("dispatches message action callbacks before pending debounced text flushes", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before callback",
          },
        },
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 22n,
          messageId: 1000n,
          actorUserId: 42n,
          actionId: "pick",
          data: new Uint8Array([112, 105, 99, 107]),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1000n, date: 1_700_000_000n, fromId: 777n, message: "original" }],
      },
      dispatchReplyPayload: {
        text: "reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              // Long enough that the text is still pending when the action
              // dispatches on any machine. At 200 ms a loaded runner could
              // spend the window before the action reached dispatch.
              inline: 60_000,
            },
          },
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    })

    // The action did not wait behind the debounce window: it dispatched
    // alone while the earlier text is still pending.
    const contexts = harness.calls.finalizeInboundContext.mock.calls.map((call) => call[0])
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toEqual(
      expect.objectContaining({
        MessageActionInteractionId: "22",
        MessageActionId: "pick",
        Body: "Inline action button pressed on message #1000 by Alice.",
      }),
    )
    expect(harness.calls.answerMessageAction.mock.invocationCallOrder[0]).toBeLessThan(
      harness.calls.dispatchReply.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )

    await handle.stop()
  })

  it.each(["cooperative", "unresponsive"])("stops a %s host reply and fences late sends", async (mode) => {
    let release!: () => void
    let runSignal: AbortSignal | undefined
    const blocked = new Promise<void>(resolve => { release = resolve })
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{ kind: "message.new", chatId: 7n, message: {
        id: 1001n, date: 1_700_000_000n, fromId: 42n, message: "long task",
      } }],
      chats: { "7": { kind: "direct", title: "Alice" } },
      dispatchReplyPayload: { text: "late reply" },
      partialReplies: [{ text: "late partial reply" }],
      dispatchReplyBlocker: async ({ replyOptions }) => {
        runSignal = replyOptions.abortSignal
        if (mode === "cooperative") runSignal?.addEventListener("abort", release, { once: true })
        await blocked
      },
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal, log,
    })
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      expect(runSignal).toBeInstanceOf(AbortSignal)
      if (mode === "unresponsive") vi.useFakeTimers()
      const stopping = handle.stop()
      expect(runSignal?.aborted).toBe(true)
      if (mode === "unresponsive") await vi.advanceTimersByTimeAsync(15_000)
      await stopping
      await handle.done
      if (mode === "unresponsive") expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("shutdown grace expired"))
      release()
      await waitForMockPromise(harness.calls.dispatchReply, 0)
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally {
      release()
      vi.useRealTimers()
      await handle.stop()
    }
  })

  it("cancels an active host reply when the SDK event loop fails", async () => {
    const failure = new Error("event stream failed during dispatch")
    let failLoop!: (error: Error) => void
    const loopFailure = new Promise<Error>(resolve => { failLoop = resolve })
    let runSignal: AbortSignal | undefined
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 7n, message: {
        id: 1001n, date: 1_700_000_000n, fromId: 42n, message: "long task",
      } }],
      eventLoopError: () => loopFailure,
      chats: { "7": { kind: "direct", title: "Alice" } },
      dispatchReplyPayload: { text: "late reply" },
      dispatchReplyBlocker: async ({ replyOptions }) => {
        runSignal = replyOptions.abortSignal
        await new Promise<void>(resolve => runSignal?.addEventListener("abort", () => resolve(), { once: true }))
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    const finished = expect(handle.done).rejects.toThrow(failure.message)
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      failLoop(failure)
      await finished
      expect(runSignal?.aborted).toBe(true)
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally {
      failLoop(failure)
      await handle.stop()
    }
  })

  it.each(["/stop", "/approve request-1 allow-once"])("dispatches %s without waiting for an active inbound run", async (command) => {
    let releaseFirstRun!: () => void
    const firstRunBlocked = new Promise<void>((resolve) => {
      releaseFirstRun = resolve
    })
    let blockedFirstRun = false
    let markFirstRunActive!: () => void
    const firstRunActive = new Promise<void>((resolve) => {
      markFirstRunActive = resolve
    })

    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "long task",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: command,
          },
          // The command arrives once the first run is under way. Sent while
          // "long task" is still queued, /stop retires it before it starts,
          // which is the designed behavior and not what this test checks.
          waitFor: () => firstRunActive,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyBlocker: async ({ ctx }) => {
        if ((ctx as { Body?: string }).Body !== "long task") return
        blockedFirstRun = true
        markFirstRunActive()
        await firstRunBlocked
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(blockedFirstRun).toBe(true)
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: command,
          CommandBody: command,
          MessageSid: "1002",
        }),
      )
    })

    releaseFirstRun()
    await waitForMockPromise(harness.calls.dispatchReply, 0)
    await waitForMockPromise(harness.calls.dispatchReply, 1)
    await handle.stop()
  })

  it("cancels pending debounced text when a stop request arrives", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before stop",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "/stop",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
    })

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => { vi.useRealTimers() })
    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 40,
            },
          },
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    await vi.advanceTimersByTimeAsync(250)
    vi.useRealTimers()
    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "/stop",
          CommandBody: "/stop",
          MessageSid: "1002",
        }),
      )
    })

    expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "queued before stop",
        MessageSid: "1001",
      }),
    )

    await handle.stop()
  })

  it("does not cancel pending debounced text for unauthorized group stop requests", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before unauthorized stop",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "/stop",
          },
        },
      ],
      chats: {
        "7": { kind: "group", title: "Ops" },
      },
      resolveControlCommandGate: ({ hasControlCommand }: any) => ({
        commandAuthorized: !hasControlCommand,
        shouldBlock: Boolean(hasControlCommand),
      }),
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 40,
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: false,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "queued before unauthorized stop",
          MessageSid: "1001",
        }),
      )
    })
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "/stop",
        MessageSid: "1002",
      }),
    )

    await handle.stop()
  })

  it("does not use DM allowFrom to authorize group stop requests", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before group stop",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "/stop",
          },
        },
      ],
      chats: {
        "7": { kind: "group", title: "Ops" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 40,
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: false,
        allowFrom: ["42"],
        groupAllowFrom: [],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "queued before group stop",
          MessageSid: "1001",
        }),
      )
    })
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "/stop",
        MessageSid: "1002",
      }),
    )

    await handle.stop()
  })

  it("cancels pending debounced text when a voice transcript resolves to stop", async () => {
    const voiceMedia = {
      media: {
        oneofKind: "voice",
        voice: {
          voice: {
            id: 9101n,
            cdnUrl: "https://cdn.inline.chat/stop-voice.ogg",
            mimeType: "audio/ogg",
            size: 12_345,
            duration: 2,
          },
        },
      },
    }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before voice stop",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "",
            media: voiceMedia,
          } as any,
        },
        {
          kind: "message.edit",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_002n,
            fromId: 42n,
            message: "/stop",
            media: voiceMedia,
          } as any,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
    })

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => { vi.useRealTimers() })
    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 40,
            },
          },
        },
      } as any,
      account: buildAccount({
        dmPolicy: "open",
        voiceTranscriptWaitMs: 200,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    await vi.advanceTimersByTimeAsync(250)
    vi.useRealTimers()
    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "/stop",
          CommandBody: "/stop",
          MessageSid: "1002",
        }),
      )
    })

    expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "queued before voice stop",
        MessageSid: "1001",
      }),
    )
    expect(harness.calls.readRemoteMediaBuffer).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("does not cancel pending debounced text for unauthorized voice stop transcripts", async () => {
    const voiceMedia = {
      media: {
        oneofKind: "voice",
        voice: {
          voice: {
            id: 9103n,
            cdnUrl: "https://cdn.inline.chat/unauthorized-stop-voice.ogg",
            mimeType: "audio/ogg",
            size: 12_345,
            duration: 2,
          },
        },
      },
    }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "queued before unauthorized voice stop",
          },
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "",
            media: voiceMedia,
          } as any,
        },
        {
          kind: "message.edit",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_002n,
            fromId: 42n,
            message: "/stop",
            media: voiceMedia,
          } as any,
        },
      ],
      chats: {
        "7": { kind: "group", title: "Ops" },
      },
      resolveControlCommandGate: ({ hasControlCommand }: any) => ({
        commandAuthorized: !hasControlCommand,
        shouldBlock: Boolean(hasControlCommand),
      }),
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          inbound: {
            byChannel: {
              inline: 40,
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: false,
        voiceTranscriptWaitMs: 200,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "queued before unauthorized voice stop",
          MessageSid: "1001",
        }),
      )
    })
    expect(harness.calls.readRemoteMediaBuffer).not.toHaveBeenCalled()
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "/stop",
        MessageSid: "1002",
      }),
    )

    await handle.stop()
  })

  it("cancels held voice messages and suppresses their transcript edits when stop arrives", async () => {
    const voiceMedia = {
      media: {
        oneofKind: "voice",
        voice: {
          voice: {
            id: 9102n,
            cdnUrl: "https://cdn.inline.chat/canceled-voice.ogg",
            mimeType: "audio/ogg",
            size: 12_345,
            duration: 3,
          },
        },
      },
    }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "",
            media: voiceMedia,
          } as any,
        },
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "/stop",
          },
        },
        {
          kind: "message.edit",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_002n,
            fromId: 42n,
            message: "transcript after stop",
            media: voiceMedia,
          } as any,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      mediaByUrl: {
        "https://cdn.inline.chat/canceled-voice.ogg": {
          contentType: "audio/ogg",
          fileName: "canceled-voice.ogg",
        },
      },
    })

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => { vi.useRealTimers() })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        voiceTranscriptWaitMs: 20,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    await vi.advanceTimersByTimeAsync(250)
    vi.useRealTimers()
    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "/stop",
          CommandBody: "/stop",
          MessageSid: "1002",
        }),
      )
    })

    expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    expect(harness.calls.readRemoteMediaBuffer).not.toHaveBeenCalled()
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "transcript after stop",
        MessageSid: "1001",
      }),
    )

    await handle.stop()
  })

  it("forwards reply-pipeline payload transforms to the dispatcher", async () => {
    const transformReplyPayload = vi.fn((payload: Record<string, unknown>) => ({
      ...payload,
      text: `transformed ${String(payload.text ?? "")}`,
    }))
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "hello",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "agent reply",
      },
      replyPipeline: {
        transformReplyPayload,
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.dispatchReply.mock.calls[0]?.[0].dispatcherOptions.transformReplyPayload).toBe(
        transformReplyPayload,
      )
      expect(transformReplyPayload).toHaveBeenCalledWith(expect.objectContaining({ text: "agent reply" }))
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "transformed agent reply",
        }),
      )
    })

    await handle.stop()
  })

  it("sanitizes Inline-specific visible reply text before sending", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "hello",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "See `https://example.com/docs`.\n\n/focus - Bind this thread (Discord) or topic/conversation (Telegram) to a session target.",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "See https://example.com/docs.\n\n/focus - Bind this Inline conversation to a session target.",
        }),
      )
    })

    await handle.stop()
  })

  it("routes direct messages by sender id and preserves reply-to message id", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "hello from dm\r\nsecond line\rthird line",
            replyToMsgId: 9n,
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "agent reply",
        replyToId: "555",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.resolveAgentRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          peer: { kind: "direct", id: "42" },
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ChatType: "direct",
          InboundEventKind: "user_request",
          Body: "hello from dm\nsecond line\nthird line",
          BodyForAgent: "hello from dm\nsecond line\nthird line",
          RawBody: "hello from dm\nsecond line\nthird line",
          ReplyToId: "9",
          From: "inline:42",
          To: "inline:7",
        }),
      )
      expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]).not.toHaveProperty("MessageThreadId")
      expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]).not.toHaveProperty("WasMentioned")
      expect(harness.calls.recordInboundSession).toHaveBeenCalledWith(
        expect.objectContaining({
          updateLastRoute: expect.objectContaining({
            channel: "inline",
            to: "inline:7",
          }),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "agent reply",
          replyToMsgId: 555n,
          parseMarkdown: true,
        }),
      )
    })

    await handle.stop()
  })

  it("uses parent chat targeting and thread metadata for inbound reply-thread messages", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "can you handle this reply thread?",
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      historyByChat: {
        "7000": [
          {
            id: 4999n,
            date: 1_700_000_001n,
            fromId: 51n,
            message: "unrelated parent chat line",
          },
          {
            id: 5000n,
            date: 1_700_000_002n,
            fromId: 41n,
            message: "Parent thread anchor",
          },
        ],
        "7100": [
          {
            id: 61001n,
            date: 1_700_000_009n,
            fromId: 51n,
            message: "thread follow-up context",
          },
          {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "can you handle this reply thread?",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "thread reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.resolveAgentRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          peer: { kind: "group", id: "7000" },
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:7000:thread:7100",
          ParentSessionKey: "agent:main:inline:group:7000",
          To: "inline:7000",
          OriginatingTo: "inline:7100",
          GroupSubject: "Deploy Room",
          MessageThreadId: "7100",
          ThreadLabel: "Re: deploy plan",
          Body: "can you handle this reply thread?",
          BodyForAgent: "can you handle this reply thread?",
          GroupSystemPrompt: expect.stringMatching(
            /Don't pick up questions asked in the parent chat or other reply threads[\s\S]*may read it with the message tool's read action/u,
          ),
          InboundHistory: expect.arrayContaining([
            expect.objectContaining({ body: "unrelated parent chat line" }),
            expect.objectContaining({ body: "Parent thread anchor" }),
            expect.objectContaining({ body: "thread follow-up context" }),
          ]),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7100n,
          text: "thread reply",
        }),
      )
    })

    await handle.stop()
  })

  it("does not wake on a thread just because the bot wrote in it", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61003n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "follow-up without mention",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      historyByChat: {
        "7000": [{ id: 5000n, date: 1_700_000_002n, fromId: 41n, message: "Parent thread anchor" }],
        "7100": [
          {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 777n,
            message: "earlier bot reply",
            out: true,
          },
          {
            id: 61003n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "follow-up without mention",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "continuing in thread",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("continues followed Inline threads without an explicit mention by default", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7200n,
          message: {
            id: 12n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "fresh followed thread follow-up",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7200": {
          kind: "group",
          title: "Fresh thread",
          lastMsgId: 12n,
          dialogFollowMode: 1,
        },
      },
      historyByChat: {
        "7200": [
          {
            id: 12n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "fresh followed thread follow-up",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "continuing",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:7200",
          Body: "fresh followed thread follow-up",
          WasMentioned: true,
          ExplicitlyMentionedBot: false,
          MentionSource: "implicit_thread",
          ImplicitMentionKinds: ["follow_mode"],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7200n,
          text: "continuing",
        }),
      )
    })

    await handle.stop()
  })

  it("does not let followed-thread inference override a leading mention of another user", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 7202n,
          message: {
            id: 13n,
            date: 1_700_000_012n,
            fromId: 51n,
            message: "  @Ada please review",
            mentioned: false,
            entities: {
              entities: [{
                type: 1,
                offset: 2n,
                length: 4n,
                entity: {
                  oneofKind: "mention",
                  mention: { userId: 42n },
                },
              }],
            },
          },
        },
      ],
      chats: {
        "7202": {
          kind: "group",
          title: "Followed thread",
          dialogFollowMode: 1,
        },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group chat 7202 (no mention)"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("takes no turn when the leading mention names someone else, even with a later mention of the bot", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 7203n,
          message: {
            id: 14n,
            date: 1_700_000_013n,
            fromId: 51n,
            message: "@Ada ask @inlinebot too",
            mentioned: true,
            entities: {
              entities: [
                {
                  type: 1,
                  offset: 0n,
                  length: 4n,
                  entity: { oneofKind: "mention", mention: { userId: 42n } },
                },
                {
                  type: 1,
                  offset: 9n,
                  length: 10n,
                  entity: { oneofKind: "mention", mention: { userId: 777n } },
                },
              ],
            },
          },
        },
      ],
      chats: {
        "7203": {
          kind: "group",
          title: "Followed thread",
          dialogFollowMode: 1,
        },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group chat 7203 (no mention)"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("handles /follow in a group and immediately uses the updated cached mode", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7300n,
          message: {
            id: 20n,
            date: 1_700_000_020n,
            fromId: 42n,
            message: "/follow",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 7300n,
          message: {
            id: 21n,
            date: 1_700_000_021n,
            fromId: 42n,
            message: "continue without mentioning the bot",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7300": {
          kind: "group",
          title: "Follow command room",
          dialogFollowMode: 0,
        },
      },
      historyByChat: {
        "7300": [
          { id: 20n, date: 1_700_000_020n, fromId: 42n, message: "/follow" },
          { id: 21n, date: 1_700_000_021n, fromId: 42n, message: "continue without mentioning the bot" },
        ],
      },
      dispatchReplyPayload: { text: "followed response" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        groupAllowFrom: ["42"],
        requireMention: true,
        debounceMs: 0,
        commands: { native: false },
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        UPDATE_DIALOG_FOLLOW_MODE,
        {
          oneofKind: "updateDialogFollowMode",
          updateDialogFollowMode: {
            peerId: {
              type: {
                oneofKind: "chat",
                chat: { chatId: 7300n },
              },
            },
            followMode: 1,
          },
        },
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7300n,
          text: "Following this chat—eligible messages can wake OpenClaw without an @mention.",
          replyToMsgId: 20n,
        }),
      )
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "continue without mentioning the bot",
          ImplicitMentionKinds: ["follow_mode"],
        }),
      )
    })

    await handle.stop()
  })

  it("handles /unfollow in a reply thread and immediately removes follow-mode relevance", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7401n,
          message: {
            id: 30n,
            date: 1_700_000_030n,
            fromId: 42n,
            message: "/unfollow",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 7401n,
          message: {
            id: 31n,
            date: 1_700_000_031n,
            fromId: 42n,
            message: "ambient reply-thread follow-up",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 7401n,
          message: {
            id: 32n,
            date: 1_700_000_032n,
            fromId: 42n,
            message: "@inlinebot explicit follow-up",
            mentioned: true,
          },
        },
      ],
      chats: {
        "7400": { kind: "group", title: "Parent room" },
        "7401": {
          kind: "group",
          title: "Reply thread",
          parentChatId: 7400n,
          parentMessageId: 29n,
          dialogFollowMode: 1,
        },
      },
      historyByChat: {
        "7400": [{ id: 29n, date: 1_700_000_029n, fromId: 42n, message: "Parent anchor" }],
        "7401": [
          { id: 30n, date: 1_700_000_030n, fromId: 42n, message: "/unfollow" },
          { id: 31n, date: 1_700_000_031n, fromId: 42n, message: "ambient reply-thread follow-up" },
          { id: 32n, date: 1_700_000_032n, fromId: 42n, message: "@inlinebot explicit follow-up" },
        ],
      },
      dispatchReplyPayload: { text: "explicit response" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        groupAllowFrom: ["42"],
        requireMention: true,
        replyThreads: true,
        debounceMs: 0,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        UPDATE_DIALOG_FOLLOW_MODE,
        expect.objectContaining({
          updateDialogFollowMode: expect.objectContaining({
            peerId: {
              type: {
                oneofKind: "chat",
                chat: { chatId: 7401n },
              },
            },
            followMode: 2,
          }),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7401n,
          text: "Unfollowed this chat—OpenClaw now answers only messages addressed to it.",
          replyToMsgId: 30n,
        }),
      )
    })

    await handle.done
    expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
      expect.objectContaining({
        Body: "@inlinebot explicit follow-up",
        MentionSource: "explicit_bot",
      }),
    )
    const explicitContext = harness.calls.finalizeInboundContext.mock.calls
      .map((call) => call[0])
      .find((context) => context.Body === "@inlinebot explicit follow-up")
    expect(explicitContext).not.toHaveProperty("ImplicitMentionKinds")
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
      expect.objectContaining({ Body: "ambient reply-thread follow-up" }),
    )
    expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 7401n,
        text: "explicit response",
      }),
    )

    await handle.stop()
  })

  it("does not mutate follow mode for an unauthorized DM command", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7450n,
          message: {
            id: 35n,
            date: 1_700_000_035n,
            fromId: 42n,
            message: "/unfollow",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7450": { kind: "direct", title: "Mo", peerUserId: 42n },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          ownerAllowFrom: ["99"],
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("inline: drop control command (unauthorized) target=42"),
    )
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      UPDATE_DIALOG_FOLLOW_MODE,
      expect.anything(),
    )
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("does not mutate follow mode for a DM sender excluded by a restrictive channel allowlist", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7475n,
          message: {
            id: 37n,
            date: 1_700_000_037n,
            fromId: 42n,
            message: "/follow",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7475": { kind: "direct", title: "Mo", peerUserId: 42n },
      },
      resolveControlCommandGate: () => ({ shouldBlock: true, commandAuthorized: false }),
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", allowFrom: ["99"] }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("inline: drop control command (unauthorized) target=42"),
    )
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      UPDATE_DIALOG_FOLLOW_MODE,
      expect.anything(),
    )
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("targets the sender user peer for /follow in a DM", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7500n,
          message: {
            id: 40n,
            date: 1_700_000_040n,
            fromId: 42n,
            message: "/follow",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7500": { kind: "direct", title: "Mo", peerUserId: 42n },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        UPDATE_DIALOG_FOLLOW_MODE,
        expect.objectContaining({
          updateDialogFollowMode: expect.objectContaining({
            peerId: {
              type: {
                oneofKind: "user",
                user: { userId: 42n },
              },
            },
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("reports a retryable failure when the follow-mode mutation fails", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7600n,
          message: {
            id: 50n,
            date: 1_700_000_050n,
            fromId: 42n,
            message: "/follow",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7600": { kind: "group", title: "Failure room", dialogFollowMode: 0 },
      },
      followModeError: "rpc rejected",
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", groupAllowFrom: ["42"] }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log,
    })

    await waitFor(() => {
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("inline /follow failed for chat=7600: Error: rpc rejected"),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7600n,
          text: "Could not update Inline follow mode. Try /follow again.",
          replyToMsgId: 50n,
        }),
      )
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    })

    await handle.stop()
  })

  it("does not mutate follow mode for an unauthorized group command", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7700n,
          message: {
            id: 60n,
            date: 1_700_000_060n,
            fromId: 99n,
            message: "/unfollow",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7700": { kind: "group", title: "Protected room", dialogFollowMode: 1 },
      },
      resolveControlCommandGate: () => ({ shouldBlock: true, commandAuthorized: false }),
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", groupAllowFrom: ["42"] }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      UPDATE_DIALOG_FOLLOW_MODE,
      expect.anything(),
    )
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("keeps treating follow mode as an implicit mention in large non-reply threads", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7201n,
          message: {
            id: 75n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "large followed thread without mention",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7201": {
          kind: "group",
          title: "Large followed thread",
          lastMsgId: 75n,
          dialogFollowMode: 1,
        },
      },
      historyByChat: {
        "7201": [
          {
            id: 75n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "large followed thread without mention",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "still following",
      },
    })

    const runtime = { log: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          WasMentioned: true,
          ExplicitlyMentionedBot: false,
          MentionSource: "implicit_thread",
          ImplicitMentionKinds: ["follow_mode"],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7201n,
          text: "still following",
        }),
      )
    })

    await handle.stop()
  })

  it("can require explicit mentions inside reply threads by parent chat policy", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61003n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "silent follow-up",
            mentioned: false,
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
          dialogFollowMode: 1,
        },
      },
      historyByChat: {
        "7000": [{ id: 5000n, date: 1_700_000_002n, fromId: 41n, message: "Parent thread anchor" }],
        "7100": [
          {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 777n,
            message: "earlier bot reply",
            out: true,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const runtime = { log: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "7000": { replyThreadRequireExplicitMention: true },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreads: true }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("no mention"))
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    })

    await handle.stop()
  })

  it("can include limited parent chat history before a reply-thread anchor when configured", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "what did we decide?",
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      historyByChat: {
        "7000": [
          {
            id: 4999n,
            date: 1_700_000_001n,
            fromId: 51n,
            message: "parent context worth inheriting",
          },
          {
            id: 5000n,
            date: 1_700_000_002n,
            fromId: 41n,
            message: "Parent thread anchor",
          },
        ],
        "7100": [
          {
            id: 61001n,
            date: 1_700_000_009n,
            fromId: 777n,
            message: "thread-local bot context",
            out: true,
          },
          {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "what did we decide?",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "parent-aware reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "7000": { replyThreadParentHistoryLimit: 1 },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const ctx = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      expect(ctx.InboundHistory.map((entry: { body: string }) => entry.body)).toEqual([
        "parent context worth inheriting",
        "Parent thread anchor",
        "thread-local bot context",
      ])
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7100n,
          text: "parent-aware reply",
        }),
      )
    })

    await handle.stop()
  })

  it("does not expose broader DM history to a participant added only to the reply child", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 2n,
        date: 1_700_000_016n,
        fromId: 52n,
        message: "question from invited participant",
      } }],
      chats: {
        "89": { kind: "direct", title: "DM", peerUserId: 51n },
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
      participants: {
        "8912": [{ id: 52n, firstName: "Invited" }],
      },
      historyByChat: {
        "89": [
          { id: 11n, date: 1_700_000_013n, fromId: 51n, message: "private DM history" },
          { id: 12n, date: 1_700_000_014n, fromId: 51n, message: "shared anchor" },
        ],
        "8912": [
          { id: 1n, date: 1_700_000_015n, fromId: 777n, message: "child-local context", out: true },
          { id: 2n, date: 1_700_000_016n, fromId: 52n, message: "question from invited participant" },
        ],
      },
      dispatchReplyPayload: { text: "safe child answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    const inboundBodies = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      .InboundHistory.map((entry: { body: string }) => entry.body)
    expect(inboundBodies).toContain("shared anchor")
    expect(inboundBodies).toContain("child-local context")
    expect(inboundBodies).not.toContain("private DM history")
    expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: "safe child answer" }),
    )
    await handle.stop()
  })

  it("does not promote reply-thread anchor images to current media paths", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "what about this image?",
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: image",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      historyByChat: {
        "7000": [
          {
            id: 5000n,
            date: 1_700_000_002n,
            fromId: 41n,
            message: "",
            media: {
              media: {
                oneofKind: "photo",
                photo: {
                  photo: {
                    id: 901n,
                    sizes: [{ w: 1200, h: 900, size: 12345, cdnUrl: "https://cdn.inline.chat/anchor-photo.jpg" }],
                  },
                },
              },
            },
          } as any,
        ],
        "7100": [
          {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "what about this image?",
          },
        ],
      },
      mediaByUrl: {
        "https://cdn.inline.chat/anchor-photo.jpg": {
          contentType: "image/jpeg",
          fileName: "anchor-photo.jpg",
        },
      },
      dispatchReplyPayload: {
        text: "anchor media reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.readRemoteMediaBuffer).not.toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "what about this image?",
          BodyForAgent: "what about this image?",
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "recent_media_attachments",
              payload: {
                summary: "Recent media/attachments: #5000 user:41: image attachment: https://cdn.inline.chat/anchor-photo.jpg",
              },
            }),
          ]),
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.not.objectContaining({
          media: expect.anything(),
        }),
      )
    })

    await handle.stop()
  })

  it("creates and replies in a child reply thread when the parent chat is configured for threaded replies", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2002n,
            date: 1_700_000_002n,
            fromId: 51n,
            message: "@inlinebot can you look at this?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 2001n,
            date: 1_700_000_001n,
            fromId: 52n,
            message: "unrelated parent room context",
          },
          {
            id: 2002n,
            date: 1_700_000_002n,
            fromId: 51n,
            message: "@inlinebot can you look at this?",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "threaded reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "88": { replyThreadMode: "thread" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          oneofKind: "createSubthread",
          createSubthread: expect.objectContaining({
            parentChatId: 88n,
            parentMessageId: 2002n,
          }),
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:88:thread:882002",
          ParentSessionKey: "agent:main:inline:group:88",
          To: "inline:88",
          OriginatingTo: "inline:882002",
          MessageThreadId: "882002",
          ThreadLabel: "Re: @inlinebot can you look at this?",
          Body: "@inlinebot can you look at this?",
          BodyForAgent: "can you look at this?",
          InboundHistory: [
            expect.objectContaining({
              body: "unrelated parent room context",
            }),
            expect.objectContaining({
              body: "@inlinebot can you look at this?",
            }),
          ],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 882002n,
          text: "threaded reply",
        }),
      )
      expect(harness.calls.sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("replyToMsgId")
    })

    await handle.stop()
  })

  it("keeps ordinary auto-mode messages in the parent chat without relying on message IDs", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 89n,
          message: {
            id: 12n,
            date: 1_700_000_012n,
            fromId: 51n,
            message: "@inlinebot answer here",
            mentioned: true,
          },
        },
      ],
      chats: {
        "89": { kind: "group", title: "Short Project Thread" },
      },
      dispatchReplyPayload: {
        text: "same chat reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "89": { replyThreadMode: "auto" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 89n,
          text: "same chat reply",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      42,
      expect.objectContaining({ oneofKind: "createSubthread" }),
    )
    expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
      expect.not.objectContaining({
        MessageThreadId: expect.any(String),
      }),
    )

    await handle.stop()
  })

  it("leaves a request for a thread to the agent in auto mode: words alone open nothing", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 89n,
          message: {
            id: 12n,
            date: 1_700_000_012n,
            fromId: 51n,
            message: "@inlinebot reply in a thread with the answer",
            mentioned: true,
          },
        },
      ],
      chats: {
        "89": { kind: "group", title: "Auto Thread Room" },
      },
      historyByChat: {
        "89": [
          {
            id: 12n,
            date: 1_700_000_012n,
            fromId: 51n,
            message: "@inlinebot reply in a thread with the answer",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "thread reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "89": { replyThreadMode: "auto" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 89n,
          text: "thread reply",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      42,
      expect.objectContaining({ oneofKind: "createSubthread" }),
    )

    await handle.stop()
  })

  it("creates a reply thread from a DM and sends the answer only in the child", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 89n, message: {
        id: 12n, date: 1_700_000_014n, fromId: 51n, message: "reply in a thread with the answer",
      } }],
      chats: { "89": { kind: "direct", title: "DM", peerUserId: 51n } },
      dispatchReplyPayload: { text: "DM thread answer" },
    })
    const handle = await harness.monitorInlineProvider({ cfg: { channels: { inline: { groups: { "89": { replyThreadMode: "on" } } } } } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: "DM thread answer" }),
    ))
    expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
      expect.objectContaining({
        SessionKey: "agent:main:inline:direct:51:thread:8912",
        ParentSessionKey: "agent:main:inline:direct:51",
        ChatType: "direct",
        From: "inline:51",
        To: "inline:89",
        OriginatingTo: "inline:8912",
        MessageThreadId: "8912",
      }),
    )
    expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    expect(harness.calls.sendMessage.mock.calls.filter(([args]) => args.chatId === 89n)).toEqual([])
    expect(harness.calls.invokeRaw.mock.calls.filter(([, args]) => args?.oneofKind === "createSubthread")).toHaveLength(1)
    await handle.stop()
  })

  it("marks parent history lines the bot already answered in a reply thread", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 88n, message: {
        id: 30n, date: 1_700_000_030n, fromId: 42n, message: "and Canada?",
      } }],
      chats: { "88": { kind: "group", title: "Room" } },
      historyByChat: {
        "88": [
          { id: 28n, date: 1_700_000_028n, fromId: 42n, message: "capital of Japan?",
            replies: { chatId: 8828n, replyCount: 1, hasUnread: false, recentReplierUserIds: [777n] } },
          { id: 29n, date: 1_700_000_029n, fromId: 42n, message: "capital of Spain?",
            replies: { chatId: 8829n, replyCount: 1, hasUnread: false, recentReplierUserIds: [42n] } },
        ],
      },
      dispatchReplyPayload: { text: "Ottawa" },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false, historyLimit: 10 } as any),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          InboundHistory: [
            expect.objectContaining({ body: "capital of Japan? [you answered this in its reply thread]" }),
            expect.objectContaining({ body: "capital of Spain?" }),
          ],
        }),
      ))
    } finally {
      await handle.stop()
    }
  })

  it("handles /approve while the run it unblocks is still going in the same chat", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let markRunActive!: () => void
    const runActive = new Promise<void>((resolve) => { markRunActive = resolve })
    const started: string[] = []
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 89n, message: { id: 40n, date: 1_700_000_040n, fromId: 51n, message: "run uname" } },
        {
          kind: "message.new",
          chatId: 89n,
          message: { id: 41n, date: 1_700_000_041n, fromId: 51n, message: "/approve abc allow-once" },
          // The approval arrives once the run is blocked on it. Sent while
          // "run uname" is still queued, /approve can start first, which
          // proves nothing about handling it during the run.
          waitFor: () => runActive,
        },
      ],
      chats: { "89": { kind: "direct", title: "DM", peerUserId: 51n } },
      dispatchReplyPayload: { text: "ok" },
      dispatchReplyBlocker: async ({ ctx }: { ctx: any }) => {
        started.push(String(ctx.Body))
        if (ctx.Body === "run uname") {
          markRunActive()
          await gate
        }
      },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(started).toEqual(["run uname", "/approve abc allow-once"]))
    } finally {
      release()
      await handle.stop()
    }
  })

  describe("ask_user questions", () => {
    const questionId = `ask_${"a1".repeat(16)}`
    const question = {
      text: "Which one?",
      presentationTextMode: "fallback",
      presentation: { blocks: [{ type: "buttons", buttons: ["Red", "Blue"].map((label) => ({
        label, action: { type: "question", questionId, optionValue: label },
      })) }] },
      channelData: { askUser: { questionId, optionValues: ["Red", "Blue"] } },
    }
    const resolveOption = vi.fn(async (_params: Record<string, unknown>) => ({ status: "answered", questionId, optionValue: "Blue" }))
    const registerChannelDelivery = vi.fn((_params: { finalize: (status: string) => Promise<void> }) => {})
    beforeEach(() => {
      resolveOption.mockClear()
      registerChannelDelivery.mockClear()
      vi.doMock("openclaw/plugin-sdk/question-gateway-runtime", () => ({
        questionGatewayRuntime: {
          resolveOption,
          registerChannelDelivery,
          readAskUserQuestionId: (payload: { channelData?: { askUser?: { questionId?: string } } }) => payload.channelData?.askUser?.questionId,
        },
      }))
    })
    afterEach(() => { vi.doUnmock("openclaw/plugin-sdk/question-gateway-runtime") })

    const ask = async (kind: "direct" | "group", extra: (asked: Promise<void>) => MonitorSetup["events"], account = {},
      sendQuestion?: () => void) => {
      const asked = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const seen: string[] = []
      const harness = await setupMonitorHarness({
        agentOutputMode: OUTPUT_FRIENDLY,
        events: [
          { kind: "message.new", chatId: 7n, message: { id: 10n, date: 1_700_000_010n, fromId: 42n, mentioned: true, message: "pick a color" } },
          ...extra(asked.promise),
        ],
        chats: { "7": { kind, title: "Colors", ...(kind === "direct" ? { peerUserId: 42n } : {}) } },
        // What the host reports for an answer the question took.
        dispatchReplyResult: { deferredToActiveRun: "steer" },
        dispatchReplyBlocker: async ({ ctx, dispatcherOptions }) => {
          const body = String((ctx as { RawBody?: string }).RawBody)
          seen.push(body)
          if (body !== "pick a color") return
          if (sendQuestion) sendQuestion()
          else await dispatcherOptions.deliver(question, { kind: "tool" })
          asked.resolve()
          await release.promise
          await dispatcherOptions.deliver({ text: "Painted it blue." }, { kind: "final" })
        },
      })
      const handle = await harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open", groupPolicy: "open", debounceMs: 0, ...account }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
      return { harness, handle, release: release.resolve, asked: asked.promise, seen }
    }
    // The first event after the question waits for it, so the press meets a run still going.
    const press = (interactionId: bigint, actorUserId: bigint) => ({
      kind: "message.action.invoke" as const, chatId: 7n, interactionId, messageId: 1n, actorUserId,
      actionId: "system:1:2", data: new TextEncoder().encode(`inlq1:${questionId}:1`),
    })
    const gateway = (asked: Promise<void>) => ({
      kind: "message.new" as const, chatId: 8n, waitFor: () => asked,
      message: { id: 1n, date: 1_700_000_011n, fromId: 777n, out: true, message: "" },
    })

    it("answers a pressed choice while the run that asked is still going, then settles the message", async () => {
      const { harness, handle, release, asked } = await ask("direct", (asked) => [gateway(asked), press(50n, 42n)])
      try {
        await asked
        const sent = harness.calls.sendMessage.mock.calls[0]![0]
        expect(sent.text).toBe("Which one?")
        expect(sent.actions.rows[0].actions.map((action: any) => [action.actionId, action.text, new TextDecoder().decode(action.action.callback.data)])).toEqual([
          ["system:1:1", "Red", `inlq1:${questionId}:0`],
          ["system:1:2", "Blue", `inlq1:${questionId}:1`],
        ])
        await waitFor(() => expect(harness.calls.answerMessageAction).toHaveBeenCalledWith({
          interactionId: 50n, ui: { kind: { oneofKind: "toast", toast: { text: "Answer submitted." } } },
        }))
        expect(resolveOption).toHaveBeenCalledWith(expect.objectContaining({
          questionId, optionIndex: 1, senderId: "42", caller: { channelId: "inline", accountId: "default", senderId: "42" },
        }))
        expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
        await registerChannelDelivery.mock.calls[0]![0].finalize("Answered: Blue")
        expect(harness.calls.invokeRaw).toHaveBeenCalledWith(8, { oneofKind: "editMessage", editMessage: expect.objectContaining({
          messageId: 1n, text: "Which one?\n\nAnswered: Blue", actions: { rows: [] },
        }) })
        release()
        await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2))
        const final = harness.calls.sendMessage.mock.calls[1]![0]
        expect(final.text).toBe("Painted it blue.")
        expect(final.actions).toBeUndefined()
      } finally { release(); await handle.stop() }
    })

    it("refuses a press from someone who may not talk to the agent", async () => {
      const { harness, handle, release } = await ask("group", (asked) => [gateway(asked), press(51n, 99n)], {
        groupPolicy: "allowlist", groupAllowFrom: ["42"],
      })
      try {
        await waitFor(() => expect(harness.calls.answerMessageAction).toHaveBeenCalledWith({ interactionId: 51n }))
        expect(resolveOption).not.toHaveBeenCalled()
      } finally { release(); await handle.stop() }
    })

    const typedAnswer = (asked: Promise<void>) => [{
      kind: "message.new" as const, chatId: 7n, waitFor: () => asked,
      message: { id: 11n, date: 1_700_000_012n, fromId: 42n, message: "green, actually" },
    }]

    it("lets the person who was asked type the answer while the run waits, and counts it as finished", async () => {
      const { harness, handle, release, seen } = await ask("direct", typedAnswer)
      try {
        await waitFor(() => expect(seen).toEqual(["pick a color", "green, actually"]))
        release()
        await handle.done
        const inbox = await InlineInboundInbox.open(harness.stateDir, {
          baseUrl: "https://api.inline.chat", accountId: "default", botUserId: 777n,
        })
        // An answer left unfinished here would be reported as unconfirmed at the next start.
        expect(inbox.state("message:7:11:1700000012")).toBe("completed")
      } finally { release(); await handle.stop() }
    })

    it("takes a typed answer to a question that was sent outside the turn's own replies", async () => {
      const { handle, release, seen } = await ask("direct", typedAnswer, {}, () => { noteInlineQuestionAsked({ accountId: "default", chatId: 7n }) })
      try {
        await waitFor(() => expect(seen).toEqual(["pick a color", "green, actually"]))
      } finally { release(); await handle.stop() }
    })
  })

  it("applies a thread mode changed in chat to the next message without a restart", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const message = (id: bigint, text: string) => ({
      kind: "message.new" as const,
      chatId: 89n,
      message: { id, date: 1_700_000_000n + id, fromId: 51n, message: text, out: false },
      seq: Number(id),
      date: 1_700_000_000n + id,
    })
    const harness = await setupMonitorHarness({
      eventClient: {
        async *events() {
          yield message(20n, "before the switch")
          await gate
          yield message(21n, "after the switch")
        },
        async consumeEvents(handle: (event: unknown) => Promise<void>) {
          for await (const event of this.events()) await handle(event)
        },
        async close() {},
      },
      events: [],
      chats: { "89": { kind: "direct", title: "DM", peerUserId: 51n } },
      dispatchReplyPayload: { text: "answer" },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      const createdThreads = () =>
        harness.calls.invokeRaw.mock.calls.filter(([, args]) => args?.oneofKind === "createSubthread")
      expect(createdThreads()).toHaveLength(0)
      // The host keeps serving its old snapshot after an `afterWrite: none` write.
      const { getInlineRuntime } = await import("../runtime")
      const hostSnapshot = (getInlineRuntime().config as any).current()
      const { mutateInlineLiveConfig } = await import("./live-config")
      await mutateInlineLiveConfig({
        current: () => hostSnapshot,
        mutateConfigFile: async ({ mutate }) => {
          const draft = structuredClone(hostSnapshot)
          mutate(draft)
          return { nextConfig: draft }
        },
      }, (draft: any) => {
        draft.channels = { inline: { groups: { "89": { replyThreadMode: "on" } } } }
      })
      expect((getInlineRuntime().config as any).current()).toBe(hostSnapshot)
      release()
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2))
      expect(createdThreads()).toHaveLength(1)
    } finally {
      release()
      await handle.stop()
    }
  })

  it("honors a DM-specific reply-thread mode override", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 89n, message: {
        id: 12n, date: 1_700_000_014n, fromId: 51n, message: "please help with this",
      } }],
      chats: { "89": { kind: "direct", title: "DM", peerUserId: 51n } },
      dispatchReplyPayload: { text: "DM configured thread answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { channels: { inline: { groups: { "89": { replyThreadMode: "thread" } } } } } as any,
      account: buildAccount({ dmPolicy: "open", replyThreadMode: "main" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: "DM configured thread answer" }),
    ))
    expect(harness.calls.invokeRaw.mock.calls.filter(([, args]) =>
      args?.oneofKind === "createSubthread")).toHaveLength(1)
    expect(harness.calls.sendMessage.mock.calls.filter(([args]) =>
      args.chatId === 89n && args.text === "DM configured thread answer")).toEqual([])
    await handle.stop()
  })

  it("keeps a DM reply-thread follow-up in the direct session without requiring a mention", async () => {
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 89n, message: {
          id: 12n, date: 1_700_000_014n, fromId: 51n, message: "reply in a thread with the answer",
        } },
        { kind: "message.new", chatId: 8912n, message: {
          id: 1n, date: 1_700_000_015n, fromId: 51n, message: "one more thing",
        } },
      ],
      chats: {
        "89": { kind: "direct", title: "DM", peerUserId: 51n },
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
      historyByChat: {
        "89": [{ id: 12n, date: 1_700_000_014n, fromId: 51n, message: "reply in a thread with the answer" }],
      },
      dispatchReplyPayload: { text: "DM child answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { channels: { inline: { groups: { "89": { replyThreadMode: "on" } } } } } as any,
      account: buildAccount({ dmPolicy: "open", groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2))
    const contexts = harness.calls.finalizeInboundContext.mock.calls.map(([ctx]) => ctx)
    expect(contexts).toHaveLength(2)
    for (const context of contexts) {
      expect(context).toMatchObject({
        SessionKey: "agent:main:inline:direct:51:thread:8912",
        ParentSessionKey: "agent:main:inline:direct:51",
        ChatType: "direct",
        From: "inline:51",
        To: "inline:89",
        OriginatingTo: "inline:8912",
        MessageThreadId: "8912",
      })
      expect(context).not.toHaveProperty("GroupSubject")
      expect(context).not.toHaveProperty("WasMentioned")
    }
    expect(harness.calls.sendMessage.mock.calls.filter(([args]) => args.chatId === 89n)).toEqual([])
    expect(harness.calls.sendMessage.mock.calls.filter(([args]) => args.chatId === 8912n)).toHaveLength(2)
    expect(harness.calls.recordInboundSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:inline:direct:51:thread:8912",
        updateLastRoute: expect.objectContaining({
          sessionKey: "agent:main:inline:direct:51",
          to: "inline:89",
          threadId: "8912",
        }),
      }),
    )
    await handle.stop()
  })

  it("applies DM policy to a reply-thread child instead of group policy", async () => {
    const logInfo = vi.fn()
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 2n, date: 1_700_000_016n, fromId: 51n, message: "should remain blocked",
      } }],
      chats: {
        "89": { kind: "direct", title: "DM", peerUserId: 51n },
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "disabled", groupPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: logInfo, warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(logInfo).toHaveBeenCalledWith(
      expect.stringContaining("dmPolicy=disabled"),
    ))
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    await handle.stop()
  })

  it("honors a zero parent-history limit for a DM reply child", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 2n, date: 1_700_000_016n, fromId: 51n, message: "continue here",
      } }],
      chats: {
        "89": { kind: "direct", peerUserId: 51n },
        "8912": { kind: "group", parentChatId: 89n, parentMessageId: 12n },
      },
      historyByChat: { "89": [{ id: 11n, date: 1_700_000_010n, fromId: 51n, message: "private parent history" }] },
      dispatchReplyPayload: { text: "child answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { channels: { inline: { groups: { "89": { replyThreadParentHistoryLimit: 0 } } } } } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitForMockPromise(harness.calls.dispatchReply)
    const ctx = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
    expect(ctx.ChatType).toBe("direct")
    expect(JSON.stringify(ctx)).not.toContain("private parent history")
    expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 8912n }))
    await handle.stop()
  })

  it("fails closed when a reply-thread child's parent kind cannot be resolved", async () => {
    const runtimeError = vi.fn()
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 2n, date: 1_700_000_016n, fromId: 51n, message: "do not guess my policy",
      } }],
      chats: {
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
      getChatErrors: { "89": "parent unavailable" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "disabled", groupPolicy: "open" }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(
      expect.stringContaining("reply-thread parent metadata is unavailable"),
    ))
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    await handle.stop()
  })

  it("retains an inbound request through unavailable chat metadata and retries without a new event", async () => {
    const runtimeError = vi.fn()
    const getChatErrors: Record<string, string> = { "8912": "metadata unavailable" }
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 2n, date: 1_700_000_016n, fromId: 51n, message: "do not guess my policy",
      } }],
      chats: { "8912": { kind: "direct", title: "Alice", peerUserId: 51n } },
      getChatErrors,
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", groupPolicy: "open" }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(
      expect.stringContaining("saved input dispatch failed: Error: metadata unavailable"),
    ))
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    const inbox = await InlineInboundInbox.open(harness.stateDir, {
      baseUrl: "https://api.inline.chat", accountId: "default", botUserId: 777n,
    })
    expect(inbox.entries().map((entry) => entry.state)).toEqual(["pending"])
    delete getChatErrors["8912"]
    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    await handle.stop()
  })

  it("shows typing and presence only in an existing DM reply-thread child", async () => {
    const harness = await setupMonitorHarness({
      dispatchTypingLifecycle: true,
      events: [{ kind: "message.new", chatId: 8912n, message: {
        id: 3n, date: 1_700_000_017n, fromId: 51n, message: "continue here",
      } }],
      chats: {
        "89": { kind: "direct", title: "DM", peerUserId: 51n },
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
      dispatchReplyPayload: { text: "still in the child" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: "still in the child" }),
    ))
    await waitFor(() => expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 8912n, typing: false }))
    const typingCalls = harness.calls.sendTyping.mock.calls.map(([args]) => args)
    expect(typingCalls).toContainEqual({ chatId: 8912n, typing: true })
    expect(typingCalls).toContainEqual({ chatId: 8912n, typing: false })
    expect(typingCalls.some((args) => args.chatId === 89n)).toBe(false)
    const presenceChats = harness.calls.invokeRaw.mock.calls
      .filter(([, input]) => input?.oneofKind === "setBotPresenceState")
      .map(([, input]) => input.setBotPresenceState.peerId.type.chat.chatId)
    expect(presenceChats.length).toBeGreaterThan(0)
    expect(new Set(presenceChats)).toEqual(new Set([8912n]))
    await handle.stop()
  })

  it.each(["none", "reply", "thread-reply", "send"])("adopts tool-created thread for typing and distinct final output (tool=%s)", async (tool) => {
    const toolReply = tool !== "none"
    const cfg = { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } }
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      me: { userId: 777n, username: "inlinebot" },
      events: [{ kind: "message.new", chatId: 89n, message: {
        id: 12n, date: 1_700_000_014n, fromId: 51n, message: "@inlinebot investigate this", mentioned: true,
      } }],
      chats: { "89": { kind: "group", title: "Parent" } },
      dispatchTypingLifecycle: true,
      dispatchReplyBlocker: async ({ ctx, dispatcherOptions, replyOptions }) => {
        await dispatcherOptions.onReplyStart?.()
        await replyOptions.onPartialReply?.({ text: "Before thread creation" })
        await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ chatId: 89n, text: "Before thread creation" }),
        ))
        const { inlineMessageActions } = await import("./actions")
        const source = ctx as { SessionKey: string }
        const context = { currentChannelId: "89", currentMessageId: "12" }
        await inlineMessageActions.handleAction?.({ channel: "inline", action: "thread-create", cfg,
          sessionKey: source.SessionKey, accountId: "default", toolContext: context,
          params: { to: "89", threadName: "Investigation" },
        } as any)
        // A repeated stale-parent call in this same handoff reuses the exact
        // adopted child without disabling explicit nested thread creation.
        await inlineMessageActions.handleAction?.({ channel: "inline", action: "thread-create", cfg,
          sessionKey: source.SessionKey, accountId: "default", toolContext: context,
          params: { to: "89", threadName: "Investigation" },
        } as any)
        if (toolReply) {
          await inlineMessageActions.handleAction?.({ channel: "inline", action: tool, cfg,
            sessionKey: source.SessionKey, accountId: "default", toolContext: context,
            params: { to: "89", message: "Tool answer", ...(tool === "reply" ? { messageId: "12" } : {}) },
          } as any)
        }
      },
      dispatchReplyPayload: { text: "Automatic final", replyToId: "12" },
    })
    const handle = await harness.monitorInlineProvider({ cfg: cfg as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, streaming: "partial" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: toolReply ? "Tool answer" : "Automatic final" }),
    ))
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 8912n, text: "Automatic final" }),
    ))
    await waitFor(() => expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 8912n, typing: false }))
    const childSends = harness.calls.sendMessage.mock.calls.filter(([args]) => args.chatId === 8912n)
    expect(childSends).toHaveLength(toolReply ? 2 : 1)
    expect(childSends.every(([args]) => args.replyToMsgId == null)).toBe(true)
    expect(harness.calls.sendMessage.mock.calls.filter(([args]) => args.chatId === 89n &&
      ["Tool answer", "Automatic final"].includes(args.text))).toEqual([])
    const typing = harness.calls.sendTyping.mock.calls.map(([args]) => args)
    const childStart = typing.findIndex((args) => args.chatId === 8912n && args.typing)
    expect(childStart).toBeGreaterThan(-1)
    expect(typing.slice(childStart)).not.toContainEqual({ chatId: 89n, typing: true })
    expect(harness.calls.invokeRaw.mock.calls.filter(([, args]) => args?.oneofKind === "createSubthread")).toHaveLength(1)
    await handle.stop()
  })

  it.each(["other-target", "reply-anchor", "controls", "failed-send"])(
    "does not suppress a final using insufficient tool evidence (%s)", async (variant) => {
      const cfg = { channels: { inline: { token: "token", baseUrl: "https://api.inline.chat" } } }
      const harness = await setupMonitorHarness({
        events: [{ kind: "message.new", chatId: 8912n, message: {
          id: 2n, date: 1_700_000_014n, fromId: 51n, message: "continue", mentioned: true,
        } }],
        chats: { "89": { kind: "direct", peerUserId: 51n },
          "8912": { kind: "group", parentChatId: 89n, parentMessageId: 12n } },
        ...(variant === "failed-send" ? { sendMessageErrors: [new Error("send failed")] } : {}),
        dispatchReplyBlocker: async ({ ctx }) => {
          const { inlineMessageActions } = await import("./actions")
          const result = inlineMessageActions.handleAction?.({ channel: "inline", action: "send", cfg,
            sessionKey: (ctx as any).SessionKey, accountId: "default",
            toolContext: { currentChannelId: "8912", currentThreadTs: "8912", currentMessageId: "2" },
            params: { to: variant === "other-target" ? "99" : "8912", message: "Same text",
              ...(variant === "reply-anchor" ? { replyToId: "1" } : {}) },
          } as any)
          if (variant === "failed-send") await expect(result).rejects.toThrow("send failed")
          else await result
        },
        dispatchReplyPayload: { text: "Same text",
          ...(variant === "controls" ? { channelData: { inline: { buttons: [[{ text: "Next", callback_data: "next" }]] } } } : {}) },
        payloadInfoKinds: ["final"],
      })
      const handle = await harness.monitorInlineProvider({ cfg: cfg as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
      await waitForMockPromise(harness.calls.dispatchReply)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage.mock.calls[1]?.[0]).toMatchObject({ chatId: 8912n, text: "Same text" })
      await handle.stop()
    },
  )

  it("keeps auto mode in the parent chat when the message says not to thread", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 93n,
          message: {
            id: 130n,
            date: 1_700_000_013n,
            fromId: 51n,
            message: "@inlinebot don't reply in a thread, answer here",
            mentioned: true,
          },
        },
      ],
      chats: {
        "93": { kind: "group", title: "Auto Parent Room" },
      },
      dispatchReplyPayload: {
        text: "parent reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "93": { replyThreadMode: "auto" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 93n,
          text: "parent reply",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      42,
      expect.objectContaining({ oneofKind: "createSubthread" }),
    )
    expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
      expect.not.objectContaining({
        MessageThreadId: expect.any(String),
      }),
    )

    await handle.stop()
  })

  it("creates a new reply thread for a new parent-chat message even when an older active route exists", async () => {
    const register = vi.fn(async () => {})
    const now = Date.now()
    const lookup = vi.fn(async (key: string) => {
      if (!key.includes(":agent:main")) return undefined
      return {
        accountId: "default",
        parentChatId: "88",
        parentMessageId: "2000",
        threadId: "8800",
        threadLabel: "Stable project thread",
        createdAt: now,
        updatedAt: now,
        agentId: "main",
      }
    })
    const openKeyedStore = vi.fn(() => ({ register, lookup }))
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      openKeyedStore,
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2003n,
            date: 1_700_000_003n,
            fromId: 51n,
            message: "@inlinebot continue the long work",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 2000n,
            date: 1_700_000_000n,
            fromId: 51n,
            message: "@inlinebot start the long work",
          },
          {
            id: 2003n,
            date: 1_700_000_003n,
            fromId: 51n,
            message: "@inlinebot continue the long work",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "new thread reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "88": { replyThreadMode: "thread" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          oneofKind: "createSubthread",
          createSubthread: expect.objectContaining({
            parentChatId: 88n,
            parentMessageId: 2003n,
          }),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 882003n,
          text: "new thread reply",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:88:thread:882003",
          ParentSessionKey: "agent:main:inline:group:88",
          MessageThreadId: "882003",
          ThreadLabel: "Re: @inlinebot continue the long work",
        }),
      )
    })
    expect(lookup).toHaveBeenCalled()

    await handle.stop()
  })

  it("treats thread mode as unconditional and ignores the legacy message-id threshold", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 90n,
          message: {
            id: 8n,
            date: 1_700_000_013n,
            fromId: 51n,
            message: "@inlinebot ordinary update",
            mentioned: true,
          },
        },
      ],
      chats: {
        "90": { kind: "group", title: "Short Thread Override" },
      },
      dispatchReplyPayload: {
        text: "child reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "90": {
                replyThreadMode: "thread",
                replyThreadAutoCreateMinMessages: 9999,
              },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          oneofKind: "createSubthread",
          createSubthread: expect.objectContaining({
            parentChatId: 90n,
            parentMessageId: 8n,
          }),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 908n,
          text: "child reply",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:90:thread:908",
          ParentSessionKey: "agent:main:inline:group:90",
          MessageThreadId: "908",
        }),
      )
    })

    await handle.stop()
  })

  it("ignores a bot-wide On: a chat only threads when set per chat", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 92n,
          message: {
            id: 80n,
            date: 1_700_000_015n,
            fromId: 51n,
            message: "@inlinebot use the top level thread config",
            mentioned: true,
          },
        },
      ],
      chats: {
        "92": { kind: "group", title: "Top Level Thread Defaults" },
      },
      dispatchReplyPayload: {
        text: "top level child reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            replyThreadMode: "thread",
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 92n,
          text: "top level child reply",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      42,
      expect.objectContaining({ oneofKind: "createSubthread" }),
    )

    await handle.stop()
  })

  it("stops parent typing before dispatch and sends subsequent activity only to the child", async () => {
    const harness = await setupMonitorHarness({
      dispatchTypingLifecycle: true,
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 91n,
          message: {
            id: 9n,
            date: 1_700_000_014n,
            fromId: 51n,
            message: "@inlinebot answer in a child thread",
            mentioned: true,
          },
        },
      ],
      chats: {
        "91": { kind: "group", title: "Typing Target Room" },
      },
      dispatchReplyPayload: {
        text: "child reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "91": {
                replyThreadMode: "thread",
                replyThreadAutoCreateMinMessages: 0,
              },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          oneofKind: "createSubthread",
          createSubthread: expect.objectContaining({
            parentChatId: 91n,
            parentMessageId: 9n,
          }),
        }),
      )
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 91n, typing: true })
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 91n, typing: false })
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 919n, typing: true })
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 919n, typing: false })
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        SET_BOT_PRESENCE_STATE,
        expect.objectContaining({
          oneofKind: "setBotPresenceState",
          setBotPresenceState: expect.objectContaining({
            peerId: expect.objectContaining({
              type: expect.objectContaining({
                oneofKind: "chat",
                chat: { chatId: 91n },
              }),
            }),
            state: { kind: BOT_PRESENCE_IDLE },
          }),
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        SET_BOT_PRESENCE_STATE,
        expect.objectContaining({
          oneofKind: "setBotPresenceState",
          setBotPresenceState: expect.objectContaining({
            peerId: expect.objectContaining({
              type: expect.objectContaining({
                oneofKind: "chat",
                chat: { chatId: 919n },
              }),
            }),
            state: { kind: BOT_PRESENCE_RUNNING },
          }),
        }),
      )
      expect(harness.calls.recordInboundSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:91:thread:919",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 919n,
          text: "child reply",
        }),
      )
    })

    expect(harness.calls.sendTyping.mock.calls.filter(([args]) => args.chatId === 91n)).toEqual([
      [{ chatId: 91n, typing: true }],
      [{ chatId: 91n, typing: false }],
    ])
    expect(harness.calls.sendTyping.mock.invocationCallOrder[1]).toBeLessThan(
      harness.calls.dispatchReply.mock.invocationCallOrder[0]!,
    )
    const parentPresenceCalls = harness.calls.invokeRaw.mock.calls.filter(
      ([method, input]) => method === SET_BOT_PRESENCE_STATE &&
        input.setBotPresenceState.peerId.type.chat.chatId === 91n,
    )
    expect(parentPresenceCalls.map(([, input]) => input.setBotPresenceState.state.kind))
      .toEqual([BOT_PRESENCE_RUNNING, BOT_PRESENCE_IDLE])

    const childPresenceCalls = harness.calls.invokeRaw.mock.calls.filter(
      ([method, input]) =>
        method === SET_BOT_PRESENCE_STATE &&
        input?.oneofKind === "setBotPresenceState" &&
        input.setBotPresenceState?.peerId?.type?.oneofKind === "chat" &&
        input.setBotPresenceState.peerId.type.chat?.chatId === 919n,
    )
    expect(childPresenceCalls).not.toEqual(
      expect.arrayContaining([
        [
          SET_BOT_PRESENCE_STATE,
          expect.objectContaining({
            setBotPresenceState: expect.objectContaining({
              state: { kind: BOT_PRESENCE_JUMPING },
            }),
          }),
        ],
      ]),
    )

    await handle.stop()
  })

  it("serializes an in-flight parent typing start before handing activity to a tool-created child", async () => {
    let releaseParentStart!: () => void
    const parentStartGate = new Promise<void>((resolve) => { releaseParentStart = resolve })
    const cfg = {
      channels: {
        inline: {
          token: "token",
          baseUrl: "https://api.inline.chat",
          groups: { "91": { replyThreadMode: "main" } },
        },
      },
    }
    const harness = await setupMonitorHarness({
      sendTyping: async ({ chatId, typing }) => {
        if (chatId === 91n && typing) await parentStartGate
      },
      events: [{ kind: "message.new", chatId: 91n, message: {
        id: 9n,
        date: 1_700_000_014n,
        fromId: 51n,
        message: "@inlinebot investigate this",
        mentioned: true,
      } }],
      chats: { "91": { kind: "group", title: "Typing Race Room" } },
      dispatchReplyBlocker: async ({ ctx, dispatcherOptions }) => {
        const parentStart = dispatcherOptions.onReplyStart?.()
        await waitFor(() => expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 91n, typing: true }))
        const { inlineMessageActions } = await import("./actions")
        const source = ctx as { SessionKey: string }
        const create = inlineMessageActions.handleAction?.({
          channel: "inline",
          action: "thread-create",
          cfg,
          sessionKey: source.SessionKey,
          accountId: "default",
          toolContext: { currentChannelId: "91", currentMessageId: "9" },
          params: { to: "91", threadName: "Investigation" },
        } as any)
        await Promise.resolve()
        expect(harness.calls.sendTyping).not.toHaveBeenCalledWith({ chatId: 91n, typing: false })
        releaseParentStart()
        await parentStart
        await create
      },
      dispatchReplyPayload: { text: "child answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: cfg as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 919n, text: "child answer" }),
    ))
    const typing = harness.calls.sendTyping.mock.calls.map(([args]) => args)
    const parentStartIndex = typing.findIndex((args) => args.chatId === 91n && args.typing)
    const parentStopIndex = typing.findIndex((args) => args.chatId === 91n && !args.typing)
    const childStartIndex = typing.findIndex((args) => args.chatId === 919n && args.typing)
    expect(parentStartIndex).toBeGreaterThanOrEqual(0)
    expect(parentStopIndex).toBeGreaterThan(parentStartIndex)
    expect(childStartIndex).toBeGreaterThan(parentStopIndex)
    expect(typing.slice(parentStopIndex + 1)).not.toContainEqual({ chatId: 91n, typing: true })
    await handle.stop()
  })

  it("defers cleanup during handoff and balances child activity after dispatch", async () => {
    let releaseParentStop!: () => void
    const parentStopGate = new Promise<void>((resolve) => { releaseParentStop = resolve })
    const cfg = {
      channels: {
        inline: {
          token: "token",
          baseUrl: "https://api.inline.chat",
          groups: { "91": { replyThreadMode: "main" } },
        },
      },
    }
    const harness = await setupMonitorHarness({
      sendTyping: async ({ chatId, typing }) => {
        if (chatId === 91n && !typing) await parentStopGate
      },
      events: [{ kind: "message.new", chatId: 91n, message: {
        id: 9n,
        date: 1_700_000_014n,
        fromId: 51n,
        message: "@inlinebot investigate this",
        mentioned: true,
      } }],
      chats: { "91": { kind: "group", title: "Cleanup Race Room" } },
      dispatchReplyBlocker: async ({ ctx, dispatcherOptions }) => {
        await dispatcherOptions.onReplyStart?.()
        const { inlineMessageActions } = await import("./actions")
        const source = ctx as { SessionKey: string }
        const create = inlineMessageActions.handleAction?.({
          channel: "inline",
          action: "thread-create",
          cfg,
          sessionKey: source.SessionKey,
          accountId: "default",
          toolContext: { currentChannelId: "91", currentMessageId: "9" },
          params: { to: "91", threadName: "Investigation" },
        } as any)
        await waitFor(() => expect(harness.calls.sendTyping)
          .toHaveBeenCalledWith({ chatId: 91n, typing: false }))
        dispatcherOptions.onCleanup?.()
        releaseParentStop()
        await create
      },
      dispatchReplyPayload: { text: "child answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: cfg as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 919n, text: "child answer" }),
    ))
    await waitFor(() => expect(harness.calls.sendTyping)
      .toHaveBeenCalledWith({ chatId: 919n, typing: false }))

    const typing = harness.calls.sendTyping.mock.calls.map(([args]) => args)
    const parentStopIndex = typing.findIndex((args) => args.chatId === 91n && !args.typing)
    const childStartIndex = typing.findIndex((args) => args.chatId === 919n && args.typing)
    const childStopIndex = typing.findIndex(
      (args, index) => index > childStartIndex && args.chatId === 919n && !args.typing,
    )
    expect(childStartIndex).toBeGreaterThan(parentStopIndex)
    expect(childStopIndex).toBeGreaterThan(childStartIndex)
    expect(typing.slice(parentStopIndex + 1)).not.toContainEqual({ chatId: 91n, typing: true })

    const childPresenceKinds = harness.calls.invokeRaw.mock.calls
      .filter(([method, input]) =>
        method === SET_BOT_PRESENCE_STATE &&
        input?.setBotPresenceState?.peerId?.type?.chat?.chatId === 919n)
      .map(([, input]) => input.setBotPresenceState.state.kind)
    expect(childPresenceKinds).toContain(BOT_PRESENCE_RUNNING)
    expect(childPresenceKinds.at(-1)).toBe(BOT_PRESENCE_IDLE)
    await handle.stop()
  })

  it("lets reply payload channelData set bot presence comment", async () => {
    const harness = await setupMonitorHarness({
      dispatchTypingLifecycle: true,
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "how are you feeling?",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      dispatchReplyPayload: {
        text: "I'm focused.",
        channelData: {
          inline: {
            botPresence: {
              kind: "review",
              comment: "Thinking it over",
            },
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        SET_BOT_PRESENCE_STATE,
        expect.objectContaining({
          oneofKind: "setBotPresenceState",
          setBotPresenceState: expect.objectContaining({
            peerId: expect.objectContaining({
              type: expect.objectContaining({
                oneofKind: "chat",
                chat: { chatId: 7n },
              }),
            }),
            state: { kind: BOT_PRESENCE_REVIEW, comment: "Thinking it over" },
          }),
        }),
      )
    })
    await Promise.resolve()

    const presenceCalls = harness.calls.invokeRaw.mock.calls.filter(
      ([method]) => method === SET_BOT_PRESENCE_STATE,
    )
    expect(presenceCalls).not.toEqual(
      expect.arrayContaining([
        [
          SET_BOT_PRESENCE_STATE,
          expect.objectContaining({
            setBotPresenceState: expect.objectContaining({
              state: { kind: BOT_PRESENCE_JUMPING },
            }),
          }),
        ],
      ]),
    )
    expect(presenceCalls).not.toEqual(
      expect.arrayContaining([
        [
          SET_BOT_PRESENCE_STATE,
          expect.objectContaining({
            setBotPresenceState: expect.objectContaining({
              state: { kind: BOT_PRESENCE_IDLE },
            }),
          }),
        ],
      ]),
    )

    await handle.stop()
  })

  it("lets reply payload channelData set emoji-only bot presence comment", async () => {
    const emojiComment = "\u{1F44B}\u{1F4A1}"
    const harness = await setupMonitorHarness({
      dispatchTypingLifecycle: true,
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "say hi",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
      dispatchReplyPayload: {
        text: "Hi.",
        channelData: {
          inline: {
            botPresence: {
              kind: "waving",
              comment: emojiComment,
            },
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        SET_BOT_PRESENCE_STATE,
        expect.objectContaining({
          oneofKind: "setBotPresenceState",
          setBotPresenceState: expect.objectContaining({
            peerId: expect.objectContaining({
              type: expect.objectContaining({
                oneofKind: "chat",
                chat: { chatId: 7n },
              }),
            }),
            state: { kind: BOT_PRESENCE_WAVING, comment: emojiComment },
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("keeps child delivery when parent creation typing fails", async () => {
    const runtimeError = vi.fn()
    const harness = await setupMonitorHarness({
      dispatchTypingLifecycle: true,
      sendTyping: async ({ chatId }) => {
        if (chatId === 94n) {
          throw new Error("parent typing unavailable")
        }
      },
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 94n,
          message: {
            id: 10n,
            date: 1_700_000_014n,
            fromId: 51n,
            message: "@inlinebot answer despite parent typing failure",
            mentioned: true,
          },
        },
      ],
      chats: {
        "94": { kind: "group", title: "Parent Typing Failure Room" },
      },
      dispatchReplyPayload: {
        text: "child reply after parent typing failure",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "94": {
                replyThreadMode: "thread",
                replyThreadAutoCreateMinMessages: 0,
              },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 9410n, typing: true })
      expect(harness.calls.sendTyping).toHaveBeenCalledWith({ chatId: 9410n, typing: false })
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 9410n,
          text: "child reply after parent typing failure",
        }),
      )
    })
    expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("inline parent reply-thread typing failed"))
    expect(runtimeError).not.toHaveBeenCalledWith(expect.stringContaining("inline typing start failed for chat 94"))
    expect(runtimeError).not.toHaveBeenCalledWith(expect.stringMatching(/^inline typing start failed: /))

    await handle.stop()
  })

  it("reports creation failure without dispatching an answer to the parent", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      createSubthreadError: "boom",
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2003n,
            date: 1_700_000_003n,
            fromId: 51n,
            message: "@inlinebot thread this",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "parent fallback reply",
      },
    })

    const runtime = { log: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "88": { replyThreadMode: "thread" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("inline create reply thread failed"))
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "I couldn't confirm the reply thread, so I haven't sent the answer. Please check the thread or try again.",
          replyToMsgId: 2003n,
        }),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
    expect(harness.calls.sendTyping).toHaveBeenLastCalledWith({ chatId: 88n, typing: false })

    await handle.stop()
  })

  it("keeps parent-chat replies in the parent chat when that group overrides threaded defaults with main mode", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2004n,
            date: 1_700_000_004n,
            fromId: 51n,
            message: "@inlinebot answer here",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "main parent reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "88": { replyThreadMode: "main" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, replyThreadMode: "thread" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "main parent reply",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      42,
      expect.objectContaining({ oneofKind: "createSubthread" }),
    )
    expect(harness.calls.sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("replyToMsgId")

    await handle.stop()
  })

  it("keeps explicit reply-thread inbound messages in the thread even when the parent chat is main mode", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7100n,
          message: {
            id: 61002n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "please answer in main",
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      historyByChat: {
        "7000": [{ id: 5000n, date: 1_700_000_002n, fromId: 41n, message: "Parent thread anchor" }],
        "7100": [{ id: 61002n, date: 1_700_000_010n, fromId: 42n, message: "please answer in main" }],
      },
      dispatchReplyPayload: {
        text: "main reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "7000": { replyThreadMode: "main" },
            },
          },
        },
      } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          To: "inline:7000",
          OriginatingTo: "inline:7100",
          GroupSubject: "Deploy Room",
          Body: "please answer in main",
          BodyForAgent: "please answer in main",
        }),
      )
      const ctx = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      expect(ctx).toEqual(
        expect.objectContaining({
          SessionKey: "agent:main:inline:group:7000:thread:7100",
          ParentSessionKey: "agent:main:inline:group:7000",
          MessageThreadId: "7100",
          ThreadLabel: "Re: deploy plan",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7100n,
          text: "main reply",
        }),
      )
    })

    await handle.stop()
  })

  it("falls back to current non-threaded behavior when reply-thread metadata is unavailable", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7200n,
          message: {
            id: 62002n,
            date: 1_700_000_020n,
            fromId: 42n,
            message: "reply thread metadata missing",
          },
        },
      ],
      chats: {
        "7200": { kind: "group", title: "Unknown Child Chat" },
      },
      historyByChat: {
        "7200": [
          {
            id: 62001n,
            date: 1_700_000_019n,
            fromId: 51n,
            message: "normal child chat context",
          },
          {
            id: 62002n,
            date: 1_700_000_020n,
            fromId: 42n,
            message: "reply thread metadata missing",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "fallback reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false, replyThreads: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.resolveAgentRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          peer: { kind: "group", id: "7200" },
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          To: "inline:7200",
        }),
      )
      expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]).not.toHaveProperty("MessageThreadId")
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7200n,
          text: "fallback reply",
        }),
      )
    })

    await handle.stop()
  })

  it("handles message action callbacks by answering immediately and editing the target message", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 22n,
          messageId: 1001n,
          actorUserId: 42n,
          actionId: "agent:1:1",
          data: new Uint8Array([123, 34, 107, 34, 58, 49, 125]), // {"k":1}
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1001n, date: 1_700_000_000n, fromId: 777n, message: "original" }],
      },
      dispatchReplyPayload: {
        text: "received",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerMessageAction).toHaveBeenCalledTimes(1)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1001n,
            text: "received",
            parseMarkdown: true,
            actions: { rows: [] },
          }),
        }),
      )
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
      expect(harness.calls.answerMessageAction).toHaveBeenCalledWith(
        expect.objectContaining({
          interactionId: 22n,
        }),
      )
      expect(harness.calls.answerMessageAction.mock.calls[0]?.[0]).not.toHaveProperty("ui")
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          MessageActionInteractionId: "22",
          MessageActionId: "agent:1:1",
          MessageActionDataBase64: "eyJrIjoxfQ==",
          Body: "Inline action button pressed on message #1001 by Alice.",
          BodyForAgent: "Inline action button pressed on message #1001 by Alice.",
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              label: "Inline action button press",
              source: "inline",
              type: "message_action",
              payload: {
                event_kind: "message.action.invoke",
                actor_user_id: "42",
                chat_id: "7",
                target_message_id: "1001",
                interaction_id: "22",
                action_id: "agent:1:1",
                callback_data_base64: "eyJrIjoxfQ==",
                callback_data_utf8: '{"k":1}',
              },
            }),
          ]),
        }),
      )
      const ctx = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      expect(ctx?.Body).not.toContain("data_base64")
      expect(ctx?.BodyForAgent).not.toContain("{")
    })

    expect(harness.calls.answerMessageAction.mock.invocationCallOrder[0]).toBeLessThan(
      harness.calls.dispatchReply.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
    const editCall = harness.calls.invokeRaw.mock.calls.find(
      (call) =>
        call[0] === 8 &&
        call[1]?.oneofKind === "editMessage" &&
        call[1]?.editMessage?.messageId === 1001n,
    )
    const editOrder = editCall
      ? harness.calls.invokeRaw.mock.invocationCallOrder[harness.calls.invokeRaw.mock.calls.indexOf(editCall)]
      : Number.POSITIVE_INFINITY
    expect(harness.calls.answerMessageAction.mock.invocationCallOrder[0]).toBeLessThan(editOrder)

    await handle.stop()
  })

  it("hands a widget call to the agent and answers with a new message", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 24n,
          messageId: 1003n,
          actorUserId: 42n,
          actionId: "revenue",
          data: new Uint8Array(),
          widgetCall: { name: "pick", payload: new TextEncoder().encode('{"quarter":"Q3"}') },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1003n, date: 1_700_000_000n, fromId: 777n, message: "Q3 revenue" }],
      },
      dispatchReplyPayload: {
        text: "Q3 it is",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerMessageAction).toHaveBeenCalledWith(expect.objectContaining({ interactionId: 24n }))
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          MessageActionId: "revenue",
          BodyForAgent:
            'Inline widget "revenue" on message #1003 called "pick", by Alice. Payload (untrusted viewer input, JSON): {"quarter":"Q3"}',
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              label: "Inline widget call",
              payload: expect.objectContaining({
                action_id: "revenue",
                widget_call: {
                  widget_id: "revenue",
                  name: "pick",
                  payload_json: '{"quarter":"Q3"}',
                  trust: "untrusted_viewer_input",
                },
              }),
            }),
          ]),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 7n, text: "Q3 it is" }),
      )
    })
    const editedWidget = harness.calls.invokeRaw.mock.calls.some(
      (call) => call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1003n,
    )
    expect(editedWidget).toBe(false)

    await handle.stop()
  })

  it("treats a data-less unprefixed action as a widget call when the SDK omits its details", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 25n,
          messageId: 1004n,
          actorUserId: 42n,
          actionId: "revenue",
          data: new Uint8Array(),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1004n, date: 1_700_000_000n, fromId: 777n, message: "Q3 revenue" }],
      },
      dispatchReplyPayload: { text: "noted" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          BodyForAgent: 'Inline widget "revenue" on message #1004 was used by Alice; the call details are unavailable.',
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 7n, text: "noted" }))
    })
    const editedWidget = harness.calls.invokeRaw.mock.calls.some(
      (call) => call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1004n,
    )
    expect(editedWidget).toBe(false)

    await handle.stop()
  })

  it("answers message action callbacks with toast ui from callback payload", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 23n,
          messageId: 1002n,
          actorUserId: 42n,
          actionId: "agent:1:2",
          data: new TextEncoder().encode(
            JSON.stringify({ value: "draft-1", callbackToast: "Saved" }),
          ),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1002n, date: 1_700_000_000n, fromId: 777n, message: "draft" }],
      },
      dispatchReplyPayload: {
        text: "saved",
        channelData: {
          inline: {
            buttons: [[{ text: "Revise", callback_data: '{"next":"revise"}' }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerMessageAction).toHaveBeenCalledTimes(1)
      expect(harness.calls.answerMessageAction).toHaveBeenCalledWith({
        interactionId: 23n,
        ui: {
          kind: {
            oneofKind: "toast",
            toast: { text: "Saved" },
          },
        },
      })
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1002n,
            text: "saved",
            parseMarkdown: true,
            actions: {
              rows: [{
                actions: [expect.objectContaining({
                  actionId: "agent:1:1",
                  text: "Revise",
                })],
              }],
            },
          }),
        }),
      )
    })

    expect(harness.calls.answerMessageAction.mock.invocationCallOrder[0]).toBeLessThan(
      harness.calls.dispatchReply.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )

    await handle.stop()
  })

  it("renders command menu buttons for /subagents and skips agent dispatch", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1004n,
            date: 1_700_000_003n,
            fromId: 42n,
            message: "/subagents",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "should not dispatch",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: expect.stringContaining("/subagents"),
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const firstButtonData = sent?.actions?.rows?.[0]?.actions?.[0]?.action?.callback?.data
    expect(firstButtonData).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(firstButtonData)).toBe("icmd:/subagents list")

    await handle.stop()
  })

  it("edits paginated /commands callbacks in place", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 25n,
          messageId: 1008n,
          actorUserId: 42n,
          actionId: "commands-page",
          data: new TextEncoder().encode("commands_page_2:main"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1008n, date: 1_700_000_000n, fromId: 777n, message: "Commands" }],
      },
      dispatchReplyPayload: {
        text: "should not dispatch",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1008n,
            text: expect.stringContaining("Commands (2/"),
            actions: expect.any(Object),
          }),
        }),
      )
    })

    const editPayload = harness.calls.invokeRaw.mock.calls.find(
      (call) => call[0] === 8 && call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1008n,
    )?.[1]
    const callbackData = (editPayload?.editMessage?.actions?.rows ?? [])
      .flatMap((row: any) => row.actions ?? [])
      .map((action: any) => action.action?.callback?.data)
      .filter((data: unknown): data is Uint8Array => data instanceof Uint8Array)
      .map((data) => new TextDecoder().decode(data))
    expect(callbackData).toContain("commands_page_1:main")

    await handle.stop()
  })

  it("renders reasoning mode choices in the command menu", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7004n,
          message: {
            id: 10041n,
            date: 1_700_000_003n,
            fromId: 42n,
            message: "/reasoning",
          },
        },
      ],
      chats: {
        "7004": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "should not dispatch",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7004n,
          text: "Choose on, off, or stream for /reasoning.",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const callbackData = (sent?.actions?.rows ?? [])
      .flatMap((row: any) => row.actions ?? [])
      .map((action: any) => action.action?.callback?.data)
      .filter((data: unknown): data is Uint8Array => data instanceof Uint8Array)
      .map((data) => new TextDecoder().decode(data))
    expect(callbackData).toEqual(["icmd:/reasoning on", "icmd:/reasoning off", "icmd:/reasoning stream"])

    await handle.stop()
  })

  it("shows the current thinking level in the native /think menu", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7005n,
          message: {
            id: 10042n,
            date: 1_700_000_003n,
            fromId: 42n,
            message: "/think",
          },
        },
      ],
      chats: {
        "7005": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "should not dispatch",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        agents: {
          list: [{ id: "main", thinkingDefault: "high" }],
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7005n,
          text: "Thinking: high",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const callbackData = (sent?.actions?.rows ?? [])
      .flatMap((row: any) => row.actions ?? [])
      .map((action: any) => action.action?.callback?.data)
      .filter((data: unknown): data is Uint8Array => data instanceof Uint8Array)
      .map((data) => new TextDecoder().decode(data))
    expect(callbackData.some((data) => data.startsWith("icmd:/think "))).toBe(true)

    await handle.stop()
  })

  it("preserves native command source for prefixed command menu callbacks", async () => {
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 23n,
          messageId: 1005n,
          actorUserId: 42n,
          actionId: "system:1:1",
          data: new TextEncoder().encode("icmd:/verbose on"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1005n, date: 1_700_000_000n, fromId: 777n, message: "Verbose?" }],
      },
      shouldHandleTextCommands,
      dispatchReplyPayload: {
        text: "verbose enabled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/verbose on",
          CommandSource: "native",
          CommandTurn: expect.objectContaining({
            kind: "native",
            source: "native",
          }),
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
        }),
      )
    })

    await handle.stop()
  })

  it("routes a rendered typed command button through native command handling", async () => {
    const { resolveInlineReplyActions } = await import("./monitor-reply-actions")
    const actions = resolveInlineReplyActions({
      presentation: { blocks: [{ type: "buttons", buttons: [
        { label: "Verbose", action: { type: "command", command: "/verbose on" } },
      ] }] },
    })
    const action = actions!.rows[0]!.actions[0]!
    expect(action.action.oneofKind).toBe("callback")
    const harness = await setupMonitorHarness({
      events: [{
        kind: "message.action.invoke", chatId: 7n, interactionId: 23n,
        messageId: 1005n, actorUserId: 42n, actionId: action.actionId,
        data: action.action.oneofKind === "callback" ? action.action.callback.data : new Uint8Array(),
      }],
      chats: { "7": { kind: "direct", title: "Alice" } },
      historyByChat: { "7": [{ id: 1005n, date: 1_700_000_000n, fromId: 777n, message: "Verbose?" }] },
      shouldHandleTextCommands: vi.fn(() => true),
      dispatchReplyPayload: { text: "verbose enabled" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { commands: { text: false } } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({ CommandBody: "/verbose on", CommandSource: "native" }),
      ))
    } finally {
      await handle.stop()
    }
  })

  it("does not interpret agent-owned callback data as a native command", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 230n,
          messageId: 10050n,
          actorUserId: 42n,
          actionId: "agent:1:1",
          data: new TextEncoder().encode("/verbose on"),
          date: 1_700_000_010n,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 10050n, date: 1_700_000_000n, fromId: 777n, message: "Verbose?" }],
      },
      dispatchReplyPayload: {
        text: "handled by agent",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "",
          BodyForCommands: "",
          MessageActionId: "agent:1:1",
        }),
      )
    })

    await handle.stop()
  })

  it("uses slash callback payload as CommandBody and edits the callback target", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 23n,
          messageId: 1005n,
          actorUserId: 42n,
          actionId: "toggle",
          data: new TextEncoder().encode("/verbose on"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1005n, date: 1_700_000_000n, fromId: 777n, message: "Verbose?" }],
      },
      dispatchReplyPayload: {
        text: "verbose enabled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/verbose on",
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1005n,
            text: "verbose enabled",
            parseMarkdown: true,
          }),
        }),
      )
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    })

    const editPayload = harness.calls.invokeRaw.mock.calls.find(
      (call) => call[0] === 8 && call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1005n,
    )?.[1]
    expect(editPayload?.editMessage?.actions).toEqual({ rows: [] })

    await handle.stop()
  })

  it("edits model list callback replies in place", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 24n,
          messageId: 1007n,
          actorUserId: 42n,
          actionId: "pick",
          data: new TextEncoder().encode("mdl_list_openai_2"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1007n, date: 1_700_000_000n, fromId: 777n, message: "Pick a model" }],
      },
      dispatchReplyPayload: {
        text: "Models (openai) — 12 available",
        channelData: {
          inline: {
            buttons: [[{ text: "gpt-4.1", callback_data: "mdl_sel_openai/gpt-4.1" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/models openai 2",
          Surface: "inline",
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1007n,
            text: "Models (openai) — 12 available",
            parseMarkdown: true,
            actions: expect.any(Object),
          }),
        }),
      )
    })

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    const editPayload = harness.calls.invokeRaw.mock.calls.find(
      (call) => call[0] === 8 && call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1007n,
    )?.[1]
    const buttonData = editPayload?.editMessage?.actions?.rows?.[0]?.actions?.[0]?.action?.callback?.data
    expect(buttonData).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(buttonData)).toBe("mdl_sel_openai/gpt-4.1")

    await handle.stop()
  })

  it("handles final model picker selection natively and clears buttons", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 24n,
          messageId: 1007n,
          actorUserId: 42n,
          actionId: "pick",
          data: new TextEncoder().encode("mdl_sel_openai/gpt-4.1"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1007n, date: 1_700_000_000n, fromId: 777n, message: "Pick a model" }],
      },
    })

    const cfg = {
      agents: {
        defaults: {
          model: "openai/gpt-4.1",
        },
      },
    } as any

    const handle = await harness.monitorInlineProvider({
      cfg,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledWith(
        expect.objectContaining({
          ctx: expect.objectContaining({
            BodyForCommands: "/model openai/gpt-4.1",
            SessionKey: "agent:main:inline:direct:42",
            CommandAuthorized: true,
          }),
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1007n,
            text: "✅ Model reset to default\n\nThis model will be used for your next message.",
            parseMarkdown: true,
            actions: { rows: [] },
          }),
        }),
      )
    })

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    expect(modelRuntimeMocks.applySessionEntryPatch).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("treats a picker selection as a change when the host configures no default model", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 24n,
          messageId: 1007n,
          actorUserId: 42n,
          actionId: "pick",
          data: new TextEncoder().encode("mdl_sel_openai/gpt-4.1"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1007n, date: 1_700_000_000n, fromId: 777n, message: "Pick a model" }],
      },
    })
    // OpenClaw 2026.12.1+ returns undefined when no model is configured.
    modelRuntimeMocks.resolveDefaultModelForAgent.mockReturnValue(undefined)
    // The session override the host's /model stores, read back to confirm the change.
    modelRuntimeMocks.getSessionEntryAsync.mockReturnValue({
      sessionId: "test-session",
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-4.1",
    })

    const handle = await harness.monitorInlineProvider({
      cfg: { agents: { defaults: { model: "openai/gpt-4.1" } } } as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1007n,
            text: "✅ Model changed to **openai/gpt-4.1**\n\nThis model will be used for your next message.",
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("assigns unique inbound message ids to repeated callbacks on the same target message", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 24n,
          messageId: 1007n,
          actorUserId: 42n,
          actionId: "first",
          data: new TextEncoder().encode("/verbose on"),
        },
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 25n,
          messageId: 1007n,
          actorUserId: 42n,
          actionId: "second",
          data: new TextEncoder().encode("/verbose off"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1007n, date: 1_700_000_000n, fromId: 777n, message: "Pick an option" }],
      },
      dispatchReplyPayload: {
        text: "updated",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledTimes(2)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1007n,
            text: "updated",
          }),
        }),
      )
    })

    expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        MessageSid: "callback:1007:24",
        MessageActionInteractionId: "24",
        MessageActionId: "first",
      }),
    )
    expect(harness.calls.finalizeInboundContext.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        MessageSid: "callback:1007:25",
        MessageActionInteractionId: "25",
        MessageActionId: "second",
      }),
    )

    const callbackEdits = harness.calls.invokeRaw.mock.calls.filter(
      (call) => call[0] === 8 && call[1]?.oneofKind === "editMessage" && call[1]?.editMessage?.messageId === 1007n,
    )
    expect(callbackEdits).toHaveLength(2)

    await handle.stop()
  })

  it("answers callback interactions even when compat command menu short-circuits before dispatch", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.action.invoke",
          chatId: 7n,
          interactionId: 25n,
          messageId: 1008n,
          actorUserId: 42n,
          actionId: "subagents",
          data: new TextEncoder().encode("/subagents"),
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "7": [{ id: 1008n, date: 1_700_000_000n, fromId: 777n, message: "Choose a command" }],
      },
      dispatchReplyPayload: {
        text: "should not dispatch",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.answerMessageAction).toHaveBeenCalledTimes(1)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1008n,
            text: expect.stringContaining("/subagents"),
            actions: expect.any(Object),
            parseMarkdown: true,
          }),
        }),
      )
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
      expect(harness.calls.answerMessageAction).toHaveBeenCalledWith(
        expect.objectContaining({
          interactionId: 25n,
        }),
      )
    })

    const compatEditCall = harness.calls.invokeRaw.mock.calls.find(
      (call) =>
        call[0] === 8 &&
        call[1]?.oneofKind === "editMessage" &&
        call[1]?.editMessage?.messageId === 1008n,
    )
    const compatEditOrder = compatEditCall
      ? harness.calls.invokeRaw.mock.invocationCallOrder[harness.calls.invokeRaw.mock.calls.indexOf(compatEditCall)]
      : Number.POSITIVE_INFINITY
    expect(harness.calls.answerMessageAction.mock.invocationCallOrder[0]).toBeLessThan(compatEditOrder)

    await handle.stop()
  })

  it("maps compatible button data to inline message actions on text replies", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1002n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "show options",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "choose one",
        channelData: {
          telegram: {
            buttons: [[{ text: "Option A", callback_data: "cmd:a" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "choose one",
          actions: expect.objectContaining({
            rows: [
              expect.objectContaining({
                actions: [
                  expect.objectContaining({
                    actionId: "agent:1:1",
                    text: "Option A",
                  }),
                ],
              }),
            ],
          }),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const buttonData = sent?.actions?.rows?.[0]?.actions?.[0]?.action?.callback?.data
    expect(buttonData).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(buttonData)).toBe("cmd:a")

    await handle.stop()
  })

  it("maps Inline copy-text buttons on text replies", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 73n,
          message: {
            id: 10022n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "copy command",
          },
        },
      ],
      chats: {
        "73": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "copy this",
        channelData: {
          inline: {
            buttons: [[{ text: "Copy", copy_text: "bun run lint" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const action = harness.calls.sendMessage.mock.calls[0]?.[0]?.actions?.rows?.[0]?.actions?.[0]
      expect(action).toMatchObject({
        actionId: "agent:1:1",
        text: "Copy",
        action: {
          oneofKind: "copyText",
          copyText: {
            text: "bun run lint",
          },
        },
      })
    })

    await handle.stop()
  })

  it("maps shared interactive buttons to inline message actions on text replies", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 71n,
          message: {
            id: 10021n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "show options",
          },
        },
      ],
      chats: {
        "71": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "choose one",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Approve", value: "approve" }],
            },
          ],
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 71n,
          text: "choose one",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const button = sent?.actions?.rows?.[0]?.actions?.[0]
    expect(button?.text).toBe("Approve")
    expect(new TextDecoder().decode(button?.action?.callback?.data)).toBe("approve")

    await handle.stop()
  })

  it("retries a flood-limited final reply with the same send identity", async () => {
    const flood = new Error("SDK send failed", { cause: Object.assign(new Error("paced"), {
      code: "rpc-error", rpcCode: 3, retryAfterSeconds: 1,
    }) })
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 72n, message: {
        id: 10022n, date: 1_700_000_001n, fromId: 42n, message: "hello",
      } }],
      chats: { "72": { kind: "direct", title: "Alice" } },
      sendMessageErrors: [flood],
      dispatchReplyPayload: { text: "final answer" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2))
      const [first, second] = harness.calls.sendMessage.mock.calls.map(([request]) => request)
      expect(first.text).toBe("final answer")
      expect(second).toBe(first)
      expect(first.randomId).not.toBe(0n)
    } finally {
      await handle.stop()
    }
  })

  it("maps presentation-only buttons to inline message actions on text replies", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 72n,
          message: {
            id: 10022n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "show options",
          },
        },
      ],
      chats: {
        "72": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "choose one",
        presentation: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "Approve", style: "primary", action: { type: "callback", value: "approve" } },
                { label: "Disabled", disabled: true, action: { type: "command", command: "/stop" } },
                { label: "Docs", action: { type: "url", url: "https://inline.chat/docs" } },
              ],
            },
          ],
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 72n, actions: expect.any(Object) }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const buttons = sent?.actions?.rows?.flatMap((row: any) => row.actions) ?? []
    expect(buttons.map((button: any) => button.text)).toEqual(["Approve"])
    expect(buttons[0]?.style).toBe(1)
    expect(sent?.text).toContain("https://inline.chat/docs")
    expect(new TextDecoder().decode(buttons[0]?.action?.callback?.data)).toBe("approve")

    await handle.stop()
  })

  it("uses shared interactive labels as fallback text when reply text is omitted", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 710n,
          message: {
            id: 100211n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "show options",
          },
        },
      ],
      chats: {
        "710": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Approve", value: "approve" }],
            },
          ],
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 710n,
          text: "- Approve",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const button = sent?.actions?.rows?.[0]?.actions?.[0]
    expect(button?.text).toBe("Approve")
    expect(new TextDecoder().decode(button?.action?.callback?.data)).toBe("approve")

    await handle.stop()
  })

  it("keeps reply-pipeline buttons inside Inline server action limits", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 72n,
          message: {
            id: 10022n,
            date: 1_700_000_001n,
            fromId: 42n,
            message: "show options",
          },
        },
      ],
      chats: {
        "72": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "choose one",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "x".repeat(80), value: "approve" },
                {
                  label: "Oversized",
                  value: "y".repeat(INLINE_ACTION_CALLBACK_DATA_MAX_BYTES + 1),
                },
              ],
            },
          ],
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 72n,
          text: "choose one",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const row = sent?.actions?.rows?.[0]?.actions
    expect(row).toHaveLength(1)
    expect(row?.[0]?.text).toHaveLength(INLINE_ACTION_LABEL_MAX_LENGTH)
    expect(new TextDecoder().decode(row?.[0]?.action?.callback?.data)).toBe("approve")

    await handle.stop()
  })

  it("preserves compatible model callbacks on rendered buttons", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1006n,
            date: 1_700_000_004n,
            fromId: 42n,
            message: "show model picker",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "pick model",
        channelData: {
          telegram: {
            buttons: [
              [
                { text: "Browse", callback_data: "mdl_prov" },
                { text: "OpenAI Page 2", callback_data: "mdl_list_openai_2" },
              ],
              [{ text: "openai/gpt-4.1", callback_data: "mdl_sel_openai/gpt-4.1" }],
            ],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "pick model",
          actions: expect.any(Object),
        }),
      )
    })

    const sent = harness.calls.sendMessage.mock.calls[0]?.[0]
    const row1Btn1 = sent?.actions?.rows?.[0]?.actions?.[0]?.action?.callback?.data
    const row1Btn2 = sent?.actions?.rows?.[0]?.actions?.[1]?.action?.callback?.data
    const row2Btn1 = sent?.actions?.rows?.[1]?.actions?.[0]?.action?.callback?.data

    expect(new TextDecoder().decode(row1Btn1)).toBe("mdl_prov")
    expect(new TextDecoder().decode(row1Btn2)).toBe("mdl_list_openai_2")
    expect(new TextDecoder().decode(row2Btn1)).toBe("mdl_sel_openai/gpt-4.1")

    await handle.stop()
  })

  it("attaches compatible buttons only to the first media send", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1003n,
            date: 1_700_000_002n,
            fromId: 42n,
            message: "send media",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "media caption",
        mediaUrls: ["https://example.com/a.jpg", "https://example.com/b.jpg"],
        channelData: {
          telegram: {
            buttons: [[{ text: "Open", callback_data: "cmd:open" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          chatId: 7n,
          actions: expect.any(Object),
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          chatId: 7n,
        }),
      )
    })

    const firstSend = harness.calls.sendMessage.mock.calls[0]?.[0]
    const secondSend = harness.calls.sendMessage.mock.calls[1]?.[0]
    expect(firstSend?.actions?.rows?.[0]?.actions?.[0]?.text).toBe("Open")
    expect(secondSend?.actions).toBeUndefined()

    await handle.stop()
  })

  it("uploads media in reply payloads and sends as Inline attachments", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 1201n,
            date: 1_700_000_000n,
            fromId: 42n,
            message: "send image",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "here it is",
        mediaUrl: "https://example.com/image.png",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.uploadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "photo",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 7n,
          text: "here it is",
          media: {
            kind: "photo",
            photoId: 200n,
          },
          parseMarkdown: true,
        }),
      )
    })
    await handle.stop()
  })

  it("hydrates sender username and rewrites @id mentions to @username", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 17n,
          message: {
            id: 1100n,
            date: 1_700_000_100n,
            fromId: 42n,
            message: "hello",
          },
        },
      ],
      chats: {
        "17": { kind: "direct", title: "Alice" },
      },
      participants: {
        "17": [{ id: 42n, username: "alice", firstName: "Alice" }],
      },
      dispatchReplyPayload: {
        text: "cc @42 thanks",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SenderId: "42",
          SenderName: "Alice",
          SenderUsername: "alice",
          Body: "hello",
          BodyForAgent: "hello",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 17n,
          text: "cc @alice thanks",
        }),
      )
    })

    await handle.stop()
  })

  it("looks up one profile for a direct sender missing from participants", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 17n,
          message: {
            id: 1100n,
            date: 1_700_000_100n,
            fromId: 42n,
            message: "hello",
          },
        },
      ],
      chats: {
        "17": { kind: "direct", title: "user:42", peerUserId: 42n },
      },
      participants: {
        "17": [],
      },
      directoryUsers: [{ id: 42n, username: "alice", firstName: "Alice" }],
      dispatchReplyPayload: {
        text: "cc @42 thanks",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ConversationLabel: "Alice (@alice) id:42",
          SenderId: "42",
          SenderName: "Alice",
          SenderUsername: "alice",
          Body: "hello",
          BodyForAgent: "hello",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 17n,
          text: "cc @alice thanks",
          parseMarkdown: true,
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(138, {
        oneofKind: "getUsers",
        getUsers: { userIds: [42n] },
      })
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(17, expect.anything())
    })

    await handle.stop()
  })

  it("looks up one profile for a group sender missing from participants", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2001n,
            date: 1_700_000_001n,
            fromId: 51n,
            message: "hello from group",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [],
      },
      directoryUsers: [{ id: 51n, username: "alice", firstName: "Alice" }],
      dispatchReplyPayload: {
        text: "group reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          SenderId: "51",
          SenderName: "Alice",
          SenderUsername: "alice",
          BodyForAgent: "hello from group",
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(138, {
        oneofKind: "getUsers",
        getUsers: { userIds: [51n] },
      })
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(17, expect.anything())
    })

    await handle.stop()
  })

  it("names history authors outside the participant snapshot with one batched lookup", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2003n,
            date: 1_700_000_003n,
            fromId: 51n,
            message: "what did they say?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
      historyByChat: {
        "88": [
          { id: 2001n, date: 1_700_000_001n, fromId: 60n, message: "shipped it, cc @61" },
          { id: 2002n, date: 1_700_000_002n, fromId: 62n, message: "nice" },
        ],
      },
      directoryUsers: [
        { id: 60n, username: "bob", firstName: "Bob" },
        { id: 61n, username: "carol", firstName: "Carol" },
        { id: 62n, username: "dan", firstName: "Dan" },
      ],
      dispatchReplyPayload: { text: "ask @61" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const ctx = harness.calls.finalizeInboundContext.mock.calls.at(-1)?.[0]
      expect(ctx?.InboundHistory?.map((entry: { sender: string }) => entry.sender)).toEqual([
        expect.stringContaining("Bob"),
        expect.stringContaining("Dan"),
      ])
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 88n, text: "ask @carol" }),
      )
    })
    const userLookups = harness.calls.invokeRaw.mock.calls.filter(([method]: [number]) => method === 138)
    expect(userLookups).toHaveLength(1)
    expect(userLookups[0]![1].getUsers.userIds).toEqual([60n, 61n, 62n])

    await handle.stop()
  })

  it("routes group messages by chat id and does not set DM last-route metadata", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2002n,
            date: 1_700_000_001n,
            fromId: 51n,
            message: "hello from group",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "group reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        parseMarkdown: false,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.resolveAgentRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          peer: { kind: "group", id: "88" },
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ChatType: "group",
          InboundEventKind: "user_request",
          GroupSubject: "Project Room",
          From: "inline:chat:88",
          To: "inline:88",
          SenderId: "51",
          Body: "hello from group",
          BodyForAgent: "hello from group",
          BodyForCommands: "hello from group",
        }),
      )
      const recordArgs = harness.calls.recordInboundSession.mock.calls[0]?.[0]
      expect(recordArgs?.updateLastRoute).toBeUndefined()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group reply",
          parseMarkdown: false,
        }),
      )
    })

    await handle.stop()
  })

  it("marks unmentioned group messages as room events when configured", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 2002n,
            date: 1_700_000_002n,
            fromId: 51n,
            message: "ambient group update",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "noted",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          groupChat: {
            unmentionedInbound: "room_event",
            mentionPatterns: [],
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: false,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ChatType: "group",
          InboundEventKind: "room_event",
          WasMentioned: false,
          Body: "ambient group update",
          BodyForAgent: "ambient group update",
        }),
      )
    })

    await handle.stop()
  })

  it("keeps ambient bot-authored messages as context in permissive groups", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "message.new",
        chatId: 88n,
        message: {
          id: 2003n,
          date: 1_700_000_003n,
          fromId: 51n,
          message: "ambient bot update",
          mentioned: false,
        },
      }],
      chats: { "88": { kind: "group", title: "Project Room" } },
      participants: {
        "88": [{ id: 51n, firstName: "Automation Bot", bot: true }],
      },
      dispatchReplyPayload: { text: "should not send" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        13,
        expect.objectContaining({ oneofKind: "getChatParticipants" }),
      )
    })
    await handle.stop()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
  })

  it("accepts an exact bot-authored mention of this bot", async () => {
    const harness = await setupMonitorHarness({
      me: { userId: 777n, username: "inlinebot" },
      events: [{
        kind: "message.new",
        chatId: 88n,
        message: {
          id: 2004n,
          date: 1_700_000_004n,
          fromId: 51n,
          message: "@inlinebot inspect this",
          mentioned: true,
          entities: {
            entities: [{
              type: 1,
              offset: 0n,
              length: 10n,
              entity: {
                oneofKind: "mention",
                mention: { userId: 777n },
              },
            }],
          },
        } as any,
      }],
      chats: { "88": { kind: "group", title: "Project Room" } },
      participants: {
        "88": [{ id: 51n, firstName: "Automation Bot", bot: true }],
      },
      dispatchReplyPayload: { text: "accepted" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    })
    await handle.stop()
  })

  it("fails closed when sender bot provenance cannot be hydrated", async () => {
    const harness = await setupMonitorHarness({
      events: [{
        kind: "message.new",
        chatId: 88n,
        message: {
          id: 2005n,
          date: 1_700_000_005n,
          fromId: 51n,
          message: "ambient message with unknown provenance",
          mentioned: false,
        },
      }],
      chats: { "88": { kind: "group", title: "Project Room" } },
      participantLookupError: new Error("participants unavailable"),
      directoryLookupError: new Error("directory unavailable"),
      dispatchReplyPayload: { text: "should not send" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: false }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        138,
        expect.objectContaining({ oneofKind: "getUsers" }),
      )
    })
    await handle.stop()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
  })

  it("runs pairing flow for unknown DM senders and skips normal dispatch", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 999n,
          message: {
            id: 3003n,
            date: 1_700_000_002n,
            fromId: 404n,
            message: "hi",
          },
        },
      ],
      chats: {
        "999": { kind: "direct", title: "Unknown" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "pairing",
        allowFrom: [],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.upsertPairingRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "inline",
          id: "404",
          pairingAdapter: expect.objectContaining({
            idLabel: "inlineUserId",
          }),
        }),
      )
      expect(harness.calls.buildPairingReply).toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 999n,
          text: "PAIRING_REPLY",
        }),
      )
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.recordInboundSession).not.toHaveBeenCalled()
    })

    await handle.stop()
  })

  it("accepts allowFrom entries with user target prefixes", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 123n,
          message: {
            id: 4444n,
            date: 1_700_000_003n,
            fromId: 42n,
            message: "allowed dm",
          },
        },
      ],
      chats: {
        "123": { kind: "direct", title: "Allowed User" },
      },
      dispatchReplyPayload: {
        text: "ok",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "allowlist",
        allowFrom: ["inline:user:42"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.upsertPairingRequest).not.toHaveBeenCalled()
      expect(harness.calls.recordInboundSession).toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 123n,
          text: "ok",
        }),
      )
    })

    await handle.stop()
  })

  it("allows direct messages from sender access groups in allowFrom", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 123n,
          message: {
            id: 4445n,
            date: 1_700_000_003n,
            fromId: 42n,
            message: "allowed dm",
          },
        },
      ],
      chats: {
        "123": { kind: "direct", title: "Allowed User" },
      },
      dispatchReplyPayload: {
        text: "ok",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        accessGroups: {
          operators: {
            type: "message.senders",
            members: { inline: ["42"] },
          },
        },
      } as any,
      account: buildAccount({
        dmPolicy: "allowlist",
        allowFrom: ["accessGroup:operators"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.upsertPairingRequest).not.toHaveBeenCalled()
      expect(harness.calls.recordInboundSession).toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 123n,
          text: "ok",
        }),
      )
    })

    await handle.stop()
  })

  it("maps account.blockStreaming=false to disableBlockStreaming=true", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 77n,
          message: {
            id: 5555n,
            date: 1_700_000_004n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "77": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "ok",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        blockStreaming: false,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(args?.replyOptions?.disableBlockStreaming).toBe(true)
    })

    await handle.stop()
  })

  it("maps unified streaming.mode=block to Inline block streaming", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 771n,
          message: {
            id: 5556n,
            date: 1_700_000_004n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "771": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "partial" }],
      dispatchReplyPayload: {
        text: "ok",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        streaming: { mode: "block" },
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(args?.replyOptions?.onPartialReply).toBeUndefined()
      expect(args?.replyOptions?.disableBlockStreaming).toBe(false)
    })

    await handle.stop()
  })

  it("always takes the Detailed progress path, whatever the streaming config says", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 772n, message: { id: 5557n, date: 1_700_000_004n, fromId: 42n, message: "dm" } }],
      chats: { "772": { kind: "direct", title: "Alice" } },
      dispatchReplyPayload: { text: "final" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streaming: { mode: "partial" } }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => {
        const options = harness.calls.dispatchReply.mock.calls[0]?.[0]?.replyOptions
        expect(options?.onPartialReply).toBeUndefined()
        expect(typeof options?.onPreparedAgentRunStart).toBe("function")
        expect(typeof options?.onItemEvent).toBe("function")
        expect(options?.preserveProgressCallbackStartOrder).toBe(true)
        expect(options?.suppressDefaultToolProgressMessages).toBe(true)
        expect(options?.disableBlockStreaming).toBe(true)
      })
    } finally { await handle.stop() }
  })

  it("warns once that experimentalAgentActivity is ignored", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: {} })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ experimentalAgentActivity: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log,
    })
    try {
      await waitFor(() => expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("experimentalAgentActivity is ignored")))
    } finally { await handle.stop() }
  })

  it("shows a Detailed turn as one block-content progress message that ends before the answer", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "run-1", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "python3 check.py" } })
        await replyOptions.onItemEvent({ itemId: "command:exec-1", toolCallId: "exec-1", kind: "command", name: "exec", phase: "start", status: "running" })
        await replyOptions.onCommandOutput({ itemId: "command:exec-1", toolCallId: "exec-1", name: "exec", phase: "end", exitCode: 0, durationMs: 2_000, output: "ok" })
        await replyOptions.onPatchSummary({ toolCallId: "patch-1", phase: "end", modified: ["/tmp/book.txt"] })
        await replyOptions.onPlanUpdate({ phase: "update", steps: [{ step: "Check the book", status: "completed" }] })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 773n, text: "Finished." })))
      const sends = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 2)
      expect(sends).toHaveLength(1)
      const send = sends[0]![1].sendMessage
      expect(send.peerId).toEqual({ type: { oneofKind: "chat", chat: { chatId: 773n } } })
      expect(send.sendMode).toBe(1)
      expect(send.parseMarkdown).toBeUndefined()
      expect(typeof send.randomId).toBe("bigint")
      expect(send.message).toMatch(/^Working/)
      expect(send.blockContent.blocks[0].kind.disclosure.kind).toBe(1)
      const edits = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8 && call[1]?.editMessage?.messageId === 1000n)
      expect(edits.length).toBeGreaterThan(0)
      const last = edits.at(-1)![1].editMessage
      expect(last.parseMarkdown).toBeUndefined()
      expect(last.text).toMatch(/^Worked for \d+s/)
      expect(last.text).toContain("python3 check.py")
      expect(last.text).toContain("book.txt")
      expect(last.text).toContain("Check the book")
      expect(last.blockContent.blocks[0].kind.disclosure.kind).toBe(0)
      const lastEditOrder = harness.calls.invokeRaw.mock.invocationCallOrder[harness.calls.invokeRaw.mock.calls.lastIndexOf(edits.at(-1)!)]!
      const answerIndex = harness.calls.sendMessage.mock.calls.findIndex(([input]) => input.text === "Finished.")
      expect(lastEditOrder).toBeLessThan(harness.calls.sendMessage.mock.invocationCallOrder[answerIndex]!)
      expect(harness.agentEventListenerCount()).toBe(0)
    } finally { await handle.stop() }
  })

  it.each([
    ["the bot default", { agentOutputMode: OUTPUT_FRIENDLY }],
    ["a thread override", { agentOutputMode: OUTPUT_DETAILED, chatOutputModes: { "773": OUTPUT_FRIENDLY } }],
  ])("sends no progress in Friendly from %s", async (_label, modes) => {
    const harness = await setupMonitorHarness({
      ...modes,
      dispatchTypingLifecycle: true,
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        replyOptions.onPreparedAgentRunStart?.({ runId: "run-1", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "ls" } })
        await replyOptions.onItemEvent?.({ itemId: "tool:exec-1", toolCallId: "exec-1", kind: "tool", name: "exec", phase: "end", status: "completed" })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })))
      const options = harness.calls.dispatchReply.mock.calls[0]?.[0]?.replyOptions
      expect(options?.onPreparedAgentRunStart).toBeUndefined()
      // Friendly listens for the agent's own updates only; tool items post nothing.
      expect(options?.onItemEvent).toBeDefined()
      expect(options?.suppressDefaultToolProgressMessages).toBeUndefined()
      expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 2 || call[0] === 8)).toBe(false)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      // Working stays in both modes.
      expect(harness.calls.invokeRaw.mock.calls.some((call) => call[1]?.sendComposeAction?.action === 6)).toBe(true)
    } finally { await handle.stop() }
  })

  it("sends the answer without waiting for a progress edit that hangs", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      editMessageDelayMs: 9_000,
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "run-1", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "ls" } })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await vi.waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })), { timeout: 6_000 })
    } finally { await handle.stop() }
  }, 20_000)

  it("tries a failing last progress edit twice, not four times", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      editMessageErrors: Array.from({ length: 8 }, () => new Error("edit failed")),
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "run-1", transcriptStart: null })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })))
      expect(harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8)).toHaveLength(2)
    } finally { await handle.stop() }
  })

  it("posts the agent's complete updates as quiet messages above the answer in Friendly", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "find a time with Sara" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        // Streaming updates and repeats of a finished one post nothing.
        await replyOptions.onItemEvent?.({ itemId: "msg-1", kind: "preamble", phase: "update", progressText: "You're both" })
        await replyOptions.onItemEvent?.({ itemId: "msg-1", kind: "preamble", phase: "end", progressText: "You're both free Tuesday 2:00–3:00." })
        await replyOptions.onItemEvent?.({ itemId: "msg-1", kind: "preamble", phase: "end", progressText: "You're both free Tuesday 2:00–3:00." })
        await replyOptions.onToolStart({ toolCallId: "cal-1", name: "calendar", args: {} })
        await replyOptions.onItemEvent?.({ itemId: "tool:cal-1", toolCallId: "cal-1", kind: "tool", name: "calendar", phase: "end", status: "completed" })
        await dispatcherOptions.deliver({ text: "Invite drafted for Tuesday at 2pm." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Invite drafted for Tuesday at 2pm." })))
      const texts = harness.calls.sendMessage.mock.calls.map(([input]) => input.text)
      expect(texts).toEqual(["You're both free Tuesday 2:00–3:00.", "Invite drafted for Tuesday at 2pm."])
      expect(harness.calls.sendMessage.mock.calls[0]![0]).toEqual(expect.objectContaining({ chatId: 773n, sendMode: "silent" }))
      expect(harness.calls.sendMessage.mock.calls[1]![0].sendMode).toBeUndefined()
      // Still no progress message.
      expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 2 || call[0] === 8)).toBe(false)
    } finally { await handle.stop() }
  })

  it("shows no row for a reaction and removes the progress message of a turn that only reacted", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "haha" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "run-1", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "msg-1", name: "message", args: { action: "react", emoji: "😂", messageId: "5558" } })
        await replyOptions.onItemEvent({ itemId: "tool:msg-1", toolCallId: "msg-1", kind: "tool", name: "message", phase: "end", status: "completed" })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 4)).toBe(true))
      const sends = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 2)
      expect(sends).toHaveLength(1)
      const shown = [sends[0]![1].sendMessage.message, ...harness.calls.invokeRaw.mock.calls
        .filter((call) => call[0] === 8)
        .map((call) => call[1].editMessage.text)]
      expect(shown.some((text) => /message|react/i.test(text))).toBe(false)
      const deletion = harness.calls.invokeRaw.mock.calls.find((call) => call[0] === 4)![1].deleteMessages
      expect(deletion.messageIds).toEqual([1000n])
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally { await handle.stop() }
  })

  it("keeps the progress message of a turn that worked without replying", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "tidy up" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "run-1", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "rm -rf tmp" } })
        await replyOptions.onCommandOutput({ itemId: "command:exec-1", toolCallId: "exec-1", name: "exec", phase: "end", exitCode: 0, durationMs: 1_000 })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 8 && /^Worked for/.test(call[1].editMessage.text))).toBe(true))
      expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 4)).toBe(false)
    } finally { await handle.stop() }
  })

  it("lets a thread override pick Detailed and falls back to Detailed when the mode can't be read", async () => {
    for (const setup of [
      { agentOutputMode: OUTPUT_FRIENDLY, chatOutputModes: { "773": OUTPUT_DETAILED } },
      { agentSettingsError: new Error("offline") },
    ]) {
      const harness = await setupMonitorHarness({
        ...setup,
        events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
        chats: { "773": { kind: "direct", title: "Alice" } },
        dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
          await replyOptions.onToolStart({ toolCallId: "read-1", name: "read", args: { path: "/tmp/book.txt" } })
          await dispatcherOptions.deliver({ text: "Finished." })
        },
      })
      const handle = await harness.monitorInlineProvider({
        cfg: {} as any,
        account: buildAccount({ dmPolicy: "open" }),
        runtime: { log: vi.fn(), error: vi.fn() } as any,
        abortSignal: new AbortController().signal,
      })
      try {
        await waitFor(() => {
          expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." }))
          expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 2 && call[1].sendMessage.message.includes("book.txt"))).toBe(true)
        })
      } finally { await handle.stop() }
    }
  })

  it.each([false, true])("ends progress before a mid-turn visible reply and continues below it, failed=%s", async (failed) => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ ctx, replyOptions, dispatcherOptions }) => {
        const { getInlineActiveThreadRoute } = await import("./active-thread-route")
        const route = getInlineActiveThreadRoute({ accountId: "default", sessionKey: (ctx as any).SessionKey })!
        await replyOptions.onToolStart({ toolCallId: "read-1", name: "read", args: { path: "/tmp/first.txt" } })
        await replyOptions.onItemEvent({ itemId: "tool:read-1", toolCallId: "read-1", kind: "tool", name: "read", phase: "end", status: "completed" })
        const update = route.runVisibleReply!(async () => {
          if (failed) throw new Error("public send rejected")
          return harness.calls.sendMessage({ chatId: 773n, text: "Public update." })
        })
        await replyOptions.onToolStart({ toolCallId: "read-2", name: "read", args: { path: "/tmp/second.txt" } })
        await update.catch(() => undefined)
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })))
      const progressSends = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 2)
      expect(progressSends.map((call) => call[1].sendMessage.message.includes("first.txt"))).toEqual([true, false])
      expect(progressSends[1]![1].sendMessage.message).toContain("second.txt")
      const ended = (messageId: bigint) => harness.calls.invokeRaw.mock.calls.findIndex((call) =>
        call[0] === 8 && call[1].editMessage.messageId === messageId && call[1].editMessage.text.startsWith("Worked for"))
      const order = (index: number) => harness.calls.invokeRaw.mock.invocationCallOrder[index]!
      const sendOrder = (text: string) => harness.calls.sendMessage.mock.invocationCallOrder[
        harness.calls.sendMessage.mock.calls.findIndex(([input]) => input.text === text)
      ]!
      expect(ended(1000n)).toBeGreaterThanOrEqual(0)
      expect(ended(1001n)).toBeGreaterThanOrEqual(0)
      expect(order(harness.calls.invokeRaw.mock.calls.indexOf(progressSends[1]!))).toBeGreaterThan(order(ended(1000n)))
      if (!failed) {
        expect(order(ended(1000n))).toBeLessThan(sendOrder("Public update."))
        expect(sendOrder("Public update.")).toBeLessThan(order(harness.calls.invokeRaw.mock.calls.indexOf(progressSends[1]!)))
      }
      expect(order(ended(1001n))).toBeLessThan(sendOrder("Finished."))
    } finally { await handle.stop() }
  })

  it("keeps hidden items and, with commandText status, command text out of progress", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        await replyOptions.onItemEvent({ itemId: "tool:secret", toolCallId: "secret", kind: "tool", name: "vault_read", phase: "start", status: "running", hideFromChannelProgress: true })
        await replyOptions.onItemEvent({ itemId: "tool:quiet", toolCallId: "quiet", kind: "tool", name: "quiet_tool", phase: "start", status: "running", suppressChannelProgress: true })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "deploy --token hunter2" } })
        await replyOptions.onCommandOutput({ toolCallId: "exec-1", name: "exec", phase: "end", exitCode: 0, output: "deployed with hunter2" })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streaming: { progress: { commandText: "status" } } }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })))
      const texts = harness.calls.invokeRaw.mock.calls
        .filter((call) => call[0] === 2 || call[0] === 8)
        .map((call) => call[1].sendMessage?.message ?? call[1].editMessage?.text)
      expect(texts.length).toBeGreaterThan(0)
      expect(texts.at(-1)).toContain("Ran a command")
      for (const text of texts) {
        expect(text).not.toContain("hunter2")
        expect(text).not.toContain("vault")
        expect(text).not.toMatch(/quiet/i)
      }
    } finally { await handle.stop() }
  })

  it.each([
    ["cancelled by /stop", { phase: "end", aborted: true, stopReason: "aborted" }, "Stopped after"],
    ["failed", { phase: "error" }, "Failed after"],
    ["finished", { phase: "end", aborted: false, stopReason: "stop" }, "Worked for"],
  ])("closes progress from the admitted run's lifecycle when it %s", async (_label, data, prefix) => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } }],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyResult: { queuedFinal: false, counts: {} },
      dispatchReplyBlocker: async ({ replyOptions, emitAgentEvent }) => {
        replyOptions.onPreparedAgentRunStart({ runId: "current-run", transcriptStart: null })
        await replyOptions.onToolStart({ toolCallId: "exec-1", name: "exec", args: { command: "sleep 45" } })
        // An unrelated run never decides this turn's outcome.
        emitAgentEvent({ runId: "another-run", stream: "lifecycle", data: { phase: "end", aborted: true } })
        // The host's /stop can settle dispatch before the run's terminal event.
        setTimeout(() => emitAgentEvent({ runId: "current-run", stream: "lifecycle", data }), 25)
      },
    })
    const abort = new AbortController()
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: abort.signal,
    })
    try {
      await waitFor(() => {
        const finals = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8).map((call) => call[1].editMessage.text)
        expect(finals.at(-1)).toMatch(new RegExp(`^${prefix} \\d+s`))
        expect(harness.agentEventListenerCount()).toBe(0)
      })
      expect(abort.signal.aborted).toBe(false)
    } finally { await handle.stop() }
  })

  it("ends the progress message when a person writes mid-turn", async () => {
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let firstTurn = true
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 773n, message: { id: 5558n, date: 1_700_000_004n, fromId: 42n, message: "check" } },
        { kind: "message.new", chatId: 773n, message: { id: 5559n, date: 1_700_000_005n, fromId: 42n, message: "also look at the tests" }, waitFor: async () => {
          await waitFor(() => expect(harness.calls.invokeRaw.mock.calls.some((call) => call[0] === 2)).toBe(true))
        } },
      ],
      chats: { "773": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ replyOptions, dispatcherOptions }) => {
        if (!firstTurn) return
        firstTurn = false
        await replyOptions.onToolStart({ toolCallId: "read-1", name: "read", args: { path: "/tmp/first.txt" } })
        await replyOptions.onItemEvent({ itemId: "tool:read-1", toolCallId: "read-1", kind: "tool", name: "read", phase: "end", status: "completed" })
        await released
        await replyOptions.onToolStart({ toolCallId: "read-2", name: "read", args: { path: "/tmp/second.txt" } })
        await dispatcherOptions.deliver({ text: "Finished." })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", debounceMs: 0 }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await waitFor(() => expect(harness.calls.invokeRaw.mock.calls.some((call) =>
        call[0] === 8 && call[1].editMessage.messageId === 1000n && call[1].editMessage.text.startsWith("Worked for"))).toBe(true))
      release()
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Finished." })))
      const progressSends = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 2).map((call) => call[1].sendMessage.message)
      expect(progressSends[0]).toContain("first.txt")
      expect(progressSends[1]).toContain("second.txt")
    } finally { release(); await handle.stop() }
  })

  it("keeps edit-based streaming off by default", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 66n,
          message: {
            id: 5600n,
            date: 1_700_000_006n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "66": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first paragraph\n\n" }],
      dispatchReplyPayload: {
        text: "first paragraph\n\nsecond paragraph",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(args?.replyOptions?.onPartialReply).toBeUndefined()
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
        8,
        expect.objectContaining({ oneofKind: "editMessage" }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
    })

    await handle.stop()
  })

  it("lets explicit streaming=false override legacy edit-streaming config", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 661n,
          message: {
            id: 5601n,
            date: 1_700_000_006n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "661": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first paragraph\n\n" }],
      dispatchReplyPayload: {
        text: "final only",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        streaming: false,
        streamViaEditMessage: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(args?.replyOptions?.onPartialReply).toBeUndefined()
      expect(args?.replyOptions?.disableBlockStreaming).toBe(true)
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
        8,
        expect.objectContaining({ oneofKind: "editMessage" }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 661n,
          text: "final only",
        }),
      )
    })

    await handle.stop()
  })

  it("streams through send plus editMessage when enabled", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 67n,
          message: {
            id: 5700n,
            date: 1_700_000_007n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "67": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "first **paragraph**\n\n" },
        { text: "second paragraph" },
      ],
      dispatchReplyPayload: {
        text: "first **paragraph**\n\nsecond paragraph",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(typeof args?.replyOptions?.onPartialReply).toBe("function")
      expect(args?.replyOptions?.disableBlockStreaming).toBe(true)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 67n,
          text: "first **paragraph**",
          parseMarkdown: true,
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1n,
            text: "first **paragraph**\n\nsecond paragraph",
            parseMarkdown: true,
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("shows the active paragraph before a paragraph delimiter arrives", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6710n,
        message: {
          id: 5710n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6710": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "active paragraph" }],
      dispatchReplyPayload: { text: "active paragraph completed" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 6710n, text: "active paragraph" }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({ text: "active paragraph completed" }),
        }),
      )
    })

    await handle.stop()
  })

  it("keeps only the latest partial snapshot while an edit-stream send is in flight", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6711n,
        message: {
          id: 5711n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6711": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "one\n\n" },
        { text: "one\n\ntwo\n\n" },
        { text: "one\n\ntwo\n\nthree\n\n" },
      ],
      partialRepliesConcurrent: true,
      sendMessageDelayMs: 25,
      dispatchReplyPayload: { text: "one\n\ntwo\n\nthree\n\nfinal" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      const editCalls = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8)
      expect(editCalls).toHaveLength(1)
      expect(editCalls[0]?.[1]).toEqual(expect.objectContaining({
        oneofKind: "editMessage",
        editMessage: expect.objectContaining({ text: "one\n\ntwo\n\nthree\n\nfinal" }),
      }))
    })

    await handle.stop()
  })

  it("emits the latest queued snapshot during a longer stream", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6713n,
        message: {
          id: 5713n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6713": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "one" },
        { text: "one two" },
        { text: "one two three" },
      ],
      partialRepliesConcurrent: true,
      sendMessageDelayMs: 25,
      delayBeforeReplyPayloadMs: 350,
      dispatchReplyPayload: { text: "one two three final" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const editCalls = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8)
      expect(editCalls).toHaveLength(2)
      expect(editCalls[0]?.[1]).toEqual(expect.objectContaining({
        oneofKind: "editMessage",
        editMessage: expect.objectContaining({ text: "one two three" }),
      }))
      expect(editCalls[1]?.[1]).toEqual(expect.objectContaining({
        oneofKind: "editMessage",
        editMessage: expect.objectContaining({ text: "one two three final" }),
      }))
    })

    await handle.stop()
  })

  it("flushes the latest partial snapshot when no final payload arrives", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6714n,
        message: {
          id: 5714n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6714": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "one" },
        { text: "one two" },
        { text: "one two three" },
      ],
      partialRepliesConcurrent: true,
      sendMessageDelayMs: 25,
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "one" }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({ text: "one two three" }),
        }),
      )
    })

    await handle.stop()
  })

  it("drops queued partials before rotating at an assistant-message boundary", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6715n,
        message: {
          id: 5715n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6715": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "old one" },
        { text: "old one stale" },
      ],
      partialRepliesConcurrent: true,
      sendMessageDelayMs: 25,
      assistantMessageStartAfterPartials: true,
      dispatchReplyPayload: { text: "new message" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ text: "old one" }),
      )
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ text: "new message" }),
      )
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({ text: "old one stale" }),
        }),
      )
    })

    await handle.stop()
  })

  it("keeps text, media, and actions live from cumulative partial payloads", async () => {
    const mediaUrl = "https://example.com/live-image.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6716n,
        message: {
          id: 5716n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6716": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "Here is the image", mediaUrls: [mediaUrl] },
        { text: "Here is the image, ready now", mediaUrls: [mediaUrl] },
      ],
      partialRepliesConcurrent: true,
      dispatchReplyPayload: {
        text: "Here is the image, ready now",
        mediaUrls: [mediaUrl],
        channelData: {
          telegram: {
            buttons: [[{ text: "Open", callback_data: "open:image" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const textSends = harness.calls.sendMessage.mock.calls.filter((call) => call[0]?.media == null)
      const mediaSends = harness.calls.sendMessage.mock.calls.filter((call) => call[0]?.media != null)
      expect(textSends).toHaveLength(1)
      expect(textSends[0]?.[0]).toEqual(expect.objectContaining({ text: "Here is the image" }))
      expect(mediaSends).toHaveLength(1)
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(1)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            text: "Here is the image, ready now",
            actions: expect.any(Object),
          }),
        }),
      )
    })
    await handle.stop()
  })

  it("finalizes an early media companion with its final caption and actions", async () => {
    const mediaUrl = "https://example.com/early-companion.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6720n,
        message: {
          id: 5720n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6720": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ mediaUrls: [mediaUrl] }, { mediaUrls: [mediaUrl] }],
      dispatchReplyPayload: {
        text: "Final caption",
        mediaUrls: [mediaUrl],
        channelData: {
          telegram: {
            buttons: [[{ text: "Open", callback_data: "open:companion" }]],
          },
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const mediaSends = harness.calls.sendMessage.mock.calls.filter((call) => call[0]?.media != null)
      expect(mediaSends).toHaveLength(1)
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(1)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 1n,
            text: "Final caption",
            actions: expect.any(Object),
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("leaves a local file in partial replies to the final reply, and never names its folder", async () => {
    const staged = "/Users/owner/.openclaw/media/outbound/clip.mov"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{ kind: "message.new", chatId: 6723n, message: { id: 5723n, date: 1_700_000_007n, fromId: 42n, message: "dm" } }],
      chats: { "6723": { kind: "direct", title: "Alice" } },
      mediaLoadErrors: { [staged]: new Error("disk error") },
      partialReplies: [{ text: "Here", mediaUrls: ["./clip.mov"] }],
      dispatchReplyPayload: { text: "Here", mediaUrls: [staged, "/tmp/chart.png"] },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledTimes(3))
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage.mock.calls.map(([input]) => input.text)).toEqual([
        "Here", "I couldn't attach clip.mov", undefined,
      ])
    } finally { await handle.stop() }
  })

  it("uses a partial media payload's explicit reply target", async () => {
    const mediaUrl = "https://example.com/reply-target.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6721n,
        message: {
          id: 5721n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6721": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ mediaUrls: [mediaUrl], replyToId: "9123" }],
      dispatchReplyPayload: { mediaUrls: [mediaUrl], replyToId: "9123" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          media: expect.any(Object),
          replyToMsgId: 9123n,
        }),
      )
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(1)
    })

    await handle.stop()
  })

  it("scopes identical media URLs to assistant-message boundaries", async () => {
    const mediaUrl = "https://example.com/repeated-across-answers.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6722n,
        message: {
          id: 5722n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6722": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ mediaUrls: [mediaUrl] }],
      assistantMessageStartAfterPartials: true,
      dispatchReplyPayload: { mediaUrls: [mediaUrl] },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const mediaSends = harness.calls.sendMessage.mock.calls.filter((call) => call[0]?.media != null)
      expect(mediaSends).toHaveLength(2)
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(2)
    })

    await handle.stop()
  })

  it("settles early media before rotating to the next assistant message", async () => {
    const mediaUrl = "https://example.com/slow-boundary.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6723n,
        message: {
          id: 5723n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6723": { kind: "direct", title: "Alice" },
      },
      mediaLoadDelayMs: 50,
      partialReplies: [{ mediaUrls: [mediaUrl] }],
      assistantMessageStartAfterPartials: true,
      dispatchReplyPayload: { text: "next assistant message" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage.mock.calls[0]?.[0]?.media).toBeDefined()
      expect(harness.calls.sendMessage.mock.calls[1]?.[0]).toEqual(
        expect.objectContaining({ text: "next assistant message" }),
      )
    })

    await handle.stop()
  })

  it("commits streamed media in payload order", async () => {
    const firstUrl = "https://example.com/first-slow.png"
    const secondUrl = "https://example.com/second-fast.png"
    const completionOrder: string[] = []
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6724n,
        message: {
          id: 5724n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: { "6724": { kind: "direct", title: "Alice" } },
      mediaLoadDelayMsByUrl: {
        [firstUrl]: 30,
        [secondUrl]: 1,
      },
      mediaLoadCompletionLog: completionOrder,
      partialReplies: [{ mediaUrls: [firstUrl, secondUrl] }],
      dispatchReplyPayload: { mediaUrls: [firstUrl, secondUrl] },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(2)
      expect(completionOrder).toEqual([firstUrl, secondUrl])
    })

    await handle.stop()
  })

  it("streams completed Markdown image syntax through the normal rich edit path", async () => {
    const partialText = "![Chart](https://example.com/chart.png)"
    const finalText = `${partialText}\n\nUpdated live.`
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6717n,
        message: {
          id: 5717n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6717": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: partialText }],
      dispatchReplyPayload: { text: finalText },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: partialText, parseMarkdown: true }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({ text: finalText, parseMarkdown: true }),
        }),
      )
    })

    await handle.stop()
  })

  it("applies actions when a partial producer supplies them", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6718n,
        message: {
          id: 5718n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6718": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{
        text: "Choose now",
        channelData: {
          telegram: {
            buttons: [[{ text: "Choose", callback_data: "choose:now" }]],
          },
        },
      }],
      delayBeforeReplyPayloadMs: 350,
      dispatchReplyPayload: { text: "Choose now" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "Choose now",
          actions: expect.any(Object),
        }),
      )
    })

    await handle.stop()
  })

  it("falls back once for repeated partial media without stopping text updates", async () => {
    const mediaUrl = "https://example.com/unavailable.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6719n,
        message: {
          id: 5719n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6719": { kind: "direct", title: "Alice" },
      },
      mediaLoadErrors: { [mediaUrl]: new Error("media unavailable") },
      partialReplies: [
        { text: "Working", mediaUrls: [mediaUrl] },
        { text: "Working, still responsive", mediaUrls: [mediaUrl] },
      ],
      partialRepliesConcurrent: true,
      dispatchReplyPayload: {
        text: "Working, still responsive",
        mediaUrls: [mediaUrl],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const textCalls = harness.calls.sendMessage.mock.calls.map((call) => call[0]?.text)
      expect(textCalls.filter((text) => text === "Working")).toHaveLength(1)
      expect(textCalls.filter((text) => typeof text === "string" && text.includes(`Attachment: ${mediaUrl}`))).toHaveLength(1)
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({ text: "Working, still responsive" }),
        }),
      )
    })

    await handle.stop()
  })

  it("does not resend partial media after an unknown send outcome", async () => {
    const mediaUrl = "https://example.com/commit-unknown.png"
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6725n,
        message: {
          id: 5725n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: { "6725": { kind: "direct", title: "Alice" } },
      sendMessageErrors: [Object.assign(new Error("deadline expired"), {
        code: "timeout",
      })],
      partialReplies: [{ mediaUrls: [mediaUrl] }, { mediaUrls: [mediaUrl] }],
      dispatchReplyPayload: { mediaUrls: [mediaUrl] },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.uploadFile).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
    })

    await handle.stop()
  })

  it("delivers the final snapshot after an intermediate edit-stream failure", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 6712n,
        message: {
          id: 5712n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: {
        "6712": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "draft one" }, { text: "draft two" }],
      partialReplyDelayMs: 300,
      editMessageErrors: [new Error("transient edit failure")],
      dispatchReplyPayload: { text: "final answer" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const editCalls = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8)
      expect(editCalls).toHaveLength(2)
      expect(editCalls.at(-1)?.[1]).toEqual(expect.objectContaining({
        oneofKind: "editMessage",
        editMessage: expect.objectContaining({ text: "final answer" }),
      }))
    })

    await handle.stop()
  })

  it("falls back to the final text after a definite streamed edit rejection", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 67120n,
        message: {
          id: 57120n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: { "67120": { kind: "direct", title: "Alice" } },
      partialReplies: [{ text: "draft answer" }],
      editMessageErrors: [new Error("edit rejected before execution")],
      dispatchReplyPayload: { text: "complete final answer" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ text: "complete final answer", parseMarkdown: true }),
      )
    })

    await handle.stop()
  })

  it("does not duplicate a streamed draft when its initial send outcome is unknown", async () => {
    const commitUnknown = Object.assign(new Error("sdk wrapper"), {
      cause: Object.assign(new Error("response lost after dispatch"), {
        code: "commit-outcome-unknown",
      }),
    })
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 67121n,
        message: {
          id: 57121n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: { "67121": { kind: "direct", title: "Alice" } },
      sendMessageErrors: [commitUnknown],
      partialReplies: [{ text: "draft answer" }],
      dispatchReplyPayload: { text: "complete final answer" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "draft answer" }),
      )
    })

    await handle.stop()
  })

  it("does not leak an unknown initial-send receipt across assistant-message boundaries", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [{
        kind: "message.new",
        chatId: 67122n,
        message: {
          id: 57122n,
          date: 1_700_000_007n,
          fromId: 42n,
          message: "dm",
        },
      }],
      chats: { "67122": { kind: "direct", title: "Alice" } },
      sendMessageErrors: [Object.assign(new Error("response lost after dispatch"), {
        code: "commit-outcome-unknown",
      })],
      partialReplies: [{ text: "first assistant draft" }],
      assistantMessageStartAfterPartials: true,
      dispatchReplyPayload: { text: "second assistant answer" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ text: "second assistant answer" }),
      )
    })

    await handle.stop()
  })

  it("rotates streamed edit messages on assistant message boundaries", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 670n,
          message: {
            id: 5701n,
            date: 1_700_000_010n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "670": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first update\n\n" }],
      dispatchReplyPayloads: [{ text: "first update" }, { text: "second update" }],
      assistantMessageStartBeforePayloadIndexes: [1],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(typeof args?.replyOptions?.onAssistantMessageStart).toBe("function")
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          chatId: 670n,
          text: "first update",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          chatId: 670n,
          text: "second update",
        }),
      )
    })

    await handle.stop()
  })

  it("rotates streamed edit messages on tool-start boundaries", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 671n,
          message: {
            id: 5702n,
            date: 1_700_000_011n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "671": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first update\n\n" }],
      dispatchReplyPayloads: [{ text: "first update" }, { text: "second update" }],
      toolStartBeforePayloadIndexes: [1],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(typeof args?.replyOptions?.onToolStart).toBe("function")
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          chatId: 671n,
          text: "first update",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          chatId: 671n,
          text: "second update",
        }),
      )
    })

    await handle.stop()
  })

  it("holds a block-streamed widget until it closes", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 673n,
          message: { id: 5704n, date: 1_700_000_012n, fromId: 42n, message: "chart please" },
        },
      ],
      chats: {
        "673": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayloads: [
        { text: 'Revenue grew.\n\n<iframe title="Q3" id="q3" height="300">\n<div class="card">' },
        { text: "<p>Chart</p>" },
        { text: "</div>\n</iframe>\n\nDone." },
      ],
      payloadInfoKinds: ["block", "block", "block"],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
    })
    expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ chatId: 673n, text: "Revenue grew." }),
    )
    expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        chatId: 673n,
        text: '<iframe title="Q3" id="q3" height="300">\n<div class="card">\n<p>Chart</p>\n</div>\n</iframe>\n\nDone.',
      }),
    )

    await handle.stop()
  })

  it("flushes a widget that never closes when the reply ends", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 674n,
          message: { id: 5705n, date: 1_700_000_012n, fromId: 42n, message: "chart please" },
        },
      ],
      chats: {
        "674": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayloads: [{ text: 'Intro\n\n<iframe title="Q3">\n<p>cut off' }],
      payloadInfoKinds: ["block"],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
    })
    expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: "Intro" }))
    expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ text: '<iframe title="Q3">\n<p>cut off' }),
    )

    await handle.stop()
  })

  it("keeps an unfinished widget out of partial previews", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 675n,
          message: { id: 5706n, date: 1_700_000_012n, fromId: 42n, message: "chart please" },
        },
      ],
      chats: {
        "675": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: 'Intro\n\n<iframe title="Q3">\n<div>' }],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 675n, text: "Intro" }),
      )
    })
    for (const call of harness.calls.sendMessage.mock.calls) {
      expect(String((call[0] as { text?: string }).text)).not.toContain("<iframe")
    }

    await handle.stop()
  })

  it("splits repeated final payloads into separate messages when stream boundaries are absent", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 672n,
          message: {
            id: 5703n,
            date: 1_700_000_012n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "672": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first update\n\n" }],
      dispatchReplyPayloads: [{ text: "first update" }, { text: "second update" }],
      payloadInfoKinds: ["final", "final"],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          chatId: 672n,
          text: "first update",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          chatId: 672n,
          text: "second update",
        }),
      )
    })

    await handle.stop()
  })

  it("reports a sent text payload as visible to the OpenClaw dispatcher", async () => {
    const deliveryResults: unknown[] = []
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6721n,
          message: {
            id: 57031n,
            date: 1_700_000_013n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6721": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: { text: "visible answer" },
      deliveryResults,
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitForMockPromise(harness.calls.dispatchReply)
    expect(deliveryResults).toEqual([{ visibleReplySent: true }])

    await handle.stop()
  })

  it("sends a fallback reply when dispatch skips non-silently and nothing is delivered", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 673n,
          message: {
            id: 5704n,
            date: 1_700_000_013n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "673": { kind: "direct", title: "Alice" },
      },
      skipInfos: [{ reason: "policy" }],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 673n,
          text: "No response generated. Please try again.",
        }),
      )
    })

    await handle.stop()
  })

  it("keeps a completed dispatch without a delivery callback silent", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 674n,
          message: {
            id: 5705n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "674": { kind: "direct", title: "Alice" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitForMockPromise(harness.calls.dispatchReply)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it.each([
    { target: "chat:7", messageId: 901n, fallback: false },
    { target: "user:42", messageId: 901n, fallback: false },
    { target: "chat:8", messageId: 901n, fallback: true },
    { target: "chat:7", messageId: null, fallback: true },
  ])("uses the widget receipt for the current turn ($target, $messageId)", async ({ target, messageId, fallback }) => {
    const warning = "⚠️ Couldn't answer that. Try again."
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 7n, message: { id: 18n, date: 1_700_000_000n, fromId: 42n, message: "Show a widget" } }],
      chats: { "7": { kind: "direct", title: "Alice" } },
      dispatchReplyBlocker: async ({ ctx }) => {
        const { createInlineWidgetPresenter } = await import("./widget-presenter.js")
        const presenter = createInlineWidgetPresenter({
          readConfig: () => ({ channels: { inline: { token: "test-token" } } }),
          createClient: () => ({ connect: async () => {}, close: async () => {}, sendMessage: async () => ({ messageId }) }),
        })
        await presenter.present({
          document: { kind: "html", html: "<p>Done</p>" }, title: "Result",
          context: { messageChannel: "inline", sessionKey: (ctx as { SessionKey: string }).SessionKey, deliveryContext: { channel: "inline", to: target } },
        })
      },
      dispatchReplyPayload: { text: warning, isError: true },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {}, account: buildAccount({ dmPolicy: "open" }), runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
    })
    try {
      await handle.done
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(fallback ? 1 : 0)
    } finally { await handle.stop() }
  })

  it.each([
    ["deliberate silence", { deliberateSilentTerminalReply: true }],
    ["observed source delivery", { observedReplyDelivery: true }],
    ["a queued final", { queuedFinal: true }],
    ["a host-delivered fallback", { noVisibleReplyFallbackDelivered: true }],
  ] as const)("does not duplicate %s after a non-silent callback", async (_label, dispatchReplyResult) => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6741n,
          message: {
            id: 57051n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6741": { kind: "direct", title: "Alice" },
      },
      skipInfos: [{ reason: "policy" }],
      dispatchReplyResult,
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitForMockPromise(harness.calls.dispatchReply)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it.each([
    ["observed source delivery", { observedReplyDelivery: true }],
    ["a host-delivered fallback", { noVisibleReplyFallbackDelivered: true }],
    ["a locally delivered reply", {}],
    ["a settled visible receipt", { settledReceipt: { anyVisibleDelivered: true, counts: {} } }],
    ["host tool delivery", { counts: { tool: 1 } }],
    ["host block delivery", { counts: { block: 1 } }],
    ["host final delivery", { counts: { final: 1 } }],
    ["delivery before dispatch throws", {}],
    ["a turn steered into the active run", { deferredToActiveRun: "steer" }],
    ["a followup accepted by the active run", { deferredToActiveRun: "followup" }],
  ] as const)("does not append an empty-response error after %s and a later failure", async (label, dispatchReplyResult) => {
    const localReply = label === "a locally delivered reply"
    const harness = await setupMonitorHarness({
      events: [{
        kind: "message.new",
        chatId: 6741n,
        message: { id: 57051n, date: 1_700_000_014n, fromId: 42n, message: "dm" },
      }],
      chats: { "6741": { kind: "direct", title: "Alice" } },
      ...(localReply ? { dispatchReplyPayload: { text: "Here is the answer." } } : {}),
      ...(label === "delivery before dispatch throws" ? {
        observedDeliveryBeforeDispatchError: true,
        dispatchReplyErrors: [new Error("failure after successful delivery")],
      } : {}),
      skipInfos: [{ reason: "empty" }],
      dispatchErrorInfos: [{ kind: "final" }],
      dispatchReplyResult,
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    if (label === "delivery before dispatch throws") {
      await expect(waitForMockPromise(harness.calls.dispatchReply)).rejects.toThrow("failure after successful delivery")
    } else {
      await waitForMockPromise(harness.calls.dispatchReply)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(harness.calls.sendMessage).toHaveBeenCalledTimes(localReply ? 1 : 0)
    if (localReply) {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Here is the answer." }),
      )
    }
    await handle.stop()
  })

  it.each([false, true])("suppresses message-tool-only silence when fallback eligibility is %s", async (eligible) => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6742n,
          message: {
            id: 57052n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6742": { kind: "direct", title: "Alice" },
      },
      skipInfos: [{ reason: "empty" }],
      dispatchReplyResult: { sourceReplyDeliveryMode: "message_tool_only", noVisibleReplyFallbackEligible: eligible },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitForMockPromise(harness.calls.dispatchReply)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it.each([false, true])("honors host send-policy denial when delivery failure is %s", async (failed) => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 6742n, message: {
        id: 57052n, date: 1_700_000_014n, fromId: 42n, message: "dm",
      } }],
      chats: { "6742": { kind: "direct", title: "Alice" } },
      skipInfos: [{ reason: "empty" }],
      ...(failed ? { dispatchErrorInfos: [{ kind: "final" }] } : {}),
      dispatchReplyResult: { sendPolicyDenied: true, noVisibleReplyFallbackEligible: true },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitForMockPromise(harness.calls.dispatchReply)
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally {
      await handle.stop()
    }
  })

  it("recovers only when the host declares a no-visible-response fallback eligible", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6743n,
          message: {
            id: 57053n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6743": { kind: "direct", title: "Alice" },
      },
      dispatchReplyResult: { noVisibleReplyFallbackEligible: true },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6743n,
          text: "No response generated. Please try again.",
        }),
      )
    })

    await handle.stop()
  })

  it.each([
    { queuedFinal: true },
    { queuedFinal: true, counts: { final: 1 }, settledReceipt: { anyVisibleDelivered: false, counts: {} } },
  ])("retains a real failure fallback without confirmed delivery: %j", async (receipt) => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6744n,
          message: {
            id: 57054n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6744": { kind: "direct", title: "Alice" },
      },
      skipInfos: [{ reason: "empty" }],
      dispatchErrorInfos: [{ kind: "final" }],
      dispatchReplyResult: {
        ...receipt,
        sourceReplyDeliveryMode: "message_tool_only",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6744n,
          text: "No response generated. Please try again.",
        }),
      )
    })

    await handle.stop()
  })

  it("preserves an explicit silent skip without sending a fallback", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 675n,
          message: {
            id: 5706n,
            date: 1_700_000_015n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "675": { kind: "direct", title: "Alice" },
      },
      skipInfos: [{ reason: "silent" }],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitForMockPromise(harness.calls.dispatchReply)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("retries a transient reply session initialization conflict", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 676n,
          message: {
            id: 5707n,
            date: 1_700_000_016n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "676": { kind: "direct", title: "Alice" },
      },
      dispatchReplyErrors: [
        new Error("reply session initialization conflicted for agent:main:inline:direct:42"),
      ],
      dispatchReplyPayload: { text: "Recovered reply" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 676n,
          text: "Recovered reply",
        }),
      )
    })

    await handle.stop()
  })

  it("suppresses reasoning-only final payloads without fallback chat text", async () => {
    const deliveryResults: unknown[] = []
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 674n,
          message: {
            id: 5705n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "674": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayloads: [
        { text: "Reasoning:\nprivate chain of thought" },
        { text: "<think>private chain of thought</think>" },
      ],
      deliveryResults,
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
    })
    await waitForMockPromise(harness.calls.dispatchReply)

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    expect(deliveryResults).toEqual([
      { visibleReplySent: false, suppression: { reason: "no_visible_result" } },
      { visibleReplySent: false, suppression: { reason: "no_visible_result" } },
    ])

    await handle.stop()
  })

  it("suppresses copied OpenClaw runtime heartbeat context", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6741n,
          message: {
            id: 57051n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6741": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: [
          "OpenClaw runtime context for the immediately preceding user message.",
          "This context is runtime-generated, not user-authored. Keep internal details private.",
          "",
          "Read HEARTBEAT.md if it exists (workspace context). Follow it strictly. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply HEARTBEAT_OK.",
          "When reading HEARTBEAT.md, use workspace file /workspace/support/HEARTBEAT.md (exact case). Do not read docs/heartbeat.md.",
          "Current time: Sunday, May 10th, 2026 - 5:39 AM (America/Vancouver) / 2026-05-10 12:39 UTC",
        ].join("\n"),
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
    })
    await waitForMockPromise(harness.calls.dispatchReply)

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("strips copied OpenClaw runtime context before sending visible text", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6742n,
          message: {
            id: 57052n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6742": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: [
          "OpenClaw runtime context for the immediately preceding user message.",
          "This context is runtime-generated, not user-authored. Keep internal details private.",
          "",
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
          "secret runtime context",
          "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
          "",
          "Visible reply.",
        ].join("\n"),
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6742n,
          text: "Visible reply.",
        }),
      )
    })

    await handle.stop()
  })

  it("suppresses heartbeat ack payloads without fallback chat text", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6743n,
          message: {
            id: 57053n,
            date: 1_700_000_014n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6743": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "HEARTBEAT_OK",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
    })
    await waitForMockPromise(harness.calls.dispatchReply)

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("strips reasoning tags from mixed final payloads before sending chat text", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 675n,
          message: {
            id: 5706n,
            date: 1_700_000_015n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "675": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "<think>private chain of thought</think>\n\nVisible answer",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 675n,
          text: "Visible answer",
        }),
      )
    })

    await handle.stop()
  })

  it("preserves literal reasoning tags inside code blocks", async () => {
    const text = "Use `<think>example</think>` literally."
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6751n,
          message: {
            id: 57061n,
            date: 1_700_000_018n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6751": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: { text },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6751n,
          text,
        }),
      )
    })

    await handle.stop()
  })

  it("sends media without suppressed reasoning captions", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 6752n,
          message: {
            id: 57062n,
            date: 1_700_000_019n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6752": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "<think>private chain of thought</think>",
        mediaUrl: "https://example.com/image.png",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6752n,
          media: {
            kind: "photo",
            photoId: 200n,
          },
        }),
      )
    })

    expect(harness.calls.sendMessage.mock.calls[0]?.[0]?.text).toBeUndefined()

    await handle.stop()
  })

  it("does not send partial reasoning tag prefixes during edit streaming", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 6753n,
          message: {
            id: 57063n,
            date: 1_700_000_020n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "6753": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "<thi\n\n" },
        { text: "<think>private chain of thought</think>\n\nVisible answer\n\n" },
      ],
      dispatchReplyPayload: {
        text: "<think>private chain of thought</think>\n\nVisible answer",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 6753n,
          text: "Visible answer",
        }),
      )
    })

    const sentTexts = harness.calls.sendMessage.mock.calls
      .map((call) => call[0]?.text)
      .filter((text): text is string => typeof text === "string")
    expect(sentTexts).not.toContain("<thi")

    await handle.stop()
  })

  it("does not expose reasoning streams in mentioned group edit streaming", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 676n,
          message: {
            id: 5707n,
            date: 1_700_000_016n,
            fromId: 42n,
            message: "@Boba check payroll",
            mentioned: true,
          },
        },
      ],
      chats: {
        "676": { kind: "group", title: "Ops" },
      },
      reasoningReplies: [{ text: "Reasoning:\nprivate chain of thought" }],
      dispatchReplyPayload: {
        text: "Visible answer",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        streamViaEditMessage: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      const args = harness.calls.dispatchReply.mock.calls[0]?.[0]
      expect(args?.replyOptions?.onReasoningStream).toBeUndefined()
      expect(args?.replyOptions?.onReasoningEnd).toBeUndefined()
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 676n,
          text: "Visible answer",
        }),
      )
    })

    await handle.stop()
  })

  it("suppresses payloads explicitly marked as reasoning", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 677n,
          message: {
            id: 5708n,
            date: 1_700_000_017n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "677": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "private chain of thought",
        isReasoning: true,
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
    })
    await waitForMockPromise(harness.calls.dispatchReply)

    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("serializes concurrent partial snapshots so the first paragraph sends only once", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 68n,
          message: {
            id: 5800n,
            date: 1_700_000_008n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "68": { kind: "direct", title: "Alice" },
      },
      partialReplies: [
        { text: "first paragraph\n\n" },
        { text: "first paragraph\n\nsecond" },
        { text: "first paragraph\n\nsecond paragraph" },
      ],
      partialRepliesConcurrent: true,
      sendMessageDelayMs: 25,
      dispatchReplyPayload: {
        text: "first paragraph\n\nsecond paragraph",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 68n,
          text: "first paragraph",
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            text: "first paragraph\n\nsecond paragraph",
            parseMarkdown: true,
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("reconstructs multi-chunk final text into the streamed message instead of overwriting with the last chunk", async () => {
    const harness = await setupMonitorHarness({
      agentOutputMode: OUTPUT_FRIENDLY,
      events: [
        {
          kind: "message.new",
          chatId: 69n,
          message: {
            id: 5900n,
            date: 1_700_000_009n,
            fromId: 42n,
            message: "dm",
          },
        },
      ],
      chats: {
        "69": { kind: "direct", title: "Alice" },
      },
      partialReplies: [{ text: "first paragraph\n\n" }],
      dispatchReplyPayloads: [
        { text: "first paragraph\n\nsecond " },
        { text: "paragraph\n\nthird paragraph" },
      ],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", streamViaEditMessage: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 69n,
          text: "first paragraph",
        }),
      )
      const editCalls = harness.calls.invokeRaw.mock.calls.filter((call) => call[0] === 8)
      expect(editCalls.length).toBeGreaterThanOrEqual(2)
      expect(editCalls.at(-1)?.[1]).toEqual(
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            text: "first paragraph\n\nsecond paragraph\n\nthird paragraph",
            parseMarkdown: true,
          }),
        }),
      )
    })

    await handle.stop()
  })

  it("honors channels.inline.groups.*.requireMention overrides", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 6001n,
            date: 1_700_000_005n,
            fromId: 51n,
            message: "no mention but allowed",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "group reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "88": {
                requireMention: false,
              },
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group reply",
        }),
      )
    })

    await handle.stop()
  })

  it("routes allowlisted Inline groups without requiring groupAllowFrom senders", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60011n,
            date: 1_700_000_011n,
            fromId: 51n,
            message: "allowed by group route",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "group allowlist reply",
      },
    })

    const cfg = {
      channels: {
        inline: {
          groups: {
            "chat:88": {
              requireMention: false,
            },
          },
        },
      },
    } as any

    const handle = await harness.monitorInlineProvider({
      cfg,
      account: buildAccount({
        groupPolicy: "allowlist",
        allowFrom: ["99"],
        groupAllowFrom: [],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group allowlist reply",
        }),
      )
    })

    await handle.stop()
  })

  it("uses per-group allowFrom as the sender gate for Inline groups", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60016n,
            date: 1_700_000_016n,
            fromId: 51n,
            message: "allowed by group sender override",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "group sender override reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "chat:88": {
                requireMention: false,
                allowFrom: ["51"],
              },
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        groupAllowFrom: ["99"],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group sender override reply",
        }),
      )
    })

    await handle.stop()
  })

  it("does not let global groupAllowFrom bypass a per-group allowFrom override", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60017n,
            date: 1_700_000_017n,
            fromId: 52n,
            message: "blocked by group sender override",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "chat:88": {
                requireMention: false,
                allowFrom: ["51"],
              },
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        groupAllowFrom: ["*"],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log,
    })

    await waitFor(() => {
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group sender=52 (groupPolicy=allowlist)"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("does not let a native mention bypass the group chat allowlist", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60018n,
            date: 1_700_000_018n,
            fromId: 51n,
            message: "@inlinebot howdy",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "native mention reply",
      },
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        groupAllowFrom: [],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log,
    })

    await waitFor(() => {
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group chat=88 (groupPolicy=allowlist)"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("allows Inline group senders from access groups in groupAllowFrom", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60013n,
            date: 1_700_000_013n,
            fromId: 51n,
            message: "allowed by access group",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "group access reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        accessGroups: {
          operators: {
            type: "message.senders",
            members: { inline: ["51"] },
          },
        },
        channels: {
          inline: {
            groups: {
              "chat:88": {
                requireMention: false,
              },
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        groupAllowFrom: ["accessGroup:operators"],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group access reply",
        }),
      )
    })

    await handle.stop()
  })

  it("drops non-allowlisted Inline groups without a native mention even when another group is configured", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60012n,
            date: 1_700_000_012n,
            fromId: 51n,
            message: "not in allowlist",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    const handle = await harness.monitorInlineProvider({
      cfg: {
        channels: {
          inline: {
            groups: {
              "99": {
                requireMention: false,
              },
            },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        groupAllowFrom: [],
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log,
    })

    await waitFor(() => {
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group chat=88 (groupPolicy=allowlist)"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("ignores word matches such as the agent's name; only structured Inline mentions wake it", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60015n,
            date: 1_700_000_055n,
            fromId: 51n,
            message: "hey boba, can you check this?",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      mentionRegexes: [/boba/i],
      dispatchReplyPayload: {
        text: "on it",
      },
    })

    const runtimeLog = vi.fn()
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: runtimeLog, error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtimeLog).toHaveBeenCalledWith(expect.stringContaining("inline: drop group chat 88 (no mention)"))
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("never wakes the agent on service notices, new or edited", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 71n,
          message: {
            id: 60101n,
            date: 1_700_000_055n,
            fromId: 42n,
            message: "Alice linked a thread",
            serviceMessage: { event: { oneofKind: "threadBacklink", threadBacklink: {} } },
          },
        },
        {
          kind: "message.edit",
          chatId: 71n,
          message: {
            id: 60101n,
            date: 1_700_000_056n,
            fromId: 42n,
            message: "Alice linked a thread",
            raw: { serviceMessage: { event: {} } },
          },
        },
        {
          kind: "message.new",
          chatId: 71n,
          message: {
            id: 60102n,
            date: 1_700_000_057n,
            fromId: 42n,
            message: "real question",
          },
        },
      ],
      chats: {
        "71": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: { text: "answer" },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    })
    const ctx = harness.calls.dispatchReply.mock.calls[0]?.[0]?.ctx
    expect(ctx?.MessageSid).toBe("60102")
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("includes prior skipped group messages from chat history when a later message mentions the bot", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60020n,
            date: 1_700_000_060n,
            fromId: 51n,
            message: "context before mention",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60021n,
            date: 1_700_000_061n,
            fromId: 51n,
            message: "@inlinebot can you summarize?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 60020n,
            date: 1_700_000_060n,
            fromId: 51n,
            message: "context before mention",
          },
          {
            id: 60021n,
            date: 1_700_000_061n,
            fromId: 51n,
            message: "@inlinebot can you summarize?",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot can you summarize?",
          BodyForAgent: expect.stringContaining("can you summarize?"),
          InboundHistory: [
            expect.objectContaining({
              sender: "user:51",
              body: "context before mention",
            }),
          ],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "summary",
        }),
      )
    })

    await handle.stop()
  })

  it("strips the active Inline bot mention from agent prompt bodies", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60022n,
            date: 1_700_000_062n,
            fromId: 51n,
            message: "@inlinebot can you summarize?",
            mentioned: true,
            entities: {
              entities: [
                {
                  type: 1,
                  offset: 0n,
                  length: 10n,
                  entity: {
                    oneofKind: "mention",
                    mention: { userId: 777n },
                  },
                },
              ],
            },
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      const ctx = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      expect(ctx).toEqual(
        expect.objectContaining({
          RawBody: "@inlinebot can you summarize?",
          CommandBody: "@inlinebot can you summarize?",
          WasMentioned: true,
          ExplicitlyMentionedBot: true,
          MentionedUserIds: ["777"],
          MentionSource: "explicit_bot",
        }),
      )
      expect(ctx.Body).toContain("can you summarize?")
      expect(ctx.Body).toContain("@inlinebot")
      expect(ctx.BodyForAgent).toContain("can you summarize?")
      expect(ctx.BodyForAgent).not.toContain("@inlinebot")
    })

    await handle.stop()
  })

  it("includes recent chat history on a first mention even when pending history is empty", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60031n,
            date: 1_700_000_071n,
            fromId: 51n,
            message: "@inlinebot can you catch up?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 60028n,
            date: 1_700_000_068n,
            fromId: 52n,
            message: "we changed the deployment config",
          },
          {
            id: 60029n,
            date: 1_700_000_069n,
            fromId: 53n,
            message: "staging looks stable now",
          },
          {
            id: 60030n,
            date: 1_700_000_070n,
            fromId: 51n,
            message: "can someone summarize this for the bot?",
          },
          {
            id: 60031n,
            date: 1_700_000_071n,
            fromId: 51n,
            message: "@inlinebot can you catch up?",
          },
        ],
      },
      dispatchReplyPayload: {
        text: "caught up",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot can you catch up?",
          BodyForAgent: expect.stringContaining("can you catch up?"),
          InboundHistory: [
            expect.objectContaining({
              sender: "user:52",
              body: "we changed the deployment config",
            }),
            expect.objectContaining({
              sender: "user:53",
              body: "staging looks stable now",
            }),
            expect.objectContaining({
              sender: "user:51",
              body: "can someone summarize this for the bot?",
            }),
          ],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "caught up",
        }),
      )
    })

    await handle.stop()
  })

  it("does not stall on a first mention when both pending history and fetched chat history are empty", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60040n,
            date: 1_700_000_080n,
            fromId: 51n,
            message: "@inlinebot are you here?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [],
      },
      dispatchReplyPayload: {
        text: "yes",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot are you here?",
          BodyForAgent: expect.stringContaining("are you here?"),
          InboundHistory: [],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "yes",
        }),
      )
    })

    await handle.stop()
  })

  it("stores skipped group messages as pending context and reuses them on mention when chat history is empty", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61000n,
            date: 1_700_000_070n,
            fromId: 51n,
            message: "we deployed to staging and saw an error",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61001n,
            date: 1_700_000_071n,
            fromId: 51n,
            message: "@inlinebot can you summarize what happened?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot can you summarize what happened?",
          BodyForAgent: expect.stringContaining("can you summarize what happened?"),
          InboundHistory: [
            expect.objectContaining({
              sender: "user:51",
              body: "we deployed to staging and saw an error",
            }),
          ],
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "summary",
        }),
      )
    })

    await handle.stop()
  })

  it("keeps skipped pending context entries when Inline reuses a message id with a newer date", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61000n,
            date: 1_700_000_070n,
            fromId: 51n,
            message: "tail message before delete",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61000n,
            date: 1_700_000_071n,
            fromId: 52n,
            message: "new message reused the tail id",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61001n,
            date: 1_700_000_072n,
            fromId: 51n,
            message: "@inlinebot what did we miss?",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot what did we miss?",
          InboundHistory: [
            expect.objectContaining({
              sender: "user:51",
              body: "tail message before delete",
            }),
            expect.objectContaining({
              sender: "user:52",
              body: "new message reused the tail id",
            }),
          ],
        }),
      )
    })

    await handle.stop()
  })

  it("stores skipped attachment-only messages as media-aware pending context", async () => {
    const longMediaUrl = `https://cdn.inline.chat/pending-photo.jpg?token=${"a".repeat(420)}`
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61010n,
            date: 1_700_000_072n,
            fromId: 51n,
            message: "",
            mentioned: false,
            media: {
              oneofKind: "photo",
              photo: {
                photo: {
                  id: 904n,
                  sizes: [{ w: 1200, h: 900, size: 22_222, cdnUrl: longMediaUrl }],
                },
              },
            },
          } as any,
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 61011n,
            date: 1_700_000_073n,
            fromId: 51n,
            message: "@inlinebot summarize skipped media",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "@inlinebot summarize skipped media",
          InboundHistory: [
            expect.objectContaining({
              sender: "user:51",
              body: `image attachment: ${longMediaUrl}`,
            }),
          ],
        }),
      )
    })

    await handle.stop()
  })

  it("uses cfg.messages.groupChat.historyLimit for pending mention-gated context when account historyLimit is unset", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 62000n,
            date: 1_700_000_080n,
            fromId: 51n,
            message: "first skipped line",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 62001n,
            date: 1_700_000_081n,
            fromId: 51n,
            message: "second skipped line",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 62002n,
            date: 1_700_000_082n,
            fromId: 51n,
            message: "third skipped line",
            mentioned: false,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 62003n,
            date: 1_700_000_083n,
            fromId: 51n,
            message: "@inlinebot summarize the latest lines",
            mentioned: true,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "summary",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        messages: {
          groupChat: {
            historyLimit: 2,
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          InboundHistory: [
            expect.objectContaining({ body: "second skipped line" }),
            expect.objectContaining({ body: "third skipped line" }),
          ],
        }),
      )
      expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
        expect.objectContaining({
          InboundHistory: expect.arrayContaining([expect.objectContaining({ body: "first skipped line" })]),
        }),
      )
    })

    await handle.stop()
  })

  it("forgets a skipped message that was deleted before the bot is asked", async () => {
    const line = (id: bigint, message: string, mentioned = false) => ({
      kind: "message.new" as const,
      chatId: 88n,
      message: { id, date: 1_700_000_080n + id - 62100n, fromId: 51n, message, mentioned },
    })
    const harness = await setupMonitorHarness({
      events: [
        line(62100n, "kept line"),
        line(62101n, "the password is swordfish"),
        // The same message ID in another chat says nothing about this one.
        { kind: "message.delete", chatId: 89n, messageIds: [62100n] },
        { kind: "message.delete", chatId: 88n, messageIds: [62101n] },
        line(62102n, "@inlinebot summarize the latest lines", true),
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
        "89": { kind: "group", title: "Other Room" },
      },
      dispatchReplyPayload: { text: "summary" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { messages: { groupChat: { historyLimit: 5 } } } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    const context = harness.calls.finalizeInboundContext.mock.calls[0]?.[0] as {
      InboundHistory?: Array<{ body: string }>
    }
    expect(context.InboundHistory?.map((entry) => entry.body)).toEqual(["kept line"])

    await handle.stop()
  })

  it.each(["cleared", "deleted", "edited"])("a skipped message that was %s since is not passed on in its old words", async (how) => {
    const line = (id: bigint, message: string, mentioned = false) => ({
      kind: "message.new" as const,
      chatId: 88n,
      message: { id, date: 1_700_000_080n + id - 62100n, fromId: 51n, message, mentioned },
    })
    const kept = { id: 62102n, date: 1_700_000_082n, fromId: 51n, message: "kept line" }
    const harness = await setupMonitorHarness({
      events: [
        line(62101n, "the password is swordfish"),
        ...(how === "cleared" ? [{ kind: "message.history.clear", chatId: 88n } as any] : []),
        ...(how === "deleted" ? [{ kind: "message.delete" as const, chatId: 88n, messageIds: [62101n] }] : []),
        ...(how === "edited" ? [{ kind: "message.edit", chatId: 88n, message: { ...line(62101n, "never mind").message } } as any] : []),
        line(62102n, "kept line"),
        line(62103n, "@inlinebot summarize the latest lines", true),
      ],
      chats: { "88": { kind: "group", title: "Project Room" } },
      // What the server answers when asked now.
      historyByChat: { "88": [kept, ...(how === "edited" ? [{ id: 62101n, date: 1_700_000_081n, fromId: 51n, message: "never mind" }] : [])] },
      dispatchReplyPayload: { text: "summary" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: { messages: { groupChat: { historyLimit: 5 } } } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    const context = harness.calls.finalizeInboundContext.mock.calls[0]?.[0] as { InboundHistory?: Array<{ body: string }> }
    expect(context.InboundHistory?.map((entry) => entry.body)).toEqual(how === "edited" ? ["never mind", "kept line"] : ["kept line"])
    await handle.stop()
  })

  it.each([
    ["an older message", 5000n, { ReplyToBody: "ship the blue one", ReplyToSender: expect.stringContaining("61") }],
    ["a message the recent history already shows", 7299n, null],
  ])("gives the agent the quoted text of %s", async (_name, replyToMsgId, quote) => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: { id: 7300n, date: 1_700_000_300n, fromId: 51n, message: "@inlinebot do this", mentioned: true, replyToMsgId },
        },
      ],
      chats: { "88": { kind: "group", title: "Project Room" } },
      historyByChat: {
        "88": [
          { id: 7299n, date: 1_700_000_299n, fromId: 61n, message: "a recent line" },
          { id: 7298n, date: 1_700_000_298n, fromId: 61n, message: "another recent line" },
        ],
      },
      olderMessagesByChat: {
        "88": [{ id: 5000n, date: 1_600_000_000n, fromId: 61n, message: "ship the blue one" }],
      },
      dispatchReplyPayload: { text: "done" },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, historyLimit: 2 }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    const context = harness.calls.finalizeInboundContext.mock.calls[0]?.[0] as Record<string, unknown>
    expect(context.ReplyToSenderId).toBe("61")
    if (quote) expect(context).toMatchObject(quote)
    else expect(context).not.toHaveProperty("ReplyToBody")

    await handle.stop()
  })

  it("normalizes targeted bot commands and bypasses mention gating for the active bot", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 6002n,
            date: 1_700_000_006n,
            fromId: 51n,
            message: "/status@inlinebot now",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "command handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          RawBody: "/status@inlinebot now",
          CommandBody: "/status now",
          WasMentioned: true,
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "command handled",
        }),
      )
    })

    await handle.stop()
  })

  it("ignores commands targeted at another bot even in a followed thread", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 6003n,
            date: 1_700_000_007n,
            fromId: 51n,
            message: "/status@otherbot now",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room", dialogFollowMode: 1 },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop command targeted at another bot chat=88"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("does not allow Inline group control commands from DM allowFrom when groupAllowFrom is unset", async () => {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60020n,
            date: 1_700_000_020n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        allowFrom: ["51"],
        groupAllowFrom: [],
      }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop control command (unauthorized) target=51"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("allows Inline group control commands from commands.allowFrom", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60021n,
            date: 1_700_000_021n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "command handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          allowFrom: { inline: ["51"] },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: [],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/status",
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
    })

    await handle.stop()
  })

  it("keeps registered Inline slash commands active when text commands are disabled", async () => {
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60023n,
            date: 1_700_000_023n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      shouldHandleTextCommands,
      dispatchReplyPayload: {
        text: "command handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/status",
          CommandSource: "native",
          CommandTurn: expect.objectContaining({
            kind: "native",
            source: "native",
            authorized: true,
          }),
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "command handled",
        }),
      )
    })

    await handle.stop()
  })

  it("keeps registered Inline skill commands active when text commands are disabled", async () => {
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60025n,
            date: 1_700_000_025n,
            fromId: 51n,
            message: "/deploy",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      shouldHandleTextCommands,
      skillCommands: [{ name: "deploy", description: "Deploy a service." }],
      dispatchReplyPayload: {
        text: "skill handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
          nativeSkills: true,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/deploy",
          CommandSource: "native",
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
    })

    await handle.stop()
  })

  it("keeps registered Inline plugin commands active when text commands are disabled", async () => {
    const hasControlCommand = vi.fn(() => false)
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60026n,
            date: 1_700_000_026n,
            fromId: 51n,
            message: "/threads",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      hasControlCommand,
      shouldHandleTextCommands,
      pluginCommands: [{ name: "threads", description: "Set Inline reply-thread mode." }],
      dispatchReplyPayload: {
        text: "plugin handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/threads",
          CommandSource: "native",
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
    })

    await handle.stop()
  })

  it("handles built-in Inline plugin commands when the host command registry is empty", async () => {
    const hasControlCommand = vi.fn(() => false)
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60029n,
            date: 1_700_000_029n,
            fromId: 51n,
            message: "/threads",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      hasControlCommand,
      shouldHandleTextCommands,
      pluginCommands: [],
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: expect.stringContaining("Reply threads in this chat: Auto."),
          actions: expect.objectContaining({
            rows: expect.any(Array),
          }),
          parseMarkdown: true,
        }),
      )
    })

    await handle.stop()
  })

  it("honors channels.inline.commands.native when account commands only override native skills", async () => {
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60028n,
            date: 1_700_000_028n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      shouldHandleTextCommands,
      dispatchReplyPayload: {
        text: "command handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          native: false,
          text: false,
        },
        channels: {
          inline: {
            commands: { native: true },
          },
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
        commands: { nativeSkills: false },
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/status",
          CommandSource: "native",
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
    })

    await handle.stop()
  })

  it("keeps registered Inline plugin command button callbacks active when text commands are disabled", async () => {
    const hasControlCommand = vi.fn(() => false)
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.action.invoke",
          chatId: 88n,
          interactionId: 44n,
          messageId: 60027n,
          actorUserId: 51n,
          actionId: "threads-status",
          data: new TextEncoder().encode("/threads status"),
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [{ id: 60027n, date: 1_700_000_027n, fromId: 777n, message: "Thread reply mode?" }],
      },
      hasControlCommand,
      shouldHandleTextCommands,
      pluginCommands: [{ name: "threads", description: "Set Inline reply-thread mode." }],
      dispatchReplyPayload: {
        text: "plugin button handled",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.answerMessageAction).toHaveBeenCalledWith({ interactionId: 44n })
      expect(shouldHandleTextCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "inline",
          commandSource: "native",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          CommandBody: "/threads status",
          CommandSource: "native",
          WasMentioned: true,
          CommandAuthorized: true,
        }),
      )
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        8,
        expect.objectContaining({
          oneofKind: "editMessage",
          editMessage: expect.objectContaining({
            messageId: 60027n,
            text: "plugin button handled",
          }),
        }),
      )
      expect(harness.calls.sendMessage).not.toHaveBeenCalled()
    })

    await handle.stop()
  })

  it("does not treat Inline slash text as native when native commands are disabled", async () => {
    const shouldHandleTextCommands = vi.fn(({ cfg, commandSource }: any) => {
      if (commandSource === "native") return true
      return cfg.commands?.text !== false
    })
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60024n,
            date: 1_700_000_024n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      shouldHandleTextCommands,
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          text: false,
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        allowFrom: ["51"],
        groupAllowFrom: [],
        commands: { native: false },
      }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith("inline: drop group chat 88 (no mention)")
    })
    // The gate runs before the history page: a dropped message reads none.
    expect(harness.calls.invokeRaw.mock.calls.filter(([method]) => method === 5)).toHaveLength(0)
    expect(shouldHandleTextCommands).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "inline",
        commandSource: "text",
      }),
    )
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("blocks Inline group control commands when command owner config excludes the sender", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 60022n,
            date: 1_700_000_022n,
            fromId: 51n,
            message: "/status",
            mentioned: false,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "should not send",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {
        commands: {
          ownerAllowFrom: ["99"],
        },
      } as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        groupAllowFrom: ["51"],
      }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log,
    })

    await waitFor(() => {
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop control command (unauthorized) target=51"),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("wakes on a reply to the bot and answers a person without quoting", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7001n,
            date: 1_700_000_100n,
            fromId: 51n,
            message: "follow up",
            mentioned: false,
            replyToMsgId: 5000n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "threaded reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyToBotWithoutMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "threaded reply",
        }),
      )
      expect(harness.calls.sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("replyToMsgId")
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "follow up",
          InboundHistory: [
            expect.objectContaining({ body: "earlier bot message" }),
          ],
        }),
      )
    })

    await handle.stop()
  })

  it("still wakes for a reply to the bot while the dialog is explicitly unfollowed", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 89n,
          message: {
            id: 7011n,
            date: 1_700_000_101n,
            fromId: 51n,
            message: "follow up while unfollowed",
            mentioned: false,
            replyToMsgId: 5010n,
          },
        },
      ],
      chats: {
        "89": { kind: "group", title: "Unfollowed room", dialogFollowMode: 2 },
      },
      historyByChat: {
        "89": [
          {
            id: 5010n,
            date: 1_700_000_100n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "reply while unfollowed",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyToBotWithoutMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({ ImplicitMentionKinds: ["reply_to_bot"] }),
      )
    })

    await handle.stop()
  })

  it("includes attachment-only messages in history and current inbound body", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7301n,
            date: 1_700_000_110n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              media: {
                oneofKind: "photo",
                photo: {
                  photo: {
                    id: 900n,
                    sizes: [{ w: 1200, h: 900, size: 12345, cdnUrl: "https://cdn.inline.chat/current-photo.jpg" }],
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 7300n,
            date: 1_700_000_109n,
            fromId: 52n,
            message: "",
            attachments: {
              attachments: [
                {
                  attachment: {
                    oneofKind: "urlPreview",
                    urlPreview: {
                      id: 901n,
                      url: "https://example.com/design",
                      title: "Design mock",
                    },
                  },
                },
              ],
            },
          } as any,
        ],
      },
      mediaByUrl: {
        "https://cdn.inline.chat/current-photo.jpg": {
          contentType: "image/jpeg",
          fileName: "current-photo.jpg",
        },
      },
      dispatchReplyPayload: {
        text: "looks good",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/current-photo.jpg",
        }),
      )
      expect(harness.calls.saveMediaBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        "image/jpeg",
        "inbound",
        300 * 1024 * 1024,
        "current-photo.jpg",
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          InboundHistory: [
            expect.objectContaining({
              body: "link preview (Design mock): https://example.com/design",
            }),
          ],
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "recent_media_attachments",
              payload: {
                summary: "Recent media/attachments: #7300 user:52: link preview (Design mock): https://example.com/design",
              },
            }),
          ]),
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          BodyForAgent: "",
          media: [{
            path: "/tmp/current-photo.jpg",
            fileName: "current-photo.jpg",
            messageId: "7301",
            contentType: "image/jpeg",
            kind: "image",
            transcribed: false,
          }],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "image attachment: https://cdn.inline.chat/current-photo.jpg" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("includes previous flattened image-only messages in history context", async () => {
    const longMediaUrl = `https://cdn.inline.chat/history-photo.jpg?token=${"b".repeat(420)}`
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7305n,
            date: 1_700_000_114n,
            fromId: 51n,
            message: "please review this update",
            mentioned: true,
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 7300n,
            date: 1_700_000_109n,
            fromId: 52n,
            message: "",
            media: {
              oneofKind: "photo",
              photo: {
                photo: {
                  id: 901n,
                  sizes: [{ w: 1200, h: 900, size: 12345, cdnUrl: longMediaUrl }],
                },
              },
            },
          } as any,
        ],
      },
      dispatchReplyPayload: {
        text: "got it",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "please review this update",
          BodyForAgent: "please review this update",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          InboundHistory: expect.arrayContaining([
            expect.objectContaining({
              sender: "user:52",
              body: `image attachment: ${longMediaUrl}`,
            }),
          ]),
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "recent_media_attachments",
              payload: {
                summary: `Recent media/attachments: #7300 user:52: image attachment: ${longMediaUrl}`,
              },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("exposes attachment-only documents with placeholder text and media metadata", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7303n,
            date: 1_700_000_112n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              media: {
                oneofKind: "document",
                document: {
                  document: {
                    id: 902n,
                    cdnUrl: "https://cdn.inline.chat/spec.pdf",
                    fileName: "spec.pdf",
                    mimeType: "application/pdf",
                    size: 12_345,
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      mediaByUrl: {
        "https://cdn.inline.chat/spec.pdf": {
          contentType: "application/pdf",
          fileName: "spec.pdf",
        },
      },
      dispatchReplyPayload: {
        text: "reviewed",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/spec.pdf",
          filePathHint: "spec.pdf",
        }),
      )
      expect(harness.calls.saveMediaBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        "application/pdf",
        "inbound",
        300 * 1024 * 1024,
        "spec.pdf",
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          BodyForAgent: "",
          RawBody: "",
          CommandBody: "",
          media: [{
            path: "/tmp/spec.pdf",
            fileName: "spec.pdf",
            messageId: "7303",
            contentType: "application/pdf",
            kind: "document",
            transcribed: false,
          }],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "document attachment (spec.pdf): https://cdn.inline.chat/spec.pdf" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("passes image documents as current media paths", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7306n,
            date: 1_700_000_115n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              media: {
                oneofKind: "document",
                document: {
                  document: {
                    id: 904n,
                    cdnUrl: "https://cdn.inline.chat/image-document",
                    fileName: "image-document.png",
                    size: 12_345,
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "saw it",
      },
      mediaByUrl: {
        "https://cdn.inline.chat/image-document": {
          contentType: "image/png",
          fileName: "image-document.png",
        },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/image-document",
          filePathHint: "image-document.png",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          BodyForAgent: "",
          media: [{
            path: "/tmp/image-document.png",
            fileName: "image-document.png",
            messageId: "7306",
            contentType: "image/png",
            kind: "image",
            transcribed: false,
          }],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "document attachment (image-document.png): https://cdn.inline.chat/image-document" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("supports flattened media oneof payloads for attachment-only images", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7304n,
            date: 1_700_000_113n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              oneofKind: "photo",
              photo: {
                photo: {
                  id: 903n,
                  sizes: [{ w: 1280, h: 720, size: 67_890, cdnUrl: "https://cdn.inline.chat/flattened-photo.jpg" }],
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      mediaByUrl: {
        "https://cdn.inline.chat/flattened-photo.jpg": {
          contentType: "image/jpeg",
          fileName: "flattened-photo.jpg",
        },
      },
      dispatchReplyPayload: {
        text: "saw it",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/flattened-photo.jpg",
          filePathHint: "flattened-photo.jpg",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          BodyForAgent: "",
          RawBody: "",
          CommandBody: "",
          media: [{
            path: "/tmp/flattened-photo.jpg",
            fileName: "flattened-photo.jpg",
            messageId: "7304",
            contentType: "image/jpeg",
            kind: "image",
            transcribed: false,
          }],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "image attachment: https://cdn.inline.chat/flattened-photo.jpg" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("waits for Inline voice auto-transcript edits before dispatching", async () => {
    const voiceMedia = {
      media: {
        oneofKind: "voice",
        voice: {
          voice: {
            id: 901n,
            cdnUrl: "https://cdn.inline.chat/voice.ogg",
            mimeType: "audio/ogg",
            size: 12_345,
            duration: 4,
          },
        },
      },
    }
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 7401n,
            date: 1_700_000_130n,
            fromId: 42n,
            message: "",
            media: voiceMedia,
          } as any,
        },
        {
          kind: "message.edit",
          chatId: 7n,
          message: {
            id: 7401n,
            date: 1_700_000_131n,
            fromId: 42n,
            message: "transcribed voice request",
            media: voiceMedia,
          } as any,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "voice reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        voiceTranscriptWaitMs: 200,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "transcribed voice request",
          BodyForAgent: "transcribed voice request",
          RawBody: "transcribed voice request",
          MessageSid: "7401",
        }),
      )
    })
    expect(harness.calls.readRemoteMediaBuffer).not.toHaveBeenCalled()
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("falls back to raw voice audio when Inline transcript edit does not arrive", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 7n,
          message: {
            id: 7402n,
            date: 1_700_000_132n,
            fromId: 42n,
            message: "",
            media: {
              media: {
                oneofKind: "voice",
                voice: {
                  voice: {
                    id: 902n,
                    cdnUrl: "https://cdn.inline.chat/fallback-voice.ogg",
                    mimeType: "audio/ogg",
                    size: 12_345,
                    duration: 4,
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice" },
      },
      mediaByUrl: {
        "https://cdn.inline.chat/fallback-voice.ogg": {
          contentType: "audio/ogg",
          fileName: "fallback-voice.ogg",
        },
      },
      dispatchReplyPayload: {
        text: "fallback reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        voiceTranscriptWaitMs: 20,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/fallback-voice.ogg",
          filePathHint: "fallback-voice.ogg",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          BodyForAgent: "",
          RawBody: "",
          media: [{
            path: "/tmp/fallback-voice.ogg",
            fileName: "fallback-voice.ogg",
            messageId: "7402",
            contentType: "audio/ogg",
            kind: "audio",
            transcribed: false,
          }],
        }),
      )
    })

    await handle.stop()
  })

  it("keeps preview images alongside unavailable native media", async () => {
    const previewUrl = "https://cdn.inline.chat/preview.png"
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 7n, message: {
        id: 7403n, date: 1_700_000_133n, fromId: 42n, message: "",
        media: { media: { oneofKind: "document", document: { document: {
          id: 902n, fileName: "missing.pdf", mimeType: "application/pdf",
        } } } },
        attachments: { attachments: [{ attachment: { oneofKind: "urlPreview", urlPreview: {
          id: 903n, url: "https://example.com/design", title: "Design",
          photo: { id: 904n, sizes: [{ w: 100, h: 100, cdnUrl: previewUrl }] },
        } } }] },
      } as any }],
      chats: { "7": { kind: "direct", title: "Alice" } },
      mediaByUrl: { [previewUrl]: { contentType: "image/png", fileName: "preview.png" } },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(expect.objectContaining({
        media: [
          expect.objectContaining({ kind: "document", fileName: "missing.pdf", messageId: "7403" }),
          expect.objectContaining({ kind: "image", path: "/tmp/preview.png", fileName: "preview.png", messageId: "7403" }),
        ],
      }))
    })
    await handle.stop()
  })

  it("continues when inbound media download fails", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7302n,
            date: 1_700_000_111n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              media: {
                oneofKind: "document",
                document: {
                  document: {
                    id: 901n,
                    cdnUrl: "https://cdn.inline.chat/broken-spec.pdf",
                    fileName: "broken-spec.pdf",
                    mimeType: "application/pdf",
                    size: 4567,
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "still replying",
      },
    })

    harness.calls.readRemoteMediaBuffer.mockRejectedValueOnce(new Error("network failed"))

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "",
          BodyForAgent: "",
          media: [
            expect.objectContaining({
              contentType: "application/pdf",
              fileName: "broken-spec.pdf",
              kind: "document",
              messageId: "7302",
              transcribed: false,
            }),
          ],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "document attachment (broken-spec.pdf): https://cdn.inline.chat/broken-spec.pdf" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("preserves the remote attachment url when inbound media exceeds the configured limit", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7304n,
            date: 1_700_000_113n,
            fromId: 51n,
            message: "",
            mentioned: true,
            media: {
              media: {
                oneofKind: "document",
                document: {
                  document: {
                    id: 903n,
                    cdnUrl: "https://cdn.inline.chat/huge-spec.pdf",
                    fileName: "huge-spec.pdf",
                    mimeType: "application/pdf",
                    size: 500_000_000,
                  },
                },
              },
            },
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      dispatchReplyPayload: {
        text: "still visible",
      },
    })

    harness.calls.readRemoteMediaBuffer.mockRejectedValueOnce(
      new Error(
        "Failed to fetch media from https://cdn.inline.chat/huge-spec.pdf: content length 500000000 exceeds maxBytes 1048576",
      ),
    )

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        mediaMaxMb: 1,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.readRemoteMediaBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://cdn.inline.chat/huge-spec.pdf",
          maxBytes: 1 * 1024 * 1024,
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          RawBody: "",
          Body: "",
          BodyForAgent: "",
          media: [
            expect.objectContaining({
              contentType: "application/pdf",
              fileName: "huge-spec.pdf",
              kind: "document",
              messageId: "7304",
              transcribed: false,
            }),
          ],
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "current_media_attachments",
              payload: { summary: "document attachment (huge-spec.pdf): https://cdn.inline.chat/huge-spec.pdf" },
            }),
          ]),
        }),
      )
    })

    await handle.stop()
  })

  it("includes entity helpers and leaves generic formatting to channel metadata", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 91n,
          message: {
            id: 7401n,
            date: 1_700_000_200n,
            fromId: 52n,
            message: "See Alice docs",
            entities: {
              entities: [
                {
                  type: 1,
                  offset: 4n,
                  length: 5n,
                  entity: {
                    oneofKind: "mention",
                    mention: { userId: 99n },
                  },
                },
                {
                  type: 3,
                  offset: 10n,
                  length: 4n,
                  entity: {
                    oneofKind: "textUrl",
                    textUrl: { url: "https://example.com/current-docs" },
                  },
                },
              ],
            },
          } as any,
        },
      ],
      chats: {
        "91": { kind: "direct", title: "Alice" },
      },
      historyByChat: {
        "91": [
          {
            id: 7300n,
            date: 1_700_000_150n,
            fromId: 52n,
            message: "Review portal",
            entities: {
              entities: [
                {
                  type: 3,
                  offset: 7n,
                  length: 6n,
                  entity: {
                    oneofKind: "textUrl",
                    textUrl: { url: "https://example.com/history-portal" },
                  },
                },
              ],
            },
          } as any,
        ],
      },
      dispatchReplyPayload: {
        text: "looks good",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          Body: "See Alice docs",
          BodyForAgent: "See Alice docs",
          InboundHistory: expect.arrayContaining([
            expect.objectContaining({ body: "Review portal" }),
          ]),
          ChannelStructuredContext: expect.arrayContaining([
            expect.objectContaining({
              type: "recent_message_entities",
              payload: {
                summary:
                  'Recent message entities: #7300 user:52: text link "portal" -> https://example.com/history-portal',
              },
            }),
            expect.objectContaining({
              type: "current_message_entities",
              payload: {
                summary: 'mention "Alice" -> user:99 | text link "docs" -> https://example.com/current-docs',
              },
            }),
          ]),
        }),
      )
      expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]).not.toHaveProperty(
        "GroupSystemPrompt",
      )
    })

    await handle.stop()
  })

  it("passes top-level systemPrompt guidance on direct messages", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 91n,
          message: {
            id: 7402n,
            date: 1_700_000_220n,
            fromId: 52n,
            message: "check the docs",
          } as any,
        },
      ],
      chats: {
        "91": { kind: "direct", title: "Alice" },
      },
      dispatchReplyPayload: {
        text: "looks good",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        systemPrompt: "Keep replies short.",
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          GroupSystemPrompt: expect.stringContaining("Keep replies short."),
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          GroupSystemPrompt: expect.not.stringContaining("Do not wrap bare URLs in inline code"),
        }),
      )
    })

    await handle.stop()
  })

  it("passes top-level and group-specific systemPrompt via GroupSystemPrompt", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7402n,
            date: 1_700_000_220n,
            fromId: 52n,
            message: "check the docs",
          } as any,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Design" },
      },
      dispatchReplyPayload: {
        text: "looks good",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        dmPolicy: "open",
        groupPolicy: "open",
        requireMention: false,
        systemPrompt: "Keep replies short.",
        groups: {
          "inline:88": {
            requireMention: false,
            systemPrompt: "Use markdown links when helpful.",
            tools: { allow: ["message"] },
          },
        },
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalled()
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          GroupSystemPrompt: expect.stringContaining("Keep replies short."),
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          GroupSystemPrompt: expect.stringContaining("Use markdown links when helpful."),
        }),
      )
    })

    await handle.stop()
  })

  it("can bypass mention gate on replies to bot messages when historyLimit=0 via reply target lookup", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7201n,
            date: 1_700_000_102n,
            fromId: 51n,
            message: "follow up",
            mentioned: false,
            replyToMsgId: 5000n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "threaded reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyToBotWithoutMention: true,
        historyLimit: 0,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "threaded reply",
        }),
      )
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          ReplyToSenderId: "777",
          ReplyToWasBot: true,
        }),
      )
    })

    await handle.stop()
  })

  it("does not bypass mention gate when reply target lookup resolves to a non-bot sender", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7000n,
            date: 1_700_000_050n,
            fromId: 51n,
            message: "ping @bot",
            mentioned: true,
          },
        },
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7001n,
            date: 1_700_000_051n,
            fromId: 52n,
            message: "replying to teammate",
            mentioned: false,
            replyToMsgId: 1n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 1n,
            date: 1_700_000_001n,
            fromId: 52n,
            message: "teammate message",
            out: false,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "group reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyToBotWithoutMention: true,
        historyLimit: 0,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledTimes(1)
      expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "group reply",
        }),
      )
    })

    await handle.stop()
  })

  it("does not bypass mention gate for replies when replyToBotWithoutMention=false", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.new",
          chatId: 88n,
          message: {
            id: 7101n,
            date: 1_700_000_101n,
            fromId: 51n,
            message: "follow up",
            mentioned: false,
            replyToMsgId: 5000n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "threaded reply",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyToBotWithoutMention: false,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(harness.calls.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 88n,
          text: "threaded reply",
        }),
      )
    })

    await handle.stop()
  })

  it("dispatches a recent pre-join mention through the normal inbound path", async () => {
    const participantDate = BigInt(Math.floor(Date.now() / 1000))
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "chat.participant.add",
          chatId: 88n,
          participant: {
            userId: 777n,
            date: participantDate,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [
          { id: 51n, username: "alice", firstName: "Alice" },
          { id: 777n, username: "inlinebot", firstName: "Inline Bot" },
        ],
      },
      historyByChat: {
        "88": [
          {
            id: 5001n,
            date: participantDate - 15n,
            fromId: 51n,
            message: "@inlinebot can you check this after joining?",
            out: false,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          RawBody: "@inlinebot can you check this after joining?",
          WasMentioned: true,
          ExplicitlyMentionedBot: true,
        }),
      )
    })
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()

    await handle.stop()
  })

  it.each([
    ["join then live", ["join", "message"]],
    ["live then join", ["message", "join"]],
  ] as const)("deduplicates recovered and live delivery: %s", async (_label, order) => {
    const participantDate = 1_700_000_100n
    const message = {
      id: 5001n,
      date: participantDate - 15n,
      fromId: 51n,
      message: "@inlinebot please handle this once",
      mentioned: true,
      out: false,
    }
    const joinEvent = {
      kind: "chat.participant.add" as const,
      chatId: 88n,
      participant: { userId: 777n, date: participantDate },
    }
    const messageEvent = { kind: "message.new" as const, chatId: 88n, message }
    const events = order.map((kind) => kind === "join" ? joinEvent : messageEvent)
    const harness = await setupMonitorHarness({
      me: { userId: 777n, username: "inlinebot" },
      events,
      chats: { "88": { kind: "group", title: "Project Room" } },
      participants: {
        "88": [
          { id: 51n, username: "alice", firstName: "Alice" },
          { id: 777n, username: "inlinebot", firstName: "Inline Bot" },
        ],
      },
      historyByChat: { "88": [message] },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    await handle.stop()
  })

  it("keeps fresh bot participant-add events quiet", async () => {
    const participantDate = BigInt(Math.floor(Date.now() / 1000))
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
        username: "inlinebot",
      },
      events: [
        {
          kind: "chat.participant.add",
          chatId: 88n,
          participant: {
            userId: 777n,
            date: participantDate,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Fresh Room" },
      },
      participants: {
        "88": [
          { id: 51n, username: "alice", firstName: "Alice" },
          { id: 777n, username: "inlinebot", firstName: "Inline Bot" },
        ],
      },
      historyByChat: {
        "88": [],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "allowlist",
        requireMention: true,
        historyLimit: 10,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        5,
        expect.objectContaining({
          oneofKind: "getChatHistory",
        }),
      )
    })
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("ignores participant-add events for other users", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
      },
      events: [
        {
          kind: "chat.participant.add",
          chatId: 88n,
          participant: {
            userId: 51n,
            date: 1_700_000_150n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("queues reaction events on bot messages as system events", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5000n,
            chatId: 88n,
            date: 1_700_000_110n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline reaction added: 🔥 by Alice (@alice) id:51 in #Project Room msg 5000",
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:88",
          contextKey: "inline:reaction:added:88:5000:51:🔥",
        }),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("queues reply-thread reaction events on the thread session", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 7100n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 61002n,
            chatId: 7100n,
            date: 1_700_000_110n,
          },
        },
      ],
      chats: {
        "7000": { kind: "group", title: "Deploy Room" },
        "7100": {
          kind: "group",
          title: "Re: deploy plan",
          parentChatId: 7000n,
          parentMessageId: 5000n,
        },
      },
      participants: {
        "7100": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
      historyByChat: {
        "7100": [
          {
            id: 61002n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        replyThreads: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        expect.stringContaining("Inline reaction added"),
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:7000:thread:7100",
          contextKey: "inline:reaction:added:7100:61002:51:🔥",
        }),
      )
    })

    await handle.stop()
  })

  it("queues removed reaction events on bot messages as system events", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.delete",
          chatId: 88n,
          emoji: "🔥",
          userId: 51n,
          messageId: 5000n,
          date: 1_700_000_111n,
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline reaction removed: 🔥 by Alice (@alice) id:51 in #Project Room msg 5000",
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:88",
          contextKey: "inline:reaction:removed:88:5000:51:🔥",
        }),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("ignores reaction events that target non-bot messages", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5001n,
            chatId: 88n,
            date: 1_700_000_120n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 5001n,
            date: 1_700_000_119n,
            fromId: 51n,
            message: "user message",
            out: false,
          },
        ],
      },
      dispatchReplyPayload: {
        text: "noted",
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.invokeRaw).toHaveBeenCalledWith(
        38,
        expect.objectContaining({ oneofKind: "getMessages" }),
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("skips reaction system events when reaction notifications are off", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5000n,
            chatId: 88n,
            date: 1_700_000_130n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      historyByChat: {
        "88": [
          {
            id: 5000n,
            date: 1_700_000_099n,
            fromId: 777n,
            message: "earlier bot message",
            out: true,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        reactionNotifications: "off",
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      38,
      expect.objectContaining({ oneofKind: "getMessages" }),
    )

    await handle.stop()
  })

  it("queues reaction system events on any authorized message when reaction notifications are all", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5001n,
            chatId: 88n,
            date: 1_700_000_131n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
      historyByChat: {
        "88": [
          {
            id: 5001n,
            date: 1_700_000_119n,
            fromId: 51n,
            message: "user message",
            out: false,
          },
        ],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        reactionNotifications: "all",
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline reaction added: 🔥 by Alice (@alice) id:51 in #Project Room msg 5001",
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:88",
          contextKey: "inline:reaction:added:88:5001:51:🔥",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      38,
      expect.objectContaining({ oneofKind: "getMessages" }),
    )

    await handle.stop()
  })

  it("skips reaction system events from senders outside the reaction allowlist", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5001n,
            chatId: 88n,
            date: 1_700_000_132n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        reactionNotifications: "allowlist",
        reactionAllowlist: ["99"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      38,
      expect.objectContaining({ oneofKind: "getMessages" }),
    )

    await handle.stop()
  })

  it("queues reaction system events from senders inside the reaction allowlist", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "reaction.add",
          chatId: 88n,
          reaction: {
            emoji: "🔥",
            userId: 51n,
            messageId: 5001n,
            chatId: 88n,
            date: 1_700_000_133n,
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
      participants: {
        "88": [{ id: 51n, username: "alice", firstName: "Alice" }],
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
        reactionNotifications: "allowlist",
        reactionAllowlist: ["51"],
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline reaction added: 🔥 by Alice (@alice) id:51 in #Project Room msg 5001",
        expect.objectContaining({
          sessionKey: "agent:main:inline:group:88",
          contextKey: "inline:reaction:added:88:5001:51:🔥",
        }),
      )
    })
    expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
      38,
      expect.objectContaining({ oneofKind: "getMessages" }),
    )

    await handle.stop()
  })

  it("queues message edit lifecycle events as system events", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.edit",
          chatId: 88n,
          message: {
            id: 5002n,
            date: 1_700_000_121n,
            fromId: 51n,
            message: "edited text",
          },
        },
      ],
      chats: {
        "88": { kind: "group", title: "Project Room" },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({
        groupPolicy: "open",
        requireMention: true,
      }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline message edited in #Project Room.",
        {
          sessionKey: "agent:main:inline:group:88",
          contextKey: "inline:message:edited:88:5002",
        },
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("ignores self-authored message edit lifecycle events", async () => {
    const harness = await setupMonitorHarness({
      me: {
        userId: 777n,
      },
      events: [
        {
          kind: "message.edit",
          chatId: 7n,
          message: {
            id: 1001n,
            date: 1_700_000_121n,
            fromId: 777n,
            message: "edited bot text",
          },
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await handle.done
    expect(harness.calls.enqueueSystemEvent).not.toHaveBeenCalled()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()

    await handle.stop()
  })

  it("queues direct message delete lifecycle events using the direct peer route", async () => {
    const harness = await setupMonitorHarness({
      events: [
        {
          kind: "message.delete",
          chatId: 7n,
          messageIds: [1001n, 1002n],
          date: 1_700_000_121n,
        },
      ],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
      },
    })

    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open" }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    await waitFor(() => {
      expect(harness.calls.enqueueSystemEvent).toHaveBeenCalledWith(
        "Inline messages deleted in direct chat with Alice.",
        {
          sessionKey: "agent:main:inline:direct:42",
          contextKey: "inline:message:deleted:7:1001,1002",
        },
      )
    })
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).not.toHaveBeenCalled()

    await handle.stop()
  })
})


it("the real SDK delivers a different chat through the monitor while a reaction lookup is held", async () => {
  const { InlineSdkClient } = await vi.importActual<typeof import("@inline-chat/realtime-sdk")>("@inline-chat/realtime-sdk")
  const { MockTransport } = await import("../../../../packages/sdk/src/realtime/mock-transport.js")
  const { Method, ServerProtocolMessage, Update } = await import("../../../../packages/protocol/src/core.js")
  const transport = new MockTransport()
  const send = transport.send.bind(transport)
  transport.send = async message => {
    await send(message)
    if (message.body.oneofKind === "rpcCall" && message.body.rpcCall.method === Method.GET_UPDATES_STATE) {
      await transport.emitMessage(ServerProtocolMessage.create({body: {oneofKind: "rpcResult", rpcResult: {
        reqMsgId: message.id, result: {oneofKind: "getUpdatesState", getUpdatesState: {date: 100n, updatesFound: false}},
      }}}))
    }
  }
  const client = new InlineSdkClient({token: "test", transport, state: {
    load: async () => ({version: 1, lastSeqByChatId: {"88": 1, "99": 1}}), save: async () => {},
  }})
  const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve() }
  const connecting = client.connect()
  await flush()
  await transport.connect()
  await flush()
  await transport.emitMessage(ServerProtocolMessage.create({body: {oneofKind: "connectionOpen", connectionOpen: {}}}))
  await connecting
  const harness = await setupMonitorHarness({
    eventClient: client, events: [],
    chats: {"88": {kind: "group", title: "Group"}, "99": {kind: "direct", title: "Alice", peerUserId: 42n}},
    participants: {"88": [{id: 51n, firstName: "Alice", bot: false}], "99": [{id: 42n, firstName: "Bob", bot: false}]},
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => {release = resolve})
  const original = harness.calls.invokeRaw.getMockImplementation()!
  let lookupStarted = false
  harness.calls.invokeRaw.mockImplementation(async (...args) => {
    if (args[0] === 13 && args[1]?.getChatParticipants?.chatId === 88n) {lookupStarted = true; await gate}
    return original(...args)
  })
  const handle = await harness.monitorInlineProvider({
    cfg: {} as any,
    account: buildAccount({dmPolicy: "open", groupPolicy: "open", reactionNotifications: "all"}),
    runtime: {log: vi.fn(), error: vi.fn()} as any,
    abortSignal: new AbortController().signal,
    log: {info: vi.fn(), warn: vi.fn(), error: vi.fn()},
  })
  try {
    await transport.emitMessage(ServerProtocolMessage.create({body: {oneofKind: "message", message: {
      payload: {oneofKind: "update", update: {updates: [
        Update.create({seq: 2, date: 100n, update: {oneofKind: "updateReaction", updateReaction: {
          reaction: {chatId: 88n, messageId: 5001n, userId: 51n, emoji: "🔥", date: 100n},
        }}}),
        Update.create({seq: 2, date: 100n, update: {oneofKind: "newMessage", newMessage: {message: {
          id: 2n, chatId: 99n, fromId: 42n, message: "hello", date: BigInt(Math.floor(Date.now()/1000)),
          peerId: {type: {oneofKind: "user", user: {userId: 42n}}},
        }}}}),
      ]}},
    }}}))
    await waitFor(() => {
      expect(lookupStarted).toBe(true)
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    })
    expect(client.exportState().lastSeqByChatId?.["88"]).toBe(1)
    expect(client.exportState().lastSeqByChatId?.["99"]).toBe(2)
    release()
    await waitFor(() => expect(client.exportState().lastSeqByChatId?.["88"]).toBe(2))
  } finally {
    release()
    await handle.stop()
    await client.close()
  }
})

describe("inline/monitor durable inbound recovery", () => {
  const identity = { baseUrl: "https://api.inline.chat", accountId: "default", botUserId: 777n }
  const request = { chatId: 7n, msg: { id: 991n, chatId: 7n, date: 1_700_000_016n, fromId: 42n, message: "saved request" } }
  const start = (harness: MonitorHarness, config: Parameters<typeof buildAccount>[0] = {}, error = vi.fn()) => harness.monitorInlineProvider({
    cfg: {} as any,
    account: buildAccount({ dmPolicy: "open", debounceMs: 0, ...config }),
    runtime: { log: vi.fn(), error } as any,
    abortSignal: new AbortController().signal,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })

  it.each([true, false])("applies dropPendingOnColdBoot=%s to replayed widget actions", async (dropPendingOnColdBoot) => {
    const now = BigInt(Math.floor(Date.now() / 1000))
    const action = { kind: "message.action.invoke" as const, chatId: 7n, messageId: 991n, actorUserId: 42n,
      actionId: "chart", data: new Uint8Array(), widgetCall: { name: "select", payload: new Uint8Array() } }
    const harness = await setupMonitorHarness({
      events: [{ ...action, interactionId: 21n, date: now - 120n }, { ...action, interactionId: 22n, date: now }],
      chats: { "7": { kind: "direct", title: "Alice" } },
      historyByChat: { "7": [{ id: 991n, date: now - 180n, fromId: 777n, message: "Chart" }] },
      dispatchReplyPayload: { text: "Selected." },
    })
    const handle = await start(harness, { dropPendingOnColdBoot })
    try {
      await handle.done
      expect(harness.calls.answerMessageAction.mock.calls.map(([input]) => input.interactionId)).toEqual(
        dropPendingOnColdBoot ? [22n] : [21n, 22n],
      )
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(dropPendingOnColdBoot ? 1 : 2)
    } finally { await handle.stop() }
  })

  it("recovers accepted pending input even when cold boot drops old unaccepted server events", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } } })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("message:7:991", request)
    const handle = await start(harness, { dropPendingOnColdBoot: true })
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      await handle.done
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).state("message:7:991")).toBe("completed")
    } finally { await handle.stop() }
  })

  const chatGone = () => Object.assign(new Error("Chat not found"), { code: "rpc-error", rpcCode: 10 })

  it("drops input for a chat it can no longer open, says so once, and takes the next message", async () => {
    const errors: Record<string, string | Error> = { "7": chatGone() }
    const runtimeError = vi.fn()
    const next = Promise.withResolvers<void>()
    const mention = { ...request.msg, mentioned: true }
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 7n, message: mention },
        { kind: "message.new", chatId: 7n, message: { ...mention, id: 992n } },
        { kind: "message.new", chatId: 7n, message: { ...mention, id: 993n }, waitFor: () => next.promise },
      ],
      chats: { "7": { kind: "group", title: "Work" } },
      getChatErrors: errors,
      dispatchReplyPayload: { text: "Back again." },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ groupPolicy: "open", requireMention: true, debounceMs: 0 }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("Inline input 992 in chat 7 was dropped")))
      expect(harness.calls.sendMessage.mock.calls.map(([input]) => [input.replyToMsgId, input.text])).toEqual([
        [991n, "I couldn't start this request. Please try again."],
      ])
      delete errors["7"]
      next.resolve()
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Back again." })))
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { await handle.stop() }
  })

  it("speaks up about dropped input in a no-mention group, a DM's thread and a reply to the bot, but not in group chatter or where the bot is not allowed", async () => {
    const errors: Record<string, string | Error> = {}
    const answered = (count: number) => waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledTimes(count))
    const ready = Promise.withResolvers<void>()
    const runtimeError = vi.fn()
    const message = (chatId: bigint, id: bigint, extra = {}) => ({
      kind: "message.new" as const, chatId, message: { ...request.msg, chatId, id, ...extra },
    })
    const harness: MonitorHarness = await setupMonitorHarness({
      events: [
        message(10n, 991n, { mentioned: true }),
        { ...message(7n, 992n), waitFor: () => answered(1) },
        { ...message(8n, 993n), waitFor: () => ready.promise },
        message(9n, 994n),
        message(10n, 995n, { replyToMsgId: 1n }),
        message(11n, 996n),
        message(12n, 997n),
        message(13n, 998n),
        message(14n, 999n),
        message(13n, 1000n, { mentioned: true }),
        message(14n, 1001n, { mentioned: true }),
      ],
      chats: {
        "7": { kind: "direct", title: "Alice", peerUserId: 42n },
        "10": { kind: "group", title: "Work" },
      },
      getChatErrors: errors,
      dispatchReplyBlocker: async ({ dispatcherOptions }) => { await dispatcherOptions.deliver({ text: "Hi." }, { kind: "final" }) },
    })
    onTestFinished(clearInlineReplyThreadRouteCacheForTest)
    rememberInlineReplyThreadRoute({ accountId: "default", parentChatId: 7n, threadId: 8n })
    rememberInlineReplyThreadRoute({ accountId: "default", parentChatId: 10n, threadId: 12n })
    const handle = await harness.monitorInlineProvider({
      // Chat 13 is not listed, and chat 14 listens to someone else only.
      cfg: { channels: { inline: { groups: {
        "9": {}, "10": { requireMention: true }, "11": { requireMention: true }, "14": { allowFrom: ["77"] },
      } } } } as any,
      account: buildAccount({ dmPolicy: "open", groupPolicy: "allowlist", requireMention: false, debounceMs: 0 }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await answered(2)
      for (const chatId of ["8", "9", "10", "11", "12", "13", "14"]) errors[chatId] = chatGone()
      ready.resolve()
      await handle.done
      const notices = harness.calls.sendMessage.mock.calls.map(([input]) => input)
        .filter((input) => input.text === "I couldn't start this request. Please try again.")
      expect(new Set(notices.map((input) => input.chatId))).toEqual(new Set([8n, 9n, 10n]))
      expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("Inline input 996 in chat 11 was dropped"))
      expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("Inline input 997 in chat 12 was dropped"))
      expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("Inline input 998 in chat 13 was dropped"))
      expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("Inline input 999 in chat 14 was dropped"))
    } finally { ready.resolve(); await handle.stop() }
  })

  it.each([["open", [], 1], ["pairing", [], 1], ["allowlist", ["42"], 1], ["allowlist", ["77"], 0], ["disabled", ["42"], 0]] as const)(
    "speaks up about dropped input in a DM only to people its policy lets in: %s %j", async (dmPolicy, allowFrom, notices) => {
      const runtimeError = vi.fn()
      const peerId = { type: { oneofKind: "user" as const, user: { userId: 42n } } }
      const harness = await setupMonitorHarness({
        events: [{ kind: "message.new", chatId: 7n, message: { ...request.msg, fromId: 42n, peerId } as any }],
        chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
        getChatErrors: { "7": chatGone() },
      })
      const handle = await harness.monitorInlineProvider({
        cfg: {} as any, account: buildAccount({ dmPolicy, allowFrom: [...allowFrom], groupPolicy: "open", debounceMs: 0 }),
        runtime: { log: vi.fn(), error: runtimeError } as any,
        abortSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
      try {
        await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("in chat 7 was dropped")))
        await handle.done
        expect(harness.calls.sendMessage).toHaveBeenCalledTimes(notices)
      } finally { await handle.stop() }
    })

  it("tells the person about the next dropped input when the first notice could not be sent", async () => {
    const runtimeError = vi.fn()
    const next = Promise.withResolvers<void>()
    const mention = { ...request.msg, mentioned: true }
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 7n, message: mention },
        { kind: "message.new", chatId: 7n, message: { ...mention, id: 992n }, waitFor: () => next.promise },
      ],
      chats: { "7": { kind: "group", title: "Work" } },
      getChatErrors: { "7": chatGone() },
      sendMessageErrors: [new Error("connection lost")],
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ groupPolicy: "open", requireMention: true, debounceMs: 0 }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("dropped input notice failed")))
      next.resolve()
      await handle.done
      expect(harness.calls.sendMessage.mock.calls.map(([input]) => input.replyToMsgId)).toEqual([991n, 992n])
    } finally { next.resolve(); await handle.stop() }
  })

  /** Moves the clock forward without waiting. */
  const skipTime = (ms: number) => {
    const now = Date.now
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + ms)
    onTestFinished(() => { clock.mockRestore() })
  }
  const failures = (lastErrors: ReturnType<typeof vi.fn>) =>
    lastErrors.mock.calls.filter(([message]) => String(message).includes("saved input dispatch failed")).length

  it("gives up on saved input only after it has failed for ten minutes, however long it waited first", async () => {
    const runtimeError = vi.fn()
    const harness = await setupMonitorHarness({
      events: [], chats: { "7": { kind: "group", title: "Work" }, "8": { kind: "group", title: "Other" } },
      getChatErrors: { "7": "metadata down", "8": "metadata down" },
    })
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 11 * 60_000)
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("message:7:991", { ...request, msg: { ...request.msg, mentioned: true } })
    await inbox.accept("message:8:991", { chatId: 8n, msg: { ...request.msg, chatId: 8n } })
    now.mockRestore()
    const handle = await start(harness, {}, runtimeError)
    try {
      await waitFor(() => expect(failures(runtimeError)).toBe(2))
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toHaveLength(2)
      skipTime(11 * 60_000)
      await handle.done
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      // The other group's message never addressed the bot.
      expect(harness.calls.sendMessage.mock.calls.map(([input]) => input.chatId)).toEqual([7n])
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { await handle.stop() }
  })

  it("keeps saved input through a long outage and runs it once the connection is back", async () => {
    const runtimeError = vi.fn()
    const errors: Record<string, string> = { "7": "timeout" }
    let state = "connecting"
    const harness = await setupMonitorHarness({
      events: [], chats: { "7": { kind: "group", title: "Work" } }, getChatErrors: errors,
      getDiagnostics: () => ({ protocol: { state, ping: { lastPongAt: Date.now() } } }),
      dispatchReplyPayload: { text: "Done." },
    })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("message:7:991", { ...request, msg: { ...request.msg, mentioned: true } })
    const handle = await start(harness, {}, runtimeError)
    try {
      await waitFor(() => expect(failures(runtimeError)).toBe(1))
      skipTime(11 * 60_000)
      await waitFor(() => expect(failures(runtimeError)).toBe(2), 30_000)
      state = "open"
      delete errors["7"]
      await handle.done
      expect(harness.calls.sendMessage.mock.calls.map(([input]) => input.text)).toEqual(["Done."])
    } finally { await handle.stop() }
  })

  it.each([
    ["this version", "message:7:991:1700000016"],
    ["an older version", `message:7:991:1700000016:${"a".repeat(64)}`],
  ])("does not run a message again when it was edited before the replay, after %s ran it", async (_label, id) => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 7n, message: { ...request.msg, message: "edited request" } }],
      chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
    })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept(id, request)
    await inbox.complete([id])
    const handle = await start(harness)
    try {
      await handle.done
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    } finally { await handle.stop() }
  })

  it("retries a paired person's message when the pairing store can't be read", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: 7n, message: request.msg }],
      chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
    })
    harness.calls.readAllowFromStore.mockRejectedValueOnce(new Error("store busy")).mockResolvedValue(["42"])
    const handle = await start(harness, { dmPolicy: "pairing" })
    try {
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect(harness.calls.upsertPairingRequest).not.toHaveBeenCalled()
    } finally { await handle.stop() }
  })

  it("never repeats an uncertain action and emits one recovery notice across restarts", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: {} })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("action:123", { ...request, callbackActionEvent: {
      interactionId: 123n, actionId: "approve", targetMessageId: request.msg.id, data: new Uint8Array([1, 2]),
    } })
    await inbox.beginDispatch(["action:123"])
    const handle = await start(harness)
    await handle.done
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect(harness.calls.answerMessageAction).not.toHaveBeenCalled()
    expect(harness.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 7n, replyToMsgId: 991n, text: expect.stringContaining("Check its result"),
    }))
    await handle.stop()
    const restarted = await setupMonitorHarness({ stateDir: harness.stateDir, events: [], chats: {} })
    const second = await start(restarted)
    try {
      await second.done
      expect(restarted.calls.dispatchReply).not.toHaveBeenCalled()
      expect(restarted.calls.sendMessage).not.toHaveBeenCalled()
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).state("action:123")).toBe("completed")
    } finally { await second.stop() }
  })

  it("retries a failed recovery notice with the same send identity before retiring custody", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: {}, sendMessageErrors: [new Error("temporary send failure")] })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("action:123", { ...request, callbackActionEvent: {
      interactionId: 123n, actionId: "approve", targetMessageId: request.msg.id, data: new Uint8Array([1]),
    } })
    await inbox.beginDispatch(["action:123"])
    const handle = await start(harness)
    await handle.done
    expect((await InlineInboundInbox.open(harness.stateDir, identity)).needsRecoveryNotice("action:123")).toBe(true)
    const randomId = harness.calls.sendMessage.mock.calls[0]?.[0]?.randomId
    expect(typeof randomId).toBe("bigint")
    await handle.stop()
    const restarted = await setupMonitorHarness({ stateDir: harness.stateDir, events: [], chats: {} })
    const second = await start(restarted)
    try {
      await second.done
      expect(restarted.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ randomId }))
      const recovered = await InlineInboundInbox.open(harness.stateDir, identity)
      expect(recovered.state("action:123")).toBe("completed")
      expect(recovered.entries()).toEqual([])
      expect(restarted.calls.answerMessageAction).not.toHaveBeenCalled()
    } finally { await second.stop() }
  })

  it("uses a new recovery notice identity when confirmation was lost and the custody group grows", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: {}, sendMessageErrors: [new Error("send confirmation lost")] })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("message:first", request)
    await inbox.beginDispatch(["message:first"])
    const first = await start(harness)
    await first.done
    const oldNotice = harness.calls.sendMessage.mock.calls[0]?.[0]
    await first.stop()
    const saved = await InlineInboundInbox.open(harness.stateDir, identity)
    expect(saved.state("message:first")).toBe("dispatching")
    await saved.accept("message:second", { ...request, msg: { ...request.msg, id: 992n } })
    await saved.beginDispatch(["message:second"])
    const restarted = await setupMonitorHarness({ stateDir: harness.stateDir, events: [], chats: {} })
    const second = await start(restarted)
    try {
      await second.done
      expect(restarted.calls.sendMessage).toHaveBeenCalledTimes(1)
      const newNotice = restarted.calls.sendMessage.mock.calls[0]?.[0]
      expect(newNotice.randomId).not.toBe(oldNotice.randomId)
      expect(newNotice.text).toContain("2 earlier requests")
      const recovered = await InlineInboundInbox.open(harness.stateDir, identity)
      expect(recovered.state("message:first")).toBe("completed")
      expect(recovered.state("message:second")).toBe("completed")
      expect(restarted.calls.dispatchReply).not.toHaveBeenCalled()
    } finally { await second.stop() }
  })

  it.each(["steer", "followup"] as const)("retains host %s memory-queue uncertainty until an owner recovery handoff", async (deferredToActiveRun) => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: request.chatId, message: request.msg }],
      chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
      dispatchReplyResult: { deferredToActiveRun },
    })
    const first = await start(harness)
    await first.done
    const entries = (await InlineInboundInbox.open<typeof request>(harness.stateDir, identity)).entries()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.state).toBe("dispatching")
    expect(entries[0]?.payload.msg.message).toBe("")
    await first.stop()
    const restarted = await setupMonitorHarness({ stateDir: harness.stateDir, events: [], chats: {} })
    const second = await start(restarted)
    try {
      await second.done
      expect(restarted.calls.dispatchReply).not.toHaveBeenCalled()
      expect(restarted.calls.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ replyToMsgId: request.msg.id }))
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { await second.stop() }
  })

  it("preserves pending message/action order on recovery despite configured debounce", async () => {
    const harness = await setupMonitorHarness({ events: [], chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } } })
    const inbox = await InlineInboundInbox.open(harness.stateDir, identity)
    await inbox.accept("message:one", request)
    await inbox.accept("action:two", { ...request, callbackActionEvent: {
      interactionId: 123n, actionId: "agent:choice", targetMessageId: request.msg.id, data: new Uint8Array(),
    } })
    const handle = await start(harness, { debounceMs: 60_000 })
    try {
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2)
      expect(harness.calls.finalizeInboundContext.mock.calls[0]?.[0]?.MessageSid).toBe("991")
      expect(harness.calls.finalizeInboundContext.mock.calls[1]?.[0]?.MessageActionInteractionId).toBe("123")
    } finally { await handle.stop() }
  })

  it("waits for fresh group follow policy after a cached followed chat has a metadata failure", async () => {
    const errors: Record<string, string> = {}
    const chats = { "7": { kind: "group" as const, title: "Work", dialogFollowMode: 1 } }
    const runtimeError = vi.fn()
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 7n, message: { ...request.msg, id: 990n, mentioned: true, message: "@inlinebot start" } },
        { kind: "message.new", chatId: 7n, message: { ...request.msg, id: 991n, mentioned: false, message: "do not wake on stale follow" } },
      ],
      chats, getChatErrors: errors,
      dispatchReplyPayload: { text: "first reply" },
      onDispatchReply: () => { errors["7"] = "metadata down"; chats["7"].dialogFollowMode = 2 },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ groupPolicy: "open", requireMention: true, debounceMs: 0 }),
      runtime: { log: vi.fn(), error: runtimeError } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("saved input dispatch failed: Error: metadata down")))
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      delete errors["7"]
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { await handle.stop() }
  })

  it.each(["live", "voice", "recovered"] as const)("retries %s Stop authorization after durable acceptance", async (source) => {
    let controlChecks = 0
    const runtimeError = vi.fn()
    const stop = { ...request.msg, id: 992n, message: "/stop" }
    const voice = { ...stop, message: "", media: { media: { oneofKind: "voice", voice: { voice: { id: 5n, cdnUrl: "https://cdn.inline.chat/stop.ogg" } } } } }
    const harness = await setupMonitorHarness({
      events: source === "recovered" ? [] : source === "voice" ? [
        { kind: "message.new", chatId: 7n, message: voice as any },
        { kind: "message.edit", chatId: 7n, message: { ...voice, message: "/stop" } as any },
      ] : [{ kind: "message.new", chatId: 7n, message: stop }],
      chats: { "7": { kind: "group", title: "Ops" } },
      resolveControlCommandGate: ({ hasControlCommand }: any) => {
        // The first check builds the handler context; the second is the
        // explicit cancellation authorization at durable admission.
        if (hasControlCommand && ++controlChecks === 2) throw new Error("authorization temporarily unavailable")
        return { commandAuthorized: true, shouldBlock: false }
      },
    })
    if (source === "recovered") await (await InlineInboundInbox.open(harness.stateDir, identity)).accept("saved-stop", { chatId: 7n, msg: stop })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ groupPolicy: "open", requireMention: false, debounceMs: 60_000, voiceTranscriptWaitMs: 60_000 }),
      runtime: { log: vi.fn(), error: runtimeError } as any, abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("authorization temporarily unavailable")))
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries().map((entry) => entry.state)).toEqual(["pending"])
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { await handle.stop() }
  })

  it("retries a failed durable Stop cancellation without dropping accepted requests", async () => {
    let checks = 0
    let blocked = false
    const restore = () => {
      if (!blocked) return
      const directory = path.join(harness.stateDir, "channels/inline/inbox")
      unlinkSync(directory)
      renameSync(`${directory}-backup`, directory)
      blocked = false
    }
    const runtimeError = vi.fn((message: string) => { if (message.includes("saved input dispatch failed")) restore() })
    const harness = await setupMonitorHarness({
      events: [
        { kind: "message.new", chatId: 7n, message: request.msg },
        { kind: "message.new", chatId: 7n, message: { ...request.msg, id: 992n, message: "/stop" } },
      ],
      chats: { "7": { kind: "group", title: "Ops" } },
      resolveControlCommandGate: ({ hasControlCommand }: any) => {
        // The first check is the Stop's early cancellation pass; failing it
        // leaves the cancellation to beforeDispatch and its retry loop.
        if (hasControlCommand && ++checks === 1) {
          const directory = path.join(harness.stateDir, "channels/inline/inbox")
          renameSync(directory, `${directory}-backup`)
          writeFileSync(directory, "temporarily blocked inbox directory")
          blocked = true
        }
        return { commandAuthorized: true, shouldBlock: false }
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any, account: buildAccount({ groupPolicy: "open", requireMention: false, debounceMs: 60_000 }),
      runtime: { log: vi.fn(), error: runtimeError } as any, abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtimeError).toHaveBeenCalledWith(expect.stringContaining("saved input dispatch failed")))
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries().map((entry) => entry.state)).toEqual(["pending", "pending"])
      await handle.done
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
      expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([])
    } finally { restore(); await handle.stop() }
  })

  it("rebuilds a partially cancelled debounce burst from the surviving post-Stop receipt", async () => {
    let releaseStop!: () => void
    let releaseBurst!: () => void
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve })
    const burstGate = new Promise<void>((resolve) => { releaseBurst = resolve })
    let admitted!: () => void
    const allAdmitted = new Promise<void>((resolve) => { admitted = resolve })
    const harness = await setupMonitorHarness({
      onEventsConsumed: admitted,
      events: [
        { kind: "message.new", chatId: 7n, message: { ...request.msg, message: "cancel this earlier input" } },
        { kind: "message.new", chatId: 7n, message: { ...request.msg, id: 992n, message: "/stop" } },
        { kind: "message.new", chatId: 7n, message: { ...request.msg, id: 993n, message: "keep this later input" } },
      ],
      chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
    })
    let reads = 0
    harness.calls.readAllowFromStore.mockImplementation(async () => {
      if (++reads === 1) await stopGate
      else if (reads === 2) await burstGate
      return []
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let handle: Awaited<ReturnType<typeof start>> | undefined
    try {
      handle = await start(harness, { debounceMs: 40 })
      // Model a single burst regardless of how long the real inbox writes take.
      await allAdmitted
      await vi.advanceTimersByTimeAsync(40)
      vi.useRealTimers()
      await waitFor(() => expect(reads).toBe(2))
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
      releaseStop()
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      releaseBurst()
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(2))
      expect(harness.calls.dispatchReply.mock.calls.map((call) => call[0]?.ctx?.Body)).toEqual(["/stop", "keep this later input"])
      await handle.done
      await vi.waitFor(async () => expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries()).toEqual([]))
    } finally { vi.useRealTimers(); releaseStop(); releaseBurst(); await handle?.stop() }
  })

  it("keeps an SDK receipt unacknowledged when its durable admission write fails", async () => {
    const { InlineSdkClient } = await vi.importActual<typeof import("@inline-chat/realtime-sdk")>("@inline-chat/realtime-sdk")
    const { MockTransport } = await import("../../../../packages/sdk/src/realtime/mock-transport.js")
    const { Method, ServerProtocolMessage, Update } = await import("../../../../packages/protocol/src/core.js")
    const transport = new MockTransport()
    const send = transport.send.bind(transport)
    transport.send = async (message) => {
      await send(message)
      if (message.body.oneofKind === "rpcCall" && message.body.rpcCall.method === Method.GET_UPDATES_STATE) {
        await transport.emitMessage(ServerProtocolMessage.create({ body: { oneofKind: "rpcResult", rpcResult: {
          reqMsgId: message.id, result: { oneofKind: "getUpdatesState", getUpdatesState: { date: 100n, updatesFound: false } },
        } } }))
      }
    }
    const client = new InlineSdkClient({ token: "test", transport, state: {
      load: async () => ({ version: 1, lastSeqByChatId: { "7": 1 } }), save: async () => {},
    } })
    const connecting = client.connect()
    await new Promise((resolve) => setImmediate(resolve))
    await transport.connect()
    await new Promise((resolve) => setImmediate(resolve))
    await transport.emitMessage(ServerProtocolMessage.create({ body: { oneofKind: "connectionOpen", connectionOpen: {} } }))
    await connecting
    const harness = await setupMonitorHarness({ eventClient: client, events: [], chats: {} })
    const handle = await start(harness)
    const done = handle.done.catch((error: unknown) => error)
    try {
      await writeFile(path.join(harness.stateDir, "channels/inline/inbox"), "blocked directory")
      await transport.emitMessage(ServerProtocolMessage.create({ body: { oneofKind: "message", message: {
        payload: { oneofKind: "update", update: { updates: [Update.create({ seq: 2, date: 100n,
          update: { oneofKind: "newMessage", newMessage: { message: { ...request.msg, id: 2n,
            peerId: { type: { oneofKind: "user", user: { userId: 42n } } },
          } } },
        })] } },
      } } }))
      expect(await done).toBeInstanceOf(Error)
      expect(client.exportState().lastSeqByChatId?.["7"]).toBe(1)
      expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    } finally { await handle.stop(); await client.close() }
  })

  it("retains input accepted into a debounce window when the monitor stops before dispatch", async () => {
    const harness = await setupMonitorHarness({
      events: [{ kind: "message.new", chatId: request.chatId, message: request.msg }],
      chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } },
    })
    const first = await start(harness, { debounceMs: 60_000 })
    await first.done
    await first.stop()
    expect(harness.calls.dispatchReply).not.toHaveBeenCalled()
    expect((await InlineInboundInbox.open(harness.stateDir, identity)).entries().map((entry) => entry.state)).toEqual(["pending"])
    const restarted = await setupMonitorHarness({ stateDir: harness.stateDir, events: [], chats: { "7": { kind: "direct", title: "Alice", peerUserId: 42n } } })
    const second = await start(restarted)
    try {
      await second.done
      expect(restarted.calls.dispatchReply).toHaveBeenCalledTimes(1)
    } finally { await second.stop() }
  })
})

describe("inline/monitor bot addressing rules", () => {
  const ROOM = 9600n
  const BOT = 777n
  const SENDER = 51n

  const mention = (offset: number, length: number, userId: bigint) => ({
    type: 1,
    offset: BigInt(offset),
    length: BigInt(length),
    entity: { oneofKind: "mention", mention: { userId } },
  })
  const botCommand = (length: number, botUserId: bigint) => ({
    type: 13,
    offset: 0n,
    length: BigInt(length),
    entity: { oneofKind: "botCommand", botCommand: { botUserId } },
  })
  const history = {
    otherPerson: { id: 590n, date: 1_700_000_590n, fromId: 52n, message: "status is green" },
    bot: { id: 591n, date: 1_700_000_591n, fromId: BOT, message: "I ran the checks", out: true },
    sender: { id: 592n, date: 1_700_000_592n, fromId: SENDER, message: "first thought" },
  }

  async function runInbound(params: {
    message: Record<string, unknown>
    dialogFollowMode?: number
    account?: Record<string, unknown>
    participants?: Array<{ id: bigint; firstName?: string; bot?: boolean }>
    dispatchReplyPayload?: Record<string, unknown>
  }) {
    const runtime = { log: vi.fn(), error: vi.fn() }
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [{
        kind: "message.new",
        chatId: ROOM,
        message: { id: 600n, date: 1_700_000_600n, fromId: SENDER, mentioned: false, ...params.message },
      }],
      chats: {
        [String(ROOM)]: {
          kind: "group",
          title: "Rules room",
          ...(params.dialogFollowMode != null ? { dialogFollowMode: params.dialogFollowMode } : {}),
        },
      },
      historyByChat: { [String(ROOM)]: [history.otherPerson, history.bot, history.sender] },
      ...(params.participants ? { participants: { [String(ROOM)]: params.participants } } : {}),
      dispatchReplyPayload: params.dispatchReplyPayload ?? { text: "bot reply" },
    } as any)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", historyLimit: 10, ...params.account } as any),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log,
    })
    return { harness, handle, runtime, log }
  }

  async function expectNoTurn(
    run: Awaited<ReturnType<typeof runInbound>>,
    reason = `inline: drop group chat ${String(ROOM)} (no mention)`,
  ) {
    try {
      await waitFor(() => expect(run.runtime.log).toHaveBeenCalledWith(expect.stringContaining(reason)))
      expect(run.harness.calls.dispatchReply).not.toHaveBeenCalled()
      expect(run.harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally {
      await run.handle.stop()
    }
  }

  async function expectTurn(run: Awaited<ReturnType<typeof runInbound>>) {
    try {
      await waitFor(() => expect(run.harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
    } finally {
      await run.handle.stop()
    }
  }

  it("is addressed when this bot is in the leading run of mentions", async () => {
    await expectTurn(await runInbound({
      message: {
        message: "@Ada, @inlinebot compare",
        mentioned: true,
        entities: { entities: [mention(0, 4, 42n), mention(6, 10, BOT)] },
      },
      account: { requireMention: true },
    }))
  })

  it("takes no turn in a free-response room when the message leads with someone else", async () => {
    await expectNoTurn(await runInbound({
      message: {
        message: "@Ada can you check",
        entities: { entities: [mention(0, 4, 42n)] },
      },
      account: { requireMention: false },
    }))
  })

  it("takes no turn on a reply to the bot that leads with someone else", async () => {
    await expectNoTurn(await runInbound({
      message: {
        message: "@Ada see above",
        replyToMsgId: history.bot.id,
        entities: { entities: [mention(0, 4, 42n)] },
      },
      account: { requireMention: true, replyToBotWithoutMention: true },
    }))
  })

  it("ignores a reply to another person in a followed thread", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "agreed", replyToMsgId: history.otherPerson.id },
      dialogFollowMode: 1,
      account: { requireMention: true },
    }))
  })

  it("ignores a reply to another person in a free-response room", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "agreed", replyToMsgId: history.otherPerson.id },
      account: { requireMention: false },
    }))
  })

  it("answers a reply to another person that mentions the bot", async () => {
    await expectTurn(await runInbound({
      message: {
        message: "@inlinebot is this right?",
        mentioned: true,
        replyToMsgId: history.otherPerson.id,
        entities: { entities: [mention(0, 10, BOT)] },
      },
      account: { requireMention: false },
    }))
  })

  it("treats a reply to the sender's own message as ordinary conversation", async () => {
    await expectTurn(await runInbound({
      message: { message: "and one more thing", replyToMsgId: history.sender.id },
      dialogFollowMode: 1,
      account: { requireMention: true },
    }))
  })

  it("lets an explicit unfollow beat a free-response room", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "anyone around?" },
      dialogFollowMode: 2,
      account: { requireMention: false },
    }))
  })

  it("still answers mentions and replies in an unfollowed free-response room", async () => {
    await expectTurn(await runInbound({
      message: {
        message: "@inlinebot over here",
        mentioned: true,
        entities: { entities: [mention(0, 10, BOT)] },
      },
      dialogFollowMode: 2,
      account: { requireMention: false },
    }))
    const reply = await runInbound({
      message: { message: "what did you find?", replyToMsgId: history.bot.id },
      dialogFollowMode: 2,
      account: { requireMention: false },
    })
    await waitFor(() => expect(reply.harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
      expect.objectContaining({ ImplicitMentionKinds: ["reply_to_bot"] }),
    ))
    await expectTurn(reply)
  })

  it("wakes on another bot's reply to this bot, tells the agent it needs no answer, and doesn't quote it", async () => {
    const run = await runInbound({
      message: { message: "done, results attached", replyToMsgId: history.bot.id },
      account: { requireMention: true },
      participants: [{ id: SENDER, firstName: "Worker Bot", bot: true }],
    })
    try {
      await waitFor(() => expect(run.harness.calls.sendMessage).toHaveBeenCalledTimes(1))
      expect(run.harness.calls.sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("replyToMsgId")
      expect(run.harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({
          GroupSystemPrompt: expect.stringContaining("another bot's reply to you"),
        }),
      )
    } finally {
      await run.handle.stop()
    }
  })

  it("doesn't post an error reply to another bot's hand-back", async () => {
    const run = await runInbound({
      message: { message: "4", replyToMsgId: history.bot.id },
      account: { requireMention: true },
      participants: [{ id: SENDER, firstName: "Worker Bot", bot: true }],
      dispatchReplyPayload: { text: "⚠️ The AI service returned an empty reply. Please try again.", isError: true },
    })
    try {
      await waitFor(() => expect(run.harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(run.log.warn).toHaveBeenCalledWith(
        expect.stringContaining("dropped error reply to bot hand-back"),
      ))
      // Let the turn finish, so the plugin's own empty-reply fallback would have run.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(run.harness.calls.sendMessage).not.toHaveBeenCalled()
    } finally {
      await run.handle.stop()
    }
  })

  it("keeps another bot's reply to someone else as context", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "done", replyToMsgId: history.otherPerson.id },
      account: { requireMention: false },
      participants: [{ id: SENDER, firstName: "Worker Bot", bot: true }],
    }), "inline: observe bot reply to someone else")
  })

  it("quotes a bot that asked by mention so the answer reaches it", async () => {
    const run = await runInbound({
      message: {
        message: "@inlinebot check this",
        mentioned: true,
        entities: { entities: [mention(0, 10, BOT)] },
      },
      account: { requireMention: true },
      participants: [{ id: SENDER, firstName: "Worker Bot", bot: true }],
    })
    try {
      await waitFor(() => expect(run.harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: ROOM, replyToMsgId: 600n }),
      ))
    } finally {
      await run.handle.stop()
    }
  })

  it("answers a bot in place in a chat set to On, so the answer reaches it", async () => {
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [{
        kind: "message.new",
        chatId: ROOM,
        message: {
          id: 600n,
          date: 1_700_000_600n,
          fromId: SENDER,
          mentioned: true,
          message: "@inlinebot check this",
          entities: { entities: [mention(0, 10, BOT)] },
        },
      }],
      chats: { [String(ROOM)]: { kind: "group", title: "Rules room" } },
      participants: { [String(ROOM)]: [{ id: SENDER, firstName: "Worker Bot", bot: true }] },
      dispatchReplyPayload: { text: "bot reply" },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: { channels: { inline: { groups: { [String(ROOM)]: { replyThreadMode: "on" } } } } } as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true }),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: ROOM, replyToMsgId: 600n }),
      ))
      expect(harness.calls.invokeRaw).not.toHaveBeenCalledWith(
        42,
        expect.objectContaining({ oneofKind: "createSubthread" }),
      )
    } finally {
      await handle.stop()
    }
  })

  it("ignores a registered command no bot claimed", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "/status", entities: { entities: [botCommand(7, 0n)] } },
      dialogFollowMode: 1,
      account: { requireMention: false, groupAllowFrom: [String(SENDER)], debounceMs: 0 },
    }), "inline: drop command no bot claimed")
  })

  it("sees a follow the server set after the chat was first read", async () => {
    const chats: Record<string, { kind: "group"; title: string; dialogFollowMode?: number }> = {
      [String(ROOM)]: { kind: "group", title: "Rules room" },
    }
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [
        {
          kind: "message.new",
          chatId: ROOM,
          message: {
            id: 600n,
            date: 1_700_000_600n,
            fromId: SENDER,
            mentioned: true,
            message: "@inlinebot start",
            entities: { entities: [mention(0, 10, BOT)] },
          },
        },
        {
          kind: "message.new",
          chatId: ROOM,
          message: { id: 601n, date: 1_700_000_601n, fromId: SENDER, mentioned: false, message: "and then?" },
        },
      ],
      chats,
      dispatchReplyPayload: { text: "bot reply" },
      onDispatchReply: () => {
        chats[String(ROOM)]!.dialogFollowMode = 1
      },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, debounceMs: 0 } as any),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({ Body: "and then?", ImplicitMentionKinds: ["follow_mode"] }),
      ))
    } finally {
      await handle.stop()
    }
  })

  it("treats someone added to a DM thread as a group guest, in their own session", async () => {
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [{
        kind: "message.new",
        chatId: 8912n,
        message: {
          id: 5n,
          date: 1_700_000_015n,
          fromId: 99n,
          mentioned: true,
          message: "@inlinebot hello",
          entities: { entities: [mention(0, 10, BOT)] },
        },
      }],
      chats: {
        "89": { kind: "direct", title: "DM", peerUserId: 51n },
        "8912": { kind: "group", title: "Reply", parentChatId: 89n, parentMessageId: 12n },
      },
      historyByChat: { "89": [{ id: 12n, date: 1_700_000_014n, fromId: 51n, message: "private" }] },
      dispatchReplyPayload: { text: "hi" },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", groupPolicy: "open", requireMention: true, debounceMs: 0 } as any),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      const context = harness.calls.finalizeInboundContext.mock.calls[0]?.[0]
      expect(context.ChatType).not.toBe("direct")
      expect(context.SessionKey).not.toContain("direct:51")
    } finally {
      await handle.stop()
    }
  })

  it("drops updates recorded before the gateway started, and keeps live ones", async () => {
    const nowSeconds = BigInt(Math.floor(Date.now() / 1000))
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [
        {
          kind: "message.new",
          chatId: 9700n,
          date: 1_700_000_000n,
          message: { id: 1n, date: 1_700_000_000n, fromId: SENDER, message: "from long ago" },
        },
        {
          kind: "message.new",
          chatId: 9700n,
          date: nowSeconds,
          message: { id: 2n, date: nowSeconds, fromId: SENDER, message: "just now" },
        },
      ],
      chats: { "9700": { kind: "direct", title: "DM", peerUserId: SENDER } },
      dispatchReplyPayload: { text: "ok" },
    } as any)
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ dmPolicy: "open", dropPendingOnColdBoot: true, debounceMs: 0 } as any),
      runtime: { log: vi.fn(), error: vi.fn() } as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1))
      expect(harness.calls.finalizeInboundContext).toHaveBeenCalledWith(
        expect.objectContaining({ Body: "just now" }),
      )
      expect(harness.calls.finalizeInboundContext).not.toHaveBeenCalledWith(
        expect.objectContaining({ Body: "from long ago" }),
      )
    } finally {
      await handle.stop()
    }
  })

  it("ignores a command the app attached to another bot", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "/stop", entities: { entities: [botCommand(5, 999n)] } },
      dialogFollowMode: 1,
      account: { requireMention: false },
    }), `inline: drop command targeted at another bot chat=${String(ROOM)}`)
  })

  it("does not run a bare command sent as a reply to another person", async () => {
    await expectNoTurn(await runInbound({
      message: { message: "/new", replyToMsgId: history.otherPerson.id },
      account: { requireMention: false, groupAllowFrom: [String(SENDER)], debounceMs: 0 },
    }))
  })

  it("ends the leading run at words other than commas", async () => {
    await expectNoTurn(await runInbound({
      message: {
        message: "@Ada and @inlinebot compare",
        mentioned: true,
        entities: { entities: [mention(0, 4, 42n), mention(9, 10, BOT)] },
      },
      account: { requireMention: true },
    }))
  })

  it("wakes directly for a command the app attached to this bot", async () => {
    await expectTurn(await runInbound({
      message: { message: "/summarize the thread", entities: { entities: [botCommand(10, BOT)] } },
      account: { requireMention: true, groupAllowFrom: [String(SENDER)], debounceMs: 0 },
    }))
  })

  it("refetches follow state after a tool changes it outside the monitor", async () => {
    const { markInlineFollowModeChanged } = await import("./follow-command")
    const runtime = { log: vi.fn(), error: vi.fn() }
    const chats: Record<string, { kind: "group"; title: string; dialogFollowMode: number }> = {
      "9601": { kind: "group", title: "Follow change room", dialogFollowMode: 1 },
    }
    const harness = await setupMonitorHarness({
      me: { userId: BOT, username: "inlinebot" },
      events: [
        {
          kind: "message.new",
          chatId: 9601n,
          message: { id: 610n, date: 1_700_000_610n, fromId: SENDER, message: "please unfollow this chat", mentioned: false },
        },
        {
          kind: "message.new",
          chatId: 9601n,
          message: { id: 611n, date: 1_700_000_611n, fromId: SENDER, message: "still chatting here", mentioned: false },
        },
      ],
      chats,
      dispatchReplyPayload: { text: "Unfollowed." },
      dispatchReplyBlocker: () => {
        chats["9601"]!.dialogFollowMode = 2
        markInlineFollowModeChanged({ accountId: "default", chatId: 9601n })
      },
    })
    const handle = await harness.monitorInlineProvider({
      cfg: {} as any,
      account: buildAccount({ groupPolicy: "open", requireMention: true, debounceMs: 0 }),
      runtime: runtime as any,
      abortSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    try {
      await waitFor(() => expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("inline: drop group chat 9601 (no mention)"),
      ))
      expect(harness.calls.dispatchReply).toHaveBeenCalledTimes(1)
    } finally {
      await handle.stop()
    }
  })
})
