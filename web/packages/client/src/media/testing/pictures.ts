/** Picture files put together block by block, for tests: real structure, stand-in pixels. */

export type Bytes = readonly number[]

export const ascii = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0))
export const be16 = (value: number) => [(value >> 8) & 255, value & 255]
export const be32 = (value: number) => [...be16(value >>> 16), ...be16(value & 0xffff)]

/** A JPEG's segment. */
export const segment = (marker: number, data: Bytes) => [0xff, marker, ...be16(data.length + 2), ...data]
/** A PNG's chunk; nothing reads its checksum. */
export const chunk = (type: string, data: Bytes) => [...be32(data.length), ...ascii(type), ...data, 0, 0, 0, 0]

export const jpeg = (blocks: Bytes = []) => [0xff, 0xd8, ...segment(0xe0, ascii("JFIF\0")), ...blocks, ...segment(0xda, [0]), ...ascii("pixels"), 0xff, 0xd9]
export const png = (blocks: Bytes = []) => [0x89, ...ascii("PNG\r\n\x1a\n"), ...chunk("IHDR", Array<number>(13).fill(0)), ...blocks, ...chunk("IDAT", ascii("pixels")), ...chunk("IEND", [])]

/** A JPEG's EXIF segment. In a PNG or WebP the same goes without its first ten bytes. */
export const exif = (options: { make?: string; aperture?: boolean; comment?: string; orientation?: number; order?: "II" | "MM" }) => {
  const order = options.order ?? "MM"
  const number = (bytes: number[]) => (order === "II" ? bytes.reverse() : bytes)
  const u16 = (value: number) => number(be16(value))
  const u32 = (value: number) => number(be32(value))
  const inner = [...(options.aperture ? [0x829d] : []), ...(options.comment ? [0x9286] : [])]
  const outer = [...(options.make ? [0x010f] : []), ...(options.orientation ? [0x0112] : []), ...(inner.length ? [0x8769] : [])]
  const innerAt = 8 + 2 + outer.length * 12 + 4
  const textAt = innerAt + 2 + inner.length * 12 + 4
  const texts: number[] = []
  const text = (value: string) => {
    const at = textAt + texts.length
    texts.push(...ascii(value))
    return [...u32(value.length), ...u32(at)]
  }
  const entry = (tag: number) => {
    // Longer than its four bytes, so it is kept behind the entries.
    if (tag === 0x010f) return [...u16(2), ...text(options.make!.padEnd(8, "\0"))]
    if (tag === 0x0112) return [...u16(3), ...u32(1), ...u16(options.orientation!), 0, 0]
    if (tag === 0x8769) return [...u16(4), ...u32(1), ...u32(innerAt)]
    if (tag === 0x829d) return [...u16(5), ...u32(1), ...u32(textAt)]
    return [...u16(7), ...text(`ASCII\0\0\0${options.comment}`)]
  }
  const entries = (tags: number[]) => [...u16(tags.length), ...tags.flatMap((tag) => [...u16(tag), ...entry(tag)]), ...u32(0)]
  return segment(0xe1, [...ascii("Exif\0\0"), ...ascii(order), ...u16(42), ...u32(8), ...entries(outer), ...entries(inner), ...texts])
}
