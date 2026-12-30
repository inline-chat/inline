/**
 * The agent a draft goes to, with what it is set to in this chat, for the row
 * under the composer (Mac `ComposeAgentChainModel`), and the way every choice
 * about an agent goes out.
 */

import type { AgentSettingsResource, ChatAgentsResource, ChatRow, Intent, MessageRow, UserRow } from "@inline/core-protocol"
import type { ComposerController } from "@inline/composer"
import { receivedMessageRowId } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { computed, effect, signal, untracked, type ReadSignal } from "@inline/reactive"
import { ContextMenuController, PopoverController, type MenuEntry } from "@inline/ui"
import {
  actionHandle,
  agentModelMenu,
  agentOfDraft,
  agentSetup,
  isOnline,
  leadingMentions,
  showsAgentControls,
  type AccountSession,
  type AgentChange,
  type AgentModel,
  type AgentPick,
  type AgentReasoning,
  type AgentSetup,
} from "@inline/view/features"
import { answerToast } from "./bot-answer"
import type { ContentToast } from "./chat-content"
import { noticeToast } from "./content-handlers"

/** Usage is asked for again this often while somebody looks at it. */
const USAGE_REFRESH_MS = 30_000

/** Sends what somebody chose about an agent, and says what became of it. */
export class AgentChanges {
  constructor(private readonly options: { readonly session: AccountSession; readonly toast: (toast: ContentToast) => void; readonly openExternal: (url: string) => void }) {}

  choose(chatId: ChatID, botUserId: UserID, change: AgentChange | undefined): void {
    if (!change) return
    void this.run(change.kind === "thread" ? { kind: "setThreadAgent", chatId, agent: change.agent } : { kind: "setAgentSetting", chatId, botUserId, itemId: change.itemId, value: change.value })
  }

  async run(intent: Intent): Promise<void> {
    const { openExternal, session, toast } = this.options
    const { client, intents: tracker } = session
    const pressedAt = Date.now()
    const outcome = await actionHandle(client.intent(intent), "change this setting", { store: client.store, tracker }).outcome
    if (outcome.status !== "confirmed") return toast(noticeToast(outcome.notice))
    const answer = outcome.answer && answerToast(outcome.answer, openExternal, pressedAt)
    if (answer) toast(answer)
  }
}

/** Requests can be made: what is shown can be changed. */
export const canReach = (session: AccountSession): boolean => isOnline(session.coreResource.get()?.connection)

export const radio = (id: string, label: string, checked: boolean, onSelect: () => void, detail?: string): MenuEntry => ({
  type: "radio",
  id,
  label,
  checked,
  onSelect,
  ...(detail ? { detail } : {}),
})

/** The models: the current ones, then "More models". */
export const modelEntries = ({ options, defaultId, automatic, selected }: AgentModel, choose: (id: string | undefined) => void): MenuEntry[] => {
  const { current, more } = agentModelMenu(options, { defaultId, selected: selected ?? defaultId })
  const row = ({ id, title, isDefault, isSelected }: (typeof current)[number]) => radio(`model:${id}`, title, isSelected, () => choose(id), isDefault ? "Default" : undefined)
  return [
    ...(automatic !== undefined ? [radio("default", automatic, selected === undefined, () => choose(undefined)), { type: "separator" as const, id: "models" }] : []),
    ...current.map(row),
    ...(more.length > 0 ? [{ type: "separator" as const, id: "moreLine" }, { type: "submenu" as const, id: "more", label: "More models", items: more.map(row) }] : []),
  ]
}

/** The values of any other setting; the way back to the default first, where there is one. */
export const optionEntries = ({ options, selected, automatic }: AgentPick & Pick<AgentReasoning, "automatic">, choose: (id: string | undefined) => void): MenuEntry[] => [
  ...(automatic !== undefined ? [radio("default", automatic, selected === undefined, () => choose(undefined)), { type: "separator" as const, id: "options" }] : []),
  ...options.map(({ id, label }) => radio(`option:${id}`, label, id === selected, () => choose(id))),
]

/** The agents of a chat; not asked for in a direct chat with a person, who is none. */
export const followAgents = (session: AccountSession, chatId: ChatID): { readonly agents: ReadSignal<ChatAgentsResource | undefined>; stop(): void } => {
  const { client } = session
  type Subscription = ReturnType<typeof subscribe>
  const subscribe = () => client.subscribe({ kind: "chatAgents", chatId })
  const subscription = signal<Subscription | undefined>(undefined)
  const mayHave = computed(() => {
    const chat = client.store.row("chat", chatId).get() as ChatRow | undefined
    return chat !== undefined && (chat.peerUserId === undefined || (client.store.row("user", chat.peerUserId).get() as UserRow | undefined)?.bot === true)
  })
  const stop = effect(() => {
    if (mayHave.get()) untracked(() => subscription.peek() ?? subscription.set(subscribe()))
  })
  return {
    agents: computed(() => subscription.get()?.resource.get() as ChatAgentsResource | undefined),
    stop: () => {
      stop()
      subscription.peek()?.unsubscribe()
    },
  }
}

export type AgentControlsState = { readonly botUserId: UserID; readonly settings: AgentSettingsResource; readonly setup: AgentSetup }

/** What each agent was last set to in each chat, so a chat shows its row with its first frame. */
const known = new WeakMap<AccountSession, Map<string, AgentSettingsResource>>()
const knownIn = (session: AccountSession) => {
  let settings = known.get(session)
  if (!settings) known.set(session, (settings = new Map()))
  return settings
}

export class AgentControls {
  /** Undefined while the draft goes to nobody whose settings show here. */
  readonly shown: ReadSignal<AgentControlsState | undefined>
  readonly folder: ContextMenuController
  readonly model: ContextMenuController
  readonly reasoning: ContextMenuController
  readonly permissions: ContextMenuController
  /** The row's own menu. */
  readonly menu: ContextMenuController
  readonly usage: PopoverController
  readonly #stops: (() => void)[] = []

  constructor(
    private readonly options: {
      readonly session: AccountSession
      readonly chatId: ChatID
      readonly composer: Pick<ComposerController, "doc" | "reply" | "editing">
      readonly changes: AgentChanges
      readonly hidden: ReadSignal<boolean>
      readonly hide: () => void
    },
  ) {
    const { chatId, composer, hidden, session } = options
    const { client } = session
    const { store } = client
    const settings = knownIn(session)
    const { agents, stop } = followAgents(session, chatId)
    this.#stops.push(stop)
    const isBot = (userId: UserID) => {
      const listed = agents.get()
      return (store.row("user", userId).get() as UserRow | undefined)?.bot === true || listed?.agents.some(({ botUserId }) => botUserId === userId) === true
    }
    const target = computed(() => {
      const chat = store.row("chat", chatId).get() as ChatRow | undefined
      const direct = chat?.peerUserId !== undefined && isBot(chat.peerUserId) ? chat.peerUserId : undefined
      const thread = chat?.agent?.botUserId
      // An edit is of a message that went to whom it went.
      if (composer.editing.get()) return thread ?? direct
      const reply = composer.reply.get()
      const repliesTo = reply ? (store.row("message", receivedMessageRowId(chatId, reply.messageId)).get() as MessageRow | undefined)?.fromId : undefined
      return agentOfDraft({ mentions: leadingMentions(composer.doc.get()), repliesTo, thread, direct }, isBot)
    })
    // Kept for the chat's life: a mention that comes and goes asks for nothing twice.
    type Followed = ReturnType<typeof follow>
    const follow = (botUserId: UserID) => client.subscribe({ kind: "agentSettings", chatId, botUserId })
    const followed = signal<ReadonlyMap<UserID, Followed>>(new Map())
    const stopFollowing = effect(() => {
      const botUserId = target.get()
      if (botUserId === undefined || hidden.get()) return
      untracked(() => {
        if (!followed.peek().has(botUserId)) followed.set(new Map(followed.peek()).set(botUserId, follow(botUserId)))
      })
    })
    const current = computed(() => {
      const botUserId = target.get()
      const resource = botUserId === undefined ? undefined : (followed.get().get(botUserId)?.resource.get() as AgentSettingsResource | undefined)
      return botUserId === undefined ? undefined : { botUserId, resource }
    })
    const stopRemembering = effect(() => {
      const now = current.get()
      if (now?.resource) settings.set(`${chatId}:${now.botUserId}`, now.resource)
    })
    this.#stops.push(stopFollowing, stopRemembering, () => followed.peek().forEach((subscription) => subscription.unsubscribe()))
    this.shown = computed(() => {
      const now = current.get()
      const resource = now?.resource ?? (now && settings.get(`${chatId}:${now.botUserId}`))
      if (!now || !resource || hidden.get()) return undefined
      const setup = agentSetup(resource, now.botUserId)
      return showsAgentControls(resource, setup, now.botUserId) ? { botUserId: now.botUserId, settings: resource, setup } : undefined
    })

    const picker = (label: string, entries: (setup: AgentSetup, state: AgentControlsState) => MenuEntry[]) => {
      const controller = new ContextMenuController({
        label,
        items: () => {
          const state = this.shown.get()
          return state ? entries(state.setup, state) : []
        },
      })
      this.#stops.push(() => controller.dispose())
      return controller
    }
    const choose = ({ botUserId }: AgentControlsState, pick: AgentPick) => (id: string | undefined) => options.changes.choose(chatId, botUserId, pick.choose(id))
    this.folder = picker("Folder", ({ folder }, state) => (folder ? optionEntries(folder, choose(state, folder)) : []))
    this.model = picker("Model", ({ model }, state) => (model ? modelEntries(model, choose(state, model)) : []))
    this.reasoning = picker("Reasoning", ({ reasoning }, state) => (reasoning ? optionEntries(reasoning, choose(state, reasoning)) : []))
    this.permissions = picker("Permissions", ({ permissions }, state) => (permissions ? optionEntries(permissions, choose(state, permissions)) : []))
    this.menu = picker("Agent controls", () => [{ type: "item", id: "hide", label: "Hide Agent Controls", onSelect: options.hide }])

    let asking: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
      const state = this.shown.peek()
      if (state) void client.intent({ kind: "refreshAgentSettings", chatId, botUserId: state.botUserId })
    }
    this.usage = new PopoverController({
      placement: "top-end",
      label: "Usage",
      initialFocus: "none",
      onOpenChange: (open) => {
        clearInterval(asking)
        if (!open) return
        refresh()
        asking = setInterval(refresh, USAGE_REFRESH_MS)
      },
    })
    this.#stops.push(() => {
      clearInterval(asking)
      this.usage.close({ restoreFocus: false })
    })
  }

  dispose(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }
}
