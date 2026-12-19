import { createFakeHost } from "@inline/timeline/testing"
import { describe, expect, it } from "vitest"
import { createReaderMotion, INPUT_SCROLL_MS, REST_MS } from "./reader-motion"

const setup = () => {
  const fake = createFakeHost({ viewportHeight: 600, devicePixelRatio: 1 })
  fake.setRows(Array.from({ length: 40 }, (_, i) => ({ key: `m${i}`, height: 50 })))
  let jumping = false
  const changes: boolean[] = []
  const motion = createReaderMotion({ clock: fake.clock, jumping: () => jumping, onChange: () => changes.push(motion.active()) })
  fake.host.subscribe(motion.listen)
  /** The list moves itself: an offset write, its scroll event and its end. */
  const ownScroll = (offset: number) => {
    fake.host.setScrollOffset(offset)
    fake.advance(16)
    fake.scrollEnd()
  }
  return { fake, motion, changes, ownScroll, jump: (on: boolean) => void (jumping = on) }
}

describe("whether the reader moves the list", () => {
  it("starts with the reader's scroll and ends a while after the list rests", () => {
    const { fake, motion, changes } = setup()
    fake.userScroll(120)
    fake.advance(16)
    expect(motion.active()).toBe(true)
    fake.scrollEnd()
    fake.advance(REST_MS - 100)
    expect(motion.active()).toBe(true)
    fake.advance(200)
    expect(motion.active()).toBe(false)
    expect(changes).toEqual([true, false])
  })

  it("does not start when the list moves itself", () => {
    const { motion, changes, ownScroll } = setup()
    for (let offset = 50; offset <= 500; offset += 50) ownScroll(offset)
    expect(motion.active()).toBe(false)
    expect(changes).toEqual([])
  })

  it("still ends while the list keeps moving itself, as under a streaming reply", () => {
    const { fake, motion, ownScroll } = setup()
    fake.userScroll(120)
    fake.advance(16)
    fake.scrollEnd()
    // Past the input's reach, only the list's own scrolls arrive.
    fake.advance(INPUT_SCROLL_MS)
    for (let i = 0; i < 40; i++) {
      ownScroll(200 + i * 10)
      fake.advance(50)
    }
    expect(motion.active()).toBe(false)
  })

  it("a later scroll starts the wait again", () => {
    const { fake, motion } = setup()
    fake.userScroll(120)
    fake.advance(16)
    fake.scrollEnd()
    fake.advance(REST_MS - 100)
    fake.userScroll(120)
    fake.advance(16)
    fake.scrollEnd()
    fake.advance(REST_MS - 100)
    expect(motion.active()).toBe(true)
    fake.advance(200)
    expect(motion.active()).toBe(false)
  })

  it("a held finger keeps it, and its momentum after the finger lifts", () => {
    const { fake, motion, ownScroll } = setup()
    fake.userInput("touch", "down", true)
    ownScroll(100)
    fake.advance(REST_MS * 2)
    expect(motion.active()).toBe(true)
    // The finger lifts mid-scroll: the list coasts with no input, longer than an input reaches.
    fake.host.setScrollOffset(150)
    fake.advance(16)
    fake.inputEnd()
    for (let offset = 160; offset < 360; offset += 5) {
      fake.host.setScrollOffset(offset)
      fake.advance(REST_MS / 20)
    }
    expect(motion.active()).toBe(true)
    fake.scrollEnd()
    fake.advance(REST_MS + 100)
    expect(motion.active()).toBe(false)
  })

  it("a finger resting on the list is not a scroll", () => {
    const { fake, motion, ownScroll } = setup()
    fake.userInput("touch", undefined, true)
    ownScroll(100)
    expect(motion.active()).toBe(false)
  })

  it("a jump the reader asked for counts", () => {
    const { motion, ownScroll, jump } = setup()
    jump(true)
    ownScroll(400)
    expect(motion.active()).toBe(true)
  })
})
