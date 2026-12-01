// @vitest-environment happy-dom
import { flush, For } from "solid-js"
import { render } from "@solidjs/web"
import { expect, it } from "vitest"
import { signal } from "../signals"
import { installSolidTracking, liveMirrors } from "./index"

installSolidTracking()

it("a signal passed through props to many rows keeps updating", () => {
  const theme = signal("light")
  const ids = ["a", "b", "c"]
  function Row(props: { theme: string }) {
    return <div data-theme={props.theme} />
  }
  function List(props: { theme: string }) {
    return <For each={ids}>{() => <Row theme={props.theme} />}</For>
  }
  const root = document.createElement("div")
  render(() => <List theme={theme.get()} />, root)
  theme.set("dark")
  flush()
  expect([...root.querySelectorAll("div")].map((d) => d.getAttribute("data-theme"))).toEqual(["dark", "dark", "dark"])
  theme.set("dim")
  flush()
  expect([...root.querySelectorAll("div")].map((d) => d.getAttribute("data-theme"))).toEqual(["dim", "dim", "dim"])
})

it("releases the mirror once no view reads the signal, so the store can let the row go", async () => {
  const count = signal(1)
  const root = document.createElement("div")
  const dispose = render(() => <span>{count.get()}</span>, root)
  count.set(2)
  flush()
  expect(root.textContent).toBe("2")
  const before = liveMirrors()
  dispose()
  await Promise.resolve()
  await Promise.resolve()
  expect(liveMirrors()).toBe(before - 1)
})

it("an element reading two signals keeps both after one of them changes", () => {
  const selected = signal("a")
  const theme = signal("light")
  const ids = ["a", "b", "c"]
  function Row(props: { id: string; selected: string; theme: string }) {
    return <div data-theme={props.theme} aria-selected={String(props.selected === props.id)} />
  }
  const root = document.createElement("div")
  render(() => <For each={ids}>{(id) => <Row id={id} selected={selected.get()} theme={theme.get()} />}</For>, root)
  selected.set("b")
  flush()
  theme.set("dark")
  flush()
  expect([...root.querySelectorAll("div")].map((d) => `${d.getAttribute("aria-selected")}/${d.getAttribute("data-theme")}`)).toEqual(["false/dark", "true/dark", "false/dark"])
})

it("keeps a mirror while a computation re-runs, whatever order Solid runs the old cleanup in", async () => {
  // Starts at 1: happy-dom and Solid 2.0.4 disagree on a text node that starts as the number 0 (Chrome is fine).
  const value = signal(1)
  const root = document.createElement("div")
  render(() => <span>{value.get()}</span>, root)
  for (let i = 2; i <= 6; i++) {
    value.set(i)
    flush()
    await Promise.resolve()
    await Promise.resolve()
    expect(root.textContent).toBe(String(i))
  }
})
