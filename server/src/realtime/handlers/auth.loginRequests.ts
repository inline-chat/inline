import type {
  AcceptLoginRequestInput,
  AcceptLoginRequestResult,
  GetLoginRequestInput,
  GetLoginRequestResult,
} from "@inline-chat/protocol/core"
import { SessionsModel } from "@in/server/db/models/sessions"
import {
  acceptLoginRequest,
  DeviceApprovalError,
  getLoginRequestForApproval,
} from "@in/server/modules/auth/deviceApproval"
import { InMemoryRateLimiter } from "@in/server/modules/oauth/rateLimiter"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { encodeSession } from "@in/server/realtime/handlers/user.getSessions"
import type { HandlerContext } from "@in/server/realtime/types"

const limiter = new InMemoryRateLimiter({ capacity: 10_000 })

const limit = (context: HandlerContext, kind: "get" | "accept") => {
  const rate = limiter.consume({
    key: `login-request-${kind}:${context.sessionId}`,
    nowMs: Date.now(),
    rule: { max: kind === "get" ? 20 : 10, windowMs: 60_000 },
  })
  if (!rate.allowed) throw RealtimeRpcError.RateLimit(rate.retryAfterSeconds)
}

const linkOf = (ref: GetLoginRequestInput["ref"] | AcceptLoginRequestInput["ref"]): string => {
  if (ref.oneofKind !== "link") throw RealtimeRpcError.BadRequest()
  return ref.link
}

const toRpcError = (error: unknown): unknown =>
  error instanceof DeviceApprovalError ? RealtimeRpcError.BadRequestWithReason(error.reason) : error

const approverOf = (context: HandlerContext) => ({
  userId: context.userId,
  sessionId: context.sessionId,
  isBot: context.isBot,
  ip: context.ip,
})

export async function getLoginRequestHandler(
  input: GetLoginRequestInput,
  context: HandlerContext,
): Promise<GetLoginRequestResult> {
  limit(context, "get")
  try {
    const info = await getLoginRequestForApproval({ link: linkOf(input.ref), approver: approverOf(context) })
    return {
      request: {
        clientType: info.clientType,
        ...(info.deviceName ? { deviceName: info.deviceName } : {}),
        ...(info.clientVersion ? { clientVersion: info.clientVersion } : {}),
        ...(info.osVersion ? { osVersion: info.osVersion } : {}),
        startedAt: BigInt(Math.floor(info.startedAt.getTime() / 1_000)),
        sameNetwork: info.sameNetwork,
      },
    }
  } catch (error) {
    throw toRpcError(error)
  }
}

export async function acceptLoginRequestHandler(
  input: AcceptLoginRequestInput,
  context: HandlerContext,
): Promise<AcceptLoginRequestResult> {
  limit(context, "accept")
  const accepted = await acceptLoginRequest({ link: linkOf(input.ref), approver: approverOf(context) })
    .catch((error: unknown) => { throw toRpcError(error) })
  // Same shape as GetSessions, so the app can list it and undo with RevokeSession.
  const session = await SessionsModel.getById(accepted.sessionId)
  return { session: encodeSession(session, context.sessionId) }
}
