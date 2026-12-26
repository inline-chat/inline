import { access, chmod, mkdir, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { downloadInlineMediaFromUrl, inlineMediaFallbackText, uploadInlineMediaFromUrl } from "./media.js"
import { readMp4Info, voiceWaveform } from "./media-info.js"
import { setInlineRuntime } from "../runtime.js"

const u32 = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => bytes.writeInt32BE(value, index * 4))
  return bytes
}
const box = (type: string, ...body: Buffer[]) => {
  const content = Buffer.concat(body)
  return Buffer.concat([u32(content.length + 8), Buffer.from(type, "latin1"), content])
}
const upright = [65_536, 0, 0, 0, 65_536, 0, 0, 0, 0x40000000]
const turned = [0, 65_536, 0, -65_536, 0, 0, 0, 0, 0x40000000]
const track = (matrix: number[], width: number, height: number) =>
  box("trak", box("tkhd", u32(0, 0, 0, 1, 0, 0, 0, 0, 0, 0), u32(...matrix), u32(width * 65_536, height * 65_536)))
const mp4 = (matrix: number[]) => Buffer.concat([
  box("ftyp", Buffer.from("isom")),
  box("mdat", Buffer.alloc(20)),
  // An audio track comes first and has no size.
  box("moov", box("mvhd", u32(0, 0, 0, 1_000, 12_400)), track(upright, 0, 0), track(matrix, 1920, 1080)),
])

const uploadFile = vi.fn(async (params: { type: string }) => ({ fileUniqueId: "f", [`${params.type}Id`]: 9n }))
const runCommandWithTimeout = vi.fn()
let loaded: { buffer: Buffer; kind: string; contentType?: string; fileName?: string }
const upload = (media: typeof loaded, options: { asVoice?: boolean } = {}) => {
  loaded = media
  return uploadInlineMediaFromUrl({ client: { uploadFile } as never, cfg: {}, mediaUrl: "/tmp/file", ...options })
}

beforeEach(() => {
  uploadFile.mockClear()
  runCommandWithTimeout.mockReset()
  setInlineRuntime({
    media: { loadWebMedia: async () => loaded, detectMime: async () => undefined },
    system: { runCommandWithTimeout },
  } as never)
})

describe("Inline media uploads", () => {
  it.each([
    ["video", "video/quicktime", "clip.mov", "document"],
    ["video", "video/webm", "clip.webm", "document"],
    ["video", "video/mp4", "clip.m4v", "document"],
    ["video", "video/mp4", "clip.mp4", "video"],
    ["image", "image/svg+xml", "logo.svg", "document"],
    ["image", "image/heic", "photo.heic", "document"],
    // The server refuses these as photos.
    ["image", "image/webp", "photo.webp", "document"],
    ["image", "image/gif", "wave.gif", "document"],
    ["image", "image/jpeg", "photo.jpg", "photo"],
    ["image", "image/png", "chart.png", "photo"],
  ])("sends %s %s named %s as a %s", async (kind, contentType, fileName, type) => {
    expect(await upload({ buffer: Buffer.from([1, 2, 3]), kind, contentType, fileName })).toEqual({ kind: type, [`${type}Id`]: 9n })
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({ type, fileName }))
  })

  it("names a file that could not be sent without its folder", () => {
    expect(inlineMediaFallbackText("/Users/owner/.openclaw/media/clip.mov")).toBe("I couldn't attach clip.mov")
    expect(inlineMediaFallbackText("file:///Users/owner/my%20clip.mov")).toBe("I couldn't attach my clip.mov")
    expect(inlineMediaFallbackText("data:image/png;base64,AAA/BBB")).toBe("I couldn't attach the file")
    expect(inlineMediaFallbackText("https://example.com/a.png")).toBe("Attachment: https://example.com/a.png")
  })

  it("sends a video's own size and length, and the old values when its header is unreadable", async () => {
    const video = { kind: "video", contentType: "video/mp4", fileName: "clip.mp4" }
    await upload({ ...video, buffer: mp4(turned) })
    expect(uploadFile).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1080, height: 1920, duration: 12 }))
    await upload({ ...video, buffer: mp4(upright).subarray(0, 90) })
    expect(uploadFile).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1280, height: 720, duration: 1 }))
    expect(readMp4Info(mp4(upright))).toEqual({ width: 1920, height: 1080, duration: 12 })
  })

  const speech = { kind: "audio", contentType: "audio/opus", fileName: "reply.opus", buffer: Buffer.from("OggS speech") }

  it("sends speech as a voice message with its length and waveform", async () => {
    runCommandWithTimeout.mockImplementation(async (argv: string[]) => {
      const pcm = new Int16Array(16_000).fill(8_000)
      await writeFile(argv.at(-1)!, Buffer.from(pcm.buffer))
      return { code: 0 }
    })
    expect(await upload(speech, { asVoice: true })).toEqual({ kind: "voice", voiceId: 9n })
    expect(uploadFile).toHaveBeenCalledWith({
      type: "voice", file: speech.buffer, fileName: "voice.ogg", contentType: "audio/ogg", duration: 2,
      waveform: new Uint8Array(50).fill(117),
    })
  })

  it("still sends speech as a file when it can't be measured", async () => {
    runCommandWithTimeout.mockRejectedValue(new Error("spawn ffmpeg ENOENT"))
    expect(await upload(speech, { asVoice: true })).toEqual({ kind: "document", documentId: 9n })
    expect(await upload({ ...speech, buffer: Buffer.from("ID3 mp3") }, { asVoice: true })).toEqual({ kind: "document", documentId: 9n })
    expect(runCommandWithTimeout).toHaveBeenCalledTimes(1)
  })

  it("keeps a long waveform to 96 bars with the loudest part of each", () => {
    const samples = new Int16Array(8_000 * 60)
    samples.fill(20_000, samples.length - 320)
    const waveform = voiceWaveform(samples)
    expect(waveform).toHaveLength(96)
    expect(waveform[94]).toBe(0)
    expect(waveform[95]).toBeGreaterThan(150)
  })

  it("keeps downloads private and deletes those older than a day when it saves a new one", async () => {
    const dir = path.join(os.tmpdir(), "openclaw-inline-downloads")
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o755)
    const [old, recent] = ["old", "recent"].map((name) => path.join(dir, `${process.pid}-${name}.txt`)) as [string, string]
    await writeFile(old, "")
    await writeFile(recent, "")
    const twoDaysAgo = Date.now() / 1000 - 2 * 86_400
    await utimes(old, twoDaysAgo, twoDaysAgo)
    loaded = { buffer: Buffer.from("x"), kind: "document", contentType: "text/plain", fileName: "note.txt" }
    const saved = await downloadInlineMediaFromUrl({ cfg: {}, mediaUrl: "https://example.com/note.txt" })
    await expect(access(old)).rejects.toThrow("ENOENT")
    await access(recent)
    await access(saved.path)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })
})
