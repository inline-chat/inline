/**
 * Boot: everything the page creates once, in order, before the first render.
 * Framework-free; `main.tsx` calls `boot()` and renders `App` with the
 * services it returns. Nothing here waits on the network: the auth store is
 * read from IndexedDB (local), the core connects in its worker, and the view
 * chunks load in parallel while the gate shows a neutral frame.
 *
 * Order:
 *  1. mark `inline.boot.start` (the log is there already, page-log.ts); the boot
 *     snapshot, read synchronously before any await and before a core exists
 *  2. the web platform (with the link allowlist)
 *  3. the service worker (production only)
 *  4. in development, `?demo=` picks the demo connector (dynamic import)
 *  5. the auth store with browser persistence (or an in-memory one for the demo)
 *  6. the preferences store; the sign-in flows (loaded on first use, not in
 *     the initial bundle), the sign-in model factory, the sign-out
 *  7. the runtime (`AppModel` and per-session wiring), the window keyboard,
 *     the focus guard, the appearance commands
 *  8. the views that load on their own, the phase's requested; work deferred until after the
 *     first paint (`warmup.ts`); the services object
 *  9. in development, `globalThis.__inlineApp`
 */

import { bindDropGuard } from "./drop-guard"
import { bindLeaveGuard, type LeaveGuard } from "./leave-guard"
import { AuthStore, BrowserAuthSessionPersistence } from "@inline/auth/core"
import { safeLink } from "@inline/chat-ui"
import { getApiBaseUrl, getServerUrl } from "@inline/config"
import type { UserID } from "@inline/ids"
import { createWebPlatform, systemClock, writeClipboardText, type ClipboardDocument, type ClipboardEnv } from "@inline/platform"
import { browserClock, browserScheduler, computed, effect } from "@inline/reactive"
import { browserClock as timelineClock, browserFrames } from "@inline/timeline"
import { dismissTopLayer } from "@inline/ui"
import type { AppearanceController } from "@inline/ui/theme"
import { appearanceCommands } from "@inline/ui/theme"
import { createBrowserHistory, detectOS, encodeDestination, parseLink, toAppUrl } from "@inline/view"
import type { AccountConnector } from "@inline/view/features"
import { BUILD_ID } from "../core/build"
import { connectAccount } from "../core/connect"
import { NotificationSwitch } from "../features/notifications/switch"
import { rememberTeam } from "../faults/report"
import { PreferencesStore } from "../features/settings/preferences"
import { pageWorkerNotifier } from "../sw/notifications"
import { readBootSnapshot } from "./boot-snapshot"
import { eraseKeptComposers } from "./kept-composers"
import { eraseKeptText } from "./kept-text"
import { buildDiagnostics } from "./diagnostics"
import { eraseAccountEmoji } from "./emoji-storage"
import { bindFocusGuard, bindWindowKeyboard } from "./focus"
import { createSessionHistory } from "./history-session"
import { faults, linkLog, log, logs } from "./page-log"
import { browserAfterPaint, createBootMetrics, type BootMetrics } from "./perf"
import { AppRuntime } from "./runtime"
import type { AppServices, AppViews } from "./services"
import { createAuthFlows, LazySignIn } from "./signin-loader"
import { queueAccountStorageSweep } from "./storage-sweep"
import { loadable } from "./views"
import { Warmup } from "./warmup"
import { bindLaunches, type LaunchQueueLike } from "./launches"
import { readDemoParams, rememberedDemoSearch } from "./demo-params"
import { previewGate } from "./preview-gate"
import { takeProviderReturn } from "./provider-return"

/** Where Quick Search keeps an account's usage (`quickSearchUsageStorageKey` in its feature, which loads later). */
const quickSearchUsageKey = (userId: UserID): string => `inline:quick-search-usage:${userId}`

/** Where the session record lives (IndexedDB, with a cross-tab broadcast). Same key as the earlier web app. */
export const AUTH_STORAGE_KEY = "inline-web-session"

/** The server's sign-in codes are 6 digits; the screen submits as soon as they are typed. */
const CODE_LENGTH = 6

/** Keys the notifications channel by server, as link keys its locks. */
const notifyOrigin = (): string => {
  try {
    return new URL(getServerUrl()).origin
  } catch {
    return "default"
  }
}

/** Whether the page runs as an app of its own, from the Home Screen or the Dock. */
const isInstalled = (): boolean => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true

const isExternalLink = (url: string): boolean => {
  const link = safeLink(url)
  return link !== undefined && link.kind !== "app"
}

export type BootOptions = {
  /** The document appearance controller, started first thing in `main.tsx`. */
  readonly appearance: AppearanceController
  /** Created at the top of `main.tsx`, so `inline.boot.start` is the module's start. */
  readonly metrics: BootMetrics
}

export const boot = async (options: BootOptions): Promise<AppServices> => {
  const { metrics, appearance } = options
  const openedAt = location.href
  // Back from Google or Apple: the ticket leaves the address bar before anything loads.
  let providerReturn = takeProviderReturn(window)

  // The boot snapshot: read now, synchronously, so
  // the first render can paint the sidebar and the last chat from it. The
  // auth persistence's logout tombstone (a sign-out that did not finish)
  // rules it out before anything is painted.
  const browserStorage = (() => {
    try {
      return localStorage
    } catch {
      return undefined
    }
  })()
  const signedOut = (() => {
    try {
      return browserStorage?.getItem(`${AUTH_STORAGE_KEY}:logout-pending`) === "1"
    } catch {
      return false
    }
  })()
  if (signedOut) {
    eraseKeptText(browserStorage)
    eraseKeptComposers(browserStorage)
  }
  const snapshotRead = readBootSnapshot(browserStorage, {
    signedOut: () => signedOut,
    now: () => performance.now(),
  })
  log.info("boot snapshot", {
    kind: snapshotRead.kind,
    ...(snapshotRead.kind === "snapshot" ? { chars: snapshotRead.chars, ms: snapshotRead.ms } : {}),
    ...(snapshotRead.kind === "discarded" ? { reason: snapshotRead.reason } : {}),
  })

  // Only a production build has the worker (`registerServiceWorker` below).
  const workerNotifier = import.meta.env.PROD ? pageWorkerNotifier(BUILD_ID) : undefined
  const platform = createWebPlatform({ isSafeExternalUrl: isExternalLink, ...(workerNotifier ? { workerNotifier } : {}) })
  const scheduler = browserScheduler()
  const warmup = new Warmup({
    afterPaint: browserAfterPaint,
    idle: (task) => void scheduler.idle(() => task()),
    timeout: (fn, ms) => {
      const handle = setTimeout(fn, ms)
      return () => clearTimeout(handle)
    },
    onError: (error) => log.warn("deferred load", { error }),
  })

  let runtimeRef: AppRuntime<LazySignIn> | undefined
  let leaveRef: LeaveGuard | undefined
  // The service worker registers after the first paint (it is not needed to
  // paint, and registering competes with it). Its module is loaded then too.
  warmup.add(async () => {
    const { registerServiceWorker } = await import("../sw/register")
    registerServiceWorker({
      enabled: import.meta.env.PROD,
      buildId: BUILD_ID,
      feed: platform.updates,
      // A send in flight or a composer with text: never reload this tab on its own.
      hasUnsavedWork: () => runtimeRef?.unsavedWork.has() ?? true,
      onReload: () => leaveRef?.leaving(),
      onError: (error) => log.warn("service worker", { error }),
    })
  })

  // Development only: a seeded demo account against a simulated server, no sign-in.
  let connect: AccountConnector = (userId) => connectAccount(userId, linkLog, (record) => faults.write(record, "core"))
  let demoUserId: UserID | undefined
  // The labs build (tooling/vite.labs.config.ts) also enables it, so the whole
  // app can be checked in a production build; `bun run build` never does.
  if (import.meta.env.DEV || __INLINE_DEMO__) {
    const demo = readDemoParams(rememberedDemoSearch())
    if (demo) {
      const { connectDemoAccount } = await import("../core/demo/connect-demo")
      let first: ReturnType<typeof connectDemoAccount> | undefined = connectDemoAccount(demo, linkLog)
      demoUserId = first.userId
      Object.defineProperty(globalThis, "__inlineDemo", { configurable: true, get: () => first?.demo })
      connect = (userId) => {
        const connection = first && first.userId === userId ? first : connectDemoAccount(demo, linkLog)
        first = undefined
        Object.defineProperty(globalThis, "__inlineDemo", { configurable: true, value: connection.demo })
        return connection
      }
      log.info("demo", { scale: demo.scale })
    }
  }

  const authStore = demoUserId
    ? new AuthStore()
    : new AuthStore({ storage: new BrowserAuthSessionPersistence(AUTH_STORAGE_KEY) })
  if (demoUserId) await authStore.login({ userId: demoUserId, token: "demo" })
  // The boot sweep (security.md): account storage no session in this browser owns, on the idle lane.
  // Inline on the web is an internal preview: against production, team accounts only (preview-gate.ts).
  const admitAccount = previewGate(getApiBaseUrl())
  queueAccountStorageSweep({
    warmup,
    demo: demoUserId !== undefined,
    authStore,
    log,
    admitAccount,
    signOut: () => runtime.signOut(),
  })

  // Device-wide preferences: created before any view reads them.
  const preferences = new PreferencesStore(browserStorage)
  window.addEventListener("storage", (event) => preferences.storageChanged(event))

  // The sign-in model, the API client and the sign-out flow load on first use.
  const authFlows = createAuthFlows({ authStore, storage: () => browserStorage ?? null })
  // The account's data is erased by the app model when the auth store reports the end,
  // so the flow's own erase hook is not passed.
  const signOut = demoUserId
    ? () => authStore.logout()
    : async () => {
        let flows
        try {
          flows = await authFlows()
        } catch {
          // The flows could not load (offline, first visit): end the session locally.
          return authStore.logout()
        }
        return flows.module.signOut({ authStore, api: flows.api, clock: flows.module.systemClock })
      }

  // This tab's own storage: it survives a reload and goes with the tab.
  const tabStorage = (() => {
    try {
      return sessionStorage
    } catch {
      return undefined
    }
  })()
  // The address bar, wrapped so entries from before a sign-out read as `/` (history-session.ts).
  const history = createSessionHistory(createBrowserHistory(window), { storage: tabStorage })

  const runtime = new AppRuntime<LazySignIn>({
    authStore,
    createSignIn: (deps) =>
      new LazySignIn(() =>
        authFlows().then(({ module, api, device }) => {
          const storage = browserStorage ?? null
          const model = module.createSignInModel({
            api,
            authStore,
            clock: module.systemClock,
            signOut: deps.signOut,
            timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
            ...(tabStorage ? { pendingCodes: new module.PendingCodeStore(tabStorage) } : {}),
            ...(admitAccount ? { admitAccount } : {}),
            ...(storage && globalThis.crypto?.subtle
              ? {
                  provider: {
                    crypto: globalThis.crypto,
                    attempts: new module.ProviderAttemptStore(storage),
                    apiBaseUrl: getApiBaseUrl(),
                    // The server hands back to the app's own origin only (`supportedWebReturnUrl`).
                    returnUrl: `${location.origin}/`,
                    device: () => device,
                  },
                }
              : {}),
          })
          // Back from Google or Apple: redeem the ticket boot took off the address bar, once
          // (`completeProvider` parses and checks it).
          if (providerReturn) void model.completeProvider(providerReturn)
          providerReturn = null
          return model
        }),
      ),
    signInHold: {
      held: (signIn, userId) => signIn.held.get() && signIn.signedInUserId() === userId,
      release: (signIn) => signIn.release(),
    },
    connect,
    platform,
    keyboardPlatform: detectOS(navigator),
    clock: browserClock(),
    metrics,
    ...(browserStorage ? { storage: browserStorage } : {}),
    buildId: BUILD_ID,
    history: () => history,
    closeOnTop: () => dismissTopLayer(document),
    eraseAccountData: async (userId) => {
      try {
        localStorage.removeItem(quickSearchUsageKey(userId))
      } catch {
        // Storage unavailable: nothing was kept.
      }
      // Emoji recents and skin tone (emoji-session.ts).
      eraseAccountEmoji(browserStorage, userId)
      // The replica is erased by the core (session signOut); the workspace by the app model;
      // the layout and the boot snapshot by the runtime, before this runs.
    },
    signOut,
    bootSnapshot: {
      ...(snapshotRead.kind === "snapshot" ? { initial: snapshotRead.snapshot } : {}),
      scheduler,
      elapsed: () => performance.now(),
    },
    opener: (destination) => {
      window.open(toAppUrl(destination, location.origin), "_blank", "noopener,noreferrer")
    },
    log,
    // Message notifications (only the leading context shows them) and the badge, after the first paint (notifications-chunk.ts).
    attachSession: {
      ownsBadge: true,
      attach: (session, current) => {
        let ended = false
        let detach: (() => void) | undefined
        warmup.add(async () => {
          const { attachMessageNotifications } = await import("./notifications-chunk")
          if (ended) return
          detach = attachMessageNotifications({
            session,
            platform,
            role: current.role,
            clock: systemClock(),
            enabled: notificationSwitch.chosen,
            channel: new BroadcastChannel(`inline-notify/${demoUserId ? "demo" : notifyOrigin()}/${session.userId}`),
            settings: { soundEnabled: () => preferences.notificationSounds.peek() },
            badgeEnabled: preferences.appBadge,
          })
        })
        return () => {
          ended = true
          detach?.()
        }
      },
    },
  })
  runtimeRef = runtime

  // Web Push: never for the demo, which has no server to push from.
  const pushes = workerNotifier !== undefined && demoUserId === undefined && "PushManager" in window
  const notificationSwitch = new NotificationSwitch({
    notifications: platform.notifications,
    account: computed(() => runtime.app.session.get()?.userId),
    ...(browserStorage ? { storage: browserStorage } : {}),
    whenClosed: pushes,
    needsHomeScreen: platform.info.os === "ios" && !isInstalled(),
  })
  window.addEventListener("storage", (event) => notificationSwitch.storageChanged(event))
  if (pushes && workerNotifier) {
    warmup.add(async () => {
      const { attachPush } = await import("./push-chunk")
      attachPush({ runtime, platform, worker: workerNotifier, notificationSwitch, sounds: preferences.notificationSounds, log })
    })
  }

  bindWindowKeyboard(window, runtime.app.keyboard)
  bindFocusGuard(window, (byPointer) => runtime.restoreFocus(byPointer))
  bindDropGuard(window)
  const leave = bindLeaveGuard(window, computed(() => runtime.app.session.get()?.coreResource.get()?.closingStopsUploads === true))
  leaveRef = leave
  window.addEventListener("appinstalled", () => runtime.askToKeepStorage())
  bindLaunches({
    queue: (window as { launchQueue?: LaunchQueueLike }).launchQueue,
    openedAt,
    reloaded: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type === "reload",
    storage: tabStorage,
    open: (destination) => runtime.openAddress(destination),
    load: (address) => {
      leave.leaving()
      location.assign(address)
    },
  })
  for (const spec of appearanceCommands(appearance)) runtime.app.registry.register(spec)

  const views: AppViews = {
    signIn: loadable(() => import("./signin-chunk").then((module) => module.SignInPage)),
    shell: loadable(() => import("./Shell").then((module) => module.Shell)),
    quickSearch: loadable(() => import("./quick-search-chunk")),
    settings: loadable(() => import("./settings-chunk")),
    accountPanes: loadable(() => import("./account-panes-chunk")),
    chatInfo: loadable(() => import("./chat-info-chunk")),
    mediaViewer: loadable(() => import("../features/chat/media-viewer-chunk")),
  }
  // The sign-in screen, and the flows (which `LazySignIn` also starts; the same load).
  const loadSignIn = () => Promise.all([views.signIn.load(), authFlows().catch(() => undefined)])
  effect(() => {
    const phase = runtime.app.phase.get()
    const { kind } = phase
    if (kind === "signedIn") {
      // Errors are reported from the team's browsers only (report.ts).
      if (admitAccount?.(phase.session.userId)) rememberTeam(browserStorage)
      void views.shell.load()
      // Opened at Settings: its page comes with the shell, not after it.
      if (location.pathname.startsWith("/settings")) void views.settings.load()
    } else if (kind === "signedOut") void loadSignIn()
  })

  const services: AppServices = {
    runtime,
    views,
    appearance,
    platform,
    preferences,
    warmup,
    deviceName: () => authFlows().then((flows) => flows.device.deviceName),
    buildId: BUILD_ID,
    update: platform.updater.state,
    notificationSwitch,
    applyUpdate: () => platform.updater.apply(),
    reload: () => {
      leave.leaving()
      location.reload()
    },
    copyDiagnostics: () => {
      const text = runtime.coreLogs().then((coreLogs) => {
        const session = runtime.app.session.peek()
        return buildDiagnostics({
          buildId: BUILD_ID,
          phase: runtime.app.phase.peek().kind,
          ...(session ? { status: session.status.peek(), core: session.coreResource.peek() } : {}),
          role: runtime.role.peek(),
          panes: session ? session.workspace.panes.peek().map((pane) => encodeDestination(pane.entries[pane.index]?.destination ?? { kind: "empty" })) : [],
          measures: metrics.measures(),
          logs: logs.snapshot(),
          coreLogs,
          userAgent: navigator.userAgent,
        })
      })
      return services.copyText(text)
    },
    openExternal: (url) => void platform.links.openExternal(url),
    // The Clipboard API, or a selected textarea where it is refused (platform `writeClipboardText`, after tweb).
    copyText: (text, html) =>
      writeClipboardText(
        {
          ...(navigator.clipboard ? { clipboard: navigator.clipboard as NonNullable<ClipboardEnv["clipboard"]> } : {}),
          ...(typeof ClipboardItem === "undefined" ? {} : { ClipboardItem: ClipboardItem as NonNullable<ClipboardEnv["ClipboardItem"]> }),
          document: document as unknown as ClipboardDocument,
        },
        text,
        html,
      ),
    parseAppLink: (href) => parseLink(href),
    safeUrl: (url) => safeLink(url, { bareDomain: true })?.href ?? null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    timelineClock,
    frames: browserFrames,
    nextFrame: (fn) => void requestAnimationFrame(() => fn()),
    codeLength: CODE_LENGTH,
  }

  if (import.meta.env.DEV || __INLINE_DEMO__) {
    void import("./dev-snapshot").then((module) => module.exposeAppSnapshot(runtime))
  }
  return services
}

export { createBootMetrics }
