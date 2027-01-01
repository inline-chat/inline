import { Method, type RevokeSessionInput, type RevokeSessionResult } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Log } from "@in/server/utils/log"
import { revokeSession } from "@in/server/modules/sessions/revokeSession"
import { maySignOut } from "@in/server/modules/sessions/establishedSession"
import { emailSignOutLink } from "@in/server/modules/sessions/signOutLink"

const log = new Log("realtime.revokeSession")

export const method = Method.REVOKE_SESSION

export const revokeSessionHandler = async (
  input: RevokeSessionInput,
  handlerContext: HandlerContext,
): Promise<RevokeSessionResult> => {
  const sessionId = Number(input.sessionId)

  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw RealtimeRpcError.BadRequest()
  }

  if (sessionId === handlerContext.sessionId) {
    throw RealtimeRpcError.BadRequest()
  }

  // The apps match these reasons, to say to check the email or to wait.
  const { userId, sessionId: callerSessionId } = handlerContext
  if (!(await maySignOut({ userId, callerSessionId, targetSessionId: sessionId }))) {
    const emailed = await emailSignOutLink({ userId, callerSessionId, targetSessionId: sessionId })
    log.info("Refused to sign out another device: signed in too recently", { userId, callerSessionId, emailed })
    throw RealtimeRpcError.BadRequestWithReason(emailed ? "session_too_new_check_email" : "session_too_new")
  }

  const result = await revokeSession({
    actor: "user",
    actorUserId: handlerContext.userId,
    targetUserId: handlerContext.userId,
    sessionId,
  })

  if (!result.session) {
    throw RealtimeRpcError.BadRequest()
  }

  return {
    revoked: result.revoked,
    alreadyRevoked: result.alreadyRevoked,
  }
}
