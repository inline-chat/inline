/**
 * The pane area: one pane per workspace pane, left to right, each showing
 * the view for its current destination through the registry
 * (`pane-registry.ts` decides the kind; `paneViews` maps it to a view).
 * Clicking or focusing inside a pane focuses it in the workspace, which is
 * what the address bar and Back follow.
 */

import { attach, Contained } from "@inline/reactive/solid"
import { Button, CloseIcon, IconButton, keepFocus, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { emptyDestination, type Destination, type PaneId, type PaneState } from "@inline/view"
import { Dynamic, type JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show, untrack, type Component } from "solid-js"
import { ChatPane } from "../features/chat"
import { pauseVoice } from "../features/content/voice-playback"
import { NowPlayingPlayer, roomForBar } from "../features/now-playing/NowPlayingPlayer"
import { ChatInfoMenu } from "../features/chat/ChatInfoMenu"
import { NewThreadPane } from "../features/new-thread/NewThreadPane"
import { NewThreadIcon } from "../features/sidebar/icons"
import { ChunkPane } from "./ChunkPane"
import { focusOnce } from "./focus"
import { InlineMark } from "./icons"
import { destinationOf, destinationTitle, paneViewKind, type PaneViewKind } from "./pane-registry"
import { Problem } from "./Problem"
import type { AppServices } from "./services"
import { isPage, type ShellModel } from "./shell-model"
import { PageBack, SidebarToggle } from "./SidebarColumn"
import { StripTitle, TitleStrip } from "./TitleStrip"

/** What every pane view receives. */
export type PaneViewProps = {
  readonly services: AppServices
  readonly shell: ShellModel
  readonly paneId: PaneId
  /** The pane's current destination; changes while the view stays when the new one maps to the same view. */
  readonly destination: Destination
  /** Controls for the leading edge of the pane's title strip (the sidebar toggle while it is hidden, a page's Back). */
  readonly leading: JSX.Element
  /** Controls for its trailing edge, after the view's own (Close, beside another pane). */
  readonly trailing: JSX.Element
}

function ChatPaneView(props: PaneViewProps) {
  return <ChatPane services={props.services} shell={props.shell} paneId={props.paneId} leading={props.leading} trailing={props.trailing} />
}

/** Nothing open, and New Thread: a page to write a new thread on, from its first frame. */
function StartPane(props: PaneViewProps) {
  const workspace = () => props.shell.session.workspace
  const page = () => destinationOf(props.destination, "newThread")
  // A new account has nothing yet: say what to do first. The list on screen can be empty in any account (Archive).
  const fresh = () => props.shell.sidebarReady.get() && props.shell.session.hasNoChats.get()
  return (
    <div {...stylex.attrs(styles.pane)}>
      <TitleStrip leading={props.leading} trailing={props.trailing}>
        <Show when={page()}>
          <StripTitle>New Thread</StripTitle>
        </Show>
      </TitleStrip>
      <NewThreadPane
        session={props.shell.session}
        thread={props.shell.newThread}
        spaceId={page()?.spaceId}
        options={{ safeUrl: props.services.safeUrl, sendKey: props.services.preferences.sendKey }}
        emoji={props.shell.emoji}
        attachments={props.shell.attachments.forNewThread()}
        spellcheck={props.services.preferences.spellCheck.get()}
        centered={props.services.appearance.centeredChats}
        onRecord={pauseVoice}
        register={(composer) => props.shell.registerComposer(props.paneId, composer)}
        onMade={(chatId) => {
          // The start page stays behind the thread, for Back; New Thread became it.
          const { paneId } = props
          if (untrack(page)) workspace().replace({ kind: "chat", chatId }, paneId)
          else workspace().openInPane(paneId, { kind: "chat", chatId }, { focus: false })
          // Unless they went on in another pane while it was made.
          if (workspace().focusedPaneId.peek() === paneId) props.shell.focusComposerWhenReady()
        }}
      >
        <Show
          when={fresh()}
          fallback={
            <button type="button" aria-label="Open search" title="Open search" onMouseDown={keepFocus} onClick={() => props.shell.openQuickSearch()} {...stylex.attrs(styles.mark)}>
              <InlineMark />
            </button>
          }
        >
          <div {...stylex.attrs(styles.column)}>
            <p {...stylex.attrs(styles.text, styles.welcome)}>Welcome to Inline</p>
            <p {...stylex.attrs(styles.text)}>Write below to start a thread, message someone, or bring your team into a space.</p>
            <div {...stylex.attrs(styles.quickActions)}>
              <Button onClick={() => props.shell.openQuickSearch()}>New Message</Button>
              <Button onClick={() => void workspace().open({ kind: "createSpace" })}>Create or Join a Space</Button>
            </div>
          </div>
        </Show>
      </NewThreadPane>
    </div>
  )
}

/** Chat info (`/c/<id>/info`): its body, model included, is the chat info chunk. Keyed by chat: another chat is another model. */
function ChatInfoPaneView(props: PaneViewProps) {
  const destination = () => destinationOf(props.destination, "chatInfo")
  const copy = (text: string, what: string) =>
    void props.services.copyText(text).then((copied) => {
      if (copied) void props.shell.toasts.show({ duration: 3000, title: what })
    })
  const trailing = () => (
    <>
      <Show when={destination()?.chatId} keyed>
        {(chatId) => (
          <ChatInfoMenu
            session={props.shell.session}
            chatId={chatId}
            actions={{
              copy,
              copyLater: (text) => props.services.copyText(text),
              toast: (toast) => void props.shell.toasts.show({ duration: 3000, ...toast }),
              ask: (request) => props.shell.messageActions.ask(request),
            }}
          />
        )}
      </Show>
      {props.trailing}
    </>
  )
  return (
    <ChunkPane title="Chat Info" leading={props.leading} trailing={trailing()} services={props.services} chunk={props.services.views.chatInfo} failedText="Chat info couldn't load." scrolls>
      {(chunk) => (
        <Show when={destination()?.chatId} keyed>
          {(chatId) => (
            <chunk.ChatInfoBody
              services={props.services}
              shell={props.shell}
              paneId={props.paneId}
              chatId={chatId}
              tab={destination()?.tab}
            />
          )}
        </Show>
      )}
    </ChunkPane>
  )
}

/**
 * Which account pane shows, and for what: a new key is a new pane (the panes read their ID props
 * once, into their models). Create a Space has one instance whatever the destination says.
 */
const accountPaneKey = (destination: Destination): string | undefined => {
  switch (destination.kind) {
    case "createSpace":
      return "createSpace"
    case "invite":
      return `invite:${destination.token}`
    case "joinSpace":
      return `joinSpace:${destination.handle}`
    case "space":
      return `space:${destination.spaceId}`
    case "user":
      return `user:${destination.userId}`
    default:
      return undefined
  }
}

/** Create a Space, an invitation, a space, a profile: the account panes chunk. */
function AccountPaneView(props: PaneViewProps) {
  // A space's page starts a thread there; one that is not on the device has nothing to start.
  const spaceId = () => {
    const id = destinationOf(props.destination, "space")?.spaceId
    return id !== undefined && props.shell.session.client.store.row("space", id).get() ? id : undefined
  }
  const trailing = () => (
    <>
      <Show when={spaceId()}>
        {(id) => (
          <IconButton
            label="New Thread in This Space"
            icon={<NewThreadIcon />}
            size="small"
            onClick={() => props.shell.session.workspace.open({ kind: "newThread", spaceId: id() })}
          />
        )}
      </Show>
      {props.trailing}
    </>
  )
  return (
    <ChunkPane
      title={destinationTitle(props.destination)}
      leading={props.leading}
      trailing={trailing()}
      services={props.services}
      chunk={props.services.views.accountPanes}
      failedText="This page couldn't load."
    >
      {(chunk) => (
        <Show when={accountPaneKey(props.destination)} keyed>
          {(_key) => (
            <chunk.AccountPaneBody services={props.services} shell={props.shell} paneId={props.paneId} destination={props.destination} />
          )}
        </Show>
      )}
    </ChunkPane>
  )
}

/** The registry: destination kind to view. */
export const paneViews: Record<PaneViewKind, Component<PaneViewProps>> = {
  chat: ChatPaneView,
  chatInfo: ChatInfoPaneView,
  // Settings has the window to itself (`SettingsPage.tsx`).
  settings: () => null,
  account: AccountPaneView,
  start: StartPane,
}

export function PaneArea(props: { services: AppServices; shell: ShellModel }) {
  // One column has room for one pane: the others wait in the workspace for a wider window.
  const panes = () => {
    const { panes, focusedPaneId } = props.shell.session.workspace
    return props.shell.narrow.get() ? panes.get().filter((pane) => pane.id === focusedPaneId.get()) : panes.get()
  }
  return (
    <div {...stylex.attrs(styles.area)}>
      {/* Panes are replaced on every change; keyed by ID, a pane's frame (and its view) stays. */}
      <For each={panes()} keyed={(pane) => pane.id}>
        {(pane, index) => (
          <PaneFrame
            services={props.services}
            shell={props.shell}
            pane={pane()}
            separated={index() > 0}
            showToggle={props.shell.sidebarCollapsed.get() && index() === 0}
          />
        )}
      </For>
    </div>
  )
}

/** Capture-phase listeners (Solid's `onX` props listen in the bubble phase). */
const onCapture =
  (type: string, listener: () => void) =>
  (element: HTMLElement): void =>
    element.addEventListener(type, listener, true)

function PaneFrame(props: { services: AppServices; shell: ShellModel; pane: PaneState; separated: boolean; showToggle: boolean }) {
  const destination = () => props.pane.entries[props.pane.index]?.destination ?? emptyDestination
  // Escape leaves a space's page alone (`isPage`), whose forms are only there; a click on Back is meant.
  const showBack = () => !props.shell.narrow.get() && (isPage(destination()) || destination().kind === "space")
  // Where the sidebar, which has the small player, is hidden.
  const bar = () => props.showToggle && props.shell.nowPlaying.shown.get()
  const focus = () => {
    const workspace = props.shell.session.workspace
    if (workspace.focusedPaneId.peek() !== props.pane.id) workspace.focus(props.pane.id)
  }
  const leading = () =>
    props.showToggle || showBack() ? (
      <>
        <Show when={props.showToggle}>
          <SidebarToggle shell={props.shell} />
        </Show>
        <Show when={showBack()}>
          <PageBack shell={props.shell} paneId={props.pane.id} />
        </Show>
      </>
    ) : null
  // Mac: the pane beside a chat has its own Close.
  const trailing = () => (
    <Show when={props.shell.session.workspace.canClosePane.get()}>
      <IconButton label="Close Pane" icon={<CloseIcon size={12} />} size="small" onClick={() => void props.shell.session.workspace.closePane(props.pane.id)} />
    </Show>
  )
  return (
    <section
      ref={[onCapture("focusin", focus), onCapture("pointerdown", focus), attach((element) => props.shell.registerPane(props.pane.id, () => focusOnce(element)))]}
      aria-label={destinationTitle(destination())}
      {...sx(styles.frame, props.separated && styles.separated, bar() && roomForBar)}
    >
      <Show when={bar()}>
        <NowPlayingPlayer model={props.shell.nowPlaying} bar />
      </Show>
      {/* A pane that cannot be shown leaves the sidebar and the other panes working; going elsewhere in it tries again. */}
      <Contained
        retryOn={destination()}
        fallback={
          <>
            <TitleStrip leading={leading()} trailing={trailing()} />
            <Problem text="This page can't be shown." action="Reload" onAction={() => props.services.reload()} />
          </>
        }
      >
        {/* Another kind of destination is another view; the same kind keeps the view and passes the new destination. */}
        <Dynamic
          component={paneViews[paneViewKind(destination())]}
          services={props.services}
          shell={props.shell}
          paneId={props.pane.id}
          destination={destination()}
          leading={leading()}
          trailing={trailing()}
        />
      </Contained>
    </section>
  )
}

const styles = stylex.create({
  area: {
    display: "flex",
    blockSize: "100%",
    minInlineSize: 0,
    minBlockSize: 0,
  },
  frame: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
    minBlockSize: 0,
    backgroundColor: color.windowBackground,
    // Focus rests here when nothing inside has it (`focusOnce`); the pane is not a control.
    outline: "none",
  },
  separated: {
    borderInlineStartWidth: 1,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.separator,
  },
  pane: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minBlockSize: 0,
  },
  column: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.sm,
    padding: space.xl,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  text: {
    margin: 0,
    textAlign: "center",
  },
  welcome: {
    color: color.label,
    fontSize: font.sizeTitle2,
    fontWeight: font.weightSemibold,
  },
  // Mac: the mark alone, barely there; it opens search. Half its height above the middle.
  mark: {
    display: "flex",
    padding: 0,
    marginBlockEnd: "44px",
    borderWidth: 0,
    borderRadius: "16px",
    backgroundColor: "transparent",
    color: color.label,
    opacity: { default: 0.07, ":hover": 0.112, ":focus-visible": 0.3 },
    outline: { default: "none", ":focus-visible": `2px solid ${color.label}` },
    outlineOffset: "4px",
    transitionProperty: "opacity",
    transitionDuration: "0.3s",
  },
  quickActions: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: space.sm,
    marginBlockStart: space.md,
  },
})
