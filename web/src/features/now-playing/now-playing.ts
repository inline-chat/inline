/**
 * What the small player shows and does (Mac `AudioNowPlayingPill`): the
 * voice message or audio file the session's player has, named as it was when it started.
 * It needs no row on screen: who sent it and in which chat is taken from the
 * row that was pressed.
 *
 * It also ends the sound when its message goes: `media` for the message is
 * `absent` then, whatever chat is open, and also when its chat was lost
 * (the core takes the chat's messages with it).
 */

import type { ChatRow, MediaContent, MediaResource, MessageRow, MessageRowId, UserRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import { userDisplayName } from "@inline/chat-ui"
import type { ChatID, MessageID } from "@inline/ids"
import { batch, computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { chatTitle, destinationChatId, type AccountSession } from "@inline/view/features"
import type { DownloadTarget } from "../chat/download"
import { displayFileName } from "../content/file-name"
import type { MediaSource } from "../content/sources"
import type { VoiceNote, VoicePlayback, VoiceStatus } from "../content/voice-playback"

export type NowPlayingItem = {
  readonly note: VoiceNote
  readonly rowId: MessageRowId
  readonly chatId: ChatID
  /** Not there for a message that was still being sent when it started; it comes with the send. */
  readonly messageId: MessageID | undefined
  readonly media: MediaContent
  /** Who sent it; the name of a file. */
  readonly title: string
  /** Where: the chat's title, or what it is when that would say the same name again. */
  readonly detail: string
}

export type NowPlayingOptions = {
  readonly playback: VoicePlayback
  readonly session: AccountSession
  /** Save the message's file. */
  readonly save: (rowId: MessageRowId, media: MediaContent, where: DownloadTarget) => void
  /** The sound of a message that is on the server. */
  readonly sound: (media: MediaContent, where: DownloadTarget) => MediaSource | undefined
}

export class NowPlaying {
  readonly playback: VoicePlayback
  readonly item: ReadSignal<NowPlayingItem | undefined>
  /** The small player shows: something plays or is paused, and its own row is not on screen in the focused chat. */
  readonly shown: ReadSignal<boolean>
  readonly #options: NowPlayingOptions
  readonly #item = signal<NowPlayingItem | undefined>(undefined)
  readonly #stop: Dispose[]

  constructor(options: NowPlayingOptions) {
    this.#options = options
    const { playback, session } = options
    this.playback = playback
    this.item = this.#item
    this.shown = computed(() => {
      const item = this.#item.get()
      if (!item) return false
      return !(playback.isOnScreen(item.note.key) && destinationChatId(session.workspace.focusedDestination.get()) === item.chatId)
    })
    this.#stop = [
      effect(() => {
        const note = playback.current.get()
        this.#item.set(note && untracked(() => this.#describe(note) ?? this.#again(note)))
      }),
      this.#stopWithMessage(),
    ]
  }

  status(): VoiceStatus {
    const item = this.#item.get()
    return item ? this.playback.statusOf(item.note.key) : "idle"
  }

  position(): number {
    const item = this.#item.get()
    return item ? this.playback.positionOf(item.note.key) : 0
  }

  duration(): number {
    const item = this.#item.get()
    return item ? this.playback.durationOf(item.note) : 0
  }

  /** How fast it plays. */
  get rate(): ReadSignal<number> {
    return this.playback.rate
  }

  play(): void {
    const item = this.#item.peek()
    // At once, so the player does not go and come back with another copy of the sound.
    if (item) batch(() => this.playback.play(this.#noteOf(item)))
  }

  pause(): void {
    this.playback.pause()
  }

  toggle(): void {
    const status = untracked(() => this.status())
    if (status === "playing" || status === "loading") this.pause()
    else this.play()
  }

  seek(fraction: number): void {
    const item = this.#item.peek()
    if (item) this.playback.seek(item.note, fraction)
  }

  close(): void {
    this.playback.stop()
  }

  /** Go to the message in its chat; to the chat, while the message is still being sent. */
  showMessage(): void {
    const item = this.#item.peek()
    if (!item) return
    const { chatId, messageId } = item
    this.#options.session.workspace.open(messageId === undefined ? { kind: "chat", chatId } : { kind: "message", chatId, messageId })
  }

  /** Whether the message's file can be asked for: it is on the server. */
  canSave(): boolean {
    return this.#item.get()?.messageId !== undefined
  }

  save(): void {
    const item = this.#item.peek()
    if (item?.messageId !== undefined) this.#options.save(item.rowId, item.media, { chatId: item.chatId, messageId: item.messageId })
  }

  dispose(): void {
    for (const stop of this.#stop) stop()
  }

  /** What to play: once a send is through, the server's copy, as the one it was sent from is gone. */
  #noteOf({ note, media, chatId, messageId }: NowPlayingItem): VoiceNote {
    const source = note.sending && messageId !== undefined ? this.#options.sound(media, { chatId, messageId }) : undefined
    return source ? { ...note, source, sending: false } : note
  }

  /** Another copy of what is shown: its row may be gone by now. */
  #again(note: VoiceNote): NowPlayingItem | undefined {
    const item = this.#item.peek()
    return item && item.rowId === note.key ? { ...item, note } : undefined
  }

  #describe(note: VoiceNote): NowPlayingItem | undefined {
    const { client } = this.#options.session
    const rowId = note.key as MessageRowId
    const row = client.store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
    if (!row?.media) return undefined
    const user = (id: UserRow["id"] | undefined) =>
      id === undefined ? undefined : (client.store.peekRow(rowKey("user", id)) as UserRow | undefined)
    const chat = client.store.peekRow(rowKey("chat", row.chatId)) as ChatRow | undefined
    const sender = user(row.fromId)
    const file = row.media.kind === "document" ? displayFileName(row.media.document.fileName) : undefined
    const title = file ?? (row.out ? "You" : sender ? userDisplayName(sender) : "Voice message")
    const where = chatTitle(chat, user(chat?.peerUserId))
    return {
      note,
      rowId,
      chatId: row.chatId,
      messageId: row.messageId,
      media: row.media,
      title,
      detail: file === undefined && where === title ? "Voice message" : where,
    }
  }

  #stopWithMessage(): Dispose {
    const { client } = this.#options.session
    // A message sent from this device gets its ID while it plays, in the same row.
    const sent = effect(() => {
      const item = this.#item.get()
      if (!item || item.messageId !== undefined) return
      const row = client.store.row("message", item.rowId).get() as MessageRow | undefined
      if (row?.messageId !== undefined) this.#item.set({ ...item, messageId: row.messageId, media: row.media ?? item.media })
    })
    const message = computed(() => {
      const item = this.#item.get()
      return item?.messageId === undefined ? undefined : `${item.chatId}:${item.messageId}`
    })
    const gone = effect(() => {
      if (message.get() === undefined) return
      return untracked(() => {
        const item = this.#item.peek()
        if (item?.messageId === undefined) return
        // The file the player plays anyway: it is asked for once.
        const handle = client.subscribe({
          kind: "media",
          media: { kind: "message", chatId: item.chatId, messageId: item.messageId },
          priority: "opened",
        })
        let found = false
        const stop = effect(() => {
          const value = handle.resource.get() as MediaResource | undefined
          if (value?.kind !== "media") return
          // `absent` is also the first answer, before the core has read the message.
          if (value.state !== "absent") found = true
          else if (found) queueMicrotask(() => this.#item.peek()?.rowId === item.rowId && this.playback.stop())
        })
        return () => {
          stop()
          handle.unsubscribe()
        }
      })
    })
    return () => {
      sent()
      gone()
    }
  }
}
