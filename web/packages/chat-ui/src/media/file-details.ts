/**
 * What only the finished file and voice rows draw. In a module of its own,
 * so it loads with the content chunk and not before the first paint
 * (`frame.ts` has what the first frame needs).
 *
 * Mac parity:
 * - Waveform: 48 bars, bucket maximum, relative scale, `pow(0.72)`, at least
 *   0.12; an empty waveform draws flat bars at 0.12 (`AudioWaveformView.swift`).
 * - Document icons: by MIME type, then extension (`DocumentIconResolver.swift`),
 *   reduced to the categories a web icon set needs.
 */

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

export const waveformBarCount = 48
export const waveformMinLevel = 0.12

/**
 * Bar heights in [0.12, 1] from waveform samples (0 to 255): the maximum of
 * each bucket, scaled relative to the waveform's range, then `pow(0.72)`.
 */
export const waveformBars = (samples: Uint8Array | undefined, count = waveformBarCount): number[] => {
  const bars = Math.max(1, Math.floor(count))
  if (!samples || samples.length === 0) return Array.from({ length: bars }, () => waveformMinLevel)
  const buckets: number[] = []
  for (let bar = 0; bar < bars; bar += 1) {
    const from = Math.floor((bar * samples.length) / bars)
    const to = Math.max(from + 1, Math.floor(((bar + 1) * samples.length) / bars))
    let max = 0
    for (let index = from; index < to && index < samples.length; index += 1) max = Math.max(max, samples[index] ?? 0)
    buckets.push(max / 255)
  }
  const min = Math.min(...buckets)
  const spread = Math.max(...buckets) - min
  return buckets.map((value) => {
    const relative = spread > 0 ? Math.max(value, (value - min) / spread) : value
    return Math.max(waveformMinLevel, Math.min(1, relative ** 0.72))
  })
}
