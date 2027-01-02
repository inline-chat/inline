// Reads the one VP9 track of a video sticker. Telegram keeps transparency as a second VP9 stream in each
// block's BlockAdditional, which general WebM readers skip. Files come from people, so every size is checked
// against the bytes that are really there and nothing is read outside its parent element.

export class StickerFileError extends Error {
  override readonly name = "StickerFileError"
}

export type WebmFrame = { timeMs: number; color: Uint8Array; alpha?: Uint8Array }
export type WebmTrack = { width: number; height: number; frames: WebmFrame[]; durationMs: number }

const ID = {
  segment: 0x18538067,
  info: 0x1549a966,
  timestampScale: 0x2ad7b1,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackNumber: 0xd7,
  trackType: 0x83,
  codecId: 0x86,
  defaultDuration: 0x23e383,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  cluster: 0x1f43b675,
  timestamp: 0xe7,
  simpleBlock: 0xa3,
  blockGroup: 0xa0,
  block: 0xa1,
  blockAdditions: 0x75a1,
  blockMore: 0xa6,
  blockAddId: 0xee,
  blockAdditional: 0xa5,
  ebml: 0x1a45dfa3,
} as const

/** The level 1 elements that end a cluster or segment written without a size. */
const TOP_LEVEL = new Set<number>([ID.info, ID.tracks, ID.cluster, 0x114d9b74, 0x1c53bb6b, 0x1254c367, 0x1941a469, 0x1043a770])

type Element = { id: number; start: number; end: number }

const damaged = () => new StickerFileError("The video file is damaged")

function varint(data: Uint8Array, at: number, end: number, keepMarker: boolean): { value: number; size: number } {
  const first = data[at]
  if (at >= end || first === undefined || first === 0) throw damaged()
  const size = Math.clz32(first) - 23
  if (at + size > end) throw damaged()
  let value = keepMarker ? first : first & (0xff >> size)
  let unknown = (first & (0xff >> size)) === 0xff >> size
  for (let i = 1; i < size; i++) {
    const byte = data[at + i]!
    value = value * 256 + byte
    unknown &&= byte === 0xff
  }
  return { value: unknown && !keepMarker ? Infinity : value, size }
}

function* elements(data: Uint8Array, start: number, end: number, insideCluster = false): Generator<Element> {
  let at = start
  while (at < end) {
    const id = varint(data, at, end, true)
    if (insideCluster && TOP_LEVEL.has(id.value)) return
    const size = varint(data, at + id.size, end, false)
    const bodyStart = at + id.size + size.size
    let bodyEnd = bodyStart + size.value
    if (size.value === Infinity) {
      if (id.value === ID.segment) bodyEnd = end
      else if (id.value === ID.cluster) bodyEnd = clusterEnd(data, bodyStart, end)
      else throw damaged()
    }
    if (bodyEnd > end) throw damaged()
    yield { id: id.value, start: bodyStart, end: bodyEnd }
    at = bodyEnd
  }
}

function clusterEnd(data: Uint8Array, start: number, end: number): number {
  let last = start
  for (const element of elements(data, start, end, true)) last = element.end
  return last
}

function uint(data: Uint8Array, element: Element): number {
  if (element.end - element.start > 8) throw damaged()
  let value = 0
  for (let i = element.start; i < element.end; i++) value = value * 256 + data[i]!
  return value
}

export function readWebm(data: Uint8Array, limits: { maxFrames: number }): WebmTrack {
  let segment: Element | undefined
  let first = true
  for (const element of elements(data, 0, data.length)) {
    if (first && element.id !== ID.ebml) throw new StickerFileError("This is not a WebM file")
    first = false
    if (element.id === ID.segment) {
      segment = element
      break
    }
  }
  if (!segment) throw damaged()

  let scale = 1_000_000
  let track: { number: number; width: number; height: number; frameMs?: number } | undefined
  const frames: WebmFrame[] = []

  const addBlock = (block: Element, clusterTime: number, alpha?: Uint8Array) => {
    if (!track) throw damaged()
    const number = varint(data, block.start, block.end, false)
    const head = block.start + number.size
    if (head + 3 > block.end) throw damaged()
    if (number.value !== track.number) return
    if (data[head + 2]! & 0x06) throw new StickerFileError("Laced video blocks are not supported")
    if (frames.length >= limits.maxFrames) throw new StickerFileError("The video has too many frames")
    const relative = ((data[head]! << 24) >> 16) | data[head + 1]!
    frames.push({
      timeMs: ((clusterTime + relative) * scale) / 1_000_000,
      color: data.subarray(head + 3, block.end),
      ...(alpha ? { alpha } : {}),
    })
  }

  for (const top of elements(data, segment.start, segment.end)) {
    if (top.id === ID.info) {
      for (const item of elements(data, top.start, top.end)) {
        if (item.id === ID.timestampScale) scale = uint(data, item)
      }
    } else if (top.id === ID.tracks) {
      for (const entry of elements(data, top.start, top.end)) {
        if (entry.id !== ID.trackEntry || track) continue
        const found = readTrack(data, entry)
        if (found) track = found
      }
      if (!track) throw new StickerFileError("The file has no VP9 video")
    } else if (top.id === ID.cluster) {
      let time = 0
      for (const item of elements(data, top.start, top.end, true)) {
        if (item.id === ID.timestamp) time = uint(data, item)
        else if (item.id === ID.simpleBlock) addBlock(item, time)
        else if (item.id === ID.blockGroup) {
          let block: Element | undefined
          let alpha: Uint8Array | undefined
          for (const part of elements(data, item.start, item.end)) {
            if (part.id === ID.block) block = part
            else if (part.id === ID.blockAdditions) alpha = readAlpha(data, part) ?? alpha
          }
          if (block) addBlock(block, time, alpha)
        }
      }
    }
  }

  const start = frames[0]
  const last = frames[frames.length - 1]
  if (!track || !start || !last) throw new StickerFileError("The video has no frames")
  const frameMs = track.frameMs ?? (frames.length > 1 ? (last.timeMs - start.timeMs) / (frames.length - 1) : 0)
  return { width: track.width, height: track.height, frames, durationMs: last.timeMs - start.timeMs + frameMs }
}

function readTrack(data: Uint8Array, entry: Element) {
  let number = 0
  let type = 0
  let codec = ""
  let width = 0
  let height = 0
  let frameMs: number | undefined
  for (const item of elements(data, entry.start, entry.end)) {
    if (item.id === ID.trackNumber) number = uint(data, item)
    else if (item.id === ID.trackType) type = uint(data, item)
    else if (item.id === ID.codecId) codec = Buffer.from(data.subarray(item.start, item.end)).toString("latin1").split("\0")[0]!
    else if (item.id === ID.defaultDuration) frameMs = uint(data, item) / 1_000_000
    else if (item.id === ID.video) {
      for (const field of elements(data, item.start, item.end)) {
        if (field.id === ID.pixelWidth) width = uint(data, field)
        else if (field.id === ID.pixelHeight) height = uint(data, field)
      }
    }
  }
  if (type !== 1 || codec !== "V_VP9" || !width || !height) return undefined
  return { number, width, height, ...(frameMs ? { frameMs } : {}) }
}

function readAlpha(data: Uint8Array, additions: Element): Uint8Array | undefined {
  for (const more of elements(data, additions.start, additions.end)) {
    if (more.id !== ID.blockMore) continue
    let id = 1
    let payload: Element | undefined
    for (const item of elements(data, more.start, more.end)) {
      if (item.id === ID.blockAddId) id = uint(data, item)
      else if (item.id === ID.blockAdditional) payload = item
    }
    if (id === 1 && payload) return data.subarray(payload.start, payload.end)
  }
  return undefined
}
