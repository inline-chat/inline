import { Method, type RevokeSessionInput, type RevokeSessionResult } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { revokeSession } from "@in/server/modules/sessions/revokeSession"
import { isEstablishedSession } from "@in/server/modules/sessions/establishedSession"
import { db } from "@in/server/db"
import { sessions } from "@in/server/db/schema"
import { eq } from "drizzle-orm"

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

  // A session signed in less than a day ago can't sign out the others, so a
  // device approved by mistake can't lock the owner out (Telegram's rule).
  const [caller] = await db.select({ id: sessions.id, date: sessions.date }).from(sessions)
    .where(eq(sessions.id, handlerContext.sessionId)).limit(1)
  if (!caller || !(await isEstablishedSession({ id: caller.id, userId: handlerContext.userId, date: caller.date }))) {
    throw RealtimeRpcError.BadRequestWithReason("session_too_new")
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
