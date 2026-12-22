import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { withTempDownloadPath } from "openclaw/plugin-sdk/temp-path"
import { getInlineRuntime } from "../runtime.js"

type Mp4Box = { type: string; start: number; end: number }

/** Boxes directly inside `start..end`; stops at the first malformed one. */
function* mp4Boxes(file: Buffer, start: number, end: number): Generator<Mp4Box> {
  let at = start
  while (at + 8 <= end) {
    let size = file.readUInt32BE(at)
    let header = 8
    if (size === 1 && at + 16 <= end) {
      size = Number(file.readBigUInt64BE(at + 8))
      header = 16
    } else if (size === 0) {
      size = end - at
    }
    if (size < header || at + size > end) return
    yield { type: file.toString("latin1", at + 4, at + 8), start: at + header, end: at + size }
    at += size
  }
}

/** Display size and whole seconds from an MP4's header, or undefined when it can't be read. */
export function readMp4Info(file: Buffer): { width: number; height: number; duration: number } | undefined {
  try {
    const moov = [...mp4Boxes(file, 0, file.length)].find((box) => box.type === "moov")
    if (!moov) return undefined
    let duration = 0
    let size: { width: number; height: number } | undefined
    for (const box of mp4Boxes(file, moov.start, moov.end)) {
      if (box.type === "mvhd") {
        const wide = file.readUInt8(box.start) === 1
        const timescale = file.readUInt32BE(box.start + (wide ? 20 : 12))
        const units = wide ? Number(file.readBigUInt64BE(box.start + 24)) : file.readUInt32BE(box.start + 16)
        duration = units / timescale
      } else if (box.type === "trak" && !size) {
        const tkhd = [...mp4Boxes(file, box.start, box.end)].find((child) => child.type === "tkhd")
        if (!tkhd) continue
        const matrix = tkhd.start + (file.readUInt8(tkhd.start) === 1 ? 52 : 40)
        const width = Math.round(file.readUInt32BE(matrix + 36) / 65_536)
        const height = Math.round(file.readUInt32BE(matrix + 40) / 65_536)
        // Audio tracks have no size.
        if (width === 0 || height === 0) continue
        // Phones store portrait video as landscape plus a quarter turn.
        const turned = file.readInt32BE(matrix) === 0 && file.readInt32BE(matrix + 4) !== 0
        size = turned ? { width: height, height: width } : { width, height }
      }
    }
    if (!size || !Number.isFinite(duration) || duration <= 0) return undefined
    return { ...size, duration: Math.max(1, Math.round(duration)) }
  } catch {
    return undefined
  }
}

const VOICE_SAMPLE_RATE = 8_000
const VOICE_WINDOW_SAMPLES = 320
const VOICE_WAVEFORM_BARS = 96

/** Same scale as Inline's recorder: average power per 40 ms, quiet parts lifted, loudest per bar. */
export function voiceWaveform(samples: Int16Array): Uint8Array {
  const levels: number[] = []
  for (let start = 0; start < samples.length; start += VOICE_WINDOW_SAMPLES) {
    const window = samples.subarray(start, start + VOICE_WINDOW_SAMPLES)
    const power = Math.sqrt(window.reduce((sum, sample) => sum + sample * sample, 0) / window.length) / 32_768
    levels.push(power <= 0.001 ? 0 : Math.min(255, Math.round(255 * power ** 0.55)))
  }
  if (levels.length <= VOICE_WAVEFORM_BARS) return Uint8Array.from(levels)
  return Uint8Array.from({ length: VOICE_WAVEFORM_BARS }, (_, bar) => Math.max(...levels.slice(
    Math.floor((levels.length * bar) / VOICE_WAVEFORM_BARS),
    Math.floor((levels.length * (bar + 1)) / VOICE_WAVEFORM_BARS),
  )))
}

export type InlineVoiceInfo = { fileName: string; contentType: string; duration: number; waveform: Uint8Array }

/**
 * What Inline needs to show audio as a voice message, or undefined when the
 * file is in another format or ffmpeg is missing or can't read it.
 */
export async function measureVoice(file: Buffer): Promise<InlineVoiceInfo | undefined> {
  // Hosts name Ogg Opus speech ".opus", which Inline doesn't take, so go by the bytes.
  const format = file.toString("latin1", 0, 4) === "OggS"
    ? { fileName: "voice.ogg", contentType: "audio/ogg" }
    : file.toString("latin1", 4, 8) === "ftyp"
      ? { fileName: "voice.m4a", contentType: "audio/mp4" }
      : undefined
  if (!format) return undefined
  try {
    return await withTempDownloadPath({ prefix: "inline-voice", fileName: format.fileName }, async (source) => {
      const pcmPath = `${source}.pcm`
      await writeFile(source, file)
      const result = await getInlineRuntime().system.runCommandWithTimeout([
        "ffmpeg", "-v", "error", "-nostdin", "-i", source, "-map", "0:a:0",
        "-ac", "1", "-ar", String(VOICE_SAMPLE_RATE), "-f", "s16le", pcmPath,
      ], {
        timeoutMs: 30_000,
        // A gateway started as a service often has a PATH without the Homebrew folders.
        env: { PATH: [process.env.PATH ?? "", "/opt/homebrew/bin", "/usr/local/bin"].join(path.delimiter) },
      })
      if (result.code !== 0) return undefined
      const pcm = await readFile(pcmPath)
      const samples = new Int16Array(Math.floor(pcm.length / 2))
      for (let index = 0; index < samples.length; index += 1) samples[index] = pcm.readInt16LE(index * 2)
      if (samples.length === 0) return undefined
      return {
        ...format,
        duration: Math.max(1, Math.round(samples.length / VOICE_SAMPLE_RATE)),
        waveform: voiceWaveform(samples),
      }
    })
  } catch {
    return undefined
  }
}
