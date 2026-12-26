/**
 * happy-dom drops `element.textContent = 0`: it tests the value for
 * truthiness before creating the text node. Browsers convert it to "0", and
 * Solid assigns numbers directly, so a count that starts at zero rendered
 * empty in tests only.
 */
if (typeof Element !== "undefined") {
  for (const proto of [Element.prototype, DocumentFragment.prototype]) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "textContent")
    const set = descriptor?.set
    if (!descriptor || !set) continue
    Object.defineProperty(proto, "textContent", {
      ...descriptor,
      set(value: unknown) {
        set.call(this, typeof value === "number" ? String(value) : value)
      },
    })
  }
}

/** Browsers have had it since 2021; happy-dom has not. */
globalThis.reportError ??= (error) => console.error(error)
