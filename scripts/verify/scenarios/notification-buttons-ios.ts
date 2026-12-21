// Bot buttons on notifications, iOS leg: the real app signed in on a simulator gets the server's
// push through its notification service extension, shows the bot's buttons, and a press on the
// notification reaches the bot without opening the chat.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { AgentGrantRequirement, MessageAction_Style, type MessageAction } from "../../../packages/protocol/src/core.ts"
import { Actor, createBot, readPushes, signIn, waitFor } from "../lib/actors.ts"
import { iosPushSession, readyApp } from "../lib/iosApp.ts"
import { driveInBackground, logs } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"

const callback = (actionId: string, text: string, extra: Partial<MessageAction> = {}): MessageAction => ({
  actionId, text, style: MessageAction_Style.DEFAULT, requiredGrant: AgentGrantRequirement.NONE,
  action: { oneofKind: "callback", callback: { data: new TextEncoder().encode(actionId) } },
  ...extra,
})

export const scenario: Scenario = {
  name: "notification-buttons-ios",
  title: "iOS: a bot's buttons show on its notification and Allow reaches the bot without opening Inline",
  async run(proof, ctx) {
    const email = ctx.email("person")
    const account = await proof.step("person account exists (email code via dev outbox)", () => signIn(email, { firstName: "Verify" }))

    const app = await proof.step("Inline Debug on the simulator is signed in as the person (real sign-in UI)", () => {
      const ready = readyApp(email, join(proof.dir, "signin"))
      proof.attach("signin-log.txt", ready.result.log ? { file: ready.result.log } : "")
      return { udid: ready.udid }
    })

    const sessionId = await proof.step("the app registered its APNs token and push content key", () =>
      waitFor("iOS push session", () => iosPushSession(account.userId), 20_000))

    const bot = await proof.step("a bot connects", async () => {
      const owner = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => owner.close())
      const created = await createBot(owner, "Atlas", `atlas${ctx.runId}bot`)
      const actor = await Actor.connect(created.token, created.userId)
      ctx.cleanup(() => actor.close())
      return { userId: created.userId, actor }
    })

    // The banner lasts a few seconds, so the driver is already waiting on the home screen when the
    // bot sends. Long-press on the live banner is what opens its buttons in the simulator
    // (Notification Center rows don't expand under XCUITest).
    const marker = `Book the Friday flight? ${ctx.runId}`
    const driver = await proof.step("app goes to the background; the driver watches for the banner", async () => {
      const d = driveInBackground(app.udid, [
        { home: true }, { sleep: 1 },
        { wait: marker, in: "springboard", timeout: 60 }, { shot: "banner" },
        { press: marker, in: "springboard", duration: 1.5 },
        { wait: "Allow", in: "springboard", timeout: 5 }, { assertNo: "Docs", in: "springboard" }, { shot: "buttons" },
        { tap: "Allow", in: "springboard" }, { sleep: 1.5 },
        { appState: "background" }, { shot: "after-allow" },
      ], join(proof.dir, "device"))
      await d.reached(1)
      return d
    })

    const sent = await proof.step("bot sends the approval card", async () => {
      const result = await bot.actor.client.sendMessage({
        userId: account.userId, text: marker,
        actions: { rows: [
          { actions: [
            callback("deny", "Deny", { style: MessageAction_Style.DESTRUCTIVE }),
            callback("allow", "Allow", { style: MessageAction_Style.PRIMARY }),
          ] },
          { actions: [{ ...callback("docs", "Docs"), action: { oneofKind: "openUrl", openUrl: { url: "https://inline.chat" } } } as MessageAction] },
        ] },
      })
      return { messageId: Number(result.messageId) }
    })

    await proof.step("server writes the push for the app's device to the dev outbox, text encrypted", async () => {
      const since = new Date(Date.now() - 60_000).toISOString()
      const found = await waitFor("push for the iOS session", () =>
        readPushes().find((p) => p.sessionId === sessionId && p.at >= since && p.payload.encryptedContent))
      proof.attach("apns-payload.json", found)
      const plain = JSON.stringify(found.payload)
      proof.expect(!plain.includes("Allow") && !plain.includes("Friday"), "message or button text leaked into the plaintext payload")
      return { bytes: plain.length }
    })

    const shot = (r: { outDir: string }, name: string) => {
      const file = readdirSync(r.outDir).find((f) => f.endsWith(`-${name}.png`))
      if (file) proof.attach(`${name}.png`, { file: join(r.outDir, file) })
    }

    await proof.step("APNs delivers it; the extension decrypts it (banner shows the text)", async () => {
      await driver.reached(3, 60_000).finally(() => shot(driver, "banner"))
    })

    await proof.step("long-press shows Deny and Allow (not the link button); tap Allow", async () => {
      const r = await driver.done
      shot(driver, "buttons")
      proof.attach("driver-progress.log", { file: join(driver.outDir, "progress.log") })
      proof.expect(r.ok || /appState/.test(r.failure ?? ""), `driver: ${r.failure}`)
      return r
    })

    await proof.step("bot receives Allow from the person, sent by the app in the background", async () => {
      const event = await bot.actor.waitForEvent("message.action.invoke",
        (e) => Number(e.messageId) === sent.messageId, 25_000)
      proof.attach("bot-event.json", event)
      proof.expect(event.actionId === "allow", "wrong action", event.actionId)
      proof.expect(Number(event.actorUserId) === account.userId, "wrong actor", event.actorUserId)
      await bot.actor.client.answerMessageAction({ interactionId: event.interactionId })
    })

    await proof.step("Inline stayed in the background (the chat did not open)", async () => {
      const r = await driver.done
      shot(driver, "after-allow")
      proof.attach("app-logs.txt", logs(app.udid, "3m"))
      proof.expect(r.ok, `driver: ${r.failure}`)
    })
  },
}
