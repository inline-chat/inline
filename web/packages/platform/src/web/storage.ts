/**
 * Persistent storage. Eviction would drop unsent intents (core.md), so the app
 * asks for persistence, but only where the browser decides without a prompt:
 * Chromium grants or denies by engagement, Safari grants. Firefox shows a
 * prompt, so it is asked there only from a button (Settings > Data & Storage).
 */

import { computed, signal } from "@inline/reactive"
import { available, unavailable, type Capability } from "../capability"
import type { PersistentStorage, StorageEstimate } from "../platform"
import { toEstimate, type WebEnv } from "./env"

/** Firefox prompts for `persist()`. Gecko forks carry the same token. */
export const promptsForPersistence = (userAgent: string): boolean => /\bFirefox\//.test(userAgent)

export const createWebStorage = (env: WebEnv): Capability<PersistentStorage> => {
  const manager = env.navigator.storage
  if (!manager) return unavailable("no-storage-manager")

  const persisted = signal<boolean | null>(null)
  const estimate = signal<StorageEstimate | null>(null, {
    equals: (a, b) => a === b || (a !== null && b !== null && a.usage === b.usage && a.quota === b.quota),
  })
  const canRequest = typeof manager.persist === "function"
  const canRequestSilently = canRequest && !promptsForPersistence(env.navigator.userAgent)
  const refused = signal(false)

  const readPersisted = async (): Promise<boolean> => {
    try {
      const value = typeof manager.persisted === "function" ? await manager.persisted() : false
      persisted.set(value)
      return value
    } catch {
      return persisted.peek() ?? false
    }
  }

  const refreshEstimate = async () => {
    if (typeof manager.estimate !== "function") return
    try {
      estimate.set(toEstimate(await manager.estimate()))
    } catch {
      // Keep the last value.
    }
  }

  void readPersisted()
  void refreshEstimate()

  return available<PersistentStorage>({
    persisted,
    estimate,
    canRequestSilently,
    canPrompt: computed(() => canRequest && !canRequestSilently && persisted.get() === false && !refused.get()),
    async requestPersistence({ prompt = false } = {}) {
      const current = await readPersisted()
      if (current || typeof manager.persist !== "function" || (!canRequestSilently && !prompt)) return current
      try {
        const granted = await manager.persist()
        persisted.set(granted)
        refused.set(!granted)
        return granted
      } catch {
        return current
      }
    },
    refreshEstimate,
  })
}
