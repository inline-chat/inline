/**
 * Where, when and with what a picture or video was taken, taken out of its
 * file. A photo is drawn anew (`image/prepare-image.ts`); a photo that goes as
 * a file and every video go through here, as on the Mac
 * (`MediaSendPreparation.anonymizedFileCopy`, `VideoCompressor`).
 *
 * Nothing is decoded: what says these things is cut out (JPEG, PNG, WebP) or
 * blanked in place, so that no offset moves (HEIC, AVIF, MP4, MOV, WebM, MKV).
 * Pixels, sound, captions and color profile stay as they are, and the picture
 * stays upright.
 */

/** `file` without them, or `file` itself when it has none (or is of a kind that is not read here). */
export const withoutMetadata = async (file: Blob): Promise<Blob> => {
  const head = await bytesOf(file.slice(0, 16))
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return cut(file, jpegParts(await bytesOf(file)))
  if (textAt(head, 0, 8) === PNG_SIGNATURE) return cut(file, pngParts(await bytesOf(file)))
  if (textAt(head, 0, 4) === "RIFF" && textAt(head, 8, 4) === "WEBP") return cut(file, webpParts(await bytesOf(file)))
  if (ISO_FIRST_BOXES.has(textAt(head, 4, 4)) && textAt(head, 8, 4) !== CANON_RAW) return await isoWithoutFacts(file)
  if (textAt(head, 0, 4) === EBML) return blanked(file, await matroskaFacts(file))
  return file
}

/** Whether a picture's file names the camera that took it. A screenshot, an export or a download does not (`MediaSendPreparation.classify`). */
export const namesCamera = async (file: Blob): Promise<boolean> => {
  const exif = readExif(await bytesOf(file))
  return exif !== undefined && exif.camera && !exif.screenshot
}

/** Whether a picture moves: drawn anew, it would stand still. Every GIF is taken to, as on the Mac. */
export const isAnimated = async (file: Blob): Promise<boolean> => {
  const head = await bytesOf(file.slice(0, 21))
  if (textAt(head, 0, 4) === "GIF8" || textAt(head, 4, 8) === "ftypavis") return true
  if (textAt(head, 0, 4) === "RIFF") return textAt(head, 12, 4) === "VP8X" && (head[20]! & 0x02) !== 0
  if (textAt(head, 0, 8) !== PNG_SIGNATURE) return false
  for (const { type } of pngChunks(await bytesOf(file))) if (type === "acTL" || type === "IDAT") return type === "acTL"
  return false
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
  while (at !== -1 && at + 4 <= bytes.length) {
    const marker = bytes[at + 1]!
    // Bytes between the segments are passed over, as decoders do.
    if (bytes[at] !== 0xff || marker === 0 || marker === 0xff) {
      at = bytes.indexOf(0xff, at + 1)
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

function* pngChunks(bytes: Uint8Array): Generator<{ type: string; at: number; next: number }> {
  const view = viewOf(bytes)
  for (let at = 8, next = 8; at + 12 <= bytes.length; at = next) {
    next = at + 12 + view.getUint32(at)
    yield { type: textAt(bytes, at + 4, 4), at, next }
  }
}

const pngParts = (bytes: Uint8Array): Uint8Array[] => {
  const parts: Uint8Array[] = []
  let from = 0
  for (const { type, at, next } of pngChunks(bytes)) {
    if (type === "IEND") return [...parts, bytes.subarray(from, next)]
    if (IDENTIFYING_CHUNKS.has(type)) {
      parts.push(bytes.subarray(from, at))
      from = next
      const orientation = type === "eXIf" ? readExif(bytes.subarray(at, next))?.orientation : undefined
      if (orientation !== undefined && orientation > 1) parts.push(uprightChunk(orientation))
    }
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
  // Which chunks the file has, as its first one says: no EXIF (8) and no XMP (4).
  let kept = ~0x0c
  for (let at = 12; at + 8 <= bytes.length; ) {
    const type = textAt(bytes, at, 4)
    const length = view.getUint32(at + 4, true)
    const next = at + 8 + length + (length % 2)
    if (type === "EXIF" || type === "XMP " || type === "C2PA") {
      parts.push(bytes.subarray(from, at))
      from = next
      const orientation = type === "EXIF" ? readExif(bytes.subarray(at, next))?.orientation : undefined
      if (orientation !== undefined && orientation > 1) {
        parts.push(Uint8Array.of(...ascii("EXIF"), 26, 0, 0, 0, ...uprightTiff(orientation)))
        kept = ~0x04
      }
    }
    at = next
  }
  if (from === 0) return [bytes]
  parts.push(bytes.subarray(from))
  // The file's length comes first too.
  const head = parts[0]!.slice()
  viewOf(head).setUint32(4, parts.reduce((size, part) => size + part.length, 0) - 8, true)
  if (textAt(head, 12, 4) === "VP8X") head[20]! &= kept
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
  let nested = false
  const readEntries = (at: number) => {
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
      else if (tag === 0x8769 && !nested) {
        nested = true
        readEntries(view.getUint32(entry + 8, little))
      }
    }
  }
  try {
    readEntries(view.getUint32(4, little))
  } catch {
    // Cut short or broken: what was read before that stands.
  }
  return exif
}

// Files too large to read whole: what is found in their indexes is blanked in place.

/** Bytes to unset, but for their first ones. */
type Patch = { at: number; length: number; head?: Uint8Array }

/** More of a file's parts than this are not looked at: a recording in fragments has thousands. */
const MOST_PARTS = 20_000
const NOTHING = new Uint8Array(65_536)

/** `file` up to `size` with these bytes overwritten; the file itself when that is all of it as it was. */
const blanked = (file: Blob, patches: Patch[], size = file.size): Blob => {
  const parts: BlobPart[] = []
  let from = 0
  for (const { at, length, head } of patches.sort((a, b) => a.at - b.at)) {
    const start = Math.max(at, from)
    const end = Math.min(at + length, size)
    if (start >= end) continue
    if (start > from) parts.push(file.slice(from, start))
    let left = end - start
    if (head && start === at) {
      parts.push(head.slice(0, left))
      left -= head.length
    }
    for (; left > 0; left -= NOTHING.length) parts.push(NOTHING.subarray(0, left))
    from = end
  }
  return from === 0 && size === file.size ? file : new Blob([...parts, file.slice(from, size)], { type: file.type })
}

// HEIC, AVIF, MP4 and MOV: boxes of a length and a type, some inside others.

const ISO_FIRST_BOXES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"])
const CANON_RAW = "crx "

/**
 * The boxes a reader needs, by what they are in. Any other says who made the
 * file, where, when or with what (`udta`, a movie's `meta`, `uuid` with XMP, a
 * dashcam's `gps `, a motion photo's `mpvd`), or nothing.
 */
const NEEDED: Readonly<Record<"file" | "meta" | "moov" | "trak" | "mdia", ReadonlySet<string>>> = {
  file: new Set(["ftyp", "styp", "moov", "moof", "mdat", "imda", "mfra", "sidx", "ssix", "meta", "wide"]),
  meta: new Set(["hdlr", "pitm", "iinf", "iloc", "iprp", "iref", "idat", "dinf", "ipro", "grpl"]),
  moov: new Set(["mvhd", "trak", "mvex", "iods", "pssh", "cmov", "rmra", "ctab", "clip"]),
  // Its `uuid` is how a 360° video is shown.
  trak: new Set(["tkhd", "mdia", "edts", "tref", "trgr", "tapt", "load", "imap", "clip", "matt", "txas", "uuid"]),
  mdia: new Set(["mdhd", "hdlr", "minf", "elng"]),
}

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

/** Only the indexes are read into memory, not the pictures or the sound. */
const isoWithoutFacts = async (file: Blob): Promise<Blob> => {
  const patches: Patch[] = []
  let at = 0
  /** Where the last box that is needed ends. */
  let end = 0
  let count = 0
  for (; count < MOST_PARTS; count += 1) {
    const box = boxAt(await bytesOf(file.slice(at, at + 16)), at, file.size)
    if (!box) break
    const read = (end: number) => bytesOf(file.slice(box.at, end))
    let facts: Patch[] = []
    if (box.type === "moov") facts = await movieFacts(file, await read(box.end), box.at)
    else if (box.type === "meta") facts = pictureFacts(await read(box.end), box.at)
    else if (!NEEDED.file.has(box.type)) facts = [freed(await read(box.body), box)]
    for (const patch of facts) patches.push(patch)
    at = box.end
    if (NEEDED.file.has(box.type)) end = at
  }
  // The file ends there (a motion photo's video goes), unless it breaks off in the middle of another such box.
  const breaksOff = end === 0 || count === MOST_PARTS || NEEDED.file.has(textAt(await bytesOf(file.slice(at + 4, at + 8)), 0, 4))
  return blanked(file, patches, breaksOff ? file.size : end)
}

/** A box of the same length that says nothing; `header` is its length and type. */
const freed = (header: Uint8Array, box: Box, start = 0): Patch => {
  const head = header.slice()
  head.set(ascii("free"), 4)
  return { at: start + box.at, length: box.end - box.at, head }
}

/**
 * A movie: what no player needs becomes free space, tracks of facts with what
 * they hold; its dates, its tracks' names (a camera's make, at times) and its
 * encoders' are unset. `start` is where `index` is in the file.
 */
const movieFacts = async (file: Blob, index: Uint8Array, start: number): Promise<Patch[]> => {
  const view = viewOf(index)
  const patches: Patch[] = []
  const unset = (from: number, to: number) => {
    if (index.subarray(from, to).some((byte) => byte !== 0)) patches.push({ at: start + from, length: to - from })
  }
  const visit = async (parent: Box, needed: ReadonlySet<string>) => {
    for (const box of boxesIn(index, parent.body, parent.end)) {
      const { type, body, end } = box
      const facts = type === "trak" && !(await isPlayed(file, index, box))
      if (facts || !needed.has(type)) {
        patches.push(freed(index.subarray(box.at, body), box, start))
        if (facts) for (const patch of samplesOf(index, box)) patches.push(patch)
        // Its places are in boxes between the pictures: where each is, and how long.
        if (type === "gps ") for (let at = body + 8; at + 8 <= end; at += 8) patches.push({ at: view.getUint32(at) + 8, length: view.getUint32(at + 4) - 8 })
      }
      // Version and flags, then made and changed: 32 bits each, or 64 in version 1.
      else if (type === "mvhd" || type === "tkhd" || type === "mdhd") unset(body + 4, body + (index[body] === 1 ? 20 : 12))
      // Version and flags, a reserved word, what the track holds, three more reserved words, then the name.
      else if (type === "hdlr") unset(body + 24, end)
      else if (type === "mdia") await visit(box, NEEDED.mdia)
      else if (type === "trak") {
        await visit(box, NEEDED.trak)
        const formats = boxIn(index, box, "mdia", "minf", "stbl", "stsd")
        // An encoder's name: a length and 31 characters.
        if (formats) for (const format of boxesIn(index, formats.body + 8, formats.end)) if (/^(avc|hvc|hev)\d$/.test(format.type)) unset(format.body + 42, format.body + 74)
      }
    }
  }
  const movie = boxAt(index, 0, index.length)
  if (movie) await visit(movie, NEEDED.moov)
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

const PLAYED = new Set(["vide", "auxv", "pict", "soun"])
const CAPTIONS = new Set(["text", "sbtl", "subt", "clcp"])
/** How drones and dashcams write where they are, as a caption for each moment. */
const PLACE = /(?:GPS|HOME) ?\((?:[NSEW]: ?)?[-+]?\d|latitude ?: ?[-+]?\d|\$G[NP]RMC,/i

/** A track of pictures, sound or captions. Any other holds facts over time: places, lenses, serial numbers, the time of day. */
const isPlayed = async (file: Blob, index: Uint8Array, track: Box): Promise<boolean> => {
  const handler = boxIn(index, track, "mdia", "hdlr")
  const type = handler ? textAt(index, handler.body + 8, 4) : "vide"
  if (!CAPTIONS.has(type)) return PLAYED.has(type)
  const first = samplesOf(index, track).slice(0, 4)
  const captions = await Promise.all(first.map(({ at, length }) => file.slice(at, at + Math.min(length, 1_024)).text()))
  return !captions.some((caption) => PLACE.test(caption))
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
    const width = short ? 4 : 8
    // What the table has room for, when it claims more.
    const chunks = Math.min(u32(offsets.body + 4), (offsets.end - offsets.body - 8) / width)
    for (let chunk = 1; chunk <= chunks; chunk += 1) {
      const place = offsets.body + 8 + (chunk - 1) * width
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
const pictureFacts = (index: Uint8Array, start: number): Patch[] => {
  const view = viewOf(index)
  const picture = boxAt(index, 0, index.length)
  if (!picture) return []
  const identifying = new Map<number, string>()
  // `meta` starts with a version and flags; so do the boxes read here.
  const boxes = [...boxesIn(index, picture.body + 4, index.length)]
  const find = (type: string) => boxes.find((box) => box.type === type)
  const [items, places, data] = [find("iinf"), find("iloc"), find("idat")]
  const free = (box: Box) => freed(index.subarray(box.at, box.body), box, start)
  // Not of a picture: what a camera writes about its video.
  if (!items || !places) return [free(picture)]
  const patches = boxes.filter((box) => !NEEDED.meta.has(box.type)).map(free)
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

// WebM and MKV: elements of an ID and a length, each as long as the zeros it starts with say.

const EBML = "\x1a\x45\xdf\xa3"
const [SEGMENT, INFO, TAGS, DATE, CHECKSUM] = [0x18538067, 0x1549a966, 0x1254c367, 0x4461, 0xbf]

type Element = { id: number; at: number; body: number; end: number }

const elementAt = (header: Uint8Array, at: number, end: number): Element | undefined => {
  const idLength = Math.clz32(header[0] ?? 0) - 23
  const sizeLength = Math.clz32(header[idLength] ?? 0) - 23
  const body = idLength + sizeLength
  if (idLength > 4 || sizeLength > 8 || header.length < body) return undefined
  const number = (bytes: Uint8Array) => bytes.reduce((value, byte) => value * 256 + byte, 0)
  const size = header.slice(idLength, body)
  size[0]! &= 0xff >> sizeLength
  // All ones: a live recording, whose length was not known.
  const open = size[0] === 0xff >> sizeLength && size.subarray(1).every((byte) => byte === 0xff)
  return { id: number(header.subarray(0, idLength)), at, body: at + body, end: open ? end : Math.min(end, at + body + number(size)) }
}

/** An element of the same length that says nothing. */
const voided = ({ at, end }: Element, start = 0): Patch => {
  const length = end - at
  const head = length < 9 ? [0x80 | (length - 2)] : [0x01, 0, 0, 0, ...[24, 16, 8, 0].map((shift) => (length - 9) >>> shift)]
  return { at: start + at, length, head: Uint8Array.of(0xec, ...head) }
}

/** A recording's tags (what a converted phone video has of its place and camera) and its date. */
const matroskaFacts = async (file: Blob): Promise<Patch[]> => {
  const patches: Patch[] = []
  const read = async (at: number, end: number) => elementAt(await bytesOf(file.slice(at, at + 12)), at, end)
  const header = await read(0, file.size)
  const segment = header && (await read(header.end, file.size))
  if (segment?.id !== SEGMENT) return patches
  let element = await read(segment.body, segment.end)
  for (let count = 0; element && count < MOST_PARTS; count += 1) {
    if (element.id === TAGS) patches.push(voided(element))
    if (element.id === INFO) {
      const index = await bytesOf(file.slice(element.at, element.end))
      const inner: Element[] = []
      for (let at = element.body - element.at; at < index.length; at = inner.at(-1)!.end) {
        const next = elementAt(index.subarray(at, at + 12), at, index.length)
        if (!next) break
        inner.push(next)
      }
      // Its checksum would not fit any more.
      if (inner.some(({ id }) => id === DATE)) for (const part of inner) if (part.id === DATE || part.id === CHECKSUM) patches.push(voided(part, element.at))
    }
    element = await read(element.end, segment.end)
  }
  return patches
}
