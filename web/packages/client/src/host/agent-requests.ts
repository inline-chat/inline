/**
 * What the app asks the server about an agent's settings, and what comes back
 * in the app's own words. The settings of a chat are a document the agent's
 * own software keeps (`BotChatSettingsDocument`): the server passes the
 * request on, and says so when the agent does not answer.
 */
import {
  AgentGrantOperation,
  AgentOutputMode as ProtocolOutputMode,
  BotCapability_Kind,
  BotChatSettingsInfo_Tone,
  BotChatSettingsProblem_Code,
  Method,
  type AgentConfigurationCatalog,
  type AgentThreadContext,
  type BotChatSettingsDocument,
  type BotChatSettingsItem,
  type BotChatSettingsResponse,
  type RpcCall,
  type RpcResult,
} from "@inline-chat/protocol/core"
import type {
  ActionAnswer,
  AgentCatalog,
  AgentOption,
  AgentOutputMode,
  AgentSettingItem,
  ChatAgentsResource,
  ThreadAgent,
} from "@inline/core-protocol"
import { userId as makeUserId, type ChatID, type UserID } from "@inline/ids"
import type { Db } from "../database"
import type { AgentDocument, AgentOverride, SavedAgent } from "../database/models"
import type { RealtimeClient } from "../realtime/realtime"
import { upsertChat, upsertUser } from "../realtime/transactions/mappers"
import { actionAnswer } from "./action-answer"
import { inputPeerForChat } from "./peers"
import { RpcActionTransaction, RpcQueryTransaction } from "./rpc-action"

/** The version of the settings this app reads. */
const VERSION = 1

/** What an agent said to a request about its settings. */
export type AgentReply = {
  document?: AgentDocument
  problem?: { kind: "stale" | "unreachable" | "refused"; message: string }
  /** For the person who pressed. */
  answer?: ActionAnswer
}

export type AgentRequests = {
  chatAgents(chatId: ChatID): Promise<Omit<ChatAgentsResource, "kind">>
  overrides(chatId: ChatID): Promise<Map<UserID, AgentOverride>>
  document(chatId: ChatID, botUserId: UserID): Promise<AgentReply>
  change(chatId: ChatID, botUserId: UserID, itemId: string, value: boolean | string | undefined, revision: string): Promise<AgentReply>
  catalog(chatId: ChatID, botUserId: UserID): Promise<AgentCatalog | undefined>
  /** What is true of an agent in every chat, as far as the viewer may ask. */
  facts(botUserId: UserID): Promise<SavedAgent>
  /** Whether the agent has started in the chat, which settles its folder. Its owner may ask. */
  started(chatId: ChatID, botUserId: UserID): Promise<boolean>
  setThread(chatId: ChatID, agent: ThreadAgent): Promise<void>
  /** Resolves with the chat's own choice as the server has it. */
  setOutput(chatId: ChatID, botUserId: UserID, mode: AgentOutputMode | undefined): Promise<AgentOverride>
  /** Resolves with the count of the agent's settings. */
  setUsualOutput(botUserId: UserID, mode: AgentOutputMode): Promise<number>
}

type ResultKind = NonNullable<RpcResult["result"]["oneofKind"]>
type ResultOf<Kind extends ResultKind> = Extract<RpcResult["result"], { oneofKind: Kind }>

const optional = <K extends string>(key: K, value: string | undefined) => (value ? { [key]: value } : {}) as { [P in K]?: string }

export const outputMode = (mode: ProtocolOutputMode | undefined): AgentOutputMode | undefined => {
  if (mode === ProtocolOutputMode.FRIENDLY) return "friendly"
  if (mode === ProtocolOutputMode.DETAILED) return "detailed"
  return undefined
}

const protocolMode = (mode: AgentOutputMode | undefined) => {
  if (mode === undefined) return ProtocolOutputMode.UNSPECIFIED
  return mode === "friendly" ? ProtocolOutputMode.FRIENDLY : ProtocolOutputMode.DETAILED
}

export const protocolThreadAgent = (agent: ThreadAgent): AgentThreadContext => ({
  botUserId: BigInt(agent.botUserId),
  ...(agent.agentId ? { agentId: BigInt(agent.agentId) } : {}),
  configuration: {
    ...(agent.projectId ? { projectId: agent.projectId } : {}),
    ...(agent.modelId ? { modelId: agent.modelId } : {}),
    ...(agent.reasoningId ? { reasoningEffortId: agent.reasoningId } : {}),
  },
})

type NamedOption = { id: string; label: string; description?: string }

const namedOption = ({ id, label, description }: NamedOption): AgentOption => ({ id, label, ...optional("description", description) })

export const agentCatalog = ({ projects, models, reasoning }: AgentConfigurationCatalog): AgentCatalog => ({
  ...(projects ? { projects: projects.options.map(namedOption), ...optional("defaultProjectId", projects.defaultProjectId) } : {}),
  ...(models
    ? {
        models: models.options.map((option) => ({
          ...namedOption(option),
          ...(option.reasoningEffortIds.length > 0 ? { reasoningIds: option.reasoningEffortIds } : {}),
          ...optional("defaultReasoningId", option.defaultReasoningEffortId),
        })),
        ...optional("defaultModelId", models.defaultModelId),
      }
    : {}),
  ...(reasoning ? { reasoning: reasoning.options.map(namedOption) } : {}),
})

const TONES: Partial<Record<BotChatSettingsInfo_Tone, "success" | "warning" | "error">> = {
  [BotChatSettingsInfo_Tone.SUCCESS]: "success",
  [BotChatSettingsInfo_Tone.WARNING]: "warning",
  [BotChatSettingsInfo_Tone.ERROR]: "error",
}

const control = ({ control }: BotChatSettingsItem): AgentSettingItem["control"] | undefined => {
  switch (control.oneofKind) {
    case "toggle":
      return { kind: "toggle", value: control.toggle.value }
    case "select":
      return {
        kind: "select",
        value: control.select.value,
        options: control.select.options.map(({ value, label, description, disabled }) => ({
          ...namedOption({ id: value, label, ...optional("description", description) }),
          ...(disabled ? { disabled } : {}),
        })),
      }
    case "info": {
      const tone = TONES[control.info.tone]
      return { kind: "info", text: control.info.text, ...(tone ? { tone } : {}) }
    }
    case "button":
      return { kind: "button", ...(control.button.opensUrl ? { opensUrl: true } : {}) }
    case "folder":
      return {
        kind: "folder",
        value: control.folder.value,
        host: control.folder.hostLabel,
        options: control.folder.recentFolders.map(({ value, label, parentHint, disabled }) => ({
          ...namedOption({ id: value, label, ...optional("description", parentHint) }),
          ...(disabled ? { disabled } : {}),
        })),
      }
    default:
      // A control of a newer version.
      return undefined
  }
}

const agentDocument = ({ revision, sections }: BotChatSettingsDocument): AgentDocument => ({
  revision,
  sections: sections.map(({ id, title, description, items }) => ({
    id,
    ...optional("title", title),
    ...optional("description", description),
    items: items.flatMap((item) => {
      const itemControl = control(item)
      if (!itemControl) return []
      return {
        id: item.id,
        ...optional("label", item.label),
        ...optional("description", item.description),
        ...(item.disabled ? { disabled: true } : {}),
        ...optional("disabledReason", item.disabledReason),
        control: itemControl,
      }
    }),
  })),
})

const agentReply = (response: BotChatSettingsResponse | undefined): AgentReply => {
  const answer = actionAnswer(response?.ui)
  const told = answer ? { answer } : {}
  switch (response?.result.oneofKind) {
    case "document":
      return { document: agentDocument(response.result.document), ...told }
    case "problem": {
      const { code, message, currentDocument } = response.result.problem
      const kind =
        code === BotChatSettingsProblem_Code.STALE ? "stale" : code === BotChatSettingsProblem_Code.UNREACHABLE ? "unreachable" : "refused"
      return {
        ...(currentDocument ? { document: agentDocument(currentDocument) } : {}),
        problem: { kind, message: kind === "unreachable" ? "The agent can’t be reached." : message || "The agent couldn’t change this." },
        ...told,
      }
    }
    default:
      throw new Error("invalid")
  }
}

/** The requests, sent through the account's connection. */
export const agentRequests = (realtime: RealtimeClient, db: Db): AgentRequests => {
  /** Send one, and read its answer in the commit that settles it. */
  const send = async <Kind extends ResultKind, Value>(
    kind: Kind,
    method: Method,
    input: RpcCall["input"],
    read: (result: ResultOf<Kind>, db: Db) => Value,
    options: { chatId?: ChatID; change?: boolean } = {},
  ): Promise<Value> => {
    let value: { read: Value } | undefined
    const Transaction = options.change ? RpcActionTransaction : RpcQueryTransaction
    const transaction = new Transaction(
      method,
      input,
      (result, writer) => {
        if (result?.oneofKind !== kind) throw new Error("invalid")
        value = { read: read(result as ResultOf<Kind>, writer) }
      },
      options.chatId ? { chatId: options.chatId } : {},
    )
    // A question that gets no answer is given up, and can be asked again.
    await (options.change ? realtime.execute(transaction) : realtime.query(transaction))
    if (!value) throw new Error("invalid")
    return value.read
  }
  const peerId = (chatId: ChatID) => inputPeerForChat(db, chatId)

  return {
    chatAgents: (chatId) =>
      send(
        "getPeerBots",
        Method.GET_PEER_BOTS,
        { oneofKind: "getPeerBots", getPeerBots: { peerId: peerId(chatId) } },
        ({ getPeerBots: { bots, suggestedBotUserId } }, writer) => {
          const agents = bots.flatMap(({ bot, capabilities }) => {
            if (!bot) return []
            upsertUser(writer, bot)
            const can = (kind: BotCapability_Kind) => capabilities.some((capability) => capability.kind === kind)
            return { botUserId: makeUserId(bot.id), settings: can(BotCapability_Kind.CHAT_SETTINGS), output: can(BotCapability_Kind.OUTPUT_MODE) }
          })
          return { agents, ...(suggestedBotUserId ? { suggested: makeUserId(suggestedBotUserId) } : {}) }
        },
        { chatId },
      ),

    overrides: (chatId) =>
      send(
        "getAgentParticipations",
        Method.GET_AGENT_PARTICIPATIONS,
        { oneofKind: "getAgentParticipations", getAgentParticipations: { peerId: peerId(chatId) } },
        ({ getAgentParticipations: { participations } }) =>
          new Map(participations.map((entry) => [makeUserId(entry.botUserId), agentOverride(entry)])),
        { chatId },
      ),

    document: (chatId, botUserId) =>
      send(
        "requestBotChatSettings",
        Method.REQUEST_BOT_CHAT_SETTINGS,
        { oneofKind: "requestBotChatSettings", requestBotChatSettings: { peerId: peerId(chatId), botUserId: BigInt(botUserId), version: VERSION } },
        (result) => agentReply(result.requestBotChatSettings.response),
        { chatId },
      ),

    change: (chatId, botUserId, itemId, value, documentRevision) =>
      send(
        "invokeBotChatSettingsItem",
        Method.INVOKE_BOT_CHAT_SETTINGS_ITEM,
        {
          oneofKind: "invokeBotChatSettingsItem",
          invokeBotChatSettingsItem: {
            peerId: peerId(chatId),
            botUserId: BigInt(botUserId),
            version: VERSION,
            itemId,
            documentRevision,
            ...(value === undefined
              ? {}
              : {
                  value: {
                    value:
                      typeof value === "boolean"
                        ? { oneofKind: "boolValue" as const, boolValue: value }
                        : { oneofKind: "stringValue" as const, stringValue: value },
                  },
                }),
          },
        },
        (result) => agentReply(result.invokeBotChatSettingsItem.response),
        { chatId, change: true },
      ),

    catalog: (chatId, botUserId) =>
      send(
        "getBotConfigurationCatalog",
        Method.GET_BOT_CONFIGURATION_CATALOG,
        { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: BigInt(botUserId), peerId: peerId(chatId) } },
        ({ getBotConfigurationCatalog: { catalog } }) => catalog && agentCatalog(catalog),
        { chatId },
      ),

    facts: async (botUserId) => {
      const bot = BigInt(botUserId)
      const facts = await Promise.allSettled([
        send(
          "getAgentAccess",
          Method.GET_AGENT_ACCESS,
          { oneofKind: "getAgentAccess", getAgentAccess: { botUserId: 0n, userId: 0n, botUserIds: [bot] } },
          ({ getAgentAccess }): SavedAgent => {
            const access = getAgentAccess.access.find((entry) => entry.botUserId === bot)
            const owner = access?.isOwner === true
            return { owner, manages: owner || access?.operations.includes(AgentGrantOperation.CONFIGURE) === true }
          },
        ),
        send(
          "getAgentSettings",
          Method.GET_AGENT_SETTINGS,
          { oneofKind: "getAgentSettings", getAgentSettings: { botUserId: bot } },
          ({ getAgentSettings: { settings } }): SavedAgent => ({
            usual: outputMode(settings?.defaultOutputMode) ?? "detailed",
            settingsRevision: Number(settings?.revision ?? 0n),
          }),
        ),
        send(
          "getAgentRuntime",
          Method.GET_AGENT_RUNTIME,
          { oneofKind: "getAgentRuntime", getAgentRuntime: { botUserId: bot } },
          ({ getAgentRuntime: { runtime } }): SavedAgent => ({ runtime: runtime !== undefined, ...optional("bridgeVersion", runtime?.bridgeVersion) }),
        ),
      ])
      // Somebody without access to the agent is refused some of them.
      return Object.assign({}, ...facts.map((fact) => (fact.status === "fulfilled" ? fact.value : {})))
    },

    started: (chatId, botUserId) =>
      send(
        "getAgentSession",
        Method.GET_AGENT_SESSION,
        { oneofKind: "getAgentSession", getAgentSession: { peerId: peerId(chatId), botUserId: BigInt(botUserId) } },
        ({ getAgentSession }) => getAgentSession.connection !== undefined,
        { chatId },
      ),

    setThread: (chatId, agent) =>
      send(
        "updateChatInfo",
        Method.UPDATE_CHAT_INFO,
        { oneofKind: "updateChatInfo", updateChatInfo: { chatId: BigInt(chatId), agentContext: protocolThreadAgent(agent) } },
        ({ updateChatInfo: { chat } }, writer) => {
          if (chat) upsertChat(writer, chat)
        },
        { chatId, change: true },
      ),

    setOutput: (chatId, botUserId, mode) =>
      send(
        "setAgentParticipation",
        Method.SET_AGENT_PARTICIPATION,
        {
          oneofKind: "setAgentParticipation",
          setAgentParticipation: { peerId: peerId(chatId), botUserId: BigInt(botUserId), mode: 0, outputMode: protocolMode(mode) },
        },
        ({ setAgentParticipation: { participation } }) => (participation ? agentOverride(participation) : { ...(mode ? { mode } : {}), revision: 0 }),
        { chatId, change: true },
      ),

    setUsualOutput: (botUserId, mode) =>
      send(
        "updateAgentSettings",
        Method.UPDATE_AGENT_SETTINGS,
        { oneofKind: "updateAgentSettings", updateAgentSettings: { botUserId: BigInt(botUserId), defaultOutputMode: protocolMode(mode) } },
        ({ updateAgentSettings: { settings } }) => Number(settings?.revision ?? 0n),
        { change: true },
      ),
  }
}

export const agentOverride = ({ outputMode: mode, revision }: { outputMode?: ProtocolOutputMode; revision: bigint }): AgentOverride => {
  const chosen = outputMode(mode)
  return { ...(chosen ? { mode: chosen } : {}), revision: Number(revision) }
}

/**
 * Whether a thread with nothing chosen runs what the bridge lists as its
 * default, also when it ran something else before. True from this version on;
 * an older bridge, or one whose version only its owner sees, is given the
 * default by name.
 */
export const goesBackToDefaults = (version: string | undefined): boolean => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?/.exec(version ?? "")
  if (!match) return false
  const [major, minor, patch, alpha] = match.slice(1).map((part) => (part === undefined ? undefined : Number(part)))
  const parts = [major!, minor!, patch!, alpha ?? Number.POSITIVE_INFINITY]
  const first = [0, 7, 27, 49]
  const at = parts.findIndex((part, index) => part !== first[index])
  return at < 0 || parts[at]! > first[at]!
}
