import {
  DialogNotificationSettings_Mode,
  GetChatHistoryMode,
  type ServerProtocolMessage,
} from "@inline-chat/protocol/core"
import {
  chatId as makeChatId,
  messageId as makeMessageId,
  spaceId as makeSpaceId,
  userId as makeUserId,
} from "@inline/ids"
import { DbObjectKind, messageKey } from "../../database/models"
import { acknowledgeMessage } from "../../realtime/transactions/acknowledge-message"
import { addChatParticipant } from "../../realtime/transactions/add-chat-participant"
import { readFresh } from "../../realtime/transactions/asked"
import { deleteMessages } from "../../realtime/transactions/delete-messages"
import { editMessage } from "../../realtime/transactions/edit-message"
import { getChat } from "../../realtime/transactions/get-chat"
import { queryChatHistory } from "../../realtime/transactions/get-chat-history"
import { GetChatParticipantsTransaction } from "../../realtime/transactions/get-chat-participants"
import { GetSpaceMembersTransaction } from "../../realtime/transactions/get-space-members"
import { getDialogId } from "../../realtime/transactions/mappers"
import { markAsUnread } from "../../realtime/transactions/mark-as-unread"
import { pinMessage } from "../../realtime/transactions/pin-message"
import { readMessages } from "../../realtime/transactions/read-messages"
import { removeChatParticipant } from "../../realtime/transactions/remove-chat-participant"
import { sendMessage } from "../../realtime/transactions/send-message"
import { updateDialogArchived } from "../../realtime/transactions/update-dialog-archived"
import { updateDialogOpen } from "../../realtime/transactions/update-dialog-open"
import type { SyncStorage } from "../../realtime/sync"
import { CoreHarness } from "../core-harness"
import { SeededRandom } from "../rng"
import { chatInputPeer, type FrameInterceptor } from "../server-model"
import { compareReplica, type Divergence } from "./compare"

/**
 * Seeded random schedules for the model-based sync test.
 *
 * One schedule is a list of steps drawn from a seeded generator: server-side
 * events (messages from other users, edits, deletes, reactions, reads and marks
 * on the account's other device, chats closed and archived there, renamed,
 * cleared, moved and started, pins, people coming and going, the account
 * removed from a chat and added back, space and no-op records), local intents
 * (send, edit, delete, pin, read, mark as unread, open a chat, close or archive
 * it, list and change its people), and faults (duplicated frames, reordered
 * frames, answers that come late, a connection lost mid-stream, a lost RPC
 * result, refused reconnects, changes the server no longer has when the client
 * is back, time passing). After the last step the replica is compared with the
 * model twice: as the pushes left it, and again after a reconnect, whose
 * catch-up may put right what a push got wrong.
 *
 * Faults follow what a real connection can do. A single socket never drops
 * one frame and delivers the next, so a loss always takes the connection
 * with it; reordering happens only inside one instant of time, between the
 * frames of different events.
 */

export type StepKind =
  | "post"
  | "edit"
  | "delete"
  | "react"
  | "unreact"
  | "ack"
  | "otherDeviceRead"
  | "otherDeviceMark"
  | "spaceMember"
  | "notificationMode"
  | "rawRecord"
  | "irrelevant"
  | "openState"
  | "archive"
  | "rename"
  | "pin"
  | "clearHistory"
  | "startChat"
  | "access"
  | "move"
  | "people"
  | "send"
  | "markRead"
  | "openChat"
  | "markUnread"
  | "setOpen"
  | "setArchived"
  | "pinHere"
  | "ackHere"
  | "editHere"
  | "deleteHere"
  | "listPeople"
  | "changePeople"
  | "duplicate"
  | "reorder"
  | "late"
  | "connectionLoss"
  | "lostResult"
  | "refuse"
  | "prunedAway"
  | "advance"

const localKinds = [
  "send", "markRead", "openChat", "markUnread", "setOpen", "setArchived", "pinHere", "ackHere", "editHere", "deleteHere",
  "listPeople", "changePeople",
] as const
type LocalKind = (typeof localKinds)[number]

const lateEvents = [
  "post", "edit", "delete", "ack", "otherDeviceRead", "otherDeviceMark", "spaceMember", "notificationMode", "openState", "archive",
  "rename", "pin", "access", "move", "people",
] as const

export type PlantedBug =
  /** Sync storage advances a chat cursor every third page without applying it. */
  "cursor-ahead-of-projection"

export type ScheduleConfig = {
  steps: number
  chats: number
  otherUsers: number
  weights: Record<StepKind, number>
  plantBug?: PlantedBug
  /** The server answers the calls that are here at the same time last first, as one that runs them side by side may. */
  sideBySide?: boolean
}

export const defaultWeights: Record<StepKind, number> = {
  post: 10,
  edit: 4,
  delete: 3,
  react: 3,
  unreact: 1,
  ack: 3,
  otherDeviceRead: 2,
  otherDeviceMark: 1.5,
  spaceMember: 1,
  notificationMode: 1,
  rawRecord: 1,
  irrelevant: 1,
  openState: 3,
  archive: 1,
  rename: 1,
  pin: 1.5,
  clearHistory: 1,
  startChat: 1,
  access: 1.5,
  move: 1,
  people: 1.5,
  send: 6,
  markRead: 3,
  openChat: 2,
  markUnread: 1,
  setOpen: 1,
  setArchived: 1.5,
  pinHere: 1,
  ackHere: 2,
  editHere: 1,
  deleteHere: 1,
  listPeople: 1.5,
  changePeople: 1,
  duplicate: 2,
  reorder: 2,
  late: 3,
  connectionLoss: 2,
  lostResult: 1,
  refuse: 1,
  prunedAway: 1,
  advance: 4,
}

export const defaultConfig: ScheduleConfig = {
  steps: 40,
  chats: 3,
  otherUsers: 3,
  weights: defaultWeights,
}

export type ScheduleResult = {
  seed: number
  config: ScheduleConfig
  trace: string[]
  divergences: Divergence[]
  /** Divergences not explained by a recorded bug. */
  unexpected: Divergence[]
  logs: string[]
  stats: { rpcs: number; framesDelivered: number; framesLost: number; reconnects: number }
}

const words = [
  "ship", "review", "deploy", "thread", "draft", "ok", "later", "تم", "مراجعة", "שלום",
  "בדיקה", "完成", "确认", "レビュー", "😀", "🚀", "naïve", "Straße", "резюме", "proof",
]

const textFor = (random: SeededRandom) => {
  const count = random.bool(0.15) ? random.int(30, 80) : random.int(1, 8)
  return Array.from({ length: count }, () => random.pick(words)).join(" ")
}

const emojis = ["👍", "❤️", "😂", "🎉", "👀"]

const plantedStorage = (bug: PlantedBug, inner: SyncStorage): SyncStorage => {
  let chatCommits = 0
  return {
    initialize: () => inner.initialize(),
    getState: () => inner.getState(),
    setState: (state) => inner.setState(state),
    getBucketState: (key) => inner.getBucketState(key),
    setBucketState: (key, state) => inner.setBucketState(key, state),
    removeBucketState: (key) => inner.removeBucketState(key),
    clear: () => inner.clear(),
    commitBucketState: async (key, state, apply) => {
      if (!inner.commitBucketState) throw new Error("planted bug needs commitBucketState")
      if (bug === "cursor-ahead-of-projection" && key.kind === "chat") {
        chatCommits += 1
        if (chatCommits % 3 === 0) {
          // The bug: the cursor commits, the page's projection does not.
          return await inner.commitBucketState(key, state, () => undefined)
        }
      }
      return await inner.commitBucketState(key, state, apply)
    },
  }
}

const updateKinds = (message: ServerProtocolMessage) =>
  message.body.oneofKind === "message" && message.body.message.payload.oneofKind === "update"
    ? message.body.message.payload.update.updates
    : []

/** `${chatId}:${messageId}` of reaction changes a frame carries. */
const reactionTargets = (message: ServerProtocolMessage) =>
  updateKinds(message).flatMap((update) => {
    if (update.update.oneofKind === "updateReaction") {
      const reaction = update.update.updateReaction.reaction
      return reaction ? [`${reaction.chatId}:${reaction.messageId}`] : []
    }
    if (update.update.oneofKind === "deleteReaction") {
      return [`${update.update.deleteReaction.chatId}:${update.update.deleteReaction.messageId}`]
    }
    return []
  })

export const runSchedule = async (
  seed: number,
  config: ScheduleConfig = defaultConfig,
): Promise<ScheduleResult> => {
  const random = new SeededRandom(seed)
  const trace: string[] = []
  const unverifiableReactions = new Set<string>()
  let userPruned = false
  const plantBug = config.plantBug
  const harness = CoreHarness.create({
    sideBySide: config.sideBySide ?? false,
    ...(plantBug ? { wrapSyncStorage: (storage: SyncStorage) => plantedStorage(plantBug, storage) } : {}),
  })
  const { model } = harness
  // Its faults lose answer after answer, and a run does not wait as long as the server would then have it wait. That
  // the client asks for no page twice that it got, `own-changes.test.ts` says.
  model.limitsRepeats = false
  const self = model.selfUserId
  const others = Array.from({ length: config.otherUsers }, (_, index) => BigInt(index + 2))
  const chatIds = Array.from({ length: config.chats }, (_, index) => BigInt(index + 10))
  const spaceId = 100n
  let reconnects = 0

  try {
    for (const id of others) model.addUser(id)
    model.addSpace(spaceId)
    for (const id of chatIds) {
      model.addChat({
        id,
        participants: others,
        ...(id % 2n === 0n ? { spaceId } : {}),
      })
      model.requireDialog(id).open = true
      for (let index = 0; index < random.int(0, 3); index += 1) {
        model.postMessage({ chatId: id, fromId: random.pick(others), text: textFor(random) })
      }
    }

    await harness.boot()
    await harness.seedReplicaFromModel()
    await harness.runUntil(() => harness.connected(), { description: "first connection" })
    await harness.settle()

    const process = () => harness.process
    let interceptor: FrameInterceptor | undefined
    const setInterceptor = (next: FrameInterceptor | undefined) => {
      interceptor = next
      harness.intercept((frame) => {
        if (!interceptor) return "deliver"
        return interceptor(frame)
      })
    }
    setInterceptor(undefined)

    const liveMessages = (chatId?: bigint) =>
      Array.from(model.chats.values())
        .filter((chat) => chatId == null || chat.id === chatId)
        .flatMap((chat) => Array.from(chat.messages.values()))

    const markLostReactions = (frames: readonly ServerProtocolMessage[]) => {
      for (const frame of frames) for (const key of reactionTargets(frame)) unverifiableReactions.add(key)
    }

    const serverEvent = (kind: StepKind): string | undefined => {
      const chatId = random.pick(chatIds)
      const reached = model.hasAccess(chatId)
      switch (kind) {
        case "access":
          if (reached) model.removeSelf(chatId)
          else model.addSelf(chatId)
          return `${reached ? "removed from" : "added back to"} chat=${chatId}`
        case "post": {
          const fromId = reached && random.bool(0.1) ? self : random.pick(others)
          const quiet = random.bool(0.15)
          const message = model.postMessage({ chatId, fromId, text: textFor(random), quiet })
          return `post chat=${chatId} id=${message.id} from=${fromId}${quiet ? " quiet" : ""}`
        }
        case "edit": {
          const target = liveMessages(chatId)
          if (target.length === 0) return undefined
          const message = random.pick(target)
          model.editMessage(chatId, message.id, textFor(random))
          return `edit chat=${chatId} id=${message.id}`
        }
        case "delete": {
          const target = liveMessages(chatId)
          if (target.length === 0) return undefined
          const ids = random.shuffle(target.map((message) => message.id)).slice(0, random.int(1, 2))
          model.deleteMessages(chatId, ids)
          return `delete chat=${chatId} ids=${ids.join(",")}`
        }
        case "react":
        case "unreact": {
          const target = liveMessages(chatId)
          if (target.length === 0) return undefined
          const message = random.pick(target)
          // Reactions are realtime only: with no live session the change is
          // never pushed, and no replay will carry it until the message is
          // served again.
          if (!reached || process().endpoint.sessionId == null || process().transport.state !== "connected") {
            unverifiableReactions.add(`${chatId}:${message.id}`)
          }
          const userId = random.pick(reached ? [self, ...others] : others)
          if (kind === "react") {
            const emoji = random.pick(emojis)
            model.addReaction(chatId, message.id, userId, emoji)
            return `react chat=${chatId} id=${message.id} user=${userId} ${emoji}`
          }
          const existing = message.reactions[0]
          if (!existing) return undefined
          model.removeReaction(chatId, message.id, existing.userId, existing.emoji)
          return `unreact chat=${chatId} id=${message.id} user=${existing.userId}`
        }
        case "ack": {
          const target = liveMessages(chatId)
          if (target.length === 0) return undefined
          const message = random.pick(target)
          const userId = random.pick(reached ? [self, ...others] : others)
          // Whoever has it takes it back.
          const clear = message.acks?.some((ack) => ack.userId === userId && !ack.cleared) ?? false
          model.acknowledge(chatId, message.id, userId, clear)
          return `${clear ? "unack" : "ack"} chat=${chatId} id=${message.id} user=${userId}`
        }
        case "otherDeviceRead": {
          if (!reached) return undefined
          const target = liveMessages(chatId)
          const latest = target.reduce((max, message) => (message.id > max ? message.id : max), 0n)
          if (latest === 0n) return undefined
          const maxId = BigInt(random.int(1, Number(latest)))
          model.readOnOtherDevice(chatId, maxId)
          return `otherDeviceRead chat=${chatId} max=${maxId}`
        }
        case "otherDeviceMark":
          return reached && model.markUnreadOnOtherDevice(chatId) ? `otherDeviceMark chat=${chatId}` : undefined
        case "spaceMember": {
          const members = model.spaceMemberUserIds(spaceId)
          if (members.length > 0 && random.bool(0.35)) {
            const userId = random.pick(members)
            model.removeSpaceMember(spaceId, userId)
            return `spaceMemberRemove space=${spaceId} user=${userId}`
          }
          const userId = BigInt(random.int(50, 60))
          model.addSpaceMember(spaceId, userId)
          return `spaceMember space=${spaceId} user=${userId}`
        }
        case "notificationMode": {
          if (!reached) return undefined
          const mode = random.pick([
            undefined,
            DialogNotificationSettings_Mode.ALL,
            DialogNotificationSettings_Mode.MENTIONS,
            DialogNotificationSettings_Mode.NONE,
          ])
          model.setNotificationMode(chatId, mode)
          return `notificationMode chat=${chatId} mode=${mode ?? "global"}`
        }
        case "rawRecord":
          model.addRawRecord()
          return "rawRecord user"
        case "openState": {
          if (!reached) return undefined
          const open = !model.dialogs.get(chatId)!.open
          model.setOpen(chatId, open)
          return `${open ? "open" : "close"} chat=${chatId}`
        }
        case "archive": {
          if (!reached) return undefined
          const archived = !model.dialogs.get(chatId)!.archived
          model.setArchived(chatId, archived)
          return `${archived ? "archive" : "unarchive"} chat=${chatId}`
        }
        case "rename": {
          const title = Array.from(textFor(random)).slice(0, 40).join("")
          model.renameChat(chatId, title)
          return `rename chat=${chatId} ${JSON.stringify(title)}`
        }
        case "pin": {
          const target = liveMessages(chatId)
          if (target.length === 0) return undefined
          const { id } = random.pick(target)
          const pinned = !model.chats.get(chatId)!.pins?.includes(id)
          model.setPinned(chatId, id, pinned)
          return `${pinned ? "pin" : "unpin"} chat=${chatId} id=${id}`
        }
        case "clearHistory": {
          const target = liveMessages(chatId)
          if (target.length === 0 || random.bool()) {
            model.clearHistory(chatId)
            return `clearHistory chat=${chatId}`
          }
          const before = random.pick(target).date + BigInt(random.int(0, 1))
          model.clearHistory(chatId, before)
          return `clearHistory chat=${chatId} before=${before}`
        }
        case "startChat": {
          const id = BigInt(chatIds.length + 10)
          const messagesOpen = random.bool()
          model.startChat({ id, participants: others, messagesOpen })
          chatIds.push(id)
          if (!messagesOpen && random.bool()) return `startChat chat=${id}`
          const message = model.postMessage({ chatId: id, fromId: random.pick(others), text: textFor(random) })
          return `startChat chat=${id} id=${message.id} opens=${messagesOpen}`
        }
        case "move": {
          const target = model.chats.get(chatId)!.spaceId == null ? spaceId : undefined
          model.moveChat(chatId, target)
          return `move chat=${chatId} to=${target ?? "home"}`
        }
        case "people": {
          // Some of them the device has never heard of.
          const userId = BigInt(random.int(2, 8))
          if (!model.users.has(userId)) model.addUser(userId)
          const joins = !model.chats.get(chatId)!.participants.includes(userId)
          model.setParticipant(chatId, userId, joins)
          return `${joins ? "joins" : "leaves"} chat=${chatId} user=${userId}`
        }
        case "irrelevant": {
          const bucket = random.bool() ? "user" : (`space:${spaceId}` as const)
          model.addIrrelevantRecord(bucket)
          return `irrelevant ${bucket}`
        }
        default:
          return undefined
      }
    }

    // Not every call has a record in the outbox: what still waits for its answer is not settled.
    let running = 0
    const track = (call: Promise<unknown>) => {
      running += 1
      void call.catch(() => undefined).finally(() => {
        running -= 1
      })
    }

    const localIntent = (kind: LocalKind): string | undefined => {
      const chatId = random.pick(chatIds)
      const { client, db } = process()
      if (kind === "listPeople" && random.bool(0.3)) {
        track(
          readFresh(
            (last) => new GetSpaceMembersTransaction({ spaceId: makeSpaceId(spaceId) }, last),
            (read) => client.execute(read),
          ),
        )
        return `listPeople space=${spaceId}`
      }
      if (!db.get(db.ref(DbObjectKind.Chat, makeChatId(chatId)))) return undefined
      if (kind === "listPeople") {
        track(
          readFresh(
            (last) => new GetChatParticipantsTransaction({ chatId: makeChatId(chatId) }, last),
            (read) => client.execute(read),
          ),
        )
        return `listPeople chat=${chatId}`
      }
      if (kind === "changePeople") {
        const userId = random.pick(others)
        const target = { chatId: makeChatId(chatId), userId: makeUserId(userId) }
        const adds = random.bool()
        track(client.execute(adds ? addChatParticipant({ ...target, date: harness.clock.nowSeconds() }) : removeChatParticipant(target)))
        return `${adds ? "add" : "remove"} chat=${chatId} user=${userId}`
      }
      const peerId = chatInputPeer(chatId)
      if (kind === "openChat") {
        track(queryChatHistory(client, { peerId, mode: GetChatHistoryMode.HISTORY_MODE_LATEST, limit: 50 }))
        track(client.query(getChat({ peerId })))
        return `openChat chat=${chatId}`
      }
      if (kind === "markUnread") {
        track(client.execute(markAsUnread({ peerId })))
        return `markUnread chat=${chatId}`
      }
      if (kind === "setOpen") {
        const open = random.bool()
        track(client.execute(updateDialogOpen({ peerId, open })))
        return `${open ? "open" : "close"} here chat=${chatId}`
      }
      if (kind === "setArchived") {
        const archived = !db.get(db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: makeChatId(chatId) })))?.archived
        track(client.execute(updateDialogArchived({ peerId, archived })))
        return `${archived ? "archive" : "unarchive"} here chat=${chatId}`
      }
      if (kind === "pinHere" || kind === "ackHere" || kind === "editHere" || kind === "deleteHere") {
        // What the screen can show: a message that is here, and for an edit one of the account's own.
        const here = liveMessages(chatId).filter(
          ({ id, fromId }) =>
            (kind !== "editHere" || fromId === self) &&
            db.get(db.ref(DbObjectKind.Message, messageKey(makeChatId(chatId), makeMessageId(id)))),
        )
        if (here.length === 0) return undefined
        const messageId = makeMessageId(random.pick(here).id)
        const another = makeMessageId(random.pick(here).id)
        const target = { chatId: makeChatId(chatId), peerId }
        if (kind === "editHere") {
          track(client.execute(editMessage({ ...target, messageId, text: textFor(random) })))
          return `edit here chat=${chatId} id=${messageId}`
        }
        if (kind === "ackHere") {
          // On and off again, faster than the server answers.
          const clears = random.bool() ? [false] : random.bool() ? [true] : [false, true]
          for (const clear of clears) track(client.execute(acknowledgeMessage({ ...target, messageId, clear })))
          return `ack here chat=${chatId} id=${messageId} clear=${clears.join(",")}`
        }
        if (kind === "deleteHere") {
          const messageIds = [...new Set([messageId, another])]
          track(client.execute(deleteMessages({ ...target, messageIds })))
          return `delete here chat=${chatId} ids=${messageIds.join(",")}`
        }
        const unpin = db.get(db.ref(DbObjectKind.Chat, makeChatId(chatId)))?.pinnedMessageIds?.includes(messageId) ?? false
        track(client.execute(pinMessage({ peerId, messageId, unpin })))
        return `${unpin ? "unpin" : "pin"} here chat=${chatId} id=${messageId}`
      }
      if (kind === "send") {
        const text = textFor(random)
        track(client.execute(sendMessage({ chatId: makeChatId(chatId), peerId, text })))
        return `send chat=${chatId} ${JSON.stringify(text.slice(0, 24))}`
      }
      const lastMsgId = db.get(db.ref(DbObjectKind.Chat, makeChatId(chatId)))?.lastMsgId
      if (lastMsgId == null || BigInt(lastMsgId) <= 0n) return undefined
      track(client.execute(readMessages({ peerId, maxId: makeMessageId(lastMsgId) })))
      return `markRead chat=${chatId} max=${lastMsgId}`
    }

    const serverKinds: StepKind[] = [
      "post", "edit", "delete", "react", "unreact", "ack", "otherDeviceRead", "otherDeviceMark", "spaceMember",
      "notificationMode", "rawRecord", "irrelevant", "openState", "archive", "rename", "pin", "clearHistory", "startChat", "access",
      "move", "people",
    ]

    for (let step = 0; step < config.steps; step += 1) {
      const kind = random.weighted(config.weights)
      let line: string | undefined
      if (kind === "clearHistory") {
        // Dates are in whole seconds: a clear gets one of its own.
        await harness.clock.advance(1_000)
        line = serverEvent(kind)
        await harness.clock.advance(1_000)
      } else if (serverKinds.includes(kind)) {
        line = serverEvent(kind)
      } else if (localKinds.includes(kind as LocalKind)) {
        line = localIntent(kind as LocalKind)
      } else if (kind === "late") {
        // What the server sends waits, and some of its answers wait longer than what it sent after them.
        const { transport } = process()
        transport.hold()
        const events: (string | undefined)[] = []
        for (let count = random.int(3, 6); count > 0; count -= 1) {
          events.push(random.bool() ? localIntent(random.pick(localKinds)) : serverEvent(random.pick(lateEvents)))
          await harness.settle()
        }
        const order = transport.held().map((frame, index) => ({
          index,
          at: index + (frame.body.oneofKind === "rpcResult" && random.bool() ? random.int(1, 8) + 0.5 : 0),
        }))
        await transport.release(order.sort((left, right) => left.at - right.at).map(({ index }) => index))
        line = `late [${order.map(({ index }) => index).join(",")}] ${events.filter(Boolean).join("; ")}`
      } else if (kind === "duplicate") {
        let remaining = random.int(1, 3)
        setInterceptor((frame) => {
          if (frame.kind !== "push" && frame.kind !== "result") return "deliver"
          remaining -= 1
          if (remaining <= 0) setInterceptor(undefined)
          return "duplicate"
        })
        line = serverEvent(random.pick(["post", "edit", "delete"] as const))
        line = `duplicate next frames; ${line ?? "nothing"}`
      } else if (kind === "reorder") {
        const { transport } = process()
        transport.hold()
        const events: (string | undefined)[] = []
        // Which event each frame is of: the server sends those of one in order.
        const owners: number[] = []
        for (const index of Array.from({ length: random.int(2, 4) }).keys()) {
          // Not what is pushed without a number: nobody can tell which of two such came first.
          events.push(serverEvent(random.pick(["post", "edit", "delete", "react", "ack", "openState", "access", "move", "people"] as const)))
          while (owners.length < transport.held().length) owners.push(index)
        }
        // None are left when one of them was to close the connection (`connectionLoss`).
        const held = transport.held()
        const sent = new Map<number, number>()
        const order = random.shuffle(owners.slice(0, held.length)).map((event) => {
          const frame = owners.indexOf(event, sent.get(event) ?? 0)
          sent.set(event, frame + 1)
          return frame
        })
        const permuted = order.some((value, index) => value !== index)
        if (permuted) markLostReactions(held)
        await transport.release(order)
        line = `reorder [${order.join(",")}] ${events.filter(Boolean).join("; ")}`
      } else if (kind === "connectionLoss") {
        if (random.bool()) {
          await process().transport.disconnect("schedule")
          line = "connectionLoss now"
        } else {
          setInterceptor((frame) => {
            if (frame.kind !== "push") return "deliver"
            setInterceptor(undefined)
            return "drop-and-disconnect"
          })
          const event = serverEvent(random.pick(["post", "edit", "delete"] as const))
          line = `connectionLoss losing next push; ${event ?? "nothing"}`
        }
        reconnects += 1
      } else if (kind === "lostResult") {
        setInterceptor((frame) => {
          if (frame.kind !== "result") return "deliver"
          setInterceptor(undefined)
          return "drop-and-disconnect"
        })
        line = `lostResult; ${localIntent(random.pick(["send", "markRead"] as const)) ?? "nothing"}`
        reconnects += 1
      } else if (kind === "refuse") {
        const { transport } = process()
        transport.connectPolicy = "refuse"
        await transport.disconnect("schedule")
        await harness.clock.advance(2_500)
        transport.connectPolicy = "accept"
        line = "refuse two reconnects"
        reconnects += 1
      } else if (kind === "prunedAway") {
        const { transport } = process()
        transport.connectPolicy = "refuse"
        await transport.disconnect("schedule")
        const events = Array.from({ length: random.int(1, 5) }, () =>
          serverEvent(random.pick(["post", "edit", "delete", "react", "ack", "otherDeviceRead", "otherDeviceMark", "openState", "archive", "rename", "pin", "access", "move", "people"] as const)),
        )
        const sent = random.bool() ? localIntent(random.pick(["send", "markRead"] as const)) : undefined
        for (const id of chatIds) if (random.bool()) model.pruneJournal(`chat:${id}`, model.bucketSeq(`chat:${id}`))
        if (random.bool(0.3)) {
          model.pruneJournal("user", model.bucketSeq("user"))
          userPruned = true
        }
        transport.connectPolicy = "accept"
        line = `away, and pruned; ${[...events, sent].filter(Boolean).join("; ")}`
        reconnects += 1
      } else if (kind === "advance") {
        const ms = random.int(100, 20_000)
        await harness.clock.advance(ms)
        line = `advance ${ms}ms`
      }
      if (line) trace.push(`${step}: ${line}`)
      await harness.settle()
      if (!interceptor && process().transport.state === "idle" && random.bool(0.5)) {
        await harness.clock.advance(1_000)
      }
    }

    setInterceptor(undefined)
    const compare = async () => {
      const { transport, endpoint } = process()
      markLostReactions(transport.lost.map((frame) => frame.message))
      markLostReactions(endpoint.dropped.map((frame) => frame.message))
      return compareReplica(model, await harness.snapshot(), { unverifiableReactions, userPruned })
    }
    // What is wrong here stays wrong on screen until something else brings the chat again.
    const heal = async (options?: { reconnect: boolean }) => {
      await harness.heal(options)
      await harness.runUntil(() => running === 0, { stepMs: 500, maxMs: 120_000, description: "every call is answered" })
      await harness.settle()
    }
    await heal({ reconnect: false })
    const live = await compare()
    await heal()
    const divergences = [
      ...live.map((divergence) => ({ ...divergence, property: `before a reconnect, ${divergence.property}` })),
      ...(await compare()),
    ]
    const { transport } = process()
    return {
      seed,
      config,
      trace,
      divergences,
      unexpected: divergences.filter((divergence) => !divergence.knownBug),
      logs: harness.recentLogs(),
      stats: {
        rpcs: model.rpcLog.length,
        framesDelivered: transport.delivered.length,
        framesLost: transport.lost.length,
        reconnects,
      },
    }
  } finally {
    await harness.dispose()
  }
}

/** A failure report with the seed and a one-line replay recipe. */
export const formatReport = (result: ScheduleResult, testFile = "src/testing/model-sync.test.ts") =>
  [
    `Model-based sync diverged for seed ${result.seed}${result.config.sideBySide ? ", calls answered side by side" : ""}.`,
    `Replay: MODEL_SYNC_SEED=${result.seed} MODEL_SYNC_STEPS=${result.config.steps} bunx vitest run ${testFile}`,
    "",
    "Divergences:",
    ...result.divergences.map(
      (divergence) =>
        `  - ${divergence.property}${divergence.chatId ? ` chat=${divergence.chatId}` : ""}: ${divergence.detail}` +
        (divergence.knownBug ? ` [${divergence.knownBug}]` : ""),
    ),
    "",
    "Schedule:",
    ...result.trace.map((line) => `  ${line}`),
    "",
    `Stats: ${JSON.stringify(result.stats)}`,
    "",
    "Last core log events:",
    ...result.logs.slice(-25).map((line) => `  ${line}`),
  ].join("\n")
