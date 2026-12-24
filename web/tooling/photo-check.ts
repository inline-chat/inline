/**
 * Send photos from the demo account's composer in the installed Google Chrome
 * (headless), and look at the bytes the app sent: the prepared copy (sized,
 * upright, see-through only where it was, naming no camera and no place), not
 * the file that was picked. The rules are unit tested with a fake codec
 * (`packages/client/src/media/image`); this is the real one, in the real
 * worker, as the app starts it.
 *
 *   bun tooling/photo-check.ts --base http://localhost:8001
 */

import { chromium, type Page } from "playwright-core"
import { exif } from "../packages/client/src/media/testing/pictures"

const baseIndex = process.argv.indexOf("--base")
const base = baseIndex >= 0 ? process.argv[baseIndex + 1] : "http://localhost:8001"

type Picture = { name: string; type: "image/jpeg" | "image/png"; width: number; height: number; seeThrough?: boolean; camera?: { orientation: number } }
type Sent = { type: string; width: number; height: number; text: string; corner: number[] }

/** A real picture of this size, red in its first corner, with EXIF where a camera took it. */
const draw = async (page: Page, { name, type, width, height, seeThrough, camera }: Picture) => {
  const bytes = await page.evaluate(
    async ([type, width, height, seeThrough]) => {
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext("2d")!
      context.fillStyle = seeThrough ? "rgb(0 128 255 / 0.5)" : "#08f"
      context.fillRect(0, 0, width, height)
      context.fillStyle = "#f00"
      context.fillRect(0, 0, width / 4, height / 4)
      return Array.from(new Uint8Array(await (await canvas.convertToBlob({ type })).arrayBuffer()))
    },
    [type, width, height, seeThrough ?? false] as const,
  )
  const block = camera ? exif({ make: "Apple 48.9N 02.3E", orientation: camera.orientation }) : []
  return { name, mimeType: type, buffer: Buffer.from([...bytes.slice(0, 2), ...block, ...bytes.slice(2)]) }
}

/** Send it, and read what the message shows: its bytes come from the core, as they went to the server. */
const send = async (page: Page, picture: Picture): Promise<Sent> => {
  const count = await page.locator("[data-message-row] img[src^='blob:']").count()
  await page.locator("input[type=file]").first().setInputFiles(await draw(page, picture))
  await page.getByRole("button", { name: `Remove ${picture.name}` }).waitFor()
  await page.locator("[contenteditable=true]").last().click()
  await page.keyboard.press("Enter")
  // The row's tiny preview comes first.
  await page.waitForFunction(
    (count) => {
      const images = document.querySelectorAll<HTMLImageElement>("[data-message-row] img[src^='blob:']")
      return images.length > count && images[images.length - 1]!.naturalWidth > 40
    },
    count,
    { timeout: 15_000 },
  )
  return await page.evaluate(async () => {
    const image = Array.from(document.querySelectorAll<HTMLImageElement>("[data-message-row] img[src^='blob:']")).at(-1)!
    const bytes = await (await fetch(image.src)).arrayBuffer()
    const { naturalWidth: width, naturalHeight: height } = image
    const context = new OffscreenCanvas(width, height).getContext("2d")!
    context.drawImage(image, 0, 0)
    const text = new TextDecoder("latin1").decode(bytes)
    return { type: text.slice(1, 4) === "PNG" ? "PNG" : text.startsWith("\xff\xd8") ? "JPEG" : text.slice(0, 12), width, height, text, corner: Array.from(context.getImageData(width - 9, 9, 1, 1).data) }
  })
}

const browser = await chromium.launch({ channel: "chrome", headless: true })
let failed = 0
const check = (what: string, ok: boolean, found: unknown) => {
  if (!ok) failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `: ${JSON.stringify(found)}`}`)
}
try {
  const page = await (await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: "block" })).newPage()
  await page.goto(`${base}/?demo=small`)
  await page.locator('nav [role="option"]').nth(1).click({ timeout: 20_000 })
  await page.waitForSelector("[data-message-bubble]")

  const taken = await send(page, { name: "taken.jpg", type: "image/jpeg", width: 3200, height: 2400, camera: { orientation: 6 } })
  const { text, ...size } = taken
  check("a camera's photo goes upright, at 1600 px", taken.type === "JPEG" && taken.width === 1200 && taken.height === 1600, size)
  check("its first corner is where the camera's orientation puts it", taken.corner[0]! > 200 && taken.corner[2]! < 60, size)
  check("it says nothing of the camera or the place", !/Exif|Apple|48\.9N/.test(text), text.slice(0, 200))

  const { text: _text, ...shot } = await send(page, { name: "shot.png", type: "image/png", width: 3840, height: 2160 })
  check("a screenshot goes at 2560 px", shot.type === "JPEG" && shot.width === 2560 && shot.height === 1440, shot)
  const { text: _pixels, ...glass } = await send(page, { name: "glass.png", type: "image/png", width: 3000, height: 300, seeThrough: true })
  check("a see-through picture stays see-through", glass.type === "PNG" && glass.width === 2560 && Math.abs(glass.corner[3]! - 128) < 3, glass)
} finally {
  await browser.close()
}
process.exit(failed > 0 ? 1 : 0)
