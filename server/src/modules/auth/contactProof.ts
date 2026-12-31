import parsePhoneNumber from "libphonenumber-js"
import { DEMO_CODE, DEMO_CODE2, DEMO_EMAIL, DEMO_EMAIL2 } from "@in/server/env"
import { prelude } from "@in/server/libs/prelude"
import { checkCodeWithinGuessLimit } from "@in/server/modules/auth/codeGuessLimit"
import { verifyEmailLoginChallenge } from "@in/server/modules/auth/emailLoginChallenges"
import {
  getOrCreateUserByEmailForSignup,
  getOrCreateUserByPhoneForSignup,
  getSignupMode,
} from "@in/server/modules/auth/signupInvites"
import { InlineError } from "@in/server/types/errors"
import { normalizeEmail } from "@in/server/utils/normalize"
import { isValidEmail } from "@in/server/utils/validate"

const demoCodesFor = (email: string): (string | undefined)[] => [
  ...(email === DEMO_EMAIL ? [DEMO_CODE] : []),
  ...(email === DEMO_EMAIL2 ? [DEMO_CODE2] : []),
]

export async function verifyEmailAccountProof(input: {
  email: string
  code: string
  challengeToken?: string
  inviteCode?: string
}, ip?: string) {
  if (input.code.length < 6) throw new InlineError(InlineError.ApiError.EMAIL_CODE_INVALID)
  const email = normalizeEmail(input.email)
  if (!isValidEmail(email)) throw new InlineError(InlineError.ApiError.EMAIL_INVALID)
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 1_000))
  const signupMode = await getSignupMode()
  let account: Awaited<ReturnType<typeof getOrCreateUserByEmailForSignup>> | undefined
  const verifyChallenge = () => verifyEmailLoginChallenge({
    email,
    code: input.code,
    challengeToken: input.challengeToken,
  }, async (tx) => {
    account = await getOrCreateUserByEmailForSignup(email, input.inviteCode, tx, signupMode)
  })
  // Emailed codes count their own guesses. A demo code never changes, so its account needs a limit.
  const demoCodes = demoCodesFor(email)
  const verified = demoCodes.length === 0
    ? await verifyChallenge()
    : await checkCodeWithinGuessLimit(
      { contact: { type: "email", value: email }, ip },
      async () => demoCodes.includes(input.code) || await verifyChallenge(),
    )
  if (!verified) throw new InlineError(InlineError.ApiError.EMAIL_CODE_INVALID)
  account ??= await getOrCreateUserByEmailForSignup(email, input.inviteCode)
  if (!account.user) throw new InlineError(InlineError.ApiError.INTERNAL)
  const { user, created } = account
  return { user, created, identifier: email, method: "email" as const }
}

async function isCorrectSmsCode(phoneNumber: string, code: string): Promise<boolean> {
  try {
    return (await prelude.checkCode(phoneNumber, code))?.status === "success"
  } catch (error) {
    // The provider refuses every check, right or wrong, after too many. Count it as a guess.
    if (error instanceof Error && "status" in error && error.status === 429) return false
    throw error
  }
}

export async function verifyPhoneAccountProof(input: {
  phoneNumber: string
  code: string
  inviteCode?: string
}, ip?: string) {
  const parsed = parsePhoneNumber(input.phoneNumber)
  if (!parsed?.isValid()) throw new InlineError(InlineError.ApiError.PHONE_INVALID)
  const phoneNumber = parsed.number
  const verified = await checkCodeWithinGuessLimit(
    { contact: { type: "phone", value: phoneNumber }, ip },
    () => isCorrectSmsCode(phoneNumber, input.code),
  )
  if (!verified) throw new InlineError(InlineError.ApiError.SMS_CODE_INVALID)
  const { user, created } = await getOrCreateUserByPhoneForSignup(phoneNumber, input.inviteCode)
  if (!user) throw new InlineError(InlineError.ApiError.INTERNAL)
  return { user, created, identifier: phoneNumber, method: "phone" as const }
}
