/**
 * A draft typed before its composer knew which one the chat had stored.
 *
 * The composer joins the two once the store answers, and the core does when
 * the composer is gone by then (`saveDraft` with `unseen`). Both strip what
 * this composer already added, so neither adds it twice.
 */

import type { Entity } from "./index"

export type UnseenDraft = {
  /** The text the composer started from: an older copy of the stored draft, or "" for none. */
  from: string
  /** What it saved before, also without knowing. */
  saved?: string
}

type DraftText = { text: string; entities?: readonly Entity[] }

/** A stored draft as it was before a composer that started at `from` added `typed` to it. */
export const draftWithout = (stored: DraftText, from: string, typed: string): DraftText => {
  if (typed === "") return stored
  if (stored.text === typed) return { text: from }
  const added = from === "" ? `\n${typed}` : typed.startsWith(from) ? typed.slice(from.length) : ""
  if (added === "" || !stored.text.endsWith(added)) return stored
  const text = stored.text.slice(0, -added.length)
  return { text, entities: (stored.entities ?? []).filter((entity) => entity.offset + entity.length <= text.length) }
}

/**
 * What was typed, joined to the stored draft: on a line after it, or after the
 * newer copy of the text it continued. A change inside that text stands as it is.
 */
export const joinUnseenDraft = (stored: DraftText, typed: DraftText, unseen: UnseenDraft): DraftText => {
  const { from, saved } = unseen
  const before = draftWithout(saved === undefined ? stored : draftWithout(stored, from, saved), from, typed.text)
  if (from === "" && typed.text.trim() === "") return before
  if (before.text === from || !typed.text.startsWith(from)) return typed
  const head = from === "" ? `${before.text}\n` : before.text
  const entities = [...(before.entities ?? [])]
  for (const entity of typed.entities ?? []) {
    const start = Math.max(entity.offset, from.length)
    const end = entity.offset + entity.length
    if (end > start) entities.push({ ...entity, offset: start - from.length + head.length, length: end - start })
  }
  return { text: head + typed.text.slice(from.length), ...(entities.length > 0 ? { entities } : {}) }
}
