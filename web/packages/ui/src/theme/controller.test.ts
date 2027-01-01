import { effect } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { appearanceCommands, APPEARANCE_COMMAND_IDS } from "./commands"
import { AppearanceController, ROOT_ATTRIBUTES, typographyVariables } from "./controller"
import { canvasColors, sidebarColors } from "./palette"
import { DEFAULT_APPEARANCE_SETTINGS, parseAppearanceSettings, TEXT_SIZE_STEPS } from "./settings"
import { APPEARANCE_BOOT_KEY, APPEARANCE_STORAGE_KEY, memoryAppearanceStorage } from "./storage"
import { fakeBinding, fakeMatchMedia, fakeRoot } from "./testing"

const setup = (stored?: object, systemDark = false) => {
  const storage = memoryAppearanceStorage(stored ? { [APPEARANCE_STORAGE_KEY]: JSON.stringify(stored) } : {})
  const matchMedia = fakeMatchMedia(systemDark)
  const controller = new AppearanceController({ storage, binding: fakeBinding, matchMedia })
  const root = fakeRoot()
  return { storage, matchMedia, controller, root }
}

const stored = (storage: ReturnType<typeof memoryAppearanceStorage>) =>
  parseAppearanceSettings(storage.read(APPEARANCE_STORAGE_KEY))

describe("AppearanceController: applying to the root", () => {
  it("applies the stored settings on attach, before anything else runs", () => {
    const { controller, root } = setup({ version: 1, appearance: "dark", theme: "pink" })
    controller.attach(root)
    expect([...root.classes].sort()).toEqual(
      ["group-color", "group-theme-color", "root-canvas", "scheme-dark", "theme-pink"].sort(),
    )
    expect(root.attributes.get(ROOT_ATTRIBUTES.appearance)).toBe("dark")
    expect(root.attributes.get(ROOT_ATTRIBUTES.resolvedAppearance)).toBe("dark")
    expect(root.attributes.get(ROOT_ATTRIBUTES.theme)).toBe("pink")
    expect(root.properties.size).toBe(0)
  })

  it("applies defaults when nothing is stored", () => {
    const { controller, root } = setup()
    controller.attach(root)
    expect(controller.settings.get()).toEqual(DEFAULT_APPEARANCE_SETTINGS)
    expect(root.classes.has("scheme-system")).toBe(true)
    expect(root.classes.has("theme-system")).toBe(true)
  })

  it("swaps classes in the same task as the setter and keeps classes it does not own", () => {
    const { controller, root } = setup()
    root.classList.add("app-owned")
    controller.attach(root)
    root.log.length = 0
    controller.setTheme("sunset")
    expect(root.log).toEqual(["-theme-system", "+theme-sunset", "@data-theme=sunset"])
    controller.setAppearance("light")
    expect(root.classes.has("scheme-system")).toBe(false)
    expect(root.classes.has("scheme-light")).toBe(true)
    expect(root.classes.has("app-owned")).toBe(true)
    // The class shared by every theme (StyleX's group class) stays on.
    expect(root.classes.has("group-color")).toBe(true)
  })

  it("follows the system when set to system, and only then", () => {
    const { controller, root, matchMedia } = setup()
    controller.attach(root)
    expect(controller.resolvedAppearance.get()).toBe("light")
    matchMedia.setDark(true)
    expect(controller.resolvedAppearance.get()).toBe("dark")
    expect(root.attributes.get(ROOT_ATTRIBUTES.resolvedAppearance)).toBe("dark")
    controller.setAppearance("light")
    expect(controller.resolvedAppearance.get()).toBe("light")
    matchMedia.setDark(false)
    matchMedia.setDark(true)
    expect(controller.resolvedAppearance.get()).toBe("light")
    expect(root.attributes.get(ROOT_ATTRIBUTES.resolvedAppearance)).toBe("light")
    controller.setAppearance("system")
    expect(controller.resolvedAppearance.get()).toBe("dark")
  })

  it("turns transitions off while new colors are painted, and on again after", () => {
    const paints: (() => void)[] = []
    const matchMedia = fakeMatchMedia(false)
    const controller = new AppearanceController({
      storage: memoryAppearanceStorage(),
      binding: fakeBinding,
      matchMedia,
      afterPaint: (fn) => void paints.push(fn),
    })
    const root = fakeRoot()
    controller.attach(root)
    const off = () => root.hasAttribute(ROOT_ATTRIBUTES.recoloring)
    expect(off()).toBe(false)
    matchMedia.setDark(true)
    expect(off()).toBe(true)
    // A second change before the paint of the first: the first's end is not its own.
    controller.setTheme("pink")
    paints.shift()!()
    expect(off()).toBe(true)
    paints.shift()!()
    expect(off()).toBe(false)
    // Nothing is recolored by the text size.
    controller.setTextSize(15)
    expect(off()).toBe(false)
    controller.setTheme("ash")
    controller.dispose()
    expect(off()).toBe(false)
  })

  it("resolves system to light without matchMedia", () => {
    const controller = new AppearanceController({ storage: memoryAppearanceStorage(), binding: fakeBinding })
    expect(controller.resolvedAppearance.get()).toBe("light")
  })

  it("sets text size and line spacing as CSS variables and removes them at the defaults", () => {
    const { controller, root } = setup()
    controller.attach(root)
    controller.setTextSize(15)
    expect(root.properties.get("--message-font-size")).toBe("15px")
    expect(root.properties.get("--emoji-large")).toBe(`${Math.round((64 * 15 * 1000) / 13) / 1000}px`)
    expect(root.properties.get("--message-line-height")).toBe("19px")
    controller.setLineHeight(1.55)
    expect(root.properties.get("--message-line-height")).toBe("23px")
    controller.resetTextSize()
    expect(root.properties.get("--message-line-height")).toBe("20px")
    controller.setLineHeight(1.28)
    expect(root.properties.size).toBe(0)
  })

  it("applies the monospace message font as a class", () => {
    const { controller, root } = setup()
    controller.attach(root)
    controller.setMessageFont("monospace")
    expect(root.classes.has("font-mono")).toBe(true)
    controller.setMessageFont("system")
    expect(root.classes.has("font-mono")).toBe(false)
  })

  it("detach removes exactly what it added", () => {
    const { controller, root } = setup({ version: 1, theme: "ash", textSize: 18 })
    root.classList.add("app-owned")
    root.setAttribute("lang", "en")
    const detach = controller.attach(root)
    detach()
    expect([...root.classes]).toEqual(["app-owned"])
    expect([...root.attributes.keys()]).toEqual(["lang"])
    expect(root.properties.size).toBe(0)
    // Later changes no longer reach the element.
    controller.setTheme("pink")
    expect(root.classes.has("theme-pink")).toBe(false)
  })

  it("drives several roots (the document and a preview) and dispose detaches all", () => {
    const { controller, matchMedia } = setup()
    const a = fakeRoot()
    const b = fakeRoot()
    controller.attach(a)
    controller.attach(b)
    controller.setTheme("flexoki")
    expect(a.classes.has("theme-flexoki") && b.classes.has("theme-flexoki")).toBe(true)
    controller.dispose()
    expect(a.classes.size + b.classes.size).toBe(0)
    expect(matchMedia.listenerCount()).toBe(0)
    controller.setTheme("pink")
    expect(controller.theme.get()).toBe("flexoki")
  })

  it("removes the boot script's inline stand-ins once its classes are on", () => {
    const { controller, root } = setup({ version: 1, appearance: "dark" })
    root.style.setProperty("color-scheme", "dark")
    root.style.setProperty("background-color", "#1e1e1e")
    root.setAttribute(ROOT_ATTRIBUTES.boot, "dark")
    root.log.length = 0
    controller.attach(root)
    const classIndex = root.log.indexOf("+scheme-dark")
    const removeIndex = root.log.indexOf("color-scheme=")
    expect(classIndex).toBeGreaterThanOrEqual(0)
    expect(removeIndex).toBeGreaterThan(classIndex)
    expect(root.properties.size).toBe(0)
    expect(root.hasAttribute(ROOT_ATTRIBUTES.boot)).toBe(false)
  })

  it("does not touch inline color-scheme it did not get from the boot script", () => {
    const { controller, root } = setup()
    root.style.setProperty("color-scheme", "dark")
    controller.attach(root)
    expect(root.properties.get("color-scheme")).toBe("dark")
  })
})

describe("AppearanceController: settings and persistence", () => {
  it("persists every change in the same task", () => {
    const { controller, storage } = setup()
    controller.setTheme("midnight")
    expect(stored(storage).theme).toBe("midnight")
    controller.update({ centeredChats: false, unreadBadgeStyle: "numbered" })
    expect(stored(storage)).toMatchObject({
      centeredChats: false,
      unreadBadgeStyle: "numbered",
      version: 2,
    })
  })

  it("keeps the message style in this device's settings, also when the message text goes back to its defaults", () => {
    const { controller, storage } = setup()
    expect(controller.messageStyle.get()).toBe("bubble")
    controller.setMessageStyle("minimal")
    expect(controller.messageStyle.get()).toBe("minimal")
    controller.setTextSize(16)
    controller.resetMessageText()
    expect(stored(storage).messageStyle).toBe("minimal")
    // Another tab chose bubbles again.
    storage.write(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...stored(storage), messageStyle: "bubble" }))
    controller.reload()
    expect(controller.messageStyle.get()).toBe("bubble")
  })

  it("writes nothing and notifies nobody for a change to the same value", () => {
    const { controller, storage } = setup({ version: 1, theme: "pink" })
    let runs = 0
    const stop = effect(() => {
      controller.settings.get()
      runs += 1
    })
    const before = storage.read(APPEARANCE_STORAGE_KEY)
    controller.setTheme("pink")
    expect(runs).toBe(1)
    expect(storage.read(APPEARANCE_STORAGE_KEY)).toBe(before)
    stop()
  })

  it("field signals change only when their field does", () => {
    const { controller } = setup()
    let themeRuns = 0
    const stop = effect(() => {
      controller.theme.get()
      themeRuns += 1
    })
    controller.setTextSize(16)
    controller.setAppearance("dark")
    expect(themeRuns).toBe(1)
    controller.setTheme("ash")
    expect(themeRuns).toBe(2)
    stop()
  })

  it("ignores invalid values in an update field by field, keeping the current value", () => {
    const { controller } = setup({ version: 1, theme: "pink", appearance: "dark" })
    controller.update({ theme: "nope" as never, appearance: "sepia" as never, centeredChats: false })
    expect(controller.theme.get()).toBe("pink")
    expect(controller.appearance.get()).toBe("dark")
    expect(controller.centeredChats.get()).toBe(false)
    controller.setTextSize(Number.NaN)
    expect(controller.textSize.get()).toBe(13)
  })

  it("clamps text size and line spacing like the Mac app", () => {
    const { controller } = setup()
    controller.setTextSize(99)
    expect(controller.textSize.get()).toBe(32)
    controller.setTextSize(2)
    expect(controller.textSize.get()).toBe(10)
    controller.setLineHeight(3)
    expect(controller.lineHeight.get()).toBe(2)
    controller.setLineHeight(0.5)
    expect(controller.lineHeight.get()).toBe(1.2)
  })

  it("steps text size through the Mac app's steps, with limits and reset", () => {
    const { controller } = setup()
    const seen: number[] = [controller.textSize.get()]
    while (controller.increaseTextSize()) seen.push(controller.textSize.get())
    expect(seen).toEqual(TEXT_SIZE_STEPS.filter((s) => s >= 13))
    expect(controller.canIncreaseTextSize.get()).toBe(false)
    expect(controller.increaseTextSize()).toBe(false)
    controller.resetTextSize()
    expect(controller.textSize.get()).toBe(13)
    expect(controller.isDefaultTextSize.get()).toBe(true)
    const down: number[] = []
    while (controller.decreaseTextSize()) down.push(controller.textSize.get())
    expect(down).toEqual([12, 11, 10])
    expect(controller.canDecreaseTextSize.get()).toBe(false)
  })

  it("has the finger's normal size on a phone, where a saved size stays and 13 can be picked", () => {
    const matchMedia = fakeMatchMedia(false, true)
    const storage = memoryAppearanceStorage({ [APPEARANCE_STORAGE_KEY]: JSON.stringify({ version: 1, theme: "pink", textSize: 13 }) })
    const open = () => new AppearanceController({ storage, binding: fakeBinding, matchMedia })
    const controller = open()
    const root = fakeRoot()
    controller.attach(root)
    expect([controller.textSize.get(), controller.isDefaultTextSize.get(), root.properties.size]).toEqual([17, true, 0])
    controller.setTextSize(13)
    expect(root.properties.get("--message-font-size")).toBe("13px")
    expect(open().textSize.get()).toBe(13)
    // The same size as normal is normal, wherever the pointer changes to.
    controller.setTextSize(17)
    matchMedia.setTouch(false)
    expect([controller.textSize.get(), root.properties.size]).toEqual([13, 0])
  })

  it("knows the color under the browser's bar: the window's, the sidebar's while that is all there is, black around a photo", () => {
    const { controller, matchMedia } = setup()
    expect(controller.barColor.get()).toBe("#ffffff")
    controller.setAppearance("dark")
    expect(controller.barColor.get()).toBe(canvasColors("system").dark)
    controller.filledBy.set("sidebar")
    controller.setTheme("pink")
    expect(controller.barColor.get()).toBe(sidebarColors("pink").dark)
    controller.setAppearance("system")
    expect(controller.barColor.get()).toBe(sidebarColors("pink").light)
    matchMedia.setDark(true)
    expect(controller.barColor.get()).toBe(sidebarColors("pink").dark)
    controller.filledBy.set("photo")
    expect(controller.barColor.get()).toBe("#000000")
  })

  it("shows the last messages in a phone's list until a size is picked there", () => {
    const phone = (record?: object) =>
      new AppearanceController({
        storage: memoryAppearanceStorage(record ? { [APPEARANCE_STORAGE_KEY]: JSON.stringify(record) } : {}),
        binding: fakeBinding,
        matchMedia: fakeMatchMedia(false, true),
      })
    const fresh = phone()
    expect(fresh.sidebarItemSize.get()).toBe("standard")
    fresh.setTheme("pink")
    expect(fresh.sidebarItemSize.get()).toBe("standard")
    fresh.setSidebarItemSize("compact")
    expect(fresh.sidebarItemSize.get()).toBe("compact")
    // Earlier records do not tell who picked it, so it stays.
    expect(phone({ version: 1, theme: "pink", sidebarItemSize: "compact" }).sidebarItemSize.get()).toBe("compact")
    expect(setup().controller.sidebarItemSize.get()).toBe("compact")
  })

  it("steps from an off-step size to the neighbouring steps", () => {
    const { controller } = setup({ version: 1, textSize: 19 })
    expect(controller.textSize.get()).toBe(19)
    controller.increaseTextSize()
    expect(controller.textSize.get()).toBe(20)
    controller.setTextSize(19)
    controller.decreaseTextSize()
    expect(controller.textSize.get()).toBe(18)
  })

  it("restores message text defaults and all defaults", () => {
    const { controller, storage } = setup({ version: 1, theme: "pastel", textSize: 20, lineHeight: 1.4, messageFont: "monospace" })
    controller.resetMessageText()
    expect(controller.settings.get()).toMatchObject({ theme: "pastel", textSize: undefined, lineHeight: 1.28, messageFont: "system" })
    controller.reset()
    expect(controller.settings.get()).toEqual(DEFAULT_APPEARANCE_SETTINGS)
    expect(stored(storage)).toEqual(DEFAULT_APPEARANCE_SETTINGS)
  })

  it("reloads settings another tab wrote, without writing back", () => {
    const { controller, storage, root } = setup()
    controller.attach(root)
    const writes: string[] = []
    const original = storage.write
    storage.write = (key, value) => {
      writes.push(key)
      original(key, value)
    }
    storage.entries.set(APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, theme: "neon-noir" }))
    controller.reload()
    expect(root.classes.has("theme-neon-noir")).toBe(true)
    expect(writes.filter((k) => k === APPEARANCE_STORAGE_KEY)).toEqual([])
  })

  it("survives storage that throws", () => {
    const controller = new AppearanceController({
      storage: {
        read: () => {
          throw new Error("blocked")
        },
        write: () => {
          throw new Error("blocked")
        },
      },
      binding: fakeBinding,
    })
    expect(controller.settings.get()).toEqual(DEFAULT_APPEARANCE_SETTINGS)
  })
})

describe("AppearanceController: boot record", () => {
  it("writes the appearance and the theme's window colors for the pre-paint script", () => {
    const { controller, storage } = setup()
    const record = () => JSON.parse(storage.read(APPEARANCE_BOOT_KEY) ?? "null")
    expect(record()).toEqual({ v: 1, a: "system", l: canvasColors("system").light, d: canvasColors("system").dark })
    controller.setTheme("midnight")
    controller.setAppearance("dark")
    expect(record()).toEqual({ v: 1, a: "dark", l: canvasColors("midnight").light, d: canvasColors("midnight").dark })
  })

  it("does not rewrite the boot record for unrelated changes", () => {
    const { controller, storage } = setup()
    const writes: string[] = []
    const original = storage.write
    storage.write = (key, value) => {
      writes.push(key)
      original(key, value)
    }
    controller.setTextSize(15)
    controller.setCenteredChats(false)
    expect(writes).toEqual([APPEARANCE_STORAGE_KEY, APPEARANCE_STORAGE_KEY])
  })

  it("can leave the boot record alone (preview controllers)", () => {
    const storage = memoryAppearanceStorage()
    new AppearanceController({ storage, binding: fakeBinding, writeBootRecord: false })
    expect(storage.read(APPEARANCE_BOOT_KEY)).toBeNull()
  })
})

describe("typographyVariables", () => {
  it("is empty at the defaults", () => {
    expect(Object.values(typographyVariables(13, 1.28)).every((v) => v === undefined)).toBe(true)
  })

  it("scales emoji with the text size like ChatTypography", () => {
    expect(typographyVariables(26, 1.28)).toMatchObject({ messageFontSize: "26px", messageLineHeight: "33px", emojiLarge: "128px", emojiMedium: "84px", emojiSmall: "36px" })
    expect(typographyVariables(13, 1.4)).toMatchObject({ messageFontSize: undefined, messageLineHeight: "18px" })
  })
})

describe("appearance commands", () => {
  it("run the text size actions and track their enabled state", () => {
    const { controller } = setup({ version: 1, textSize: 28 })
    const commands = new Map(appearanceCommands(controller).map((c) => [c.id, c]))
    const increase = commands.get(APPEARANCE_COMMAND_IDS.textSizeIncrease)
    const reset = commands.get(APPEARANCE_COMMAND_IDS.textSizeReset)
    expect(increase?.enabled?.get()).toBe(true)
    increase?.run()
    expect(controller.textSize.get()).toBe(32)
    expect(increase?.enabled?.get()).toBe(false)
    expect(reset?.enabled?.get()).toBe(true)
    reset?.run()
    expect(controller.textSize.get()).toBe(13)
    expect(reset?.enabled?.get()).toBe(false)
  })

  it("switch appearance", () => {
    const { controller } = setup()
    const commands = new Map(appearanceCommands(controller).map((c) => [c.id, c]))
    commands.get(APPEARANCE_COMMAND_IDS.appearanceDark)?.run()
    expect(controller.appearance.get()).toBe("dark")
    expect(commands.get(APPEARANCE_COMMAND_IDS.appearanceDark)?.enabled?.get()).toBe(false)
  })

  it("switch the message style", () => {
    const { controller } = setup()
    const commands = new Map(appearanceCommands(controller).map((c) => [c.title, c]))
    const bubble = commands.get("Use Bubble Message Style")
    const minimal = commands.get("Use Minimal Message Style")
    expect([bubble?.enabled?.get(), minimal?.enabled?.get()]).toEqual([false, true])
    minimal?.run()
    expect(controller.messageStyle.get()).toBe("minimal")
    expect([bubble?.enabled?.get(), minimal?.enabled?.get()]).toEqual([true, false])
  })
})
