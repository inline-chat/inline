/**
 * New Thread: write the first message and send it; that makes the thread, as
 * on the Mac. Its name comes from the message until somebody names it.
 *
 * One per session. The panes that show it (the start page and `/new`) come
 * and go and share what was typed and picked, so leaving loses nothing; with
 * `keeping`, neither does a reload (the Mac's `NewThreadComposeDraftStore`).
 */

import { createChatText, prepareOutgoingText, type ComposerController, type SendOutcome, type SendRequest } from "@inline/composer"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { batch, computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { actionHandle, type AccountSession } from "@inline/view/features"
import { SpacesList } from "../account-panes/form-model"
import { createAddPeople, type AddCandidate, type AddPeopleModel } from "../chat-info/add-people"
import { MAX_MESSAGE_LENGTH } from "../chat/chat-composer"
import type { ComposerModelOptions } from "../composer/model"

/** The thread's name until it gets one: the message on one line, as the Mac cuts it. */
export const placeholderTitle = (text: string): string => [...text.replace(/\s+/g, " ").trim()].slice(0, 60).join("") || "Message"

type Draft = NonNullable<ComposerModelOptions["initial"]>

/** What is on the page, for the next start. */
export type KeptNewThread = {
  readonly text: string
  readonly entities?: Draft["entities"]
  readonly where?: SpaceID
  readonly people: readonly Pick<AddCandidate, "userId" | "name" | "username" | "avatar">[]
}

/** Where it is kept past the page (`KeptComposers`). */
export type NewThreadKeeping = {
  read(): KeptNewThread | undefined
  /** False when it could not be kept. */
  write(state: KeptNewThread | undefined): boolean
  /** Call this when the page may be going away. */
  onFlush(flush: () => void): Dispose
}

/** How long after the last change the page is written. */
const KEEP_AFTER_MS = 300

export class NewThread {
  readonly spaces: SpacesList
  readonly #where = signal<SpaceID | undefined>(undefined)
  /** Where the thread goes: home (only the people picked) or a space (everyone in it). A space left since is home again. */
  readonly where: ReadSignal<SpaceID | undefined>
  readonly people: AddPeopleModel
  /** Whether the people picker shows. */
  readonly adding = signal(false)
  readonly #chatText = createChatText()
  #draft: Draft | undefined
  /** A thread that was made but whose message was refused: the next try goes there, not into another new one. */
  #made: { readonly chatId: ChatID; readonly where: SpaceID | undefined; readonly people: string } | undefined
  #openedFor: SpaceID | undefined
  /** The space came from where the page was opened, not from a choice made on it. */
  #given = false
  readonly #disposers: Dispose[] = []
  readonly #composers = new Set<Pick<ComposerController, "flushDraft">>()
  #sending = 0
  /** The page as last read or written, and whether that is on the device. */
  #known = ""
  #keptHere = false
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly session: AccountSession,
    private readonly keeping?: NewThreadKeeping,
  ) {
    this.spaces = new SpacesList(session)
    this.where = computed(() => {
      const chosen = this.#where.get()
      const here = !this.spaces.known.get() || this.spaces.spaces.get().some((space) => space.id === chosen)
      return here ? chosen : undefined
    })
    const me: ReadonlySet<UserID> = new Set([session.userId])
    this.people = createAddPeople({
      client: session.client,
      spaceId: { get: () => undefined, peek: () => undefined },
      excluded: { get: () => me, peek: () => me },
      onAdd: () => {},
      embedded: true,
    })
    this.people.open()
    if (keeping) this.#restore(keeping)
    // Not for a return to the page, by Back or to its pane: that keeps the choice.
    this.#disposers.push(
      session.workspace.onOpened(({ paneId }) => {
        const destination = session.workspace.currentEntry(paneId)?.destination
        if (destination?.kind !== "newThread") return
        if (destination.spaceId !== undefined) this.#give(destination.spaceId)
        else if (this.#given) this.#give(undefined)
      }),
    )
  }

  #restore(keeping: NewThreadKeeping): void {
    const kept = keeping.read()
    if (kept) {
      if (kept.text.trim() !== "") this.#draft = { text: kept.text, ...(kept.entities ? { entities: kept.entities } : {}), revision: 1 }
      if (kept.where !== undefined) this.#where.set(kept.where)
      this.people.restore(kept.people)
      this.#known = JSON.stringify(kept)
      this.#keptHere = true
    }
    this.#disposers.push(
      effect(() => {
        this.where.get()
        this.people.pickedPeople.get()
        untracked(() => this.#changed())
      }),
      keeping.onFlush(() => {
        for (const composer of this.#composers) composer.flushDraft()
        this.#keep()
      }),
    )
  }

  /** A pane's composer: the last keystrokes are its own until it saves them. */
  follow(composer: Pick<ComposerController, "flushDraft">): Dispose {
    this.#composers.add(composer)
    return () => this.#composers.delete(composer)
  }

  #changed(): void {
    if (!this.keeping) return
    this.#keptHere = false
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.#keep(), KEEP_AFTER_MS)
  }

  /** Write the page if it changed. One on its way stays as it was: it is done with, or it comes back, with the answer. */
  #keep(): void {
    clearTimeout(this.#timer)
    if (!this.keeping || this.#sending > 0) return
    const people = this.people.pickedPeople.peek()
    const where = this.where.peek()
    const state: KeptNewThread | undefined =
      this.#draft || people.length > 0
        ? {
            text: this.#draft?.text ?? "",
            ...(this.#draft?.entities?.length ? { entities: this.#draft.entities } : {}),
            ...(where !== undefined ? { where } : {}),
            people: people.map(({ userId, name, username, avatar }) => ({
              userId,
              name,
              ...(username ? { username } : {}),
              avatar: { name: avatar.name, seed: avatar.seed },
            })),
          }
        : undefined
    const text = state ? JSON.stringify(state) : ""
    if (text === this.#known) {
      this.#keptHere = true
      return
    }
    // Another tab's page has been kept over this one: that is not this one's to take away.
    if (!state && JSON.stringify(this.keeping.read()) !== this.#known) this.#known = ""
    else if ((this.#keptHere = this.keeping.write(state))) this.#known = text
  }

  choose(spaceId: SpaceID | undefined): void {
    this.#given = false
    this.#where.set(spaceId)
  }

  /** Words and people already here stay with the place they were meant for: a space shows them to everyone in it. */
  #give(spaceId: SpaceID | undefined): void {
    if (this.#draft || (this.where.peek() === undefined && this.people.pickedIds.peek().length > 0)) return
    this.#given = spaceId !== undefined
    this.#where.set(spaceId)
  }

  /** A page shows, which may have been opened before this was there, by a link: its space is chosen, once. */
  openedFor(spaceId: SpaceID | undefined): void {
    if (spaceId === undefined || spaceId === this.#openedFor) return
    this.#openedFor = spaceId
    this.#give(spaceId)
  }

  /** What a pane's composer needs to go on with the text. `onMade`: the thread is there, with the message in it. */
  composerOptions(onMade: (chatId: ChatID) => void): Pick<ComposerModelOptions, "send" | "saveDraft" | "draftDebounceMs" | "chatText" | "initial" | "errorText"> {
    return {
      chatText: this.#chatText,
      // Kept in memory only, and `#give` goes by it.
      draftDebounceMs: 0,
      ...(this.#draft ? { initial: this.#draft } : {}),
      saveDraft: (text, entities, revision) => {
        this.#draft = text.trim() === "" ? undefined : { text, entities, revision }
        this.#changed()
      },
      send: async (request) => {
        const { where } = this
        const from = where.peek()
        const words = this.#draft
        // What is typed from here on is the next message's, and is kept when this one is done.
        this.#draft = undefined
        this.#sending++
        const sent = await this.#send(request).finally(() => this.#sending--)
        if (typeof sent !== "string") {
          this.#draft ??= words
          // Opened for another space meanwhile: the words come back with the place they were meant for.
          if (where.peek() !== from) this.choose(from)
          this.#keep()
          return sent
        }
        this.#keep()
        onMade(sent)
        return { status: "accepted" }
      },
    }
  }

  /** Something here that only this window has. */
  get unsaved(): boolean {
    return this.#sending > 0 || (!this.#keptHere && (this.#draft !== undefined || this.people.pickedIds.peek().length > 0))
  }

  async #send(request: SendRequest): Promise<ChatID | Extract<SendOutcome, { status: "rejected" }>> {
    // Said before the thread is made: a refused message would leave an empty one behind.
    if (request.text.length > MAX_MESSAGE_LENGTH) return { status: "rejected", reason: "tooLong" }
    const { text, entities } = prepareOutgoingText(request.text, request.entities)
    const where = this.where.peek()
    const participantIds = where === undefined ? [...this.people.pickedIds.peek()] : []
    const people = participantIds.join()
    const earlier = this.#made
    let chatId = earlier && earlier.where === where && earlier.people === people ? earlier.chatId : undefined
    if (chatId === undefined) {
      const { client, intents } = this.session
      const handle = actionHandle(
        client.intent({
          kind: "createThread",
          placeholderTitle: placeholderTitle(text),
          ...(where !== undefined ? { spaceId: where } : {}),
          ...(participantIds.length > 0 ? { participantIds } : {}),
        }),
        "start the thread",
        { store: client.store, tracker: intents },
      )
      // At once with an ID kept for this; without one, when the server has made it.
      const first = await handle
      const made = first.status === "accepted" && first.created ? first : await handle.outcome
      chatId = "created" in made ? made.created?.chatId : undefined
      if (chatId === undefined) {
        return { status: "rejected", ...("notice" in made ? { reason: made.notice.text } : {}) }
      }
      this.#made = { chatId, where, people }
    }
    const lease = this.session.openChat(chatId, "latest")
    try {
      const sent = await lease.model.send(text, entities)
      if (sent.status === "rejected") return { status: "rejected", reason: sent.reason }
    } finally {
      lease.release()
    }
    batch(() => {
      this.#made = undefined
      this.#openedFor = undefined
      this.adding.set(false)
      this.people.close()
      this.people.open()
    })
    return chatId
  }

  dispose(): void {
    this.#keep()
    clearTimeout(this.#timer)
    for (const dispose of this.#disposers.splice(0)) dispose()
    this.people.dispose()
    this.spaces.dispose()
  }
}
