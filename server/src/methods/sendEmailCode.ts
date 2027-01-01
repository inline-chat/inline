import { assertOtpDeliveryAllowed } from "@in/server/modules/auth/otpDeliveryBudget"
import { db } from "@in/server/db"
import { eq } from "drizzle-orm"
import { users } from "@in/server/db/schema"
import { isValidEmail } from "@in/server/utils/validate"
import { InlineError } from "@in/server/types/errors"
import { normalizeEmail } from "@in/server/utils/normalize"
import { Type } from "@sinclair/typebox"
import type { Static } from "@sinclair/typebox"
import type { UnauthenticatedHandlerContext } from "@in/server/controllers/helpers"
import { sendEmail } from "@in/server/utils/email"
import { issueEmailLoginChallenge } from "@in/server/modules/auth/emailLoginChallenges"
import { assertNewSignupAllowed, isInviteCodeRequired, isLoginUser } from "@in/server/modules/auth/signupInvites"
import { BotAlerts } from "@in/server/modules/bot-events/alerts"
import { normalizeAuthClientType, requestingAppName } from "@in/server/modules/auth/clientType"

export const Input = Type.Object({
  email: Type.String(),
  deviceId: Type.Optional(Type.String()),
  clientType: Type.Optional(Type.String()),
  clientVersion: Type.Optional(Type.String()),
  osVersion: Type.Optional(Type.String()),
  deviceName: Type.Optional(Type.String()),
})

export const Response = Type.Object({
  existingUser: Type.Boolean(),
  needsInviteCode: Type.Boolean(),
  challengeToken: Type.Optional(Type.String()),
})

export const handler = async (
  input: Static<typeof Input>,
  context: UnauthenticatedHandlerContext,
  /** Pass false when `clientType` isn't the app the person is using, as when connecting another tool. */
  { nameApp = true }: { nameApp?: boolean } = {},
): Promise<Static<typeof Response>> => {
  try {
    const clientType = normalizeAuthClientType(input.clientType, "sendEmailCode")
    const email = normalizeEmail(input.email)

    if (isValidEmail(email) === false) {
      throw new InlineError(InlineError.ApiError.EMAIL_INVALID)
    }

    let existingUsers = await db.select().from(users).where(eq(users.email, email)).limit(1)
    let user = existingUsers[0]
    if (user?.deleted === true) {
      throw new InlineError(InlineError.ApiError.USER_DEACTIVATED)
    }
    await assertNewSignupAllowed(user)
    let existingUser = isLoginUser(user)
    let needsInviteCode = await isInviteCodeRequired(user)
    let firstName = user?.firstName ?? undefined

    await assertOtpDeliveryAllowed({ channel: "email", contact: email, ip: context.ip })

    // store challenge-scoped code
    const { code, challengeToken } = await issueEmailLoginChallenge({ email })

    await sendEmailCode(email, code, firstName, existingUser, nameApp ? requestingAppName(clientType) : undefined)

    BotAlerts.authAttempt({
      kind: user?.pendingSetup === true ? "signup" : existingUser ? "login" : "signup",
      contact: { type: "email", value: email },
      existing: Boolean(user),
      source: context.source,
      ip: context.ip,
      device: {
        deviceName: input.deviceName,
        deviceId: input.deviceId,
        clientType,
        clientVersion: input.clientVersion,
        osVersion: input.osVersion,
      },
      userId: user?.id,
      needsInviteCode,
    })

    return { existingUser, needsInviteCode, challengeToken }
  } catch (error) {
    if (error instanceof InlineError) {
      throw error
    }
    throw new InlineError(
      InlineError.ApiError.INTERNAL,
      { cause: error },
    )
  }
}

const sendEmailCode = async (
  email: string,
  code: string,
  firstName: string | undefined,
  existingUser: boolean,
  requestedBy: string | undefined,
) => {
  await sendEmail({
    to: email,
    content: {
      template: "code",
      variables: {
        code,
        firstName,
        isExistingUser: existingUser,
        requestedBy,
      },
    },
  })
}
