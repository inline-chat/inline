import { crc32 } from "node:zlib"
import { describe, expect, it } from "vitest"
import { ascii, be16, be32, chunk, exif, jpeg, png, segment, type Bytes } from "./testing/pictures"
import { namesCamera, withoutMetadata } from "./metadata"

const file = (bytes: Bytes, type = "") => new Blob([Uint8Array.from(bytes)], { type })
const bytesOf = async (blob: Blob) => Array.from(new Uint8Array(await blob.arrayBuffer()))
const clean = async (bytes: Bytes, type = "") => await bytesOf(await withoutMetadata(file(bytes, type)))
const text = (bytes: Bytes) => String.fromCharCode(...bytes)

describe("a JPEG", () => {
  const profile = segment(0xe2, ascii("ICC_PROFILE\0\x01\x01profile"))
  const adobe = segment(0xee, ascii("Adobe\0d"))
  const identifying = {
    exif: exif({ make: "Apple" }),
    xmp: segment(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>")),
    iptc: segment(0xed, ascii("Photoshop 3.0\0 8BIM Ada")),
    comment: segment(0xfe, ascii("Ada's camera")),
    "more pictures": segment(0xe2, ascii("MPF\0MM")),
    credentials: segment(0xeb, ascii("JP c2pa")),
  }

  it("loses what says where, when and with what it was taken, and nothing else", async () => {
    for (const block of Object.values(identifying)) {
      expect(await clean(jpeg([...profile, ...block, ...adobe]))).toEqual(jpeg([...profile, ...adobe]))
    }
    expect(await clean(jpeg([...identifying.exif, ...profile, ...identifying.xmp, ...identifying.iptc]))).toEqual(jpeg(profile))
  })

  it("is the same file when it has none, with its type kept when it had", async () => {
    const plain = file(jpeg([...profile, ...adobe]), "image/jpeg")
    expect(await withoutMetadata(plain)).toBe(plain)
    expect((await withoutMetadata(file(jpeg(identifying.exif), "image/jpeg"))).type).toBe("image/jpeg")
  })

  it("stays upright", async () => {
    for (const order of ["II", "MM"] as const) {
      const turned = await withoutMetadata(file(jpeg(exif({ make: "Apple", orientation: 6, order }))))
      expect(await bytesOf(turned)).toEqual(jpeg(segment(0xe1, [...ascii("Exif\0\0MM\0*"), ...be32(8), ...be16(1), ...be16(0x0112), ...be16(3), ...be32(1), ...be16(6), 0, 0, ...be32(0)])))
      // Nothing left to take out of that.
      expect(await withoutMetadata(turned)).toBe(turned)
    }
    expect(await clean(jpeg(exif({ make: "Apple", orientation: 1 })))).toEqual(jpeg())
  })

  it("ends where its picture ends: a motion photo's video and its place do not go", async () => {
    expect(await clean([...jpeg(), ...ascii("ftypmp42 +48.9+02.3/")])).toEqual(jpeg())
  })

  it("is read past its pixels: restarts, stuffed bytes and further scans", async () => {
    const scan = (pixels: Bytes) => [...segment(0xda, [1, 2]), ...pixels]
    const progressive = (between: Bytes) => [0xff, 0xd8, ...scan([1, 0xff, 0x00, 2, 0xff, 0xd3, 3]), ...between, ...segment(0xc4, [9]), ...scan([4, 0xff, 0x00]), 0xff, 0xd9]
    expect(await clean(progressive(identifying.comment))).toEqual(progressive([]))
  })

  it("is left alone where it breaks off", async () => {
    for (const bytes of [[0xff, 0xd8, 0xff], [0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 1], jpeg().slice(0, -9)]) expect(await clean(bytes)).toEqual(bytes)
  })
})

describe("a PNG", () => {
  const profile = chunk("iCCP", ascii("profile"))

  it("loses its EXIF, texts and time, and what follows its end", async () => {
    for (const block of [chunk("tEXt", ascii("Author\0Ada")), chunk("zTXt", [1]), chunk("iTXt", ascii("XML:com.adobe.xmp")), chunk("tIME", [1]), chunk("eXIf", exif({ make: "Apple" }).slice(10))]) {
      expect(await clean(png([...profile, ...block]))).toEqual(png(profile))
    }
    // An editor that crops in place may leave the old picture there.
    expect(await clean([...png(profile), ...ascii("the rest of the picture")])).toEqual(png(profile))
    const plain = file(png(profile))
    expect(await withoutMetadata(plain)).toBe(plain)
  })

  it("stays upright", async () => {
    const turned = text(await clean(png(chunk("eXIf", exif({ make: "Apple", orientation: 8 }).slice(10)))))
    const at = turned.indexOf("eXIf")
    expect(turned).not.toContain("Apple")
    const body = Uint8Array.from(ascii(turned.slice(at, at + 4 + 26)))
    expect(ascii(turned.slice(at + 30, at + 34))).toEqual(be32(crc32(body)))
    expect(body.at(4 + 8 + 2 + 9)).toBe(8)
  })
})

it("a WebP loses its EXIF and XMP, and says so", async () => {
  const part = (type: string, data: Bytes) => [...ascii(type), ...be32(data.length).reverse(), ...data, ...(data.length % 2 ? [0] : [])]
  const webp = (flags: number, ...parts: Bytes[]) => {
    const body = [...ascii("WEBP"), ...part("VP8X", [flags, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...parts.flat()]
    return [...ascii("RIFF"), ...be32(body.length).reverse(), ...body]
  }
  const [profile, pixels] = [part("ICCP", ascii("odd")), part("VP8 ", ascii("pixels"))]
  // Animation, EXIF, XMP and a color profile, then without the two.
  expect(await clean(webp(0x2e, profile, pixels, part("EXIF", exif({ make: "Samsung" }).slice(10)), part("XMP ", ascii("<x>"))))).toEqual(webp(0x22, profile, pixels))
  const plain = file(webp(0x20, profile, pixels))
  expect(await withoutMetadata(plain)).toBe(plain)
})

/** A box of HEIC, AVIF, MP4 and MOV. */
const box = (type: string, ...body: Bytes[]) => [...be32(body.flat().length + 8), ...ascii(type), ...body.flat()]
const full = (type: string, version: number, ...body: Bytes[]) => box(type, [version, 0, 0, 0], ...body)

describe("an HEIC or AVIF", () => {
  const camera = ascii("\0\0\0\0MM\0*\0\0\0\x08 Apple 48.9,02.3")
  const xmp = ascii("<x:xmpmeta>Ada")
  const pixels = ascii("pixels")
  const ftyp = box("ftyp", ascii("heic"))

  /** Pixels, EXIF and XMP in the file's data, by offset; `inside` puts the two in the index's own data. */
  const heic = (exifItem: Bytes, xmpItem: Bytes, inside = false, wide = false) => {
    const id = (value: number) => (wide ? be32(value) : be16(value))
    const item = (value: number, type: string) => full("infe", wide ? 3 : 2, id(value), be16(0), ascii(`${type}\0`))
    const index = (dataAt: number) => {
      const place = (value: number, at: number, length: number, own: boolean) => [...id(value), 0, own ? 1 : 0, ...be16(0), ...be32(own ? 0 : dataAt), ...be16(1), ...be32(at), ...be32(length)]
      return full(
        "meta", 0,
        full("hdlr", 0, be32(0), ascii("pict")),
        full("iinf", wide ? 1 : 0, id(3), item(1, "hvc1"), item(2, "Exif"), item(3, "mime")),
        full("iloc", wide ? 2 : 1, [0x44, 0x40], id(3), place(1, 0, pixels.length, false), place(2, inside ? 0 : pixels.length, exifItem.length, inside), place(3, (inside ? 0 : pixels.length) + exifItem.length, xmpItem.length, inside)),
        ...(inside ? [box("idat", exifItem, xmpItem)] : []),
      )
    }
    const dataAt = ftyp.length + index(0).length + 8
    return [...ftyp, ...index(dataAt), ...box("mdat", pixels, ...(inside ? [] : [exifItem, xmpItem]))]
  }

  it("has its EXIF and XMP blanked in place, with EXIF that has no entries for readers that insist on some", async () => {
    const none = [...ascii("\0\0\0\0MM\0*"), ...be32(8), ...be16(0), ...be32(0)]
    const blank = [...none, ...Array<number>(camera.length - none.length).fill(0)]
    for (const [inside, wide] of [[false, false], [true, false], [false, true]]) {
      expect(await clean(heic(camera, xmp, inside, wide))).toEqual(heic(blank, xmp.map(() => 0), inside, wide))
    }
  })
})

describe("an MP4 or MOV", () => {
  const dated = (type: string, date: number) => full(type, 0, be32(date), be32(date), be32(7))
  const track = (handler: string, date = 0, ...rest: Bytes[]) => box("trak", dated("tkhd", date), box("mdia", dated("mdhd", date), full("hdlr", 0, be32(0), ascii(handler)), box("minf", ascii("samples"))), ...rest)
  const movie = (...body: Bytes[]) => [...box("ftyp", ascii("isom")), ...box("moov", ...body), ...box("mdat", ascii("pictures and sound"))]
  const blank = (bytes: Bytes) => [...bytes.slice(0, 4), ...ascii("free"), ...bytes.slice(8).map(() => 0)]
  const place = box("udta", box("\xa9xyz", ascii("+48.9000+002.3000/")))
  const camera = box("meta", ascii("com.apple.quicktime.model iPhone"))
  const gps = track("meta", 9)

  it("has its place, camera and dates blanked in place, in itself and its tracks, and tracks of such facts", async () => {
    expect(await clean(movie(dated("mvhd", 5), track("vide", 5, camera), track("soun", 5), gps, place, camera))).toEqual(
      movie(dated("mvhd", 0), track("vide", 0, blank(camera)), track("soun"), blank(gps), blank(place), blank(camera)),
    )
  })

  it("has what such tracks hold blanked too, wherever it is between pictures and sound", async () => {
    const [ftyp, picture, sound] = [box("ftyp", ascii("isom")), ascii("PICTURE"), ascii("SOUND")]
    const places = ["48.90,02.30;", "48.91,", "02.31,900;", "48.92;"].map(ascii)
    const table = (type: string, ...values: number[]) => full(type, 0, values.flatMap(be32))
    /** Two samples in the first chunk and one in each other; all sizes of their own, or the same. */
    const file = (samples: Bytes[], offsets: (at: number[]) => Bytes, sizes: Bytes, tracks: (facts: Bytes) => Bytes) => {
      const index = (at: number[]) => {
        const tables = box("stbl", table("stsc", 2, 1, 2, 1, 2, 1, 1), sizes, offsets(at))
        return box("moov", track("vide"), tracks(box("trak", box("mdia", full("hdlr", 0, be32(0), ascii("meta")), box("minf", tables)))))
      }
      const start = ftyp.length + index([0, 0, 0]).length + 8
      const data = [picture, [...samples[0]!, ...samples[1]!], sound, samples[2]!, picture, samples[3]!]
      const at = data.map((_part, i) => start + data.slice(0, i).flat().length)
      return [...ftyp, ...index([at[1]!, at[3]!, at[5]!]), ...box("mdat", ...data)]
    }
    const short = (at: number[]) => table("stco", at.length, ...at)
    const long = (at: number[]) => table("co64", at.length, ...at.flatMap((value) => [0, value]))
    const none = (samples: Bytes[]) => samples.map((sample) => sample.map(() => 0))
    for (const offsets of [short, long]) {
      const own = table("stsz", 0, 4, ...places.map(({ length }) => length))
      expect(await clean(file(places, offsets, own, (facts) => facts))).toEqual(file(none(places), offsets, own, blank))
      const same = table("stsz", 5, 4)
      const fives = places.map((place) => place.slice(0, 5))
      expect(await clean(file(fives, offsets, same, (facts) => facts))).toEqual(file(none(fives), offsets, same, blank))
    }
  })

  it("loses its tracks' names, which may be the camera's", async () => {
    const named = (name: string) => box("trak", box("mdia", full("hdlr", 0, be32(0), ascii("vide"), be32(0), be32(0), be32(0), ascii(name))))
    expect(await clean(movie(named("GoPro AVC\0")))).toEqual(movie(named("\0".repeat(10))))
  })

  it("has 64-bit dates and sizes", async () => {
    const long = (date: number) => full("mvhd", 1, be32(0), be32(date), be32(0), be32(date), be32(7))
    const sized = (index: Bytes) => [...be32(1), ...ascii("moov"), ...be32(0), ...be32(index.length + 16), ...index]
    expect(await clean([...box("wide"), ...sized([...long(5), ...place])])).toEqual([...box("wide"), ...sized([...long(0), ...blank(place)])])
  })

  it("has its XMP and content credentials blanked, wherever its index is", async () => {
    const xmp = box("uuid", ascii("0123456789abcdef<x:xmpmeta>Ada"))
    const bytes = [...box("ftyp", ascii("isom")), ...box("mdat", ascii("pictures")), ...xmp, ...box("moov", place)]
    expect(await clean(bytes)).toEqual([...box("ftyp", ascii("isom")), ...box("mdat", ascii("pictures")), ...blank(xmp), ...box("moov", blank(place))])
  })

  it("is the same file when it says nothing, or breaks off", async () => {
    for (const bytes of [movie(dated("mvhd", 0), track("vide")), [...be32(0), ...ascii("mdat"), 1, 2], [...box("ftyp"), ...be32(900), ...ascii("moov"), 1], [...be32(4), ...ascii("moov")]]) {
      const plain = file(bytes)
      expect(await withoutMetadata(plain)).toBe(plain)
    }
  })
})

it("any other file is itself", async () => {
  for (const bytes of [[], [1], ascii("GIF89a"), ascii("%PDF-1.7 /Author (Ada)")]) {
    const other = file(bytes)
    expect(await withoutMetadata(other)).toBe(other)
  }
})

describe("what took a picture", () => {
  it("is a camera when the file names one, or how it exposed", async () => {
    for (const order of ["II", "MM"] as const) {
      expect(await namesCamera(file(jpeg(exif({ make: "Apple", order }))))).toBe(true)
      expect(await namesCamera(file(jpeg(exif({ aperture: true, order }))))).toBe(true)
      expect(await namesCamera(file(png(chunk("eXIf", exif({ make: "Apple", order }).slice(10)))))).toBe(true)
    }
    expect(await namesCamera(file([...ascii("RIFF....WEBPEXIF"), 9, 9, 9, 9, ...exif({ make: "Samsung" }).slice(10)]))).toBe(true)
  })

  it("is none for a screenshot, an export, a download or a broken file", async () => {
    expect(await namesCamera(file(jpeg()))).toBe(false)
    expect(await namesCamera(file(jpeg(exif({ make: " " }))))).toBe(false)
    expect(await namesCamera(file(jpeg(exif({ make: "Apple", comment: "Screenshot" }))))).toBe(false)
    expect(await namesCamera(file(ascii("Exif\0\0MM\0*\xff\xff\xff\xff")))).toBe(false)
  })
})
