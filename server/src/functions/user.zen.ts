import type { Zen } from "@inline-chat/protocol/core"
import type { FunctionContext } from "@in/server/functions/_types"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { sendBadgeToUser } from "@in/server/modules/notifications/sendToUser"
import { ZEN_MAX_SECONDS, zenState } from "@in/server/modules/notifications/zen"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { Log } from "@in/server/utils/log"

const log = new Log("functions.zen")

export const startZen = async (input: { seconds: number }, context: FunctionContext): Promise<Zen> => {
  const zen = available(await zenState.start(context.currentUserId, checkedSeconds(input.seconds)))
  await tellOtherDevices(zen, context)
  updateBadge(context.currentUserId)
  return zen
}

export const renewZen = async (input: { seconds: number }, context: FunctionContext): Promise<Zen> => {
  const zen = available(await zenState.renew(context.currentUserId, checkedSeconds(input.seconds)))
  // The others would let it end at the earlier time.
  if (zen.until > 0n) await tellOtherDevices(zen, context)
  return zen
}

export const endZen = async (context: FunctionContext): Promise<void> => {
  const wasOn = available(await zenState.end(context.currentUserId))
  if (!wasOn) return
  await tellOtherDevices({ until: 0n }, context)
  updateBadge(context.currentUserId)
}

const checkedSeconds = (seconds: number): number => {
  if (seconds <= 0 || seconds > ZEN_MAX_SECONDS) throw RealtimeRpcError.BadRequest()
  return seconds
}

const available = <T>(value: T | undefined): T => {
  if (value === undefined) throw RealtimeRpcError.ServiceUnavailable()
  return value
}

const tellOtherDevices = (zen: Zen, context: FunctionContext): Promise<void> =>
  RealtimeUpdates.pushToUser(
    context.currentUserId,
    [{ update: { oneofKind: "zen", zen: { zen } } }],
    { skipSessionId: context.currentSessionId },
  )

/** The number on the iPhone's icon goes and returns with Zen, also while the app is closed. */
const updateBadge = (userId: number): void => {
  applicationBackgroundWork.track(
    sendBadgeToUser(userId).catch((error: unknown) => {
      log.warn("Could not update the badge after Zen changed", { userId, error })
    }),
  )
}
