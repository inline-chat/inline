/**
 * The signed-in window, as the Mac app lays it out: the sidebar on the
 * leading side and the pane area on the other, in a resizable split whose
 * sizes and collapse are kept per account. The status the session reports
 * picks a surface: a full-pane screen when the data cannot be used, a quiet
 * banner for storage, nothing for ready (connection states live in the chat
 * header). Loaded as its own chunk.
 *
 * After its first paint the shell loads the code it did not need to paint
 * (`shell-warmup.ts`): message content at once (a frame and a task after the
 * paint: rows on screen are waiting for it), then on the idle lane, in the
 * order of `afterFirstPaint` in `view-chunks.ts`, the message action layers,
 * the menu kit, the composer's autocomplete and paste, emoji, Quick Search
 * and Settings, and last the emoji table. Each also loads on first intent.
 *
 * Toasts: the kit's region sits in the inline-end, block-end corner of the
 * message list of the chat pane mounted last (each attaches `shell.toasts.container`),
 * above the composer, never over it.
 */

import { browserClock, signal } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { Button, SplitView, ToastRegion } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Dynamic } from "@solidjs/web"
import { Match, Show, Switch } from "solid-js"
import { attachmentStripChunk } from "../features/composer/strip-chunk"
import { PaneArea } from "./PaneArea"
import { browserAfterPaint } from "./perf"
import type { AppServices } from "./services"
import type { StatusScreenKind } from "./status"
import { MAIN_PANE, ShellModel, SIDEBAR_PANE } from "./shell-model"
import { SidebarColumn } from "./SidebarColumn"
import { queueShellWarmup, shellWarmers } from "./shell-warmup"

/** The session is the shell's for its life: the gate keys the shell by it (`App.tsx`), so the model is built once. */
export function Shell(props: { services: AppServices; session: AccountSession }) {
  const shell = createModel(() => {
    const services = props.services
    const session = props.session
    // Quick Search opens a chat: its composer takes typing at once (focusComposerWhenReady).
    const opened: { model?: ShellModel } = {}
    const model = new ShellModel({
        runtime: services.runtime,
        session,
        nextFrame: services.nextFrame,
        document,
        copyText: services.copyText,
        origin: location.origin,
        attachmentsChunk: services.views.attachments,
        attachmentStrip: () => attachmentStripChunk.load(),
        mediaViewerChunk: services.views.mediaViewer,
        messageLayers: async (callbacks) => {
          const chunk = await services.views.layers.load()
          if (!chunk) throw new Error("Message layers did not load")
          return chunk.kitLayers(callbacks)
        },
        keyboard: services.runtime.app.keyboard,
        emoji: services.emoji,
        quickSearch: async () => {
          const chunk = await services.views.quickSearch.load()
          if (!chunk) throw new Error("Quick Search did not load")
          // Local message search, and people from the server (`searchUsers`).
          return (current) =>
            chunk.wireSessionQuickSearch(current, {
              clock: browserClock(),
              ...(services.runtime.storage ? { storage: services.runtime.storage } : {}),
              keyboard: services.runtime.app.keyboard,
              refused: ({ title, text, tone }) => void opened.model?.toasts.show({ title, description: text, tone, duration: 6000 }),
              onPerform: (outcome) => {
                if (outcome.kind === "openUser" || outcome.kind === "createThread" || (outcome.kind === "open" && outcome.intent === "here")) {
                  opened.model?.focusComposerWhenReady()
                }
              },
            })
        },
      })
    opened.model = model
    // The chat a window opens with takes typing at once, with its caret showing.
    model.focusComposerWhenReady()
    return model
  })
  const marker = (_element: HTMLElement) => {
    const services = props.services
    services.runtime.metrics.markAfterPaint("shellPaint")
    const { views } = services
    // Content right after the paint (rows on screen wait for it); the rest on the idle lane (shell-warmup.ts).
    queueShellWarmup({
      afterPaint: browserAfterPaint,
      warmup: services.warmup,
      warmers: shellWarmers({
        content: () => views.content.load(),
        layers: () => shell.messageActions.loadLayers(),
        mentions: () => views.mentions.load(),
        find: () => views.find.load(),
        quickSearch: () => shell.loadQuickSearch(),
        chatInfo: () => views.chatInfo.load(),
        settings: () => views.settings.load(),
        accountPanes: () => views.accountPanes.load(),
        attachments: () => views.attachments.load(),
        ...(shell.emoji ? { emoji: shell.emoji } : {}),
      }),
    })
  }
  const surface = () => shell.surface.get()
  // The core is erasing the account and refuses every intent: nothing here may act until the gate moves on.
  const signingOut = () => {
    const current = surface()
    return current.kind === "screen" && current.screen === "signingOut"
  }
  const narrow = () => shell.narrow.get()
  return (
    <div ref={attach(marker)} {...stylex.attrs(styles.window)}>
      <Show when={!signingOut()} fallback={<StatusScreen services={props.services} screen="signingOut" />}>
        <Switch fallback={<WideLayout services={props.services} shell={shell} />}>
          <Match when={narrow() && shell.narrowShowsList.get()}>
            <SidebarColumn services={props.services} shell={shell} />
          </Match>
          <Match when={narrow()}>
            <MainColumn services={props.services} shell={shell} />
          </Match>
        </Switch>
        <QuickSearch services={props.services} shell={shell} />
        <MessageLayers services={props.services} shell={shell} />
        <ToastRegion queue={shell.toasts} />
        <MediaViewerLayer services={props.services} shell={shell} />
      </Show>
    </div>
  )
}

/** The sidebar and the main column in the resizable split. The panes' content is created once, with the layout. */
function WideLayout(props: { services: AppServices; shell: ShellModel }) {
  const panes = [
    { id: SIDEBAR_PANE, content: <SidebarColumn services={props.services} shell={props.shell} /> },
    { id: MAIN_PANE, content: <MainColumn services={props.services} shell={props.shell} /> },
  ]
  return <SplitView controller={props.shell.split} style={styles.split} panes={panes} />
}

/** The reaction picker and the confirmation alert, once their chunk is there (both closed until asked). */
function MessageLayers(props: { services: AppServices; shell: ShellModel }) {
  return (
    <Show when={props.services.views.layers.value.get()} keyed>
      {(chunk) => (
        <Show when={props.shell.messageActions.layers.get()} keyed>
          {(layers) => (
            <chunk.MessageActionLayers
              actions={props.shell.messageActions}
              layers={layers}
              emoji={props.shell.emoji}
              chats={props.shell.forwardChats}
            />
          )}
        </Show>
      )}
    </Show>
  )
}

/** The media viewer while one is open (its chunk loaded on the first photo or video opened). Keyed: each open is its own model. */
function MediaViewerLayer(props: { services: AppServices; shell: ShellModel }) {
  return (
    <Show when={props.services.views.mediaViewer.value.get()} keyed>
      {(chunk) => (
        <Show when={props.shell.mediaViewer?.viewer.get()} keyed>
          {(viewer) => <chunk.MediaViewer model={viewer} />}
        </Show>
      )}
    </Show>
  )
}

/** The palette, once Quick Search's chunk is there (a closed `<dialog>`: nothing shows until it opens). */
function QuickSearch(props: { services: AppServices; shell: ShellModel }) {
  return (
    <Show when={props.services.views.quickSearch.value.get()} keyed>
      {(chunk) => (
        <Show when={props.shell.quickSearch.get()} keyed>
          {(wiring) => <chunk.QuickSearchPalette quickSearch={wiring} />}
        </Show>
      )}
    </Show>
  )
}

function MainColumn(props: { services: AppServices; shell: ShellModel }) {
  const surface = () => props.shell.surface.get()
  const screen = () => {
    const current = surface()
    return current.kind === "screen" ? current.screen : undefined
  }
  return (
    <Show
      when={screen()}
      fallback={
        <main {...stylex.attrs(styles.main)}>
          <div {...stylex.attrs(styles.panes)}>
            <PaneArea services={props.services} shell={props.shell} />
          </div>
        </main>
      }
    >
      {(kind) => (
        <StatusScreen
          services={props.services}
          screen={kind()}
          failure={props.shell.session.coreResource.get()?.failure}
          onReset={
            props.shell.session.coreResource.get()?.damaged
              ? () => props.shell.session.core.post({ kind: "session", action: "resetData" })
              : undefined
          }
        />
      )}
    </Show>
  )
}

/**
 * The full-pane status screens are a chunk of their own (`StatusScreen.tsx`):
 * rare, and kept out of the first paint's code. Loaded when one shows; the
 * window is empty for the moment it takes. When it cannot load (offline, or a
 * deploy replaced it) the window says so: these are the states with nothing
 * else to show.
 */
const statusScreens = signal<typeof import("./StatusScreen") | "failed" | null>(null)
let statusScreensRequested = false

function StatusScreen(props: { services: AppServices; screen: StatusScreenKind; failure?: string | undefined; onReset?: (() => void) | undefined }) {
  if (!statusScreensRequested) {
    statusScreensRequested = true
    void import("./StatusScreen").then(
      (module) => statusScreens.set(module),
      () => {
        statusScreensRequested = false
        statusScreens.set("failed")
      },
    )
  }
  const loaded = () => {
    const module = statusScreens.get()
    return module === "failed" ? null : module
  }
  return (
    <Show
      when={loaded()}
      fallback={
        <Show when={statusScreens.get() === "failed"}>
          <div role="alert" {...stylex.attrs(styles.stopped)}>
            <p>Inline needs to reload.</p>
            <Button variant="primary" onClick={() => props.services.reload()}>
              Reload
            </Button>
          </div>
        </Show>
      }
    >
      {(module) => <Dynamic component={module().StatusScreen} {...props} />}
    </Show>
  )
}

const styles = stylex.create({
  window: {
    blockSize: "100%",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  split: {
    blockSize: "100%",
  },
  main: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minInlineSize: 0,
  },
  panes: {
    flexGrow: 1,
    minBlockSize: 0,
  },
  stopped: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    blockSize: "100%",
    color: color.secondaryLabel,
  },
})
