import parsePhoneNumber from "libphonenumber-js"
import { DEMO_CODE, DEMO_CODE2, DEMO_EMAIL, DEMO_EMAIL2 } from "@in/server/env"
import { prelude } from "@in/server/libs/prelude"
import { verifyEmailLoginChallenge } from "@in/server/modules/auth/emailLoginChallenges"
import { withAsciiDigits } from "@in/server/modules/auth/loginCodeDigits"
import {
  getOrCreateUserByEmailForSignup,
  getOrCreateUserByPhoneForSignup,
  getSignupMode,
} from "@in/server/modules/auth/signupInvites"
import { InlineError } from "@in/server/types/errors"
import { normalizeEmail } from "@in/server/utils/normalize"
import { isValidEmail } from "@in/server/utils/validate"

export async function verifyEmailAccountProof(input: {
  email: string
  code: string
  challengeToken?: string
  inviteCode?: string
}) {
  const code = withAsciiDigits(input.code)
  if (code.length < 6) throw new InlineError(InlineError.ApiError.EMAIL_CODE_INVALID)
  const email = normalizeEmail(input.email)
  if (!isValidEmail(email)) throw new InlineError(InlineError.ApiError.EMAIL_INVALID)
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 1_000))
  const demo = (email === DEMO_EMAIL && code === DEMO_CODE) ||
    (email === DEMO_EMAIL2 && code === DEMO_CODE2)
  let account: Awaited<ReturnType<typeof getOrCreateUserByEmailForSignup>> | undefined
  if (demo) {
    account = await getOrCreateUserByEmailForSignup(email, input.inviteCode)
  } else {
    const signupMode = await getSignupMode()
    const verified = await verifyEmailLoginChallenge({
      email,
      code,
      challengeToken: input.challengeToken,
    }, async (tx) => {
      account = await getOrCreateUserByEmailForSignup(email, input.inviteCode, tx, signupMode)
    })
    if (!verified) throw new InlineError(InlineError.ApiError.EMAIL_CODE_INVALID)
  }
  if (!account?.user) throw new InlineError(InlineError.ApiError.INTERNAL)
  const { user, created } = account
  return { user, created, identifier: email, method: "email" as const }
}

export async function verifyPhoneAccountProof(input: {
  phoneNumber: string
  code: string
  inviteCode?: string
}) {
  const parsed = parsePhoneNumber(input.phoneNumber)
  if (!parsed?.isValid()) throw new InlineError(InlineError.ApiError.PHONE_INVALID)
  const phoneNumber = parsed.number
  const response = await prelude.checkCode(phoneNumber, withAsciiDigits(input.code))
  if (response?.status !== "success") throw new InlineError(InlineError.ApiError.SMS_CODE_INVALID)
  const { user, created } = await getOrCreateUserByPhoneForSignup(phoneNumber, input.inviteCode)
  if (!user) throw new InlineError(InlineError.ApiError.INTERNAL)
  return { user, created, identifier: phoneNumber, method: "phone" as const }
}
