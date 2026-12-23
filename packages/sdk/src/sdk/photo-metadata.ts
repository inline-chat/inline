/**
 * Takes the place, time and camera out of a photo before it is uploaded.
 *
 * The server publishes a native upload byte for byte, so removing them is the
 * client's part. The picture is never encoded again: the blocks around it are
 * dropped, and only what is needed to draw it stays (its color profile and
 * which way up it goes). The Rust SDK does the same in `photo_metadata.rs`.
 */

const JPEG_START = Uint8Array.of(0xff, 0xd8)
const PNG_START = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

/**
 * Optional PNG chunks that change how the picture looks. Every other optional
 * chunk is dropped, so one this list doesn't know can't carry anything out.
 */
const PNG_KEPT = new Set([
  "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "mDCV", "cLLI", "sBIT", "bKGD",
  "hIST", "pHYs", "sPLT", "acTL", "fcTL", "fdAT",
])

/** The parts of a WebP file that draw it. */
const WEBP_KEPT = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"])

/**
 * The photo without its metadata, or `undefined` when it holds no picture. The
 * server takes photos named as JPEG or PNG, and a WebP is often misnamed as
 * one. Any other kind of file comes back as it is.
 */
export function withoutPhotoMetadata(bytes: Uint8Array): Uint8Array | undefined {
  if (startsWith(bytes, JPEG_START)) return jpeg(bytes)
  if (startsWith(bytes, PNG_START)) return png(bytes)
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes.subarray(8), ascii("WEBP"))) return webp(bytes)
  return bytes
}

function jpeg(bytes: Uint8Array): Uint8Array | undefined {
  const out: Uint8Array[] = [JPEG_START]
  let at = JPEG_START.length
  let oriented = false
  let drawn = false
  const finish = () => (drawn ? joined(out) : undefined)
  for (;;) {
    // Readers skip stray bytes before a marker, and markers may be padded.
    while (at < bytes.length && bytes[at] !== 0xff) at += 1
    while (bytes[at] === 0xff) at += 1
    const marker = bytes[at]
    if (marker === undefined) return finish()
    at += 1
    if (marker === 0xd9) {
      // The end. Phones append a video clip or a second picture, with metadata
      // of its own, behind it.
      out.push(Uint8Array.of(0xff, marker))
      return finish()
    }
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) continue
    const length = (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0)
    if (length < 2 || at + length > bytes.length) return finish()
    const segment = bytes.subarray(at, at + length)
    const body = segment.subarray(2)
    at += length
    if (keepsJpegSegment(marker, body)) {
      out.push(Uint8Array.of(0xff, marker), segment)
    } else if (marker === 0xe1 && !oriented && startsWith(body, ascii("Exif\0\0"))) {
      const turn = orientation(body)
      if (turn !== undefined) {
        const exif = orientationOnly(turn)
        out.push(Uint8Array.of(0xff, marker, 0, 2 + 6 + exif.length), ascii("Exif\0\0"), exif)
        oriented = true
      }
    }
    if (marker === 0xda) {
      const end = jpegScanEnd(bytes, at)
      out.push(bytes.subarray(at, end))
      at = end
      drawn = true
    }
  }
}

function keepsJpegSegment(marker: number, body: Uint8Array): boolean {
  if (marker === 0xe0) return startsWith(body, ascii("JFIF\0"))
  if (marker === 0xe2) return startsWith(body, ascii("ICC_PROFILE\0"))
  // Says how the colors are stored.
  if (marker === 0xee) return startsWith(body, ascii("Adobe"))
  return !((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe)
}

/**
 * Where the picture data after a scan header ends: at the next marker that
 * isn't part of the data, or at the end of a file that was cut short. Codes
 * that are no marker at all are damage, which readers pass over.
 */
function jpegScanEnd(bytes: Uint8Array, start: number): number {
  for (let at = bytes.indexOf(0xff, start); at !== -1; at = bytes.indexOf(0xff, at + 1)) {
    const next = bytes[at + 1]
    if (next === undefined) break
    if (next >= 0xc0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at
  }
  return bytes.length
}

function png(bytes: Uint8Array): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Uint8Array[] = [PNG_START]
  let drawn = false
  // Each chunk is a length, a name, that many bytes and a checksum.
  for (let at = PNG_START.length; at + 8 <= bytes.length; ) {
    // The last chunk of a file that was cut short ends with the file.
    const chunk = bytes.subarray(at, at + 12 + view.getUint32(at))
    at += chunk.length
    const name = String.fromCharCode(...chunk.subarray(4, 8))
    if (name === "IDAT") drawn = true
    const required = chunk[4]! >= 0x41 && chunk[4]! <= 0x5a
    if (required || PNG_KEPT.has(name)) {
      out.push(chunk)
    } else if (name === "eXIf") {
      const turn = orientation(chunk.subarray(8))
      if (turn !== undefined) out.push(pngChunk(name, orientationOnly(turn)))
    }
    if (name === "IEND") break
  }
  return drawn ? joined(out) : undefined
}

function pngChunk(name: string, body: Uint8Array): Uint8Array {
  const chunk = joined([new Uint8Array(4), ascii(name), body, new Uint8Array(4)])
  const view = new DataView(chunk.buffer)
  view.setUint32(0, body.length)
  view.setUint32(chunk.length - 4, crc32(chunk.subarray(4, chunk.length - 4)))
  return chunk
}

function webp(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parts: Uint8Array[] = [bytes.subarray(0, 12)]
  let size = 12
  let features: number | undefined
  let oriented = false
  const keep = (part: Uint8Array) => {
    parts.push(part)
    size += part.length
  }
  // Each chunk is a name, a length and that many bytes, padded to be even.
  for (let at = 12; at + 8 <= bytes.length; ) {
    const length = view.getUint32(at + 4, true)
    const chunk = bytes.subarray(at, at + 8 + length + (length % 2))
    at += chunk.length
    const name = String.fromCharCode(...chunk.subarray(0, 4))
    if (WEBP_KEPT.has(name)) {
      if (name === "VP8X" && chunk.length > 8) features = size + 8
      keep(chunk)
    } else if (name === "EXIF" && !oriented) {
      const turn = orientation(chunk.subarray(8))
      if (turn === undefined) continue
      const exif = orientationOnly(turn)
      keep(joined([ascii("EXIF"), Uint8Array.of(exif.length, 0, 0, 0), exif]))
      oriented = true
    }
  }
  const out = joined(parts)
  // The header says whether Exif (8) and XMP (4) follow.
  if (features !== undefined) out[features] = (out[features]! & ~0x0c) | (oriented ? 0x08 : 0)
  new DataView(out.buffer).setUint32(4, out.length - 8, true)
  return out
}

/** How the photo is turned (2 to 8), when it isn't upright already. */
function orientation(data: Uint8Array): number | undefined {
  const exif = startsWith(data, ascii("Exif\0\0")) ? data.subarray(6) : data
  if (exif.length < 8) return undefined
  const littleEndian = startsWith(exif, ascii("II*\0"))
  if (!littleEndian && !startsWith(exif, ascii("MM\0*"))) return undefined
  const view = new DataView(exif.buffer, exif.byteOffset, exif.byteLength)
  const directory = view.getUint32(4, littleEndian)
  if (directory + 2 > exif.length) return undefined
  const count = view.getUint16(directory, littleEndian)
  for (let index = 0, at = directory + 2; index < count && at + 12 <= exif.length; index += 1, at += 12) {
    if (view.getUint16(at, littleEndian) !== 0x0112) continue
    const turn = view.getUint16(at + 8, littleEndian)
    return turn >= 2 && turn <= 8 ? turn : undefined
  }
  return undefined
}

/** Exif data that says how the photo is turned and nothing else. */
function orientationOnly(turn: number): Uint8Array {
  return Uint8Array.of(
    0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0,
  )
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.charCodeAt(0))
}

function startsWith(bytes: Uint8Array, start: Uint8Array): boolean {
  return bytes.length >= start.length && start.every((byte, index) => bytes[index] === byte)
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
