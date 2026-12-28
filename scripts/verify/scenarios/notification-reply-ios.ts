// Replying from a notification on iOS: the real app gets the server's push through its notification
// extension, and a reply typed on the banner reaches the sender without the chat opening, with the
// app suspended and with it ended. A reply typed while the server can't be reached says so and still
// arrives, once, when the app is next opened.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn, waitFor } from "../lib/actors.ts"
import { iosPushSession, readyApp } from "../lib/iosApp.ts"
import { appBundleId, drive, driveInBackground, logs, terminate, type DriverStep } from "../lib/sim.ts"
import type { Scenario } from "../lib/scenario.ts"
import { serverPid, sql } from "../lib/stack.ts"

export const scenario: Scenario = {
  name: "notification-reply-ios",
  title: "iOS: a reply typed on a notification reaches the sender without opening Inline",
  async run(proof, ctx) {
    const person = await proof.step("app user account", () => signIn(ctx.email("person"), { firstName: "Verify" }))
    const bob = await proof.step("Bob signs in and connects (SDK client)", async () => {
      const account = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      await ensureDm(account.token, person.userId)
      return { ...account, actor }
    })
    const app = await proof.step("Inline Debug on the simulator is signed in as the app user", () => {
      const ready = readyApp(ctx.email("person"), join(proof.dir, "signin"))
      return { udid: ready.udid }
    })
    await proof.step("the app registered for pushes", () =>
      waitFor("iOS push session", () => iosPushSession(person.userId), 20_000))

    const attachShots = (dir: string, prefix: string) => {
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".png"))) {
        proof.attach(`${prefix}-${file}`, { file: join(dir, file) })
      }
    }

    /** Bob writes, the banner is long-pressed and answered. Resolves once Send was tapped. */
    const answerBanner = async (name: string, question: string, answer: string, after: DriverStep[], beforePush = () => {}) => {
      const dir = join(proof.dir, name)
      const driver = driveInBackground(app.udid, [
        { home: true }, { sleep: 1 },
        // Pressed as soon as it shows: a banner is gone in a few seconds. Reply is the only button, so
        // the keyboard opens at once.
        { press: question, in: "springboard", duration: 1.5, timeout: 90 }, { shot: "pressed" },
        { wait: "Send", in: "springboard", timeout: 5 },
        { type: answer, in: "springboard" }, { shot: "typed" },
        { tap: "Send", exact: true, in: "springboard", timeout: 5 },
        ...after,
      ], dir)
      await driver.reached(1)
      beforePush()
      const sent = await bob.actor.client.sendMessage({ userId: person.userId, text: question })
      return { driver, dir, messageId: Number(sent.messageId) }
    }
    const received = (text: string, timeoutMs: number) =>
      bob.actor.waitForEvent("message.new", (e) => e.message.message === text, timeoutMs)
    const readThrough = () =>
      Number(sql(`select coalesce(max(read_inbox_max_id), 0) from dialogs where user_id = ${person.userId}`)[0]?.[0] ?? 0)
    const copies = (text: string) =>
      bob.actor.events.filter((e) => e.kind === "message.new" && e.message.message === text).length

    for (const [name, title, before] of [
      ["suspended", "app in the background", () => {}],
      ["ended", "app ended", () => { terminate(app.udid) }],
    ] as const) {
      await proof.step(`${title}: a reply on the banner reaches Bob as a reply to his message`, async () => {
        const answer = `Yes from ${name} ${ctx.runId}`
        const { driver, dir, messageId } = await answerBanner(
          name, `Lunch, ${name}? ${ctx.runId}`, answer, [{ sleep: 2 }, { appState: "background" }, { shot: "after" }], before,
        )
        try {
          const result = await driver.done
          proof.expect(result.ok, `driver: ${result.failure}`)
          const event = await received(answer, 30_000)
          proof.attach(`${name}-event.json`, event)
          proof.expect(Number(event.message.replyToMsgId) === messageId, "not a reply to Bob's message", event.message.replyToMsgId)
          proof.expect(copies(answer) === 1, "sent more than once", copies(answer))
          await waitFor("Bob's message to be read on the server", () => readThrough() >= messageId, 5_000)
        } finally {
          await driver.done
          attachShots(dir, name)
        }
      })
    }

    await proof.step("server unreachable: a notice says so, and the reply arrives once Inline is opened", async () => {
      const pid = serverPid()
      proof.expect(pid !== undefined, "no server pid")
      const pause = (signal: "SIGSTOP" | "SIGCONT") => process.kill(pid!, signal)
      ctx.cleanup(() => pause("SIGCONT"))
      const answer = `Yes from offline ${ctx.runId}`
      const { driver, dir } = await answerBanner("offline", `Lunch, offline? ${ctx.runId}`, answer, [
        { wait: "Couldn’t send", in: "springboard", timeout: 40 }, { shot: "notice" },
      ])
      try {
        await driver.reached(3, 180_000)
        pause("SIGSTOP")
        const result = await driver.done
        proof.expect(result.ok, `driver: ${result.failure}`)
      } finally {
        pause("SIGCONT")
        await driver.done
        attachShots(dir, "offline")
        proof.attach("app-logs.txt", logs(app.udid, "3m"))
      }
      drive(app.udid, [{ activate: appBundleId }, { sleep: 3 }, { shot: "opened" }], join(proof.dir, "opened"))
      attachShots(join(proof.dir, "opened"), "opened")
      await received(answer, 30_000)
      await Bun.sleep(2_000)
      proof.expect(copies(answer) === 1, "sent more than once", copies(answer))
    })
  },
}
