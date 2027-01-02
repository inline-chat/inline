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
 * carries a short readable `message`. There are two exceptions: a thread is
 * in the outbox, and made on the next connection when this one ends first,
 * and a forward or a pin waits for the connection (`waiting.ts`).
 */
import {
  AgentRuntimeStatus,
  AgentSessionControl,
  Method,
  PushNotificationProvider,
  RpcError_Code,
  type AgentAccess,
  type AgentSession,
  type InputPeer,
} from "@inline-chat/protocol/core"
import { ACTION_ANSWER_TIMEOUT_MS } from "@inline/core-protocol"
import type { BotCommandInfo, BotSummary, ChatTranscript, DeviceSession, Intent, IntentResult, MessageTranslation, TxId } from "@inline/core-protocol"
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
import type { AuthStore } from "../auth"
import type { Db } from "../database"
import { DbObjectKind } from "../database/models"
import { entitiesFromProtocol } from "../queries/rows"
import type { RealtimeClient } from "../realtime/realtime"
import type { CreateThreadInput } from "../realtime/realtime-service"
import { TransactionFailure } from "../realtime/transactions"
import { createSubthread } from "../realtime/transactions/create-subthread"
import { ForwardMessagesTransaction } from "../realtime/transactions/forward-messages"
import { GetChatTransaction } from "../realtime/transactions/get-chat"
import { upsertChat, upsertDialog, upsertSpace, upsertUser } from "../realtime/transactions/mappers"
import { pinMessage } from "../realtime/transactions/pin-message"
import { updateDialogOpen } from "../realtime/transactions/update-dialog-open"
import { applyAnswer } from "../realtime/updates"
import { deleteUserGroup, purgeSpace, putOwnUserGroup } from "../realtime/updates/membership"
import { actionAnswer } from "./action-answer"
import { AgentRefusal, type AgentSettingsStore } from "./agent-settings"
import { rejectionReason } from "./errors"
import { runFolderAction } from "./folder-actions"
import { dialogForChat, directChatWith, inputPeerForChat } from "./peers"
import { RpcActionTransaction, RpcQueryTransaction } from "./rpc-action"
import { sendOrKeep, type KeptWork } from "./waiting"

export type AccountActionIntent = Extract<
  Intent,
  {
    kind:
      | "createThread"
      | "openDirectChat"
      | "createReplyThread"
      | "updateProfile"
      | "setProfilePhoto"
      | "removeProfilePhoto"
      | "listSessions"
      | "botCommands"
      | "revokeSession"
      | "registerPush"
      | "unregisterPush"
      | "createSpace"
      | "joinSpaceByInvite"
      | "joinPublicSpace"
      | "spaceInviteLink"
      | "inviteToSpace"
      | "leaveSpace"
      | "updateChatInfo"
      | "deleteChat"
      | "clearChatHistory"
      | "setChatAutoDelete"
      | "forwardMessages"
      | "pinMessage"
      | "removeLinkPreview"
      | "excludeLinkPreviews"
      | "unreadActivity"
      | "translateMessages"
      | "chatTranscript"
      | "readActivity"
      | "setMemberRole"
      | "removeMember"
      | "setChatVisibility"
      | "moveThread"
      | "deleteSpace"
      | "createUserGroup"
      | "updateUserGroup"
      | "deleteUserGroup"
      | "createFolder"
      | "updateFolder"
      | "moveFolder"
      | "deleteFolder"
      | "listBots"
      | "createBot"
      | "revealBotToken"
      | "rotateBotToken"
      | "deleteBot"
      | "updateBot"
      | "stopAgent"
      | "setAgentSetting"
      | "setThreadAgent"
      | "setAgentOutput"
  }
>

export type AccountActionsAccount = {
  readonly userId: UserID
  readonly db: Db
  readonly auth: AuthStore
  readonly realtime: RealtimeClient
  readonly agentSettings?: AgentSettingsStore
  /** Fetch the chat catalog again (after joining or leaving a space). */
  refreshCatalog?(): void
  /** Upload a photo through the media core; resolves with its file unique ID. Absent without a media core. */
  uploadPhoto?(file: Blob, fileName: string, mimeType: string): Promise<string | undefined>
}

type Report = (result: IntentResult) => void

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
      // Of the many reasons with this code, the ones that are for the person
      // (`messages.createChat.ts`, `user.revokeSession.ts`).
      if (message === "session_too_new_check_email") return "Check your email. Open the link we sent you to sign out that device."
      if (message === "session_too_new") {
        return "Wait 24 hours after signing in, or use a device that's been signed in longer."
      }
      return message === "A thread with that name already exists" ? `${message}.` : undefined
    default:
      return undefined
  }
}

const failure = (tx: TxId, error: unknown): IntentResult => {
  if (error instanceof AgentRefusal) return { tx, status: "rejected", reason: "server", message: error.message }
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
    // The server answered and its result could not be applied: it may have happened.
    if (error.kind === "invalid") return { tx, status: "uncertain" }
  }
  return { tx, status: "rejected", reason: "server" }
}

const userPeer = (userId: UserID): InputPeer => ({
  type: { oneofKind: "user", user: { userId: protocolId(userId) } },
})

const chatOf = (db: Db, id: ChatID) => db.get(db.ref(DbObjectKind.Chat, id))

/**
 * Keep a chat the user just made, started or wrote in in the inbox, as the Mac's
 * `NewThreadAction` does (`updateDialogOpen(open: true)`). Best effort: the
 * chat exists either way.
 */
export const keepOpen = (account: AccountActionsAccount, chatId: ChatID) => {
  const dialog = dialogForChat(account.db, chatId)
  if (dialog?.open === true || dialog?.pinned === true) return
  // Durable, so it is not awaited here. The server may still have to make the thread: this waits until it has.
  void account.realtime
    .execute(updateDialogOpen({ peerId: inputPeerForChat(account.db, chatId), open: true }))
    .catch(() => {
      // The row still shows as the selected chat's temporary row.
    })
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

/** What the viewer may do with these bots, at most `MAX_BOTS_ASKED`; one that was deleted is left out. */
export const agentAccess = async (realtime: RealtimeClient, botUserIds: readonly UserID[]): Promise<AgentAccess[]> => {
  let access: AgentAccess[] = []
  await realtime.execute(
    new RpcQueryTransaction(
      Method.GET_AGENT_ACCESS,
      { oneofKind: "getAgentAccess", getAgentAccess: { botUserId: 0n, userId: 0n, botUserIds: botUserIds.map(BigInt) } },
      (result) => {
        if (result?.oneofKind !== "getAgentAccess") throw new Error("invalid")
        access = result.getAgentAccess.access
      },
    ),
  )
  return access
}

/** Read people the device has not met, by ID. */
export const readUsers = (realtime: RealtimeClient, userIds: readonly UserID[]) =>
  realtime.execute(
    new RpcQueryTransaction(Method.GET_USERS, { oneofKind: "getUsers", getUsers: { userIds: userIds.map(BigInt) } }, (result, db) => {
      if (result?.oneofKind !== "getUsers") throw new Error("invalid")
      for (const user of result.getUsers.users) upsertUser(db, user)
    }),
  )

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
  now: number,
  kept?: KeptWork,
): Promise<void> => {
  // A chat with this person that the device has opens at once, connected or not: only a new one asks the server.
  const known = intent.kind === "openDirectChat" ? directChatWith(account.db, intent.userId) : undefined
  if (known !== undefined) {
    keepOpen(account, known)
    report({ tx, status: "confirmed", created: { chatId: known } })
    return
  }
  if (intent.kind === "createThread" && (await openNewThread(account, tx, intent, report))) return
  if (intent.kind === "createReplyThread" && (await openReplyThread(account, tx, intent, report))) return
  if (intent.kind === "forwardMessages" || intent.kind === "pinMessage") return await sendWhenConnected(account, tx, intent, report, now, kept)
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

/** The outcome of something that was accepted. Stopped before the server answered, nobody knows. */
const failureAfterAccepted = (tx: TxId, error: unknown): IntentResult =>
  error instanceof TransactionFailure && error.kind === "stopped" ? { tx, status: "uncertain" } : failure(tx, error)

const sendWhenConnected = async (
  account: AccountActionsAccount,
  tx: TxId,
  intent: Extract<AccountActionIntent, { kind: "forwardMessages" | "pinMessage" }>,
  report: Report,
  now: number,
  kept: KeptWork | undefined,
): Promise<void> => {
  const { db } = account
  let accepted = false
  const onAccepted = () => {
    accepted = true
    report({ tx, status: "accepted" })
  }
  const transaction =
    intent.kind === "pinMessage"
      ? pinMessage({
          peerId: inputPeerForChat(db, intent.chatId),
          messageId: intent.messageId,
          unpin: intent.unpin === true,
          ...kept?.pins,
        }, kept !== undefined)
      : new ForwardMessagesTransaction({
          fromChatId: intent.chatId,
          fromPeerId: inputPeerForChat(db, intent.chatId),
          toPeerId: inputPeerForChat(db, intent.toChatId),
          messageIds: intent.messageIds,
          shareForwardHeader: true,
        })
  try {
    await sendOrKeep(account, transaction, { tx, intent, now, kept, onAccepted })
    report({ tx, status: "confirmed" })
  } catch (error) {
    report(accepted ? failureAfterAccepted(tx, error) : { tx, status: "rejected", reason: rejectionReason(error) })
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
    // Stopped: it is still to be made, and goes out at the next start.
    report(failureAfterAccepted(tx, error))
  }
  return true
}

const newThread = (account: AccountActionsAccount, intent: Extract<AccountActionIntent, { kind: "createThread" }>): CreateThreadInput => {
  const isPublic = intent.spaceId !== undefined && (intent.isPublic ?? true)
  return {
    title: intent.title,
    placeholderTitle: intent.placeholderTitle,
    ...(intent.emoji?.trim() ? { emoji: intent.emoji.trim() } : {}),
    isPublic,
    ...(intent.spaceId !== undefined ? { spaceId: intent.spaceId } : {}),
    // Home and private threads list their people, the creator included; public space threads list none.
    participants: isPublic ? [] : [...new Set([account.userId, ...(intent.participantIds ?? [])])],
  }
}

/** The same for a new thread. */
const openNewThread = async (
  account: AccountActionsAccount,
  tx: TxId,
  intent: Extract<AccountActionIntent, { kind: "createThread" }>,
  report: Report,
): Promise<boolean> => {
  const chatId = await account.realtime.newThread(newThread(account, intent))
  if (chatId === undefined) return false
  keepOpen(account, chatId)
  report({ tx, status: "accepted", created: { chatId } })
  try {
    await account.realtime.threadMade(chatId)
    report({ tx, status: "confirmed", created: { chatId } })
  } catch (error) {
    report(failure(tx, error))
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
  intent: Exclude<AccountActionIntent, { kind: "forwardMessages" | "pinMessage" }>,
): Promise<IntentResult> => {
  const { realtime, db } = account
  const confirmed = (extra: Partial<IntentResult> = {}): IntentResult => ({ tx, status: "confirmed", ...extra })

  switch (intent.kind) {
    case "createThread": {
      const created = await realtime.createThread(newThread(account, intent))
      keepOpen(account, created)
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

    case "setAgentSetting": {
      const answer = await account.agentSettings?.set(intent.chatId, intent.botUserId, intent.itemId, intent.value)
      return confirmed(answer ? { answer } : {})
    }
    case "setThreadAgent":
      await account.agentSettings?.setThread(intent.chatId, intent.agent)
      return confirmed()
    case "setAgentOutput":
      await account.agentSettings?.setOutput(intent.botUserId, intent.mode, intent.chatId)
      return confirmed()

    case "revokeSession": {
      await realtime.execute(
        new RpcActionTransaction(Method.REVOKE_SESSION, {
          oneofKind: "revokeSession",
          revokeSession: { sessionId: BigInt(intent.sessionId) },
        }),
      )
      return confirmed()
    }
    case "registerPush": {
      const webPush = { endpoint: intent.endpoint, p256Dh: intent.p256dh, auth: intent.auth }
      await realtime.execute(
        new RpcActionTransaction(Method.REGISTER_DEVICE, {
          oneofKind: "registerDevice",
          registerDevice: {
            applePushToken: "",
            notificationMethod: { provider: PushNotificationProvider.WEB_PUSH, method: { oneofKind: "webPush", webPush } },
          },
        }),
      )
      return confirmed()
    }
    case "unregisterPush":
      await realtime.execute(new RpcActionTransaction(Method.UNREGISTER_DEVICE, { oneofKind: "unregisterDevice", unregisterDevice: {} }))
      return confirmed()

    case "setProfilePhoto":
    case "removeProfilePhoto": {
      const fileUniqueId =
        intent.kind === "removeProfilePhoto" ? "" : await account.uploadPhoto?.(intent.file, intent.fileName, intent.mimeType)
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
            if (result.createUserGroup.group) putOwnUserGroup(writer, result.createUserGroup.group)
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
            if (result.updateUserGroup.group) putOwnUserGroup(writer, result.updateUserGroup.group)
          },
        ),
      )
      return confirmed()
    }

    case "createFolder":
    case "updateFolder":
    case "moveFolder":
    case "deleteFolder":
      return (await runFolderAction(account, intent)) ? confirmed() : { tx, status: "rejected", reason: "invalid" }

    case "deleteUserGroup": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_USER_GROUP,
          { oneofKind: "deleteUserGroup", deleteUserGroup: { groupId: protocolId(inlineId(intent.groupId)) } },
          (_result, writer) => {
            deleteUserGroup(writer, inlineId(intent.groupId))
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

    case "setChatAutoDelete": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.SET_CHAT_AUTO_DELETE,
          { oneofKind: "setChatAutoDelete", setChatAutoDelete: { peerId: inputPeerForChat(db, intent.chatId), period: intent.period } },
          (result, writer) => {
            // The period, and the messages that went with it.
            if (result?.oneofKind !== "setChatAutoDelete") throw new Error("invalid")
            applyAnswer(writer, result.setChatAutoDelete.updates)
          },
          { chatId: intent.chatId },
        ),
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

    case "excludeLinkPreviews": {
      await realtime.execute(
        new RpcActionTransaction(
          Method.ADD_SPACE_URL_PREVIEW_EXCLUSION,
          {
            oneofKind: "addSpaceUrlPreviewExclusion",
            addSpaceUrlPreviewExclusion: {
              spaceId: BigInt(intent.spaceId),
              host: intent.host,
              peerId: inputPeerForChat(db, intent.chatId),
              messageId: BigInt(intent.messageId),
            },
          },
          (result, writer) => {
            if (result?.oneofKind !== "addSpaceUrlPreviewExclusion") throw new Error("invalid")
            applyAnswer(writer, result.addSpaceUrlPreviewExclusion.updates)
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

    case "chatTranscript": {
      let transcript: ChatTranscript | undefined
      await realtime.execute(
        new RpcQueryTransaction(
          Method.GET_CHAT_TRANSCRIPT,
          { oneofKind: "getChatTranscript", getChatTranscript: { peerId: inputPeerForChat(db, intent.chatId) } },
          (result) => {
            if (result?.oneofKind !== "getChatTranscript") throw new Error("invalid")
            const { markdown, messageCount, hasMore } = result.getChatTranscript
            transcript = { markdown, messageCount, hasMore }
          },
          { chatId: intent.chatId },
        ),
      )
      return confirmed(transcript ? { transcript } : {})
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
              ...(newest !== undefined && BigInt(newest) > 0n ? { maxId: BigInt(newest) } : {}),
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
