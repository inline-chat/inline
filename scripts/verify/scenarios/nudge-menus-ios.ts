// Nudge and Urgent Nudge on iOS: the ••• menu's tiles, and the menu from holding the chat's avatar or
// name. The other person receives what each one sends.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { drive, type DriverStep } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"

export const scenario: Scenario = {
  name: "nudge-menus-ios",
  title: "iOS: nudge and urgent nudge from the more menu and from holding the avatar",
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

    const hello = `Lunch at noon? ${ctx.runId}`
    const reply = `Sure ${ctx.runId}`
    await proof.step("both have written in the DM, which Urgent Nudge needs", async () => {
      await ensureDm(bob.token, person.userId)
      await bob.actor.client.sendMessage({ userId: person.userId, text: hello })
      const me = await Actor.connect(person.token, person.userId)
      ctx.cleanup(() => me.close())
      await me.client.sendMessage({ userId: bob.userId, text: reply })
    })

    const journey = async (name: string, text: string, steps: DriverStep[]) => {
      await proof.step(name, async () => {
        // Only what arrives from here on counts: two journeys send the same emoji.
        const before = new Set(bob.actor.events)
        const dir = join(proof.dir, name.replaceAll(/\W+/g, "-"))
        const r = drive(app.udid, steps, dir)
        for (const f of readdirSync(dir).filter((f) => f.endsWith(".png"))) proof.attach(f, { file: join(dir, f) })
        proof.expect(r.ok, `driver: ${r.failure}`)
        // The driver blocks this process, so the wait starts once it is done.
        await bob.actor.waitForEvent("message.new", (e) => !before.has(e) && e.message.message === text &&
          Number(e.message.fromId) === person.userId)
      })
    }

    await journey("nudge from the more menu", "👋", [
      { activate: "chat.inline.InlineIOS.debug" },
      { tap: "Bob", timeout: 15 },
      // A DM with older unread messages opens at those, not at the newest one.
      { tapIfPresent: "Scroll to Bottom", timeout: 4 }, { wait: hello, timeout: 10 }, { assertNo: "Send Nudge" }, { shot: "header" },
      { tap: "More" }, { wait: "Nudge", timeout: 5 }, { sleep: 1 }, { shot: "more-menu" }, { tree: "more-menu" },
      { tap: "Nudge" }, { sleep: 2 }, { shot: "more-nudge-sent" },
    ])
    await journey("urgent nudge from the more menu", "🚨", [
      { activate: "chat.inline.InlineIOS.debug" },
      { tap: "More" }, { tap: "Urgent…", timeout: 5 },
      { wait: "Send Urgent Nudge", timeout: 5 }, { sleep: 1 }, { shot: "more-urgent-confirm" },
      { tap: "Send Urgent Nudge" }, { sleep: 2 }, { shot: "more-urgent-sent" },
    ])
    await journey("nudge from holding the avatar", "👋", [
      { activate: "chat.inline.InlineIOS.debug" },
      { press: "Open chat info", duration: 1 }, { wait: "Urgent Nudge…", timeout: 5 }, { sleep: 1 }, { shot: "avatar-menu" },
      { tree: "avatar-menu" }, { tap: "Nudge" }, { sleep: 2 },
    ])
    await journey("urgent nudge from holding the name", "🚨", [
      { activate: "chat.inline.InlineIOS.debug" },
      { press: "Open chat info for Bob", duration: 1 }, { wait: "Urgent Nudge…", timeout: 5 }, { sleep: 1 }, { shot: "name-menu" },
      { tap: "Urgent Nudge…" }, { wait: "Send Urgent Nudge", timeout: 5 }, { sleep: 1 }, { shot: "name-urgent-confirm" },
      { tap: "Send Urgent Nudge" }, { sleep: 2 },
      { tap: "Open chat info" }, { sleep: 2 }, { shot: "tap-opens-info" }, { tree: "info" },
    ])
  },
}
