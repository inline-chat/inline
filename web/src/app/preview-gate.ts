/**
 * Inline on the web is an internal preview, for the team only (Mo, 7 December
 * 2026: "strictly experimental for our dev only"). Against the production API
 * the sign-in model refuses an account outside the team: its new session is
 * revoked before it is saved and the sign-in screen says it is an internal
 * preview (`admitAccount`, error `notAdmitted`). It never reaches the shell.
 * Development against a local server is not gated. The check is in the
 * sign-in flows chunk's path, so it adds nothing to first paint but the call.
 *
 * This keeps other accounts out of the app; it is not access control for any
 * data (each account still reads only its own, through the API).
 */

/** Mo and Dena. */
const TEAM_USER_IDS: readonly string[] = ["1600", "1900"]

export const isTeamAccount = (userId: string): boolean => TEAM_USER_IDS.includes(userId)

/** The account check for an API, or `undefined` (every account) when it is not production. */
export const previewGate = (apiBaseUrl: string): ((userId: string) => boolean) | undefined =>
  apiBaseUrl.startsWith("https://api.inline.chat") ? isTeamAccount : undefined
