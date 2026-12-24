// Search inside a chat on iOS: opened from the chat's menu, its matches are listed and stepped through,
// and closing it gives the composer back. A message that arrives under the matches stays unread until they go.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn, waitFor } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, driveInBackground, type DriverStep } from "../lib/sim.ts"
import { sql } from "../lib/stack.ts"
import type { Scenario } from "../lib/scenario.ts"

export const scenario: Scenario = {
  name: "chat-search-ios",
  title: "iOS: searching a chat lists its matches, steps through them and gives the composer back",
  async run(proof, ctx) {
    const person = await proof.step("app user account", () => signIn(ctx.email("person"), { firstName: "Verify" }))
    const bob = await proof.step("Bob signs in and connects (SDK client)", async () => {
      const account = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      return { ...account, actor }
    })
    const app = await proof.step("Inline Debug on the simulator is signed in as the app user", () => {
      const ready = readyApp(ctx.email("person"), join(proof.dir, "signin"))
      return { udid: ready.udid }
    })

    const word = `lantern${ctx.runId.replace(/[^a-z0-9]/gi, "").toLowerCase()}`
    const send = async (text: string) =>
      Number((await bob.actor.client.sendMessage({ userId: person.userId, text })).messageId)
    /** The newest message the server counts as read by the app user. */
    const readThrough = () => Number(sql(
      `select coalesce(read_inbox_max_id, 0) from dialogs where user_id=${person.userId} and peer_user_id=${bob.userId}`,
    )[0]?.[0] ?? 0)

    const newest = await proof.step("Bob sends two messages with the word, far apart", async () => {
      await ensureDm(bob.token, person.userId)
      await send(`The first ${word} is on the shelf`)
      for (let i = 1; i <= 30; i++) await send(`Filler message ${i}`)
      return send(`The second ${word} is by the door`)
    })

    const device = join(proof.dir, "device")
    const steps: DriverStep[] = [
      { activate: appBundleId },
      { tap: "Bob", timeout: 15 },
      { wait: "Message", timeout: 15 }, { sleep: 1 }, { shot: "chat" },
      // The chat opens at its first unread message. Only a list at the newest one would read what arrives next.
      { tap: "Scroll to Bottom", timeout: 5 }, { sleep: 2 }, { shot: "newest" },
      { tap: "More", timeout: 5 }, { shot: "menu" }, { tap: "Search", timeout: 5 },
      { wait: "Close Search", timeout: 5 }, { type: word },
      { sleep: 2 }, { tree: "results" }, { shot: "results" },
      // Bob writes while the matches cover the chat.
      { sleep: 12 }, { shot: "still-results" },
      { tap: `The first ${word}`, timeout: 10 },
      { sleep: 2 }, { wait: `The first ${word}`, timeout: 5 }, { shot: "older-match" }, { tree: "older-match" },
      { tap: "Newer Match", timeout: 5 }, { sleep: 2 },
      { wait: `The second ${word}`, timeout: 5 }, { shot: "newer-match" },
      // Nothing is touched while the host checks what landing here read.
      { sleep: 8 },
      { tap: "Close Search", timeout: 5 },
      { waitGone: "Close Search", timeout: 5 }, { sleep: 1 }, { shot: "closed" }, { tree: "closed" },
      // The composer is back, and sends.
      { clear: true }, { type: `Found it ${ctx.runId}` }, { tap: "Send", exact: true, timeout: 5 },
      { wait: `Found it ${ctx.runId}`, timeout: 10 },
    ]
    const driver = await proof.step("the app opens the chat and lists both matches", async () => {
      const d = driveInBackground(app.udid, steps, device)
      await d.reached(steps.findIndex((step) => "shot" in step && step.shot === "results"))
      await waitFor("the open chat to be read", () => readThrough() >= newest)
      return d
    })

    const covered = await proof.step("a message that arrives under the matches stays unread", async () => {
      const id = await send("Sent while you were searching")
      await Bun.sleep(7000)
      const read = readThrough()
      proof.expect(read < id, "read under the matches", { message: id, readThrough: read })
      return id
    })

    await proof.step("it is read when a jump lands where it shows, before anything else is touched", async () => {
      await driver.reached(steps.findIndex((step) => "shot" in step && step.shot === "newer-match"))
      await waitFor("the message the jump landed on to be read", () => readThrough() >= covered, 6_000)
    })

    await proof.step("the app closes the search and sends", async () => {
      const r = await driver.done
      for (const name of ["chat", "newest", "menu", "results", "still-results", "older-match", "newer-match", "closed"]) {
        const file = readdirSync(device).find((f) => f.endsWith(`-${name}.png`))
        if (file) proof.attach(`${name}.png`, { file: join(device, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
    })
  },
}
