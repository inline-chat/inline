import type { InputPeer } from "@inline-chat/protocol/core"
import type { Db } from "../../database"
import type { Dialog } from "../../database/models"
import { noteDialogState, type DialogState, type DialogStateField } from "../updates/dialog-state"
import { dialogForPeer } from "./dialog-for-peer"

export type DialogIntentId = number
export type DialogIntentField = DialogStateField
export type DialogIntentSnapshot = DialogState

/**
 * One field of a dialog that was changed here: what it was before, as far as
 * the server is known to agree, and the changes it has not answered, oldest
 * first. A refused change gives way to the one before it, and the last one to
 * what the server has.
 */
type PendingField = {
  agreed: unknown
  changes: { id: DialogIntentId; value: unknown }[]
}

let nextIntentId = Date.now()
const pendingByDatabase = new WeakMap<Db, Map<string, Map<DialogIntentField, PendingField>>>()

const peerIdentity = (peer: InputPeer) => {
  if (peer.type.oneofKind === "user") return `user:${peer.type.user.userId}`
  if (peer.type.oneofKind === "chat") return `chat:${peer.type.chat.chatId}`
  return "invalid"
}

const intentsFor = (db: Db) => {
  let intents = pendingByDatabase.get(db)
  if (!intents) {
    intents = new Map()
    pendingByDatabase.set(db, intents)
  }
  return intents
}

const ownerOf = (pending: PendingField) => pending.changes.at(-1)!

/** The dialog changes here, or the server's answer to that is in: a copy asked for before is older (`upsertDialog`). */
const noteDialog = (db: Db, peer: InputPeer, fields: readonly DialogIntentField[]) => {
  const dialog = dialogForPeer(db, peer)
  if (dialog) noteDialogState(db, dialog, fields)
}

/** Orders every full-dialog mutation, even when the RPC methods differ. */
export const nextDialogIntentId = (): DialogIntentId => ++nextIntentId

/** `previous` and `optimistic`: the fields before the change and after it, when the dialog is here. */
export const registerDialogIntent = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
  fields: readonly DialogIntentField[],
  previous: DialogIntentSnapshot | null | undefined,
  optimistic: DialogIntentSnapshot | undefined,
) => {
  noteDialog(db, peer, fields)
  const intents = intentsFor(db)
  const identity = peerIdentity(peer)
  const fieldIntents: Map<DialogIntentField, PendingField> = intents.get(identity) ?? new Map()
  for (const field of fields) {
    const change = { id: intentId, value: optimistic?.[field] }
    const pending = fieldIntents.get(field)
    if (pending && ownerOf(pending).id === intentId) continue
    // Not what the last change here made it: somebody else changed it since, and that is what the server has.
    if (pending && (!previous || previous[field] === ownerOf(pending).value)) pending.changes.push(change)
    else fieldIntents.set(field, { agreed: previous?.[field], changes: [...(pending?.changes ?? []).map(({ id }) => ({ id, value: previous?.[field] })), change] })
  }
  intents.set(identity, fieldIntents)
}

export const snapshotDialogIntent = (
  dialog: Dialog,
  fields: readonly DialogIntentField[],
): DialogIntentSnapshot =>
  Object.fromEntries(fields.map((field) => [field, dialog[field]]))

export const hasOtherDialogIntent = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
) => {
  const fields = intentsFor(db).get(peerIdentity(peer))
  return fields != null && Array.from(fields.values()).some((pending) => ownerOf(pending).id !== intentId)
}

/**
 * What this device changed of a dialog and is still to be answered. The server
 * works on calls side by side: a copy of the dialog that answers another one
 * can be from before the change (`upsertDialog`).
 */
export const unansweredDialogState = (db: Db, dialog: Dialog): DialogIntentSnapshot => {
  const fields = intentsFor(db).get(
    dialog.peerUserId != null ? `user:${dialog.peerUserId}` : `chat:${dialog.peerThreadId}`,
  )
  return fields ? snapshotDialogIntent(dialog, Array.from(fields.keys())) : {}
}

/** `accepted`: the server has the change, and with it what came before; a refused one is taken out alone. */
const completeFields = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
  fields: readonly DialogIntentField[],
  accepted: boolean,
) => {
  const intents = intentsFor(db)
  const identity = peerIdentity(peer)
  const fieldIntents = intents.get(identity)
  if (!fieldIntents) return
  for (const field of fields) {
    const pending = fieldIntents.get(field)
    const index = pending?.changes.findIndex(({ id }) => id === intentId) ?? -1
    if (!pending || index < 0) continue
    if (accepted) pending.agreed = pending.changes[index]!.value
    pending.changes.splice(accepted ? 0 : index, accepted ? index + 1 : 1)
    if (pending.changes.length === 0) fieldIntents.delete(field)
  }
  if (fieldIntents.size === 0) intents.delete(identity)
}

/** The answer to the change is left out, being older than what is here (`dialogHeardSince`). */
export const leaveDialogIntentResult = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
  fields: readonly DialogIntentField[],
) => {
  noteDialog(db, peer, fields)
  completeFields(db, peer, intentId, fields, true)
}

/** Applies a full server dialog without erasing another pending optimistic intent. */
export const applyDialogIntentResult = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
  fields: readonly DialogIntentField[],
  apply: () => void,
) => {
  const before = dialogForPeer(db, peer)
  completeFields(db, peer, intentId, fields, true)
  apply()
  noteDialog(db, peer, fields)
  const after = dialogForPeer(db, peer)
  const fieldIntents = intentsFor(db).get(peerIdentity(peer))
  if (before && after && fieldIntents) {
    const protectedState: DialogIntentSnapshot = {}
    for (const [field, pending] of fieldIntents) {
      if (ownerOf(pending).id !== intentId) {
        Object.assign(protectedState, { [field]: before[field] })
      }
    }
    if (Object.keys(protectedState).length > 0) {
      db.replace({ ...after, ...protectedState })
    }
  }
}

/**
 * Takes a refused change back where the dialog still shows it: a later change
 * or notice wins. What shows then is the change before it that is still to be
 * answered, or what the server has.
 */
export const failDialogIntent = (
  db: Db,
  peer: InputPeer,
  intentId: DialogIntentId,
  fields: readonly DialogIntentField[],
) => {
  const dialog = dialogForPeer(db, peer)
  const before = new Map(intentsFor(db).get(peerIdentity(peer)))
  const shown = fields.filter((field) => {
    const pending = before.get(field)
    return pending && ownerOf(pending).id === intentId && dialog?.[field] === ownerOf(pending).value
  })
  completeFields(db, peer, intentId, fields, false)
  if (!dialog || shown.length === 0) return
  const rollback = Object.fromEntries(
    shown.map((field) => {
      const pending = before.get(field)!
      return [field, pending.changes.length > 0 ? ownerOf(pending).value : pending.agreed]
    }),
  )
  db.replace({ ...dialog, ...rollback })
}
