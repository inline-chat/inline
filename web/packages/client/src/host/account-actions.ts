/**
 * Online account actions: making and changing chats, spaces and the
 * profile, the requests the Mac app sends straight to the server and waits
 * on (`createChat`, `getChat` for a DM, `createSubthread`, `updateProfile`,
 * `changeUsername`, `createSpace`, `joinSpaceByInviteToken`,
 * `getSpaceInviteLink`, `inviteToSpace`, `leaveSpace`, `updateChatInfo`,
 * `deleteChat`, `forwardMessages`, `pinMessage`).
 *
 * None is durable: each needs a connection (offline it is `rejected` with
 * `offline` before anything is sent), is sent once, and settles `confirmed`
 * after its result is committed, carrying what it made (`created`) or a
 * `link`. A refusal the server names (a taken username, a bad invite)
 * carries a short readable `message`. A thread is the exception: it is in the
 * outbox, and made on the next connection when this one ends first.
 */
import {
  AgentRuntimeStatus,
  AgentSessionControl,
  Method,
  RpcError_Code,
  type AgentSession,
  type InputPeer,
  type MessageActionResponseUi,
  type RpcCall,
  type RpcResult,
} from "@inline-chat/protocol/core"
import { ACTION_ANSWER_TIMEOUT_MS } from "@inline/core-protocol"
import type { ActionAnswer, BotCommandInfo, BotSummary, DeviceSession, Intent, IntentResult, MessageTranslation, TxId } from "@inline/core-protocol"
import {
  chatId as toChatId,
  inlineId,
  messageId as toMessageId,
  protocolId,
  spaceId as toSpaceId,
  userId as toUserId,
  type ChatID,
  type MessageID,
  type SpaceID,
  type UserID,
} from "@inline/ids"
import type { Db } from "../database"
import { DbObjectKind } from "../database/models"
import { entitiesFromProtocol } from "../queries/rows"
import { isPositiveId } from "../queries/validate"
import type { RealtimeClient } from "../realtime/realtime"
import {
  TransactionFailure,
  type Transaction,
} from "../realtime/transactions"
import { createSubthread } from "../realtime/transactions/create-subthread"
import { ForwardMessagesTransaction } from "../realtime/transactions/forward-messages"
import { GetChatTransaction } from "../realtime/transactions/get-chat"
import { upsertChat, upsertDialog, upsertSpace, upsertUser } from "../realtime/transactions/mappers"
import { pinMessage } from "../realtime/transactions/pin-message"
import { updateDialogOpen } from "../realtime/transactions/update-dialog-open"
import { Mutation, Query } from "../realtime/transactions/transaction"
import { applyAnswer } from "../realtime/updates"
import { purgeSpace, putUserGroup } from "../realtime/updates/membership"
import { dialogForChat, directChatWith, inputPeerForChat } from "./peers"

export type AccountActionIntent = Extract<
  Intent,
  {
    kind:
      | "createThread"
      | "openDirectChat"
      | "createReplyThread"
      | "updateProfile"
      | "setProfilePhoto"
      | "listSessions"
      | "botCommands"
      | "revokeSession"
      | "createSpace"
      | "joinSpaceByInvite"
      | "joinPublicSpace"
      | "spaceInviteLink"
      | "inviteToSpace"
      | "leaveSpace"
      | "updateChatInfo"
      | "deleteChat"
      | "clearChatHistory"
      | "forwardMessages"
      | "pinMessage"
      | "removeLinkPreview"
      | "unreadActivity"
      | "translateMessages"
      | "readActivity"
      | "setMemberRole"
      | "removeMember"
      | "setChatVisibility"
      | "moveThread"
      | "deleteSpace"
      | "createUserGroup"
      | "updateUserGroup"
      | "deleteUserGroup"
      | "listBots"
      | "createBot"
      | "revealBotToken"
      | "rotateBotToken"
      | "deleteBot"
      | "updateBot"
      | "stopAgent"
  }
>

export const ACCOUNT_ACTION_INTENTS = new Set<Intent["kind"]>([
  "createThread",
  "openDirectChat",
  "createReplyThread",
  "updateProfile",
  "setProfilePhoto",
  "listSessions",
  "botCommands",
  "revokeSession",
  "createSpace",
  "joinSpaceByInvite",
  "joinPublicSpace",
  "spaceInviteLink",
  "inviteToSpace",
  "leaveSpace",
  "updateChatInfo",
  "deleteChat",
  "clearChatHistory",
  "forwardMessages",
  "pinMessage",
  "removeLinkPreview",
  "unreadActivity",
  "translateMessages",
  "readActivity",
  "setMemberRole",
  "removeMember",
  "setChatVisibility",
  "moveThread",
  "deleteSpace",
  "createUserGroup",
  "updateUserGroup",
  "deleteUserGroup",
  "listBots",
  "createBot",
  "revealBotToken",
  "rotateBotToken",
  "deleteBot",
  "updateBot",
  "stopAgent",
])

export type AccountActionsAccount = {
  readonly userId: UserID
  readonly db: Db
  readonly realtime: RealtimeClient
  /** Fetch the chat catalog again (after joining or leaving a space). */
  refreshCatalog?(): void
  /** Upload a photo through the media core; resolves with its file unique ID. Absent without a media core. */
  uploadPhoto?(file: Blob, fileName: string, mimeType: string): Promise<string | undefined>
}

type Report = (result: IntentResult) => void

/**
 * One RPC whose result is applied in the commit that settles it. Transient:
 * the realtime client refuses it offline and never replays it. The context
 * names the chat it is about, so that one still being made is made first.
 */
class RpcActionTransaction implements Transaction<{ readonly chatId?: ChatID }> {
  readonly kind = Mutation({ transient: true })
  constructor(
    readonly method: Method,
    private readonly rpcInput: RpcCall["input"],
    private readonly applyResult: (result: RpcResult["result"] | undefined, db: Db) => void = () => undefined,
    readonly context: { readonly chatId?: ChatID } = {},
  ) {}
  input(): RpcCall["input"] {
    return this.rpcInput
  }
  apply(result: RpcResult["result"] | undefined, db: Db) {
    this.applyResult(result, db)
  }
}

/** A read the server answers without side effects (an invite link). */
class RpcQueryTransaction extends RpcActionTransaction {
  override readonly kind = Query()
}

const MAX_TITLE = 1_024
const MAX_EMOJI = 64

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max

const optionalText = (value: unknown, max: number) => value === undefined || text(value, max)

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** What a person reads when the server refuses an action for a reason it names. */
const refusalMessage = (code: number | undefined, message: string | undefined): string | undefined => {
  switch (code) {
    case RpcError_Code.USERNAME_TAKEN:
      return "That username is taken."
    case RpcError_Code.USERNAME_INVALID:
      return "Usernames use letters, numbers and underscores, and start and end with a letter or number."
    case RpcError_Code.FIRST_NAME_INVALID:
      return "Enter a first name."
    case RpcError_Code.SPACE_INVITE_INVALID:
      return "This invite link is invalid or has expired."
    case RpcError_Code.USER_ALREADY_MEMBER:
      return "They're already a member."
    case RpcError_Code.EMAIL_INVALID:
      return "Enter a valid email address."
    case RpcError_Code.SPACE_ADMIN_REQUIRED:
      return "Only space admins can do that."
    case RpcError_Code.SPACE_OWNER_REQUIRED:
      return "Only the space owner can do that."
    case RpcError_Code.PEER_ID_INVALID:
    case RpcError_Code.CHAT_ID_INVALID:
      return "This chat isn't available."
    case RpcError_Code.AGENT_GRANT_REQUIRED:
      return "You don't have access to this agent."
    case RpcError_Code.RATE_LIMIT:
      return "Too many attempts. Wait a minute and try again."
    case RpcError_Code.BAD_REQUEST:
      // Of the many reasons with this code, the one that is for the person (`messages.createChat.ts`).
      return message === "A thread with that name already exists" ? `${message}.` : undefined
    default:
      return undefined
  }
}

const failure = (tx: TxId, error: unknown): IntentResult => {
  if (error instanceof TransactionFailure) {
    if (error.kind === "not-connected" || error.kind === "stopped") {
      return { tx, status: "rejected", reason: "offline" }
    }
    if (error.kind === "timeout" || error.kind === "ambiguous-result") {
      return { tx, status: "uncertain" }
    }
    if (error.kind === "rpc-error") {
      const message = refusalMessage(error.errorCode, error.rpcMessage)
      return { tx, status: "rejected", reason: "server", ...(message ? { message } : {}) }
    }
    // Intents are validated before sending: an `invalid` here is a result
    // that could not be applied after the server answered, so it may have happened.
    if (error.kind === "invalid") return { tx, status: "uncertain" }
  }
  return { tx, status: "rejected", reason: "server" }
}

const userPeer = (userId: UserID): InputPeer => ({
  type: { oneofKind: "user", user: { userId: protocolId(userId) } },
})

const chatOf = (db: Db, id: ChatID) => db.get(db.ref(DbObjectKind.Chat, id))

/**
 * Keep a chat the user just made or started in the inbox, as the Mac's
 * `NewThreadAction` does (`updateDialogOpen(open: true)`). Best effort: the
 * chat exists either way.
 */
const keepOpen = (account: AccountActionsAccount, chatId: ChatID) => {
  const dialog = dialogForChat(account.db, chatId)
  if (dialog?.open === true || dialog?.pinned === true) return
  // Durable, so it is not awaited here. The server may still have to make the thread: this waits until it has.
  void account.realtime
    .execute(updateDialogOpen({ peerId: inputPeerForChat(account.db, chatId), open: true }))
    .catch(() => {
      // The row still shows as the selected chat's temporary row.
    })
}

/** Validates an intent; undefined when it is malformed. */
const valid = (intent: AccountActionIntent): boolean => {
  switch (intent.kind) {
    case "createThread":
      return (
        text(intent.title, MAX_TITLE) &&
        intent.title.trim().length > 0 &&
        optionalText(intent.emoji, MAX_EMOJI) &&
        (intent.spaceId === undefined || isPositiveId(intent.spaceId)) &&
        (intent.participantIds ?? []).every(isPositiveId) &&
        (intent.participantIds ?? []).length <= 100
      )
    case "openDirectChat":
      return isPositiveId(intent.userId)
    case "createReplyThread":
      return isPositiveId(intent.chatId) && isPositiveId(intent.messageId) && optionalText(intent.title, MAX_TITLE)
    case "updateProfile":
      return (
        optionalText(intent.firstName, 64) &&
        optionalText(intent.lastName, 64) &&
        optionalText(intent.bio, 1_000) &&
        optionalText(intent.username, 64) &&
        (intent.firstName === undefined || intent.firstName.trim().length > 0)
      )
    case "listSessions":
      return true
    case "botCommands":
      return isPositiveId(intent.chatId)
    case "stopAgent":
      return isPositiveId(intent.chatId) && isPositiveId(intent.sessionId)
    case "revokeSession":
      return typeof intent.sessionId === "string" && /^[1-9]\d{0,18}$/.test(intent.sessionId)
    case "setProfilePhoto":
      return (
        typeof Blob !== "undefined" &&
        intent.file instanceof Blob &&
        intent.file.size > 0 &&
        intent.file.size <= 20 * 1024 * 1024 &&
        /^image\/(jpeg|png|webp|heic|heif|gif)$/.test(intent.mimeType) &&
        text(intent.fileName, 255)
      )
    case "createSpace":
      return text(intent.name, 256) && intent.name.trim().length > 0
    case "joinSpaceByInvite":
      return text(intent.token, 512) && intent.token.trim().length > 0
    case "joinPublicSpace":
      return text(intent.handle, 64) && /^[A-Za-z0-9_-]{2,64}$/.test(intent.handle.trim())
    case "spaceInviteLink":
    case "leaveSpace":
      return isPositiveId(intent.spaceId)
    case "inviteToSpace":
      return (
        isPositiveId(intent.spaceId) &&
        (intent.userId !== undefined
          ? isPositiveId(intent.userId)
          : typeof intent.email === "string" && EMAIL.test(intent.email.trim()))
      )
    case "updateChatInfo":
      return (
        isPositiveId(intent.chatId) &&
        optionalText(intent.title, MAX_TITLE) &&
        optionalText(intent.emoji, MAX_EMOJI) &&
        (intent.title === undefined || intent.title.trim().length > 0)
      )
    case "deleteChat":
      return isPositiveId(intent.chatId)
    case "clearChatHistory":
      return (
        isPositiveId(intent.chatId) &&
        Number.isInteger(intent.keepLastDays) &&
        intent.keepLastDays >= 0 &&
        intent.keepLastDays <= 36_500 &&
        (intent.deleteReplyThreads === undefined || typeof intent.deleteReplyThreads === "boolean")
      )
    case "forwardMessages":
      return (
        isPositiveId(intent.chatId) &&
        isPositiveId(intent.toChatId) &&
        Array.isArray(intent.messageIds) &&
        intent.messageIds.length > 0 &&
        intent.messageIds.length <= 100 &&
        intent.messageIds.every(isPositiveId)
      )
    case "pinMessage":
      return isPositiveId(intent.chatId) && isPositiveId(intent.messageId)
    case "removeLinkPreview":
      return isPositiveId(intent.chatId) && isPositiveId(intent.messageId) && isPositiveId(intent.attachmentId)
    case "setMemberRole":
      return isPositiveId(intent.spaceId) && isPositiveId(intent.userId) && ["admin", "member", "guest"].includes(intent.role)
    case "removeMember":
      return isPositiveId(intent.spaceId) && isPositiveId(intent.userId)
    case "deleteSpace":
      return isPositiveId(intent.spaceId)
    case "createUserGroup":
    case "updateUserGroup":
      return (
        (intent.kind === "createUserGroup" ? isPositiveId(intent.spaceId) : isPositiveId(intent.groupId)) &&
        typeof intent.name === "string" &&
        intent.name.trim().length > 0 &&
        intent.name.length <= 100 &&
        optionalText(intent.description, 500) &&
        Array.isArray(intent.userIds) &&
        intent.userIds.length <= 1000 &&
        intent.userIds.every(isPositiveId)
      )
    case "deleteUserGroup":
      return isPositiveId(intent.groupId)
    case "listBots":
      return true
    case "createBot":
      return (
        typeof intent.name === "string" &&
        intent.name.trim().length > 0 &&
        intent.name.length <= 64 &&
        typeof intent.username === "string" &&
        /^[A-Za-z0-9_]{2,32}bot$/i.test(intent.username.trim())
      )
    case "revealBotToken":
    case "rotateBotToken":
    case "deleteBot":
      return isPositiveId(intent.botUserId)
    case "updateBot":
      return (
        isPositiveId(intent.botUserId) &&
        (intent.name === undefined || (typeof intent.name === "string" && intent.name.trim().length > 0 && intent.name.length <= 64)) &&
        (intent.username === undefined || (typeof intent.username === "string" && /^[A-Za-z0-9_]{2,32}bot$/i.test(intent.username.trim()))) &&
        (intent.photo === undefined ||
          (typeof Blob !== "undefined" &&
            intent.photo.file instanceof Blob &&
            intent.photo.file.size > 0 &&
            intent.photo.file.size <= 20 * 1024 * 1024 &&
            /^image\/(jpeg|png|webp|heic|heif|gif)$/.test(intent.photo.mimeType) &&
            text(intent.photo.fileName, 255))) &&
        (intent.name !== undefined || intent.username !== undefined || intent.photo !== undefined)
      )
    case "setChatVisibility":
      return (
        isPositiveId(intent.chatId) &&
        typeof intent.isPublic === "boolean" &&
        (intent.participantIds ?? []).length <= 500 &&
        (intent.participantIds ?? []).every(isPositiveId)
      )
    case "moveThread":
      return isPositiveId(intent.chatId) && (intent.spaceId === undefined || isPositiveId(intent.spaceId))
    case "unreadActivity":
      return isPositiveId(intent.chatId)
    case "translateMessages":
      return (
        isPositiveId(intent.chatId) &&
        Array.isArray(intent.messageIds) &&
        intent.messageIds.length > 0 &&
        intent.messageIds.length <= 100 &&
        intent.messageIds.every(isPositiveId) &&
        typeof intent.language === "string" &&
        /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(intent.language)
      )
    case "readActivity":
      return (
        isPositiveId(intent.chatId) &&
        (intent.messageIds ?? []).length <= 500 &&
        (intent.messageIds ?? []).every(isPositiveId) &&
        ((intent.messageIds ?? []).length > 0 || intent.allMentions === true || intent.allReactions === true)
      )
  }
}

/** What a bot answers to a button, a form or a stop. */
export const actionAnswer = (ui: MessageActionResponseUi | undefined): ActionAnswer | undefined => {
  const kind = ui?.kind
  if (kind?.oneofKind === "toast") return { kind: "toast", text: kind.toast.text }
  if (kind?.oneofKind === "alert") {
    return {
      kind: "alert",
      text: kind.alert.text,
      ...(kind.alert.title ? { title: kind.alert.title } : {}),
    }
  }
  return undefined
}

/** A chat's agent sessions, with what each is doing. */
export const agentSessions = async (realtime: RealtimeClient, db: Db, chatId: ChatID): Promise<AgentSession[]> => {
  let sessions: AgentSession[] = []
  await realtime.execute(
    new RpcQueryTransaction(
      Method.GET_AGENT_SESSION_STATES,
      { oneofKind: "getAgentSessionStates", getAgentSessionStates: { peerId: inputPeerForChat(db, chatId) } },
      (result) => {
        if (result?.oneofKind !== "getAgentSessionStates") throw new Error("invalid")
        sessions = result.getAgentSessionStates.sessions
      },
      { chatId },
    ),
  )
  return sessions
}

/** Whether an agent's bridge is offline; undefined for one that never reported (an older bridge, another bot). */
export const agentOffline = async (realtime: RealtimeClient, botUserId: UserID): Promise<boolean | undefined> => {
  let offline: boolean | undefined
  await realtime.execute(
    new RpcQueryTransaction(
      Method.GET_AGENT_RUNTIME,
      { oneofKind: "getAgentRuntime", getAgentRuntime: { botUserId: BigInt(botUserId) } },
      (result) => {
        if (result?.oneofKind !== "getAgentRuntime") throw new Error("invalid")
        const { runtime } = result.getAgentRuntime
        offline = runtime && runtime.status === AgentRuntimeStatus.OFFLINE
      },
      {},
    ),
  )
  return offline
}

const botSummary = (user: { id: bigint; firstName?: string; lastName?: string; username?: string }): BotSummary => ({
  userId: toUserId(user.id),
  name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username || "Bot",
  ...(user.username ? { username: user.username } : {}),
})

export const runAccountAction = async (
  account: AccountActionsAccount,
  tx: TxId,
  intent: AccountActionIntent,
  report: Report,
): Promise<void> => {
  if (!valid(intent)) {
    report({ tx, status: "rejected", reason: "invalid" })
    return
  }
  // A chat with this person that the device has opens at once, connected or not: only a new one asks the server.
  const known = intent.kind === "openDirectChat" ? directChatWith(account.db, intent.userId) : undefined
  if (known !== undefined) {
    keepOpen(account, known)
    report({ tx, status: "confirmed", created: { chatId: known } })
    return
  }
  if (intent.kind === "createReplyThread" && (await openReplyThread(account, tx, intent, report))) return
  if (account.realtime.connectionState !== "connected") {
    report({ tx, status: "rejected", reason: "offline" })
    return
  }
  // A request in flight when the connection drops settles only when it
  // reopens; past the deadline the outcome is unknown (sync shows what happened).
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<IntentResult>((resolve) => {
    // An upload's time counts too: a photo gets longer than a request.
    timer = setTimeout(() => resolve({ tx, status: "uncertain" }), intent.kind === "setProfilePhoto" ? UPLOAD_DEADLINE_MS : ACTION_DEADLINE_MS)
  })
  try {
    report(await Promise.race([perform(account, tx, intent), deadline]))
  } catch (error) {
    report(failure(tx, error))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The thread of a message opens at once, connected or not, and is made
 * meanwhile. False when this device has no ID for it: the server makes it first then.
 */
const openReplyThread = async (
  { realtime }: AccountActionsAccount,
  tx: TxId,
  { chatId, messageId, title }: Extract<AccountActionIntent, { kind: "createReplyThread" }>,
  report: Report,
): Promise<boolean> => {
  const thread = await realtime.replyThread({ parentChatId: chatId, parentMessageId: messageId, ...(title?.trim() ? { title: title.trim() } : {}) })
  if (!thread) return false
  report({ tx, status: "accepted", created: { chatId: thread.chatId } })
  try {
    report({ tx, status: "confirmed", created: { chatId: await thread.made } })
  } catch (error) {
    // Stopped before the server answered: it is still to be made, and goes out at the next start.
    const stopped = error instanceof TransactionFailure && error.kind === "stopped"
    report(stopped ? { tx, status: "uncertain" } : failure(tx, error))
  }
  return true
}

/** How long an online account action may take before its outcome is reported unknown. */
export const ACTION_DEADLINE_MS = 20_000
/** The same for an action that uploads first (a profile photo). */
export const UPLOAD_DEADLINE_MS = 180_000

const perform = async (
  account: AccountActionsAccount,
  tx: TxId,
  intent: AccountActionIntent,
): Promise<IntentResult> => {
  const { realtime, db } = account
  const confirmed = (extra: Partial<IntentResult> = {}): IntentResult => ({ tx, status: "confirmed", ...extra })

  switch (intent.kind) {
    case "createThread": {
      const isPublic = intent.spaceId !== undefined && (intent.isPublic ?? true)
      // Home and private threads list their people, the creator included; public space threads list none.
      const participants = isPublic
        ? []
        : [...new Set([account.userId, ...(intent.participantIds ?? [])])]
      const created = await realtime.createThread({
        title: intent.title.trim(),
        ...(intent.emoji?.trim() ? { emoji: intent.emoji.trim() } : {}),
        isPublic,
        ...(intent.spaceId !== undefined ? { spaceId: intent.spaceId } : {}),
        participants,
      })
      keepOpen(account, created)
      await realtime.threadMade(created)
      return confirmed({ created: { chatId: created } })
    }

    case "openDirectChat": {
      let found: ChatID | undefined
      const transaction = new GetChatTransaction({ peerId: userPeer(intent.userId) })
      const apply = transaction.apply.bind(transaction)
      transaction.apply = (result, writer, asked) => {
        apply(result, writer, asked)
        if (result?.oneofKind === "getChat" && result.getChat.chat) found = toChatId(result.getChat.chat.id)
      }
      await realtime.execute(transaction)
      if (found === undefined) return { tx, status: "rejected", reason: "server" }
      keepOpen(account, found)
      return confirmed({ created: { chatId: found } })
    }

    case "createReplyThread": {
      const transaction = createSubthread({
        parentChatId: intent.chatId,
        parentMessageId: intent.messageId,
        ...(intent.title?.trim() ? { title: intent.title.trim() } : {}),
      })
      const result = await realtime.execute(transaction)
      return confirmed({ created: { chatId: transaction.createdChatId(result) } })
    }

    case "updateProfile": {
      const { firstName, lastName, bio, username } = intent
      // The username first: a taken one then fails before anything is saved.
      if (username !== undefined) {
        await realtime.execute(
          new RpcActionTransaction(
            Method.CHANGE_USERNAME,
            { oneofKind: "changeUsername", changeUsername: { username: username.trim().replace(/^@/, "") } },
            (result, writer) => {
              if (result?.oneofKind !== "changeUsername") throw new Error("invalid")
              if (result.changeUsername.user) upsertUser(writer, result.changeUsername.user)
              applyAnswer(writer, result.changeUsername.updates)
            },
          ),
        )
      }
      if (firstName !== undefined || lastName !== undefined || bio !== undefined) {
        await realtime.execute(
          new RpcActionTransaction(
            Method.UPDATE_PROFILE,
            {
              oneofKind: "updateProfile",
              updateProfile: {
                ...(firstName !== undefined ? { firstName: firstName.trim() } : {}),
                ...(lastName !== undefined ? { lastName: lastName.trim() } : {}),
                ...(bio !== undefined ? { bio: bio.trim() } : {}),
              },
            },
            (result, writer) => {
              if (result?.oneofKind !== "updateProfile") throw new Error("invalid")
              if (result.updateProfile.user) upsertUser(writer, result.updateProfile.user)
              applyAnswer(writer, result.updateProfile.updates)
            },
          ),
        )
      }
      return confirmed()
    }

    case "listSessions": {
      let sessions: DeviceSession[] = []
      await realtime.execute(
        new RpcQueryTransaction(Method.GET_SESSIONS, { oneofKind: "getSessions", getSessions: {} }, (result) => {
          if (result?.oneofKind !== "getSessions") throw new Error("invalid")
          sessions = result.getSessions.sessions
            .filter((session) => session.active)
            .map((session) => ({
              id: session.id.toString(),
              clientType: session.clientType,
              ...(session.deviceName ? { deviceName: session.deviceName } : {}),
              ...(session.clientVersion ? { clientVersion: session.clientVersion } : {}),
              ...(session.osVersion ? { osVersion: session.osVersion } : {}),
              ...(session.city ? { city: session.city } : {}),
              ...(session.country ? { country: session.country } : {}),
              lastActiveAt: Number(session.lastActiveAt),
              current: session.current,
            }))
            .sort((a, b) => Number(b.current) - Number(a.current) || b.lastActiveAt - a.lastActiveAt)
        }),
      )
      return confirmed({ sessions })
    }

    case "botCommands": {
      let commands: BotCommandInfo[] = []
      await realtime.execute(
        new RpcQueryTransaction(
          Method.GET_PEER_BOT_COMMANDS,
          { oneofKind: "getPeerBotCommands", getPeerBotCommands: { peerId: inputPeerForChat(db, intent.chatId) } },
          (result) => {
            if (result?.oneofKind !== "getPeerBotCommands") throw new Error("invalid")
            commands = result.getPeerBotCommands.bots.flatMap((entry) => {
              const bot = entry.bot
              if (!bot) return []
              const botName = [bot.firstName, bot.lastName].filter(Boolean).join(" ") || bot.username || "Bot"
              return [...entry.commands]
                .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
                .map((command) => ({
                  command: command.command,
                  description: command.description,
                  ...(command.argsHint ? { argsHint: command.argsHint } : {}),
                  botUserId: toUserId(bot.id),
                  botName,
                  ...(bot.username ? { botUsername: bot.username } : {}),
                }))
            })
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed({ commands })
    }

    case "stopAgent": {
      const result = await realtime.execute(
        new RpcActionTransaction(
          Method.CONTROL_AGENT_SESSION,
          {
            oneofKind: "controlAgentSession",
            controlAgentSession: { agentSessionId: BigInt(intent.sessionId), op: AgentSessionControl.STOP },
          },
          undefined,
          { chatId: intent.chatId },
        ),
      )
      const interactionId = result?.oneofKind === "controlAgentSession" ? result.controlAgentSession.interactionId : 0n
      const answered = await realtime.waitForMessageActionAnswer(interactionId, { timeoutMs: ACTION_ANSWER_TIMEOUT_MS })
      const answer = actionAnswer(answered?.ui)
      return confirmed(answer ? { answer } : {})
    }

    case "revokeSession": {
      await realtime.execute(
        new RpcActionTransaction(Method.REVOKE_SESSION, {
          oneofKind: "revokeSession",
          revokeSession: { sessionId: BigInt(intent.sessionId) },
        }),
      )
      return confirmed()
    }

    case "setProfilePhoto": {
      const fileUniqueId = await account.uploadPhoto?.(intent.file, intent.fileName, intent.mimeType)
      if (fileUniqueId === undefined) return { tx, status: "rejected", reason: "unsupported" }
      await realtime.execute(
        new RpcActionTransaction(
          Method.SET_PROFILE_PHOTO,
          { oneofKind: "setProfilePhoto", setProfilePhoto: { fileUniqueId } },
          (result, writer) => {
            if (result?.oneofKind !== "setProfilePhoto") throw new Error("invalid")
            if (result.setProfilePhoto.user) upsertUser(writer, result.setProfilePhoto.user)
            applyAnswer(writer, result.setProfilePhoto.updates)
          },
        ),
      )
      return confirmed()
    }

    case "createSpace": {
      let created: { spaceId?: SpaceID; chatId?: ChatID } = {}
      await realtime.execute(
        new RpcActionTransaction(
          Method.CREATE_SPACE,
          { oneofKind: "createSpace", createSpace: { name: intent.name.trim() } },
          (result, writer) => {
            if (result?.oneofKind !== "createSpace" || !result.createSpace.space) throw new Error("invalid")
            const value = result.createSpace
            upsertSpace(writer, value.space!)
            if (value.chat) upsertChat(writer, value.chat)
            if (value.dialog) upsertDialog(writer, value.dialog, value.chat)
            created = {
              spaceId: toSpaceId(value.space!.id),
              ...(value.chat ? { chatId: toChatId(value.chat.id) } : {}),
            }
          },
        ),
      )
      account.refreshCatalog?.()
      return confirmed({ created })
    }

    case "joinSpaceByInvite": {
      let spaceId: SpaceID | undefined
      await realtime.execute(
        new RpcActionTransaction(
          Method.JOIN_SPACE_BY_INVITE_TOKEN,
          { oneofKind: "joinSpaceByInviteToken", joinSpaceByInviteToken: { token: intent.token.trim() } },
          (result, writer) => {
            if (result?.oneofKind !== "joinSpaceByInviteToken") throw new Error("invalid")
            const space = result.joinSpaceByInviteToken.space
            if (space) {
              upsertSpace(writer, space)
              spaceId = toSpaceId(space.id)
            }
          },
        ),
      )
      account.refreshCatalog?.()
      return confirmed(spaceId !== undefined ? { created: { spaceId } } : {})
    }

    case "joinPublicSpace": {
      let spaceId: SpaceID | undefined
      await realtime.execute(
        new RpcActionTransaction(
          Method.JOIN_PUBLIC_SPACE,
          { oneofKind: "joinPublicSpace", joinPublicSpace: { handle: intent.handle.trim() } },
          (result, writer) => {
            if (result?.oneofKind !== "joinPublicSpace") throw new Error("invalid")
            const space = result.joinPublicSpace.space
            if (space) {
              upsertSpace(writer, space)
              spaceId = toSpaceId(space.id)
            }
          },
        ),
      )
      account.refreshCatalog?.()
      return confirmed(spaceId !== undefined ? { created: { spaceId } } : {})
    }

    case "spaceInviteLink": {
      let link: string | undefined
      const spaceId = protocolId(intent.spaceId)
      await realtime.execute(
        new RpcQueryTransaction(
          Method.GET_SPACE_INVITE_LINK,
          { oneofKind: "getSpaceInviteLink", getSpaceInviteLink: { spaceId } },
          (result) => {
            if (result?.oneofKind !== "getSpaceInviteLink") throw new Error("invalid")
            link = result.getSpaceInviteLink.link?.url
          },
        ),
      )
      if (!link && intent.create === true) {
        // A private space has no link until an admin turns it on (the Mac's "Create Link").
        await realtime.execute(
          new RpcActionTransaction(
            Method.SET_SPACE_INVITE_LINK_ENABLED,
            { oneofKind: "setSpaceInviteLinkEnabled", setSpaceInviteLinkEnabled: { spaceId, enabled: true } },
            (result) => {
              if (result?.oneofKind !== "setSpaceInviteLinkEnabled") throw new Error("invalid")
              link = result.setSpaceInviteLinkEnabled.link?.url
            },
          ),
        )
      }
      return confirmed(link ? { link } : {})
    }

    case "inviteToSpace": {
      let chatId: ChatID | undefined
      await realtime.execute(
        new RpcActionTransaction(
          Method.INVITE_TO_SPACE,
          {
            oneofKind: "inviteToSpace",
            inviteToSpace: {
              spaceId: protocolId(intent.spaceId),
              role:
                intent.role === "admin"
                  ? { role: { oneofKind: "admin", admin: {} } }
                  : { role: { oneofKind: "member", member: { canAccessPublicChats: true } } },
              via:
                intent.userId !== undefined
                  ? { oneofKind: "userId", userId: protocolId(intent.userId) }
                  : { oneofKind: "email", email: intent.email!.trim() },
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "inviteToSpace") throw new Error("invalid")
            const value = result.inviteToSpace
            if (value.user) upsertUser(writer, value.user)
            if (value.chat) {
              upsertChat(writer, value.chat)
              chatId = toChatId(value.chat.id)
            }
            if (value.dialog) upsertDialog(writer, value.dialog, value.chat)
          },
        ),
      )
      return confirmed(chatId !== undefined ? { created: { chatId } } : {})
    }

    case "setMemberRole": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.UPDATE_MEMBER_ACCESS,
          {
            oneofKind: "updateMemberAccess",
            updateMemberAccess: {
              spaceId: protocolId(intent.spaceId),
              userId: protocolId(intent.userId),
              role: {
                role:
                  intent.role === "admin"
                    ? { oneofKind: "admin", admin: {} }
                    : { oneofKind: "member", member: { canAccessPublicChats: intent.role === "member" } },
              },
            },
          },
          (result, writer) => {
            if (result?.oneofKind === "updateMemberAccess") applyAnswer(writer, result.updateMemberAccess.updates)
          },
        ),
      )
      return confirmed()
    }

    case "removeMember": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_MEMBER,
          {
            oneofKind: "deleteMember",
            deleteMember: { spaceId: protocolId(intent.spaceId), userId: protocolId(intent.userId), blockJoin: intent.block === true },
          },
          (result, writer) => {
            if (result?.oneofKind === "deleteMember") applyAnswer(writer, result.deleteMember.updates)
          },
        ),
      )
      return confirmed()
    }

    case "setChatVisibility": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.UPDATE_CHAT_VISIBILITY,
          {
            oneofKind: "updateChatVisibility",
            updateChatVisibility: {
              chatId: protocolId(intent.chatId),
              isPublic: intent.isPublic,
              participants: intent.isPublic ? [] : (intent.participantIds ?? []).map((userId) => ({ userId: protocolId(userId) })),
            },
          },
          (result, writer) => {
            if (result?.oneofKind === "updateChatVisibility" && result.updateChatVisibility.chat) {
              upsertChat(writer, result.updateChatVisibility.chat)
            }
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }

    case "moveThread": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.MOVE_THREAD,
          {
            oneofKind: "moveThread",
            moveThread: { chatId: protocolId(intent.chatId), ...(intent.spaceId !== undefined ? { spaceId: protocolId(intent.spaceId) } : {}) },
          },
          (result, writer) => {
            if (result?.oneofKind !== "moveThread" || !result.moveThread.chat) return
            upsertChat(writer, result.moveThread.chat)
            // The sidebar groups dialogs by their own space.
            const dialog = dialogForChat(writer, intent.chatId)
            if (dialog) {
              const { spaceId: _old, ...rest } = dialog
              writer.update(intent.spaceId !== undefined ? { ...rest, spaceId: intent.spaceId } : rest)
            }
          },
          { chatId: intent.chatId },
        ),
      )
      // The thread's dialog moves with it; the catalog brings the dialog's new space.
      account.refreshCatalog?.()
      return confirmed()
    }

    case "listBots": {
      let bots: BotSummary[] = []
      await realtime.execute(
        new RpcQueryTransaction(Method.LIST_BOTS, { oneofKind: "listBots", listBots: {} }, (result) => {
          if (result?.oneofKind !== "listBots") throw new Error("invalid")
          bots = result.listBots.bots.map(botSummary)
        }),
      )
      return confirmed({ bots })
    }

    case "createBot": {
      let bots: BotSummary[] = []
      let token = ""
      await realtime.execute(
        new RpcActionTransaction(
          Method.CREATE_BOT,
          { oneofKind: "createBot", createBot: { name: intent.name.trim(), username: intent.username.trim() } },
          (result, writer) => {
            if (result?.oneofKind !== "createBot") return
            token = result.createBot.token
            if (result.createBot.bot) {
              upsertUser(writer, result.createBot.bot)
              bots = [botSummary(result.createBot.bot)]
            }
          },
        ),
      )
      return confirmed({ bots, token })
    }

    case "revealBotToken":
    case "rotateBotToken": {
      let token = ""
      const botUserId = protocolId(intent.botUserId)
      await realtime.execute(
        intent.kind === "revealBotToken"
          ? new RpcQueryTransaction(Method.REVEAL_BOT_TOKEN, { oneofKind: "revealBotToken", revealBotToken: { botUserId } }, (result) => {
              if (result?.oneofKind !== "revealBotToken") throw new Error("invalid")
              token = result.revealBotToken.token
            })
          : new RpcActionTransaction(Method.ROTATE_BOT_TOKEN, { oneofKind: "rotateBotToken", rotateBotToken: { botUserId } }, (result) => {
              if (result?.oneofKind === "rotateBotToken") token = result.rotateBotToken.token
            }),
      )
      return confirmed({ token })
    }

    case "updateBot": {
      let photoFileUniqueId: string | undefined
      if (intent.photo) {
        photoFileUniqueId = await account.uploadPhoto?.(intent.photo.file, intent.photo.fileName, intent.photo.mimeType)
        if (photoFileUniqueId === undefined) return { tx, status: "rejected", reason: "unsupported" }
      }
      let bots: BotSummary[] = []
      await realtime.execute(
        new RpcActionTransaction(
          Method.UPDATE_BOT_PROFILE,
          {
            oneofKind: "updateBotProfile",
            updateBotProfile: {
              botUserId: protocolId(intent.botUserId),
              ...(intent.name !== undefined ? { name: intent.name.trim() } : {}),
              ...(intent.username !== undefined ? { username: intent.username.trim() } : {}),
              ...(photoFileUniqueId !== undefined ? { photoFileUniqueId } : {}),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "updateBotProfile") throw new Error("invalid")
            if (result.updateBotProfile.bot) {
              upsertUser(writer, result.updateBotProfile.bot)
              bots = [botSummary(result.updateBotProfile.bot)]
            }
          },
        ),
      )
      return confirmed({ bots })
    }

    case "deleteBot": {
      await realtime.execute(
        new RpcActionTransaction(Method.DELETE_BOT, { oneofKind: "deleteBot", deleteBot: { botUserId: protocolId(intent.botUserId) } }),
      )
      return confirmed()
    }

    case "createUserGroup": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.CREATE_USER_GROUP,
          {
            oneofKind: "createUserGroup",
            createUserGroup: {
              spaceId: protocolId(intent.spaceId),
              name: intent.name.trim(),
              ...(intent.description?.trim() ? { description: intent.description.trim() } : {}),
              userIds: intent.userIds.map((userId) => protocolId(userId)),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "createUserGroup") return
            for (const user of result.createUserGroup.users) upsertUser(writer, user)
            if (result.createUserGroup.group) putUserGroup(writer, result.createUserGroup.group)
          },
        ),
      )
      return confirmed()
    }

    case "updateUserGroup": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.UPDATE_USER_GROUP,
          {
            oneofKind: "updateUserGroup",
            updateUserGroup: {
              groupId: protocolId(inlineId(intent.groupId)),
              name: intent.name.trim(),
              ...(intent.description?.trim() ? { description: intent.description.trim() } : {}),
              userIds: intent.userIds.map((userId) => protocolId(userId)),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "updateUserGroup") return
            for (const user of result.updateUserGroup.users) upsertUser(writer, user)
            if (result.updateUserGroup.group) putUserGroup(writer, result.updateUserGroup.group)
          },
        ),
      )
      return confirmed()
    }

    case "deleteUserGroup": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_USER_GROUP,
          { oneofKind: "deleteUserGroup", deleteUserGroup: { groupId: protocolId(inlineId(intent.groupId)) } },
          (_result, writer) => {
            const ref = writer.ref(DbObjectKind.UserGroup, inlineId(intent.groupId))
            if (writer.get(ref)) writer.delete(ref)
          },
        ),
      )
      return confirmed()
    }

    case "leaveSpace":
    case "deleteSpace": {
      const spaceId = protocolId(intent.spaceId)
      await realtime.execute(
        new RpcActionTransaction(
          intent.kind === "leaveSpace" ? Method.LEAVE_SPACE : Method.DELETE_SPACE,
          intent.kind === "leaveSpace"
            ? { oneofKind: "leaveSpace", leaveSpace: { spaceId } }
            : { oneofKind: "deleteSpace", deleteSpace: { spaceId } },
          // The space and everything of it leave this device with the membership, as a
          // removal from the server does (`purgeSpace`: chats, dialogs, members, groups, sync state).
          (_result, writer) => purgeSpace(writer, intent.spaceId),
        ),
      )
      account.refreshCatalog?.()
      return confirmed()
    }

    case "updateChatInfo": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.UPDATE_CHAT_INFO,
          {
            oneofKind: "updateChatInfo",
            updateChatInfo: {
              chatId: protocolId(intent.chatId),
              ...(intent.title !== undefined ? { title: intent.title.trim() } : {}),
              ...(intent.emoji !== undefined ? { emoji: intent.emoji.trim() } : {}),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "updateChatInfo") throw new Error("invalid")
            if (result.updateChatInfo.chat) upsertChat(writer, result.updateChatInfo.chat)
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }

    case "deleteChat": {
      const peerId = inputPeerForChat(db, intent.chatId)
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_CHAT,
          { oneofKind: "deleteChat", deleteChat: { peerId } },
          (_result, writer) => {
            // The chat and its dialog go with it; the server's update says the same later.
            const dialog = dialogForChat(writer, intent.chatId)
            if (dialog) writer.delete(writer.ref(DbObjectKind.Dialog, dialog.id))
            if (chatOf(writer, intent.chatId)) writer.delete(writer.ref(DbObjectKind.Chat, intent.chatId))
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }

    case "clearChatHistory": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.CLEAR_CHAT_HISTORY,
          {
            oneofKind: "clearChatHistory",
            clearChatHistory: {
              target: { oneofKind: "peerId", peerId: inputPeerForChat(db, intent.chatId) },
              keepLastDays: intent.keepLastDays,
              deleteReplyThreads: intent.deleteReplyThreads === true,
            },
          },
          (result, writer) => {
            // The server's updates say what went: this chat's messages, and reply threads with them.
            if (result?.oneofKind !== "clearChatHistory") throw new Error("invalid")
            applyAnswer(writer, result.clearChatHistory.updates)
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }

    case "forwardMessages": {
      await realtime.execute(
        new ForwardMessagesTransaction({
          fromChatId: intent.chatId,
          fromPeerId: inputPeerForChat(db, intent.chatId),
          toPeerId: inputPeerForChat(db, intent.toChatId),
          messageIds: intent.messageIds,
          shareForwardHeader: true,
        }),
      )
      return confirmed({ created: { chatId: intent.toChatId } })
    }

    case "pinMessage": {
      await realtime.execute(
        pinMessage({
          peerId: inputPeerForChat(db, intent.chatId),
          messageId: intent.messageId,
          unpin: intent.unpin === true,
        }),
      )
      return confirmed()
    }

    case "removeLinkPreview": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_MESSAGE_ATTACHMENT,
          {
            oneofKind: "deleteMessageAttachment",
            deleteMessageAttachment: {
              peerId: inputPeerForChat(db, intent.chatId),
              messageId: BigInt(intent.messageId),
              attachmentId: BigInt(intent.attachmentId),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "deleteMessageAttachment") throw new Error("invalid")
            applyAnswer(writer, result.deleteMessageAttachment.updates)
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }

    case "translateMessages": {
      let translations: MessageTranslation[] = []
      await realtime.execute(
        new RpcQueryTransaction(
          Method.TRANSLATE_MESSAGES,
          {
            oneofKind: "translateMessages",
            translateMessages: {
              peerId: inputPeerForChat(db, intent.chatId),
              messageIds: intent.messageIds.map((id) => BigInt(id)),
              language: intent.language,
            },
          },
          (result) => {
            if (result?.oneofKind !== "translateMessages") throw new Error("invalid")
            translations = result.translateMessages.translations.map((translation) => ({
              messageId: toMessageId(translation.messageId),
              language: translation.language,
              text: translation.translation,
              entities: entitiesFromProtocol(translation.entities),
              rev: Number(translation.msgRev),
            }))
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed({ translations })
    }

    case "unreadActivity": {
      let messageIds: MessageID[] = []
      await realtime.execute(
        new RpcQueryTransaction(
          Method.GET_UNREAD_ACTIVITY,
          {
            oneofKind: "getUnreadActivity",
            getUnreadActivity: { peerId: inputPeerForChat(db, intent.chatId), reactions: intent.reactions === true, limit: 100 },
          },
          (result) => {
            if (result?.oneofKind !== "getUnreadActivity") throw new Error("invalid")
            messageIds = result.getUnreadActivity.messageIds.map((id) => toMessageId(id))
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed({ messageIds })
    }

    case "readActivity": {
      const all = intent.allMentions === true || intent.allReactions === true
      // "All" are those this device knows of, as on the Mac: one that comes in meanwhile stays unread.
      const newest = all ? db.get(db.ref(DbObjectKind.Chat, intent.chatId))?.lastMsgId : undefined
      await realtime.execute(
        new RpcActionTransaction(
          Method.READ_ACTIVITY,
          {
            oneofKind: "readActivity",
            readActivity: {
              peerId: inputPeerForChat(db, intent.chatId),
              messageIds: (intent.messageIds ?? []).map((id) => BigInt(id)),
              allMentions: intent.allMentions === true,
              allReactions: intent.allReactions === true,
              ...(isPositiveId(newest) ? { maxId: BigInt(newest) } : {}),
            },
          },
          undefined,
          { chatId: intent.chatId },
        ),
      )
      return confirmed()
    }
  }
}
