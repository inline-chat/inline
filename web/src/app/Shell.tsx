/**
 * The signed-in window, as the Mac app lays it out: the sidebar on the
 * leading side and the pane area on the other, in a resizable split whose
 * sizes and collapse are kept per account. The status the session reports
 * picks a surface: a full-pane screen when the data cannot be used, a quiet
 * banner for storage, nothing for ready (connection states live in the chat
 * header). Settings takes the place of both columns. Everything a chat needs comes with it; the screens opened over or
 * beside a chat load on their own, and are fetched when idle.
 *
 * Toasts: the kit's region sits in the inline-end, block-end corner of the
 * message list of the chat pane mounted last (each attaches `shell.toasts.container`),
 * above the composer, never over it.
 */

import { browserClock, effect } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { SplitView, sx, ToastRegion } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import { opensInWindow } from "@inline/view"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Match, Show, Switch } from "solid-js"
import { MessageActionLayers } from "../features/chat/MessageActionLayers"
import { PaneArea } from "./PaneArea"
import type { AppServices } from "./services"
import { SettingsPage } from "./SettingsPage"
import { StatusScreen } from "./StatusScreen"
import { MAIN_PANE, ShellModel, SIDEBAR_PANE } from "./shell-model"
import { SidebarColumn } from "./SidebarColumn"
import { touchFirst } from "./touch"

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
        openExternal: services.openExternal,
        origin: location.origin,
        threadsInSidePane: () => services.preferences.replyThreadsInSidePane.peek(),
        mediaViewerChunk: services.views.mediaViewer,
        keyboard: services.runtime.app.keyboard,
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
                if (outcome.kind === "openUser" || outcome.kind === "createThread" || (outcome.kind === "open" && opensInWindow(outcome.intent))) {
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
  createModel(() => {
    const { filledBy } = props.services.appearance
    // Around a photo it is black for a finger alone (`MediaViewer`).
    const photo = () => touchFirst.get() && shell.mediaViewer?.viewer.get() !== undefined
    const stop = effect(() => filledBy.set(photo() ? "photo" : shell.sidebarOnly.get() ? "sidebar" : "window"))
    return {
      dispose() {
        stop()
        filledBy.set("window")
      },
    }
  })
  const marker = (_element: HTMLElement) => {
    const { runtime, views, warmup } = props.services
    runtime.metrics.markAfterPaint("shellPaint")
    // What is likely opened next, fetched when idle. Quick Search's list also fills Forward and the "+" menu.
    for (const load of [
      () => shell.loadQuickSearch(),
      () => views.chatInfo.load(),
      () => views.settings.load(),
      () => views.accountPanes.load(),
      () => views.mediaViewer.load(),
      () => shell.emoji.services.loader.load(),
    ]) {
      warmup.add(load)
    }
    warmup.painted()
  }
  const surface = () => shell.surface.get()
  // The core is erasing the account and refuses every intent: nothing here may act until the gate moves on.
  const signingOut = () => {
    const current = surface()
    return current.kind === "screen" && current.screen === "signingOut"
  }
  const narrow = () => shell.narrow.get()
  // The sidebar, or the list of Settings, is at the window's edge and goes on under a notch there.
  const sidebarAtEdge = () => !narrow() && (shell.settingsOpen.get() || !shell.sidebarCollapsed.get())
  return (
    <div ref={attach(marker)} {...sx(styles.window, sidebarAtEdge() && styles.sidebarAtEdge, shell.sidebarOnly.get() && styles.sidebarOnly)}>
      <Show when={!signingOut()} fallback={<StatusScreen services={props.services} screen="signingOut" />}>
        <Switch fallback={<WideLayout services={props.services} shell={shell} />}>
          {/* The whole window, without the chats' sidebar. A status screen comes first, as over a chat. */}
          <Match when={shell.settingsOpen.get() && surface().kind !== "screen"}>
            <SettingsPage services={props.services} shell={shell} />
          </Match>
          <Match when={narrow() && shell.narrowShowsList.get()}>
            <SidebarColumn services={props.services} shell={shell} />
          </Match>
          <Match when={narrow()}>
            <MainColumn services={props.services} shell={shell} />
          </Match>
        </Switch>
        <QuickSearch services={props.services} shell={shell} />
        <MessageActionLayers layers={shell.messageActions.layers} emoji={shell.emoji.services} chats={shell.forwardChats} />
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

const styles = stylex.create({
  window: {
    boxSizing: "border-box",
    blockSize: `calc(100% - ${covered.keyboard})`,
    // The bottom is for what is there: a list goes on under the home bar. These are sides of the screen, not of the text.
    paddingTop: covered.top,
    paddingRight: covered.right,
    paddingLeft: covered.left,
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  sidebarAtEdge: {
    backgroundImage: {
      default: `linear-gradient(to right, ${color.sidebarBackground} ${covered.left}, transparent 0)`,
      ":dir(rtl)": `linear-gradient(to left, ${color.sidebarBackground} ${covered.right}, transparent 0)`,
    },
  },
  sidebarOnly: { backgroundColor: color.sidebarBackground },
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
})
