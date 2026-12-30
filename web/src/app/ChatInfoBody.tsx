/**
 * The chat info pane's body, part of its chunk (`chat-info-chunk.ts`): the
 * model for the destination's chat (`chat-info-pane.ts` wires it to the
 * session, the pane and the app's services) and `ChatInfoPane`. Keyed by chat
 * by its host (`ChatInfoPaneView` in `PaneArea.tsx`), so another chat makes
 * another model: the model reads its props once.
 *
 * The media tabs use the session's media layer (`ShellModel.mediaSources`,
 * the same one the message lists use, so a thumbnail held by both is
 * fetched once), open photos and videos in the app's viewer, and save files
 * through the downloads the message lists use.
 */

import type { ChatID } from "@inline/ids"
import { effect, untracked } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import type { ChatInfoTab, PaneId } from "@inline/view"
import { chatPlace } from "@inline/view/features"
import { ChatInfoMissing, ChatInfoPane, createChatInfoModel, type ChatInfoModel } from "../features/chat-info"
import { ThreadDraft, ThreadSettings } from "../features/account-panes"
import type { ChatRow } from "@inline/core-protocol"
import { createMemo, Show } from "solid-js"
import { chatInfoOptions } from "./chat-info-pane"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"

export function ChatInfoBody(props: {
  services: AppServices
  shell: ShellModel
  paneId: PaneId
  chatId: ChatID
  tab: ChatInfoTab | undefined
}) {
  const model = createModel(() => {
    const { services, shell } = props
    const session = shell.session
    const toast = (input: { id?: string; title: string; description?: string; tone?: "neutral" | "success" | "warning" | "error" }) =>
      void shell.toasts.show({ duration: 4000, ...input })
    let made: ChatInfoModel | undefined
    made = createChatInfoModel(
      chatInfoOptions({
        session,
        paneId: props.paneId,
        chatId: props.chatId,
        ...(props.tab ? { tab: props.tab } : {}),
        toast,
        copyText: (text) => services.copyText(text),
        timeZone: services.timeZone,
        model: () => made,
        media: {
          sources: () => shell.mediaSources,
          ...(shell.mediaViewer ? { openMedia: (input, rows, sources) => void shell.mediaViewer?.open({ input, rows, sources }) } : {}),
          downloads: shell.downloads,
          // App links open in the app, as in messages; others in a new tab through the platform's allowlist.
          openLink: (url) => {
            const destination = services.parseAppLink(url)
            if (destination) void session.workspace.open(destination)
            else services.openExternal(url)
          },
        },
      }),
    )
    return made
  })
  // Rename Thread goes to the Settings tab: the title field is there, and takes focus once it is shown.
  createModel(() => {
    const { chatId, shell } = props
    return {
      dispose: effect(() => {
        if (shell.renaming.get() === chatId) untracked(() => model.tabsController.select("settings"))
      }),
    }
  })
  // Here, not in the Settings tab, which is gone while another tab shows.
  const draft = createModel(() => new ThreadDraft(props.shell.session, props.chatId))
  createModel(() => ({ dispose: props.shell.holdPage(props.paneId, () => draft.unsaved) }))
  const session = () => props.shell.session
  const chat = () => session().client.store.row("chat", props.chatId).get() as ChatRow | undefined
  // A memo: the slot changes only when the chat becomes or stops being a thread, not on every chat row change.
  const isThread = createMemo(() => {
    const row = chat()
    return row !== undefined && row.peerUserId === undefined
  })
  const place = () => {
    const row = chat()
    return row && isThread() ? chatPlace(session().client.store, row) : undefined
  }
  // Not here and not on its way: the account cannot see it, or it could not be asked for.
  const missing = () => chat() === undefined && model.participants.status.get() === "failed"
  return (
    <Show when={!missing()} fallback={<ChatInfoMissing />}>
      <ChatInfoPane
        model={model}
        place={place()}
        onOpenSpace={(spaceId) => void session().workspace.openInPane(props.paneId, { kind: "space", spaceId, page: "members" })}
        onOpenParent={(chatId, messageId) => void session().workspace.openInPane(props.paneId, { kind: "message", chatId, messageId })}
        settingsExtra={
          <Show when={isThread()}>
            <ThreadSettings
              session={session()}
              chatId={props.chatId}
              draft={draft}
              emoji={props.shell.emoji.services}
              renaming={props.shell.renaming}
              onDeleted={(title) => void props.shell.toasts.show({ duration: 4000, title })}
            />
          </Show>
        }
      />
    </Show>
  )
}
