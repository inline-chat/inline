// @vitest-environment happy-dom
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it } from "vitest"
import { DayPill, DaySeparatorRow } from "./Separators"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe("the day's title", () => {
  it("has a capsule only where it floats over messages", () => {
    mounted = mount(() => (
      <>
        <DaySeparatorRow label="Today" />
        <DayPill floating label="Yesterday" />
      </>
    ))
    const titles = [...mounted.container.querySelectorAll(".dayPill")]
    expect(titles.map((title) => [title.textContent, title.classList.contains("dayPillFloating")])).toEqual([
      ["Today", false],
      ["Yesterday", true],
    ])
  })
})
