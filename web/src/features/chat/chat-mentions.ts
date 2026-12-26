/**
 * `@` mentions for one open chat's composer (`web/src/features/mentions/README.md`).
 * Framework-free.
 *
 * - `suggest` is the composer model's `suggest` option. The participants
 *   model and the suggestions (`mention-models.ts`) are made at the first
 *   `@`: they ask the core for the chat's people. Other triggers (`:`, `/`)
 *   get nothing here.
 * - `afterSend(entities)` runs the rule-14 decision once a message with
 *   mentions is accepted (`mention-models.ts`): `autoAdd` posts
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
import type { MentionAddDecision } from "../mentions/add-policy"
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
  /** Show a notice (a toast), with an optional action (Undo). */
  readonly notify: (input: MentionNotice) => void
  /** Display names for the notices. */
  readonly nameOf?: (userId: UserID) => string | undefined
  /**
   * Rule 14's add: post `addChatParticipants { chatId, userIds }` (the
   * session's intent, with its final outcome). Without it, both decisions
   * only say who is outside the thread (an older core, a test).
   */
  readonly addParticipants?: (userIds: readonly UserID[]) => ActionHandle
  /** Undo of an auto-add: `removeChatParticipant { chatId, userId }`, one per person. */
  readonly removeParticipant?: (userId: UserID) => ActionHandle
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

  /** A message was accepted with these entities: the rule-14 check. Returns the decision, for tests. */
  afterSend(entities: readonly Entity[] | undefined): MentionAddDecision {
    if (!entities?.some((entity) => entity.type === "mention")) return { kind: "none" }
    return this.#make()?.afterSend(entities) ?? { kind: "none" }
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
