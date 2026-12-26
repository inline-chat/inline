/**
 * The pane area: one pane per workspace pane, left to right, each showing
 * the view for its current destination through the registry
 * (`pane-registry.ts` decides the kind; `paneViews` maps it to a view).
 * Clicking or focusing inside a pane focuses it in the workspace, which is
 * what the address bar and Back follow.
 */

import { attach, Contained } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { emptyDestination, type Destination, type PaneId, type PaneState } from "@inline/view"
import { Dynamic, type JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Match, Show, Switch, type Component } from "solid-js"
import { ChatPane } from "../features/chat"
import type { AccountPanesChunk } from "./account-panes-chunk"
import { ChunkPane } from "./ChunkPane"
import { focusWithoutScroll } from "./focus"
import { InlineMark } from "./icons"
import { destinationDescription, destinationTitle, paneViewKind, type PaneViewKind } from "./pane-registry"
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
}

/** The destination as kind `kind`, or undefined: narrows in `<Show>` and `<Match>`. */
const destinationOf = <K extends Destination["kind"]>(destination: Destination, kind: K) =>
  destination.kind === kind ? (destination as Extract<Destination, { kind: K }>) : undefined

function ChatPaneView(props: PaneViewProps) {
  return <ChatPane services={props.services} shell={props.shell} paneId={props.paneId} leading={props.leading} />
}

function EmptyPane(props: PaneViewProps) {
  const workspace = () => props.shell.session.workspace
  // A new account has nothing yet: say what to do first.
  const fresh = () => props.shell.sidebarReady.get() && props.shell.session.sidebar.items.get().length === 0
  return (
    <div {...stylex.attrs(styles.pane)}>
      <TitleStrip leading={props.leading} />
      <div {...stylex.attrs(styles.centered, styles.column)}>
        <Show
          when={fresh()}
          fallback={
            <span {...stylex.attrs(styles.mark)}>
              <InlineMark />
            </span>
          }
        >
          <p {...stylex.attrs(styles.text, styles.welcome)}>Welcome to Inline</p>
          <p {...stylex.attrs(styles.text)}>Start a thread, message someone, or bring your team into a space.</p>
          <div {...stylex.attrs(styles.quickActions)}>
            <Button onClick={() => void workspace().open({ kind: "newThread" })}>New Thread</Button>
            <Button onClick={() => props.shell.openQuickSearch()}>New Message</Button>
            <Button onClick={() => void workspace().open({ kind: "createSpace" })}>Create or Join a Space</Button>
          </div>
        </Show>
      </div>
    </div>
  )
}

/** A destination whose view is not built yet: says where the pane is, and navigation keeps working. */
function UnbuiltPane(props: PaneViewProps) {
  const title = () => destinationTitle(props.destination)
  return (
    <div {...stylex.attrs(styles.pane)}>
      <TitleStrip leading={props.leading}>
        <StripTitle>{title()}</StripTitle>
      </TitleStrip>
      <div {...stylex.attrs(styles.centered, styles.column)}>
        <p {...stylex.attrs(styles.text)}>{title()} isn't available in this version yet.</p>
        <code dir="ltr" {...stylex.attrs(styles.path)}>
          {destinationDescription(props.destination)}
        </code>
      </div>
    </div>
  )
}

/** Chat info (`/c/<id>/info`): its body, model included, is the chat info chunk. Keyed by chat: another chat is another model. */
function ChatInfoPaneView(props: PaneViewProps) {
  const destination = () => destinationOf(props.destination, "chatInfo")
  return (
    <ChunkPane title="Chat Info" leading={props.leading} chunk={props.services.views.chatInfo} failedText="Chat info couldn't load." scrolls>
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

/** Settings (`/settings/<page>`): its body, model included, is the settings chunk. */
function SettingsPaneView(props: PaneViewProps) {
  return (
    <ChunkPane title="Settings" leading={props.leading} chunk={props.services.views.settings} failedText="Settings couldn't load.">
      {(chunk) => (
        <chunk.SettingsBody services={props.services} shell={props.shell} paneId={props.paneId} destination={props.destination} />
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
    case "newThread":
      return `newThread:${destination.spaceId ?? "home"}`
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

/** New Thread, Create a Space, an invitation, a space, a profile: the account panes chunk. */
function AccountPaneView(props: PaneViewProps) {
  return (
    <ChunkPane
      title={destinationTitle(props.destination)}
      leading={props.leading}
      chunk={props.services.views.accountPanes}
      failedText="This page couldn't load."
    >
      {(chunk) => (
        <Show when={accountPaneKey(props.destination)} keyed>
          {(_key) => (
            <AccountPaneBody chunk={chunk} services={props.services} shell={props.shell} destination={props.destination} />
          )}
        </Show>
      )}
    </ChunkPane>
  )
}

function AccountPaneBody(props: { chunk: AccountPanesChunk; services: AppServices; shell: ShellModel; destination: Destination }) {
  const session = () => props.shell.session
  const forms = () => props.shell.pageForms(() => new props.chunk.PageForms(session()))
  const copyText = (text: string) => {
    void Promise.resolve(props.services.copyText(text)).then((copied) => {
      if (copied !== false) props.shell.toasts.show({ title: "Copied" })
    })
  }
  const focusChat = () => props.shell.focusComposerWhenReady()
  return (
    <Switch>
      <Match when={destinationOf(props.destination, "newThread")}>
        {(destination) => (
          <props.chunk.NewThreadPane
            session={session()}
            form={forms().newThread}
            spaceId={destination().spaceId}
            onChatOpened={focusChat}
          />
        )}
      </Match>
      <Match when={destinationOf(props.destination, "createSpace")}>
        <props.chunk.CreateSpacePane session={session()} form={forms().createSpace} />
      </Match>
      <Match when={destinationOf(props.destination, "invite")}>
        {(destination) => <props.chunk.InvitePane session={session()} token={destination().token} />}
      </Match>
      <Match when={destinationOf(props.destination, "joinSpace")}>
        {(destination) => <props.chunk.JoinPublicSpacePane session={session()} handle={destination().handle} />}
      </Match>
      <Match when={destinationOf(props.destination, "space")}>
        {(destination) => <props.chunk.SpacePane session={session()} spaceId={destination().spaceId} copyText={copyText} />}
      </Match>
      <Match when={destinationOf(props.destination, "user")}>
        {(destination) => <props.chunk.UserPane session={session()} userId={destination().userId} onChatOpened={focusChat} />}
      </Match>
    </Switch>
  )
}

/** The registry: destination kind to view. */
export const paneViews: Record<PaneViewKind, Component<PaneViewProps>> = {
  chat: ChatPaneView,
  chatInfo: ChatInfoPaneView,
  settings: SettingsPaneView,
  account: AccountPaneView,
  empty: EmptyPane,
  unbuilt: UnbuiltPane,
}

export function PaneArea(props: { services: AppServices; shell: ShellModel }) {
  return (
    <div {...stylex.attrs(styles.area)}>
      {/* Panes are replaced on every change; keyed by ID, a pane's frame (and its view) stays. */}
      <For each={props.shell.session.workspace.panes.get()} keyed={(pane) => pane.id}>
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

/** Focus something a click must not focus: it can hold focus only this once. */
const focusOnce = (element: HTMLElement): boolean => {
  element.tabIndex = -1
  element.addEventListener("blur", () => element.removeAttribute("tabindex"), { once: true })
  return focusWithoutScroll(element)
}

function PaneFrame(props: { services: AppServices; shell: ShellModel; pane: PaneState; separated: boolean; showToggle: boolean }) {
  const destination = () => props.pane.entries[props.pane.index]?.destination ?? emptyDestination
  const showBack = () => !props.shell.narrow.get() && isPage(destination())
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
  return (
    <section
      ref={[onCapture("focusin", focus), onCapture("pointerdown", focus), attach((element) => props.shell.registerPane(props.pane.id, () => focusOnce(element)))]}
      aria-label={destinationTitle(destination())}
      {...stylex.attrs(styles.frame, props.separated && styles.separated)}
    >
      {/* A pane that cannot be shown leaves the sidebar and the other panes working; going elsewhere in it tries again. */}
      <Contained
        retryOn={destination()}
        fallback={
          <>
            <TitleStrip leading={leading()} />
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
  centered: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexGrow: 1,
    margin: 0,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  column: {
    flexDirection: "column",
    gap: space.sm,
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
  // Mac: the mark alone, barely there.
  mark: { color: color.label, opacity: 0.07 },
  quickActions: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: space.sm,
    marginBlockStart: space.md,
  },
  path: {
    fontFamily: font.familyMono,
    fontSize: font.sizeCallout,
    color: color.tertiaryLabel,
  },
})
