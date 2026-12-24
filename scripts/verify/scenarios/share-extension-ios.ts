// The share extension on iOS: another app opens the share sheet, the person picks Bob in Inline's
// real extension, and Bob gets it. Covers albums, a caption, a link shared next to its own text, a
// contact card, text files, and Cancel.
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, drive, driverHostBundleId, installDriverHost, type DriverStep } from "../lib/sim.ts"
import { sql } from "../lib/stack.ts"
import type { Scenario } from "../lib/scenario.ts"

/** Opens the share sheet in the driver's host app and Inline's extension from it. */
const open = (items: string[], name: string): DriverStep[] => [
  { launch: driverHostBundleId, args: ["share", ...items] },
  // The system's sheet moves its icons while it loads what is shared, and a tap meanwhile misses.
  { wait: "Inline Debug", timeout: 30 }, { sleep: 2.5 }, { tap: "Inline Debug" },
  { wait: "Bob", timeout: 30 }, { shot: `${name}-picker` },
]
const sendToBob = (name: string, caption?: string): DriverStep[] => [
  { tap: "Bob" },
  // The keyboard moves Send as it slides in, and a tap meanwhile misses.
  ...(caption ? [{ type: caption, into: "Write a message" }, { sleep: 1.5 }] as DriverStep[] : []),
  { shot: `${name}-chosen` },
  { tap: "Send", timeout: 5 },
  { wait: "done completed=true", timeout: 60 },
]

export const scenario: Scenario = {
  name: "share-extension-ios",
  title: "iOS: photos, a link and a contact shared from another app reach the chat as one would expect",
  async run(proof, ctx) {
    const person = await proof.step("app user account", () => signIn(ctx.email("person"), { firstName: "Verify" }))
    const bob = await proof.step("Bob signs in and has a chat with the app user", async () => {
      const account = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      await ensureDm(account.token, person.userId)
      await actor.client.sendMessage({ userId: person.userId, text: `Share something ${ctx.runId}` })
      return { ...account, actor }
    })

    const app = await proof.step("Inline Debug is signed in and has written its chats for the extension", () => {
      const { udid } = readyApp(ctx.email("person"), join(proof.dir, "signin"))
      installDriverHost(udid)
      const r = drive(udid, [{ activate: appBundleId }, { wait: "Bob", timeout: 20 }, { home: true }, { sleep: 3 }], join(proof.dir, "prepare"))
      proof.expect(r.ok, `driver: ${r.failure}`)
      return { udid }
    })

    /** What the app user sent to Bob after message `since`, oldest first, as Bob reads it. */
    const received = async (since: number) => {
      const ids = sql(`select m.message_id from messages m join chats c on c.id = m.chat_id
        where m.from_id = ${person.userId} and m.message_id > ${since}
          and c.min_user_id = ${Math.min(person.userId, bob.userId)} and c.max_user_id = ${Math.max(person.userId, bob.userId)}
        order by m.message_id`).map(([id]) => BigInt(id!))
      if (ids.length === 0) return []
      const { messages } = await bob.actor.client.getMessages({ userId: person.userId, messageIds: ids })
      return [...messages].sort((a, b) => Number(a.id - b.id)).map((m) => {
        const media = m.media?.media
        return {
          id: Number(m.id),
          text: m.message ?? "",
          group: m.groupedId ? String(m.groupedId) : undefined,
          kind: media?.oneofKind,
          fileName: media?.oneofKind === "document" ? media.document.document?.fileName : undefined,
          url: media?.oneofKind === "document" ? media.document.document?.cdnUrl : undefined,
        }
      })
    }
    const latest = async () => (await received(0)).at(-1)?.id ?? 0
    const run = async (name: string, steps: DriverStep[]) => {
      const since = await latest()
      const dir = join(proof.dir, name)
      const r = drive(app.udid, steps, dir)
      if (existsSync(dir)) {
        for (const file of readdirSync(dir).filter((f) => f.endsWith(".png"))) proof.attach(file, { file: join(dir, file) })
      }
      proof.expect(r.ok, `driver: ${r.failure}`)
      const messages = await received(since)
      proof.attach(`${name}.json`, messages)
      return messages
    }

    const caption = `Trip ${ctx.runId}`
    await proof.step("12 photos with a caption arrive as an album of ten and one of two", async () => {
      const messages = await run("photos", [...open(["photos:12"], "photos"), ...sendToBob("photos", caption)])
      const groups = Object.values(Object.groupBy(messages, (m) => m.group ?? "none")).map((g) => g!.length)
      proof.expect(messages.length === 12 && messages.every((m) => m.kind === "photo"), "12 photos", messages)
      proof.expect(JSON.stringify(groups) === "[10,2]", "albums of 10 and 2", groups)
      proof.expect(messages.filter((m) => m.text === caption).length === 1 && messages[0]!.text === caption, "caption once, first")
    })

    await proof.step("a link shared with text that has it is sent once; a contact arrives as a card file", async () => {
      const text = `Look ${ctx.runId}: https://inline.chat`
      const messages = await run("mixed", [
        ...open([`text:${text}`, "url:https://inline.chat"], "link"), ...sendToBob("link"),
        ...open(["contact"], "contact"), ...sendToBob("contact"),
      ])
      proof.expect(messages.length === 2, "two messages", messages)
      proof.expect(messages[0]!.text === text, "the text, once", messages[0])
      proof.expect(messages[1]!.kind === "document" && messages[1]!.fileName === "Kate Bell.vcf", "a .vcf file", messages[1])
    })

    await proof.step("a text file and a table offered only as text arrive as files", async () => {
      const messages = await run("text", [
        // Its text is given next to it too, and goes once.
        ...open(["textfile:notes.txt", "body:One\nTwo"], "notes"), ...sendToBob("notes"),
        ...open(["table"], "table"), ...sendToBob("table"),
      ])
      proof.expect(messages.length === 2 && messages.every((m) => m.kind === "document" && !m.text), "two files, no text", messages)
      proof.expect(messages[0]!.fileName === "notes.txt" && messages[1]!.fileName?.endsWith(".csv") === true, "a .txt and a .csv", messages)
      const contents = await Promise.all(messages.map(async (m) => (await fetch(m.url!)).text()))
      proof.expect(JSON.stringify(contents) === JSON.stringify(["One\nTwo\n", "a,b\n1,2\n"]), "the text itself", contents)
    })

    await proof.step("a text with a title like a file name stays a text", async () => {
      const messages = await run("titled", [
        ...open(["titled:Fix robots.txt"], "titled"), ...sendToBob("titled"),
        // From a SwiftUI button, which doesn't tell when the share is done.
        ...open(["sharelink:Fix robots.txt"], "sharelink").toSpliced(1, 0, { tap: "Open", timeout: 10 }),
        { tap: "Bob" }, { tap: "Send", timeout: 5 }, { waitGone: "Send to", timeout: 60 }, { sleep: 2 },
      ])
      proof.expect(messages.length === 2 && messages.every((m) => !m.kind && m.text.includes("Allow all")), "two texts", messages)
    })

    await proof.step("Cancel sends nothing and leaves no upload behind", async () => {
      const messages = await run("cancel", [
        ...open(["photos:2"], "cancel"), { tap: "Bob" }, { sleep: 2 }, { tap: "Cancel" },
        // Back on the system's share sheet.
        { waitGone: "Send to", timeout: 10 }, { wait: "Inline Debug", timeout: 10 },
      ])
      proof.expect(messages.length === 0, "no messages", messages)
      const [[unfinished]] = sql(`select count(*) from inline_uploads
        where user_id = ${person.userId} and status not in ('complete', 'canceled')`) as [[string]]
      proof.expect(unfinished === "0", "no unfinished uploads", unfinished)
    })
  },
}
