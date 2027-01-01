// An album held on iOS, on one of its photos: Forward sends the whole album and it arrives as one, Reply
// answers the photo held, and Reply in Thread opens the album's own thread. In the viewer, also from chat info,
// Reply and Forward are for the one photo on screen.
import { randomBytes } from "node:crypto"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Method } from "../../../packages/protocol/src/core.ts"
import { Actor, ensureDm, signIn, waitFor } from "../lib/actors.ts"
import { readyApp } from "../lib/iosApp.ts"
import { appBundleId, drive, type DriverStep } from "../lib/sim.ts"
import { sql } from "../lib/stack.ts"
import type { Scenario } from "../lib/scenario.ts"

/** A one-colour PNG. */
const png = (width: number, height: number, rgb: [number, number, number]) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())])
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ])
}
const colors: [number, number, number][] = [[214, 84, 72], [236, 168, 60], [72, 150, 110], [70, 110, 200]]

export const scenario: Scenario = {
  name: "album-forward-ios",
  title: "iOS: Forward on a held photo sends the whole album, and in the viewer just the photo on screen",
  async run(proof, ctx) {
    const person = await proof.step("app user account", () => signIn(ctx.email("person"), { firstName: "Verify" }))
    const people = await proof.step("Bob and Dina sign in and have chats with the app user", async () => {
      const connect = async (role: string, firstName: string) => {
        const account = await signIn(ctx.email(role), { firstName })
        const actor = await Actor.connect(account.token, account.userId)
        ctx.cleanup(() => actor.close())
        await ensureDm(account.token, person.userId)
        return { ...account, actor }
      }
      const [bob, dina] = [await connect("bob", "Bob"), await connect("dina", "Dina")]
      await dina.actor.client.sendMessage({ userId: person.userId, text: `Hi ${ctx.runId}` })
      return { bob, dina }
    })
    const { bob, dina } = people

    type Row = { chat: number; id: number; from: number; group: string; replyTo: number }
    const rows = (where: string): Row[] => sql(`select m.chat_id, m.message_id, m.from_id, coalesce(m.grouped_id::text, ''), coalesce(m.reply_to_msg_id, 0)
      from messages m where ${where} order by m.message_id`)
      .map(([chat, id, from, group, replyTo]) => ({ chat: Number(chat), id: Number(id), from: Number(from), group: group!, replyTo: Number(replyTo) }))

    const caption = `Four from the trip ${ctx.runId}`
    const album = await proof.step("Bob sends an album of four photos, the caption on the first", async () => {
      const photos: bigint[] = []
      for (const [i, color] of colors.entries()) {
        const { photoId } = await bob.actor.client.uploadFile({ type: "photo", file: png(300, 300, color), fileName: `${i}.png`, contentType: "image/png" })
        photos.push(photoId!)
      }
      const id = () => randomBytes(7).readUIntBE(0, 6)
      const groupedId = BigInt(id())
      await bob.actor.client.invokeUncheckedRaw(Method.SEND_MULTI_MEDIA, {
        oneofKind: "sendMultiMedia",
        sendMultiMedia: {
          peerId: { type: { oneofKind: "user", user: { userId: BigInt(person.userId) } } },
          groupedId,
          items: photos.map((photoId, i) => ({
            randomId: BigInt(id()), media: { media: { oneofKind: "photo", photo: { photoId } } }, ...(i === 0 ? { message: caption } : {}),
          })),
        },
      } as never)
      const sent = rows(`m.grouped_id = ${groupedId}`)
      proof.expect(sent.length === 4, "four messages", sent)
      return sent
    })
    const [first] = album

    const app = await proof.step("Inline Debug is signed in as the app user", () => {
      const { udid } = readyApp(ctx.email("person"), join(proof.dir, "signin"))
      return { udid }
    })
    const play = (name: string, steps: DriverStep[]) => {
      const dir = join(proof.dir, name)
      const r = drive(app.udid, steps, dir)
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".png"))) proof.attach(`${name}-${file}`, { file: join(dir, file) })
      proof.expect(r.ok, `driver: ${r.failure}`)
    }
    // The last photo is over the caption's right end, the first over its left.
    const holdPhoto: DriverStep[] = [{ press: caption, offset: [110, -60] }, { wait: "Forward", timeout: 5 }, { sleep: 1 }]

    await proof.step("Reply on a held photo answers that photo, not the album's first", async () => {
      const text = `This one ${ctx.runId}`
      play("reply", [
        // Unread albums an earlier run left are above this one.
        { activate: appBundleId }, { tap: "Bob", timeout: 15 }, { tapIfPresent: "Scroll to Bottom", timeout: 3 }, { wait: caption, timeout: 20 }, { sleep: 3 }, { shot: "album" },
        ...holdPhoto, { shot: "menu" }, { tree: "menu" }, { tap: "Reply", exact: true }, { sleep: 1 }, { shot: "composer" },
        { type: text }, { tap: "Send", exact: true, timeout: 5 }, { wait: text, timeout: 10 }, { sleep: 2 }, { shot: "sent" },
      ])
      const reply = await waitFor("the reply", () => rows(`m.chat_id = ${first!.chat} and m.from_id = ${person.userId}`).at(-1))
      proof.expect(reply.replyTo === album.at(-1)!.id, "it answers the last photo", { reply, album })
    })

    const toDina = () => rows(`m.from_id = ${person.userId} and m.chat_id in (select id from chats
      where min_user_id = ${Math.min(person.userId, dina.userId)} and max_user_id = ${Math.max(person.userId, dina.userId)})`)
    await proof.step("Forward on a held photo sends Dina the whole album, as one album", async () => {
      const before = toDina().length
      play("forward", [
        ...holdPhoto, { tap: "Forward", exact: true }, { wait: "Dina", timeout: 10 }, { sleep: 1 }, { shot: "picker" },
        { tap: "Dina" }, { wait: "Forward 4 Messages", timeout: 15 }, { sleep: 1 }, { shot: "composer" },
        { tap: "Send", exact: true, timeout: 5 }, { waitGone: "Forward 4 Messages", timeout: 10 }, { sleep: 3 }, { shot: "sent" },
      ])
      const got = await waitFor("four messages for Dina", () => {
        const all = toDina().slice(before)
        return all.length >= 4 ? all : undefined
      })
      proof.attach("dina.json", got)
      proof.expect(got.length === 4, "four messages", got)
      proof.expect(got[0]!.group !== "" && got[0]!.group !== first!.group && got.every((m) => m.group === got[0]!.group), "one album of its own", got)
    })

    await proof.step("Reply in Thread on a held photo opens the album's thread, which the bubble shows", async () => {
      const text = `In the thread ${ctx.runId}`
      play("thread", [
        { tapIfPresent: "Back", timeout: 5 }, { if: caption, timeout: 4, else: [{ tap: "Bob", timeout: 15 }] },
        { wait: caption, timeout: 15 }, { sleep: 1 },
        ...holdPhoto, { tap: "Reply in Thread", exact: true }, { waitGone: "Forward", timeout: 10 }, { sleep: 3 }, { shot: "thread" }, { tree: "thread" },
        { type: text }, { tap: "Send", exact: true, timeout: 5 }, { wait: text, timeout: 10 }, { sleep: 2 }, { shot: "sent" },
        { tap: "Back", timeout: 5 }, { wait: caption, timeout: 10 }, { sleep: 2 }, { shot: "bubble" },
      ])
      const parents = sql(`select parent_message_id from chats where parent_chat_id = ${first!.chat} and parent_message_id in (${album.map((m) => m.id).join(", ")})`)
      proof.expect(JSON.stringify(parents) === JSON.stringify([[String(first!.id)]]), "one thread, on the album's first message", { parents, album })
    })

    // The viewer: a tap on the last photo opens it, and More has what can be done with that one.
    const last = album.at(-1)!
    const lastInBobsChat = () => rows(`m.chat_id = ${first!.chat}`).at(-1)!.id
    const replyAfter = (id: number) =>
      waitFor("the reply", () => rows(`m.chat_id = ${first!.chat} and m.from_id = ${person.userId} and m.message_id > ${id}`).at(-1))
    // Dina's chat has the caption too, so the title says which chat this is.
    const bobsTitle = "Open chat info for Bob"
    const inBobsChat: DriverStep[] = [
      { if: bobsTitle, timeout: 3, else: [{ tap: "Back", timeout: 3 }, { if: bobsTitle, timeout: 3, else: [{ tap: "Bob", timeout: 5 }] }] },
      { wait: bobsTitle, timeout: 10 }, { wait: caption, timeout: 15 }, { sleep: 1 },
    ]
    const openPhoto: DriverStep[] = [{ press: caption, offset: [110, -60], duration: 0.05 }, { wait: "Share", timeout: 10 }, { sleep: 2 }]
    const more: DriverStep[] = [{ tap: "More", exact: true }, { wait: "Forward", timeout: 5 }, { sleep: 1 }]
    const send = (text: string): DriverStep[] => [
      { type: text }, { tap: "Send", exact: true, timeout: 5 }, { wait: text, timeout: 10 }, { sleep: 2 },
    ]

    await proof.step("Reply in the viewer answers the photo on screen", async () => {
      const text = `From the viewer ${ctx.runId}`, before = lastInBobsChat()
      play("viewer-reply", [
        ...inBobsChat, ...openPhoto, { shot: "viewer" }, ...more, { assertNo: "space" }, { shot: "menu" }, { tree: "menu" },
        { tap: "Reply", exact: true }, { waitGone: "Share", timeout: 10 }, { sleep: 1 }, { shot: "composer" }, ...send(text), { shot: "sent" },
      ])
      const reply = await replyAfter(before)
      proof.expect(reply.replyTo === last.id, "it answers the last photo", { reply, album })
    })

    const forwardsOne = async (name: string, open: DriverStep[]) => {
      const before = toDina().length
      play(name, [
        ...open, ...more, { tap: "Forward", exact: true }, { wait: "Dina", timeout: 10 }, { sleep: 1 }, { shot: "picker" },
        { tap: "Dina" }, { wait: "Forward Message", timeout: 15 }, { sleep: 1 }, { shot: "composer" },
        { tap: "Send", exact: true, timeout: 5 }, { waitGone: "Forward Message", timeout: 10 }, { sleep: 3 }, { shot: "sent" },
      ])
      const got = await waitFor("a message for Dina", () => {
        const all = toDina().slice(before)
        return all.length > 0 ? all : undefined
      })
      proof.expect(got.length === 1 && got[0]!.group === "", "one photo on its own", got)
      const from = sql(`select fwd_from_message_id from messages where chat_id = ${got[0]!.chat} and message_id = ${got[0]!.id}`)
      proof.expect(Number(from[0]![0]) === last.id, "the photo that was on screen", { got, from, album })
    }

    await proof.step("Forward in the viewer sends Dina only the photo on screen", () =>
      forwardsOne("viewer-forward", [...inBobsChat, ...openPhoto]))

    // Newest first, so the album's last photo is the first one there.
    const openFromInfo: DriverStep[] = [
      ...inBobsChat, { tap: bobsTitle }, { tap: "Media", exact: true, timeout: 10 }, { sleep: 2 }, { shot: "info" }, { tree: "info" },
      { tap: "Photo", timeout: 10, index: 0 }, { wait: "Share", timeout: 10 }, { sleep: 2 }, { shot: "viewer" },
    ]
    await proof.step("Forward in the viewer opened from chat info sends Dina only that photo", () =>
      forwardsOne("info-forward", openFromInfo))

    await proof.step("Reply in the viewer opened from chat info goes to the chat and answers that photo", async () => {
      const text = `From chat info ${ctx.runId}`, before = lastInBobsChat()
      play("info-reply", [
        ...openFromInfo, ...more, { shot: "menu" }, { tap: "Reply", exact: true }, { waitGone: "Media", timeout: 10 }, { sleep: 2 }, { shot: "composer" },
        ...send(text), { shot: "sent" },
      ])
      const reply = await replyAfter(before)
      proof.expect(reply.replyTo === last.id, "it answers the last photo", { reply, album })
    })
  },
}
