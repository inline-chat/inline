import sharp from "sharp"
import { PHOTO_MAX_INPUT_PIXELS } from "@in/server/modules/files/metadata"

const SAMPLE_SIDE = 32

/**
 * Whether any of a photo is see-through, such as the background of a logo: at least one cell of a
 * 32x32 grid over it is more than half clear. Read from the pixels, because an opaque screenshot
 * often has an alpha channel too, and on a grid, so stray pixels and hairline edges don't count.
 * Same rule as `AvatarAlphaSample` in apple/InlineKit/Sources/InlineAvatarCore and `photo-shape.ts`
 * in web/packages/ui, which check photos that came without the answer.
 */
export async function isPhotoTransparent(input: Uint8Array): Promise<boolean> {
  const { hasAlpha } = await sharp(input, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS }).metadata()
  if (!hasAlpha) return false
  const alpha = await sharp(input, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS })
    .resize({ width: SAMPLE_SIDE, height: SAMPLE_SIDE, fit: "fill" })
    .extractChannel("alpha")
    .raw()
    .toBuffer()
  return alpha.some((value) => value < 128)
}
