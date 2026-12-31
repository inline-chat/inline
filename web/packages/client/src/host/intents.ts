/**
 * Intents mapped onto the existing transactions.
 *
 * Replay-safe intents (`sendText`, `markRead`, `setDialogOpen`) run through
 * the realtime client's durable outbox with an acceptance callback: it fires
 * after the intent and its optimistic rows have committed (invariant 2),
 * which is `accepted`. The transaction's own result gives the final status:
 * it resolves after the server result has committed (`confirmed`) and
 * rejects with the failure kind otherwise (`rejected`, or `uncertain` for an
 * ambiguous or abandoned outcome, never shown as failed).
 *
 * Intents the server cannot take twice safely (`editText`, `deleteMessages`,
 * `react`) never enter the durable outbox. Without a connection they are kept
 * on the disk until they go out (`waiting.ts`), are sent once, and a request in
 * flight when the connection drops settles `uncertain`.
 * - `react` keeps its optimistic overlay on the message row (the reaction
 *   transactions' `reactionIntents`, committed with the row but never
 *   written to disk); `accepted` follows that commit. `acknowledge` is the
 *   same, but for a dropped connection: the server can take it twice, so it
 *   goes again.
 * - `editText` and `deleteMessages` show through the host's display overlay
 *   (`overlay.ts`): `accepted` once it is installed, since nothing durable
 *   changes on this device until the server answers. Edits of one message
 *   are sent one at a time, in order (invariant 4).
 */
import {
  RpcError_Code,
  type MessageFormValue,
  type RpcResult,
} from "@inline-chat/protocol/core"
import {
  ACTION_ANSWER_TIMEOUT_MS,
  receivedMessageRowId,
  rowKey,
  sentMessageRowId,
  type ActionAnswer,
  type CachedMediaUsage,
  type FormSubmissionValue,
  type Intent,
  type IntentRejection,
  type IntentResult,
  type IntentStatus,
  type RowKey,
  type TxId,
} from "@inline/core-protocol"
import {
  messageId as makeMessageId,
  type ChatID,
  type MessageID,
  type UserID,
} from "@inline/ids"
import type { Db } from "../database"
import {
  DbObjectKind,
  messageKey,
  MessageSendingStatus,
  type Message,
  type MessageKey,
} from "../database/models"
import { DbQueryPlanType } from "../database/types"
import type { RealtimeClient } from "../realtime/realtime"
import {
  acknowledgeMessage,
  addReaction,
  deleteMessages,
  deleteReaction,
  editMessage,
  invokeMessageAction,
  readMessages,
  sendMessage,
  updateDialogOpen,
  TransactionFailure,
  type Transaction,
  type TransactionError,
} from "../realtime/transactions"
import { submitMessageForm } from "../realtime/transactions/submit-message-form"
import { entitiesToProtocol } from "../queries/rows"
import type { AuthStore } from "../auth"
import type { ComposeActionKind } from "@inline/core-protocol"
import { consumeDraft, saveDraft } from "./drafts"
import { runParticipantIntent } from "./participants"
import { SEND_TX_RECORD, newHostRecordId, writeHostRecord } from "./durable"
import { runSettingsIntent } from "./settings-intents"
import { sendOrKeep, type KeptWork } from "./waiting"
import { keepOpen, runAccountAction } from "./account-actions"
import { actionAnswer } from "./action-answer"
import type { AgentSettingsStore } from "./agent-settings"
import { rejectionReason } from "./errors"
import type { MessageIdentity } from "./message-identity"
import type { MovedThreads } from "./moved-threads"
import type { PendingEdit, PendingOverlay } from "./overlay"
import { dialogForChat, inputPeerForChat } from "./peers"

export type IntentAccount = {
  readonly auth: AuthStore
  readonly db: Db
  readonly realtime: RealtimeClient
  readonly identity: MessageIdentity
  readonly threads: MovedThreads
  readonly userId: UserID
  readonly overlay: PendingOverlay
  /** Queries reading these messages must recompute (an overlay changed). */
  displayChanged(keys: readonly string[]): void
  /** Evaluate `check` now and after every committed batch until it returns true. */
  watch(check: () => boolean): () => void
  retrySync(): void
  /** Read the account's settings, which a change waits for. */
  readSettings?(): void
  /** Fetch the chat catalog again (after joining or leaving a space). */
  refreshCatalog?(): void
  /**
   * A `sendText`'s transaction ID is committed with its outbox entry
   * (`MessageRow.tx`); the account drops the record once the send leaves the
   * outbox.
   */
  rememberSendTx?(clientKey: string, tx: TxId, recordId: string): void
  /** Media sends, attachments and compose activity; absent without a media core. */
  readonly sends?: MediaSendIntents
  /** Downloaded media: clear it, limit it, and say what it takes. Absent without a media core. */
  cachedMedia?(change: { clear?: boolean; limitBytes?: number }): Promise<CachedMediaUsage> | undefined
  readonly agentSettings?: AgentSettingsStore
  dismissSuggestion?(chatId: ChatID): void
  setComposeAction?(chatId: ChatID, action: ComposeActionKind | null): void
}

/** What the attachment coordinator (`attachments.ts`) does for intents. */
export type MediaSendIntents = {
  run(
    tx: TxId,
    intent: Extract<Intent, { kind: "attachFile" | "discardAttachment" | "sendMedia" }>,
    report: IntentReport,
    now: number,
  ): Promise<void>
  /** A send from this device with an attachment, by client key: retry it. Undefined when it is not one. */
  retry(tx: TxId, chatId: ChatID, clientKey: string, report: IntentReport): Promise<void> | undefined
  /**
   * Cancel a media send by client key: `cancelled` (removed, uploads
   * cancelled), `landed` (it reached the server: delete it there), or
   * undefined when it is not a media send.
   */
  cancel(chatId: ChatID, clientKey: string): Promise<"cancelled" | MessageID | "unknown"> | undefined
}

export type IntentReport = (result: IntentResult) => void

/** How long a delete waits for a send already on the wire to land before it gives up. */
export const CANCEL_LANDING_TIMEOUT_MS = 120_000

const result = (
  tx: TxId,
  status: IntentStatus,
  extra: { reason?: IntentRejection; rows?: RowKey[]; answer?: ActionAnswer; cachedMedia?: CachedMediaUsage } = {},
): IntentResult => ({ tx, status, ...extra })

const outcomeOfFailure = (
  kind: TransactionError["kind"],
): { status: IntentStatus; reason?: IntentRejection } => {
  switch (kind) {
    case "rpc-error":
      return { status: "rejected", reason: "server" }
    case "invalid":
    case "dependency-failed":
      return { status: "rejected", reason: "invalid" }
    case "not-connected":
      // Only bot buttons and forms fail this way, and only before they are sent.
      return { status: "rejected", reason: "offline" }
    case "ambiguous-result":
    case "timeout":
    case "stopped":
      return { status: "uncertain" }
  }
}

const failureKind = (error: unknown): TransactionError["kind"] =>
  error instanceof TransactionFailure ? error.kind : "ambiguous-result"

const settledResult = (tx: TxId, error: unknown, rows: RowKey[] | undefined): IntentResult => {
  const outcome = outcomeOfFailure(failureKind(error))
  return result(tx, outcome.status, {
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(rows ? { rows } : {}),
  })
}

/**
 * Run a transaction and report acceptance after its commit, then its
 * outcome.
 */
const executeAccepted = (
  realtime: RealtimeClient,
  transaction: Transaction,
  tx: TxId,
  rows: RowKey[] | undefined,
  report: IntentReport,
) => reportAccepted((onAccepted) => realtime.execute(transaction, { onAccepted }), tx, rows, report)

const reportAccepted = async (
  run: (onAccepted: () => void) => Promise<unknown>,
  tx: TxId,
  rows: RowKey[] | undefined,
  report: IntentReport,
) => {
  const withRows = rows ? { rows } : {}
  let accepted = false
  try {
    await run(() => {
      accepted = true
      report(result(tx, "accepted", withRows))
    })
    report(result(tx, accepted ? "confirmed" : "rejected", accepted ? withRows : { reason: "invalid" }))
  } catch (error) {
    if (!accepted) {
      report(rejectionFor(tx, error))
      return
    }
    report(settledResult(tx, error, rows))
  }
}

/** Learn the server ID of a send while its result is applied, before any batch is published. */
const onApply = (
  transaction: Transaction,
  hook: (rpcResult: RpcResult["result"] | undefined) => void,
) => {
  const apply = transaction.apply.bind(transaction)
  transaction.apply = (rpcResult, db, asked) => {
    hook(rpcResult)
    apply(rpcResult, db, asked)
  }
}

export type RunIntentOptions = {
  account: IntentAccount
  tx: TxId
  intent: Intent
  report: IntentReport
  /** Milliseconds since the epoch. */
  now: number
  /** An earlier session accepted it and never sent it. */
  kept?: KeptWork
}

/**
 * Run one intent to its final result, reporting `accepted` on the way. The
 * promise settles when the outcome is known (a send waits for the server).
 * Never throws: every failure is reported as a result.
 */
export const runIntent = async (options: RunIntentOptions): Promise<void> => {
  const { account, tx, report } = options
  const intent = account.threads.redirect(options.intent)
  if (account.threads.tooLate(intent)) {
    report(result(tx, "rejected", { reason: "server" }))
    return
  }
  const here = account.threads.runHere(intent)
  if (here) {
    report(await here.then(() => result(tx, "confirmed"), (error: unknown) => settledResult(tx, error, undefined)))
    return
  }
  const { now, kept } = options
  switch (intent.kind) {
    case "sendText":
      return await runSend(account, tx, intent, keepingOpen(account, intent.chatId, report), now)
    case "retrySend":
      return await runRetrySend(account, tx, intent, report)
    case "attachFile":
    case "discardAttachment":
    case "sendMedia":
      if (!account.sends) {
        report(result(tx, "rejected", { reason: "unsupported" }))
        return
      }
      return await account.sends.run(tx, intent, intent.kind === "sendMedia" ? keepingOpen(account, intent.chatId, report) : report, now)
    case "saveDraft":
      return await runSaveDraft(account, tx, intent, report, now)
    case "editText":
      return await runEdit(account, tx, intent, report, now, kept)
    case "deleteMessages":
      return await runDelete(account, tx, intent, report, now, kept)
    case "react":
    case "acknowledge":
      return await runMark(account, tx, intent, report, now, kept)
    case "markRead":
    case "setDialogOpen":
      return await runDialogIntent(account, tx, intent, report)
    case "invokeAction":
    case "submitForm":
      return await runMessageAction(account, tx, intent, report)
    case "updateUserSettings":
    case "setDialogNotifications":
    case "setDialogFollow":
    case "setDialogPinned":
    case "moveDialog":
    case "restoreDialog":
    case "setDialogArchived":
    case "setDialogTranslation":
    case "markUnread":
    case "readAll":
      return await runSettingsIntent(account, tx, intent, report, now)
    case "addChatParticipants":
    case "removeChatParticipant":
      return await runParticipantIntent(account, tx, intent, report, now)
    case "dismissSuggestion":
      account.dismissSuggestion?.(intent.chatId)
      break
    case "composeAction":
      account.setComposeAction?.(intent.chatId, intent.action)
      break
    case "refreshAgentSettings":
      account.agentSettings?.refresh(intent.chatId, intent.botUserId, intent.force)
      break
    case "retrySync":
      account.retrySync()
      break
    case "cachedMedia": {
      const usage = await account.cachedMedia?.(intent)?.catch(() => undefined)
      report(usage ? result(tx, "confirmed", { cachedMedia: usage }) : result(tx, "rejected", { reason: "unsupported" }))
      return
    }
    case "mediaHints":
      // The host's, which knows the context.
      break
    default:
      return await runAccountAction(account, tx, intent, report, now, kept)
  }
  report(result(tx, "confirmed"))
}

/** Send again a failed send from this device: a media send through its coordinator, a text send through the outbox. */
const runRetrySend = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "retrySend" }>,
  report: IntentReport,
) => {
  try {
    await account.realtime.remakeReplyThread(intent.chatId)
  } catch (error) {
    report(rejectionFor(tx, error))
    return
  }
  const media = account.sends?.retry(tx, intent.chatId, intent.clientKey, report)
  if (media) return await media
  const local = localSend(account.db, BigInt(intent.clientKey))
  if (!local || local.chatId !== intent.chatId || local.status !== MessageSendingStatus.Failed) {
    report(result(tx, "rejected", { reason: "invalid" }))
    return
  }
  const rows: RowKey[] = [rowKey("message", sentMessageRowId(intent.chatId, intent.clientKey))]
  report(result(tx, "accepted", { rows }))
  try {
    await account.realtime.resendMessage(intent.chatId, local.messageId)
    report(result(tx, "confirmed", { rows }))
  } catch (error) {
    report(settledResult(tx, error, rows))
  }
}

// ---------------------------------------------------------------------------
// Drafts, sends and dialog intents (durable)

const runSaveDraft = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "saveDraft" }>,
  report: IntentReport,
  now: number,
) => {
  try {
    await saveDraft(
      account.db,
      {
        chatId: intent.chatId,
        text: intent.text,
        revision: intent.revision,
        ...(intent.entities ? { entities: intent.entities } : {}),
        ...(intent.unseen ? { unseen: intent.unseen } : {}),
      },
      now,
    )
  } catch (error) {
    report(rejectionFor(tx, error))
    return
  }
  // Drafts are local-only: durable on this device is final.
  const rows: RowKey[] = [rowKey("draft", intent.chatId)]
  report(result(tx, "accepted", { rows }))
  report(result(tx, "confirmed", { rows }))
}

/**
 * A closed chat you write in is back in the sidebar, as on the Mac (`SidebarState.keepInSidebar`): after the
 * message, which shows first. A hidden one, such as a reply thread never put there, stays out.
 */
const keepingOpen =
  (account: IntentAccount, chatId: ChatID, report: IntentReport): IntentReport =>
  (sent) => {
    report(sent)
    if (sent.status === "accepted" && dialogForChat(account.db, chatId)?.chatListHidden !== true) keepOpen(account, chatId)
  }

const runSend = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "sendText" }>,
  report: IntentReport,
  now: number,
) => {
  if (isEmpty(intent)) {
    report(result(tx, "rejected", { reason: "invalid" }))
    return
  }
  const randomId = BigInt(intent.clientKey)
  const rows: RowKey[] = [rowKey("message", sentMessageRowId(intent.chatId, intent.clientKey))]
  if (localSend(account.db, randomId)) {
    // A retry of a send already accepted here or by an earlier core (a
    // handoff, a lost reply, a restart): it is in the outbox. Follow it to
    // its outcome instead of sending it twice.
    report(result(tx, "accepted", { rows }))
    report(await followLocalSend(account, intent.clientKey, randomId, tx, rows))
    return
  }
  const entities = entitiesToProtocol(intent.entities)
  const transaction = sendMessage({
    chatId: intent.chatId,
    peerId: inputPeerForChat(account.db, intent.chatId),
    text: intent.text,
    randomId,
    temporarySendDate: intent.date ?? Math.floor(now / 1000),
    ...(entities ? { entities } : {}),
    ...(intent.replyToMessageId ? { replyToMsgId: intent.replyToMessageId } : {}),
    ...(intent.silent === true ? { silent: true } : {}),
    ...(intent.nudge === true ? { nudge: true } : {}),
  })
  const chatId = intent.chatId
  const clientKey = intent.clientKey
  onApply(transaction, (rpcResult) => {
    const serverId = assignedMessageId(rpcResult, randomId)
    if (serverId) account.identity.register(messageKey(chatId, serverId), clientKey)
  })
  // The draft revision and the UI's transaction ID commit with the outbox
  // entry and the optimistic row: one commit (invariant 2).
  const draftRevision = intent.draftRevision
  const txRecord = account.rememberSendTx ? newHostRecordId(SEND_TX_RECORD, now) : undefined
  const optimistic = transaction.optimistic?.bind(transaction)
  transaction.optimistic = (db, auth) => {
    optimistic?.(db, auth)
    if (draftRevision != null) consumeDraft(db, chatId, draftRevision)
    if (txRecord) {
      writeHostRecord(db, txRecord, { kind: SEND_TX_RECORD, tx, context: { chatId, clientKey } }, now)
      // Known before the commit is published, so the first committed row carries it.
      account.rememberSendTx?.(clientKey, tx, txRecord)
    }
  }
  if (draftRevision != null) rows.push(rowKey("draft", chatId))
  await executeAccepted(account.realtime, transaction, tx, rows, report)
}

/**
 * The outcome of a send that is already in the outbox, from the replica:
 * it landed (the server assigned an ID: `confirmed`), failed (`rejected`), or
 * vanished without landing (`uncertain`).
 */
const followLocalSend = (
  account: IntentAccount,
  clientKey: string,
  randomId: bigint,
  tx: TxId,
  rows: RowKey[],
): Promise<IntentResult> =>
  new Promise((resolve) => {
    account.watch(() => {
      if (account.identity.serverKeyFor(clientKey)) {
        resolve(result(tx, "confirmed", { rows }))
        return true
      }
      const local = localSend(account.db, randomId)
      if (!local) {
        resolve(result(tx, "uncertain", { rows }))
        return true
      }
      if (local.status === MessageSendingStatus.Failed) {
        resolve(result(tx, "rejected", { reason: "server", rows }))
        return true
      }
      return false
    })
  })

const runDialogIntent = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "markRead" | "setDialogOpen" }>,
  report: IntentReport,
) => {
  const peerId = inputPeerForChat(account.db, intent.chatId)
  const transaction =
    intent.kind === "markRead"
      ? readMessages({ peerId, maxId: intent.maxId })
      : updateDialogOpen({ peerId, open: intent.open })
  await executeAccepted(account.realtime, transaction, tx, undefined, report)
}

// ---------------------------------------------------------------------------
// Edit, delete, react: not replay-safe on the server. In memory they wait for
// the connection; what went out when it drops is uncertain, and not sent again.

/** The server has no such message: somebody deleted it first. */
const isGone = (error: unknown) => error instanceof TransactionFailure && error.errorCode === RpcError_Code.MESSAGE_ID_INVALID

/** The row key a message has in the UI (by client key for a send from this device). */
const messageRowKey = (account: IntentAccount, chatId: ChatID, id: MessageID): RowKey => {
  const key = messageKey(chatId, id)
  const stored = account.db.get(account.db.ref(DbObjectKind.Message, key))
  const clientKey = stored ? account.identity.clientKeyFor(stored) : undefined
  return rowKey(
    "message",
    clientKey ? sentMessageRowId(chatId, clientKey) : receivedMessageRowId(chatId, id),
  )
}

const runEdit = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "editText" }>,
  report: IntentReport,
  now: number,
  kept?: KeptWork,
) => {
  const { chatId, messageId } = intent
  const key = messageKey(chatId, messageId)
  // A photo can lose its caption; text has to say something.
  if (isEmpty(intent) && !account.db.get(account.db.ref(DbObjectKind.Message, key))?.media) {
    report(result(tx, "rejected", { reason: "invalid" }))
    return
  }
  const rows = [messageRowKey(account, chatId, messageId)]
  const entities = entitiesToProtocol(intent.entities)
  const { realtime } = account
  const edit: PendingEdit = {
    tx,
    text: intent.text,
    ...(entities ? { entities } : {}),
    date: Math.floor(now / 1000),
    waiting: realtime.connectionState !== "connected",
  }
  account.overlay.addEdit(key, edit)
  account.displayChanged([key])
  const stopWatching = realtime.onConnectionState((state) => {
    if (state === "connected" || edit.waiting) return
    edit.waiting = true
    account.displayChanged([key])
  })
  let accepted = false
  const onAccepted = () => {
    accepted = true
    report(result(tx, "accepted", { rows }))
  }
  try {
    const call = editMessage({
      chatId,
      messageId,
      peerId: inputPeerForChat(account.db, chatId),
      text: intent.text,
      ...(entities ? { entities } : {}),
    })
    await sendOrKeep(account, call, { tx, intent, now, kept, onAccepted }).catch((error: unknown) => {
      if (!isGone(error)) throw error
      return realtime.dropMessages(chatId, [messageId])
    })
    // The server's update has committed (the result resolves after its
    // commit), so the base already shows this text when the overlay goes.
    report(result(tx, "confirmed", { rows }))
  } catch (error) {
    report(accepted ? settledResult(tx, error, rows) : rejectionFor(tx, error))
  } finally {
    stopWatching()
    account.overlay.removeEdit(key, tx)
    account.displayChanged([key])
  }
}

/** A reaction or an ack: on the message at once, and gone again if the server refuses it. */
const runMark = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "react" | "acknowledge" }>,
  report: IntentReport,
  now: number,
  kept?: KeptWork,
) => {
  const { chatId, messageId, action } = intent
  const about = { chatId, messageId, peerId: inputPeerForChat(account.db, chatId) }
  const rows = [messageRowKey(account, chatId, messageId)]
  const change =
    intent.kind === "acknowledge"
      ? acknowledgeMessage({ ...about, clear: action === "remove" })
      : (action === "add" ? addReaction : deleteReaction)({ ...about, emoji: intent.emoji })
  await reportAccepted((onAccepted) => sendOrKeep(account, change, { tx, intent, now, kept, onAccepted }), tx, rows, report)
}

// ---------------------------------------------------------------------------
// Bot buttons and forms (transient: a bot interaction is not replay-safe)

const formValue = ({ fieldId, value: answer }: FormSubmissionValue): MessageFormValue => {
  const base = { fieldId, redacted: false }
  switch (answer.kind) {
    case "text":
      return { ...base, value: { oneofKind: "text", text: answer.text } }
    case "toggle":
      return { ...base, value: { oneofKind: "toggle", toggle: answer.value } }
    case "number":
      return { ...base, value: { oneofKind: "number", number: answer.value } }
    case "selection": {
      const { optionIds, otherText } = answer
      return {
        ...base,
        value: { oneofKind: "selection", selection: { optionIds: [...optionIds], ...(otherText != null ? { otherText } : {}) } },
      }
    }
  }
}

const runMessageAction = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "invokeAction" | "submitForm" }>,
  report: IntentReport,
) => {
  const peerId = inputPeerForChat(account.db, intent.chatId)
  const about = { chatId: intent.chatId, messageId: intent.messageId, peerId }
  const transaction =
    intent.kind === "invokeAction"
      ? invokeMessageAction({ ...about, actionId: intent.actionId })
      : submitMessageForm({ ...about, formId: intent.formId.trim(), form: { values: intent.values.map(formValue) } })
  const rows = [messageRowKey(account, intent.chatId, intent.messageId)]
  let accepted = false
  try {
    const outcome = await account.realtime.execute(transaction, {
      onAccepted: () => {
        accepted = true
        report(result(tx, "accepted", { rows }))
      },
    })
    const interactionId =
      outcome?.oneofKind === "invokeMessageAction" ? outcome.invokeMessageAction.interactionId : 0n
    const answer =
      interactionId > 0n
        ? actionAnswer(
            (
              await account.realtime.waitForMessageActionAnswer(interactionId, {
                timeoutMs: ACTION_ANSWER_TIMEOUT_MS,
              })
            )?.ui,
          )
        : undefined
    report(result(tx, "confirmed", { rows, ...(answer ? { answer } : {}) }))
  } catch (error) {
    report(accepted ? settledResult(tx, error, rows) : rejectionFor(tx, error))
  }
}

type DeleteTarget =
  | { kind: "server"; messageId: MessageID }
  | { kind: "media"; clientKey: string; outcome: Promise<"cancelled" | MessageID | "unknown"> }
  | { kind: "local"; message: Message; clientKey: string }

const runDelete = async (
  account: IntentAccount,
  tx: TxId,
  intent: Extract<Intent, { kind: "deleteMessages" }>,
  report: IntentReport,
  now: number,
  kept?: KeptWork,
) => {
  const chatId = intent.chatId
  const targets: DeleteTarget[] = []
  const serverIds = new Set<MessageID>(intent.messageIds)
  for (const clientKey of intent.clientKeys ?? []) {
    const media = account.sends?.cancel(chatId, clientKey)
    if (media) {
      targets.push({ kind: "media", clientKey, outcome: media })
      continue
    }
    const local = localSend(account.db, BigInt(clientKey))
    if (local && local.chatId === chatId) {
      targets.push({ kind: "local", message: local, clientKey })
      continue
    }
    const landed = account.identity.serverKeyFor(clientKey)
    if (landed && landed.startsWith(`${chatId}:`)) {
      serverIds.add(makeMessageId(landed.slice(landed.indexOf(":") + 1)))
    }
    // Otherwise it is not on this device any more: nothing to delete here.
  }
  for (const messageId of serverIds) targets.push({ kind: "server", messageId })
  if (targets.length === 0) {
    report(result(tx, "confirmed"))
    return
  }

  const hidden = new Set<MessageKey>()
  const hide = (key: MessageKey) => {
    hidden.add(key)
    account.overlay.hide(key, tx)
  }
  const rows: RowKey[] = []
  for (const target of targets) {
    if (target.kind === "server") {
      hide(messageKey(chatId, target.messageId))
      rows.push(messageRowKey(account, chatId, target.messageId))
    } else if (target.kind === "local") {
      hide(target.message.id)
      rows.push(rowKey("message", sentMessageRowId(chatId, target.clientKey)))
    } else {
      rows.push(rowKey("message", sentMessageRowId(chatId, target.clientKey)))
    }
  }
  account.displayChanged(Array.from(hidden))
  report(result(tx, "accepted", { rows }))

  let uncertain = false
  const remove = async (messageIds: MessageID[]) => {
    await account.threads.emptied(chatId)
    if (messageIds.length === 0) return
    const call = deleteMessages({ chatId, messageIds, peerId: inputPeerForChat(account.db, chatId) })
    await sendOrKeep(account, call, { tx, intent: { kind: "deleteMessages", chatId, messageIds }, now, kept }).catch((error: unknown) => {
      // Refused so when it has none of them: somebody else was first.
      if (!isGone(error)) throw error
      return account.realtime.dropMessages(chatId, messageIds)
    })
  }
  // What the server has goes now: one of ours that is still on its way can take minutes to land.
  const known = targets.some(({ kind }) => kind === "server")
    ? remove(targets.flatMap((target) => (target.kind === "server" ? [target.messageId] : [])))
    : undefined
  known?.catch(() => undefined)
  const toDelete: MessageID[] = []
  try {
    for (const target of targets) {
      if (target.kind === "media") {
        const landed = await target.outcome
        if (landed === "unknown") uncertain = true
        else if (landed !== "cancelled") toDelete.push(landed)
        continue
      }
      if (target.kind !== "local") continue
      const landed = await cancelSend(account, chatId, target, hide)
      if (landed === "unknown") uncertain = true
      else if (landed !== "cancelled") toDelete.push(landed)
    }
    if (targets.some(({ kind }) => kind !== "server")) await remove(toDelete)
    await known
    report(result(tx, uncertain ? "uncertain" : "confirmed", { rows }))
  } catch (error) {
    report(settledResult(tx, error, rows))
  } finally {
    for (const key of hidden) account.overlay.unhide(key, tx)
    account.displayChanged(Array.from(hidden))
  }
}

/**
 * Cancel a send from this device. A send still in the outbox (queued, or
 * failed) is removed with its row in one commit, so the server never sees
 * it. A send already on the wire cannot be recalled: wait for it to land
 * (keeping its server row hidden) and return its server ID to delete, as
 * the Mac app's `CancelledSends` does.
 */
const cancelSend = async (
  account: IntentAccount,
  chatId: ChatID,
  target: Extract<DeleteTarget, { kind: "local" }>,
  hide: (key: MessageKey) => void,
): Promise<"cancelled" | "unknown" | MessageID> => {
  if (await account.realtime.cancelPendingMessage(chatId, target.message.messageId)) {
    return "cancelled"
  }
  const randomId = BigInt(target.clientKey)
  const landing = await new Promise<"failed" | "gone" | MessageKey | undefined>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = account.watch(() => {
      const landed = account.identity.serverKeyFor(target.clientKey)
      let outcome: "failed" | "gone" | MessageKey | undefined
      if (landed) {
        // Hide the server row before the batch that brings it is published.
        hide(landed)
        outcome = landed
      } else {
        const local = localSend(account.db, randomId)
        if (!local) outcome = "gone"
        else if (local.status === MessageSendingStatus.Failed) outcome = "failed"
      }
      if (outcome === undefined) return false
      if (timer) clearTimeout(timer)
      resolve(outcome)
      return true
    })
    timer = setTimeout(() => {
      stop()
      resolve(undefined)
    }, CANCEL_LANDING_TIMEOUT_MS)
  })
  if (landing === undefined || landing === "gone") return "unknown"
  if (landing === "failed") {
    // The send failed: removing it locally is the whole delete.
    return (await account.realtime.cancelPendingMessage(chatId, target.message.messageId))
      ? "cancelled"
      : "unknown"
  }
  return makeMessageId(landing.slice(landing.indexOf(":") + 1))
}

// ---------------------------------------------------------------------------

const rejectionFor = (tx: TxId, error: unknown): IntentResult =>
  result(tx, "rejected", { reason: rejectionReason(error) })

/** Nothing to say: no text, and no entity that stands for something without it. */
const isEmpty = ({ text, entities }: { text: string; entities?: readonly unknown[] }) => text.trim().length === 0 && !entities?.length

/** The resident local send with this random ID (stored under its temporary key until it lands). */
const localSend = (db: Db, randomId: bigint): Message | undefined =>
  db
    .queryCollection<DbObjectKind.Message, Message, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.Message,
      (message) => message.randomId === randomId,
    )
    .at(0)

/** The server ID the result assigned to the send with this random ID. */
const assignedMessageId = (
  rpcResult: RpcResult["result"] | undefined,
  randomId: bigint,
): MessageID | undefined => {
  if (rpcResult?.oneofKind !== "sendMessage") return undefined
  for (const update of rpcResult.sendMessage.updates) {
    if (
      update.update.oneofKind === "updateMessageId" &&
      update.update.updateMessageId.randomId === randomId
    ) {
      return makeMessageId(update.update.updateMessageId.messageId)
    }
  }
  return undefined
}
