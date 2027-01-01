import { dailyBudgets, refundAuthBudgets, spendAuthBudgets } from "@in/server/modules/auth/otpDeliveryBudget"
import { BotAlerts } from "@in/server/modules/bot-events/alerts"
import { InlineError } from "@in/server/types/errors"

const WRONG_CODES_PER_DAY = 100

/**
 * Limits wrong codes for a contact whose code we do not count per challenge:
 * provider-checked SMS codes and fixed demo codes. The guess is spent before
 * the check so concurrent guesses share one budget, and only wrong codes stay spent.
 */
export async function checkCodeWithinGuessLimit(
  input: { contact: { type: "email" | "phone"; value: string }; ip?: string | undefined },
  isCorrect: () => Promise<boolean>,
): Promise<boolean> {
  const { type, value } = input.contact
  const { own, total } = dailyBudgets(`guess:${type}:${value}`, input.ip, WRONG_CODES_PER_DAY)
  const counts = await spendAuthBudgets([own, total])
  if (!counts) throw new InlineError(InlineError.ApiError.FLOOD)

  let correct = false
  let judged = false
  try {
    correct = await isCorrect()
    judged = true
  } finally {
    // Give the guess back when it was right, or when it was never judged.
    if (correct || !judged) await refundAuthBudgets([own, total])
  }
  if (!correct && counts.get(total.key) === WRONG_CODES_PER_DAY) {
    BotAlerts.signInAbuse({
      contact: input.contact,
      activity: `${WRONG_CODES_PER_DAY} wrong codes in 24 hours`,
      ip: input.ip,
    })
  }
  return correct
}
