import { messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { messageItemKey } from "./items"
import { ReplyReturns } from "./reply-returns"
import { history, mid, msg } from "./testing/fixtures"
import { createHarness } from "./testing/harness"

/** The cases of `ReplyReturnsTests.swift`. */
describe("ReplyReturns", () => {
  const id = (value: number) => messageId(value)

  it("goes back through a chain of jumps, last one first", () => {
    const returns = new ReplyReturns()
    returns.jumped(id(100), id(60))
    returns.jumped(id(60), id(20))
    expect(returns.next([id(20)])).toBe(id(60))
    expect(returns.next([id(60)])).toBe(id(100))
    expect(returns.next([id(100)])).toBeUndefined()
  })

  it("has nothing to go back to when the jump left its reply on screen", () => {
    const returns = new ReplyReturns()
    returns.jumped(id(100), id(98))
    expect(returns.next([id(98), id(99), id(100)])).toBeUndefined()
  })

  it("forgets a reply the reader scrolled back down past", () => {
    const returns = new ReplyReturns()
    returns.jumped(id(100), id(20))
    // The jump starts with the reply still on screen.
    returns.scrolled([id(98), id(100), id(104)])
    expect(returns.isEmpty).toBe(false)
    returns.scrolled([id(20), id(25)])
    returns.scrolled([id(97), id(101)])
    expect(returns.isEmpty).toBe(true)
  })

  it("forgets a reply that never left the screen upwards once the reader reads on", () => {
    const returns = new ReplyReturns()
    returns.jumped(id(100), id(98))
    returns.scrolled([id(97), id(98), id(100), id(102)])
    expect(returns.isEmpty).toBe(false)
    returns.scrolled([id(101), id(106)])
    expect(returns.isEmpty).toBe(true)
  })

  it("takes the same reply clicked twice for one return, and a newer target for none", () => {
    const returns = new ReplyReturns()
    returns.jumped(id(100), id(20))
    returns.jumped(id(100), id(20))
    returns.jumped(id(30), id(40))
    expect(returns.next([])).toBe(id(100))
    expect(returns.next([])).toBeUndefined()
  })
})

describe("the scroll button after jumping to a quoted message", () => {
  const key = (n: number) => messageItemKey(msg(n))
  const jumped = () => {
    const h = createHarness({ paddingBottom: 10 })
    h.open({ kind: "latest" }, history(1, 200))
    h.scrollAndSettle(-1200)
    const reply = Number(h.reading().split(":").at(-1))
    h.act(() => h.controller.jumpToMessage(mid(reply - 100), { from: mid(reply) }))
    h.advance(1500)
    expect(h.fake.host.visibleKeys()).toContain(key(reply - 100))
    return { h, reply }
  }

  it("goes back to the reply first, then to the newest messages", () => {
    const { h, reply } = jumped()
    h.act(() => h.controller.jumpDown())
    h.advance(1500)
    expect(h.fake.host.visibleKeys()).toContain(key(reply))
    expect(h.controller.mode.peek()).toBe("reading")
    h.act(() => h.controller.jumpDown())
    h.advance(1500)
    expect(h.controller.mode.peek()).toBe("following")
  })

  it("goes to the newest messages when the quoted message was beside its reply", () => {
    const h = createHarness({ paddingBottom: 10 })
    h.open({ kind: "latest" }, history(1, 200))
    h.scrollAndSettle(-1200)
    const reply = Number(h.reading().split(":").at(-1))
    h.act(() => h.controller.jumpToMessage(mid(reply - 1), { from: mid(reply) }))
    h.advance(1500)
    for (let n = 0; n < 60 && h.fake.host.visibleKeys().includes(key(reply)); n++) h.scrollAndSettle(100)
    h.act(() => h.controller.jumpDown())
    h.advance(1500)
    expect(h.controller.mode.peek()).toBe("following")
  })

  it("goes to the newest messages once the reader has scrolled past the reply themselves", () => {
    const { h, reply } = jumped()
    for (let n = 0; n < 60 && !h.fake.host.visibleKeys().includes(key(reply + 3)); n++) h.scrollAndSettle(300)
    h.scrollAndSettle(-3000)
    h.act(() => h.controller.jumpDown())
    h.advance(1500)
    expect(h.controller.mode.peek()).toBe("following")
  })
})
