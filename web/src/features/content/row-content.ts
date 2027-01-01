/**
 * Per-message state for `MessageContent`, created once per row view
 * (`createDerivedModel`) and shared by its blocks: the model memo, the
 * disclosure toggles and the buttons in flight. It changes only with the
 * environment, the row ID or the bubble tone, and the views under it are
 * keyed on it, so they may treat it as fixed.
 */

import type { MessageRow, MessageRowId } from "@inline/core-protocol"
import { ActionRunner } from "./buttons"
import { ContentMemo, DisclosureState } from "./content-memo"
import type { ContentEnv } from "./env"
import type { MediaOwner } from "./sources"

/** The bubble the content sits in: others' (secondary) or the viewer's (accent). */
export type ContentTone = "incoming" | "outgoing"

export class RowContent {
  readonly memo: ContentMemo
  /** What it is drawn on. In the minimal style there is no bubble, and everybody's is drawn as others' are. */
  readonly tone: ContentTone
  readonly disclosures: DisclosureState
  readonly runner: ActionRunner
  readonly #row: RowContent | undefined
  #card: RowContent | undefined
  #owner: MediaOwner | undefined
  #embedded: MediaOwner | undefined

  constructor(
    readonly env: ContentEnv,
    readonly rowId: MessageRowId,
    tone: ContentTone,
    /** The row's message now (tracked). */
    readonly message?: () => MessageRow,
    /** `onCard`: the row whose state this shares. */
    row?: RowContent,
  ) {
    this.#row = row
    this.tone = env.layout.minimal ? "incoming" : tone
    this.memo = row?.memo ?? new ContentMemo()
    this.disclosures = row?.disclosures ?? new DisclosureState()
    this.runner = row?.runner ?? new ActionRunner()
  }

  /**
   * The same row for what lies on a card (an agent's card, a callout, a form,
   * a diff). The accent color of an own bubble swallows tints, chips and
   * buttons, so a card there has the gray of others' bubbles, and everything
   * on it is drawn as in one.
   */
  onCard(): RowContent {
    if (this.tone === "incoming") return this
    this.#card ??= new RowContent(this.env, this.rowId, "incoming", this.message, this)
    return this.#card
  }

  /** A card in an own bubble, which needs a ground of its own (`contentText.cardOnAccent`). */
  get cardOnAccent(): boolean {
    return this.#row !== undefined
  }

  /** Who the photos in the row's blocks and link previews belong to. One object per message. Tracked. */
  embeddedOwner(): MediaOwner | undefined {
    if (this.#row) return this.#row.embeddedOwner()
    const message = this.message?.()
    if (message?.messageId === undefined) return undefined
    if (this.#embedded?.messageId !== message.messageId || this.#embedded.chatId !== message.chatId) {
      this.#embedded = {
        chatId: message.chatId,
        messageId: message.messageId,
        attachmentId: undefined,
        clientKey: undefined,
        state: "sent",
        embedded: true,
      }
    }
    return this.#embedded
  }

  /**
   * Who the row's media belongs to, for the media layer. The same object while
   * the fields it carries are unchanged, so media views update only when the
   * message gets its ID, finishes or fails its upload.
   */
  mediaOwner(message: MessageRow): MediaOwner {
    const previous = this.#owner
    const attachmentId = message.upload?.attachmentId
    if (
      previous &&
      previous.chatId === message.chatId &&
      previous.messageId === message.messageId &&
      previous.attachmentId === attachmentId &&
      previous.clientKey === message.clientKey &&
      previous.state === message.state
    ) {
      return previous
    }
    const owner: MediaOwner = {
      chatId: message.chatId,
      messageId: message.messageId,
      attachmentId,
      clientKey: message.clientKey,
      state: message.state,
    }
    this.#owner = owner
    return owner
  }

  dispose(): void {
    this.runner.dispose()
  }
}
