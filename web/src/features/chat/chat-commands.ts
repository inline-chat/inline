/**
 * `/` in the composer lists the bot commands of the chat's bots, as the Mac
 * composer does (`GET_PEER_BOT_COMMANDS`). Read once per chat when the first
 * `/` is typed; accepting a row inserts `/command ` (with `@bot` when two
 * bots in the chat have the same command) and sends it when it takes nothing
 * more; otherwise the field shows what it takes (`hint`).
 */

import { avatarPhoto, userAvatarSeed } from "@inline/chat-ui"
import type { BotCommandInfo } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { actionHandle, type AccountSession } from "@inline/view/features"
import type { Trigger } from "@inline/composer"
import type { ComposerSuggestion } from "../composer/autocomplete"
import { commandHint, type CommandHint } from "../composer/command-hint"

const none: readonly ComposerSuggestion[] = []

export class ChatCommands {
  readonly #session: AccountSession
  readonly #chatId: ChatID
  readonly #commands = signal<readonly BotCommandInfo[] | undefined>(undefined)
  #loading = false
  #disposed = false

  constructor(session: AccountSession, chatId: ChatID) {
    this.#session = session
    this.#chatId = chatId
  }

  /** The composer's `suggest` for `/`. Called inside a computed: reads signals, starts loading after it. */
  readonly suggest = (trigger: Trigger): readonly ComposerSuggestion[] => {
    if (trigger.kind !== "command") return none
    const commands = this.#known()
    if (commands === undefined) return none
    const query = trigger.query.toLowerCase()
    const counts = new Map<string, number>()
    for (const command of commands) counts.set(command.command, (counts.get(command.command) ?? 0) + 1)
    return commands
      .filter((command) => command.command.toLowerCase().startsWith(query))
      .map((command) => {
        const shared = (counts.get(command.command) ?? 0) > 1 && command.botUsername
        const text = `/${command.command}${shared ? `@${command.botUsername}` : ""}`
        const hint = commandHint(command.argsHint)
        const bot = this.#session.client.store.row("user", command.botUserId).get()
        return {
          id: `${command.botUserId}:${command.command}`,
          title: `/${command.command}${hint ? ` ${hint.text}` : ""}`,
          subtitle: command.description || command.botName,
          avatar: { name: command.botName, seed: bot ? userAvatarSeed(bot) : command.botName, ...avatarPhoto(bot) },
          item: { kind: "command" as const, text },
          sendsAtOnce: hint === undefined,
        }
      })
  }

  /** What the command with this lowercase name takes. A name two bots have is the first one's, unless one is named. */
  readonly hint = (name: string, bot?: string): CommandHint | undefined => {
    const command = this.#known()?.find(
      (known) => known.command.toLowerCase() === name && (bot === undefined || known.botUsername?.toLowerCase() === bot),
    )
    return commandHint(command?.argsHint)
  }

  /** The chat's commands; the first call starts loading them. */
  #known(): readonly BotCommandInfo[] | undefined {
    const commands = this.#commands.get()
    if (commands === undefined) queueMicrotask(() => void this.#load())
    return commands
  }

  async #load(): Promise<void> {
    if (this.#loading || this.#disposed || this.#commands.peek() !== undefined) return
    this.#loading = true
    try {
      const { client, intents } = this.#session
      const outcome = await actionHandle(client.intent({ kind: "botCommands", chatId: this.#chatId }), "load the bot commands", {
        store: client.store,
        tracker: intents,
      }).outcome
      if (this.#disposed) return
      // A chat without bots, or offline: an empty list (offline tries again on the next `/`).
      if (outcome.status === "confirmed") this.#commands.set(outcome.commands ?? [])
    } finally {
      this.#loading = false
    }
  }

  dispose(): void {
    this.#disposed = true
  }
}
