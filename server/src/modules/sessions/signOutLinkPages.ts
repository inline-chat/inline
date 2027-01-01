import { eq } from "drizzle-orm"
import { db } from "@in/server/db"
import { users, type DbSession } from "@in/server/db/schema"
import { authPageResponse, escapeHtml } from "@in/server/modules/auth/authPage"
import { revokeSession } from "./revokeSession"
import { describeDevice, formatDate, readSignOutToken, signOutDevices } from "./signOutLink"
import { Log } from "@in/server/utils/log"

const log = new Log("sessions.signOutLink")
const trust = "Inline never asks you to share codes or links with anyone."

const statusPage = (title: string, message: string, status = 200): Response =>
  authPageResponse(status, { title, body: `<div class="status"><p class="intro">${escapeHtml(message)}</p></div>`, trust })

const expiredPage = (): Response =>
  statusPage("This link has expired", "Ask again from your device list in Inline.", 400)

const facts = (session: DbSession, timeZone: string | null | undefined, options?: { time: boolean }): string => {
  const { app, signedIn } = describeDevice(session, timeZone, options)
  const rows = [
    ["App", app],
    ["Signed in", signedIn],
    ["Last used", session.lastActive ? formatDate(session.lastActive, timeZone, options) : undefined],
  ]
  return `<dl class="facts">${rows
    .map(([name, value]) => value ? `<div><dt>${name}</dt><dd>${escapeHtml(value)}</dd></div>` : "").join("")}</dl>`
}

/**
 * Only asks. Mail scanners open links by themselves, so nothing is signed out until a button is
 * pressed. Both answers look alike: a thief may have asked, and then "yes" is the wrong one.
 */
export async function handleSignOutLinkGet(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token") ?? ""
  const link = readSignOutToken(token)
  if (!link) return expiredPage()
  const { caller, target } = await signOutDevices(link)
  if (!target || target.revoked) return statusPage("Already signed out", "That device is no longer signed in to your account.")

  const [user] = await db.select({ timeZone: users.timeZone }).from(users).where(eq(users.id, link.userId)).limit(1)
  const button = (choice: "target" | "caller", label: string) =>
    `<form method="post" action="/v1/auth/sign-out"><input type="hidden" name="token" value="${escapeHtml(token)}"><input type="hidden" name="device" value="${choice}"><button class="secondary">${label}</button></form>`
  const other = `<p class="section-label">Other device</p>${facts(target, user?.timeZone)}`

  // Still offered: someone holding a stolen device may have signed out the new one first.
  if (!caller || caller.revoked) {
    return authPageResponse(200, {
      title: "The new device is already signed out",
      body: `<p class="intro">If you didn’t ask for this, you’re done and can close this page. If you did, you can still sign out the other device.</p>
${other}
${button("target", "Sign out the other device")}`,
      trust,
    })
  }
  return authPageResponse(200, {
    title: "Did you ask for this?",
    body: `<p class="intro">A new device asked to sign out another device on your account.</p>
<p class="section-label">New device</p>${facts(caller, user?.timeZone, { time: true })}
${other}
${button("target", "Yes, sign out the other device")}
${button("caller", "No, sign out the new device")}`,
    trust,
  })
}

export async function handleSignOutLinkConfirm(_request: Request, body: unknown): Promise<Response> {
  const value = (key: string): string => {
    const field = body instanceof FormData ? body.get(key) : (body as Record<string, unknown> | null | undefined)?.[key]
    return typeof field === "string" ? field : ""
  }
  const link = readSignOutToken(value("token"))
  const choice = value("device")
  if (!link || (choice !== "target" && choice !== "caller")) return expiredPage()

  const { caller, target } = await signOutDevices(link)
  const session: DbSession | undefined = choice === "target" ? target : caller
  if (session) {
    await revokeSession({ actor: "user", actorUserId: link.userId, targetUserId: link.userId, sessionId: session.id })
    log.info("Signed out a device from an emailed link", { userId: link.userId, choice })
  }
  return choice === "target"
    ? statusPage("Signed out", "The other device is no longer signed in to your account. You can close this page.")
    : statusPage("Signed out", "The new device is no longer signed in. Check your device list in Inline for anything else you don’t recognize, and never share your sign-in codes.")
}
