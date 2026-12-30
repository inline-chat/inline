/**
 * The chat pane: the title strip with the chat header, the message list
 * (`TimelineView` over the chat's timeline controller, rows from the message
 * views) and the composer (`ComposerView` over a composer model fed by the
 * chat). One `ChatPaneModel` per pane follows the pane's destination; a
 * switch to another chat swaps the chat inside the same pane. The pane's
 * message content (`ChatContent`) lives as long as the pane.
 *
 * Per chat shown (all disposed on a switch): find in chat (`ChatFind`, the
 * bar over the message area), `@` suggestions (`ChatMentions`), this user's
 * typing (`createComposeReporter`, inside the composer) and the drop target
 * over the pane. The chat's attachments are the session's.
 */

import { receivedMessageRowId, rowKey, type ChatRow, type MessageRow, type MessageRowId, type UserRow } from "@inline/core-protocol"
import { messagePreview, personPhoto, userAvatarSeed, userDisplayName, userShortName } from "@inline/chat-ui"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { browserClock, computed, effect, signal, untracked, type ReadSignal, type ViewStore } from "@inline/reactive"
import { attach, createDerivedModel, createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import { MenuContent, sx } from "@inline/ui/solid"
import { ContextMenuController } from "@inline/ui"
import { navigationCommandIds, type PaneId } from "@inline/view"
import {
  AccountSettings,
  actionHandle,
  advancePinnedBar,
  emptyPinnedBar,
  messageRowActions,
  pinnedBarTitle,
  updatePinnedBar,
  type PinnedBarState,
} from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { createMemo, Show, untrack } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "../../app/focus"
import { openPerson } from "../../app/open-person"
import type { AppServices } from "../../app/services"
import type { ShellModel } from "../../app/shell-model"
import { storageFullComposerNote } from "../../app/status"
import { TitleStrip } from "../../app/TitleStrip"
import { DropOverlay } from "../composer/AttachButton"
import { DropTarget } from "../composer/drop-target"
import { ComposerView } from "../composer/ComposerView"
import { composerSize } from "../composer/composer.stylex"
import { ComposerEmojiPicker } from "../emoji/composer-picker"
import { ComposerEmojiButton } from "../emoji/ComposerEmojiButton"
import { FindBar } from "../find/FindBar"
import type { FindSender } from "../find/find-bar-controller"
import { ackEntries, DayPill, MessageActionsController, MessageActionsRegion, reactorEntries } from "../message"
import { createTimelineSurface, TimelineView } from "../timeline"
import { createComposeReporter } from "../typing/outgoing"
import { type ContentEnv, MessageThumbnail } from "../content"
import { pauseVoice } from "../content/voice-playback"
import { ActivityButtons } from "./ActivityButtons"
import { AgentChanges, AgentControls } from "./agent-controls"
import { AgentControlsRow } from "./AgentControls"
import { AgentRunButton } from "./AgentRunButton"
import { createChatComposer } from "./chat-composer"
import { BotNoAccess, botNoAccessNotice } from "./BotNoAccess"
import { ChatContent } from "./chat-content"
import { ChatFind } from "./chat-find"
import { ChatMentions } from "./chat-mentions"
import { ChatCommands } from "./chat-commands"
import { pinnedEntries } from "./chat-menus"
import { ChatTranslation } from "./chat-translation"
import { LinkPreviewMenu } from "./link-preview-menu"
import type { ConfirmRequest } from "./message-actions"
import { reactionTarget } from "./message-layers"
import { attachMessageReader } from "./message-reader"
import type { MessageSelection } from "./message-selection"
import { ChatPaneModel, paneDestination, type OpenChat } from "./chat-pane-model"
import { ChatHeader } from "./ChatHeader"
import { PeerLocalTime } from "./peer-local-time"
import { ChatToolbar } from "./ChatToolbar"
import { createDayLabels, createRenderItem, messageNotes, reactionTimes } from "./ChatMessages"
import { NoAccess } from "./NoAccess"
import { attachSelection, SelectionBar } from "./SelectionBar"
import { SuggestedMessage } from "./SuggestedMessage"
import { ThreadLinks } from "./thread-links"
import { sharedLanguageCheck, targetLanguage } from "./translation-language"

export type ChatPaneProps = {
  readonly services: AppServices
  readonly shell: ShellModel
  readonly paneId: PaneId
  /** Controls at the leading edge of the title strip. */
  readonly leading?: JSX.Element
  /** Controls at its trailing edge, after the chat's own. */
  readonly trailing?: JSX.Element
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
  const pane = createModel(() => {
    const { metrics } = services.runtime
    const model = new ChatPaneModel({
      session: shell.session,
      // The sidebar's status line has it while the sidebar shows.
      connection: computed(() => (shell.sidebarCollapsed.get() ? shell.session.connection.get() : undefined)),
      timeZone: services.timeZone,
      clock: services.timelineClock,
      frames: services.frames,
      entry: () => shell.session.workspace.currentEntry(paneId),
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
        // The words of the iOS app, whose lists say it too.
        onMessageGone: () => void shell.toasts.show({ id: "message-gone", title: "Message unavailable", tone: "neutral", duration: 3000 }),
        onReplaced: (from, to) => shell.attachments?.move(from, to),
      },
    })
    model.follow(paneDestination(shell.session.workspace, paneId))
    model.jumpOnReopen(shell.session.workspace, paneId)
    model.followReplaced(shell.session.workspace, paneId, () => shell.session.registry.run(navigationCommandIds.back))
    return model
  })
  const content = createModel(() => {
    const session = shell.session
    return new ChatContent({
      peekRow: (key) => session.client.store.peekRow(key),
      userId: session.userId,
      currentChatId: () => pane.current.peek()?.chatId,
      open: (destination, intent) => void session.workspace.open(destination, intent ? { intent } : {}),
      openPerson: (userId) => void openPerson(session, userId),
      threadsInSidePane: () => services.preferences.replyThreadsInSidePane.peek(),
      parseAppLink: services.parseAppLink,
      openExternal: services.openExternal,
      copyText: (text, html) => void services.copyText(text, html),
      compose: (text) => void shell.composeInPane(paneId, text),
      mediaSources: shell.mediaSources,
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
      downloads: shell.downloads,
      forms: shell.forms,
      playback: shell.playback,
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
    <Show when={pane.current.get()} keyed fallback={<TitleStrip leading={props.leading} trailing={props.trailing} />}>
      {(chat) => (
        <Show
          when={chat.model.window.get().noAccess}
          fallback={<ChatView services={services} shell={shell} paneId={paneId} leading={props.leading} trailing={props.trailing} chat={chat} content={content} />}
        >
          <NoAccess chat={chat.model} leading={props.leading} trailing={props.trailing} />
        </Show>
      )}
    </Show>
  )
}

function ChatView(props: ChatPaneProps & { chat: OpenChat; content: ChatContent }) {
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
        people: shell.mentionPeople,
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
        // Rule 14: add whom a send or an edit mentioned (at once with Undo, or after asking).
        addParticipants: ({ userIds, groupIds }) =>
          actionHandle(session.client.intent({ kind: "addChatParticipants", chatId: chat.chatId, userIds: [...userIds], ...(groupIds.length > 0 ? { groupIds: [...groupIds] } : {}) }), "add them to this thread", {
            store: session.client.store,
            tracker: session.intents,
          }),
        removeParticipant: (who) =>
          actionHandle(session.client.intent({ kind: "removeChatParticipant", chatId: chat.chatId, ...who }), "remove them from this thread", {
            store: session.client.store,
            tracker: session.intents,
          }),
        ask: (request) => shell.messageActions.ask(request),
      }),
  )
  // The session's, not the pane's: not a model of this view.
  const attachments = shell.attachments.forChat(chat.chatId)
  const commands = createModel(() => new ChatCommands(session, chat.chatId))
  const threadLinks = createModel(() => new ThreadLinks({ client: session.client, chatId: chat.chatId }))
  const translation = createModel(
    () =>
      new ChatTranslation({
        session,
        chatId: chat.chatId,
        dialog: session.dialogFor(chat.chatId),
        rowKeys: chat.model.rowKeys,
        row: (key) => chat.model.row(key),
        language: () => targetLanguage(navigator.languages),
        differs: sharedLanguageCheck(),
      }),
  )
  const composer = createModel(() =>
    createChatComposer({
      chat,
      paneId,
      safeUrl: services.safeUrl,
      shell,
      unsaved: services.runtime.unsavedWork,
      focusTimeline: () => void surface.focus(),
      pageTimeline: (direction) => chat.timeline.scrollPage(direction),
      sendKey: services.preferences.sendKey,
      actions: shell.messageActions,
      peekRow: (key) => session.client.store.peekRow(key),
      commandHint: commands.hint,
      // One `suggest` for every list: `@` people, `:` emoji, `/` bot commands and `[[` threads.
      suggest: (trigger) => {
        switch (trigger.kind) {
          case "mention":
            return mentions.suggest(trigger)
          case "emoji":
            return shell.emoji.suggest(trigger)
          case "command":
            return commands.suggest(trigger)
          default:
            return threadLinks.suggest(trigger)
        }
      },
      onAccepted: (request) => void mentions.afterSend(request.entities, request.before, request.text),
      reporter: createComposeReporter({ chatId: chat.chatId, clock: browserClock(), client: session.client }),
      // Voice messages; the row joins the window's end while it shows the latest messages.
      voice: {
        client: session.client,
        userId: session.userId,
        placeRow: (row) => (chat.model.window.peek().atLatest ? { row, appendTo: [chat.model.windowSub] } : { row }),
        onStart: pauseVoice,
      },
      attachments: { model: attachments, session: shell.attachments },
    }),
  )
  const agentChanges = new AgentChanges({
    session,
    toast: (toast) => void shell.toasts.show({ duration: 5000, ...toast }),
    openExternal: services.openExternal,
  })
  const agentControls = createModel(
    () =>
      new AgentControls({
        session,
        chat: chat.model,
        composer: composer.model.composer,
        changes: agentChanges,
        hidden: computed(() => !services.preferences.agentControls.get()),
        hide: () => services.preferences.set("agentControls", false),
      }),
  )
  const emojiPicker = createModel(
    () =>
      new ComposerEmojiPicker({
        services: shell.emoji.services,
        onInsert: (value) => {
          composer.model.composer.insertText(value)
          composer.model.focus()
        },
      }),
  )
  const find = createModel(
    () =>
      new ChatFind({
        chatId: chat.chatId,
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
  )
  createModel(() => ({ dispose: shell.registerFind(paneId, find, () => surface.element()) }))
  // A bot the viewer may not message has a notice instead of the composer, whose draft and files stay.
  const userRow = (userId: UserID) => session.client.store.row("user", userId).get() as UserRow | undefined
  const noAccess = () => {
    const { peerUserId } = chat.header.get()
    return peerUserId === undefined ? undefined : botNoAccessNotice(userRow(peerUserId), userRow)
  }
  // Selecting messages (Select in a message's menu), over the message area below.
  const selecting = signal<MessageSelection | undefined>(undefined)
  // Files dragged over the pane go to this chat's attachments, also while editing (the Mac's rule).
  const drop = createModel(() => new DropTarget({ onFiles: (files) => attachments.add(files), takes: () => untracked(noAccess) === undefined }))
  // The message area: the media layer's visibility hints watch the timeline's scroll container, and the
  // toasts sit in its inline-end, block-end corner, above the composer. Parts attach parent first, so
  // the scroll container may not be attached yet: it is in the subtree (and in the document) by now.
  const messageArea = (element: HTMLElement) => {
    const scroller = surface.element() ?? element.querySelector<HTMLElement>("[data-timeline-scroller]") ?? element
    const detachScroller = content.scroller(scroller)
    const detachToasts = shell.toasts.container.attach(element)
    // Selecting messages, keys that move between them, and new ones said to a screen reader.
    const { selection, detach: detachSelection } = attachSelection(element, shell, chat.model, paneId, rowActions.controller)
    const detachReader = attachMessageReader(element, scroller, {
      surface,
      chat: chat.model,
      store: session.client.store,
      timeZone: services.timeZone,
      clock: services.timelineClock,
      actions: rowActions.controller,
      selection,
      translation,
      emojiEngine: shell.emojiEngine,
      viewerId: session.userId,
      focusComposer: () => composer.model.focus(),
    })
    selecting.set(selection)
    return () => {
      detachReader()
      detachSelection()
      detachScroller()
      if (typeof detachToasts === "function") detachToasts()
    }
  }
  const copyNoted = (text: string, what: string) =>
    void services.copyText(text).then((copied) => {
      if (copied) void shell.toasts.show({ duration: 3000, title: what })
    })
  // Hover quick actions and the context menu of this chat's rows; keyboard focus on a row
  // is the target of the message commands (Mod+E, Mod+Backspace, ...).
  const rowActions = createModel(() => {
    const actions = session.actions
    const { store } = session.client
    const messageRow = (rowId: MessageRowId) => store.row("message", rowId).get() as MessageRow | undefined
    // The menu on a chip or the pill: a click on somebody opens who they are.
    const people = {
      viewerId: session.userId,
      nameOf: (userId: UserID) => {
        const user = store.row("user", userId).get() as UserRow | undefined
        return user && userDisplayName(user)
      },
      open: (userId: UserID) => void session.workspace.open({ kind: "user", userId }),
    }
    const when = reactionTimes(services.timeZone)
    const previewMenu = new LinkPreviewMenu({
      session,
      openExternal: services.openExternal,
      copy: copyNoted,
      openMedia: (input) => content.env.handlers.onOpenMedia?.(input),
    })
    const notes = messageNotes(services.timeZone)
    const settings = new AccountSettings(session)
    const controller = new MessageActionsController({
      actionsFor: (rowId) => messageRowActions(actions, rowId),
      quickReactions: {
        services: shell.emoji.services,
        describe: (rowId) => reactionTarget(actions.target(rowId)),
        choose: (rowId, emoji) => shell.messageActions.toggleReaction(rowId, emoji),
        more: (rowId) => shell.messageActions.openFullPicker(rowId),
      },
      swipeToReply: () => settings.swipeToReply.peek(),
      notes: (rowId) => notes(messageRow(rowId)),
      reactionEntries: (rowId, emoji) => reactorEntries(messageRow(rowId)?.reactions?.find((reaction) => reaction.emoji === emoji), { ...people, when }),
      ackEntries: (rowId) => ackEntries(messageRow(rowId)?.acks, people),
      previewEntries: (rowId, key) => previewMenu.entries(rowId, key),
      onPreviewNear: (rowId) => previewMenu.followRole(rowId),
      onEmojiClick: (rowId, emoji) => {
        if (shell.messageActions.addReaction(rowId, emoji)) shell.emoji.services.usage.recordReaction(emoji)
      },
    })
    const stopFocus = effect(() => {
      const rowId = controller.focusedRowId.get()
      untracked(() => actions.setFocused(rowId ?? undefined))
    })
    // The reaction picker points at this list's rows and keeps its row active while open.
    const detachAnchors = shell.messageActions.registerPickerAnchors(chat.chatId, controller, paneId)
    return {
      controller,
      dispose: () => {
        detachAnchors()
        stopFocus()
        controller.dispose()
        settings.dispose()
        previewMenu.dispose()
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
      openPerson: (userId) => void openPerson(session, userId),
      content: content.env,
      onReplyClick: (rowId, messageId) => {
        const from = (session.client.store.peekRow(rowKey("message", rowId)) as MessageRow | undefined)?.messageId
        chat.timeline.jumpToMessage(messageId, { highlight: true, ...(from ? { from } : {}) })
      },
      onReactionClick: (rowId, reaction) => shell.messageActions.toggleReaction(rowId, reaction.emoji),
      onAckClick: (rowId) => shell.messageActions.toggleAck(rowId),
      actions: rowActions.controller,
      highlightRangesFor: (rowId) => find.highlights.rangesFor(rowId),
      // Reaction chips: "thumbs up, 3, including you" once the emoji table is here; "You" in tooltips.
      emojiEngine: shell.emojiEngine,
      viewerId: session.userId,
      messageRow: (messageId) => chat.model.messageRow(messageId),
      translation,
    }),
  )
  // "Message Dena" in a direct chat and "Reply" in a reply thread, as on the Mac.
  const placeholder = () => {
    if (chat.model.chat.get()?.parentMessageId !== undefined) return "Reply"
    const peer = isDM() ? (session.client.store.row("user", peerUserId() ?? "").get() as UserRow | undefined) : undefined
    return peer?.firstName ? `Message ${peer.firstName}` : "Message"
  }
  const dayLabel = createDayLabels(services.timeZone)
  const storageFull = () => {
    const surfaceState = shell.surface.get()
    return surfaceState.kind === "banner" && surfaceState.banner === "storageFull"
  }
  const openMessage = (chatId: ChatID, messageId: MessageID) =>
    void session.workspace.openInPane(paneId, { kind: "message", chatId, messageId })
  return (
    <div ref={attach(drop)} {...stylex.attrs(styles.pane)}>
      <TitleStrip
        leading={props.leading}
        trailing={
          <>
            <ChatToolbar
              session={session}
              chat={chat.model}
              isDirect={isDM()}
              agentChanges={agentChanges}
              agentControls={services.preferences.agentControls}
              showAgentControls={(shown) => services.preferences.set("agentControls", shown)}
              onOpenPeople={() => void session.workspace.openInPane(paneId, { kind: "chatInfo", chatId: chat.chatId })}
              copy={copyNoted}
              copyLater={(text) => services.copyText(text)}
              toast={(toast) => void shell.toasts.show({ duration: 3000, ...toast })}
              ask={(request) => shell.messageActions.ask(request)}
              translation={translation}
            />
            {props.trailing}
          </>
        }
      >
        <ChatHeader
          chat={chat}
          localTime={localTime().text}
          onOpenInfo={() => void session.workspace.openInPane(paneId, { kind: "chatInfo", chatId: chat.chatId })}
          onOpenSpace={(spaceId) => void session.workspace.openInPane(paneId, { kind: "space", spaceId, page: "members" })}
          onOpenParent={openMessage}
          onOpenMessage={(messageId) => openMessage(chat.chatId, messageId)}
        />
      </TitleStrip>
      <ThreadAnchorBar
        store={session.client.store}
        env={content.env}
        chatId={chat.chatId}
        onOpen={openMessage}
      />
      <PinnedBar
        store={session.client.store}
        env={content.env}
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
            floating={<ActivityButtons session={session} chat={chat} />}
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
        {/* While messages are selected, a bar with the count, Forward and Delete takes the composer's place. */}
        <Show
          when={selecting.get()?.active.get() ? selecting.get() : undefined}
          keyed
          fallback={
            <div {...sx(styles.composerInset, services.appearance.centeredChats.get() && styles.composerCentered)}>
              <Show
                when={noAccess()}
                fallback={
                  <ComposerView
                    model={composer.model}
                    spellcheck={services.preferences.spellCheck.get()}
                    placeholder={placeholder()}
                    attachments={attachments}
                    thumbnail={(message) => <MessageThumbnail message={message()} env={content.env} />}
                    trailing={<ComposerEmojiButton controller={emojiPicker} style={styles.emojiButton} />}
                    suggestion={<SuggestedMessage session={session} chatId={chat.chatId} model={composer.model} />}
                    below={<AgentControlsRow controls={agentControls} session={session} focusComposer={() => composer.model.focus()} />}
                    beside={
                      <AgentRunButton
                        session={session}
                        chat={chat.model}
                        composer={composer.model.composer}
                        focusComposer={() => composer.model.focus()}
                        toast={(toast) => void shell.toasts.show({ duration: 4000, ...toast })}
                        openExternal={services.openExternal}
                      />
                    }
                  />
                }
              >
                {(notice) => <BotNoAccess notice={notice()} onMessage={(userId) => void openPerson(session, userId)} />}
              </Show>
            </div>
          }
        >
          {(selection) => <SelectionBar selection={selection} shell={shell} />}
        </Show>
      </div>
      <DropOverlay target={drop} />
    </div>
  )
}

/**
 * A reply thread's parent message, above its messages (Mac `ReplyThreadAnchor`):
 * the sender and one line of text; activating it goes to the message in its chat.
 * Nothing for other chats, or while the parent is not loaded.
 */
function ThreadAnchorBar(props: {
  store: ViewStore
  env: ContentEnv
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
            <MessageThumbnail message={message()} env={props.env} />
            <span {...stylex.attrs(styles.anchorLines)}>
              <span {...stylex.attrs(styles.anchorName)}>
                <bdi>{message().out ? "You" : sender() ? userDisplayName(sender()!) : "Message"}</bdi>
              </span>
              <span dir="auto" {...stylex.attrs(styles.anchorText)}>
                {messagePreview(message())}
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
  env: ContentEnv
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
      new ContextMenuController({
        label: "Pinned messages",
        items: () =>
          pinnedEntries(model.state.get(), {
            onOpen: (messageId) => props.onOpen(messageId),
            unpin: (messageIds) => props.unpin(messageIds),
            ask: (request) => props.ask(request),
          }),
      }),
  )
  const count = () => state().messageIds.length
  const text = () => {
    const pinned = message()
    return pinned ? messagePreview(pinned) : "Pinned message"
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
            <Show when={message()}>{(message) => <MessageThumbnail message={message()} env={props.env} />}</Show>
            <span {...stylex.attrs(styles.anchorLines)}>
              <span {...stylex.attrs(styles.anchorName)}>{pinnedBarTitle(state())}</span>
              <span dir="auto" {...stylex.attrs(styles.anchorText)}>
                {text()}
              </span>
            </span>
          </button>
          <MenuContent menu={menu.menu} />
        </>
      )}
    </Show>
  )
}

/** The find bar over the message area, while it is open. */
function FindLayer(props: { find: ChatFind; services: AppServices; shell: ShellModel }) {
  const sender = (fromId: UserID, out: boolean): FindSender => {
    const user = props.shell.session.client.store.peekRow(rowKey("user", fromId)) as UserRow | undefined
    if (!user) return { name: out ? "You" : "Unknown" }
    const name = userDisplayName(user)
    return { name: out ? "You" : name, avatarName: name, seed: userAvatarSeed(user), ...personPhoto(user) }
  }
  return <FindBar model={props.find.model} platform={props.services.runtime.app.keyboard.platform} sender={sender} />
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
    // The find bar is an overlay positioned in the message area.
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
    paddingBlockEnd: `max(14px, ${covered.bottom})`,
  },
  // The messages' column (`CHAT_COLUMN_WIDTH` in TimelineView), insets included.
  composerCentered: {
    boxSizing: "border-box",
    inlineSize: "100%",
    maxInlineSize: "850px",
    marginInline: "auto",
  },
  emojiButton: {
    position: "relative",
    "::before": { content: "''", position: "absolute", inset: composerSize.sendReach },
    flexShrink: 0,
    inlineSize: "28px",
    blockSize: "28px",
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
