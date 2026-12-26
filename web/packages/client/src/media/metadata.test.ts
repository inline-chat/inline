import { crc32 } from "node:zlib"
import { describe, expect, it } from "vitest"
import { ascii, be16, be32, chunk, exif, jpeg, png, segment, type Bytes } from "./testing/pictures"
import { isAnimated, namesCamera, withoutMetadata } from "./metadata"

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

  it("is read past stray bytes between its blocks, as it is when it is drawn", async () => {
    expect(await clean(jpeg([7, ...identifying.exif, 0xff, 0x00, 8, 0xff, ...identifying.comment, ...profile]))).toEqual(jpeg([7, 0xff, 0x00, 8, 0xff, ...profile]))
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

describe("a WebP", () => {
  const part = (type: string, data: Bytes) => [...ascii(type), ...be32(data.length).reverse(), ...data, ...(data.length % 2 ? [0] : [])]
  const webp = (flags: number, ...parts: Bytes[]) => {
    const body = [...ascii("WEBP"), ...part("VP8X", [flags, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...parts.flat()]
    return [...ascii("RIFF"), ...be32(body.length).reverse(), ...body]
  }
  const [profile, pixels] = [part("ICCP", ascii("odd")), part("VP8 ", ascii("pixels"))]

  it("loses its EXIF, XMP and credentials, and says so", async () => {
    // Animation, EXIF, XMP and a color profile, then without the two.
    expect(await clean(webp(0x2e, profile, pixels, part("EXIF", exif({ make: "Samsung" }).slice(10)), part("XMP ", ascii("<x>")), part("C2PA", ascii("Pixel"))))).toEqual(webp(0x22, profile, pixels))
    const plain = file(webp(0x20, profile, pixels))
    expect(await withoutMetadata(plain)).toBe(plain)
  })

  it("stays upright", async () => {
    const upright = part("EXIF", [...ascii("MM\0*"), ...be32(8), ...be16(1), ...be16(0x0112), ...be16(3), ...be32(1), ...be16(6), 0, 0, ...be32(0)])
    expect(await clean(webp(0x0c, pixels, part("EXIF", exif({ make: "Samsung", orientation: 6, order: "II" }).slice(10)), part("XMP ", ascii("<x>"))))).toEqual(webp(0x08, pixels, upright))
  })

  it("moves when it says so", async () => {
    expect(await isAnimated(file(webp(0x02, pixels)))).toBe(true)
    expect(await isAnimated(file(webp(0x2c, pixels)))).toBe(false)
    expect(await isAnimated(file([...ascii("RIFF"), 9, 0, 0, 0, ...ascii("WEBPVP8 "), 1, 0, 0, 0, 0xff]))).toBe(false)
  })
})

it("a GIF, a PNG with frames and a sequence of AVIFs move; a still PNG, JPEG or AVIF does not", async () => {
  const frames = chunk("acTL", [...be32(2), ...be32(0)])
  for (const bytes of [ascii("GIF89a"), png([...chunk("iCCP", ascii("profile")), ...frames]), [...be32(24), ...ascii("ftypavis")]]) expect(await isAnimated(file(bytes))).toBe(true)
  // Frames named behind the picture are not read.
  for (const bytes of [png(), [...png().slice(0, -12), ...frames], jpeg(), [...be32(24), ...ascii("ftypavif")], []]) expect(await isAnimated(file(bytes))).toBe(false)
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

  it("ends where its picture ends: a motion photo's video and its place do not go", async () => {
    const plain = await clean(heic(camera, xmp))
    const video = box("mpvd", box("ftyp", ascii("mp42")), box("moov", ascii("+48.9+02.3/")))
    for (const rest of [video, [...video, ...box("sefd", ascii("Image_UTC_Data"))], ascii("SEFH a camera's own"), [1, 2, 3]]) {
      expect(await clean([...plain, ...rest])).toEqual(plain)
    }
  })

  it("cut short goes as it is", async () => {
    const plain = await clean(heic(camera, xmp))
    expect(await clean(plain.slice(0, -4))).toEqual(plain.slice(0, -4))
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

  const table = (type: string, ...values: number[]) => full(type, 0, values.flatMap(be32))

  it("has what such tracks hold blanked too, wherever it is between pictures and sound", async () => {
    const [ftyp, picture, sound] = [box("ftyp", ascii("isom")), ascii("PICTURE"), ascii("SOUND")]
    const places = ["48.90,02.30;", "48.91,", "02.31,900;", "48.92;"].map(ascii)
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

  /** Pictures, and a track of another kind with one sample. */
  const beside = (handler: string, sample: string, held = (bytes: Bytes) => bytes) => {
    const ftyp = box("ftyp", ascii("isom"))
    const data = ascii(sample)
    const index = (at: number) =>
      box("moov", track("vide"), held(box("trak", box("mdia", full("hdlr", 0, be32(0), ascii(handler)), box("minf", box("stbl", table("stsc", 1, 1, 1, 1), table("stsz", data.length, 1), table("stco", 1, at)))))))
    return [...ftyp, ...index(ftyp.length + index(0).length + 15), ...box("mdat", ascii("PICTURE"), data, ascii("SOUND"))]
  }

  it("keeps pictures, sound and captions, and no track of any other kind", async () => {
    for (const handler of ["vide", "auxv", "soun", "text", "sbtl", "subt"]) {
      for (const sample of ["Where is my GPS?", "Going home (at last)", "latitude: a word"]) {
        const plain = file(beside(handler, sample))
        expect(await withoutMetadata(plain)).toBe(plain)
      }
    }
    // A sports camera's serial number, the time of day, and one nobody heard of.
    for (const handler of ["fdsc", "tmcd", "camm", "abcd"]) {
      expect(await clean(beside(handler, "HERO13 C3531350"))).toEqual(beside(handler, "\0".repeat(15), blank))
    }
  })

  it("loses captions that say where a drone is", async () => {
    for (const sample of ["F/2.8, ISO 100, GPS (02.3000, 48.9000, 19), D 24m", "HOME(W: 109.31, N: 40.76) 2026-12-21", "[iso : 100] [latitude: 48.9] [longtitude: 02.3]", "$GPRMC,0821,A,48.9"]) {
      expect(await clean(beside("sbtl", sample))).toEqual(beside("sbtl", "\0".repeat(sample.length), blank))
    }
  })

  it("loses its tracks' and encoders' names, which may be the camera's", async () => {
    const named = (track: string, encoder: string) => {
      const format = box("avc1", Array<number>(42).fill(1), ascii(encoder), [0, 24, 255, 255], box("avcC", [1]))
      return box("trak", box("mdia", full("hdlr", 0, be32(0), ascii("vide"), be32(0), be32(0), be32(0), ascii(track)), box("minf", box("stbl", full("stsd", 0, be32(1), format)))))
    }
    expect(await clean(movie(named("GoPro AVC\0", "\x11GoPro AVC encoder".padEnd(32, "\0"))))).toEqual(movie(named("\0".repeat(10), "\0".repeat(32))))
  })

  it("loses every box that no player needs, but for how a 360° video is shown", async () => {
    const facts = [box("uuid", ascii("0123456789abcdefCanon EOS")), box("free", ascii("GPS N48.9")), box("abcd", ascii("ILCE-7M4"))]
    const round = track("vide", 0, box("uuid", ascii("0123456789abcdef<GSpherical>")))
    const recording = (...facts: Bytes[]) => [...box("ftyp"), ...facts.flat(), ...box("moov", ...facts, round, ...facts), ...facts.flat(), ...box("mdat", ascii("pictures"))]
    expect(await clean(recording(...facts))).toEqual(recording(...facts.map(blank)))
    // A camera's notes about its video, in the place where a picture has its index.
    const notes = full("meta", 0, full("hdlr", 0, be32(0), ascii("nrtm")), full("xml ", 0, ascii("<Device modelName='ILCE-7M4'>")))
    expect(await clean([...movie(), ...notes])).toEqual([...movie(), ...blank(notes)])
  })

  it("has a dashcam's places blanked where they are between the pictures", async () => {
    const place = ascii("GPS N48.9 E02.3")
    const at = [...box("ftyp"), ...be32(0), ...ascii("mdat"), ...ascii("PICTURE")].length
    const dashcam = (held: Bytes, list: Bytes) => [...box("ftyp"), ...box("mdat", ascii("PICTURE"), box("free", held), ascii("PICTURE")), ...box("moov", track("vide"), list)]
    const list = box("gps ", be32(257), be32(1), be32(at), be32(place.length + 8))
    expect(await clean(dashcam(place, list))).toEqual(dashcam(place.map(() => 0), blank(list)))
  })

  it("has a track of very many facts", async () => {
    const count = 150_000
    const offsets = full("stco", 0, be32(count), Array.from({ length: count }, (_none, i) => be32(16 + i * 2)).flat())
    const index = box("moov", box("trak", box("mdia", full("hdlr", 0, be32(0), ascii("meta")), box("minf", box("stbl", table("stsc", 1, 1, 1, 1), table("stsz", 1, count), offsets)))))
    const cleaned = await clean([...box("ftyp"), ...box("mdat", Array<number>(count * 2).fill(7)), ...index])
    expect(cleaned.slice(16, 22)).toEqual([0, 7, 0, 7, 0, 7])
  })

  it("is read no further than its tables go, whatever length they claim", async () => {
    const claims = (chunks: number) =>
      box("moov", box("trak", box("mdia", full("hdlr", 0, be32(0), ascii("text")), box("minf", box("stbl", table("stsc", 1, 1, 0, 1), table("stsz", 0, 0), full("stco", 0, be32(chunks)))))))
    const from = performance.now()
    await clean([...box("ftyp"), ...claims(0xffff_ffff), ...box("mdat", ascii("pictures"))])
    // Unbounded it takes many times that; a busy machine needs a second for the bounded one.
    expect(performance.now() - from).toBeLessThan(4_000)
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

describe("a WebM or MKV", () => {
  /** The length in one byte, or in eight as recorders write it. */
  const element = (id: Bytes, body: Bytes, long = false) => [...id, ...(long ? [0x01, 0, 0, 0, ...be32(body.length)] : [0x80 | body.length]), ...body]
  const [header, segment, info, cluster, tags] = [[0x1a, 0x45, 0xdf, 0xa3], [0x18, 0x53, 0x80, 0x67], [0x15, 0x49, 0xa9, 0x66], [0x1f, 0x43, 0xb6, 0x75], [0x12, 0x54, 0xc3, 0x67]]
  const nothing = (bytes: Bytes) => (bytes.length < 9 ? element([0xec], bytes.slice(2).map(() => 0)) : element([0xec], bytes.slice(9).map(() => 0), true))
  const start = element(header, ascii("webm"))
  const [checksum, date, app] = [element([0xbf], [1, 2, 3, 4]), element([0x44, 0x61], ascii("a moment")), element([0x57, 0x41], ascii("Lavf"))]
  const pictures = element(cluster, ascii("pictures and sound"), true)
  const place = element(tags, ascii("com.apple.quicktime.location.ISO6709 +48.9000+002.3000/"), true)

  it("has its tags and its date blanked in place, wherever they are", async () => {
    const recording = (tags: Bytes, info: Bytes, last: Bytes) => [...start, ...element(segment, [...info, ...tags, ...pictures, ...last], true)]
    expect(await clean(recording(place, element(info, [...checksum, ...date, ...app]), place))).toEqual(recording(nothing(place), element(info, [...nothing(checksum), ...nothing(date), ...app]), nothing(place)))
  })

  it("has them while its length is open, as a live recording's", async () => {
    const open = [0x01, 255, 255, 255, 255, 255, 255, 255]
    const live = (tags: Bytes) => [...start, ...segment, ...open, ...tags, ...cluster, ...open, ...ascii("pictures")]
    expect(await clean(live(place))).toEqual(live(nothing(place)))
  })

  it("is the same file when it says nothing, or breaks off", async () => {
    for (const bytes of [[...start, ...element(segment, [...element(info, [...checksum, ...app]), ...pictures])], start, [...start, ...segment], header, [...header, 0, 0]]) {
      const plain = file(bytes)
      expect(await withoutMetadata(plain)).toBe(plain)
    }
  })
})

it("any other file is itself, a camera's raw file too", async () => {
  for (const bytes of [[], [1], ascii("GIF89a"), ascii("%PDF-1.7 /Author (Ada)"), ascii("the free text"), [...be32(24), ...ascii("ftypcrx \0\0\0\x01crx isom"), ...box("moov", box("uuid", ascii("Canon EOS")))]]) {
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

  it("is found out at once, also when a file names one list of entries over and over", async () => {
    const [entries, inner] = [30_000, 8 + 2 + 30_000 * 12]
    const outer = Array.from({ length: entries }, () => [...be16(0x8769), ...be16(4), ...be32(1), ...be32(inner)]).flat()
    const tiff = [...ascii("MM\0*"), ...be32(8), ...be16(entries), ...outer, ...be16(entries), ...Array<number>(entries * 12).fill(1)]
    const from = performance.now()
    expect(await namesCamera(file(png(chunk("eXIf", tiff))))).toBe(false)
    // Unbounded it takes many times that; a busy machine needs a second for the bounded one.
    expect(performance.now() - from).toBeLessThan(4_000)
  })

  it("is none for a screenshot, an export, a download or a broken file", async () => {
    expect(await namesCamera(file(jpeg()))).toBe(false)
    expect(await namesCamera(file(jpeg(exif({ make: " " }))))).toBe(false)
    expect(await namesCamera(file(jpeg(exif({ make: "Apple", comment: "Screenshot" }))))).toBe(false)
    expect(await namesCamera(file(ascii("Exif\0\0MM\0*\xff\xff\xff\xff")))).toBe(false)
  })
})
