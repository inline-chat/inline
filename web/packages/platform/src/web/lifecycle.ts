/** The page's visibility, focus, online state and hiding. */

import type { Dispose } from "@inline/reactive"
import { batch, signal } from "@inline/reactive"
import type { Lifecycle, PageHideEvent } from "../platform"
import type { WebEnv } from "./env"

export const createWebLifecycle = (env: WebEnv): { lifecycle: Lifecycle; dispose(): void } => {
  const { window, document, navigator } = env
  const readFocus = () => {
    try {
      return document.hasFocus()
    } catch {
      return false
    }
  }
  const visible = signal(document.visibilityState !== "hidden")
  const focused = signal(readFocus())
  const online = signal(navigator.onLine !== false)

  const pageHideListeners = new Set<(event: PageHideEvent) => void>()

  const onVisibility = () => {
    batch(() => {
      visible.set(document.visibilityState !== "hidden")
      focused.set(readFocus())
    })
  }
  const onFocus = () => focused.set(true)
  const onBlur = () => focused.set(false)
  const onOnline = () => online.set(true)
  const onOffline = () => online.set(false)
  const onPageHide = (event: { persisted?: boolean }) => {
    const persisted = event.persisted === true
    for (const listener of Array.from(pageHideListeners)) listener({ persisted })
  }
  const onPageShow = (event: { persisted?: boolean }) => {
    if (event.persisted === true) onVisibility()
  }

  document.addEventListener("visibilitychange", onVisibility)
  window.addEventListener("focus", onFocus)
  window.addEventListener("blur", onBlur)
  window.addEventListener("online", onOnline)
  window.addEventListener("offline", onOffline)
  window.addEventListener("pagehide", onPageHide)
  window.addEventListener("pageshow", onPageShow)

  return {
    lifecycle: {
      visible,
      focused,
      online,
      onPageHide(listener): Dispose {
        pageHideListeners.add(listener)
        return () => pageHideListeners.delete(listener)
      },
    },
    dispose() {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("blur", onBlur)
      window.removeEventListener("online", onOnline)
      window.removeEventListener("offline", onOffline)
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("pageshow", onPageShow)
      pageHideListeners.clear()
    },
  }
}
