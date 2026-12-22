/**
 * The chat pane: the title strip with the chat header, the message list
 * (`TimelineView` over the chat's timeline controller, rows from the message
 * views) and the composer (`ComposerView` over a composer model fed by the
 * chat). One `ChatPaneModel` per pane follows the pane's destination; a
 * switch to another chat swaps the chat inside the same pane. The pane's
 * message content (`ChatContent`, its own chunk) lives as long as the pane.
 *
 * Per chat shown (all disposed on a switch): find in chat (`ChatFind`, the
 * bar over the message area once Mod+F loaded it), `@` suggestions
 * (`ChatMentions`), this user's typing (`createComposeReporter`, inside the
 * composer), the chat's attachments (`LazyAttachments`) and the drop target
 * over the pane.
 */

import { receivedMessageRowId, rowKey, type ChatRow, type MessageRow, type UserRow } from "@inline/core-protocol"
import { personPhoto, userAvatarSeed, userDisplayName, userShortName } from "@inline/chat-ui"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { browserClock, computed, effect, signal, untracked, type Dispose, type ReadSignal, type ViewStore } from "@inline/reactive"
import { attach, createDerivedModel, createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { Badge, Button, IconButton, LazyMenuContent, sx } from "@inline/ui/solid"
import { LazyContextMenu } from "@inline/ui"
import type { PaneId } from "@inline/view"
import { actionHandle, advancePinnedBar, emptyPinnedBar, pinnedBarTitle, updatePinnedBar, type PinnedBarState } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { createMemo, Show, untrack } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "../../app/focus"
import { combinedSuggest } from "../../app/emoji-session"
import type { AppServices } from "../../app/services"
import type { ShellModel } from "../../app/shell-model"
import { storageFullComposerNote } from "../../app/status"
import { TitleStrip } from "../../app/TitleStrip"
import { DropOverlay } from "../composer/AttachmentStrip"
import { ComposerView } from "../composer/ComposerView"
import type { FindSender } from "../find/find-bar-controller"
import { DayPill, MessageActionsController, MessageActionsRegion } from "../message"
import { createTimelineSurface, TimelineView } from "../timeline"
import { createComposeReporter } from "../typing/outgoing"
import { EmojiIcon } from "../../app/icons"
import { chatDropTarget } from "./chat-attachments"
import { albumOf } from "./albums"
import { createChatComposer } from "./chat-composer"
import { ComposerEmojiSlot } from "./composer-emoji"
import { ChatContent } from "./chat-content"
import { ChatFind } from "./chat-find"
import { ChatMentions } from "./chat-mentions"
import { ChatCommands } from "./chat-commands"
import { LazyThreadLinks } from "./thread-links-lazy"
import { LazyChatTranslation } from "./chat-translation-lazy"
import { MessageSelection } from "./message-selection"
import type { ConfirmRequest } from "./message-actions"
import { ChatActivity, type ActivityKind } from "./chat-activity"
import { ChatPaneModel, paneDestination, type OpenChat } from "./chat-pane-model"
import { ChatHeader, PeerLocalTime } from "./ChatHeader"
import { ChatToolbar } from "./ChatToolbar"
import { createDayLabels, createRenderItem } from "./ChatMessages"

export type ChatPaneProps = {
  readonly services: AppServices
  readonly shell: ShellModel
  readonly paneId: PaneId
  /** Controls at the leading edge of the title strip. */
  readonly leading?: JSX.Element
}

/** The rows of a chat's loaded window, oldest first (the media viewer steps through their media). */
const windowRows = (chat: OpenChat | undefined): MessageRow[] => {
  if (!chat) return []
  const rows: MessageRow[] = []
  for (const key of chat.model.rowKeys.peek()) {
    const row = chat.model.row(key).peek()
    if (row) rows.push(row)
  }
  return rows
}

export function ChatPane(props: ChatPaneProps) {
  // A pane view lives for one pane of one shell (the pane area keys its panes by id), so `services`,
  // `shell` and `paneId` are fixed for its life and its models are built once.
  const services = props.services
  const shell = props.shell
  const paneId = untrack(() => props.paneId)
  const openPerson = (userId: UserID) => void services.views.content.load().then((chunk) => chunk?.openPerson(shell.session, userId))
  const pane = createModel(() => {
    const { metrics } = services.runtime
    const model = new ChatPaneModel({
      session: shell.session,
      // The sidebar's status line has it while the sidebar shows.
      connection: computed(() => (shell.sidebarCollapsed.get() ? shell.session.connection.get() : undefined)),
      timeZone: services.timeZone,
      clock: services.timelineClock,
      frames: services.frames,
      hooks: {
        onSwitch: () => metrics.chatSwitchStarted(),
        onRowsShown: () => {
          metrics.markAfterPaint("chatRows")
          metrics.chatSwitchPainted()
        },
        onStage: (stage, chatId) => metrics.stage(stage, { chatId }),
        onChat: (chat) => {
          if (chat) services.runtime.openChats.set(paneId, chat)
          else services.runtime.openChats.delete(paneId)
        },
      },
    })
    model.follow(paneDestination(shell.session.workspace, paneId))
    model.jumpOnReopen(shell.session.workspace, paneId)
    return model
  })
  const content = createModel(() => {
    const session = shell.session
    return new ChatContent({
      chunk: services.views.content,
      peekRow: (key) => session.client.store.peekRow(key),
      userId: session.userId,
      currentChatId: () => pane.current.peek()?.chatId,
      open: (destination, intent) => void session.workspace.open(destination, intent ? { intent } : {}),
      openPerson,
      threadsInSidePane: () => services.preferences.replyThreadsInSidePane.peek(),
      parseAppLink: services.parseAppLink,
      openExternal: services.openExternal,
      copyText: (text) => void services.copyText(text),
      compose: (text) => void shell.composeInPane(paneId, text),
      mediaSources: (chunk) => shell.mediaSources(() => chunk.createCoreMediaSources({ client: session.client })),
      invokeAction: (rowId, actionId) => {
        const target = session.actions.target(rowId)
        return target ? session.actions.invokeAction(target, actionId) : undefined
      },
      submitForm: (rowId, formId, values) => {
        const chat = pane.current.peek()
        const target = session.actions.target(rowId)
        if (!chat || !target || target.chatId !== chat.chatId || target.messageId === undefined) return undefined
        return chat.model.submitForm(target.messageId, formId, values)
      },
      confirm: (request) => shell.messageActions.ask(request),
      toast: (toast) => void shell.toasts.show({ duration: 4000, ...toast }),
      files: {
        client: session.client,
        target: (rowId) => {
          const target = session.actions.target(rowId)
          return target?.messageId !== undefined ? { chatId: target.chatId, messageId: target.messageId } : undefined
        },
      },
      ...(shell.mediaViewer
        ? {
            openMedia: (input, sources) =>
              void shell.mediaViewer?.open({
                input,
                sources,
                rows: () => windowRows(pane.current.peek()),
                row: (id) => session.client.store.rowByKey(rowKey("message", id)).get() as MessageRow | undefined,
              }),
          }
        : {}),
    })
  })
  // Keyed by the chat: a switch disposes every per-chat model with the old view and builds the new chat's.
  return (
    <Show when={pane.current.get()} keyed fallback={<TitleStrip leading={props.leading} />}>
      {(chat) => <ChatView services={services} shell={shell} paneId={paneId} leading={props.leading} chat={chat} content={content} openPerson={openPerson} />}
    </Show>
  )
}

function ChatView(props: ChatPaneProps & { chat: OpenChat; content: ChatContent; openPerson: (userId: UserID) => void }) {
  // One view per chat (keyed above) in one pane: these are fixed for its life.
  const chat = props.chat
  const services = props.services
  const shell = props.shell
  const paneId = props.paneId
  const content = props.content
  const session = shell.session
  const surface = createModel(() =>
    createTimelineSurface({
      controller: chat.timeline,
      window: chat.timelineWindow,
      clock: services.timelineClock,
      frames: services.frames,
    }),
  )
  createModel(() => ({ dispose: shell.registerTimeline(paneId, () => surface.focus()) }))
  const mentions = createModel(
    () =>
      new ChatMentions({
        chatId: chat.chatId,
        viewerId: session.userId,
        client: session.client,
        chat: chat.model,
        chunk: services.views.mentions,
        notify: (notice) =>
          void shell.toasts.show({
            duration: 6000,
            tone: "neutral",
            title: notice.title,
            ...(notice.description !== undefined ? { description: notice.description } : {}),
            ...(notice.tone ? { tone: notice.tone } : {}),
            ...(notice.action ? { action: { label: notice.action.label, onAction: notice.action.onAction } } : {}),
          }),
        nameOf: (userId) => {
          const user = session.client.store.peekRow(rowKey("user", userId)) as UserRow | undefined
          return user ? userShortName(user) : undefined
        },
        // Rule 14: add the people a send mentioned (at once with Undo, or after asking).
        addParticipants: (userIds) =>
          actionHandle(session.client.intent({ kind: "addChatParticipants", chatId: chat.chatId, userIds: [...userIds] }), "add them to this thread", {
            store: session.client.store,
            tracker: session.intents,
          }),
        removeParticipant: (userId) =>
          actionHandle(session.client.intent({ kind: "removeChatParticipant", chatId: chat.chatId, userId }), "remove them from this thread", {
            store: session.client.store,
            tracker: session.intents,
          }),
        ask: (request) => shell.messageActions.ask(request),
      }),
  )
  const attachments = createModel(() => shell.attachments?.forChat(chat.chatId))
  const commands = createModel(() => new ChatCommands(session, chat.chatId))
  const threadLinks = createModel(() => new LazyThreadLinks({ client: session.client, chatId: chat.chatId }))
  const translation = createModel(
    () =>
      new LazyChatTranslation({
        session,
        chatId: chat.chatId,
        dialog: session.dialogFor(chat.chatId),
        rowKeys: chat.model.rowKeys,
        row: (key) => chat.model.row(key),
      }),
  )
  const composer = createModel(() => {
    const listed = combinedSuggest(mentions.suggest, shell.emoji)
    return createChatComposer({
      chat,
      paneId,
      safeUrl: services.safeUrl,
      shell,
      unsaved: services.runtime.unsavedWork,
      focusTimeline: () => void surface.focus(),
      sendKey: services.preferences.sendKey,
      actions: shell.messageActions,
      peekRow: (key) => session.client.store.peekRow(key),
      // One `suggest` for every list: `@` people, `:` emoji, `/` bot commands and `[[` threads.
      suggest: (trigger) =>
        trigger.kind === "command" ? commands.suggest(trigger) : trigger.kind === "thread" || trigger.kind === "threadNumber" ? threadLinks.suggest(trigger) : listed(trigger),
      onAccepted: (request) => void mentions.afterSend(request.entities),
      reporter: createComposeReporter({ chatId: chat.chatId, clock: browserClock(), client: session.client }),
      // Voice messages; the row joins the window's end while it shows the latest messages.
      voice: {
        client: session.client,
        userId: session.userId,
        placeRow: (row) => (chat.model.window.peek().atLatest ? { row, appendTo: [chat.model.windowSub] } : { row }),
        onStart: () => content.env.peek()?.playback.pauseAll(),
      },
      ...(attachments && shell.attachments ? { attachments: { model: attachments, session: shell.attachments } } : {}),
    })
  })
  // The emoji button beside send: a stand-in of the same size until the pickers' code is here.
  const emojiSlot = createModel(() => {
    const emoji = shell.emoji
    if (!emoji) return undefined
    return new ComposerEmojiSlot({
      emoji,
      insert: (value) => {
        composer.model.composer.insertText(value)
        composer.model.focus()
      },
    })
  })
  const find = createModel(
    () =>
      new ChatFind({
        chatId: chat.chatId,
        chunk: services.views.find,
        client: session.client,
        clock: browserClock(),
        jumpTo: (messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
        peekMessage: (messageId) =>
          chat.model.messageRow(messageId) ??
          (session.client.store.peekRow(rowKey("message", receivedMessageRowId(chat.chatId, messageId))) as MessageRow | undefined),
        captureFocus: () => {
          const doc = surface.element()?.ownerDocument
          const before = doc?.activeElement
          return () => {
            if (before instanceof HTMLElement && before.isConnected && before !== doc?.body) before.focus({ preventScroll: true })
            else composer.model.focus()
          }
        },
        holdTyping: (onCancel) => shell.holdTyping(onCancel),
        onUnavailable: () => shell.toasts.show({ id: "find", title: "Find couldn't load", tone: "neutral", duration: 3000 }),
      }),
  )
  createModel(() => ({ dispose: shell.registerFind(paneId, find, () => surface.element()) }))
  // Select in a message's menu: several messages to forward or delete (Mac `MessageSelectionCoordinator`).
  const selection = createModel(() => {
    const model = new MessageSelection({
      selectable: (rowId) => {
        const row = session.client.store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
        return !!row && row.messageId !== undefined && row.state === "sent" && row.service === undefined
      },
      group: (rowId) => albumOf(rowId)?.map((row) => row.id),
      paint: { background: `color-mix(in srgb, ${color.accent} 12%, transparent)`, edge: color.accent },
    })
    const detach = shell.messageActions.registerSelection(chat.chatId, model, paneId)
    return Object.assign(model, { dispose: () => detach() })
  })
  // Unread mentions and reactions: "@" and "♥" above jump-to-latest (Mac `ActivityJumpButton`).
  const activity = createModel(
    () =>
      new ChatActivity({
        chatId: chat.chatId,
        dialog: session.dialogFor(chat.chatId),
        client: session.client,
        intents: session.intents,
        jumpTo: (messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
        attentive: () => document.visibilityState === "visible" && document.hasFocus(),
      }),
  )
  // Files dragged over the pane go to this chat's attachments, also while editing (the Mac's rule).
  const drop = createModel(() => chatDropTarget(attachments))
  // The message area: the media layer's visibility hints watch the timeline's scroll container, and the
  // toasts sit in its inline-end, block-end corner, above the composer. Parts attach parent first, so
  // the scroll container may not be attached yet: it is in the subtree (and in the document) by now.
  const messageArea = (element: HTMLElement) => {
    const scroller = surface.element() ?? element.querySelector<HTMLElement>("[data-timeline-scroller]") ?? element
    const detachScroller = content.scroller(scroller)
    const detachToasts = shell.toasts.container.attach(element)
    const detachSelection = selection.attach(element)
    const detachActivity = activity.watch(element)
    // Keys that move between messages, and new ones said to a screen reader: with the content chunk.
    let detachReader: Dispose | undefined
    const stopReader = effect(() => {
      const chunk = content.chunk.get()
      untracked(() => {
        detachReader ??= chunk?.attachMessageReader(element, scroller, {
          surface,
          chat: chat.model,
          store: session.client.store,
          timeZone: services.timeZone,
          clock: services.timelineClock,
          actions: rowActions.controller,
          selection,
          translation,
          emojiEngine: shell.emojiEngine,
          focusComposer: () => composer.model.focus(),
        })
      })
    })
    return () => {
      stopReader()
      detachReader?.()
      detachActivity()
      detachSelection()
      detachScroller()
      if (typeof detachToasts === "function") detachToasts()
    }
  }
  // Hover quick actions and the context menu of this chat's rows; keyboard focus on a row
  // is the target of the message commands (Mod+E, Mod+Backspace, ...).
  const rowActions = createModel(() => {
    const controller = new MessageActionsController({ actionsFor: shell.messageActions.actionsFor })
    const actions = session.actions
    const stopFocus = effect(() => {
      const rowId = controller.focusedRowId.get()
      untracked(() => actions.setFocused(rowId ?? undefined))
    })
    // The reaction picker points at this list's rows and keeps its row active while open.
    const detachAnchors = shell.messageActions.registerPickerAnchors(chat.chatId, controller)
    return {
      controller,
      dispose: () => {
        detachAnchors()
        stopFocus()
        controller.dispose()
        if (controller.focusedRowId.peek() !== null) actions.setFocused(undefined)
      },
    }
  })
  // The header can change while the chat shows (its rows load): these follow it.
  const isDM = createMemo(() => chat.header.get().isDirect)
  const peerUserId = createMemo(() => chat.header.get().peerUserId)
  const localTime = createDerivedModel(
    () => new PeerLocalTime(session.client.store.row("user", peerUserId() ?? "") as ReadSignal<UserRow | undefined>, services.timeZone),
  )
  // Every row's content is created again when this changes (`isDM` is part of the rows' shared context).
  const renderItem = createDerivedModel(() =>
    createRenderItem({
      store: session.client.store,
      timeZone: services.timeZone,
      isDM: isDM(),
      parseAppLink: services.parseAppLink,
      openDestination: (destination) => session.workspace.open(destination),
      openPerson: (userId) => props.openPerson(userId),
      content,
      onReplyClick: (_rowId, messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
      onReactionClick: (rowId, reaction) => shell.messageActions.toggleReaction(rowId, reaction.emoji),
      actions: rowActions.controller,
      highlightRangesFor: (rowId) => find.highlights.rangesFor(rowId),
      highlightText: () => find.chunk.get()?.highlightTextDocument,
      // Reaction chips: "thumbs up, 3, including you" once the emoji table is here; "You" in tooltips.
      emojiEngine: shell.emojiEngine,
      viewerId: session.userId,
      messageRow: (messageId) => chat.model.messageRow(messageId),
      translation,
    }),
  )
  // "Message Dena" in a direct chat, as on the Mac.
  const placeholder = () => {
    const peer = isDM() ? (session.client.store.row("user", peerUserId() ?? "").get() as UserRow | undefined) : undefined
    return peer?.firstName ? `Message ${peer.firstName}` : "Message"
  }
  const dayLabel = createDayLabels(services.timeZone)
  const storageFull = () => {
    const surfaceState = shell.surface.get()
    return surfaceState.kind === "banner" && surfaceState.banner === "storageFull"
  }
  return (
    <div ref={attach(drop)} {...stylex.attrs(styles.pane)}>
      <TitleStrip
        leading={props.leading}
        trailing={
          <ChatToolbar
            session={session}
            chat={chat.model}
            isDirect={isDM()}
            onOpenPeople={() => void session.workspace.openInPane(paneId, { kind: "chatInfo", chatId: chat.chatId })}
            copy={(text, what) =>
              void services.copyText(text).then((copied) => {
                if (copied) void shell.toasts.show({ duration: 3000, title: what })
              })
            }
            toast={(title) => void shell.toasts.show({ duration: 3000, title })}
            translation={translation}
          />
        }
      >
        <ChatHeader
          chat={chat}
          localTime={localTime().text}
          onOpenInfo={() => void session.workspace.openInPane(paneId, { kind: "chatInfo", chatId: chat.chatId })}
        />
      </TitleStrip>
      <ThreadAnchorBar
        store={session.client.store}
        chatId={chat.chatId}
        onOpen={(parentChatId, messageId) => void session.workspace.openInPane(paneId, { kind: "message", chatId: parentChatId, messageId })}
      />
      <PinnedBar
        store={session.client.store}
        chatId={chat.chatId}
        onOpen={(messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true })}
        unpin={(messageIds) => {
          for (const messageId of messageIds) {
            void actionHandle(session.client.intent({ kind: "pinMessage", chatId: chat.chatId, messageId, unpin: true }), "unpin the message", {
              store: session.client.store,
              tracker: session.intents,
            })
          }
        }}
        ask={(request) => shell.messageActions.ask(request)}
      />
      <div ref={attach(messageArea)} {...{ [FOCUS_REGION_ATTRIBUTE]: "timeline" }} {...stylex.attrs(styles.timeline)}>
        <MessageActionsRegion controller={rowActions.controller} style={styles.rows}>
          <TimelineView
            surface={surface}
            renderItem={renderItem()}
            centered={services.appearance.centeredChats.get()}
            onRetry={(range) => chat.model.request(range)}
            stickyHeader={(section) => <DayPill floating label={dayLabel(section())} />}
            floating={
              <>
                <ActivityButton activity={activity} kind="mention" />
                <ActivityButton activity={activity} kind="reaction" />
              </>
            }
          />
        </MessageActionsRegion>
        <FindLayer find={find} services={services} shell={shell} />
      </div>
      <div {...{ [FOCUS_REGION_ATTRIBUTE]: "composer" }} {...stylex.attrs(styles.composer)}>
        <Show when={storageFull()}>
          <p role="status" {...stylex.attrs(styles.note)}>
            {storageFullComposerNote}
          </p>
        </Show>
        <SelectionOrComposer
          selection={selection}
          shell={shell}
          session={session}
          composer={
            <div {...sx(styles.composerInset, services.appearance.centeredChats.get() && styles.composerCentered)}>
              <ComposerView
                model={composer.model}
                spellcheck={services.preferences.spellCheck.get()}
                placeholder={placeholder()}
                {...(attachments ? { attachments } : {})}
                trailing={emojiSlot ? <ComposerEmojiControl slot={emojiSlot} /> : undefined}
              />
            </div>
          }
        />
      </div>
      <Show when={attachments}>
        <DropOverlay target={drop} />
      </Show>
    </div>
  )
}

/** "@" or "♥" with the unread count: a click goes to the oldest; a secondary click offers Mark All as Read. */
function ActivityButton(props: { activity: ChatActivity; kind: ActivityKind }) {
  const count = () => (props.kind === "mention" ? props.activity.mentions : props.activity.reactions).get()
  // A button lives for one kind of one chat's activity.
  const menu = createModel(
    () =>
      new LazyContextMenu({
        label: props.kind === "mention" ? "Mentions" : "Reactions",
        items: () => [{ type: "item", id: "readAll", label: "Mark All as Read", onSelect: () => props.activity.markAllRead(props.kind) }],
      }),
  )
  const what = () =>
    props.kind === "mention" ? (count() === 1 ? "unread mention" : "unread mentions") : count() === 1 ? "unread reaction" : "unread reactions"
  return (
    <Show when={count() > 0}>
      <div {...stylex.attrs(styles.activity)}>
        <IconButton
          label={`${count()} ${what()}`}
          icon={
            props.kind === "mention" ? (
              <span aria-hidden="true" {...stylex.attrs(styles.activityAt)}>
                @
              </span>
            ) : (
              <span aria-hidden="true" {...stylex.attrs(styles.activityHeart)}>
                ♥
              </span>
            )
          }
          size="large"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void props.activity.next(props.kind)}
          onContextMenu={(event) => {
            event.preventDefault()
            menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
          }}
          style={styles.activityButton}
        />
        <span aria-hidden="true" {...stylex.attrs(styles.activityBadge)}>
          <Badge tone="accent">{count() > 99 ? "99+" : String(count())}</Badge>
        </span>
        <LazyMenuContent menu={menu} />
      </div>
    </Show>
  )
}

/** While messages are selected, a bar with the count, Forward and Delete takes the composer's place. */
function SelectionOrComposer(props: {
  selection: MessageSelection
  shell: ShellModel
  session: ShellModel["session"]
  composer: JSX.Element
}) {
  // Tracks each selected row, so a message deleted or arriving while selected updates the count and the buttons.
  const targets = createMemo(() =>
    [...props.selection.selected.get()].flatMap((rowId) => {
      if (!props.session.client.store.row("message", rowId).get()) return []
      const target = props.session.actions.target(rowId)
      return target ? [target] : []
    }),
  )
  return (
    <Show when={props.selection.active.get()} fallback={props.composer}>
      <div role="toolbar" aria-label="Selected messages" {...stylex.attrs(styles.selectionBar)}>
        <Button variant="plain" onClick={() => props.selection.clear()}>
          Cancel
        </Button>
        <span aria-live="polite" {...stylex.attrs(styles.selectionCount)}>
          {targets().length === 1 ? "1 message selected" : `${targets().length} messages selected`}
        </span>
        <Button
          variant="destructive"
          disabled={!props.session.actions.canDeleteAll(targets())}
          onClick={() => props.shell.messageActions.deleteMany(targets(), () => props.selection.clear())}
        >
          Delete
        </Button>
        <Button
          variant="primary"
          disabled={targets().length === 0}
          onClick={() => props.shell.messageActions.startForward(targets(), () => props.selection.clear())}
        >
          Forward
        </Button>
      </div>
    </Show>
  )
}

/**
 * The composer's emoji button: the emoji feature's once its pickers' code and
 * services are there, before that a stand-in with the same name and box that
 * loads them and opens the picker when it can.
 */
function ComposerEmojiControl(props: { slot: ComposerEmojiSlot }) {
  const chunk = () => (props.slot.picker.get() ? props.slot.chunk.get() : undefined)
  return (
    <Show
      when={chunk()}
      keyed
      fallback={
        <IconButton
          label="Emoji"
          icon={<EmojiIcon />}
          // Keep the caret in the editor when pressed with a pointer.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.slot.request()}
          style={styles.emojiButton}
        />
      }
    >
      {(loaded) => (
        // The button's parts attach to one controller: keyed, so another picker is another button.
        <Show when={props.slot.picker.get()} keyed>
          {(picker) => <loaded.ComposerEmojiButton controller={picker} style={styles.emojiButton} />}
        </Show>
      )}
    </Show>
  )
}

/**
 * A reply thread's parent message, above its messages (Mac `ReplyThreadAnchor`):
 * the sender and one line of text; activating it goes to the message in its chat.
 * Nothing for other chats, or while the parent is not loaded.
 */
function ThreadAnchorBar(props: {
  store: ViewStore
  chatId: ChatID
  onOpen: (parentChatId: ChatID, messageId: MessageID) => void
}) {
  const parentOf = () => {
    const chat = props.store.row("chat", props.chatId).get() as ChatRow | undefined
    return chat?.parentChatId && chat.parentMessageId ? { chatId: chat.parentChatId, messageId: chat.parentMessageId } : undefined
  }
  const parent = () => {
    const ids = parentOf()
    return ids ? (props.store.row("message", receivedMessageRowId(ids.chatId, ids.messageId)).get() as MessageRow | undefined) : undefined
  }
  return (
    <Show when={parent()}>
      {(message) => {
        const sender = () => props.store.row("user", message().fromId).get() as UserRow | undefined
        const text = () => message().text.replace(/\s+/g, " ").trim() || (message().media ? "Attachment" : "Message")
        return (
          <button
            type="button"
            onClick={() => {
              const ids = parentOf()
              if (ids) props.onOpen(ids.chatId, ids.messageId)
            }}
            {...stylex.attrs(styles.anchor)}
          >
            <span aria-hidden="true" {...stylex.attrs(styles.anchorBar)} />
            <span {...stylex.attrs(styles.anchorLines)}>
              <span {...stylex.attrs(styles.anchorName)}>
                <bdi>{message().out ? "You" : sender() ? userDisplayName(sender()!) : "Message"}</bdi>
              </span>
              <span dir="auto" {...stylex.attrs(styles.anchorText)}>
                {text()}
              </span>
            </span>
          </button>
        )
      }}
    </Show>
  )
}

/**
 * The chat's pins (Mac `PinnedMessageHeaderView`): the shown pin's text; a
 * click goes to it and moves the bar to the next older pin (`pinned-bar.ts`);
 * a secondary click offers Go to Message, Unpin and Unpin All.
 */
class PinnedBarModel {
  readonly #state = signal<PinnedBarState>(emptyPinnedBar)
  readonly state: ReadSignal<PinnedBarState> = this.#state
  readonly #stop: () => void
  constructor(store: ViewStore, chatId: ChatID) {
    const row = store.row("chat", chatId)
    this.#stop = effect(() => {
      const ids = (row.get() as ChatRow | undefined)?.pinnedMessageIds ?? []
      untracked(() => this.#state.set(updatePinnedBar(this.#state.peek(), ids)))
    })
  }
  /** The pin to go to; the bar moves on to the next older one. */
  advance(): MessageID | undefined {
    const step = advancePinnedBar(this.#state.peek())
    this.#state.set(step.state)
    return step.target
  }
  dispose(): void {
    this.#stop()
  }
}

function PinnedBar(props: {
  store: ViewStore
  chatId: ChatID
  onOpen: (messageId: MessageID) => void
  unpin: (messageIds: readonly MessageID[]) => void
  ask: (request: ConfirmRequest) => void
}) {
  // One bar per chat view (keyed by the chat): `store` and `chatId` are fixed for its life.
  const model = createModel(() => new PinnedBarModel(props.store, props.chatId))
  const state = () => model.state.get()
  const message = () => {
    const shown = state().shown
    return props.store.row("message", shown ? receivedMessageRowId(props.chatId, shown) : "").get() as MessageRow | undefined
  }
  const menu = createModel(
    () =>
      new LazyContextMenu({
        label: "Pinned messages",
        items: () => {
          // `get`: the menu keeps its entries in a computed.
          const current = model.state.get()
          const id = current.shown
          const count = current.messageIds.length
          if (id === undefined) return []
          return [
            { type: "item", id: "go", label: "Go to Message", onSelect: () => props.onOpen(id) },
            { type: "item", id: "unpin", label: "Unpin", onSelect: () => props.unpin([id]) },
            ...(count > 1
              ? [
                  {
                    type: "item" as const,
                    id: "unpinAll",
                    label: `Unpin All ${count} Messages…`,
                    onSelect: () =>
                      props.ask({
                        title: `Unpin all ${count} messages?`,
                        description: "They will be unpinned for everyone in this chat.",
                        confirmLabel: "Unpin All",
                        run: () => props.unpin(current.messageIds),
                      }),
                  },
                ]
              : []),
          ]
        },
      }),
  )
  const count = () => state().messageIds.length
  const text = () => {
    const pinned = message()
    return pinned ? pinned.text.replace(/\s+/g, " ").trim() || (pinned.media ? "Attachment" : "Message") : "Pinned message"
  }
  return (
    <Show when={state().shown}>
      {(shown) => (
        <>
          <button
            type="button"
            {...(count() > 1 ? { "aria-description": `${state().messageIds.indexOf(shown()) + 1} of ${count()}` } : {})}
            onClick={() => {
              const target = model.advance()
              if (target !== undefined) props.onOpen(target)
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
            }}
            {...stylex.attrs(styles.anchor)}
          >
            <span aria-hidden="true" {...stylex.attrs(styles.anchorBar)} />
            <span {...stylex.attrs(styles.anchorLines)}>
              <span {...stylex.attrs(styles.anchorName)}>{pinnedBarTitle(state())}</span>
              <span dir="auto" {...stylex.attrs(styles.anchorText)}>
                {text()}
              </span>
            </span>
          </button>
          <LazyMenuContent menu={menu} />
        </>
      )}
    </Show>
  )
}

/** The find bar over the message area, once Mod+F loaded it for this chat. */
function FindLayer(props: { find: ChatFind; services: AppServices; shell: ShellModel }) {
  const sender = (fromId: UserID, out: boolean): FindSender => {
    if (out) return { name: "You" }
    const user = props.shell.session.client.store.peekRow(rowKey("user", fromId)) as UserRow | undefined
    if (!user) return { name: "Unknown" }
    return { name: userDisplayName(user), seed: userAvatarSeed(user), ...personPhoto(user) }
  }
  // Keyed on the bar's model and code: a new find model gets a new bar.
  return (
    <Show when={props.find.model.get()} keyed>
      {(model) => (
        <Show when={props.find.chunk.get()} keyed>
          {(chunk) => <chunk.FindBar model={model} platform={props.services.runtime.app.keyboard.platform} sender={sender} />}
        </Show>
      )}
    </Show>
  )
}

const styles = stylex.create({
  pane: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minBlockSize: 0,
    backgroundColor: color.windowBackground,
  },
  anchor: {
    display: "flex",
    alignItems: "stretch",
    gap: space.sm,
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderWidth: 0,
    borderBlockEndWidth: 1,
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
    backgroundColor: {
      default: color.windowBackground,
      ":hover": color.controlHover,
    },
    color: color.label,
    textAlign: "start",
    cursor: "pointer",
    fontFamily: font.familySystem,
  },
  anchorBar: {
    flexShrink: 0,
    inlineSize: 3,
    borderRadius: radius.pill,
    backgroundColor: color.accent,
  },
  anchorLines: {
    display: "flex",
    flexDirection: "column",
    minInlineSize: 0,
  },
  anchorName: {
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.accent,
  },
  anchorText: {
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  timeline: {
    // The find bar is an overlay positioned in the message area (find/README.md, "Overlay, not an inset").
    position: "relative",
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minBlockSize: 0,
    // Messages fade out under the title strip, which has no line of its own.
    "::before": {
      content: "''",
      position: "absolute",
      insetBlockStart: 0,
      insetInline: 0,
      zIndex: 1,
      blockSize: "12px",
      backgroundImage: `linear-gradient(${color.windowBackground}, transparent)`,
      pointerEvents: "none",
    },
  },
  rows: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minBlockSize: 0,
  },
  composer: {
    flexShrink: 0,
  },
  // Mac `GlassComposeLayout.sideControls`: its side buttons centered under the avatars, 14 pt off the window's edge.
  composerInset: {
    paddingInline: "15px",
    paddingBlockEnd: "14px",
  },
  // The messages' column (`CHAT_COLUMN_WIDTH` in TimelineView), insets included.
  composerCentered: {
    boxSizing: "border-box",
    inlineSize: "100%",
    maxInlineSize: "850px",
    marginInline: "auto",
  },
  activity: { position: "relative" },
  activityButton: {
    borderRadius: radius.pill,
    backgroundColor: { default: color.popoverBackground, ":hover": color.popoverBackground },
    boxShadow: shadow.control,
    backdropFilter: "blur(20px) saturate(1.6)",
  },
  activityAt: { fontSize: "16px", fontWeight: 600, color: color.accent, lineHeight: 1 },
  activityHeart: { fontSize: "15px", color: "light-dark(#ff2d55, #ff375f)", lineHeight: 1 },
  activityBadge: {
    position: "absolute",
    insetBlockStart: `calc(-1 * ${space.sm})`,
    insetInlineEnd: `calc(-1 * ${space.xs})`,
    pointerEvents: "none",
  },
  selectionBar: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    paddingInline: space.lg,
    paddingBlock: space.md,
    borderBlockStart: `1px solid ${color.separator}`,
  },
  selectionCount: {
    flexGrow: 1,
    textAlign: "center",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
  emojiButton: {
    flexShrink: 0,
    inlineSize: "28px",
    blockSize: "28px",
    marginBlock: "3px",
    borderRadius: radius.pill,
    color: color.secondaryLabel,
  },
  note: {
    margin: 0,
    paddingInline: space.xl,
    paddingBlockStart: space.sm,
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
})
