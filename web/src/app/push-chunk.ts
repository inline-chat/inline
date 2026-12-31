/**
 * Web Push for the page's life, signed in or not: signed out, it ends what is
 * left of the last account's. Loaded on the idle lane after the first paint
 * (`boot.ts`), in production builds only.
 */

import { getServerUrl } from "@inline/config"
import type { Intent } from "@inline/core-protocol"
import type { Log } from "@inline/log"
import type { Platform } from "@inline/platform"
import { computed, type ReadSignal } from "@inline/reactive"
import { actionHandle } from "@inline/view/features"
import { PushSync } from "../features/notifications/push"
import type { NotificationSwitch } from "../features/notifications/switch"
import type { PageWorkerNotifier } from "../sw/notifications"
import type { AppRuntime } from "./runtime"
import type { LazySignIn } from "./signin-loader"

export interface AttachPushOptions {
  readonly runtime: AppRuntime<LazySignIn>
  readonly platform: Pick<Platform, "info" | "lifecycle">
  readonly worker: PageWorkerNotifier
  readonly notificationSwitch: NotificationSwitch
  readonly sounds: ReadSignal<boolean>
  readonly log: Log
}

/** The server's public key as base64url: 65 bytes, an uncompressed P-256 point. */
export const parseServerKey = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[\w-]{87}$/.test(text)) return undefined
  const key = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0))
  return key[0] === 4 ? key : undefined
}

/** Turning notifications off waits its turn behind this. */
const SERVER_KEY_MS = 10_000

/** Undefined from a server that sends no pushes. */
export const fetchServerKey = async (): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  const response = await fetch(`${getServerUrl()}/.well-known/inline-web-push-key`, {
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(SERVER_KEY_MS),
  })
  return response.ok ? parseServerKey((await response.text()).trim()) : undefined
}

export const attachPush = ({ runtime, platform, worker, notificationSwitch, sounds, log }: AttachPushOptions): PushSync => {
  const { session, phase } = runtime.app
  const run = async (intent: Intent, what: string): Promise<boolean> => {
    const current = session.peek()
    if (!current) return false
    const { client, intents } = current
    return (await actionHandle(client.intent(intent), what, { store: client.store, tracker: intents }).outcome).status === "confirmed"
  }
  return new PushSync({
    worker,
    locks: navigator.locks,
    leads: computed(() => {
      const role = runtime.role.get()
      return phase.get().kind !== "booting" && (role === undefined || role === "leader")
    }),
    user: computed(() => (notificationSwitch.on.get() ? session.get()?.userId : undefined)),
    reread: () => notificationSwitch.reread(),
    sounds,
    connected: computed(() => session.get()?.coreResource.get()?.connection === "connected"),
    visible: platform.lifecycle.visible,
    serverKey: fetchServerKey,
    register: (target) => run({ kind: "registerPush", ...target }, "turn on notifications for a closed tab"),
    unregister: () => run({ kind: "unregisterPush" }, "turn off notifications for a closed tab"),
    onActive(on) {
      // iPhone and iPad stop an app soon after it is hidden, and the server would take it for connected for minutes.
      if (platform.info.os === "ios") session.peek()?.core.post({ kind: "signal", signal: { kind: "pushWhenHidden", on } })
    },
    onError: (error) => log.warn("push", { error }),
  })
}
