// Search inside a chat on iOS: opened from the chat's menu, its matches are listed and stepped through,
// and closing it gives the composer back.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, drive } from "../lib/sim.ts"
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
    await proof.step("Bob sends two messages with the word, far apart", async () => {
      await ensureDm(bob.token, person.userId)
      const send = (text: string) => bob.actor.client.sendMessage({ userId: person.userId, text })
      await send(`The first ${word} is on the shelf`)
      for (let i = 1; i <= 30; i++) await send(`Filler message ${i}`)
      await send(`The second ${word} is by the door`)
    })

    const device = join(proof.dir, "device")
    await proof.step("the app finds both, jumps to the older one, then closes the search", () => {
      const r = drive(app.udid, [
        { activate: appBundleId },
        { tap: "Bob", timeout: 15 },
        { wait: "Message", timeout: 15 }, { sleep: 1 }, { shot: "chat" },
        { tap: "More", timeout: 5 }, { shot: "menu" }, { tap: "Search", timeout: 5 },
        { wait: "Close Search", timeout: 5 }, { type: word },
        { sleep: 2 }, { tree: "results" }, { shot: "results" },
        { tap: `The first ${word}`, timeout: 10 },
        { sleep: 2 }, { wait: `The first ${word}`, timeout: 5 }, { shot: "older-match" }, { tree: "older-match" },
        { tap: "Newer Match", timeout: 5 }, { sleep: 2 },
        { wait: `The second ${word}`, timeout: 5 }, { shot: "newer-match" },
        { tap: "Close Search", timeout: 5 },
        { waitGone: "Close Search", timeout: 5 }, { sleep: 1 }, { shot: "closed" }, { tree: "closed" },
        // The composer is back, and sends.
        { clear: true }, { type: `Found it ${ctx.runId}` }, { tap: "Up", timeout: 5 },
        { wait: `Found it ${ctx.runId}`, timeout: 10 },
      ], device)
      for (const name of ["chat", "menu", "results", "older-match", "newer-match", "closed"]) {
        const file = readdirSync(device).find((f) => f.endsWith(`-${name}.png`))
        if (file) proof.attach(`${name}.png`, { file: join(device, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
    })
  },
}
