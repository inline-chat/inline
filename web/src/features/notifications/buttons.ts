/**
 * The buttons of a message's notification, by the Mac's rules
 * (`NotificationButtons`, `NotificationButtonRunner`): a bot's own, so that
 * an agent can be answered without opening the chat, then Reply. What came
 * of a press, a failure or the bot's answer, is a new notification, for
 * nothing on screen may show it.
 */

import { previewText } from "@inline/chat-ui"
import { prepareOutgoingText } from "@inline/composer"
import { receivedMessageRowId, type MessageActionButton, type MessageRow, type UserRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import type { Clock, NotificationAction, NotificationPress } from "@inline/platform"
import { actionHandle, type AccountSession } from "@inline/view/features"
import { chatsInPanes } from "./viewing"

const REPLY: NotificationAction = { id: "reply", label: "Reply", reply: "Message" }
/** In front of a bot's own IDs, so that none is taken for Reply. */
const BOT_PREFIX = "bot:"
const MAX_BOT_BUTTONS = 3
const MAX_ID_LENGTH = 128
const MAX_LABEL_LENGTH = 64

/** How long a notification waits to hear whether the user owns its bot, which some buttons need. */
export const OWNER_WAIT_MS = 2_000

export type ButtonsSession = Pick<AccountSession, "client" | "intents" | "openChat" | "actions" | "drafts"> & {
  readonly workspace: Pick<AccountSession["workspace"], "open" | "panes">
}

export type NotificationButtonsOptions = {
  readonly session: ButtonsSession
  readonly clock: Clock
  /** Show what came of a press. */
  readonly notice: (chatId: ChatID, messageId: MessageID, title: string, body: string) => void
}

const labelOf = (text: string): string => previewText(text, { maxGraphemes: MAX_LABEL_LENGTH })

/** Those a notification can run: callbacks without a second question. */
const botButtons = (message: MessageRow, sender: UserRow | undefined): MessageActionButton[] =>
  sender?.bot === true
    ? (message.actions ?? [])
        .flat()
        .filter(({ action, confirm, actionId, text }) => action.kind === "callback" && !confirm && actionId !== "" && actionId.length <= MAX_ID_LENGTH && labelOf(text) !== "")
    : []

export class NotificationButtons {
  readonly #options: NotificationButtonsOptions
  readonly #owned = new Set<UserID>()
  /** The bots whose owner was asked for. */
  readonly #asked = new Map<UserID, Promise<void>>()
  readonly #known = new Set<UserID>()

  constructor(options: NotificationButtonsOptions) {
    this.#options = options
  }

  /** The most useful first; the browser shows two or three. */
  of(message: MessageRow, sender: UserRow | undefined): NotificationAction[] {
    // The web knows no grants but the owner's, who has them all.
    const allowed = botButtons(message, sender).filter(({ requiredGrant }) => !requiredGrant || this.#owned.has(message.fromId))
    const buttons = new Map<string, string>()
    // Of two with one ID the first counts, as on the Mac.
    for (const { actionId, text } of allowed) if (!buttons.has(actionId)) buttons.set(actionId, labelOf(text))
    return [...Array.from(buttons, ([id, label]) => ({ id: `${BOT_PREFIX}${id}`, label })).slice(0, MAX_BOT_BUTTONS), REPLY]
  }

  /** Whether a button depends on who owns the bot, and that is not known yet: `ask` first. */
  mustAsk(message: MessageRow, sender: UserRow | undefined): boolean {
    return !this.#known.has(message.fromId) && botButtons(message, sender).some(({ requiredGrant }) => requiredGrant !== undefined)
  }

  /** Resolves once it is known, or after `OWNER_WAIT_MS`. */
  ask(bot: UserID): Promise<void> {
    let asked = this.#asked.get(bot)
    if (!asked) {
      const { client, intents } = this.#options.session
      asked = actionHandle(client.intent({ kind: "listBots" }), "load your bots", { store: client.store, tracker: intents }).outcome.then((outcome) => {
        // Refused, or no connection: the next message of this bot asks again.
        if (outcome.status !== "confirmed") return void this.#asked.delete(bot)
        this.#known.add(bot)
        for (const { userId } of outcome.bots ?? []) this.#owned.add(userId)
      })
      this.#asked.set(bot, asked)
    }
    return Promise.race([asked, new Promise<void>((resolve) => void this.#options.clock.setTimeout(resolve, OWNER_WAIT_MS))])
  }

  press(press: NotificationPress, chatId: ChatID, messageId: MessageID): void {
    const notice = (body: string) => this.#options.notice(chatId, messageId, press.title, body)
    const failed = (what: string) => notice(`Couldn’t send “${what}”. Open the chat to try again.`)
    if (press.id.startsWith(BOT_PREFIX)) void this.#run(press.id.slice(BOT_PREFIX.length), chatId, messageId, notice, () => failed(press.label))
    else if (press.reply === undefined) this.#openReply(chatId, messageId)
    else if (press.reply.trim() !== "") void this.#reply(press.reply.trim(), chatId, messageId, failed)
  }

  async #run(actionId: string, chatId: ChatID, messageId: MessageID, notice: (body: string) => void, failed: () => void) {
    const { client, intents } = this.#options.session
    const outcome = await actionHandle(client.intent({ kind: "invokeAction", chatId, messageId, actionId }), "run the action", {
      store: client.store,
      tracker: intents,
    }).outcome
    if (outcome.status === "rejected") return failed()
    if (outcome.status === "uncertain") return notice("Your answer may not have been sent. Open the chat to check.")
    const { answer } = outcome
    // A notification cannot open a page of its own accord.
    if (answer?.kind === "url") notice("There is a page to open. Press the button in the chat.")
    else if (answer) notice(answer.kind === "alert" && answer.title ? [answer.title, answer.text].filter(Boolean).join("\n") : answer.text)
  }

  async #reply(typed: string, chatId: ChatID, messageId: MessageID, failed: (text: string) => void) {
    const { session } = this.#options
    const { text, entities } = prepareOutgoingText(typed)
    const { model, release } = session.openChat(chatId)
    const result = await model.send(text, entities, messageId)
    release()
    if (result.status === "rejected") {
      // Signed out meanwhile.
      if (result.reason === "disposed") return
      this.keepUnsent(typed, chatId, messageId)
      return failed(typed)
    }
    // Answering a message means it was read, as when replying in the chat.
    session.client.intent({ kind: "markRead", chatId, maxId: messageId }).catch(() => undefined)
  }

  /** A reply that was not sent is in the chat's draft from here on, after what that holds, for whoever opens the chat to try again. */
  keepUnsent(typed: string, chatId: ChatID, messageId: MessageID): void {
    const { session } = this.#options
    const { model, release } = session.openChat(chatId)
    // Which draft the chat has may not be known here: the core joins the two.
    void model.saveDraft(typed, undefined, 1, { from: "" })
    if (!this.#shown(chatId) && !session.drafts.leftReplies.has(chatId)) model.keepLeftReply(messageId)
    release()
  }

  #shown(chatId: ChatID): boolean {
    return chatsInPanes(this.#options.session.workspace.panes.peek()).includes(chatId)
  }

  /** Reply where the notification has no field to type in: the chat, with the reply set. */
  #openReply(chatId: ChatID, messageId: MessageID) {
    const { session } = this.#options
    const shown = this.#shown(chatId)
    if (!shown) {
      // For the composer that opens with the chat.
      const { model, release } = session.openChat(chatId)
      model.keepLeftReply(messageId)
      release()
    }
    session.workspace.open({ kind: "message", chatId, messageId })
    const target = shown ? session.actions.target(receivedMessageRowId(chatId, messageId)) : undefined
    if (target) session.actions.reply(target)
  }
}
