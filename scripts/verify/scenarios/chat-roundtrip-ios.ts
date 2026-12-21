// Chat round trip on iOS, the template for chat UI changes: another person (an SDK client) DMs the
// app's user, the message shows in the real app, and a reply typed in the real composer reaches them.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { drive } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"

export const scenario: Scenario = {
  name: "chat-roundtrip-ios",
  title: "iOS: a DM shows in the app and a reply from the composer reaches the sender",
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
    await proof.step("Bob sends a DM", async () => {
      await ensureDm(bob.token, person.userId)
      return bob.actor.client.sendMessage({ userId: person.userId, text: hello })
    })

    const reply = `Sounds good ${ctx.runId}`
    const device = join(proof.dir, "device")
    await proof.step("the app shows it; the app user replies from the composer", () => {
      const r = drive(app.udid, [
        { activate: "chat.inline.InlineIOS.debug" },
        { tap: "Bob", timeout: 15 },
        { wait: hello, timeout: 10 }, { shot: "chat" },
        { clear: true }, { type: reply },
        { tree: "composer" },
        // The send button has no accessibility label yet; UIKit names it after its "arrow.up" symbol.
        { tap: "Up", timeout: 5 },
        { wait: reply, timeout: 10 }, { sleep: 1 }, { shot: "sent" },
      ], device)
      for (const name of ["chat", "sent"]) {
        const file = readdirSync(device).find((f) => f.endsWith(`-${name}.png`))
        if (file) proof.attach(`${name}.png`, { file: join(device, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
    })

    await proof.step("Bob receives the reply", async () => {
      const event = await bob.actor.waitForEvent("message.new", (e) => e.message.message === reply, 15_000)
      proof.attach("bob-event.json", event)
      proof.expect(Number(event.message.fromId) === person.userId, "reply from the wrong user", event.message.fromId)
    })
  },
}
