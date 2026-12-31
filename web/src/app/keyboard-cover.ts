/**
 * The on-screen keyboard of an iPhone or iPad. Safari lays it over the page
 * and moves the page up under it (it does not know the viewport meta's
 * `interactive-widget`), so the title strip would leave the screen. Here the
 * window ends where the keyboard begins instead, as other browsers do on
 * their own: there nothing is ever covered, and this does nothing.
 *
 * It says so with the variables of what is covered (`global.css`,
 * tokens/viewport.stylex.ts), on the root element: `--keyboard-height`;
 * `--safe-bottom: 0px`, as the home bar is under the keyboard; and
 * `--safe-top`, how far Safari has the page moved up, until it is back.
 */
export const watchKeyboard = (view: Window): (() => void) => {
  const visual = view.visualViewport
  if (!visual) return () => {}
  const root = view.document.documentElement
  const say = (variables: Readonly<Record<string, number | undefined>>) => {
    for (const [name, value] of Object.entries(variables)) {
      if (value === undefined) root.style.removeProperty(name)
      else root.style.setProperty(name, `${value}px`)
    }
  }
  const none = { "--keyboard-height": undefined, "--safe-bottom": undefined, "--safe-top": undefined }
  let up = false
  let fieldShown = false
  const update = () => {
    // Zoomed in with two fingers, less is seen and nothing is covered.
    if (visual.scale > 1.01) return
    const covered = Math.round(root.clientHeight - visual.height)
    if (covered <= 0) {
      if (up) say(none)
      up = false
      fieldShown = false
      return
    }
    const moved = Math.min(covered, Math.max(0, Math.round(visual.offsetTop)))
    say({ "--keyboard-height": covered - moved, "--safe-bottom": 0, "--safe-top": moved || undefined })
    up = true
    // The window is short enough now for the page to be where it was.
    if (moved > 0 || view.scrollY > 0) view.scrollTo(0, 0)
    if (moved > 0 || fieldShown) return
    // A field low on the page is under where the window now ends.
    fieldShown = true
    view.document.activeElement?.scrollIntoView({ block: "nearest" })
  }
  update()
  visual.addEventListener("resize", update)
  visual.addEventListener("scroll", update)
  return () => {
    visual.removeEventListener("resize", update)
    visual.removeEventListener("scroll", update)
    say(none)
  }
}
