/**
 * The page when `boot()` throws: there are no services, so no app and no
 * `StatusScreen`. Plain nodes and the style object, which the content policy
 * allows; small, since it is in the first bundle.
 */
export const showBootFailure = (root: HTMLElement, reload: () => void = () => location.reload()): void => {
  const message = document.createElement("p")
  message.textContent = "Inline couldn't start. Check that this browser allows Inline to store data, then reload."
  const button = document.createElement("button")
  button.type = "button"
  button.textContent = "Reload"
  button.addEventListener("click", () => reload())
  const screen = document.createElement("div")
  screen.setAttribute("role", "alert")
  screen.style.cssText = "padding:25vh 24px 0;text-align:center;font:15px system-ui"
  screen.append(message, button)
  root.replaceChildren(screen)
}
