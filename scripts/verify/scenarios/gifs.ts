// GIFs, server only: Alice sends one she uploaded and keeps it, Bob keeps it and sends it on without uploading, Inline's
// team publishes it, and a GIF that stays on another site reaches Bob with a link for older apps.
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Actor, ensureDm, signIn } from "../lib/actors.ts"
import { sql, verifyHome } from "../lib/stack.ts"
import { call } from "../lib/stickers.ts"
import { Method, type Gif } from "../../../packages/protocol/src/core.ts"
import type { Scenario } from "../lib/scenario.ts"

/** A short silent MP4 and its still, drawn by ffmpeg. */
const sampleGif = () => {
  const folder = join(verifyHome, "samples")
  mkdirSync(folder, { recursive: true })
  const [mp4, jpg] = [join(folder, "life.mp4"), join(folder, "life.jpg")]
  const made = spawnSync("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "life=s=80x60:r=12:ratio=0.3:seed=7,scale=320:240:flags=neighbor", "-t", "1.5",
    "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", mp4, "-frames:v", "1", jpg,
  ], { encoding: "utf8" })
  if (made.status !== 0) throw new Error(`ffmpeg: ${made.stderr}`)
  return { video: readFileSync(mp4), still: readFileSync(jpg) }
}

const to = (userId: number) => ({ type: { oneofKind: "user", user: { userId: BigInt(userId) } } })

/** Sends media with this run's ID as its text, or with no text. */
const send = (actor: Actor, userId: number, media: Record<string, unknown> & { oneofKind: string }, message?: string) =>
  call(actor, Method.SEND_MESSAGE, "sendMessage", { peerId: to(userId), randomId: BigInt(Date.now()), media: { media }, message })

const savedBy = async (actor: Actor): Promise<Gif[]> => (await call(actor, Method.GET_SAVED_GIFS, "getSavedGifs", {})).saved.gifs

const klipyVideo = (id: string) => ({
  url: "https://static.klipy.com/ii/verify/cat.mp4", w: 320, h: 240, isAnimated: true,
  stillUrl: "https://static.klipy.com/ii/verify/cat.jpg", title: "Cat", providerId: id,
})

export const scenario: Scenario = {
  name: "gifs",
  title: "a GIF is sent, kept, sent on and published, and one on another site is shown from there",
  async run(proof, ctx) {
    const connect = async (role: string, firstName: string) => {
      const account = await signIn(ctx.email(role), { firstName })
      const actor = await Actor.connect(account.token, account.userId)
      ctx.cleanup(() => actor.close())
      return actor
    }
    const alice = await proof.step("Alice connects", () => connect("gifs-alice", "Alice"))
    const bob = await proof.step("Bob connects", () => connect("gifs-bob", "Bob"))
    const sample = sampleGif()

    const gif = await proof.step("Alice sends a GIF she uploaded, and adds it to My GIFs", async () => {
      await ensureDm(alice.token, bob.userId)
      const file = await alice.client.uploadFile({
        type: "video", file: sample.video, fileName: `${ctx.runId}.mp4`, contentType: "video/mp4", width: 320, height: 240, duration: 1,
        isAnimated: true, hasAudio: false, thumbnail: sample.still, thumbnailFileName: "still.jpg", thumbnailContentType: "image/jpeg",
      })
      await send(alice, bob.userId, { oneofKind: "video", video: { videoId: file.videoId } }, ctx.runId)
      proof.expect((await savedBy(alice)).length === 0, "it was kept without her asking")
      const { saved } = await call(alice, Method.UPDATE_SAVED_GIFS, "updateSavedGifs", { change: { oneofKind: "addUpload", addUpload: { videoId: file.videoId } } })
      const [first] = saved.gifs
      proof.attach("saved.json", first)
      proof.expect(first !== undefined && first.video?.isAnimated === true, "not first in My GIFs")
      proof.expect(first!.video!.cdnUrl === undefined, "a saved GIF carries a signed address")
      return first!
    })

    await proof.step("Bob keeps the GIF from the message", async () => {
      const event = await bob.waitForEvent("message.new", (e) => Number(e.message.fromId) === alice.userId && e.message.message === ctx.runId)
      const { saved } = await call(bob, Method.UPDATE_SAVED_GIFS, "updateSavedGifs", {
        change: { oneofKind: "addMessage", addMessage: { chatId: event.message.chatId, messageId: event.message.id } },
      })
      proof.expect(saved.gifs[0]?.id === gif.id, "a different GIF in his list", saved.gifs[0])
    })

    await proof.step("Bob loads the file by the GIF's ID", async () => {
      const part = await call(bob, Method.GET_FILE_PART, "getFilePart", { fileUniqueId: "", offset: 0n, limit: 512 * 1024, gif: { gifId: gif.id } })
      proof.expect(Buffer.from(part.data).equals(sample.video), "not the file Alice uploaded", part.data.length)
    })

    await proof.step("Bob sends it back without uploading", async () => {
      await send(bob, alice.userId, { oneofKind: "gif", gif: { gifId: gif.id } }, ctx.runId)
      const event = await alice.waitForEvent("message.new", (e) => Number(e.message.fromId) === bob.userId && e.message.message === ctx.runId)
      proof.expect(event.message.media?.media.oneofKind === "video", "not a video", event.message.media?.media.oneofKind)
      proof.attach("alice-message.json", event)
    })

    await proof.step("only Inline's team can publish it, and then everyone finds it", async () => {
      const put = () => call(alice, Method.UPDATE_GIF_LIBRARY, "updateGifLibrary", {
        change: { oneofKind: "put", put: { gifId: gif.id, title: `Cells ${ctx.runId}`, keywords: ["life", "growing"] } },
      })
      const refused = await put().then(() => false, () => true)
      proof.expect(refused, "someone outside the team published a GIF")
      sql(`update users set email_verified = true, email = 'verify-${ctx.runId}@inline.chat' where id = ${alice.userId}`)
      try {
        await put()
      } finally {
        sql(`update users set email = '${ctx.email("gifs-alice")}' where id = ${alice.userId}`)
      }
      const found = await call(bob, Method.SEARCH_GIFS, "searchGifs", { query: `cell ${ctx.runId}` })
      proof.attach("search.json", found)
      proof.expect(found.gifs.length === 1 && found.gifs[0].id === gif.id, "search did not find it")
    })

    await proof.step("a GIF on KLIPY reaches Bob, with a link for older apps", async () => {
      await send(alice, bob.userId, { oneofKind: "remoteVideo", remoteVideo: klipyVideo(ctx.runId) })
      const { message } = await bob.waitForEvent("message.new", (e) => e.message.remoteVideo?.providerId === ctx.runId)
      proof.attach("remote-video.json", message)
      proof.expect(message.remoteVideo?.provider === "klipy", "the server did not name the site", message.remoteVideo?.provider)
      proof.expect(message.media === undefined && message.message === `https://klipy.com/gifs/${ctx.runId}`, "older apps get no link", message.message)
      proof.expect((await savedBy(alice))[0]?.id === gif.id, "a KLIPY GIF was copied to My GIFs")
    })

    await proof.step("a video on a site Inline does not allow is refused", async () => {
      const refused = await send(alice, bob.userId, {
        oneofKind: "remoteVideo", remoteVideo: { ...klipyVideo(ctx.runId), url: "https://example.com/cat.mp4" },
      }).then(() => false, () => true)
      proof.expect(refused, "it was sent")
    })

    await proof.step("Bob removes it, and Alice keeps hers", async () => {
      const { saved } = await call(bob, Method.UPDATE_SAVED_GIFS, "updateSavedGifs", { change: { oneofKind: "remove", remove: gif.id } })
      proof.expect(!saved.gifs.some((g: Gif) => g.id === gif.id), "still in his list")
      proof.expect((await savedBy(alice))[0]?.id === gif.id, "gone from hers")
    })
  },
}
