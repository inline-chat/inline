/**
 * What only the finished file and voice rows draw. In a module of its own,
 * so it loads with the content chunk and not before the first paint
 * (`frame.ts` has what the first frame needs).
 *
 * Mac parity:
 * - Waveform: `VoiceWaveformLayer.swift`.
 * - Document icons: by MIME type, then extension (`DocumentIconResolver.swift`),
 *   reduced to the categories a web icon set needs.
 */

import { voiceMetrics, type VoiceFrame } from "./frame"

export type FileIcon =
  | "pdf"
  | "image"
  | "video"
  | "audio"
  | "archive"
  | "code"
  | "text"
  | "spreadsheet"
  | "presentation"
  | "document"

const iconByExtension: Readonly<Record<string, FileIcon>> = {
  pdf: "pdf",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  heic: "image",
  svg: "image",
  mp4: "video",
  mov: "video",
  webm: "video",
  mkv: "video",
  mp3: "audio",
  m4a: "audio",
  wav: "audio",
  ogg: "audio",
  flac: "audio",
  zip: "archive",
  gz: "archive",
  tgz: "archive",
  tar: "archive",
  rar: "archive",
  "7z": "archive",
  dmg: "archive",
  js: "code",
  ts: "code",
  tsx: "code",
  jsx: "code",
  swift: "code",
  rs: "code",
  py: "code",
  go: "code",
  java: "code",
  kt: "code",
  c: "code",
  h: "code",
  cpp: "code",
  json: "code",
  yaml: "code",
  yml: "code",
  html: "code",
  css: "code",
  sh: "code",
  txt: "text",
  md: "text",
  rtf: "text",
  log: "text",
  csv: "spreadsheet",
  xls: "spreadsheet",
  xlsx: "spreadsheet",
  numbers: "spreadsheet",
  ppt: "presentation",
  pptx: "presentation",
  key: "presentation",
  doc: "document",
  docx: "document",
  pages: "document",
}

/** The extension of a file name, lowercased, without the dot; undefined when it has none. */
const fileExtension = (fileName: string): string | undefined => {
  const dot = fileName.lastIndexOf(".")
  if (dot <= 0 || dot === fileName.length - 1) return undefined
  return fileName.slice(dot + 1).toLowerCase()
}

export const fileIcon = (mimeType: string, fileName: string): FileIcon => {
  const mime = mimeType.toLowerCase().split(";")[0]?.trim() ?? ""
  if (mime === "application/pdf") return "pdf"
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  if (mime.startsWith("audio/")) return "audio"
  if (/zip|compressed|x-tar|gzip|x-7z|x-rar/.test(mime)) return "archive"
  if (/spreadsheet|ms-excel|csv/.test(mime)) return "spreadsheet"
  if (/presentation|powerpoint/.test(mime)) return "presentation"
  const extension = fileExtension(fileName)
  const byExtension = extension ? iconByExtension[extension] : undefined
  if (byExtension) return byExtension
  if (mime.startsWith("text/")) return "text"
  return "document"
}

/** How many bars fit between a voice note's button and its time. */
export const voiceBarCount = ({ width, durationText }: Pick<VoiceFrame, "width" | "durationText">): number => {
  const { button, gap, bar, barGap } = voiceMetrics
  // At 11px with digits of one width: about 6.8px a digit, 3.2px a colon.
  const time = [...durationText].reduce((sum, character) => sum + (character === ":" ? 3.2 : 6.8), 0)
  return Math.max(1, Math.floor((width - button - gap * 2 - Math.ceil(time) + barGap) / (bar + barGap)))
}

/** Levels closer together than this share of full scale draw nearly even, so steady noise doesn't look like speech. */
const MINIMUM_SPREAD = 0.2
/** Below this peak the recording is close to silence and its bars stay low. */
const QUIET_PEAK = 0.15

/**
 * `count` bar heights, 0 to 1, from waveform samples (0 to 255). Mac:
 * `VoiceWaveformBars.heights`. Recorders keep the loudest level of each
 * moment, so a long note's samples all sit near the top: the range it really
 * uses is stretched, from its tenth percentile (one pause must not flatten the
 * rest) to its peak.
 */
export const waveformBars = (samples: Uint8Array | undefined, count: number): number[] => {
  const levels = resample(samples ?? new Uint8Array(), count)
  const sorted = levels.toSorted((a, b) => a - b)
  const peak = sorted.at(-1) ?? 0
  if (peak <= 0) return levels.map(() => 0)
  const quiet = sorted[Math.floor((sorted.length - 1) / 10)]!
  const floor = Math.max(0, Math.min(quiet, peak - MINIMUM_SPREAD))
  const loudness = Math.min(1, peak / QUIET_PEAK)
  return levels.map((level) => (0.12 + (0.88 * Math.max(0, level - floor)) / (peak - floor)) * loudness)
}

/** `count` levels from 0 to 1: the average of each stretch, or points between the samples when there are fewer. */
const resample = (samples: Uint8Array, count: number): number[] =>
  Array.from({ length: count }, (_, index) => {
    if (samples.length === 0) return 0
    if (samples.length < count) {
      const position = count > 1 ? (index * (samples.length - 1)) / (count - 1) : 0
      const before = Math.floor(position)
      const from = samples[before]!
      return (from + ((samples[before + 1] ?? from) - from) * (position - before)) / 255
    }
    const start = Math.floor((index * samples.length) / count)
    const end = Math.max(start + 1, Math.floor(((index + 1) * samples.length) / count))
    return samples.subarray(start, end).reduce((sum, sample) => sum + sample, 0) / (end - start) / 255
  })
