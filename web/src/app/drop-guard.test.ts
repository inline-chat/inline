// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest"
import { bindDropGuard } from "./drop-guard"

const unbind = bindDropGuard(window)
afterEach(() => document.body.replaceChildren())

/** Whether the browser is kept from acting on it, and what the pointer says. */
const drop = (html: string, types: string[], taken = false) => {
  document.body.innerHTML = html
  const target = document.body.firstElementChild!
  if (taken) target.addEventListener("dragover", (event) => event.preventDefault())
  const event = new Event("dragover", { bubbles: true, cancelable: true })
  const dataTransfer = { types, dropEffect: "copy" }
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer })
  target.dispatchEvent(event)
  return [event.defaultPrevented, dataTransfer.dropEffect]
}

it.each<[string, string, string[], boolean, [boolean, string]]>([
  ["a file on the sidebar opens nothing", "<nav></nav>", ["Files"], false, [true, "none"]],
  ["a file on a text field opens nothing", "<input>", ["Files"], false, [true, "none"]],
  ["a link on the page opens nothing", "<p></p>", ["text/uri-list"], false, [true, "none"]],
  ["text goes into a field", "<textarea></textarea>", ["text/plain"], false, [false, "copy"]],
  ["a file goes into a file picker", "<input type=file>", ["Files"], false, [false, "copy"]],
  ["whoever takes a file keeps it", "<main></main>", ["Files"], true, [true, "copy"]],
])("%s", (_what, html, types, taken, expected) => {
  expect(drop(html, types, taken)).toEqual(expected)
})

it("lets go when it ends", () => {
  unbind()
  expect(drop("<nav></nav>", ["Files"])).toEqual([false, "copy"])
})
