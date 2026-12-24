// Selecting several messages on iOS: begun from a message's menu, another one is picked by tapping it, and
// deleting removes both for the other person too.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, drive } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"

export const scenario: Scenario = {
  name: "message-selection-ios",
  title: "iOS: two messages picked together are deleted together, and the rest stay",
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

    const theirs = `Stays put ${ctx.runId}`
    const [first, second] = [`Delete me first ${ctx.runId}`, `Delete me second ${ctx.runId}`]
    await proof.step("Bob sends a message that stays", async () => {
      await ensureDm(bob.token, person.userId)
      return bob.actor.client.sendMessage({ userId: person.userId, text: theirs })
    })

    const device = join(proof.dir, "device")
    await proof.step("the app user sends two messages, picks both and deletes them", () => {
      const r = drive(app.udid, [
        { activate: appBundleId },
        { tap: "Bob", timeout: 15 },
        { wait: theirs, timeout: 15 },
        { clear: true }, { type: first }, { tap: "Send", exact: true, timeout: 5 }, { wait: first, timeout: 10 },
        { type: second }, { tap: "Send", exact: true, timeout: 5 }, { wait: second, timeout: 10 }, { sleep: 2 }, { shot: "chat" },
        { press: first }, { shot: "menu" }, { tree: "menu" }, { tap: "Select", timeout: 5 },
        { wait: "Cancel message selection", timeout: 5 }, { sleep: 1 }, { shot: "one-picked" }, { tree: "one-picked" },
        { tap: second, timeout: 5 }, { sleep: 1 }, { shot: "two-picked" }, { wait: "2 selected", timeout: 5 },
        { tap: "Delete", timeout: 5 }, { sleep: 1 }, { shot: "confirm" }, { tree: "confirm" },
        { tap: "Delete for Everyone", timeout: 5 },
        // The bar goes when the picks are over; `theirs` is under the alert until then.
        { waitGone: "Cancel message selection", timeout: 10 }, { wait: theirs, timeout: 5 },
        { assertNo: first }, { assertNo: second }, { sleep: 1 }, { shot: "deleted" }, { tree: "deleted" },
      ], device)
      for (const name of ["chat", "menu", "one-picked", "two-picked", "confirm", "deleted"]) {
        const file = readdirSync(device).find((f) => f.endsWith(`-${name}.png`))
        if (file) proof.attach(`${name}.png`, { file: join(device, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
    })

    await proof.step("Bob's side loses both", async () => {
      const event = await bob.actor.waitForEvent("message.delete", (e) => e.messageIds.length === 2, 10_000)
      proof.attach("bob-event.json", event)
    })
  },
}
