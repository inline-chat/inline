/**
 * The menu of one link preview (Mac `URLPreviewAttachmentView.makeContextMenu`):
 * what to do with the link and with its card, instead of the message's own
 * menu. A preview without a safe link has none, and shows the message's.
 */

import { type UrlPreviewModel, urlPreviewModel } from "@inline/chat-ui"
import { memberRowId, type ChatRow, type MemberRow, type MessageRow, type MessageRowId } from "@inline/core-protocol"
import type { SpaceID } from "@inline/ids"
import { untracked } from "@inline/reactive"
import type { MenuEntry } from "@inline/ui"
import type { AccountSession } from "@inline/view/features"
import type { OpenMediaInput } from "../content"

export type LinkPreviewMenuOptions = {
  readonly session: AccountSession
  readonly openExternal: (url: string) => void
  readonly copy: (text: string, what: string) => void
  readonly openMedia?: (input: OpenMediaInput) => void
}

/** The site to exclude from previews: plain, without a user or a port (Mac `SpaceUrlPreviewExclusionPattern.hostOnly`). */
const plainHost = (href: string): string | undefined => {
  const url = new URL(href)
  return url.username || url.password || url.port ? undefined : url.hostname.toLowerCase()
}

export class LinkPreviewMenu {
  readonly #options: LinkPreviewMenuOptions
  /** The space whose members are followed for the viewer's role, until the pane goes. */
  readonly #spaces = new Map<SpaceID, () => void>()

  constructor(options: LinkPreviewMenuOptions) {
    this.#options = options
  }

  /** The entries for one preview of a message, by its model's key. Tracked: they follow the message and the viewer's role. */
  entries(rowId: MessageRowId, key: string): readonly MenuEntry[] {
    const { session, openExternal, copy } = this.#options
    const row = session.client.store.row("message", rowId).get() as MessageRow | undefined
    const preview = row?.attachments?.find((entry) => entry.kind === "urlPreview" && urlPreviewModel(entry).key === key)
    if (!row || preview?.kind !== "urlPreview") return []
    const model = urlPreviewModel(preview)
    const { link } = model
    if (!link) return []
    const entries: MenuEntry[] = [
      { type: "item", id: "openLink", label: "Open Link", onSelect: () => openExternal(link.href) },
      { type: "item", id: "copyLink", label: "Copy Link", onSelect: () => copy(link.href, "Link copied") },
    ]
    const group = (entry: MenuEntry) => entries.push({ type: "separator", id: `before-${entry.id}` }, entry)
    const image = this.#image(rowId, model)
    if (image) group(image)
    const { chatId, messageId } = row
    // The server knows it by its number, and the message too.
    if (messageId === undefined || row.state !== "sent") return entries
    const spaceId = this.#managedSpace(row)
    const host = plainHost(link.href)
    if (spaceId !== undefined && host) {
      group({
        type: "item",
        id: "exclude",
        label: `Never Show Previews for ${host}`,
        onSelect: () =>
          void session.actions.lists.intent({ kind: "excludeLinkPreviews", spaceId, host, chatId, messageId }, "turn off these previews"),
      })
    }
    if (row.out && preview.id !== "0") {
      group({
        type: "item",
        id: "remove",
        label: "Remove",
        onSelect: () =>
          void session.actions.lists.intent({ kind: "removeLinkPreview", chatId, messageId, attachmentId: preview.id }, "remove the link preview"),
      })
    }
    return entries
  }

  dispose(): void {
    for (const stop of this.#spaces.values()) stop()
    this.#spaces.clear()
  }

  /** Its picture, larger. A video's is only a still, and its link plays it. */
  #image(rowId: MessageRowId, { key, media }: UrlPreviewModel): MenuEntry | undefined {
    const { openMedia } = this.#options
    const photo = media?.kind === "image" ? media.photo : undefined
    if (!openMedia || !photo) return undefined
    return {
      type: "item",
      id: "viewImage",
      label: "View Image",
      onSelect: () => openMedia({ rowId, key: `${key}:media`, kind: "image", photo, video: undefined }),
    }
  }

  /** The thread's space, when the viewer decides for it which sites have previews. */
  #managedSpace(row: MessageRow): SpaceID | undefined {
    const { client, userId } = this.#options.session
    const chat = client.store.row("chat", row.chatId).get() as ChatRow | undefined
    const spaceId = chat?.peerUserId === undefined ? chat?.spaceId : undefined
    if (spaceId === undefined) return undefined
    if (!this.#spaces.has(spaceId)) {
      const handle = untracked(() => client.subscribe({ kind: "spaceMembers", spaceId }))
      this.#spaces.set(spaceId, () => handle.unsubscribe())
    }
    const member = client.store.row("member", memberRowId({ spaceId }, userId)).get() as MemberRow | undefined
    return member?.role === "owner" || member?.role === "admin" ? spaceId : undefined
  }
}
