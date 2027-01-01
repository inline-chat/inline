const MINUTE = 60_000
const HOUR = 60 * MINUTE

type AbuseSignalSettings = {
  /** Reads as "<title>: 3 in 60 min" in the alert. */
  title: string
  /** Alerts when the count reaches this within the window. In dollars when `unit` is "usd". */
  alertAt: number
  within: number
  /** Count each caller on its own, or everyone together. */
  per: "caller" | "everyone"
  /** What to do about it, shown in the alert. */
  next: string
  unit?: "usd"
  /** Turns this alert off. */
  off?: true
}

/** After an alert, the same one stays quiet this long, then repeats if it goes on. */
export const REPEAT_ALERT_AFTER = 2 * HOUR

/**
 * Every abuse alert and when it goes off. Change a number here and deploy; nothing else needs
 * editing. Alerts go to the Inline alerts chat, Telegram and, through Sentry, email.
 *
 * Expect to adjust these. Each server process counts on its own.
 */
export const ABUSE_SIGNALS = {
  adminSignIn: {
    title: "failed admin sign-ins",
    alertAt: 3,
    within: HOUR,
    per: "everyone",
    next: "If this isn't you, check your admin sign-in emails for one you don't recognise.",
  },
  aiSpend: {
    title: "AI spend",
    alertAt: 1,
    unit: "usd",
    within: HOUR,
    per: "everyone",
    next: "Look for one account translating or transcribing a lot.",
  },
  // Answers with 401, 403, 420 or 429.
  refusedRequests: {
    title: "refused requests from everyone",
    alertAt: 500,
    within: HOUR,
    per: "everyone",
    next: "Someone is trying doors, or an app is stuck retrying. Sentry traces show which address was called.",
  },
  // No Inline app looks people up before signing in.
  signedOutLookup: {
    title: "people looked up without an account",
    alertAt: 10,
    within: 10 * MINUTE,
    per: "everyone",
    next: "Someone may be copying the list of users. Block the address in Cloudflare.",
  },
  // Counts different tokens, so one app stuck on an old token never reaches it.
  tokenGuessing: {
    title: "different invalid tokens tried",
    alertAt: 20,
    within: 10 * MINUTE,
    per: "caller",
    next: "Block the address in Cloudflare.",
  },
  connectionFlood: {
    title: "refused realtime connections",
    alertAt: 50,
    within: 10 * MINUTE,
    per: "caller",
    next: "A flood, or an app stuck reconnecting. Block the address in Cloudflare if it goes on.",
  },
  // Past the limit on HTTP requests per address.
  requestFlood: {
    title: "refused HTTP requests",
    alertAt: 50,
    within: 10 * MINUTE,
    per: "caller",
    next: "Block the address in Cloudflare if it goes on.",
  },
  limitHit: {
    title: "calls refused by a limit",
    alertAt: 30,
    within: 10 * MINUTE,
    per: "caller",
    next: "Look at what this caller is doing. It can also be a bug in an app.",
  },
  newAccounts: {
    title: "new accounts",
    alertAt: 20,
    within: HOUR,
    per: "everyone",
    next: "Look at the new people in admin. Turn on invite-only sign-up if they are fake.",
  },
  // Each one can send an email with text the inviter chose.
  invites: {
    title: "invites sent",
    alertAt: 20,
    within: HOUR,
    per: "caller",
    next: "Check the space's name and who was invited. Deactivate the account if it is spam.",
  },
  newDirectMessages: {
    title: "new direct chats opened",
    alertAt: 15,
    within: HOUR,
    per: "caller",
    next: "Likely spam to strangers. Deactivate the account if so.",
  },
  messageFlood: {
    title: "messages sent",
    alertAt: 300,
    within: 10 * MINUTE,
    per: "caller",
    next: "Check the account, or the owner if it is a bot.",
  },
  forgedBilling: {
    title: "billing notices with a bad signature",
    alertAt: 5,
    within: HOUR,
    per: "everyone",
    next: "Forged, or the checkout service's secret no longer matches. Real payments fail in the second case.",
  },
} as const satisfies Record<string, AbuseSignalSettings>

export type AbuseSignal = keyof typeof ABUSE_SIGNALS

export const abuseSignalSettings = (signal: AbuseSignal): AbuseSignalSettings => ABUSE_SIGNALS[signal]
