import type { SetChatAutoDeleteInput, SetChatAutoDeleteResult } from "@inline-chat/protocol/core"
import { Functions } from "@in/server/functions"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import type { HandlerContext } from "@in/server/realtime/types"

export const setChatAutoDeleteHandler = async (
  input: SetChatAutoDeleteInput,
  handlerContext: HandlerContext,
): Promise<SetChatAutoDeleteResult> => {
  if (!input.peerId) {
    throw RealtimeRpcError.BadRequest()
  }

  const result = await Functions.messages.setChatAutoDelete(
    { peer: input.peerId, period: input.period },
    { currentUserId: handlerContext.userId, currentSessionId: handlerContext.sessionId },
  )
  return { updates: result.updates }
}
