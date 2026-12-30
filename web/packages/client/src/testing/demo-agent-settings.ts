/**
 * An agent's settings as its bridge and the server answer about them: one
 * document per chat with folder, model, reasoning, permissions and usage
 * (`cli/src/bridge/v2/settings.rs`), the server's preset of the threads made
 * for it (`messages.updateChatInfo.ts`), and how it presents its work
 * (`agents.ts`). For the demo, and for tests of the app's side of it.
 */
import {
  AgentOutputMode,
  AgentRuntime,
  AgentRuntimeStatus,
  AgentSessionConnection,
  BotCapability_Kind,
  BotChatSettingsProblem_Code,
  RpcError_Code,
  Update,
  type AgentConfigurationCatalog,
  type AgentParticipation,
  type AgentThreadContext,
  type BotChatSettingsDocument,
  type BotChatSettingsItem,
  type BotChatSettingsResponse,
  type MessageActionResponseUi,
  type RpcCall,
  type User,
} from "@inline-chat/protocol/core"
import { inputPeerChatId } from "./server-model/protocol"
import type { RpcOutcome } from "./server-model"

const DEFAULT = "__inline_provider_default__"
const DEFAULT_OPTION = { value: DEFAULT, label: "Default", description: "What the harness uses on its own.", disabled: false }

const EFFORTS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
]
const ALL_EFFORTS = EFFORTS.map(({ id }) => id)

/** What Claude's bridge lists: the current models and those before them. */
export const DEMO_CATALOG: AgentConfigurationCatalog = {
  projects: {
    options: [
      { id: "workspace-inline", label: "inline", description: "~/dev/inline" },
      { id: "workspace-landing", label: "landing", description: "~/dev/landing" },
      { id: "workspace-scratch", label: "scratch", description: "~/dev/scratch" },
    ],
    defaultProjectId: "workspace-inline",
  },
  models: {
    options: [
      { id: "opus", label: "Opus 5.6", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "high" },
      { id: "sonnet", label: "Sonnet 5.6", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "medium" },
      { id: "haiku", label: "Haiku 5.5", reasoningEffortIds: ["low", "medium"], defaultReasoningEffortId: "low" },
      { id: "fable", label: "Fable 5.2", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "high" },
      { id: "claude-opus-5-5", label: "Opus 5.5", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "high" },
      { id: "claude-opus-4-8", label: "Opus 4.8", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "high" },
      { id: "claude-sonnet-5", label: "Sonnet 5", reasoningEffortIds: ALL_EFFORTS, defaultReasoningEffortId: "medium" },
    ],
    defaultModelId: "opus",
  },
  reasoning: { options: EFFORTS },
}

const PERMISSIONS = [
  { value: "default", label: "Ask first", description: "Asks before it changes files or runs commands.", disabled: false },
  { value: "acceptEdits", label: "Edits files", description: "Changes files by itself and asks before commands.", disabled: false },
  { value: "auto", label: "Auto", description: "Does routine work by itself and asks about the rest.", disabled: false },
  { value: "bypassPermissions", label: "Full access", description: "Never asks.", disabled: false },
]

type ChatSettings = { revision: number; model: string; reasoning: string; permissions: string; folder: string; used: number }

/** What is kept across reloads: the settings by chat ID, and where the agent has worked. */
export type DemoPersistedAgentSettings = { chats: [string, ChatSettings][]; started: string[] }

export const isDemoPersistedAgentSettings = (value: DemoPersistedAgentSettings) =>
  Array.isArray(value.chats) &&
  value.chats.every((entry) => Array.isArray(entry) && /^\d+$/.test(entry[0]) && typeof entry[1]?.revision === "number") &&
  Array.isArray(value.started) &&
  value.started.every((id) => /^\d+$/.test(id))

export type DemoAgentSettingsHost = {
  readonly botUserId: bigint
  readonly ownerUserId: bigint
  now(): number
  /** Whether the agent is in the chat. */
  isIn(chatId: bigint): boolean
  bot(): User | undefined
  /** Tell every session, as the server does. */
  push(updates: Update[]): void
  /** Something changed that a reload should keep. */
  onChange?(): void
  /** Store a thread's new preset, and answer as `updateChatInfo` does. */
  setThread?(chatId: bigint, context: AgentThreadContext): RpcOutcome
}

export class DemoAgentSettings {
  /** The bridge does not answer. */
  unreachable = false
  /** Called for each change before it is taken: what the agent answers to it instead. */
  refuse: ((itemId: string, value: string | boolean | undefined) => string | undefined) | undefined
  /** What the agent tells the person who pressed a button. */
  answer: ((itemId: string) => MessageActionResponseUi | undefined) | undefined
  bridgeVersion = "0.7.27"
  /** Chats where the agent has worked: a thread of its own keeps its folder there. */
  readonly started = new Set<bigint>()
  private readonly chats = new Map<bigint, ChatSettings>()
  private readonly outputs = new Map<bigint, { mode: AgentOutputMode; revision: bigint }>()
  private usual = AgentOutputMode.DETAILED
  private usualRevision = 0n

  constructor(private readonly host: DemoAgentSettingsHost) {}

  /** Answers the calls about the agent's settings; undefined for every other one. */
  handle(input: RpcCall["input"]): RpcOutcome | undefined {
    const { botUserId, ownerUserId } = this.host
    switch (input.oneofKind) {
      case "getPeerBots": {
        const chatId = inputPeerChatId(input.getPeerBots.peerId)
        const bot = chatId !== undefined && this.host.isIn(chatId) ? this.host.bot() : undefined
        const capabilities = [
          { kind: BotCapability_Kind.CHAT_SETTINGS, version: 1 },
          { kind: BotCapability_Kind.AGENT_CONFIGURATION, version: 1, agentConfiguration: DEMO_CATALOG },
        ]
        return { result: { oneofKind: "getPeerBots", getPeerBots: { bots: bot ? [{ bot, capabilities, agents: [] }] : [], ...(bot ? { suggestedBotUserId: botUserId } : {}) } } }
      }
      case "getAgentParticipations": {
        const chatId = inputPeerChatId(input.getAgentParticipations.peerId)
        const participations = chatId !== undefined && this.outputs.has(chatId) ? [this.participation(chatId)] : []
        return { result: { oneofKind: "getAgentParticipations", getAgentParticipations: { participations } } }
      }
      case "setAgentParticipation": {
        const { peerId, outputMode } = input.setAgentParticipation
        const chatId = inputPeerChatId(peerId)
        if (chatId === undefined) return { error: { code: RpcError_Code.PEER_ID_INVALID, message: "peer" } }
        this.setOutput(chatId, outputMode ?? AgentOutputMode.UNSPECIFIED)
        return { result: { oneofKind: "setAgentParticipation", setAgentParticipation: { participation: this.participation(chatId) } } }
      }
      case "getAgentAccess": {
        const access = input.getAgentAccess.botUserIds
          .filter((id) => id === botUserId)
          .map(() => ({ botUserId, isOwner: true, operations: [], ownerUserId, canMessage: true, canReply: false }))
        return { result: { oneofKind: "getAgentAccess", getAgentAccess: { isOwner: true, operations: [], access } } }
      }
      case "getAgentSettings":
        return { result: { oneofKind: "getAgentSettings", getAgentSettings: { settings: this.settings() } } }
      case "updateAgentSettings":
        this.usual = input.updateAgentSettings.defaultOutputMode ?? this.usual
        this.usualRevision += 1n
        this.host.push([Update.create({ update: { oneofKind: "agentSettings", agentSettings: { settings: this.settings() } } })])
        return { result: { oneofKind: "updateAgentSettings", updateAgentSettings: { settings: this.settings() } } }
      case "getAgentRuntime": {
        const runtime = AgentRuntime.create({ botUserId, status: AgentRuntimeStatus.ONLINE, machineLabel: "Studio", bridgeVersion: this.bridgeVersion })
        return { result: { oneofKind: "getAgentRuntime", getAgentRuntime: { runtime } } }
      }
      case "getAgentSession": {
        const chatId = inputPeerChatId(input.getAgentSession.peerId)
        const connection = chatId !== undefined && this.started.has(chatId) ? AgentSessionConnection.create() : undefined
        return { result: { oneofKind: "getAgentSession", getAgentSession: { connection } } }
      }
      case "getBotConfigurationCatalog":
        return { result: { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { catalog: DEMO_CATALOG } } }
      case "requestBotChatSettings": {
        const chatId = inputPeerChatId(input.requestBotChatSettings.peerId)
        if (chatId === undefined) return { error: { code: RpcError_Code.PEER_ID_INVALID, message: "peer" } }
        const response = this.unreachable ? UNREACHABLE : this.documentResponse(chatId)
        return { result: { oneofKind: "requestBotChatSettings", requestBotChatSettings: { response } } }
      }
      case "invokeBotChatSettingsItem": {
        const { peerId, itemId, value, documentRevision } = input.invokeBotChatSettingsItem
        const chatId = inputPeerChatId(peerId)
        if (chatId === undefined) return { error: { code: RpcError_Code.PEER_ID_INVALID, message: "peer" } }
        const given = value?.value.oneofKind === "boolValue" ? value.value.boolValue : value?.value.oneofKind === "stringValue" ? value.value.stringValue : undefined
        const response = this.unreachable ? UNREACHABLE : this.invoke(chatId, itemId, given, documentRevision)
        return { result: { oneofKind: "invokeBotChatSettingsItem", invokeBotChatSettingsItem: { response } } }
      }
      case "updateChatInfo": {
        const { chatId, agentContext } = input.updateChatInfo
        if (!agentContext || !this.host.setThread) return undefined
        return this.host.setThread(chatId, agentContext)
      }
      default:
        return undefined
    }
  }

  persisted(): DemoPersistedAgentSettings | undefined {
    if (this.chats.size === 0) return undefined
    return { chats: [...this.chats].map(([id, settings]) => [id.toString(), settings]), started: [...this.started].map(String) }
  }

  restore({ chats, started }: DemoPersistedAgentSettings) {
    for (const [id, settings] of chats) this.chats.set(BigInt(id), { ...settings })
    for (const id of started) this.started.add(BigInt(id))
  }

  /** The agent worked in a chat: its context fills, and its settings are of a new version. */
  worked(chatId: bigint, tokens = 24_000) {
    const settings = this.chat(chatId)
    settings.used += tokens
    settings.revision += 1
    this.started.add(chatId)
  }

  /** Somebody else set the agent's output in a chat, or in general. */
  setOutput(chatId: bigint, mode: AgentOutputMode) {
    this.outputs.set(chatId, { mode, revision: (this.outputs.get(chatId)?.revision ?? 0n) + 1n })
    this.host.push([Update.create({ update: { oneofKind: "agentParticipation", agentParticipation: { participation: this.participation(chatId) } } })])
  }

  /** The settings as the bridge has them now. */
  of(chatId: bigint): Readonly<ChatSettings> {
    return this.chat(chatId)
  }

  /** The person changed them in the agent's own software. */
  changedElsewhere(chatId: bigint, change: Partial<Omit<ChatSettings, "revision">>) {
    const settings = this.chat(chatId)
    Object.assign(settings, change)
    settings.revision += 1
  }

  private chat(chatId: bigint): ChatSettings {
    let settings = this.chats.get(chatId)
    if (!settings) {
      settings = { revision: 1, model: DEFAULT, reasoning: DEFAULT, permissions: "auto", folder: "workspace-inline", used: 182_000 }
      this.chats.set(chatId, settings)
    }
    return settings
  }

  private settings() {
    return { botUserId: this.host.botUserId, defaultOutputMode: this.usual, revision: this.usualRevision, openToEveryone: false }
  }

  private participation(chatId: bigint): AgentParticipation {
    const { mode, revision } = this.outputs.get(chatId)!
    return {
      peerId: { type: { oneofKind: "chat", chat: { chatId } } },
      botUserId: this.host.botUserId,
      mode: 1,
      revision,
      date: BigInt(this.host.now()),
      ...(mode === AgentOutputMode.UNSPECIFIED ? {} : { outputMode: mode }),
    }
  }

  private invoke(chatId: bigint, itemId: string, value: string | boolean | undefined, revision: string): BotChatSettingsResponse {
    const settings = this.chat(chatId)
    const problem = (code: BotChatSettingsProblem_Code, message: string): BotChatSettingsResponse => ({
      result: { oneofKind: "problem", problem: { code, message, currentDocument: this.document(chatId) } },
    })
    if (revision !== String(settings.revision)) return problem(BotChatSettingsProblem_Code.STALE, "These settings changed. Try again.")
    const refused = this.refuse?.(itemId, value)
    if (refused) return problem(BotChatSettingsProblem_Code.FAILED, refused)
    if (itemId === "session.compact") settings.used = 21_000
    else if (typeof value !== "string") return problem(BotChatSettingsProblem_Code.INVALID_VALUE, "That is not one of the choices.")
    else if (itemId === "agent.model") Object.assign(settings, { model: value, reasoning: DEFAULT })
    else if (itemId === "agent.reasoning") settings.reasoning = value
    else if (itemId === "agent.permissions") settings.permissions = value
    else if (itemId === "workspace.project") settings.folder = value
    settings.revision += 1
    this.host.onChange?.()
    const ui = this.answer?.(itemId) ?? (itemId === "session.compact" ? toast("Compacted this thread’s context.") : undefined)
    return { ...this.documentResponse(chatId), ...(ui ? { ui } : {}) }
  }

  private documentResponse(chatId: bigint): BotChatSettingsResponse {
    return { result: { oneofKind: "document", document: this.document(chatId) } }
  }

  private document(chatId: bigint): BotChatSettingsDocument {
    const settings = this.chat(chatId)
    const model = DEMO_CATALOG.models!.options.find(({ id }) => id === (settings.model === DEFAULT ? DEMO_CATALOG.models!.defaultModelId : settings.model))!
    const window = 1_000_000
    const now = Math.floor(this.host.now() / 3_600) * 3_600
    const inDays = (days: number) => now + days * 86_400
    const usage = (minutes: number, used: number, resetsAt: number, index: number, label: string): BotChatSettingsItem => ({
      id: `account.usage.window:${minutes}:${used}:${resetsAt}:${index}`,
      label,
      disabled: true,
      control: { oneofKind: "info", info: { text: `${used}% used`, tone: 0 } },
    })
    const select = (id: string, label: string, value: string, options: { value: string; label: string; description?: string; disabled: boolean }[]): BotChatSettingsItem => ({
      id,
      label,
      disabled: false,
      control: { oneofKind: "select", select: { value, options } },
    })
    const fixed = this.started.has(chatId)
    return {
      version: 1,
      revision: String(settings.revision),
      sections: [
        {
          id: "account.usage",
          title: "Usage",
          items: [
            usage(300, 38, now + 2 * 3_600, 0, "5-hour limit"),
            usage(10_080, 61, inDays(3), 1, "Weekly"),
            {
              id: `session.context:${settings.used}:${window}`,
              label: "Context window",
              description: `${Math.round(settings.used / 1_000)}k of 1M tokens`,
              disabled: true,
              control: { oneofKind: "info", info: { text: `${Math.round((settings.used / window) * 100)}% full`, tone: 0 } },
            },
          ],
        },
        {
          id: "agent",
          title: "Agent",
          items: [
            select("agent.model", "Model", settings.model, [DEFAULT_OPTION, ...DEMO_CATALOG.models!.options.map(({ id, label }) => ({ value: id, label, disabled: false }))]),
            select("agent.reasoning", "Reasoning", settings.reasoning, [
              DEFAULT_OPTION,
              ...EFFORTS.filter(({ id }) => model.reasoningEffortIds.includes(id)).map(({ id, label }) => ({ value: id, label, disabled: false })),
            ]),
            select("agent.permissions", "Permissions", settings.permissions, PERMISSIONS),
          ],
        },
        {
          id: "session",
          title: "Session",
          items: [
            {
              id: "session.compact",
              label: "Compact context",
              description: "Summarize this thread's session to free context.",
              disabled: false,
              control: { oneofKind: "button", button: { opensUrl: false } },
            },
          ],
        },
        {
          id: "workspace",
          title: "Workspace",
          items: [
            {
              id: "workspace.project",
              label: "Folder",
              description: "On Studio",
              disabled: fixed,
              ...(fixed ? { disabledReason: "This thread's session works in inline. Start a new thread to work in another folder." } : {}),
              control: {
                oneofKind: "select",
                select: {
                  value: settings.folder,
                  options: DEMO_CATALOG.projects!.options.map(({ id, label, description }) => ({ value: id, label, ...(description ? { description } : {}), disabled: false })),
                },
              },
            },
          ],
        },
      ],
    }
  }
}

const UNREACHABLE: BotChatSettingsResponse = {
  result: { oneofKind: "problem", problem: { code: BotChatSettingsProblem_Code.UNREACHABLE, message: "Bot unreachable" } },
}

const toast = (text: string): MessageActionResponseUi => ({ kind: { oneofKind: "toast", toast: { text } } })
