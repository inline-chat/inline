// Stickers, server only: Alice makes a pack from files, Bob adds it from its link, and a sticker she sends
// reaches him with its file and the still picture older apps show. Set VERIFY_TELEGRAM_PACKS to a
// comma-separated list of links to also import those, on a server with a Telegram bot.
import { createHash } from "node:crypto"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { call, makeSamplePack, packReady, sendSticker } from "../lib/stickers.ts"
import { Method, StickerFormat, type Sticker } from "../../../packages/protocol/src/core.ts"
import type { Scenario } from "../lib/scenario.ts"

const telegramPacks = (process.env.VERIFY_TELEGRAM_PACKS ?? "").split(",").filter(Boolean)

/** A sticker's whole file, or its still picture, through the same ranged download the apps use. */
const download = async (actor: Actor, sticker: Sticker, still = false) => {
  const parts: Uint8Array[] = []
  let offset = 0n
  for (;;) {
    const part = await call(actor, Method.GET_FILE_PART, "getFilePart", {
      fileUniqueId: "", offset, limit: 512 * 1024, sticker: { stickerId: sticker.id, still },
    })
    parts.push(part.data)
    offset += BigInt(part.data.length)
    if (offset >= part.totalSize || part.data.length === 0) return Buffer.concat(parts)
  }
}

export const scenario: Scenario = {
  name: "stickers",
  title: "a pack is made and shared, and a sticker from it reaches the other person",
  async run(proof, ctx) {
    const connect = async (role: string, firstName: string) => {
      const account = await signIn(ctx.email(role), { firstName })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      return actor
    }
    const alice = await proof.step("Alice connects", () => connect("stickers-alice", "Alice"))
    const bob = await proof.step("Bob connects", () => connect("stickers-bob", "Bob"))

    const made = await proof.step("Alice makes a pack from eight .tgs files", async () => {
      const done = await makeSamplePack(alice)
      proof.attach("pack.json", { ...done, link: `https://inline.chat/stickers/${done.pack.slug}` })
      proof.expect(done.stickers.length === 8 && done.pack.failed === 0, "stickers are missing", done.pack)
      proof.expect(done.stickers.every((s) => s.format === StickerFormat.LOTTIE), "wrong format")
      return done
    })

    for (const url of telegramPacks) {
      await proof.step(`Alice imports ${url}`, async () => {
        const started = Date.now()
        const { pack } = await call(alice, Method.IMPORT_STICKER_PACK, "importStickerPack", { url, rightsConfirmed: true })
        const answeredInMs = Date.now() - started
        const done = await packReady(alice, pack.id)
        proof.attach(`${pack.slug}.json`, {
          title: done.pack.title, count: done.stickers.length, failed: done.pack.failed, answeredInMs, readyInMs: Date.now() - started,
          formats: [...new Set(done.stickers.map((s) => StickerFormat[s.format]))],
        })
        proof.expect(done.stickers.length > 0 && done.pack.failed === 0, "some stickers could not be prepared", done.pack.failed)
      })
    }

    await proof.step("Bob opens the pack from its link and adds it", async () => {
      const { pack } = await call(bob, Method.GET_STICKER_PACK, "getStickerPack", { pack: { oneofKind: "slug", slug: made.pack.slug } })
      proof.expect(!pack.editable && !pack.added, "Bob already has it, or can change it")
      const { library } = await call(bob, Method.UPDATE_STICKER_LIBRARY, "updateStickerLibrary", { change: { oneofKind: "addPack", addPack: pack.id } })
      proof.expect(library.packs[0]?.id === pack.id, "not at the top of his library")
    })

    const sent = made.stickers[0]!
    await proof.step("Alice sends a sticker to Bob", async () => {
      await ensureDm(alice.token, bob.userId)
      await sendSticker(alice, bob.userId, sent.id)
    })

    await proof.step("Bob gets the sticker, with a still for older apps", async () => {
      const event = await bob.waitForEvent("message.new", (e) => e.message.sticker?.id === sent.id)
      proof.attach("bob-message.json", event)
      proof.expect(event.message.isSticker === true, "not marked as a sticker")
      proof.expect(event.message.media?.media.oneofKind === "photo", "no still picture", event.message.media?.media.oneofKind)
    })

    await proof.step("Bob downloads the sticker's own file", async () => {
      const file = await download(bob, sent)
      proof.attach("file.json", { bytes: file.length, sha256: createHash("sha256").update(file).digest("hex") })
      proof.expect(file.length === Number(sent.size), "wrong size", file.length)
      const still = await download(bob, sent, true)
      proof.expect(still.subarray(1, 4).toString() === "PNG", "its still picture is not a PNG", still.length)
    })

    await proof.step("the sticker is in Alice's recents", async () => {
      const { library } = await call(alice, Method.GET_STICKER_LIBRARY, "getStickerLibrary", {})
      proof.expect(library.recents[0]?.id === sent.id, "not the last used sticker")
    })
  },
}
