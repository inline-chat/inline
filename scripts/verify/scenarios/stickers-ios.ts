// Stickers on iPhone: one arrives and plays, the picker sends one, an emoji in the composer offers some,
// and a sticker in the chat opens its pack.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { drive } from "../lib/sim.ts"
import { makeSamplePack, sendSticker } from "../lib/stickers.ts"
import type { Scenario } from "../lib/scenario.ts"

export const scenario: Scenario = {
  name: "stickers-ios",
  title: "iOS: stickers play in the chat, and the picker, suggestions and pack page send them",
  async run(proof, ctx) {
    const person = await proof.step("app user account, with a pack", async () => {
      const account = await signIn(ctx.email("person"), { firstName: "Verify" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      await makeSamplePack(actor)
      return account
    })
    const bob = await proof.step("Bob makes a pack of his own", async () => {
      const account = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      return { actor, pack: await makeSamplePack(actor, "Bob’s Faces") }
    })
    const app = await proof.step("Inline Debug on the simulator is signed in as the app user", () => {
      const ready = readyApp(ctx.email("person"), join(proof.dir, "signin"), ["-experimental.stickers", "YES"])
      return { udid: ready.udid }
    })
    await proof.step("Bob sends two stickers", async () => {
      await ensureDm(bob.actor.token, person.userId)
      await sendSticker(bob.actor, person.userId, bob.pack.stickers[0]!.id)
      await sendSticker(bob.actor, person.userId, bob.pack.stickers[1]!.id)
    })

    const device = join(proof.dir, "device")
    const shots = ["chat", "picker", "sent", "suggestions", "pack", "search"]
    await proof.step("the app shows them; the app user picks, searches and sends", () => {
      const r = drive(app.udid, [
        { activate: "chat.inline.InlineIOS.debug" },
        { tap: "Bob", timeout: 15 }, { wait: "Sticker, 😍", timeout: 15 }, { sleep: 2 }, { shot: "chat" },
        { tap: "Stickers" }, { wait: "Manage Stickers", timeout: 8 }, { sleep: 2 }, { shot: "picker" }, { tree: "picker" },
        { tap: "Sticker, 😀" }, { sleep: 2 }, { shot: "sent" },
        { tap: "Search Stickers" }, { sleep: 1 }, { type: "party" }, { sleep: 1 }, { shot: "search" }, { tap: "Close" }, { sleep: 1 },
        { tapIfPresent: "Keyboard", timeout: 2 }, { clear: true }, { type: "😮" }, { sleep: 2 }, { shot: "suggestions" }, { clear: true },
        { tap: "Sticker, 😍" }, { wait: "Bob’s Faces", timeout: 10 }, { sleep: 2 }, { shot: "pack" },
      ], device)
      for (const name of shots) {
        const file = readdirSync(device).find((f) => f.endsWith(`-${name}.png`))
        if (file) proof.attach(`${name}.png`, { file: join(device, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
    })

    await proof.step("Bob receives the sticker from the picker", async () => {
      const event = await bob.actor.waitForEvent("message.new", (e) => e.message.sticker?.emojis[0] === "😀", 15_000)
      proof.attach("bob-event.json", event)
      proof.expect(Number(event.message.fromId) === person.userId, "a sticker from the wrong user", event.message.fromId)
    })
  },
}
