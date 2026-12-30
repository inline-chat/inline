/**
 * The boot snapshot's format: plain JSON, checked field by field when read.
 * Anything unreadable, written with other row types, or not shaped like a
 * snapshot is reported as invalid, never thrown.
 */

import type { QueryDescriptor, RowKind } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import type { ClientSnapshotData } from "@inline/reactive"

/** The one `localStorage` key. One account at a time per origin; the snapshot names its user. */
export const BOOT_SNAPSHOT_KEY = "inline:boot-snapshot"

/** Marks the value as ours. */
export const BOOT_SNAPSHOT_FORMAT = "inline.boot-snapshot"

/**
 * A hash of the source that shapes a snapshot: its format and the row types it
 * carries (vite.config.ts). Builds that agree on it read each other's, so the
 * first start after a deploy paints from local data too.
 */
export const BOOT_SNAPSHOT_SHAPE: string = typeof __INLINE_SNAPSHOT_SHAPE__ === "string" ? __INLINE_SNAPSHOT_SHAPE__ : "test"

/**
 * The most the serialized snapshot may be, in UTF-16 code units (what
 * `localStorage` counts against its quota of about 5 million per origin).
 * A typical snapshot is 30 to 90 thousand.
 */
export const BOOT_SNAPSHOT_BUDGET = 192 * 1024

/** First sidebar rows kept, of those that show: more than a tall window shows (about 50 at 1600 px). */
export const SNAPSHOT_SIDEBAR_ITEMS = 60

/** Message rows kept around the reading place: more than a tall window shows. */
export const SNAPSHOT_WINDOW_ROWS = 60

/** Of those, rows kept above the reading place's message (the place is the first message on screen). */
export const SNAPSHOT_ROWS_ABOVE_PLACE = 10

/** Of the open chat's people, how many come with their rows: the faces its header shows. The rest are counted. */
export const SNAPSHOT_FACES = 3

export type BootSnapshot = {
  readonly format: typeof BOOT_SNAPSHOT_FORMAT
  /** `BOOT_SNAPSHOT_SHAPE` of the build that wrote it. */
  readonly shape: string
  /** The account. Also the synchronous hint of who is signed in, which the auth store confirms. */
  readonly user: UserID
  /** Wall-clock milliseconds when it was written. */
  readonly savedAt: number
  /** The chat whose window is in `client`, and the message the window was cut around. */
  readonly chat?: { readonly chatId: ChatID; readonly around?: MessageID }
  /** The signed-in user, the visible sidebar list, the chat window and the chat's people, as `AccountSession.exportProvisional` gives them. */
  readonly client: ClientSnapshotData
}

export type SnapshotProblem =
  /** Not JSON, or not shaped like a snapshot. */
  | "damaged"
  /** Written with another format or other row types. */
  | "shape"

/** Every kind there is: one that is missing here would throw the whole snapshot away. */
const ROW_KINDS: Readonly<Record<RowKind, true>> = { user: true, chat: true, dialog: true, space: true, message: true, draft: true, member: true, userGroup: true, folder: true, settings: true }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

const isId = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)

const isQuery = (value: unknown): value is QueryDescriptor => isRecord(value) && typeof value.kind === "string"

const isClientData = (value: unknown): value is ClientSnapshotData => {
  if (!isRecord(value) || value.format !== 1 || !Array.isArray(value.queries) || !isRecord(value.store)) return false
  for (const entry of value.queries) {
    if (!isRecord(entry) || typeof entry.sub !== "number" || !isQuery(entry.query)) return false
  }
  const store = value.store
  if (store.format !== 1 || !Array.isArray(store.lists) || !Array.isArray(store.rows)) return false
  for (const list of store.lists) {
    if (!isRecord(list) || typeof list.sub !== "number" || !Array.isArray(list.keys)) return false
    if (!list.keys.every((key) => typeof key === "string")) return false
    if (list.resource !== undefined && !isRecord(list.resource)) return false
  }
  for (const row of store.rows) {
    if (!isRecord(row) || typeof row.kind !== "string" || !Object.hasOwn(ROW_KINDS, row.kind) || typeof row.id !== "string") return false
  }
  return true
}

/**
 * How a row's bytes (a voice message's waveform, a photo's preview) are
 * written: JSON has none, and a `Uint8Array` would come back as an object
 * that only looks like one. An object with this one key holds them in base64.
 */
export const BYTES_KEY = "$bytes"

/** Put the bytes back in place, everywhere under `value`. */
const reviveBytes = (value: unknown): void => {
  if (!isRecord(value)) return
  for (const key in value) {
    const inner = value[key]
    if (!isRecord(inner)) continue
    const bytes = inner[BYTES_KEY]
    if (typeof bytes === "string") value[key] = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0))
    else reviveBytes(inner)
  }
}

/**
 * Parse and check a stored snapshot. The rows' inner fields are trusted:
 * they were written with the same row types.
 */
export const parseBootSnapshot = (text: string): { readonly snapshot: BootSnapshot } | { readonly problem: SnapshotProblem } => {
  let value: unknown
  try {
    value = JSON.parse(text)
    reviveBytes(value)
  } catch {
    return { problem: "damaged" }
  }
  if (!isRecord(value) || value.format !== BOOT_SNAPSHOT_FORMAT) return { problem: "damaged" }
  if (value.shape !== BOOT_SNAPSHOT_SHAPE) return { problem: "shape" }
  if (!isId(value.user) || typeof value.savedAt !== "number" || !isClientData(value.client)) return { problem: "damaged" }
  if (value.chat !== undefined) {
    if (!isRecord(value.chat) || !isId(value.chat.chatId)) return { problem: "damaged" }
    if (value.chat.around !== undefined && !isId(value.chat.around)) return { problem: "damaged" }
  }
  return { snapshot: value as BootSnapshot }
}
