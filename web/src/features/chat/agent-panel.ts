/** Agent Settings of one chat: which of its agents can be set up, the one that shows, and what is chosen (Mac `BotChatSettingsCoordinator`). */

import type { AgentOutputMode, AgentSettingsResource, ChatAgent, UserRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { computed, effect, signal, untracked, type ReadSignal } from "@inline/reactive"
import { ContextMenuController, PopoverController, type MenuEntry } from "@inline/ui"
import { agentOutputs, agentSettingGroups, type AccountSession, type AgentChange, type AgentSettingRow, type ChatModel } from "@inline/view/features"
import { followAgents, modelEntries, optionEntries, radio, type AgentChanges } from "./agent-controls"

const outputLabel = (mode: AgentOutputMode | undefined) => agentOutputs.find((output) => output.mode === (mode ?? "detailed"))!.label

/** "Detailed", "Default (Friendly)". */
export const outputTitle = ({ output }: AgentSettingsResource): string => (output.chosen ? outputLabel(output.chosen) : `Default (${outputLabel(output.usual)})`)

export class AgentPanel {
  /** The agents of the chat with something to set. */
  readonly agents: ReadSignal<readonly ChatAgent[]>
  readonly selected: ReadSignal<UserID | undefined>
  /** The selected agent's settings, while the panel is open. */
  readonly settings: ReadSignal<AgentSettingsResource | undefined>
  readonly popover: PopoverController
  /** The menu of whichever setting was pressed. */
  readonly menu: ContextMenuController
  readonly #chosen = signal<UserID | undefined>(undefined)
  readonly #entries = signal<() => MenuEntry[]>(() => [])
  readonly #stops: (() => void)[] = []

  constructor(private readonly options: { readonly session: AccountSession; readonly chat: ChatModel; readonly changes: AgentChanges }) {
    const { chat, session } = options
    const { chatId } = chat
    const { client } = session
    const { agents, stop } = followAgents(session, chat)
    this.agents = computed(() => agents.get()?.agents.filter(({ output, settings }) => output || settings) ?? [])
    this.selected = computed(() => {
      const ids = this.agents.get().map(({ botUserId }) => botUserId)
      return [this.#chosen.get(), agents.get()?.suggested].find((id) => id !== undefined && ids.includes(id)) ?? ids[0]
    })
    const isOpen = signal(false)
    type Subscription = ReturnType<typeof subscribe>
    const subscribe = (botUserId: UserID) => client.subscribe({ kind: "agentSettings", chatId, botUserId })
    const subscription = signal<Subscription | undefined>(undefined)
    const close = () => {
      subscription.peek()?.unsubscribe()
      subscription.set(undefined)
    }
    const stopFollowing = effect(() => {
      const botUserId = isOpen.get() ? this.selected.get() : undefined
      untracked(() => {
        close()
        if (botUserId === undefined) return
        subscription.set(subscribe(botUserId))
        this.refresh(false)
      })
    })
    this.settings = computed(() => subscription.get()?.resource.get() as AgentSettingsResource | undefined)
    this.popover = new PopoverController({ placement: "bottom-end", label: "Agent Settings", onOpenChange: (open) => isOpen.set(open) })
    this.menu = new ContextMenuController({ label: "Choices", items: () => this.#entries.get()() })
    // Without an agent its button is gone: the panel does not wait open for the next one.
    const stopClosing = effect(() => {
      if (this.agents.get().length > 0) return
      untracked(() => {
        this.menu.menu.close({ restoreFocus: false })
        this.popover.close({ restoreFocus: false })
      })
    })
    this.#stops.push(stop, stopClosing, stopFollowing, close, () => this.menu.dispose(), () => this.popover.close({ restoreFocus: false }))
  }

  /** Ask the agent for its settings; without `force`, unless they are fresh. */
  refresh(force: boolean): void {
    const botUserId = this.selected.peek()
    if (botUserId !== undefined) void this.options.session.client.intent({ kind: "refreshAgentSettings", chatId: this.options.chat.chatId, botUserId, force })
  }

  choose(change: AgentChange | undefined): void {
    const botUserId = this.selected.peek()
    if (botUserId !== undefined) this.options.changes.choose(this.options.chat.chatId, botUserId, change)
  }

  /** Flip a switch, or press a button (without a value). */
  set(itemId: string, value?: boolean): void {
    const botUserId = this.selected.peek()
    if (botUserId === undefined) return
    void this.options.changes.run({ kind: "setAgentSetting", chatId: this.options.chat.chatId, botUserId, itemId, ...(value === undefined ? {} : { value }) })
  }

  /** Open or close the choices of a setting from its button. They follow the settings while open. */
  toggleChoices(button: Element, rowId: string, keyboard: boolean): void {
    this.#toggle(button, keyboard, () => {
      const [settings, botUserId] = [this.settings.get(), this.selected.get()]
      const row = settings && botUserId !== undefined ? agentSettingGroups(settings, botUserId, new Date()).groups.flatMap(({ rows }) => rows).find(({ id }) => id === rowId) : undefined
      return row ? this.#choices(row) : []
    })
  }

  toggleOutputs(button: Element, keyboard: boolean): void {
    this.#toggle(button, keyboard, () => {
      const settings = this.settings.get()
      if (!settings) return []
      const { chosen, usual } = settings.output
      return [
        radio("default", `Default (${outputLabel(usual)})`, chosen === undefined, () => this.#setOutput(undefined, true)),
        { type: "separator", id: "modes" },
        ...agentOutputs.map(({ label, mode }) => radio(mode, label, chosen === mode, () => this.#setOutput(mode, true))),
        { type: "separator", id: "usualLine" },
        { type: "submenu", id: "usual", label: "Agent Default", items: agentOutputs.map(({ label, mode }) => radio(`usual:${mode}`, label, (usual ?? "detailed") === mode, () => this.#setOutput(mode, false))) },
      ]
    })
  }

  /** The chat's agents, to show another one's settings. */
  toggleAgents(button: Element, keyboard: boolean): void {
    const { store } = this.options.session.client
    this.#toggle(button, keyboard, () =>
      this.agents.get().map(({ botUserId }) => {
        const user = store.row("user", botUserId).get() as UserRow | undefined
        return radio(botUserId, user?.firstName || "Agent", botUserId === this.selected.get(), () => this.#chosen.set(botUserId))
      }),
    )
  }

  dispose(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }

  #toggle(button: Element, keyboard: boolean, entries: () => MenuEntry[]): void {
    if (!this.menu.menu.isOpenFrom(button)) this.#entries.set(entries)
    this.menu.toggleFrom(button, { keyboard })
  }

  #choices(row: AgentSettingRow): MenuEntry[] {
    if (row.kind === "model") return modelEntries(row.pick, (id) => this.choose(row.pick.choose(id)))
    if (row.kind === "pick") return optionEntries(row.pick, (id) => this.choose(row.pick.choose(id)))
    return []
  }

  #setOutput(mode: AgentOutputMode | undefined, here: boolean): void {
    const botUserId = this.selected.peek()
    const output = this.settings.peek()?.output
    if (botUserId === undefined || !output || mode === (here ? output.chosen : (output.usual ?? "detailed"))) return
    void this.options.changes.run({ kind: "setAgentOutput", botUserId, ...(here ? { chatId: this.options.chat.chatId } : {}), ...(mode ? { mode } : {}) })
  }
}
