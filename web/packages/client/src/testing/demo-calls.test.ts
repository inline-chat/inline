import {
  AgentOutputMode,
  AgentSessionControl,
  GetChatHistoryMode,
  GetChatsInput,
  Member_Role,
  Method,
  RpcError_Code,
  SearchMessagesFilter,
  UpdateBucket,
  UpdateComposeAction_ComposeAction,
  UploadKind,
  UserSettings,
  type RpcCall,
  type RpcResult,
  type Update,
} from "@inline-chat/protocol/core"
import { describe, expect, it } from "vitest"
import { sha256 } from "../media/bytes"
import { createDemoAccount } from "./demo-account"
import { AGENT_AT_WORK } from "./demo-agent-turn"
import { demoPng } from "./demo-bytes"
import { isDemoPersistedState } from "./demo-persisted-state"
import { DemoServerModel } from "./demo-server-model"
import { chatInputPeer } from "./server-model"

/** The calls the demo answers, with the server's rules; what they did outlives a reload. */

const ANCHOR = 1_800_000_000

type Input = RpcCall["input"]
type Kind = NonNullable<RpcResult["result"]["oneofKind"]>
type Answer<K extends Kind> = Extract<RpcResult["result"], { oneofKind: K }>[K & keyof Extract<RpcResult["result"], { oneofKind: K }>]

const setup = (saved?: unknown) => {
  const account = createDemoAccount({ seed: 5, scale: "team", anchor: ANCHOR })
  let now = ANCHOR + 1
  const server = new DemoServerModel(account, { now: () => now++ })
  for (const plan of account.chats) server.installChat(plan)
  if (saved != null) {
    const read = JSON.parse(JSON.stringify(saved)) as unknown
    if (!isDemoPersistedState(read)) throw new Error("the saved state does not pass its own check")
    server.restore(read)
  }
  const here: Update[] = []
  const elsewhere: Update[] = []
  const session = server.connect((push) => here.push(...push.updates))
  server.connect((push) => elsewhere.push(...push.updates))
  const call = (input: Input) => server.handleRpc(session.id, Method.UNSPECIFIED, input)
  const ask = <K extends Kind>(input: Extract<Input, { oneofKind: K }>): Answer<K> => {
    const kind = (input as { oneofKind: K }).oneofKind
    const outcome = call(input)
    if (!("result" in outcome)) throw new Error(`${kind}: ${outcome.error.message}`)
    return (outcome.result as Record<string, unknown>)[kind] as Answer<K>
  }
  const refusal = (input: Input) => {
    const outcome = call(input)
    return "error" in outcome ? outcome.error.code : undefined
  }
  const chat = (title: string) => account.chats.find((plan) => plan.title === title)!.id
  const kinds = (updates: Update[]) => updates.map((update) => update.update.oneofKind)
  const reload = () => setup(server.persistedState())
  /** An uploaded photo's file ID. */
  const upload = () => {
    const bytes = demoPng(3, 40, 40)
    const { uploadId } = ask({
      oneofKind: "createUpload",
      createUpload: {
        clientUploadId: new Uint8Array(16).fill(7),
        sha256: sha256(bytes),
        byteCount: BigInt(bytes.length),
        fileName: "me.png",
        mimeType: "image/png",
        kind: UploadKind.PHOTO,
        metadata: { oneofKind: undefined },
      },
    })
    ask({ oneofKind: "saveUploadPart", saveUploadPart: { uploadId, partIndex: 0, data: bytes } })
    const { state } = ask({ oneofKind: "finishUpload", finishUpload: { uploadId } })
    if (state.oneofKind !== "complete") throw new Error("the upload did not finish")
    return { uploadId, fileUniqueId: state.complete.fileUniqueId }
  }
  return { account, server, here, elsewhere, call, ask, refusal, chat, kinds, reload, upload }
}

type World = ReturnType<typeof setup>

const NORTHWIND = 100n
const HARBOUR = 101n
const SELF = 1n
const AVA = 2n
const NOAH = 3n
const MIA = 4n
const THEO = 5n
const SAM = 10n
const AGENT = 9_000n

/** One ordinary use of each. */
const CALLS: Record<string, (world: World) => Input> = {
  ADD_CHAT_PARTICIPANT: ({ chat }) => ({ oneofKind: "addChatParticipant", addChatParticipant: { chatId: chat("Onboarding flow"), userId: AVA } }),
  ADD_REACTION: ({ chat }) => ({ oneofKind: "addReaction", addReaction: { peerId: chatInputPeer(chat("Launch week")), messageId: 250n, emoji: "👍" } }),
  ADD_SPACE_URL_PREVIEW_EXCLUSION: ({ chat }) => ({
    oneofKind: "addSpaceUrlPreviewExclusion",
    addSpaceUrlPreviewExclusion: { spaceId: NORTHWIND, host: "example.com", peerId: chatInputPeer(chat("Launch week")), messageId: 241n },
  }),
  CANCEL_UPLOAD: ({ upload }) => ({ oneofKind: "cancelUpload", cancelUpload: { uploadId: upload().uploadId } }),
  CHANGE_USERNAME: () => ({ oneofKind: "changeUsername", changeUsername: { username: "somebody" } }),
  CLEAR_CHAT_HISTORY: ({ chat }) => ({ oneofKind: "clearChatHistory", clearChatHistory: { target: { oneofKind: "peerId", peerId: chatInputPeer(chat("Launch week")) }, keepLastDays: 0, deleteReplyThreads: false } }),
  CONTROL_AGENT_SESSION: () => ({ oneofKind: "controlAgentSession", controlAgentSession: { agentSessionId: AGENT_AT_WORK, op: AgentSessionControl.STOP } }),
  CREATE_BOT: () => ({ oneofKind: "createBot", createBot: { name: "Rota", username: "rota_bot" } }),
  CREATE_CHAT: () => ({ oneofKind: "createChat", createChat: { title: "New", isPublic: false, participants: [] } }),
  CREATE_SPACE: () => ({ oneofKind: "createSpace", createSpace: { name: "Allotment" } }),
  CREATE_SUBTHREAD: ({ chat }) => ({ oneofKind: "createSubthread", createSubthread: { parentChatId: chat("Launch week"), parentMessageId: 250n, participants: [] } }),
  CREATE_UPLOAD: () => ({
    oneofKind: "createUpload",
    createUpload: { clientUploadId: new Uint8Array(16), sha256: new Uint8Array(32), byteCount: 1n, fileName: "a.png", mimeType: "image/png", kind: UploadKind.PHOTO, metadata: { oneofKind: undefined } },
  }),
  CREATE_USER_GROUP: () => ({ oneofKind: "createUserGroup", createUserGroup: { spaceId: NORTHWIND, name: "Writers", userIds: [AVA] } }),
  DELETE_BOT: () => ({ oneofKind: "deleteBot", deleteBot: { botUserId: AGENT } }),
  DELETE_CHAT: ({ chat }) => ({ oneofKind: "deleteChat", deleteChat: { peerId: chatInputPeer(chat("Old website")) } }),
  DELETE_MEMBER: () => ({ oneofKind: "deleteMember", deleteMember: { spaceId: NORTHWIND, userId: THEO, blockJoin: false } }),
  DELETE_MESSAGE_ATTACHMENT: ({ account, chat }) => {
    // The account's own link, the line before the last.
    const id = chat("Onboarding flow")
    const messageId = BigInt(account.chats.find((plan) => plan.id === id)!.count) - 1n
    return { oneofKind: "deleteMessageAttachment", deleteMessageAttachment: { peerId: chatInputPeer(id), messageId, attachmentId: id * 10_000n + messageId } }
  },
  DELETE_MESSAGES: ({ chat }) => ({ oneofKind: "deleteMessages", deleteMessages: { peerId: chatInputPeer(chat("Launch week")), messageIds: [250n] } }),
  DELETE_REACTION: ({ chat }) => ({ oneofKind: "deleteReaction", deleteReaction: { peerId: chatInputPeer(chat("Launch week")), messageId: 250n, emoji: "👍" } }),
  DELETE_SPACE: () => ({ oneofKind: "deleteSpace", deleteSpace: { spaceId: NORTHWIND } }),
  DELETE_USER_GROUP: () => ({ oneofKind: "deleteUserGroup", deleteUserGroup: { groupId: 2n } }),
  EDIT_MESSAGE: ({ chat, ask }) => {
    const peerId = chatInputPeer(chat("Launch week"))
    ask({ oneofKind: "sendMessage", sendMessage: { peerId, message: "First", randomId: 9n } })
    const [message] = ask({ oneofKind: "getChatHistory", getChatHistory: { peerId, limit: 1, mode: GetChatHistoryMode.HISTORY_MODE_LATEST } }).messages
    return { oneofKind: "editMessage", editMessage: { peerId, messageId: message!.id, text: "Second" } }
  },
  FINISH_UPLOAD: ({ upload }) => ({ oneofKind: "finishUpload", finishUpload: { uploadId: upload().uploadId } }),
  FORWARD_MESSAGES: ({ chat }) => ({ oneofKind: "forwardMessages", forwardMessages: { fromPeerId: chatInputPeer(chat("Launch week")), toPeerId: chatInputPeer(chat("Lunch")), messageIds: [250n] } }),
  GET_AGENT_ACCESS: () => ({ oneofKind: "getAgentAccess", getAgentAccess: { botUserId: 0n, userId: 0n, botUserIds: [AGENT] } }),
  GET_AGENT_RUNTIME: () => ({ oneofKind: "getAgentRuntime", getAgentRuntime: { botUserId: AGENT } }),
  GET_AGENT_PARTICIPATIONS: ({ chat }) => ({ oneofKind: "getAgentParticipations", getAgentParticipations: { peerId: chatInputPeer(chat("Release notes 2.4")) } }),
  GET_AGENT_SESSION: ({ chat }) => ({ oneofKind: "getAgentSession", getAgentSession: { peerId: chatInputPeer(chat("Release notes 2.4")), botUserId: AGENT } }),
  GET_AGENT_SETTINGS: () => ({ oneofKind: "getAgentSettings", getAgentSettings: { botUserId: AGENT } }),
  GET_AGENT_SESSION_STATES: ({ chat }) => ({ oneofKind: "getAgentSessionStates", getAgentSessionStates: { peerId: chatInputPeer(chat("Checkout is slow in Safari")) } }),
  GET_BOT_CONFIGURATION_CATALOG: () => ({ oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: AGENT } }),
  GET_CHAT: ({ chat }) => ({ oneofKind: "getChat", getChat: { peerId: chatInputPeer(chat("Lunch")), includeRecentMessages: false } }),
  GET_CHAT_TRANSCRIPT: ({ chat }) => ({ oneofKind: "getChatTranscript", getChatTranscript: { peerId: chatInputPeer(chat("Lunch")) } }),
  GET_CHATS: () => ({ oneofKind: "getChats", getChats: GetChatsInput.create({}) }),
  GET_CHAT_HISTORY: ({ chat }) => ({ oneofKind: "getChatHistory", getChatHistory: { peerId: chatInputPeer(chat("Lunch")), mode: GetChatHistoryMode.HISTORY_MODE_LATEST } }),
  GET_CHAT_PARTICIPANTS: ({ chat }) => ({ oneofKind: "getChatParticipants", getChatParticipants: { chatId: chat("Lunch") } }),
  GET_FILE_PART: ({ upload }) => ({ oneofKind: "getFilePart", getFilePart: { fileUniqueId: upload().fileUniqueId, offset: 0n, limit: 10 } }),
  GET_ME: () => ({ oneofKind: "getMe", getMe: {} }),
  GET_MESSAGES: ({ chat }) => ({ oneofKind: "getMessages", getMessages: { peerId: chatInputPeer(chat("Lunch")), messageIds: [1n] } }),
  GET_PEER_BOTS: ({ chat }) => ({ oneofKind: "getPeerBots", getPeerBots: { peerId: chatInputPeer(chat("Release notes 2.4")) } }),
  GET_PEER_BOT_COMMANDS: ({ chat }) => ({ oneofKind: "getPeerBotCommands", getPeerBotCommands: { peerId: chatInputPeer(chat("Release notes 2.4")) } }),
  GET_SESSIONS: () => ({ oneofKind: "getSessions", getSessions: {} }),
  GET_SPACE: () => ({ oneofKind: "getSpace", getSpace: { spaceId: NORTHWIND } }),
  GET_SPACES: () => ({ oneofKind: "getSpaces", getSpaces: {} }),
  GET_SPACE_INVITE_LINK: () => ({ oneofKind: "getSpaceInviteLink", getSpaceInviteLink: { spaceId: NORTHWIND } }),
  GET_SPACE_MEMBERS: () => ({ oneofKind: "getSpaceMembers", getSpaceMembers: { spaceId: NORTHWIND } }),
  GET_COMMON_CHATS: () => ({ oneofKind: "getCommonChats", getCommonChats: { userId: MIA } }),
  GET_THREAD_SUBTHREADS: ({ chat }) => ({ oneofKind: "getThreadSubthreads", getThreadSubthreads: { chatId: chat("Launch week") } }),
  GET_UNREAD_ACTIVITY: ({ chat }) => ({ oneofKind: "getUnreadActivity", getUnreadActivity: { peerId: chatInputPeer(chat("Lunch")), reactions: false } }),
  GET_UPDATES: () => ({ oneofKind: "getUpdates", getUpdates: { bucket: UpdateBucket.create({ type: { oneofKind: "user", user: {} } }), startSeq: 0n, seqEnd: 0n, totalLimit: 10, limit: 10 } }),
  GET_UPDATES_STATE: () => ({ oneofKind: "getUpdatesState", getUpdatesState: { date: BigInt(ANCHOR) } }),
  GET_UPLOAD_STATE: ({ upload }) => ({ oneofKind: "getUploadState", getUploadState: { uploadId: upload().uploadId } }),
  GET_USER_GROUPS: () => ({ oneofKind: "getUserGroups", getUserGroups: { spaceId: NORTHWIND } }),
  GET_USER_SETTINGS: () => ({ oneofKind: "getUserSettings", getUserSettings: {} }),
  INVITE_TO_SPACE: () => ({ oneofKind: "inviteToSpace", inviteToSpace: { spaceId: NORTHWIND, via: { oneofKind: "email", email: "new@example.com" } } }),
  INVOKE_BOT_CHAT_SETTINGS_ITEM: ({ chat }) => ({
    oneofKind: "invokeBotChatSettingsItem",
    invokeBotChatSettingsItem: {
      peerId: chatInputPeer(chat("Release notes 2.4")),
      botUserId: AGENT,
      version: 1,
      documentRevision: "1",
      itemId: "agent.model",
      value: { value: { oneofKind: "stringValue", stringValue: "haiku" } },
    },
  }),
  INVOKE_MESSAGE_ACTION: ({ chat, server }) => {
    const chatId = chat("Checkout is slow in Safari")
    const messages = server.lazy(chatId)!
    const messageId = messages.idsBefore(undefined, 20).find((id) => server.encodeDemoMessage(messages.peek(id)!).actions)!
    const [row] = server.encodeDemoMessage(messages.peek(messageId)!).actions!.rows
    return { oneofKind: "invokeMessageAction", invokeMessageAction: { peerId: chatInputPeer(chatId), messageId, actionId: row!.actions.find((entry) => entry.action.oneofKind === "callback")!.actionId } }
  },
  JOIN_PUBLIC_SPACE: () => ({ oneofKind: "joinPublicSpace", joinPublicSpace: { handle: "supperclub" } }),
  JOIN_SPACE_BY_INVITE_TOKEN: () => ({ oneofKind: "joinSpaceByInviteToken", joinSpaceByInviteToken: { token: "supper-club" } }),
  LEAVE_SPACE: () => ({ oneofKind: "leaveSpace", leaveSpace: { spaceId: HARBOUR } }),
  LIST_BOTS: () => ({ oneofKind: "listBots", listBots: {} }),
  LOG_OUT: () => ({ oneofKind: "logOut", logOut: {} }),
  MARK_AS_UNREAD: ({ chat }) => ({ oneofKind: "markAsUnread", markAsUnread: { peerId: chatInputPeer(chat("Lunch")) } }),
  MOVE_THREAD: ({ chat }) => ({ oneofKind: "moveThread", moveThread: { chatId: chat("Onboarding flow") } }),
  PIN_MESSAGE: ({ chat }) => ({ oneofKind: "pinMessage", pinMessage: { peerId: chatInputPeer(chat("Lunch")), messageId: 1n, unpin: false } }),
  READ_ACTIVITY: ({ chat }) => ({ oneofKind: "readActivity", readActivity: { peerId: chatInputPeer(chat("Lunch")), messageIds: [], allMentions: true, allReactions: false } }),
  READ_MESSAGES: ({ chat }) => ({ oneofKind: "readMessages", readMessages: { peerId: chatInputPeer(chat("Lunch")) } }),
  REMOVE_CHAT_PARTICIPANT: ({ chat }) => ({ oneofKind: "removeChatParticipant", removeChatParticipant: { chatId: chat("Onboarding flow"), userId: THEO } }),
  REQUEST_BOT_CHAT_SETTINGS: ({ chat }) => ({ oneofKind: "requestBotChatSettings", requestBotChatSettings: { peerId: chatInputPeer(chat("Release notes 2.4")), botUserId: AGENT, version: 1 } }),
  RESERVE_CHAT_IDS: () => ({ oneofKind: "reserveChatIds", reserveChatIds: { count: 2 } }),
  REVEAL_BOT_TOKEN: () => ({ oneofKind: "revealBotToken", revealBotToken: { botUserId: AGENT } }),
  REVOKE_SESSION: () => ({ oneofKind: "revokeSession", revokeSession: { sessionId: 4n } }),
  ROTATE_BOT_TOKEN: () => ({ oneofKind: "rotateBotToken", rotateBotToken: { botUserId: AGENT } }),
  SAVE_UPLOAD_PART: ({ ask }) => {
    const { uploadId } = ask(CALLS.CREATE_UPLOAD!({} as World) as Extract<Input, { oneofKind: "createUpload" }>)
    return { oneofKind: "saveUploadPart", saveUploadPart: { uploadId, partIndex: 0, data: new Uint8Array(1) } }
  },
  SEARCH_MESSAGES: ({ chat }) => ({ oneofKind: "searchMessages", searchMessages: { peerId: chatInputPeer(chat("Lunch")), queries: ["noodle"], filter: SearchMessagesFilter.FILTER_UNSPECIFIED } }),
  SEARCH_MESSAGES_GLOBAL: () => ({ oneofKind: "searchMessagesGlobal", searchMessagesGlobal: { query: "noodle" } }),
  SEARCH_USERS: () => ({ oneofKind: "searchUsers", searchUsers: { query: "ava" } }),
  SEND_COMPOSE_ACTION: ({ chat }) => ({ oneofKind: "sendComposeAction", sendComposeAction: { peerId: chatInputPeer(chat("Lunch")), action: UpdateComposeAction_ComposeAction.TYPING } }),
  SEND_MESSAGE: ({ chat }) => ({ oneofKind: "sendMessage", sendMessage: { peerId: chatInputPeer(chat("Lunch")), message: "Hi", randomId: 4n } }),
  SET_AGENT_PARTICIPATION: ({ chat }) => ({ oneofKind: "setAgentParticipation", setAgentParticipation: { peerId: chatInputPeer(chat("Release notes 2.4")), botUserId: AGENT, mode: 0, outputMode: AgentOutputMode.FRIENDLY } }),
  SET_CHAT_AUTO_DELETE: ({ chat }) => ({ oneofKind: "setChatAutoDelete", setChatAutoDelete: { peerId: chatInputPeer(chat("Launch week")), period: 604_800 } }),
  SET_PROFILE_PHOTO: ({ upload }) => ({ oneofKind: "setProfilePhoto", setProfilePhoto: { fileUniqueId: upload().fileUniqueId } }),
  SET_SPACE_INVITE_LINK_ENABLED: () => ({ oneofKind: "setSpaceInviteLinkEnabled", setSpaceInviteLinkEnabled: { spaceId: NORTHWIND, enabled: true } }),
  SHOW_IN_CHAT_LIST: ({ chat }) => ({ oneofKind: "showInChatList", showInChatList: { peerId: chatInputPeer(chat("Pricing page copy")) } }),
  TRANSLATE_MESSAGES: ({ chat }) => ({ oneofKind: "translateMessages", translateMessages: { peerId: chatInputPeer(chat("Lunch")), messageIds: [1n], language: "nl" } }),
  UPDATE_AGENT_SETTINGS: () => ({ oneofKind: "updateAgentSettings", updateAgentSettings: { botUserId: AGENT, defaultOutputMode: AgentOutputMode.FRIENDLY } }),
  UPDATE_BOT_PROFILE: () => ({ oneofKind: "updateBotProfile", updateBotProfile: { botUserId: AGENT, name: "Helper" } }),
  UPDATE_CHAT_INFO: ({ chat }) => ({ oneofKind: "updateChatInfo", updateChatInfo: { chatId: chat("Lunch"), title: "Dinner" } }),
  UPDATE_CHAT_VISIBILITY: ({ chat }) => ({ oneofKind: "updateChatVisibility", updateChatVisibility: { chatId: chat("Launch week"), isPublic: false, participants: [{ userId: AVA }] } }),
  UPDATE_DIALOG_ARCHIVED: ({ chat }) => ({ oneofKind: "updateDialogArchived", updateDialogArchived: { peerId: chatInputPeer(chat("Lunch")), archived: true } }),
  UPDATE_DIALOG_FOLLOW_MODE: ({ chat }) => ({ oneofKind: "updateDialogFollowMode", updateDialogFollowMode: { peerId: chatInputPeer(chat("Lunch")) } }),
  UPDATE_DIALOG_NOTIFICATION_SETTINGS: ({ chat }) => ({ oneofKind: "updateDialogNotificationSettings", updateDialogNotificationSettings: { peerId: chatInputPeer(chat("Lunch")) } }),
  UPDATE_DIALOG_OPEN: ({ chat }) => ({ oneofKind: "updateDialogOpen", updateDialogOpen: { peerId: chatInputPeer(chat("Lunch")), open: false } }),
  UPDATE_DIALOG_ORDER: ({ chat }) => ({ oneofKind: "updateDialogOrder", updateDialogOrder: { peerId: chatInputPeer(chat("Lunch")), order: "a" } }),
  UPDATE_DIALOG_TRANSLATION: ({ chat }) => ({ oneofKind: "updateDialogTranslation", updateDialogTranslation: { peerId: chatInputPeer(chat("Lunch")), enabled: true, importLegacyEnabled: false } }),
  UPDATE_MEMBER_ACCESS: () => ({ oneofKind: "updateMemberAccess", updateMemberAccess: { spaceId: NORTHWIND, userId: NOAH, role: { role: { oneofKind: "admin", admin: {} } } } }),
  UPDATE_PROFILE: () => ({ oneofKind: "updateProfile", updateProfile: { bio: "Here since the start" } }),
  UPDATE_USER_GROUP: () => ({ oneofKind: "updateUserGroup", updateUserGroup: { groupId: 1n, name: "Design", userIds: [MIA, THEO, AVA] } }),
  UPDATE_USER_SETTINGS: () => ({ oneofKind: "updateUserSettings", updateUserSettings: { userSettings: UserSettings.create({}) } }),
}

describe("the calls the client sends", () => {
  it.each(Object.keys(CALLS))("%s is answered", (method) => {
    const world = setup()
    const input = CALLS[method]!(world)
    const outcome = world.call(input)
    expect("error" in outcome ? outcome.error : outcome.result.oneofKind).toBe(input.oneofKind)
    // What it changed can be written down and read back.
    world.reload()
  })
})

describe("the account's own pages", () => {
  it("changes the name, username, bio and photo, tells the other device, and keeps them", () => {
    const world = setup()
    const { ask, refusal, elsewhere, kinds } = world
    expect(refusal({ oneofKind: "updateProfile", updateProfile: { firstName: " " } })).toBe(RpcError_Code.FIRST_NAME_INVALID)
    expect(refusal({ oneofKind: "changeUsername", changeUsername: { username: "Ava" } })).toBe(RpcError_Code.USERNAME_TAKEN)
    expect(refusal({ oneofKind: "changeUsername", changeUsername: { username: "supperclub" } })).toBe(RpcError_Code.USERNAME_TAKEN)
    expect(refusal({ oneofKind: "changeUsername", changeUsername: { username: "x" } })).toBe(RpcError_Code.USERNAME_INVALID)
    expect(ask({ oneofKind: "updateProfile", updateProfile: {} }).updates).toEqual([])
    expect(elsewhere).toEqual([])
    ask({ oneofKind: "updateProfile", updateProfile: { firstName: "Robin", lastName: "", bio: "Writes things down" } })
    const { user, updates } = ask({ oneofKind: "changeUsername", changeUsername: { username: "@robin.w" } })
    expect(user).toMatchObject({ firstName: "Robin", username: "robin_w", bio: "Writes things down" })
    expect(user?.lastName).toBeUndefined()
    expect(kinds(updates)).toEqual(["updatedUser"])
    expect(updates[0]!.seq).toBe(world.server.bucketSeq("user"))
    const photo = ask({ oneofKind: "setProfilePhoto", setProfilePhoto: { fileUniqueId: world.upload().fileUniqueId } }).user?.profilePhoto
    expect(photo?.cdnUrl).toMatch(/^data:image\/png;base64,/)
    expect(refusal({ oneofKind: "setProfilePhoto", setProfilePhoto: { fileUniqueId: "somebody-elses" } })).toBe(RpcError_Code.BAD_REQUEST)
    expect(kinds(elsewhere)).toEqual(["updatedUser", "updatedUser", "updatedUser"])
    const me = world.reload().ask({ oneofKind: "getMe", getMe: {} }).user
    expect(me).toMatchObject({ firstName: "Robin", username: "robin_w", profilePhoto: { cdnUrl: photo!.cdnUrl } })
    expect(ask({ oneofKind: "setProfilePhoto", setProfilePhoto: { fileUniqueId: "" } }).user?.profilePhoto).toBeUndefined()
  })

  it("lists the devices, the one in use first, and signs out another for good", () => {
    const world = setup()
    const { ask, refusal } = world
    const list = (from: World) => from.ask({ oneofKind: "getSessions", getSessions: {} }).sessions
    const [current, other] = list(world)
    expect(current?.current).toBe(true)
    expect(other).toMatchObject({ current: false, active: true })
    expect(refusal({ oneofKind: "revokeSession", revokeSession: { sessionId: current!.id } })).toBe(RpcError_Code.BAD_REQUEST)
    expect(ask({ oneofKind: "revokeSession", revokeSession: { sessionId: other!.id } })).toEqual({ revoked: true, alreadyRevoked: false })
    expect(list(world).some((session) => session.id === other!.id)).toBe(false)
    expect(list(world.reload()).some((session) => session.id === other!.id)).toBe(false)
  })

  it("makes a bot whose direct message is on top everywhere, changes and deletes it", () => {
    const world = setup()
    const { ask, refusal, here, elsewhere, kinds } = world
    const names = (from: World) => from.ask({ oneofKind: "listBots", listBots: {} }).bots.map((bot) => bot.firstName)
    expect(names(world)).toEqual(["Agent"])
    expect(refusal({ oneofKind: "createBot", createBot: { name: "Rota", username: "rota" } })).toBe(RpcError_Code.BAD_REQUEST)
    const { bot, token } = ask({ oneofKind: "createBot", createBot: { name: "Rota", username: "rota_bot" } })
    expect(bot).toMatchObject({ firstName: "Rota", username: "rota_bot", bot: true })
    for (const pushed of [here, elsewhere]) expect(kinds(pushed)).toEqual(["chatOpen"])
    const open = here[0]!.update
    if (open.oneofKind !== "chatOpen") throw new Error("not opened")
    expect(open.chatOpen.dialog?.peer).toEqual({ type: { oneofKind: "user", user: { userId: bot!.id } } })
    const orders = ask({ oneofKind: "getChats", getChats: GetChatsInput.create({}) }).dialogs.flatMap((dialog) => dialog.order ?? [])
    expect(open.chatOpen.dialog?.order).toBe(orders.sort()[0])
    expect(ask({ oneofKind: "revealBotToken", revealBotToken: { botUserId: bot!.id } }).token).toBe(token)
    const next = ask({ oneofKind: "rotateBotToken", rotateBotToken: { botUserId: bot!.id } }).token
    expect(next).not.toBe(token)
    expect(refusal({ oneofKind: "revealBotToken", revealBotToken: { botUserId: AVA } })).toBe(RpcError_Code.USER_ID_INVALID)
    expect(refusal({ oneofKind: "updateBotProfile", updateBotProfile: { botUserId: bot!.id, username: "rota" } })).toBe(RpcError_Code.USERNAME_INVALID)
    ask({ oneofKind: "updateBotProfile", updateBotProfile: { botUserId: bot!.id, name: "Shifts" } })
    const later = world.reload()
    expect(names(later)).toEqual(["Agent", "Shifts"])
    expect(later.ask({ oneofKind: "revealBotToken", revealBotToken: { botUserId: bot!.id } }).token).toBe(next)
    later.ask({ oneofKind: "deleteBot", deleteBot: { botUserId: bot!.id } })
    expect(names(later)).toEqual(["Agent"])
    expect(names(later.reload())).toEqual(["Agent"])
  })

  it("offers the agent's commands where the agent is", () => {
    const { ask, chat } = setup()
    const bots = (title: string) => ask({ oneofKind: "getPeerBotCommands", getPeerBotCommands: { peerId: chatInputPeer(chat(title)) } }).bots
    expect(bots("Release notes 2.4")[0]?.bot?.id).toBe(AGENT)
    expect(bots("Release notes 2.4")[0]?.commands.length).toBeGreaterThan(1)
    expect(bots("Lunch")).toEqual([])
  })
})

describe("mentions and reactions not seen", () => {
  it("counts them, names them, and tells every device when they are read", () => {
    const world = setup()
    const { server, ask, chat, here, elsewhere } = world
    const chatId = chat("Lunch")
    const peerId = chatInputPeer(chatId)
    const mine = server.postMessage({ chatId, fromId: SELF, text: "On my way" })
    const mention = server.postWithContent({
      chatId,
      fromId: SAM,
      text: "@you hurry up",
      extras: { entities: [{ type: 1, offset: 0n, length: 4n, entity: { oneofKind: "mention", mention: { userId: SELF } } }] },
    })
    const reply = server.postMessage({ chatId, fromId: SAM, text: "Good", replyToMsgId: mine.id })
    server.postMessage({ chatId, fromId: SAM, text: "Anybody else?" })
    server.addReaction(chatId, mine.id, SAM, "👍")
    const unread = (from: World, reactions: boolean) => from.ask({ oneofKind: "getUnreadActivity", getUnreadActivity: { peerId, reactions } })
    expect(unread(world, false)).toEqual({ messageIds: [mention.id, reply.id], unreadMentionsCount: 2, unreadReactionsCount: 1, final: true })
    expect(unread(world, true).messageIds).toEqual([mine.id])
    expect(unread(world.reload(), false).messageIds).toEqual([mention.id, reply.id])
    const dialog = ask({ oneofKind: "getChat", getChat: { peerId, includeRecentMessages: false } }).dialog
    expect(dialog).toMatchObject({ unreadMentionsCount: 2, unreadReactionsCount: 1 })
    here.length = 0
    elsewhere.length = 0
    ask({ oneofKind: "readActivity", readActivity: { peerId, messageIds: [mention.id], allMentions: false, allReactions: true } })
    for (const pushed of [here, elsewhere]) {
      expect(pushed.map((update) => update.update)).toEqual([
        {
          oneofKind: "unreadActivity",
          unreadActivity: expect.objectContaining({ unreadMentionsCount: 1, unreadReactionsCount: 0, clearedMessageIds: [mention.id, mine.id] }) as unknown,
        },
      ])
    }
    ask({ oneofKind: "readMessages", readMessages: { peerId, readActivity: true } })
    expect(unread(world, false).messageIds).toEqual([])
    expect(unread(world.reload(), false).messageIds).toEqual([])
  })

  it("has none in a direct message", () => {
    const { server, ask, account } = setup()
    const plan = account.chats.find((entry) => entry.peerUserId === NOAH)!
    const mine = server.postMessage({ chatId: plan.id, fromId: SELF, text: "There?" })
    server.postMessage({ chatId: plan.id, fromId: NOAH, text: "Yes", replyToMsgId: mine.id })
    expect(ask({ oneofKind: "getUnreadActivity", getUnreadActivity: { peerId: chatInputPeer(plan.id), reactions: false } }).messageIds).toEqual([])
  })
})

describe("spaces", () => {
  const spaces = (world: World) => world.ask({ oneofKind: "getSpaces", getSpaces: {} }).spaces.map((space) => space.name)
  const titles = (world: World) => world.ask({ oneofKind: "getChats", getChats: GetChatsInput.create({}) }).chats.map((chat) => chat.title)

  it("makes one with a thread for everybody, and deletes it with all in it", () => {
    const world = setup()
    const { ask, here, elsewhere, kinds, refusal } = world
    const made = ask({ oneofKind: "createSpace", createSpace: { name: "Allotment" } })
    expect(made.member?.role).toBe(Member_Role.OWNER)
    expect(made.chat).toMatchObject({ title: "Allotment", isPublic: true, spaceId: made.space!.id })
    expect(kinds(elsewhere)).toEqual(["joinSpace", "userAddedToChat", "chatOpen"])
    expect(here).toEqual([])
    const later = world.reload()
    expect(spaces(later)).toEqual(["Northwind", "Harbour House", "Allotment"])
    expect(titles(later)).toContain("Allotment")
    expect(refusal({ oneofKind: "leaveSpace", leaveSpace: { spaceId: made.space!.id } })).toBe(RpcError_Code.BAD_REQUEST)
    later.ask({ oneofKind: "deleteSpace", deleteSpace: { spaceId: made.space!.id } })
    expect(spaces(later.reload())).toEqual(["Northwind", "Harbour House"])
    expect(titles(later.reload())).not.toContain("Allotment")
  })

  it("joins by a handle or an invite link, once, and gets the threads", () => {
    const world = setup()
    const { ask, refusal, chat, here, kinds } = world
    const peerId = chatInputPeer(chat("Supper Club"))
    expect(titles(world)).not.toContain("Supper Club")
    expect(refusal({ oneofKind: "getChat", getChat: { peerId, includeRecentMessages: false } })).toBe(RpcError_Code.PEER_ID_INVALID)
    expect(refusal({ oneofKind: "joinPublicSpace", joinPublicSpace: { handle: "nobody" } })).toBe(RpcError_Code.SPACE_ID_INVALID)
    expect(refusal({ oneofKind: "joinSpaceByInviteToken", joinSpaceByInviteToken: { token: "old" } })).toBe(RpcError_Code.SPACE_INVITE_INVALID)
    expect(ask({ oneofKind: "joinPublicSpace", joinPublicSpace: { handle: "SupperClub" } })).toMatchObject({ alreadyMember: false, space: { name: "Supper Club" } })
    expect(kinds(here)).toEqual(["joinSpace", "userAddedToChat", "spaceMemberAdd"])
    expect(ask({ oneofKind: "joinSpaceByInviteToken", joinSpaceByInviteToken: { token: "supper-club" } }).alreadyMember).toBe(true)
    expect(titles(world.reload())).toContain("Supper Club")
  })

  it("leaves one, whose threads go, and comes back as a later member", () => {
    const world = setup()
    const { ask, elsewhere, kinds, server, chat, refusal } = world
    const before = ask({ oneofKind: "getSpace", getSpace: { spaceId: HARBOUR } }).membership!
    ask({ oneofKind: "leaveSpace", leaveSpace: { spaceId: HARBOUR } })
    expect(kinds(elsewhere)[0]).toBe("spaceMemberDelete")
    expect(elsewhere[0]!.seq).toBeUndefined()
    expect(kinds(elsewhere).slice(1).every((kind) => kind === "userRemovedFromChat")).toBe(true)
    expect(titles(world)).not.toContain("Lunch")
    expect(refusal({ oneofKind: "getChatHistory", getChatHistory: { peerId: chatInputPeer(chat("Lunch")), mode: GetChatHistoryMode.HISTORY_MODE_LATEST } })).toBe(RpcError_Code.PEER_ID_INVALID)
    // What others write there is not for the account.
    elsewhere.length = 0
    server.postMessage({ chatId: chat("Lunch"), fromId: SAM, text: "Soup today" })
    expect(kinds(elsewhere)).not.toContain("newMessage")
    expect(spaces(world.reload())).toEqual(["Northwind"])
    ask({ oneofKind: "joinPublicSpace", joinPublicSpace: { handle: "supperclub" } })
    const first = ask({ oneofKind: "getSpace", getSpace: { spaceId: 102n } }).membership!
    ask({ oneofKind: "leaveSpace", leaveSpace: { spaceId: 102n } })
    ask({ oneofKind: "joinPublicSpace", joinPublicSpace: { handle: "supperclub" } })
    expect(ask({ oneofKind: "getSpace", getSpace: { spaceId: 102n } }).membership!.id > first.id).toBe(true)
    expect(first.id > before.id).toBe(true)
  })

  it("lets a plain member read, and an admin invite, change roles and remove", () => {
    const world = setup()
    const { ask, refusal, elsewhere, kinds } = world
    const admin = { role: { oneofKind: "admin" as const, admin: {} } }
    for (const input of [
      { oneofKind: "inviteToSpace", inviteToSpace: { spaceId: HARBOUR, via: { oneofKind: "userId", userId: MIA } } },
      { oneofKind: "getSpaceInviteLink", getSpaceInviteLink: { spaceId: HARBOUR } },
      { oneofKind: "setSpaceInviteLinkEnabled", setSpaceInviteLinkEnabled: { spaceId: HARBOUR, enabled: true } },
      { oneofKind: "updateMemberAccess", updateMemberAccess: { spaceId: HARBOUR, userId: SAM, role: admin } },
      { oneofKind: "deleteMember", deleteMember: { spaceId: HARBOUR, userId: SAM, blockJoin: false } },
      { oneofKind: "createUserGroup", createUserGroup: { spaceId: HARBOUR, name: "Cooks", userIds: [SAM] } },
    ] satisfies Input[]) {
      expect(refusal(input), input.oneofKind).toBe(RpcError_Code.SPACE_ADMIN_REQUIRED)
    }
    const members = (from: World) => new Map(from.ask({ oneofKind: "getSpaceMembers", getSpaceMembers: { spaceId: NORTHWIND } }).members.map((member) => [member.userId, member.role]))
    expect(members(world).has(SAM)).toBe(false)
    ask({ oneofKind: "inviteToSpace", inviteToSpace: { spaceId: NORTHWIND, via: { oneofKind: "userId", userId: SAM } } })
    expect(refusal({ oneofKind: "inviteToSpace", inviteToSpace: { spaceId: NORTHWIND, via: { oneofKind: "userId", userId: SAM } } })).toBe(RpcError_Code.USER_ALREADY_MEMBER)
    expect(refusal({ oneofKind: "inviteToSpace", inviteToSpace: { spaceId: NORTHWIND, via: { oneofKind: "email", email: "nobody" } } })).toBe(RpcError_Code.EMAIL_INVALID)
    expect(ask({ oneofKind: "inviteToSpace", inviteToSpace: { spaceId: NORTHWIND, via: { oneofKind: "email", email: "new@example.com" } } }).user).toMatchObject({ email: "new@example.com", pendingSetup: true })
    ask({ oneofKind: "updateMemberAccess", updateMemberAccess: { spaceId: NORTHWIND, userId: SAM, role: admin } })
    expect(refusal({ oneofKind: "updateMemberAccess", updateMemberAccess: { spaceId: NORTHWIND, userId: SELF, role: admin } })).toBe(RpcError_Code.SPACE_OWNER_REQUIRED)
    const { updates } = ask({ oneofKind: "deleteMember", deleteMember: { spaceId: NORTHWIND, userId: THEO, blockJoin: false } })
    expect(updates[0]!.seq).toBe(world.server.bucketSeq(`space:${NORTHWIND}`))
    expect(kinds(elsewhere)).toEqual(["spaceMemberAdd", "spaceMemberAdd", "spaceMemberUpdate", "spaceMemberDelete"])
    const later = members(world.reload())
    expect(later.get(SAM)).toBe(Member_Role.ADMIN)
    expect(later.has(THEO)).toBe(false)
    // Out of the space is out of its private threads.
    const inside = ask({ oneofKind: "getChatParticipants", getChatParticipants: { chatId: world.chat("Onboarding flow") } }).participants
    expect(inside.some((entry) => entry.userId === THEO)).toBe(false)
  })

  it("has one invite link until it is turned off", () => {
    const world = setup()
    const url = (from: World) => from.ask({ oneofKind: "getSpaceInviteLink", getSpaceInviteLink: { spaceId: NORTHWIND } }).link?.url
    const turn = (enabled: boolean) => world.ask({ oneofKind: "setSpaceInviteLinkEnabled", setSpaceInviteLinkEnabled: { spaceId: NORTHWIND, enabled } }).link?.url
    expect(url(world)).toBeUndefined()
    const made = turn(true)
    expect(made).toMatch(/^https:\/\/inline\.chat\/invite\/./)
    expect(turn(true)).toBe(made)
    expect(url(world.reload())).toBe(made)
    expect(turn(false)).toBeUndefined()
    expect(url(world)).toBeUndefined()
  })

  it("keeps groups, puts one in a private thread, and does not delete it while it is there", () => {
    const world = setup()
    const { ask, refusal, chat, elsewhere, kinds } = world
    const chatId = chat("Onboarding flow")
    const { group } = ask({ oneofKind: "createUserGroup", createUserGroup: { spaceId: NORTHWIND, name: "Writers", description: "Words", userIds: [AVA, NOAH] } })
    expect(group).toMatchObject({ name: "Writers", memberCount: 2, userIds: [AVA, NOAH], currentUserIsMember: false })
    expect(refusal({ oneofKind: "updateUserGroup", updateUserGroup: { groupId: group!.id, name: "Writers", userIds: [SAM] } })).toBe(RpcError_Code.USER_ID_INVALID)
    ask({ oneofKind: "addChatParticipant", addChatParticipant: { chatId, groupId: group!.id } })
    expect(kinds(elsewhere)).toEqual(["participantGroupAdd"])
    const later = world.reload().ask({ oneofKind: "getChatParticipants", getChatParticipants: { chatId } })
    expect(later.groups.map((entry) => entry.name)).toEqual(["Writers"])
    expect(later.users.some((user) => user.id === NOAH)).toBe(true)
    expect(ask({ oneofKind: "getUserGroups", getUserGroups: { spaceId: NORTHWIND } }).groups.map(({ name }) => name)).toEqual(["Design", "Support", "Writers"])
    expect(refusal({ oneofKind: "deleteUserGroup", deleteUserGroup: { groupId: group!.id } })).toBe(RpcError_Code.BAD_REQUEST)
    ask({ oneofKind: "removeChatParticipant", removeChatParticipant: { chatId, groupId: group!.id } })
    ask({ oneofKind: "deleteUserGroup", deleteUserGroup: { groupId: group!.id } })
    expect(refusal({ oneofKind: "updateUserGroup", updateUserGroup: { groupId: group!.id, name: "Back", userIds: [] } })).toBe(RpcError_Code.BAD_REQUEST)
  })
})

describe("a thread as a whole", () => {
  const chats = (world: World) => world.ask({ oneofKind: "getChats", getChats: GetChatsInput.create({}) }).chats

  it("is deleted for good, by whoever may", () => {
    const world = setup()
    const { ask, refusal, chat, here, elsewhere, kinds } = world
    const remove = (title: string) => ({ oneofKind: "deleteChat" as const, deleteChat: { peerId: chatInputPeer(chat(title)) } })
    expect(refusal(remove("Lunch"))).toBe(RpcError_Code.UNAUTHENTICATED)
    ask(remove("Pricing page copy"))
    // Its message shows no thread any more, which is an edit of it.
    for (const pushed of [here, elsewhere]) expect(kinds(pushed)).toEqual(["deleteChat", "userRemovedFromChat", "editMessage"])
  })

  it("takes its reply threads along", () => {
    const world = setup()
    const { ask, chat, here, elsewhere, kinds } = world
    ask({ oneofKind: "deleteChat", deleteChat: { peerId: chatInputPeer(chat("Launch week")) } })
    for (const pushed of [here, elsewhere]) {
      expect(kinds(pushed).length).toBeGreaterThan(2)
      expect(kinds(pushed).filter((kind) => kind !== "deleteChat" && kind !== "userRemovedFromChat")).toEqual([])
    }
    expect(chats(world.reload()).some((entry) => entry.title === "Launch week" || entry.title === "Pricing page copy")).toBe(false)
  })

  it("loses its messages, or those older than some days", () => {
    const world = setup()
    const { ask, refusal, chat } = world
    const clear = (title: string, keepLastDays: number, deleteReplyThreads = false) =>
      ({ oneofKind: "clearChatHistory" as const, clearChatHistory: { target: { oneofKind: "peerId" as const, peerId: chatInputPeer(chat(title)) }, keepLastDays, deleteReplyThreads } })
    const count = (from: World, title: string) => from.server.lazy(from.chat(title))!.idsBefore(undefined, 1_000).length
    expect(refusal(clear("Lunch", 0))).toBe(RpcError_Code.SPACE_ADMIN_REQUIRED)
    const all = count(world, "Launch week")
    ask(clear("Launch week", 1))
    expect(count(world, "Launch week")).toBeLessThan(all)
    expect(count(world, "Launch week")).toBeGreaterThan(0)
    const { updates } = ask(clear("Launch week", 0))
    expect(updates[0]!.update).toMatchObject({ oneofKind: "clearChatHistory", clearChatHistory: { orphanedChatIds: [chat("Pricing page copy")] } })
    const later = world.reload()
    expect(count(later, "Launch week")).toBe(0)
    const thread = chats(later).find((entry) => entry.title === "Pricing page copy")!
    expect(thread.parentChatId).toBe(chat("Launch week"))
    expect(thread.parentMessageId).toBeUndefined()
  })

  it("keeps its messages for as long as someone says, across a reload", () => {
    const world = setup()
    const { ask, refusal, chat } = world
    const set = (title: string, period: number) => ({ oneofKind: "setChatAutoDelete" as const, setChatAutoDelete: { peerId: chatInputPeer(chat(title)), period } })
    const period = (from: World) => chats(from).find((entry) => entry.title === "Launch week")?.autoDeletePeriod
    expect(refusal(set("Lunch", 86_400))).toBe(RpcError_Code.SPACE_ADMIN_REQUIRED)
    expect(refusal(set("Launch week", 90))).toBe(RpcError_Code.BAD_REQUEST)
    const kinds = (updates: Update[]) => updates.map((update) => update.update.oneofKind)
    expect(kinds(ask(set("Launch week", 86_400)).updates)).toEqual(["chatInfo", "clearChatHistory"])
    expect(period(world.reload())).toBe(86_400)
    expect(kinds(ask(set("Launch week", 0)).updates)).toEqual(["chatInfo"])
    expect(period(world.reload())).toBeUndefined()
  })

  it("moves home and into a space with whoever is in it", () => {
    const world = setup()
    const { ask, refusal, chat, elsewhere } = world
    const move = (title: string, spaceId?: bigint) => ({ oneofKind: "moveThread" as const, moveThread: { chatId: chat(title), ...(spaceId != null ? { spaceId } : {}) } })
    expect(refusal(move("Launch week"))).toBe(RpcError_Code.BAD_REQUEST)
    expect(ask(move("Onboarding flow")).chat?.spaceId).toBeUndefined()
    expect(elsewhere[0]).toMatchObject({ update: { oneofKind: "chatMoved", chatMoved: { oldSpaceId: NORTHWIND } } })
    expect(elsewhere[0]!.seq).toBeUndefined()
    const later = world.reload()
    expect(chats(later).find((entry) => entry.title === "Onboarding flow")?.spaceId).toBeUndefined()
    expect(later.refusal(move("Onboarding flow", HARBOUR))).toBe(RpcError_Code.SPACE_ADMIN_REQUIRED)
    expect(later.ask(move("Onboarding flow", NORTHWIND)).chat?.spaceId).toBe(NORTHWIND)
  })

  it("opens to its space and closes again", () => {
    const world = setup()
    const { ask, refusal, chat, elsewhere, kinds } = world
    const set = (title: string, isPublic: boolean, people: bigint[] = []) =>
      ({ oneofKind: "updateChatVisibility" as const, updateChatVisibility: { chatId: chat(title), isPublic, participants: people.map((userId) => ({ userId })) } })
    expect(refusal(set("Lunch", false, [SAM]))).toBe(RpcError_Code.SPACE_ADMIN_REQUIRED)
    expect(refusal(set("Launch week", false))).toBe(RpcError_Code.BAD_REQUEST)
    expect(refusal(set("Launch week", false, [SAM]))).toBe(RpcError_Code.BAD_REQUEST)
    expect(ask(set("Launch week", false, [AVA])).chat?.isPublic).toBe(false)
    expect(kinds(elsewhere)).toEqual(["chatVisibility"])
    const people = world.reload().ask({ oneofKind: "getChatParticipants", getChatParticipants: { chatId: chat("Launch week") } }).participants
    expect(people.map((entry) => entry.userId)).toEqual([SELF, AVA])
    expect(ask(set("Launch week", true)).chat?.isPublic).toBe(true)
  })

  it("is left by the account, and stays left", () => {
    const world = setup()
    const { ask, chat, elsewhere, kinds } = world
    ask({ oneofKind: "removeChatParticipant", removeChatParticipant: { chatId: chat("Brand refresh"), userId: SELF } })
    expect(kinds(elsewhere)).toContain("userRemovedFromChat")
    expect(chats(world.reload()).some((entry) => entry.title === "Brand refresh")).toBe(false)
  })

  it("shows its replies on the message it answers, as they come and are read", () => {
    const world = setup()
    const { server, ask, chat, elsewhere } = world
    const parentId = chat("Launch week")
    const anchorId = server.storedMessage(parentId, 243n)!.id
    const thread = ask({ oneofKind: "createSubthread", createSubthread: { parentChatId: parentId, parentMessageId: anchorId, participants: [] } })
    const chatId = thread.chat!.id
    expect(thread.anchorMessage?.replies).toEqual({ chatId, replyCount: 0, hasUnread: false, recentReplierUserIds: [] })
    const shown = () => {
      const last = elsewhere.filter((update) => update.update.oneofKind === "editMessage").at(-1)?.update
      if (last?.oneofKind !== "editMessage") throw new Error("the message was not sent again")
      expect(last.editMessage.message).toMatchObject({ id: anchorId, chatId: parentId })
      expect(last.editMessage.message!.editDate).toBeUndefined()
      return last.editMessage.message!.replies
    }
    ask({ oneofKind: "sendMessage", sendMessage: { peerId: chatInputPeer(chatId), message: "Which one?", randomId: 5n } })
    expect(shown()).toMatchObject({ replyCount: 1, hasUnread: false, recentReplierUserIds: [SELF] })
    const answer = server.postMessage({ chatId, fromId: NOAH, text: "The second" })
    expect(shown()).toMatchObject({ replyCount: 2, hasUnread: true, recentReplierUserIds: [NOAH, SELF] })
    ask({ oneofKind: "readMessages", readMessages: { peerId: chatInputPeer(chatId) } })
    expect(shown()).toMatchObject({ replyCount: 2, hasUnread: false })
    server.deleteMessages(chatId, [answer.id])
    expect(shown()).toMatchObject({ replyCount: 1, recentReplierUserIds: [SELF] })
    const later = world.reload().ask({ oneofKind: "getMessages", getMessages: { peerId: chatInputPeer(parentId), messageIds: [anchorId] } })
    expect(later.messages[0]?.replies).toMatchObject({ chatId, replyCount: 1 })
  })

  it("remembers that it is read translated", () => {
    const world = setup()
    const { ask, chat, elsewhere, kinds } = world
    const peerId = chatInputPeer(chat("Lunch"))
    const { updates } = ask({ oneofKind: "updateDialogTranslation", updateDialogTranslation: { peerId, enabled: true, importLegacyEnabled: false } })
    expect(kinds(updates)).toEqual(["dialogTranslation"])
    expect(kinds(elsewhere)).toEqual(["dialogTranslation"])
    expect(world.reload().ask({ oneofKind: "getChat", getChat: { peerId, includeRecentMessages: false } }).dialog?.translationEnabled).toBe(true)
    expect(ask({ oneofKind: "translateMessages", translateMessages: { peerId, messageIds: [1n, 2n], language: "nl" } }).translations).toHaveLength(2)
  })
})
