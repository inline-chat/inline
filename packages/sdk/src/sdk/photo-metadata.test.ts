import { crc32 } from "node:zlib"
import { describe, expect, it } from "vitest"
import { withoutPhotoMetadata } from "./photo-metadata.js"

const bytes = (...parts: Array<string | number[]>): number[] =>
  parts.flatMap((part) => (typeof part === "string" ? Array.from(part, (c) => c.charCodeAt(0)) : part))
const holds = (photo: Uint8Array, text: string): boolean => Buffer.from(photo).includes(Buffer.from(text, "latin1"))

const secret = "GPS 52.37 Phone 17"
/** Exif as a camera writes it: the turn, then everything else. */
const cameraExif = (turn: number) =>
  bytes("II*\0", [8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0], secret)
const orientationOnly = (turn: number) =>
  bytes("MM\0*", [0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0])

const segment = (marker: number, body: number[]) =>
  [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]
const jpegStart = [0xff, 0xd8]
const jfif = segment(0xe0, bytes("JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0]))
const profile = segment(0xe2, bytes("ICC_PROFILE\0", [1, 1], "colors"))
const adobe = segment(0xee, bytes("Adobe", [0, 100, 0, 0, 0, 0, 1]))
const tables = segment(0xdb, [0, 1, 2, 3])
// Picture data holds escaped, restart and padding bytes that are not markers.
const scan = [...segment(0xda, [1, 1, 0, 0, 63, 0]), 9, 0xff, 0, 8, 0xff, 0xd3, 7, 0xff, 0xff, 0]
const jpegEnd = [0xff, 0xd9]

const chunk = (name: string, body: number[], checksum = [1, 2, 3, 4]) =>
  [0, 0, body.length >> 8, body.length & 0xff, ...bytes(name), ...body, ...checksum]
const pngStart = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const header = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])
const picture = chunk("IDAT", [1, 2, 3])
const pngEnd = chunk("IEND", [])

describe("withoutPhotoMetadata", () => {
  it("keeps a JPEG's picture, profile and turn and nothing else", () => {
    const photo = Uint8Array.from([
      ...jpegStart, ...jfif,
      ...segment(0xe1, bytes("Exif\0\0", cameraExif(6))),
      ...segment(0xe1, bytes("http://ns.adobe.com/xap/1.0/\0", secret)),
      ...profile,
      ...segment(0xe2, bytes("MPF\0", secret)),
      ...segment(0xed, bytes("Photoshop 3.0\0", secret)),
      ...segment(0xfe, bytes(secret)),
      ...adobe, ...tables, ...scan, ...tables, ...scan, ...jpegEnd,
      ...bytes(secret),
    ])

    const sent = withoutPhotoMetadata(photo)

    expect(holds(photo, secret)).toBe(true)
    expect(sent).toEqual(Uint8Array.from([
      ...jpegStart, ...jfif,
      ...segment(0xe1, bytes("Exif\0\0", orientationOnly(6))),
      ...profile, ...adobe, ...tables, ...scan, ...tables, ...scan, ...jpegEnd,
    ]))
    expect(withoutPhotoMetadata(sent!)).toEqual(sent)
  })

  it("keeps a PNG's picture and turn and nothing else", () => {
    const profile = chunk("iCCP", bytes("colors"))
    const photo = Uint8Array.from([
      ...pngStart, ...header, ...profile,
      ...chunk("eXIf", cameraExif(8)),
      ...["iTXt", "tEXt", "zTXt", "tIME", "caBX"].flatMap((name) => chunk(name, bytes(secret))),
      ...picture, ...pngEnd,
      ...bytes(secret),
    ])

    const sent = withoutPhotoMetadata(photo)

    expect(sent).toEqual(Uint8Array.from([
      ...pngStart, ...header, ...profile,
      // The checksum of "eXIf" and its body, as zlib counts it.
      ...chunk("eXIf", orientationOnly(8), Array.from(checksum(bytes("eXIf", orientationOnly(8))))),
      ...picture, ...pngEnd,
    ]))
    expect(withoutPhotoMetadata(sent!)).toEqual(sent)
  })

  it("keeps a misnamed WebP's picture and turn and nothing else", () => {
    const part = (name: string, body: number[]) =>
      [...bytes(name), body.length, 0, 0, 0, ...body, ...(body.length % 2 ? [0] : [])]
    const riff = (...parts: number[][]) => {
      const body = [...bytes("WEBP"), ...parts.flat()]
      return Uint8Array.from([...bytes("RIFF"), body.length & 0xff, body.length >> 8, 0, 0, ...body])
    }
    const features = (flags: number) => part("VP8X", [flags, 0, 0, 0, 9, 0, 0, 9, 0, 0])
    const picture = part("VP8 ", bytes("odd"))
    const profile = part("ICCP", bytes("colors"))
    for (const [exif, flags, kept] of [
      [bytes("Exif\0\0", cameraExif(6)), 0x28, part("EXIF", orientationOnly(6))],
      [cameraExif(1), 0x20, []],
    ] as const) {
      const photo = riff(
        features(0x2c), profile, picture, part("EXIF", [...exif]), part("XMP ", bytes(secret)), part("note", bytes(secret)),
      )
      const sent = withoutPhotoMetadata(photo)
      expect(sent).toEqual(riff(features(flags), profile, picture, [...kept]))
      expect(withoutPhotoMetadata(sent!)).toEqual(sent)
    }
    expect(withoutPhotoMetadata(riff(picture))).toEqual(riff(picture))
  })

  it("loses only the damaged part of a damaged picture", () => {
    const start = [...jpegStart, ...scan]
    // No marker has this code, though the bytes after it look like a length.
    const damaged = Uint8Array.from([...start, 0xff, 0x10, 0, 0, 3, 0xff, 0xd1, 4, ...jpegEnd])
    expect(withoutPhotoMetadata(damaged)).toEqual(damaged)
    // A block too short to hold its own length, after the picture.
    expect(withoutPhotoMetadata(Uint8Array.from([...start, 0xff, 0xfe, 0, 0, ...jpegEnd]))).toEqual(Uint8Array.from(start))
  })

  it("sends a photo without metadata as it is, and drops a note that it is upright", () => {
    const jpeg = Uint8Array.from([...jpegStart, ...jfif, ...tables, ...scan, ...jpegEnd])
    const png = Uint8Array.from([...pngStart, ...header, ...picture, ...pngEnd])
    expect(withoutPhotoMetadata(jpeg)).toEqual(jpeg)
    expect(withoutPhotoMetadata(png)).toEqual(png)

    const upright = [...jpegStart, ...jfif, ...segment(0xe1, bytes("Exif\0\0", cameraExif(1))), ...tables, ...scan, ...jpegEnd]
    expect(withoutPhotoMetadata(Uint8Array.from(upright))).toEqual(jpeg)
  })

  it("keeps what there is of a photo that was cut short", () => {
    const comment = segment(0xfe, bytes(secret))
    expect(withoutPhotoMetadata(Uint8Array.from([...jpegStart, ...comment, ...scan])))
      .toEqual(Uint8Array.from([...jpegStart, ...scan]))
    const cut = picture.slice(0, -5)
    expect(withoutPhotoMetadata(Uint8Array.from([...pngStart, ...header, ...chunk("tEXt", bytes(secret)), ...cut])))
      .toEqual(Uint8Array.from([...pngStart, ...header, ...cut]))
  })

  it("finds no picture in a photo that has none, and leaves other files to the server", () => {
    expect(withoutPhotoMetadata(Uint8Array.from([...jpegStart, ...jfif, ...tables]))).toBeUndefined()
    expect(withoutPhotoMetadata(Uint8Array.from([...pngStart, ...header]))).toBeUndefined()
    const gif = Uint8Array.from(bytes("GIF89a"))
    expect(withoutPhotoMetadata(gif)).toBe(gif)
  })

  it("reads a photo that starts partway into its buffer", () => {
    const jpeg = [...jpegStart, ...segment(0xe1, bytes("Exif\0\0", cameraExif(6))), ...scan, ...jpegEnd]
    const png = [...pngStart, ...header, ...chunk("eXIf", cameraExif(6)), ...picture, ...pngEnd]
    for (const photo of [jpeg, png]) {
      const view = Uint8Array.from([0, 0, 0, ...photo]).subarray(3)
      expect(withoutPhotoMetadata(view)).toEqual(withoutPhotoMetadata(Uint8Array.from(photo)))
    }
  })
})

function checksum(input: number[]): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, crc32(Uint8Array.from(input)))
  return out
}
