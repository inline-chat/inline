/**
 * Text the core has not taken yet: messages and drafts whose intents it has
 * reported nothing for. The app keeps it when the page closes before the core
 * was ready, and sends it again at the next start. A send keeps its client
 * key, so one that did arrive is not sent twice.
 */

import type { Intent, TxId } from "@inline/core-protocol"
import type { StoreClient } from "@inline/reactive"
import type { DraftSaves } from "./drafts"

export type KeptText = Extract<Intent, { kind: "sendText" | "saveDraft" }>

export type UntakenText = { readonly tx: TxId; readonly item: KeptText }

/** Whether `later` replaces what `earlier` would do: a newer draft of the chat, or the send that consumes it. */
export const supersedes = (later: KeptText, earlier: KeptText): boolean => {
  if (later.chatId !== earlier.chatId || earlier.kind !== "saveDraft") return false
  return later.kind === "saveDraft" ? later.revision >= earlier.revision : (later.draftRevision ?? -1) >= earlier.revision
}

/** `later` in the place of `earlier`: what neither knew of the stored draft, as the first of them started. */
const inPlaceOf = (later: KeptText, earlier: KeptText): KeptText =>
  later.kind === "saveDraft" && earlier.kind === "saveDraft" && later.unseen && earlier.unseen && later.unseen.from === earlier.text
    ? { ...later, unseen: { from: earlier.unseen.from, saved: earlier.text } }
    : later

/** In the order it was sent, without drafts that something later replaced. */
export const untakenText = (client: Pick<StoreClient, "unanswered">): readonly UntakenText[] => {
  let items: UntakenText[] = []
  for (const { tx, intent } of client.unanswered()) {
    if (intent.kind !== "sendText" && intent.kind !== "saveDraft") continue
    const replaced = items.filter(({ item }) => supersedes(intent, item))
    items = items.filter((item) => !replaced.includes(item))
    items.push({ tx, item: replaced.reduce((item, earlier) => inPlaceOf(item, earlier.item), intent as KeptText) })
  }
  return items
}

/**
 * Send again what an earlier page closed over, before any chat opens. Drafts
 * show at once. A message the core refuses becomes its chat's draft.
 */
export const resumeText = (
  session: { readonly client: StoreClient; readonly drafts: DraftSaves },
  items: readonly KeptText[],
): readonly UntakenText[] =>
  items.map((item) => {
    if (item.kind === "saveDraft") {
      return { tx: session.drafts.restore(item.chatId, item.text, item.entities, item.revision, item.unseen), item }
    }
    const handle = session.client.intent(item)
    void handle.then(
      (result) => {
        if (result.status === "rejected") session.drafts.restore(item.chatId, item.text, item.entities, item.draftRevision ?? 1)
      },
      // The session closed; the text is still kept.
      () => {},
    )
    return { tx: handle.tx, item }
  })
