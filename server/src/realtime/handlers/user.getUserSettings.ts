import { type GetUserSettingsInput, type GetUserSettingsResult } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { Functions } from "@in/server/functions"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { zenState } from "@in/server/modules/notifications/zen"

export const getUserSettingsHandler = async (
  input: GetUserSettingsInput,
  handlerContext: HandlerContext,
): Promise<GetUserSettingsResult> => {
  const result = await Functions.user.getUserSettings(
    {},
    {
      currentUserId: handlerContext.userId,
      currentSessionId: handlerContext.sessionId,
    },
  )

  return {
    userSettings: Encoders.userSettings({ general: result.general }),
    zen: await zenState.get(handlerContext.userId),
  }
}
