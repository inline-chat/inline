import { sendPushNotificationToUser, type PushToUserPayload } from "@in/server/modules/notifications/sendToUser"

type MessageDeletedPushPayload = Extract<PushToUserPayload, { kind: "message_deleted" }>

type SendMessageDeletedPushNotificationToUserInput = {
  userId: number
  threadId: string
  messageIds: string[]
}

/**
 * APNs rejects payloads over 4 KB and the builder drops them. The ids share that budget with
 * the envelope added later (aps, recipientUserId), so each payload keeps 512 bytes of headroom.
 */
export const MESSAGE_DELETED_PAYLOAD_BUDGET_BYTES = 3_584

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")

/** Splits one deletion into payloads whose serialized JSON fits the budget, each id once. */
export const messageDeletedPayloads = (
  threadId: string,
  messageIds: string[],
  budgetBytes = MESSAGE_DELETED_PAYLOAD_BUDGET_BYTES,
): MessageDeletedPushPayload[] => {
  const emptyBytes = jsonBytes({ kind: "message_deleted", threadId, messageIds: [] } satisfies MessageDeletedPushPayload)
  const payloads: MessageDeletedPushPayload[] = []
  let current: string[] = []
  let currentBytes = emptyBytes

  for (const id of new Set(messageIds)) {
    // A JSON array grows by the encoded element plus a comma after the first element.
    const idBytes = jsonBytes(id)
    if (current.length > 0 && currentBytes + idBytes + 1 > budgetBytes) {
      payloads.push({ kind: "message_deleted", threadId, messageIds: current })
      current = []
      currentBytes = emptyBytes
    }
    currentBytes += current.length === 0 ? idBytes : idBytes + 1
    current.push(id)
  }

  if (current.length > 0) payloads.push({ kind: "message_deleted", threadId, messageIds: current })
  return payloads
}

export const sendMessageDeletedPushNotificationToUser = async ({
  userId,
  threadId,
  messageIds,
}: SendMessageDeletedPushNotificationToUserInput) => {
  for (const payload of messageDeletedPayloads(threadId, messageIds)) {
    await sendPushNotificationToUser({ userId, payload })
  }
}
