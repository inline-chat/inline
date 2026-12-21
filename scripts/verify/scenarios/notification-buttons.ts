// Bot buttons on notifications, server leg: a bot's approval card reaches the recipient's device
// push with only the pressable buttons, encrypted; pressing one reaches the bot, which answers.
import { AgentGrantRequirement, MessageAction_Style, type MessageAction } from "../../../packages/protocol/src/core.ts"
import { Actor, createBot, FakeDevice, signIn } from "../lib/actors.ts"
import type { Scenario } from "../lib/scenario.ts"

const callback = (actionId: string, text: string, extra: Partial<MessageAction> = {}): MessageAction => ({
  actionId, text, style: MessageAction_Style.DEFAULT, requiredGrant: AgentGrantRequirement.NONE,
  action: { oneofKind: "callback", callback: { data: new TextEncoder().encode(actionId) } },
  ...extra,
})

export const scenario: Scenario = {
  name: "notification-buttons",
  title: "Bot buttons ride on the push and a press reaches the bot",
  async run(proof, ctx) {
    const person = await proof.step("person signs in by email code (dev outbox)", async () => {
      const account = await signIn(ctx.email("person"), { firstName: "Verify" })
      return { userId: account.userId, actor: await Actor.connect(account.token, account.userId) }
    })
    const device = await proof.step("person's device registers an APNs token and content key", () =>
      FakeDevice.register(person.actor))
    const bot = await proof.step("person creates a bot and it connects", async () => {
      const created = await createBot(person.actor, "Atlas", `atlas${ctx.runId}bot`)
      return { userId: created.userId, actor: await Actor.connect(created.token, created.userId) }
    })
    ctx.cleanup(() => person.actor.close(), () => bot.actor.close())

    const text = `Book the Friday flight? (${ctx.runId})`
    const sent = await proof.step("bot sends an approval card with mixed buttons", async () => {
      const result = await bot.actor.client.sendMessage({
        userId: person.userId,
        text,
        actions: {
          rows: [
            { actions: [
              callback("deny", "Deny", { style: MessageAction_Style.DESTRUCTIVE }),
              callback("allow", "Allow", { style: MessageAction_Style.PRIMARY }),
            ] },
            { actions: [
              callback("delete", "Delete all", { confirm: { title: "Sure?" } } as Partial<MessageAction>),
              { ...callback("docs", "Docs"), action: { oneofKind: "openUrl", openUrl: { url: "https://inline.chat" } } } as MessageAction,
            ] },
          ],
        },
      })
      proof.expect(result.messageId, "sendMessage returned no message ID", result)
      return { messageId: Number(result.messageId) }
    })

    const push = await proof.step("server writes the push for the person's device", async () => {
      const found = await device.waitForPush((_p, content) => content?.body?.includes(ctx.runId))
      proof.attach("push-raw.json", found)
      return found
    })

    await proof.step("buttons are only inside the encrypted content", () => {
      const raw = JSON.stringify(push.payload)
      proof.expect(!raw.includes("Allow") && !raw.includes("Deny"), "button titles leaked into the plaintext payload", push.payload)
      proof.expect(push.payload.aps?.["mutable-content"] === 1, "push is not mutable-content (the extension would not run)", push.payload.aps)
    })

    await proof.step("decrypted push carries Deny and Allow only (no confirm, no link)", () => {
      const content = device.decrypt(push)!
      proof.attach("push-decrypted.json", content)
      proof.expect(content.messageId === String(sent.messageId), "push names a different message", content.messageId)
      proof.expect(
        JSON.stringify(content.actions) ===
          JSON.stringify([{ id: "deny", title: "Deny", style: "destructive" }, { id: "allow", title: "Allow", style: "primary" }]),
        "unexpected notification buttons", content.actions,
      )
      return { actions: content.actions }
    })

    const invoke = await proof.step("person presses Allow (invokeMessageAction, as the app does)", async () => {
      const result = await person.actor.client.invokeMessageAction({
        userId: bot.userId, messageId: sent.messageId, actionId: "allow",
      })
      return { interactionId: String(result.interactionId) }
    })

    await proof.step("bot receives the press from the person", async () => {
      const event = await bot.actor.waitForEvent("message.action.invoke", (e) => String(e.interactionId) === invoke.interactionId)
      proof.attach("bot-event.json", event)
      proof.expect(event.actionId === "allow", "wrong action reached the bot", event.actionId)
      proof.expect(Number(event.actorUserId) === person.userId, "press attributed to someone else", event.actorUserId)
      proof.expect(new TextDecoder().decode(event.data) === "allow", "callback data lost", event.data)
      await bot.actor.client.answerMessageAction({ interactionId: event.interactionId })
    })

    await proof.step("person sees the bot's answer", async () => {
      const answered = await person.actor.waitForEvent("message.action.answered", (e) => String(e.interactionId) === invoke.interactionId)
      return { interactionId: String(answered.interactionId) }
    })
  },
}
