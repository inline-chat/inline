import { Log } from "@in/server/utils/log"
import { warnLowCredit } from "./creditWarnings"
import { syncTeamBadges } from "./entitlements"
import { recoverPendingCheckouts } from "./recovery"
import { reportOwedRefunds } from "./refunds"
import { checkoutConfig, sweepBilling, sweepTeamSeats, syncSeats } from "./service"
import { recheckStripePlans, stopEndedPlans } from "./stripePlans"

const log = new Log("billing.sweeper")

const SWEEP_INTERVAL_MS = 10 * 60 * 1000
const SEAT_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000
const CREDIT_CHECK_INTERVAL_MS = 60 * 60 * 1000

let timer: ReturnType<typeof setInterval> | undefined
let inFlight: Promise<void> | undefined
let lastSeatSync = 0
let lastCreditCheck = 0

// Each step runs on its own, so a failing seat sync can't hold up paid checkouts.
const step = async (name: string, run: () => Promise<void>) => {
  try {
    await run()
  } catch (error) {
    log.warn("billing sweep step failed", { step: name, error })
  }
}

const tick = async () => {
  // Ask Stripe before anything lapses, and stop what already ended here before it can renew.
  await step("stripe plans", () => recheckStripePlans())
  await step("stop ended plans", () => stopEndedPlans())
  await step("owed refunds", reportOwedRefunds)
  await step("expire", async () => {
    const expired = await sweepBilling()
    if (expired) log.info("billing plans expired", { count: expired })
  })
  if (checkoutConfig() && Date.now() - lastSeatSync >= SEAT_SYNC_INTERVAL_MS) {
    lastSeatSync = Date.now()
    await step("seats", async () => {
      const updated = await syncSeats()
      if (updated) log.info("billing seats synced", { count: updated })
    })
  }
  if (Date.now() - lastCreditCheck >= CREDIT_CHECK_INTERVAL_MS) {
    lastCreditCheck = Date.now()
    await step("low credit", () => warnLowCredit())
  }
  await step("recover", recoverPendingCheckouts)
  await step("annual seats", sweepTeamSeats)
  await step("team badges", async () => { await syncTeamBadges() })
}

/** Expires lapsed plans and keeps per-seat quantities current. Idempotent across servers. */
export function startBillingSweeper(): void {
  if (timer) return
  timer = setInterval(() => {
    if (inFlight) return
    inFlight = tick()
      .catch((error: unknown) => log.warn("billing sweep failed", { error }))
      .finally(() => {
        inFlight = undefined
      })
  }, SWEEP_INTERVAL_MS)
  timer.unref?.()
}

export async function stopBillingSweeper(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  await inFlight
}
