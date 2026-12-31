import { sendPushNotificationToUser, type PushToUserPayload } from "@in/server/modules/notifications/sendToUser"

type MessageDeletedPushPayload = Extract<PushToUserPayload, { kind: "message_deleted" }>

type SendMessageDeletedPushNotificationToUserInput = {
  userId: number
  threadId: string
  messageIds: string[]
}

/**
 * APNs and FCM reject payloads over 4 KB and the builders drop them. The ids share that budget with
 * the envelope added later (aps, recipientUserId), and for Android they are encrypted, which makes
 * them a third longer.
 */
export const MESSAGE_DELETED_PAYLOAD_BUDGET_BYTES = 2_700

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
