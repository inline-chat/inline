// @vitest-environment happy-dom
/** The gate when the code of its screen does not load. */
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { App } from "./App"
import type { AppServices } from "./services"
import { LazySignIn } from "./signin-loader"
import { loadable } from "./views"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

const settled = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  update(() => {})
}
const failing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"))
const alert = () => document.querySelector('[role="alert"]')?.textContent
const tryAgain = async () => {
  update(() => [...document.querySelectorAll("button")].find((button) => button.textContent === "Try Again")!.click())
  await settled()
}

/** The app signed out or in, its screen's code behind `load`. */
const setup = async (kind: "signedOut" | "signedIn", load: () => Promise<unknown>) => {
  const signIn = new LazySignIn(async () => {
    await load()
    return { step: signal("email"), signedInUserId: signal(null), dispose: () => {} }
  })
  const reload = vi.fn()
  const views = { signIn: loadable(async () => (await load(), () => <p>sign in here</p>)), shell: loadable(async () => (await load(), () => <p>the chats</p>)) }
  const services = {
    runtime: {
      app: { phase: signal(kind === "signedOut" ? { kind, signIn } : { kind, session: {} }) },
      heldSignIn: signal(undefined),
      signedOutReason: signal(undefined),
      eraseIncomplete: signal(false),
      metrics: { markAfterPaint: () => {} },
    },
    warmup: { painted: () => {} },
    views,
    reload,
  } as unknown as AppServices
  void (kind === "signedOut" ? views.signIn : views.shell).load()
  mounted = mount(() => <App services={services} />)
  await settled()
  return { reload }
}

describe.each([
  ["signedOut", "sign in here"],
  ["signedIn", "the chats"],
] as const)("a screen whose code does not load (%s)", (kind, screen) => {
  it("shows once Try Again loads it, without a reload", async () => {
    const load = vi.fn(failing)
    const { reload } = await setup(kind, load)
    expect(alert()).toContain("Inline couldn't load.")
    load.mockImplementation(async () => undefined as never)
    await tryAgain()
    expect(document.body.textContent).toBe(screen)
    expect(reload).not.toHaveBeenCalled()
  })

  it("reloads when trying again does not help: after a deploy the files of this build are gone", async () => {
    const { reload } = await setup(kind, failing)
    await tryAgain()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("stays, with its message, while there is no network", async () => {
    vi.stubGlobal("navigator", { onLine: false })
    const { reload } = await setup(kind, failing)
    await tryAgain()
    expect(reload).not.toHaveBeenCalled()
    expect(alert()).toContain("Inline couldn't load.")
  })
})
