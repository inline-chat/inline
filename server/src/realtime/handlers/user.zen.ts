import type {
  EndZenResult,
  RenewZenInput,
  RenewZenResult,
  StartZenInput,
  StartZenResult,
} from "@inline-chat/protocol/core"
import { endZen, renewZen, startZen } from "@in/server/functions/user.zen"
import type { HandlerContext } from "@in/server/realtime/types"

const functionContext = (context: HandlerContext) => ({
  currentSessionId: context.sessionId,
  currentUserId: context.userId,
})

export const startZenHandler = async (input: StartZenInput, context: HandlerContext): Promise<StartZenResult> => ({
  zen: await startZen(input, functionContext(context)),
})

export const renewZenHandler = async (input: RenewZenInput, context: HandlerContext): Promise<RenewZenResult> => ({
  zen: await renewZen(input, functionContext(context)),
})

export const endZenHandler = async (context: HandlerContext): Promise<EndZenResult> => {
  await endZen(functionContext(context))
  return {}
}
