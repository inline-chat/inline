/**
 * Draws the installed app's large icons from the Mac app's icon source
 * (`apple/Icons/InlineAppIcon.icon`), with Icon Composer's own renderer:
 *
 *   public/icon-512.png           the icon as the Mac app has it
 *   public/icon-maskable-512.png  the same mark on a full square, for systems
 *                                 that cut icons to a shape of their own
 *
 * Needs Xcode and Google Chrome (headless). Run it when the icon changes:
 *
 *   bun tooling/app-icons.ts
 */

import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright-core"

const SIZE = 512
const web = join(import.meta.dirname, "..")
const source = process.argv[2] ?? join(web, "../apple/Icons/InlineAppIcon.icon")
const developer = execFileSync("xcode-select", ["-p"], { encoding: "utf8" }).trim()
const renderer = join(developer, "../Applications/Icon Composer.app/Contents/Executables/ictool")

const folder = mkdtempSync(join(tmpdir(), "inline-icons-"))
const browser = await chromium.launch({ channel: "chrome", headless: true })
try {
  const drawn = join(folder, "icon.png")
  execFileSync(renderer, [source, "--export-image", "--output-file", drawn, "--platform", "macOS", "--rendition", "Default", "--width", `${SIZE}`, "--height", `${SIZE}`, "--scale", "1"])
  const page = await browser.newPage()
  const [icon, maskable] = await page.evaluate(
    async ({ url, size }) => {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = (draw: (context: CanvasRenderingContext2D) => void) => {
        const element = Object.assign(document.createElement("canvas"), { width: size, height: size })
        draw(element.getContext("2d")!)
        return element.toDataURL("image/png")
      }
      return [
        canvas((context) => context.drawImage(image, 0, 0)),
        canvas((context) => {
          // The background past the icon's own edge: each line of it goes on to the sides, the first and last up and down.
          const inset = Math.round(size * 0.12)
          for (let y = 0; y < size; y++) {
            const from = Math.min(Math.max(y, inset), size - inset - 1)
            context.drawImage(image, inset, from, 1, 1, 0, y, size, 1)
          }
          const inner = size - 2 * inset
          context.drawImage(image, inset, inset, inner, inner, inset, inset, inner, inner)
        }),
      ]
    },
    { url: `data:image/png;base64,${readFileSync(drawn).toString("base64")}`, size: SIZE },
  )
  for (const [name, data] of [["icon-512.png", icon], ["icon-maskable-512.png", maskable]] as const) {
    writeFileSync(join(web, "public", name), Buffer.from(data!.split(",")[1]!, "base64"))
  }
} finally {
  await browser.close()
  rmSync(folder, { recursive: true, force: true })
}
