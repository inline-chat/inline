// @vitest-environment happy-dom
import { Show, untrack } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { signal } from "../signals"
import { attach, Contained } from "./index"
import { mount, update, type Mounted } from "./testing"

let mounted: Mounted | undefined
let reported: string[] = []

beforeEach(() => {
  reported = []
  vi.stubGlobal("reportError", (error: Error) => void reported.push(error.message))
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.unstubAllGlobals()
})

const checked = (text: string) => {
  if (text.startsWith("bad")) throw new Error(text)
  return text
}
const text = () => mounted!.container.textContent

describe("Contained", () => {
  it.each(["on an update", "when it is created"])("shows the fallback for a child that throws %s, and everything else keeps updating", (when) => {
    const first = signal(when === "on an update" ? "one " : "bad one")
    const second = signal("two")
    mounted = mount(() => (
      <>
        <Contained fallback="failed ">
          <b>{checked(first.get())}</b>
        </Contained>
        <i>{second.get()}</i>
      </>
    ))
    update(() => first.set("bad one"))
    expect(text()).toBe("failed two")
    expect(reported).toEqual(["bad one"])
    update(() => second.set("three"))
    expect(text()).toBe("failed three")
    // What it reads renders again: so does it.
    update(() => first.set("fine "))
    expect(text()).toBe("fine three")
  })

  it("creates a component that threw while it was created again when retryOn changes", () => {
    const value = signal("bad")
    function Row(props: { value: string }) {
      const once = checked(untrack(() => props.value))
      return <b>{once}</b>
    }
    mounted = mount(() => (
      <Contained fallback="failed" retryOn={value.get()}>
        <Show when={value.get()}>{(current) => <Row value={current()} />}</Show>
      </Contained>
    ))
    expect(text()).toBe("failed")
    update(() => value.set("bad again"))
    expect(text()).toBe("failed")
    // Reported when the fallback takes over, not on every try: a message that is being written changes many times a second.
    expect(reported).toEqual(["bad"])
    update(() => value.set("fine"))
    expect(text()).toBe("fine")
  })

  it("catches a controller that throws while it takes its element", () => {
    mounted = mount(() => (
      <Contained fallback="failed">
        <b
          ref={attach(() => {
            throw new Error("attach")
          })}
        />
      </Contained>
    ))
    expect(text()).toBe("failed")
    expect(reported).toEqual(["attach"])
  })
})
