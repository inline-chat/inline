import type { Peer, Schedule, Update } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { chats, type DbChat } from "@in/server/db/schema"
import type { DbSchedule } from "@in/server/db/schema/schedules"
import { encodeSchedule } from "@in/server/modules/schedules/codec"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import { encodeOutputPeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"
import { inArray } from "drizzle-orm"

const log = new Log("schedules.updates")

type ChatRef = Pick<DbChat, "id" | "type" | "minUserId" | "maxUserId">

async function chatsById(ids: number[]): Promise<Map<number, ChatRef>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Map()
  const rows = await db
    .select({ id: chats.id, type: chats.type, minUserId: chats.minUserId, maxUserId: chats.maxUserId })
    .from(chats)
    .where(inArray(chats.id, unique))
  return new Map(rows.map((row) => [row.id, row]))
}

/** Encodes schedules for one viewer, loading the chats their peers need in one query. */
export async function encodeSchedules(rows: DbSchedule[], viewerId: number): Promise<Schedule[]> {
  const refs = await chatsById(
    rows.flatMap((row) => [row.chatId, ...(row.forwardFromChatId != null ? [row.forwardFromChatId] : [])]),
  )
  const peer = (chatId: number | null): Peer | undefined => {
    const chat = chatId != null ? refs.get(chatId) : undefined
    return chat ? encodeOutputPeerFromChat(chat, { currentUserId: viewerId }) : undefined
  }
  return rows.flatMap((row) => {
    const chat = refs.get(row.chatId)
    if (!chat) return []
    return [encodeSchedule(row, { viewerId, chat, forwardPeer: peer(row.forwardFromChatId) })]
  })
}

/**
 * Durable update to the owner's devices, then a live push. Others who can see a repeating schedule
 * read it when they open the chat's info; they get no live update in this version.
 */
export async function publishSchedule(row: DbSchedule): Promise<void> {
  try {
    const [schedule] = await encodeSchedules([row], row.ownerUserId)
    if (!schedule) return
    const durable = await UserBucketUpdates.enqueue({
      userId: row.ownerUserId,
      update: { oneofKind: "userSchedule", userSchedule: { schedule } },
    })
    const update: Update = {
      seq: durable.seq,
      date: encodeDateStrict(durable.date),
      update: { oneofKind: "schedule", schedule: { schedule } },
    }
    await RealtimeUpdates.pushToUser(row.ownerUserId, [update])
  } catch (error) {
    log.error("Failed to publish a schedule update", { error, scheduleId: row.id })
  }
}

export async function publishScheduleDeleted(ownerUserId: number, scheduleId: number): Promise<void> {
  try {
    const payload = { scheduleId: BigInt(scheduleId) }
    const durable = await UserBucketUpdates.enqueue({
      userId: ownerUserId,
      update: { oneofKind: "userScheduleDeleted", userScheduleDeleted: payload },
    })
    await RealtimeUpdates.pushToUser(ownerUserId, [
      {
        seq: durable.seq,
        date: encodeDateStrict(durable.date),
        update: { oneofKind: "scheduleDeleted", scheduleDeleted: payload },
      },
    ])
  } catch (error) {
    log.error("Failed to publish a schedule deletion", { error, scheduleId })
  }
}
