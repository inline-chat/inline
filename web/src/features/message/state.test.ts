import type { MessageState } from "@inline/core-protocol"
import { describe, expect, it } from "vitest"
import { nextSign, shownState, statePresentation } from "./state"

describe("statePresentation", () => {
  it("maps each state of an own message to the Mac glyph", () => {
    expect(statePresentation("sending", true)).toMatchObject({ glyph: "clock", tone: "muted" })
    expect(statePresentation("sent", true)).toMatchObject({ glyph: "check", tone: "muted" })
    expect(statePresentation("failed", true)).toMatchObject({ glyph: "warning", tone: "danger", insteadOfTime: "Failed" })
  })

  it("never shows uncertain as failed or delivered", () => {
    const uncertain = statePresentation("uncertain", true)
    expect(uncertain?.glyph).toBe("unknown")
    expect(uncertain?.tone).toBe("muted")
    expect(uncertain?.glyph).not.toBe(statePresentation("sent", true)?.glyph)
    expect(uncertain?.glyph).not.toBe(statePresentation("failed", true)?.glyph)
    expect(uncertain?.glyph).not.toBe(statePresentation("sending", true)?.glyph)
    expect(uncertain?.label).not.toBe(statePresentation("sent", true)?.label)
  })

  it("shows a sent message whose edit waits for the connection as on its way", () => {
    expect([shownState({ state: "sent", editWaiting: true }), shownState({ state: "sent" })]).toEqual(["sending", "sent"])
  })

  it("shows nothing for messages from others", () => {
    for (const state of ["sending", "sent", "failed", "uncertain"] as const) {
      expect(statePresentation(state, false)).toBeUndefined()
    }
  })

  it("reads an unknown state from a newer core as uncertain", () => {
    expect(statePresentation("queued" as never, true)?.glyph).toBe("unknown")
  })

  it("gives every state its own label", () => {
    const labels = (["sending", "sent", "failed", "uncertain"] as const).map((state) => statePresentation(state, true)?.label)
    expect(new Set(labels).size).toBe(4)
  })

  it("minimal: says a message was sent only where it was seen on its way, and leaves a failure to its time", () => {
    const of = (state: MessageState) => statePresentation(state, true)
    const run = (...states: MessageState[]) => states.reduce<ReturnType<typeof of>>((sign, state) => nextSign(sign, of(state)), undefined)?.glyph
    expect(run("sent")).toBeUndefined()
    expect(run("sending")).toBe("clock")
    expect(run("sending", "sent")).toBe("check")
    expect(run("sending", "sent", "sent")).toBe("check")
    expect(run("sending", "uncertain")).toBe("unknown")
    expect(run("sending", "failed")).toBeUndefined()
    expect(nextSign(undefined, statePresentation("sending", false))).toBeUndefined()
  })
})
