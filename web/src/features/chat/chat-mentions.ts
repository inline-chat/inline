/**
 * `@` mentions for one open chat's composer.
 * Framework-free.
 *
 * - `suggest` is the composer model's `suggest` option. The participants
 *   model and the suggestions (`mention-models.ts`) are made at the first
 *   `@`: they ask the core for the chat's people. Other triggers (`:`, `/`)
 *   get nothing here.
 * - `afterSend(entities, before, text)` runs the decision once a message or an
 *   edit that adds mentions is accepted (`mention-models.ts`): `autoAdd` posts
 *   `addChatParticipants` at once and says so with Undo; `prompt` asks in
 *   the confirmation alert and adds on confirm; refusals and uncertain
 *   outcomes are toasts in the session's words.
 * - `dispose()` releases the suggestions and the participants model.
 */

import type { Entity, RowKey } from "@inline/core-protocol"
import type { Trigger } from "@inline/composer"
import type { ChatID, UserID } from "@inline/ids"
import { signal, type ReadSignal, type StoreClient } from "@inline/reactive"
import type { ComposerSuggestion } from "../composer/autocomplete"
import type { ActionHandle } from "@inline/view/features"
import { mentionedByEdit, mentionNames, type MentionAddDecision, type Mentioned } from "../mentions/add-policy"
import type { MentionPeople } from "../mentions/mention-people"
import type { ConfirmRequest } from "./message-actions"
import { createChatMentionModels, type ChatMentionModels } from "./mention-models"

/** What the suggestions read from the chat (`ChatModel` fits). */
export type MentionsChat = {
  readonly rowKeys: ReadSignal<readonly RowKey[]>
  row(key: RowKey): ReadSignal<{ readonly fromId: UserID } | undefined>
  readonly window: ReadSignal<{ readonly hasOlder: boolean }>
}

export type ChatMentionsOptions = {
  readonly chatId: ChatID
  readonly viewerId: UserID
  readonly client: StoreClient
  readonly chat: MentionsChat
  /** People of direct chats and the account's bots, for who is not in the chat (`ShellModel.mentionPeople`). */
  readonly people?: MentionPeople
  /** Show a notice (a toast), with an optional action (Undo). */
  readonly notify: (input: MentionNotice) => void
  /** Display names for the notices. */
  readonly nameOf?: (userId: UserID) => string | undefined
  /**
   * Rule 14's add: post `addChatParticipants { chatId, userIds, groupIds }` (the
   * session's intent, with its final outcome). Without it, both decisions
   * only say who is outside the thread (an older core, a test).
   */
  readonly addParticipants?: (who: Mentioned) => ActionHandle
  /** Undo of an auto-add: `removeChatParticipant { chatId, userId }` or `{ chatId, groupId }`, one for each. */
  readonly removeParticipant?: (who: { readonly userId: UserID } | { readonly groupId: string }) => ActionHandle
  /** Ask first (the shell's confirmation alert, `MessageActions.ask`): the `prompt` decision. Without it, `prompt` only says so. */
  readonly ask?: (request: ConfirmRequest) => void
  /** Told of every decision that is not `none` (tests, diagnostics). */
  readonly onAddDecision?: (decision: Exclude<MentionAddDecision, { kind: "none" }>) => void
}

/** A notice from the mention models: a toast's fields. */
export type MentionNotice = {
  readonly title: string
  readonly description?: string
  readonly tone?: "neutral" | "success" | "warning" | "error"
  readonly action?: { readonly label: string; readonly onAction: () => void }
}

const none: readonly ComposerSuggestion[] = Object.freeze([])

export class ChatMentions {
  readonly chatId: ChatID
  /** The participants model and suggestions, once a mention was asked for. */
  readonly models: ReadSignal<ChatMentionModels | undefined>
  readonly #options: ChatMentionsOptions
  readonly #models = signal<ChatMentionModels | undefined>(undefined)
  #disposed = false

  constructor(options: ChatMentionsOptions) {
    this.#options = options
    this.chatId = options.chatId
    this.models = { get: () => this.#models.get(), peek: () => this.#models.peek() }
  }

  /** The composer's `suggest`. Called inside a computed: it reads signals and never writes one. */
  readonly suggest = (trigger: Trigger): readonly ComposerSuggestion[] => {
    if (trigger.kind !== "mention") return none
    const models = this.#models.get()
    if (models) return models.suggestions.suggest(trigger)
    // Making them writes signals; do it after the computed that asked.
    queueMicrotask(() => this.#make())
    return none
  }

  /** A message was accepted with these entities: the check. `before`: what the message had before an edit; `text`: what the entities are in. Returns the decision, for tests. */
  afterSend(entities: readonly Entity[] | undefined, before?: readonly Entity[], text = ""): MentionAddDecision {
    const mentioned = mentionedByEdit(entities, before)
    if (mentioned.userIds.length + mentioned.groupIds.length === 0) return { kind: "none" }
    return this.#make()?.afterSend(mentioned, mentionNames(text, entities)) ?? { kind: "none" }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    const models = this.#models.peek()
    this.#models.set(undefined)
    models?.dispose()
  }

  #make(): ChatMentionModels | undefined {
    if (this.#disposed) return undefined
    const models = this.#models.peek() ?? createChatMentionModels(this.#options)
    this.#models.set(models)
    return models
  }
}
