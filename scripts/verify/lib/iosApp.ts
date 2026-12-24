// Inline Debug on the verify simulator: signed in as a given person, ready for journeys.
import { spawnSync } from "node:child_process"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { appBundleId, boot, drive, ensureSim, install, type DriverStep } from "./sim.ts"
import { outboxDir, sql } from "./stack.ts"

const installed = (udid: string) =>
  spawnSync("xcrun", ["simctl", "get_app_container", udid, appBundleId], { encoding: "utf8" }).status === 0

/** Steps that sign the app in through its own UI when it shows the welcome screen. */
export const signInSteps = (email: string, args: string[] = []): DriverStep[] => [
  { launch: appBundleId, args },
  { if: "Get Started", then: [
    { tap: "Get Started" },
    { tapIfPresent: "Continue with Email", timeout: 4 },
    { type: `${email}\n` },
    { tapIfPresent: "Continue", timeout: 3 },
    { typeFile: join(outboxDir, "codes", `${email}.txt`), timeout: 20 },
    { sleep: 3 },
    { tapIfPresent: "Allow", in: "springboard", timeout: 6 }, // the notification permission alert
  ] },
  // The app reopens the chat it was left in.
  { if: "All Chats", timeout: 10, else: [{ tapIfPresent: "Back", timeout: 5 }] },
  { wait: "All Chats", timeout: 20 },
]

/** Boots the simulator, installs the built app if needed, and signs it in as `email`. `args` start the app, such as
 *  `["-experimental.stickers", "YES"]` to turn an experiment on. */
export const readyApp = (email: string, outDir: string, args: string[] = []) => {
  const udid = boot(ensureSim())
  if (!installed(udid)) install(udid)
  // A stale code from an earlier sign-in must not be typed.
  rmSync(join(outboxDir, "codes", `${email}.txt`), { force: true })
  const result = drive(udid, signInSteps(email, args), outDir)
  if (!result.ok) throw new Error(`sign-in failed: ${result.failure} (${result.log})`)
  // The app keeps its account across runs: one signed in as someone else would pass the steps above.
  const [row] = sql(`select count(*) from sessions s join users u on u.id = s.user_id
    where u.email = '${email.replace(/'/g, "''")}' and s.client_type = 'ios' and s.revoked is null`)
  if (!row || Number(row[0]) === 0) {
    throw new Error(`the app is signed in, but not as ${email}: sign out in the app or run \`bun run verify sim delete\``)
  }
  return { udid, result }
}

/** The app's push session for a user: the newest iOS session with a device token and content key. */
export const iosPushSession = (userId: number) => {
  const [row] = sql(`select id from sessions where user_id = ${Number(userId)} and client_type = 'ios'
    and revoked is null and apple_push_token_encrypted is not null and push_content_key_public is not null
    order by id desc limit 1`)
  return row ? Number(row[0]) : undefined
}

