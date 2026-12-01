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
import { userAvatarSeed, userDisplayName, userShortName } from "@inline/chat-ui"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { browserClock, effect, signal, untracked, type ReadSignal, type ViewStore } from "@inline/reactive"
import { useElement, useModel, useSignal } from "@inline/reactive/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { Badge, Button, IconButton, LazyMenuContent } from "@inline/ui/react"
import { LazyContextMenu } from "@inline/ui"
import type { PaneId } from "@inline/view"
import { actionHandle, advancePinnedBar, emptyPinnedBar, pinnedBarTitle, updatePinnedBar, type PinnedBarState } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import type { ReactNode } from "react"
import { FOCUS_REGION_ATTRIBUTE } from "../../app/focus"
import { combinedSuggest } from "../../app/emoji-session"
import type { AppServices } from "../../app/services"
import type { ShellModel } from "../../app/shell-model"
import { storageFullComposerNote } from "../../app/status"
import { TitleStrip } from "../../app/TitleStrip"
import { DropOverlay } from "../composer/AttachmentStrip"
import { ComposerView } from "../composer/ComposerView"
import type { FindSender } from "../find/find-bar-controller"
import { MessageActionsController, MessageActionsRegion } from "../message"
import { createTimelineSurface, TimelineView } from "../timeline"
import { createComposeReporter } from "../typing/outgoing"
import { EmojiIcon } from "../../app/icons"
import { chatDropTarget } from "./chat-attachments"
import { createChatComposer } from "./chat-composer"
import { ComposerEmojiSlot } from "./composer-emoji"
import { ChatContent } from "./chat-content"
import { ChatFind } from "./chat-find"
import { ChatMentions } from "./chat-mentions"
import { ChatCommands } from "./chat-commands"
import { LazyThreadLinks } from "./thread-links-lazy"
import { ChatTranslation } from "./chat-translation"
import { sharedLanguageCheck, targetLanguage } from "./translation-language"
import { MessageSelection } from "./message-selection"
import type { ConfirmRequest } from "./message-actions"
import { ChatActivity, type ActivityKind } from "./chat-activity"
import { ChatPaneModel, paneDestination, type OpenChat } from "./chat-pane-model"
import { ChatHeader, PeerLocalTime } from "./ChatHeader"
import { ChatToolbar } from "./ChatToolbar"
import { createRenderItem } from "./ChatMessages"

export type ChatPaneProps = {
  readonly services: AppServices
  readonly shell: ShellModel
  readonly paneId: PaneId
  /** Controls at the leading edge of the title strip. */
  readonly leading?: ReactNode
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
  const { services, shell, paneId } = props
  const pane = useModel(() => {
    const { metrics, unsavedWork } = services.runtime
    const model = new ChatPaneModel({
      session: shell.session,
      timeZone: services.timeZone,
      clock: services.timelineClock,
      frames: services.frames,
      hooks: {
        onSwitch: () => metrics.chatSwitchStarted(),
        onRowsShown: () => {
          metrics.markAfterPaint("chatRows")
          metrics.chatSwitchPainted()
        },
        trackSend: (work) => void unsavedWork.track(work),
        onStage: (stage, chatId) => metrics.stage(stage, { chatId }),
        onChat: (chat) => {
          if (chat) services.runtime.openChats.set(paneId, chat)
          else services.runtime.openChats.delete(paneId)
        },
      },
    })
    model.follow(paneDestination(shell.session.workspace, paneId))
    return model
  }, [shell, paneId])
  const content = useModel(() => {
    const session = shell.session
    return new ChatContent({
      chunk: services.views.content,
      peekRow: (key) => session.client.store.peekRow(key),
      userId: session.userId,
      currentChatId: () => pane.current.peek()?.chatId,
      open: (destination, intent) => void session.workspace.open(destination, intent ? { intent } : {}),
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
              void shell.mediaViewer?.open({ input, sources, rows: () => windowRows(pane.current.peek()) }),
          }
        : {}),
    })
  }, [shell, pane])
  const chat = useSignal(pane.current)
  if (!chat) return <TitleStrip leading={props.leading} />
  return <ChatView key={chat.chatId} chat={chat} content={content} {...props} />
}

function ChatView(props: ChatPaneProps & { chat: OpenChat; content: ChatContent }) {
  const { chat, services, shell, paneId, content } = props
  const session = shell.session
  const surface = useModel(
    () =>
      createTimelineSurface({
        controller: chat.timeline,
        window: chat.timelineWindow,
        clock: services.timelineClock,
        frames: services.frames,
      }),
    [chat],
  )
  useModel(() => ({ dispose: shell.registerTimeline(paneId, () => surface.focus()) }), [shell, paneId, surface])
  const mentions = useModel(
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
    [chat],
  )
  const attachments = useModel(() => shell.attachments?.forChat(chat.chatId), [chat])
  const commands = useModel(() => new ChatCommands(session, chat.chatId), [chat])
  const threadLinks = useModel(() => new LazyThreadLinks({ client: session.client, chatId: chat.chatId }), [chat])
  const translation = useModel(
    () =>
      new ChatTranslation({
        session,
        chatId: chat.chatId,
        dialog: session.dialogFor(chat.chatId),
        rowKeys: chat.model.rowKeys,
        row: (key) => chat.model.row(key),
        language: () => targetLanguage(typeof navigator === "undefined" ? [] : navigator.languages),
        differs: sharedLanguageCheck(),
      }),
    [chat],
  )
  const composer = useModel(() => {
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
        },
        ...(attachments && shell.attachments ? { attachments: { model: attachments, session: shell.attachments } } : {}),
      })
  }, [chat, surface, mentions, attachments, commands, threadLinks])
  // The emoji button beside send: a stand-in of the same size until the pickers' code is here.
  const emojiSlot = useModel(() => {
    const emoji = shell.emoji
    if (!emoji) return undefined
    return new ComposerEmojiSlot({
      emoji,
      insert: (value) => {
        composer.model.composer.insertText(value)
        composer.model.focus()
      },
    })
  }, [shell, composer])
  const find = useModel(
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
      }),
    [chat, surface, composer],
  )
  useModel(() => ({ dispose: shell.registerFind(paneId, find, () => surface.element()) }), [shell, paneId, find, surface])
  // Select in a message's menu: several messages to forward or delete (Mac `MessageSelectionCoordinator`).
  const selection = useModel(() => {
    const model = new MessageSelection({
      selectable: (rowId) => {
        const row = session.client.store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
        return !!row && row.messageId !== undefined && row.state === "sent" && row.service === undefined
      },
      paint: { background: `color-mix(in srgb, ${color.accent} 12%, transparent)`, edge: color.accent },
    })
    const detach = shell.messageActions.registerSelection(chat.chatId, model)
    return Object.assign(model, { dispose: () => detach() })
  }, [chat])
  // Unread mentions and reactions: "@" and "♥" above jump-to-latest (Mac `ActivityJumpButton`).
  const activity = useModel(
    () =>
      new ChatActivity({
        chatId: chat.chatId,
        dialog: session.dialogFor(chat.chatId),
        client: session.client,
        intents: session.intents,
        jumpTo: (messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
        attentive: () => document.visibilityState === "visible" && document.hasFocus(),
      }),
    [chat],
  )
  // Files dragged over the pane go to this chat's attachments, also while editing (the Mac's rule).
  const drop = useModel(() => chatDropTarget(attachments), [attachments])
  const dropRef = useElement(drop)
  // The message area: the media layer's visibility hints watch the timeline's scroll container (set by
  // the time this ref runs), and the toasts sit in its inline-end, block-end corner, above the composer.
  const messageArea = useModel(
    () => (element: HTMLElement) => {
      const detachScroller = content.scroller(surface.element() ?? element)
      const detachToasts = shell.toasts.container.attach(element)
      const detachSelection = selection.attach(element)
      const detachActivity = activity.watch(element)
      return () => {
        detachActivity()
        detachSelection()
        detachScroller()
        if (typeof detachToasts === "function") detachToasts()
      }
    },
    [content, surface, shell, selection, activity],
  )
  const messageAreaRef = useElement(messageArea)
  // Hover quick actions and the context menu of this chat's rows; keyboard focus on a row
  // is the target of the message commands (Mod+E, Mod+Backspace, ...).
  const rowActions = useModel(() => {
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
  }, [chat])
  const spellcheck = useSignal(services.preferences.spellCheck)
  const isDM = useSignal(chat.header).isDirect
  const peerUserId = useSignal(chat.header).peerUserId
  const localTime = useModel(
    () => new PeerLocalTime(session.client.store.row("user", peerUserId ?? "") as ReadSignal<UserRow | undefined>, services.timeZone),
    [peerUserId],
  )
  const renderItem = useModel(
    () =>
      createRenderItem({
        store: session.client.store,
        timeZone: services.timeZone,
        isDM,
        parseAppLink: services.parseAppLink,
        openDestination: (destination) => session.workspace.open(destination),
        content,
        onReplyClick: (_rowId, messageId) => chat.timeline.jumpToMessage(messageId, { highlight: true }),
        onReactionClick: (rowId, reaction) => shell.messageActions.toggleReaction(rowId, reaction.emoji),
        actions: rowActions.controller,
        highlightRangesFor: (rowId) => find.highlights.rangesFor(rowId),
        // Reaction chips: "thumbs up, 3, including you" once the emoji table is here; "You" in tooltips.
        emojiEngine: shell.emojiEngine,
        viewerId: session.userId,
        messageRow: (messageId) => chat.model.messageRow(messageId),
        translation,
      }),
    [chat, isDM, content, rowActions, find, translation],
  )
  const surfaceState = useSignal(shell.surface)
  const storageFull = surfaceState.kind === "banner" && surfaceState.banner === "storageFull"
  return (
    <div ref={dropRef} {...stylex.props(styles.pane)}>
      <TitleStrip
        leading={props.leading}
        trailing={
          <ChatToolbar
            session={session}
            chatId={chat.chatId}
            isDirect={isDM}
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
          localTime={localTime.text}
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
      <div ref={messageAreaRef} {...{ [FOCUS_REGION_ATTRIBUTE]: "timeline" }} {...stylex.props(styles.timeline)}>
        <MessageActionsRegion controller={rowActions.controller} style={styles.rows}>
          <TimelineView
            surface={surface}
            renderItem={renderItem}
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
      <div {...{ [FOCUS_REGION_ATTRIBUTE]: "composer" }} {...stylex.props(styles.composer)}>
        {storageFull && (
          <p role="status" {...stylex.props(styles.note)}>
            {storageFullComposerNote}
          </p>
        )}
        <SelectionOrComposer
          selection={selection}
          shell={shell}
          session={session}
          composer={
            <ComposerView
              model={composer.model}
              spellcheck={spellcheck}
              {...(attachments ? { attachments } : {})}
              {...(emojiSlot ? { trailing: <ComposerEmojiControl slot={emojiSlot} /> } : {})}
            />
          }
        />
      </div>
      {attachments && <DropOverlay target={drop} />}
    </div>
  )
}

/** "@" or "♥" with the unread count: a click goes to the oldest; a secondary click offers Mark All as Read. */
function ActivityButton(props: { activity: ChatActivity; kind: ActivityKind }) {
  const { activity, kind } = props
  const count = useSignal(kind === "mention" ? activity.mentions : activity.reactions)
  const menu = useModel(
    () =>
      new LazyContextMenu({
        label: kind === "mention" ? "Mentions" : "Reactions",
        items: () => [{ type: "item", id: "readAll", label: "Mark All as Read", onSelect: () => activity.markAllRead(kind) }],
      }),
    [activity, kind],
  )
  if (count === 0) return null
  const what = kind === "mention" ? (count === 1 ? "unread mention" : "unread mentions") : count === 1 ? "unread reaction" : "unread reactions"
  return (
    <div {...stylex.props(styles.activity)}>
      <IconButton
        label={`${count} ${what}`}
        icon={
          kind === "mention" ? (
            <span aria-hidden="true" {...stylex.props(styles.activityAt)}>
              @
            </span>
          ) : (
            <span aria-hidden="true" {...stylex.props(styles.activityHeart)}>
              ♥
            </span>
          )
        }
        size="large"
        tabIndex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void activity.next(kind)}
        onContextMenu={(event) => {
          event.preventDefault()
          menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
        }}
        style={styles.activityButton}
      />
      <span aria-hidden="true" {...stylex.props(styles.activityBadge)}>
        <Badge tone="accent">{count > 99 ? "99+" : String(count)}</Badge>
      </span>
      <LazyMenuContent menu={menu} />
    </div>
  )
}

/** While messages are selected, a bar with the count, Forward and Delete takes the composer's place. */
function SelectionOrComposer(props: {
  selection: MessageSelection
  shell: ShellModel
  session: ShellModel["session"]
  composer: ReactNode
}) {
  const active = useSignal(props.selection.active)
  const selected = useSignal(props.selection.selected)
  if (!active) return <>{props.composer}</>
  const { session, shell, selection } = props
  const targets = [...selected].flatMap((rowId) => {
    const target = session.actions.target(rowId)
    return target ? [target] : []
  })
  const count = targets.length
  const canDelete = session.actions.canDeleteAll(targets)
  return (
    <div role="toolbar" aria-label="Selected messages" {...stylex.props(styles.selectionBar)}>
      <Button variant="plain" onClick={() => selection.clear()}>
        Cancel
      </Button>
      <span aria-live="polite" {...stylex.props(styles.selectionCount)}>
        {count === 1 ? "1 message selected" : `${count} messages selected`}
      </span>
      <Button variant="destructive" disabled={!canDelete} onClick={() => shell.messageActions.deleteMany(targets, () => selection.clear())}>
        Delete
      </Button>
      <Button variant="primary" disabled={count === 0} onClick={() => shell.messageActions.startForward(targets, () => selection.clear())}>
        Forward
      </Button>
    </div>
  )
}

/**
 * The composer's emoji button: the emoji feature's once its pickers' code and
 * services are there, before that a stand-in with the same name and box that
 * loads them and opens the picker when it can.
 */
function ComposerEmojiControl(props: { slot: ComposerEmojiSlot }) {
  const picker = useSignal(props.slot.picker)
  const chunk = useSignal(props.slot.chunk)
  if (picker && chunk) return <chunk.ComposerEmojiButton controller={picker} style={styles.emojiButton} />
  return (
    <IconButton
      label="Emoji"
      icon={<EmojiIcon />}
      // Keep the caret in the editor when pressed with a pointer.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => props.slot.request()}
      style={styles.emojiButton}
    />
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
  const chat = useSignal(props.store.row("chat", props.chatId)) as ChatRow | undefined
  const parentChatId = chat?.parentChatId
  const parentMessageId = chat?.parentMessageId
  const parent = useSignal(
    props.store.row("message", parentChatId && parentMessageId ? receivedMessageRowId(parentChatId, parentMessageId) : ""),
  ) as MessageRow | undefined
  const sender = useSignal(props.store.row("user", parent?.fromId ?? "")) as UserRow | undefined
  if (!parentChatId || !parentMessageId || !parent) return null
  const text = parent.text.replace(/\s+/g, " ").trim() || (parent.media ? "Attachment" : "Message")
  return (
    <button type="button" onClick={() => props.onOpen(parentChatId, parentMessageId)} {...stylex.props(styles.anchor)}>
      <span aria-hidden="true" {...stylex.props(styles.anchorBar)} />
      <span {...stylex.props(styles.anchorLines)}>
        <span {...stylex.props(styles.anchorName)}>
          <bdi>{parent.out ? "You" : sender ? userDisplayName(sender) : "Message"}</bdi>
        </span>
        <span dir="auto" {...stylex.props(styles.anchorText)}>
          {text}
        </span>
      </span>
    </button>
  )
}

/**
 * The newest pinned message (Mac `PinnedMessageHeaderView`, without the
 * segments): one line; activating it jumps to the message. Nothing while the
 * chat has no pins or the message is not loaded.
 */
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
  const model = useModel(() => new PinnedBarModel(props.store, props.chatId), [props.store, props.chatId])
  const state = useSignal(model.state)
  const shown = state.shown
  const message = useSignal(props.store.row("message", shown ? receivedMessageRowId(props.chatId, shown) : "")) as MessageRow | undefined
  const menu = useModel(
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
    [model],
  )
  if (!shown) return null
  const count = state.messageIds.length
  const index = state.messageIds.indexOf(shown)
  const text = message ? message.text.replace(/\s+/g, " ").trim() || (message.media ? "Attachment" : "Message") : "Pinned message"
  return (
    <>
      <button
        type="button"
        {...(count > 1 ? { "aria-description": `${index + 1} of ${count}` } : {})}
        onClick={() => {
          const target = model.advance()
          if (target !== undefined) props.onOpen(target)
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          menu.openAt({ x: event.clientX, y: event.clientY, width: 0, height: 0 }, { keyboard: false, returnFocus: event.currentTarget })
        }}
        {...stylex.props(styles.anchor)}
      >
        <span aria-hidden="true" {...stylex.props(styles.anchorBar)} />
        <span {...stylex.props(styles.anchorLines)}>
          <span {...stylex.props(styles.anchorName)}>{pinnedBarTitle(state)}</span>
          <span dir="auto" {...stylex.props(styles.anchorText)}>
            {text}
          </span>
        </span>
      </button>
      <LazyMenuContent menu={menu} />
    </>
  )
}

/** The find bar over the message area, once Mod+F loaded it for this chat. */
function FindLayer(props: { find: ChatFind; services: AppServices; shell: ShellModel }) {
  const model = useSignal(props.find.model)
  const chunk = useSignal(props.find.chunk)
  const sender = useModel(() => {
    const store = props.shell.session.client.store
    return (fromId: UserID, out: boolean): FindSender => {
      if (out) return { name: "You" }
      const user = store.peekRow(rowKey("user", fromId)) as UserRow | undefined
      if (!user) return { name: "Unknown" }
      return { name: userDisplayName(user), seed: userAvatarSeed(user), ...(user.photoUrl ? { photoUrl: user.photoUrl } : {}) }
    }
  }, [props.shell])
  if (!model || !chunk) return null
  return <chunk.FindBar model={model} platform={props.services.runtime.app.keyboard.platform} sender={sender} />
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
