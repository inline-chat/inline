/**
 * Where, when and with what a picture or video was taken, taken out of its
 * file. A photo is drawn anew (`image/prepare-image.ts`); a photo that goes as
 * a file and every video go through here, as on the Mac
 * (`MediaSendPreparation.anonymizedFileCopy`, `VideoCompressor`).
 *
 * Nothing is decoded: the blocks that say these things are cut out (JPEG, PNG,
 * WebP) or blanked in place, so that no offset moves (HEIC, AVIF, MP4, MOV).
 * Pixels, sound and color profile stay as they are, and the picture stays
 * upright.
 */

/** `file` without them, or `file` itself when it has none (or is of a kind that is not read here). */
export const withoutMetadata = async (file: Blob): Promise<Blob> => {
  const head = await bytesOf(file.slice(0, 16))
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return cut(file, jpegParts(await bytesOf(file)))
  if (textAt(head, 0, 8) === PNG_SIGNATURE) return cut(file, pngParts(await bytesOf(file)))
  if (textAt(head, 0, 4) === "RIFF" && textAt(head, 8, 4) === "WEBP") return cut(file, webpParts(await bytesOf(file)))
  if (ISO_FIRST_BOXES.has(textAt(head, 4, 4))) return await blanked(file)
  return file
}

/** Whether a picture's file names the camera that took it. A screenshot, an export or a download does not (`MediaSendPreparation.classify`). */
export const namesCamera = async (file: Blob): Promise<boolean> => {
  const exif = readExif(await bytesOf(file))
  return exif !== undefined && exif.camera && !exif.screenshot
}

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const textAt = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length))
const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))

/** The kept runs of a file, put together; the file itself when nothing went (its EXIF may say which way is up and no more). */
const cut = (file: Blob, parts: Uint8Array[]): Blob =>
  parts.reduce((size, part) => size + part.length, 0) === file.size ? file : new Blob(parts as Uint8Array<ArrayBuffer>[], { type: file.type })

// JPEG: segments of a marker and a length, with the pixels between them.

const jpegParts = (bytes: Uint8Array): Uint8Array[] => {
  const view = viewOf(bytes)
  const parts: Uint8Array[] = []
  let from = 0
  let at = 2
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at += 1
      continue
    }
    // The end of the picture. What some phones put behind it (a motion photo's video, a depth map) has blocks of its own.
    if (marker === 0xd9) return [...parts, bytes.subarray(from, at + 2)]
    const next = at + 2 + view.getUint16(at + 2)
    if (isIdentifyingSegment(marker, bytes, at)) {
      parts.push(bytes.subarray(from, at))
      from = next
      // EXIF also says which way is up.
      const orientation = marker === 0xe1 ? readExif(bytes.subarray(at, next))?.orientation : undefined
      if (orientation !== undefined && orientation > 1) parts.push(uprightSegment(orientation))
    }
    at = marker === 0xda ? endOfScan(bytes, next) : next
  }
  return [...parts, bytes.subarray(from)]
}

/** Everything an app or a camera may add, but for what decoding needs: JFIF, the color profile and Adobe's color transform. */
const isIdentifyingSegment = (marker: number, bytes: Uint8Array, at: number) =>
  marker === 0xfe || (marker > 0xe0 && marker <= 0xef && marker !== 0xee && !(marker === 0xe2 && textAt(bytes, at + 4, 11) === "ICC_PROFILE"))

/** Pixels run up to a marker; 0xff 0x00 is a byte of them, 0xff 0xd0 to 0xd7 a restart. */
const endOfScan = (bytes: Uint8Array, from: number): number => {
  let at = bytes.indexOf(0xff, from)
  while (at !== -1) {
    const next = bytes[at + 1] ?? 0
    if (next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at
    at = bytes.indexOf(0xff, at + (next === 0xff ? 1 : 2))
  }
  return bytes.length
}

const uprightSegment = (orientation: number) => Uint8Array.of(0xff, 0xe1, 0, 34, ...ascii("Exif\0\0"), ...uprightTiff(orientation))

// PNG: chunks of a length, a type, data and a checksum.

const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n"
const IDENTIFYING_CHUNKS = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "caBX"])

const pngParts = (bytes: Uint8Array): Uint8Array[] => {
  const view = viewOf(bytes)
  const parts: Uint8Array[] = []
  let from = 0
  for (let at = 8; at + 12 <= bytes.length; ) {
    const type = textAt(bytes, at + 4, 4)
    const next = at + 12 + view.getUint32(at)
    if (type === "IEND") return [...parts, bytes.subarray(from, next)]
    if (IDENTIFYING_CHUNKS.has(type)) {
      parts.push(bytes.subarray(from, at))
      from = next
      const orientation = type === "eXIf" ? readExif(bytes.subarray(at, next))?.orientation : undefined
      if (orientation !== undefined && orientation > 1) parts.push(uprightChunk(orientation))
    }
    at = next
  }
  return [...parts, bytes.subarray(from)]
}

const uprightChunk = (orientation: number) => {
  const checked = Uint8Array.of(...ascii("eXIf"), ...uprightTiff(orientation))
  let crc = ~0
  for (const byte of checked) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  const sum = ~crc
  return Uint8Array.of(0, 0, 0, checked.length - 4, ...checked, sum >>> 24, sum >>> 16, sum >>> 8, sum)
}

// WebP: chunks of a type, a length and data, filled up to an even length.

const webpParts = (bytes: Uint8Array): Uint8Array[] => {
  const view = viewOf(bytes)
  const parts: Uint8Array[] = []
  let from = 0
  for (let at = 12; at + 8 <= bytes.length; ) {
    const type = textAt(bytes, at, 4)
    const length = view.getUint32(at + 4, true)
    const next = at + 8 + length + (length % 2)
    if (type === "EXIF" || type === "XMP ") {
      parts.push(bytes.subarray(from, at))
      from = next
    }
    at = next
  }
  if (from === 0) return [bytes]
  parts.push(bytes.subarray(from))
  // The file's length, and which chunks it has, come first.
  const head = parts[0]!.slice()
  viewOf(head).setUint32(4, parts.reduce((size, part) => size + part.length, 0) - 8, true)
  if (textAt(head, 12, 4) === "VP8X") head[20]! &= ~0x0c
  return [head, ...parts.slice(1)]
}

// EXIF: a TIFF header and its entries.

/** One entry, the orientation. */
const uprightTiff = (orientation: number) => Uint8Array.of(...ascii("MM\0*"), 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0)

type Exif = { camera: boolean; screenshot: boolean; orientation: number | undefined }

/** What the file's EXIF says of its making. Every container here holds it as one run of bytes behind a name. */
const readExif = (bytes: Uint8Array): Exif | undefined => {
  // oxlint-disable-next-line no-control-regex -- the signatures have zero bytes
  const found = /(?:Exif\0\0|eXIf|EXIF[^]{4})(?=II\*\0|MM\0\*)/.exec(new TextDecoder("latin1").decode(bytes))
  if (!found) return undefined
  const tiff = bytes.subarray(found.index + found[0].length)
  const view = viewOf(tiff)
  const little = tiff[0] === 0x49
  const exif: Exif = { camera: false, screenshot: false, orientation: undefined }
  const readEntries = (at: number, nested: boolean) => {
    const count = view.getUint16(at, little)
    for (let entry = at + 2; entry < at + 2 + count * 12; entry += 12) {
      const tag = view.getUint16(entry, little)
      const length = view.getUint32(entry + 4, little)
      const value = () => textAt(tiff, length > 4 ? view.getUint32(entry + 8, little) : entry + 8, Math.min(length, 64))
      if (tag === 0x0112) exif.orientation = view.getUint16(entry + 8, little)
      // The camera's make and model, the lens, the exposure and the aperture.
      else if (tag === 0x010f || tag === 0x0110 || tag === 0xa434) exif.camera ||= /[!-~]/.test(value())
      else if (tag === 0x829a || tag === 0x829d) exif.camera = true
      else if (tag === 0x9286) exif.screenshot = /screenshot/i.test(value())
      else if (tag === 0x8769 && !nested) readEntries(view.getUint32(entry + 8, little), true)
    }
  }
  try {
    readEntries(view.getUint32(4, little), false)
  } catch {
    // Cut short or broken: what was read before that stands.
  }
  return exif
}

// HEIC, AVIF, MP4 and MOV: boxes of a length and a type, some inside others.

const ISO_FIRST_BOXES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"])

type Box = { type: string; at: number; body: number; end: number }

const boxAt = (header: Uint8Array, at: number, end: number): Box | undefined => {
  if (header.length < 8) return undefined
  const view = viewOf(header)
  const short = view.getUint32(0)
  const long = short === 1 && header.length >= 16
  const size = long ? Number(view.getBigUint64(8)) : short === 0 ? end - at : short
  const box = { type: textAt(header, 4, 4), at, body: at + (long ? 16 : 8), end: at + size }
  return box.body <= box.end && box.end <= end ? box : undefined
}

function* boxesIn(bytes: Uint8Array, from: number, end: number): Generator<Box> {
  for (let box = boxAt(bytes.subarray(from, from + 16), from, end); box; box = boxAt(bytes.subarray(box.end, box.end + 16), box.end, end)) yield box
}

/** The same file with the bytes that identify it overwritten. Only its indexes are read into memory, not the pictures or the sound. */
const blanked = async (file: Blob): Promise<Blob> => {
  const patches: Patch[] = []
  let box = boxAt(await bytesOf(file.slice(0, 16)), 0, file.size)
  // A recording in fragments has thousands of boxes; what is read here comes before them.
  for (let count = 0; box && count < 1_000; count += 1) {
    if (box.type === "moov") patches.push(...moviePatches(await bytesOf(file.slice(box.at, box.end)), box))
    else if (box.type === "meta") patches.push(...itemPatches(await bytesOf(file.slice(box.at, box.end)), box))
    // XMP and content credentials.
    else if (box.type === "uuid") patches.push(freed(await bytesOf(file.slice(box.at, box.body)), box))
    box = boxAt(await bytesOf(file.slice(box.end, box.end + 16)), box.end, file.size)
  }
  const parts: BlobPart[] = []
  let from = 0
  for (const { at, length, head } of patches.sort((a, b) => a.at - b.at)) {
    if (at < from || at + length > file.size) continue
    const bytes = new Uint8Array(length)
    if (head) bytes.set(head)
    parts.push(file.slice(from, at), bytes)
    from = at + length
  }
  return from === 0 ? file : new Blob([...parts, file.slice(from)], { type: file.type })
}

/** Bytes to unset, but for their first ones. */
type Patch = { at: number; length: number; head?: Uint8Array }

/** A box of the same length that says nothing; `header` is its length and type. */
const freed = (header: Uint8Array, box: Box): Patch => {
  const head = header.slice()
  head.set(ascii("free"), 4)
  return { at: box.at, length: box.end - box.at, head }
}

/**
 * A movie: its own and its tracks' descriptions (`udta` and `meta`: location,
 * camera, software, author) become free space, as do tracks of such facts over
 * time (a sports camera's GPS) with what they hold; its dates and its tracks'
 * names (a camera's make, at times) are unset.
 */
const moviePatches = (index: Uint8Array, { at: start, body, end }: Box): Patch[] => {
  const patches: Patch[] = []
  const unset = (at: number, to: number) => {
    if (index.subarray(at, to).some((byte) => byte !== 0)) patches.push({ at: start + at, length: to - at })
  }
  const visit = (from: number, to: number) => {
    for (const box of boxesIn(index, from, to)) {
      const facts = box.type === "trak" && isFactsTrack(index, box)
      if (facts) patches.push(...samplesOf(index, box))
      if (facts || box.type === "udta" || box.type === "meta") {
        const { length, head } = freed(index.subarray(box.at, box.body), box)
        patches.push({ at: start + box.at, length, head })
      }
      // Version and flags, then made and changed: 32 bits each, or 64 in version 1.
      else if (box.type === "mvhd" || box.type === "tkhd" || box.type === "mdhd") unset(box.body + 4, box.body + (index[box.body] === 1 ? 20 : 12))
      // Version and flags, a reserved word, what the track holds, three more reserved words, then the name.
      else if (box.type === "hdlr") unset(box.body + 24, box.end)
      else if (box.type === "trak" || box.type === "mdia") visit(box.body, box.end)
    }
  }
  visit(body - start, end - start)
  return patches
}

/** The box at the end of a path of types. */
const boxIn = (index: Uint8Array, box: Box | undefined, ...path: string[]): Box | undefined => {
  for (const type of path) {
    if (!box) return undefined
    box = [...boxesIn(index, box.body, box.end)].find((inner) => inner.type === type)
  }
  return box
}

const isFactsTrack = (index: Uint8Array, track: Box): boolean => {
  const handler = boxIn(index, track, "mdia", "hdlr")
  return handler !== undefined && textAt(index, handler.body + 8, 4) === "meta"
}

/** Where in the file a track's samples are: chunk by chunk, as its tables have it. */
const samplesOf = (index: Uint8Array, track: Box): Patch[] => {
  const tables = boxIn(index, track, "mdia", "minf", "stbl")
  const [sizes, runs, short, long] = ["stsz", "stsc", "stco", "co64"].map((type) => boxIn(index, tables, type))
  const offsets = short ?? long
  if (!sizes || !runs || !offsets) return []
  const view = viewOf(index)
  const u32 = (at: number) => view.getUint32(at)
  const patches: Patch[] = []
  try {
    const oneSize = u32(sizes.body + 4)
    let sample = sizes.body + 12
    let run = runs.body + 8
    const chunks = u32(offsets.body + 4)
    for (let chunk = 1; chunk <= chunks; chunk += 1) {
      const place = offsets.body + 8 + (chunk - 1) * (short ? 4 : 8)
      // The next run of chunks with another number of samples.
      if (run + 24 <= runs.end && u32(run + 12) <= chunk) run += 12
      let left = u32(run + 4)
      let length = oneSize * left
      if (oneSize === 0) for (; left > 0; left -= 1, sample += 4) length += u32(sample)
      if (length > 0) patches.push({ at: short ? u32(place) : Number(view.getBigUint64(place)), length })
    }
  } catch {
    // Tables cut short: the samples found before that.
  }
  return patches
}

/** Where its TIFF header is (at once), the header, and no entries. */
const NO_EXIF = Uint8Array.of(0, 0, 0, 0, ...ascii("MM\0*"), 0, 0, 0, 8, 0, 0, 0, 0, 0, 0)

/** A picture: the items that hold its EXIF and XMP. Which way is up is a property of the picture, not in them. */
const itemPatches = (index: Uint8Array, { at: start, body }: Box): Patch[] => {
  const view = viewOf(index)
  const patches: Patch[] = []
  const identifying = new Map<number, string>()
  // `meta` starts with a version and flags; so do the boxes read here.
  const boxes = [...boxesIn(index, body - start + 4, index.length)]
  const find = (type: string) => boxes.find((box) => box.type === type)
  const [items, places, data] = [find("iinf"), find("iloc"), find("idat")]
  if (!items || !places) return patches
  for (const item of boxesIn(index, items.body + (index[items.body] === 0 ? 6 : 8), items.end)) {
    // Version 2 has 16-bit IDs, 3 has 32; then a protection index and the type.
    const wide = index[item.body] === 3
    const type = textAt(index, item.body + (wide ? 10 : 8), 4)
    if (type === "Exif" || type === "mime") identifying.set(wide ? view.getUint32(item.body + 4) : view.getUint16(item.body + 4), type)
  }
  let at = places.body + 4
  /** The next field, `size` bytes long. */
  const read = (size: number) => {
    let value = 0
    for (let left = size; left > 0; left -= 1) value = value * 256 + (index[at++] ?? 0)
    return value
  }
  const version = index[places.body]!
  const sizes = read(2)
  const [offsetSize, lengthSize, baseSize, indexSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15, version > 0 ? sizes & 15 : 0]
  const idSize = version < 2 ? 2 : 4
  for (let left = read(idSize); left > 0 && at < places.end; left -= 1) {
    const id = read(idSize)
    const inData = version > 0 && (read(2) & 15) === 1
    read(2)
    const base = read(baseSize) + (inData && data ? start + data.body : 0)
    for (let extents = read(2); extents > 0 && at < places.end; extents -= 1) {
      read(indexSize)
      const offset = base + read(offsetSize)
      const length = read(lengthSize)
      // Some readers refuse a picture whose EXIF is not EXIF: one with no entries stays.
      const head = identifying.get(id) === "Exif" && length >= NO_EXIF.length ? { head: NO_EXIF } : {}
      if (identifying.has(id) && length > 0) patches.push({ at: offset, length, ...head })
    }
  }
  return patches
}
