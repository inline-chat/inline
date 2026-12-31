/**
 * New Thread: write the first message and send it; that makes the thread, as
 * on the Mac. Its name comes from the message until somebody names it.
 *
 * It goes Home or to a space, where it is private or open to everyone. In a
 * private one are the people picked and whoever the message mentions, groups
 * too: they are in before the message goes out.
 *
 * One per session. The panes that show it (the start page and `/new`) come
 * and go and share what was typed and picked, so leaving loses nothing; with
 * `keeping`, neither does a reload (the Mac's `NewThreadComposeDraftStore`).
 * The files are kept with those of the chats (`SessionAttachments`).
 */

import { createChatText, prepareOutgoingText, type ComposerController, type SendOutcome, type SendRequest, type Trigger } from "@inline/composer"
import { rowKey, type Entity, type MemberRow, type SpaceRow, type UserGroupRow, type UserRow } from "@inline/core-protocol"
import { userShortName } from "@inline/chat-ui"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { batch, computed, effect, plainEqual, signal, untracked, type Dispose, type ReadSignal, type SubscriptionHandle } from "@inline/reactive"
import { actionHandle, type AccountSession, type ChatModel } from "@inline/view/features"
import { SpacesList } from "../account-panes/form-model"
import { createAddPeople, type AddCandidate, type AddPeopleModel } from "../chat-info/add-people"
import type { SessionAttachments } from "../chat/chat-attachments"
import { MAX_MESSAGE_LENGTH } from "../chat/chat-composer"
import { peopleList } from "../chat/mention-models"
import type { VoiceMessageOptions } from "../chat/voice-message"
import { withAttachments, type AttachmentSendRequest } from "../composer/attachments"
import type { ComposerSuggestion } from "../composer/autocomplete"
import type { ComposerModelOptions } from "../composer/model"
import { sendErrorText } from "../composer/text"
import { mentionedIn, mentionNames, type Mentioned } from "../mentions/add-policy"
import type { MentionPeople } from "../mentions/mention-people"
import type { MentionSuggestions } from "../mentions/suggest"

/** The thread's name until it gets one: the message on one line, as the Mac cuts it. */
export const placeholderTitle = (text: string): string => [...text.replace(/\s+/g, " ").trim()].slice(0, 60).join("") || "Message"

type Draft = NonNullable<ComposerModelOptions["initial"]>

/** What is on the page, for the next start. */
export type KeptNewThread = {
  readonly text: string
  readonly entities?: Draft["entities"]
  readonly where?: SpaceID
  /** What the space is called, to say it before the device has answered. */
  readonly whereName?: string
  readonly people: readonly Pick<AddCandidate, "userId" | "name" | "username" | "avatar">[]
}

/** Where it is kept past the page (`KeptComposers`). */
export type NewThreadKeeping = {
  read(): KeptNewThread | undefined
  /** False when it could not be kept. */
  write(state: KeptNewThread | undefined): boolean
  /** Whether the last thread in a space was open to everyone in it. */
  readPublic(): boolean
  writePublic(on: boolean): void
  /** "Send as Silent", as it was left. */
  readSilent(): boolean
  writeSilent(on: boolean): void
  /** Call this when the page may be going away. */
  onFlush(flush: () => void): Dispose
}

/** How long after the last change the page is written. */
const KEEP_AFTER_MS = 300

export type NewThreadOptions = {
  readonly keeping?: NewThreadKeeping | undefined
  /** Its files wait among the session's. Without it the page takes text only. */
  readonly attachments?: SessionAttachments
  /** Whom `@` offers. */
  readonly mentions?: MentionPeople
}

type Refused = Extract<SendOutcome, { status: "rejected" }>
/** A thread that is there, for a message that did not get into it yet. */
type Made = { readonly chatId: ChatID; readonly key: string; readonly groups: Set<string> }
/** What the thread is to be, as it was when Send was pressed. */
type Plan = {
  readonly title: string
  readonly where: SpaceID | undefined
  readonly isPublic: boolean
  readonly participantIds: UserID[]
  readonly groupIds: string[]
}
type Opened = { readonly chatId: ChatID; readonly model: ChatModel }
/** Said as it is under the composer (`errorText`). */
const refused = (reason: string): Refused => ({ status: "rejected", reason })

type NewThreadComposerOptions = Pick<
  ComposerModelOptions,
  "send" | "saveDraft" | "draftDebounceMs" | "chatText" | "initial" | "errorText" | "silent" | "onFiles" | "hasAttachments"
>

const nobody: Mentioned = { userIds: [], groupIds: [] }

export class NewThread {
  readonly spaces: SpacesList
  readonly #where = signal<SpaceID | undefined>(undefined)
  /** Where the thread goes: home (only the people picked) or a space (everyone in it). A space left since is home again. */
  readonly where: ReadSignal<SpaceID | undefined>
  /** What the space chosen is called; undefined at Home, and while that is not known. */
  readonly spaceName: ReadSignal<string | undefined>
  /** Everyone in the space sees it. A thread at Home is always private. Kept as it was for the next one, as on the Mac. */
  readonly isPublic: ReadSignal<boolean>
  readonly #public = signal(false)
  /** Picks who is in a private one. */
  readonly people: AddPeopleModel
  /** Whom the text mentions. */
  readonly #mentioned = signal<Mentioned>(nobody, { equals: plainEqual })
  /** The names of who is in besides the viewer: the people picked, then who is mentioned. */
  readonly names: ReadSignal<readonly string[]>
  /** "Send as Silent". Kept as it was for the next one, as on the Mac. */
  readonly silent = signal(false)
  readonly #chatText = createChatText()
  /** Made at the first `@`: they ask the core for people. */
  readonly #suggestions = signal<MentionSuggestions | undefined>(undefined)
  /** The space's members while somebody is to be in a private thread there. */
  readonly #members = signal<SubscriptionHandle | undefined>(undefined)
  #draft: Draft | undefined
  /** The page as the last start left it. */
  #kept: KeptNewThread | undefined
  /** A thread that was made but whose message was refused: the next try goes there, not into another new one. */
  #made: Made | undefined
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
  #disposed = false
  private readonly keeping: NewThreadKeeping | undefined

  constructor(
    private readonly session: AccountSession,
    private readonly options: NewThreadOptions = {},
  ) {
    const { keeping } = options
    this.keeping = keeping
    this.spaces = new SpacesList(session)
    this.where = computed(() => {
      const chosen = this.#where.get()
      const here = !this.spaces.known.get() || this.spaces.spaces.get().some((space) => space.id === chosen)
      return here ? chosen : undefined
    })
    const { store } = session.client
    this.spaceName = computed(() => {
      const id = this.where.get()
      if (id === undefined) return undefined
      const row = store.rowByKey(rowKey("space", id)).get() as SpaceRow | undefined
      return row?.name ?? (id === this.#kept?.where ? this.#kept.whereName : undefined)
    })
    this.isPublic = computed(() => this.where.get() !== undefined && this.#public.get())
    const me: ReadonlySet<UserID> = new Set([session.userId])
    this.people = createAddPeople({
      client: session.client,
      // In a space only its members can be in: the server takes nobody else.
      spaceId: this.where,
      excluded: { get: () => me, peek: () => me },
      onAdd: () => {},
      embedded: true,
    })
    this.names = computed(
      () => {
        if (this.isPublic.get()) return []
        const picked = this.people.pickedPeople.get()
        const { userIds, groupIds } = this.#mentioned.get()
        // Who is not on the device, or not read from it yet, is called what the message calls them.
        const said = mentionNames(this.#draft?.text ?? "", this.#draft?.entities as readonly Entity[] | undefined)
        return [
          ...picked.map((person) => person.name),
          ...userIds.filter((id) => !me.has(id) && !picked.some((person) => person.userId === id)).map((id) => this.#nameOf(id, said.users.get(id))),
          ...groupIds.flatMap((id) => (store.rowByKey(rowKey("userGroup", id)).get() as UserGroupRow | undefined)?.name ?? said.groups.get(id) ?? []),
        ]
      },
      { equals: plainEqual },
    )
    if (keeping) this.#restore(keeping)
    let members: { readonly space: SpaceID; readonly handle: SubscriptionHandle } | undefined
    this.#disposers.push(
      effect(() => {
        const space = this.isPublic.get() || this.people.pickedIds.get().length + this.#mentioned.get().userIds.length === 0 ? undefined : this.where.get()
        untracked(() => {
          if (members?.space === space) return
          members?.handle.unsubscribe()
          members = space === undefined ? undefined : { space, handle: session.client.subscribe({ kind: "spaceMembers", spaceId: space }) }
          this.#members.set(members?.handle)
        })
      }),
      () => members?.handle.unsubscribe(),
      // Where the sidebar goes, the next thread goes.
      effect(() => {
        const space = session.sidebar.space.get()
        untracked(() => this.openFor(space))
      }),
      // Not for a return to the page, by Back or to its pane: that keeps the choice.
      session.workspace.onOpened(({ paneId }) => {
        const destination = session.workspace.currentEntry(paneId)?.destination
        if (destination?.kind === "newThread") this.openFor(destination.spaceId)
      }),
    )
  }

  /** Tracks the person's name. */
  #nameOf(userId: UserID, said = "Someone"): string {
    const user = this.session.client.store.row("user", userId).get() as UserRow | undefined
    return user ? userShortName(user) : (this.options.mentions?.ownBots.get().find((bot) => bot.userId === userId)?.name ?? said)
  }

  #restore(keeping: NewThreadKeeping): void {
    this.#public.set(keeping.readPublic())
    this.silent.set(keeping.readSilent())
    const kept = (this.#kept = keeping.read())
    if (kept) {
      if (kept.text.trim() !== "") {
        this.#draft = { text: kept.text, ...(kept.entities ? { entities: kept.entities } : {}), revision: 1 }
        this.#readMentions()
      }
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
    const whereName = this.spaceName.peek()
    const state: KeptNewThread | undefined =
      this.#draft || people.length > 0
        ? {
            text: this.#draft?.text ?? "",
            ...(this.#draft?.entities?.length ? { entities: this.#draft.entities } : {}),
            ...(where !== undefined ? { where } : {}),
            ...(whereName !== undefined ? { whereName } : {}),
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

  setPublic(on: boolean): void {
    this.#public.set(on)
    this.keeping?.writePublic(on)
  }

  setSilent(on: boolean): void {
    this.silent.set(on)
    this.keeping?.writeSilent(on)
  }

  #readMentions(): void {
    this.#mentioned.set(this.#draft ? mentionedIn(this.#draft.entities as readonly Entity[] | undefined) : nobody)
  }

  /** Files that wait here. */
  get #files() {
    return this.options.attachments?.forNewThread()
  }

  /** Words, files and people already here stay with the place they were meant for: another shows them to others. */
  #give(spaceId: SpaceID | undefined): void {
    if (this.#draft || this.#files?.hasAttachments.peek() || (!this.isPublic.peek() && this.people.pickedIds.peek().length > 0)) return
    this.#given = spaceId !== undefined
    this.#where.set(spaceId)
  }

  /** To the space it is opened from; from Home, back out of one it was only given. */
  openFor(spaceId: SpaceID | undefined): void {
    if (spaceId !== undefined || this.#given) this.#give(spaceId)
  }

  /** The composer's `suggest` for `@`. In a space only who is in it: nobody else can be in its threads. */
  readonly suggest = (trigger: Trigger): readonly ComposerSuggestion[] => {
    const people = this.options.mentions
    if (trigger.kind !== "mention" || !people) return []
    const suggestions = this.#suggestions.get()
    if (!suggestions) {
      // Making them writes signals; do it after the computed that asked.
      queueMicrotask(() => {
        if (this.#disposed || this.#suggestions.peek()) return
        const picked = computed(() => ({ userIds: new Set(this.people.pickedIds.get()), groupIds: new Set<string>() }))
        this.#suggestions.set(people.suggestions({ access: picked, spaceId: this.where }))
      })
      return []
    }
    const rows = suggestions.suggest(trigger) as ReturnType<MentionSuggestions["rows"]>
    return this.where.get() === undefined ? rows : rows.filter(({ mention }) => mention.kind !== "user" || mention.source !== "directChat")
  }

  /** A page shows, which may have been opened before this was there, by a link: its space is chosen, once. */
  openedFor(spaceId: SpaceID | undefined): void {
    if (spaceId === undefined || spaceId === this.#openedFor) return
    this.#openedFor = spaceId
    this.#give(spaceId)
  }

  /** What a pane's composer needs to go on with the text and the files. `onMade`: the thread is there, with the message in it. */
  composerOptions(onMade: (chatId: ChatID) => void): NewThreadComposerOptions {
    const files = this.#files
    /** Makes the thread of the send in progress, and opens it. */
    let open: () => Promise<Opened | Refused>
    const base: NewThreadComposerOptions = {
      chatText: this.#chatText,
      silent: { value: this.silent, set: (on) => this.setSilent(on) },
      errorText: (reason) => (reason.includes(" ") ? reason : sendErrorText(reason)),
      // Kept in memory only, and `#give` and the names go by it.
      draftDebounceMs: 0,
      ...(this.#draft ? { initial: this.#draft } : {}),
      saveDraft: (text, entities, revision) => {
        this.#draft = text.trim() === "" ? undefined : { text, entities, revision }
        this.#readMentions()
        this.#changed()
      },
      send: async ({ text, entities }) => {
        const into = await open()
        if ("status" in into) return into
        const sent = await into.model.send(text, entities as Entity[], undefined, this.silent.peek() ? { silent: true } : {})
        return sent.status === "rejected" ? refused(sent.reason) : { status: "accepted" }
      },
    }
    const composer = files ? withAttachments(base, files) : base
    return {
      ...composer,
      send: async (request) => {
        // Said before the thread is made: a refused message would leave an empty one behind.
        if (request.text.length > MAX_MESSAGE_LENGTH) return refused("tooLong")
        const { where } = this
        const from = where.peek()
        const words = this.#draft
        // What is typed from here on is the next message's, and is kept when this one is done.
        this.#draft = undefined
        this.#sending++
        const outgoing = { ...request, ...prepareOutgoingText(request.text, request.entities) }
        const sent = await this.#send(outgoing, (make) => {
          open = make
          const to = async () => {
            const into = await make()
            return "status" in into ? into : into.chatId
          }
          const message: AttachmentSendRequest = { ...outgoing, to, ...(this.silent.peek() ? { silent: true } : {}) }
          return Promise.resolve(composer.send(message))
        }).finally(() => this.#sending--)
        if (typeof sent !== "string") {
          this.#draft ??= words
          this.#readMentions()
          // Opened for another space meanwhile: the words come back with the place they were meant for.
          if (where.peek() !== from) this.choose(from)
          this.#keep()
          return sent
        }
        this.#readMentions()
        this.#keep()
        onMade(sent)
        return { status: "accepted" }
      },
    }
  }

  /** Why a voice message could not make the thread as it is set up now. */
  voiceRefusal(): string | undefined {
    const plan = this.#plan({ text: "", entities: [] })
    return "status" in plan ? plan.reason : undefined
  }

  /** A voice message that makes the thread. */
  voiceChat(onMade: (chatId: ChatID) => void): Extract<VoiceMessageOptions["chatId"], Function> {
    return async (send) => {
      this.#sending++
      const sent = await this.#send({ text: "", entities: [] }, async (open) => {
        const into = await open()
        if ("status" in into) return into
        const taken = await send(into.chatId, (row) => ({ row, appendTo: [into.model.windowSub] }))
        return taken ? { status: "accepted" } : refused("failed")
      }).finally(() => this.#sending--)
      if (typeof sent !== "string") return { sent: false, ...(sent.reason && sent.reason !== "failed" ? { why: sent.reason } : {}) }
      this.#keep()
      onMade(sent)
      return { sent: true }
    }
  }

  /** Something here that only this window has. */
  get unsaved(): boolean {
    return this.#sending > 0 || (!this.#keptHere && (this.#draft !== undefined || this.people.pickedIds.peek().length > 0))
  }

  /** The people who are not in the space, as far as is known here: the server would refuse the thread with them. */
  #outsiders(userIds: readonly UserID[]): UserID[] {
    const members = this.#members.peek()
    const roster = members?.resource.peek()
    if (!members || roster?.kind !== "roster" || roster.loading || !roster.complete) return []
    const { store } = this.session.client
    const inside = new Set(members.list.peek().flatMap((key) => (store.peekRow(key) as MemberRow | undefined)?.userId ?? []))
    return userIds.filter((id) => !inside.has(id))
  }

  /** What Send asks for, or why it cannot be: said before anything is made. */
  #plan({ text, entities }: Pick<SendRequest, "text" | "entities">): Plan | Refused {
    const { store } = this.session.client
    const where = this.where.peek()
    const isPublic = this.isPublic.peek()
    const mentioned = mentionedIn(entities as readonly Entity[])
    const foreign = mentioned.groupIds.some((id) => {
      const group = store.peekRow(rowKey("userGroup", id)) as UserGroupRow | undefined
      return group !== undefined && group.spaceId !== where
    })
    if (foreign) return refused("A group mentioned here belongs to another space. Choose its space, or remove the mention.")
    // In a private thread is who was picked and who is mentioned.
    const participantIds = isPublic ? [] : [...new Set([...this.people.pickedIds.peek(), ...mentioned.userIds])].filter((id) => id !== this.session.userId)
    const groupIds = isPublic || where === undefined ? [] : [...mentioned.groupIds]
    if (where !== undefined && !isPublic) {
      const outsiders = this.#outsiders(participantIds)
      if (outsiders.length > 0) {
        const names = untracked(() => outsiders.map((id) => this.#nameOf(id)))
        const spaceName = this.spaceName.peek() ?? "this space"
        return refused(`${peopleList(names)} ${names.length === 1 ? "isn't" : "aren't"} in ${spaceName}, so can't be in its threads. Choose Home, or take them out.`)
      }
    }
    if (groupIds.length > 0 && this.session.coreResource.peek()?.connection !== "connected") {
      return refused("You're offline. A group can be added once you're connected; your message is still here.")
    }
    return { title: placeholderTitle(text), where, isPublic, participantIds, groupIds }
  }

  /** The thread, made now or there already from a try before, with everyone in it. */
  async #make({ title, where, isPublic, participantIds, groupIds }: Plan, hold: (made: Made) => void): Promise<ChatID | Refused> {
    const { client, intents } = this.session
    const actions = { store: client.store, tracker: intents }
    const key = JSON.stringify([where, isPublic, participantIds])
    // Taken by this send alone: one sent while it waits is another thread's first message.
    let thread = this.#made?.key === key ? this.#made : undefined
    this.#made = undefined
    if (!thread) {
      const handle = actionHandle(
        client.intent({
          kind: "createThread",
          placeholderTitle: title,
          ...(where !== undefined ? { spaceId: where, isPublic } : {}),
          ...(participantIds.length > 0 ? { participantIds } : {}),
        }),
        "start the thread",
        actions,
      )
      // At once with an ID kept for this; without one, or when a group has to go in, when the server has made it.
      const first = await handle
      const made = first.status === "accepted" && first.created && groupIds.length === 0 ? first : await handle.outcome
      const chatId = "created" in made ? made.created?.chatId : undefined
      if (chatId === undefined) return refused(("notice" in made && made.notice.text) || "failed")
      thread = { chatId, key, groups: new Set() }
    }
    hold(thread)
    const { chatId, groups } = thread
    // In before the message, which tells them.
    const added = groupIds.filter((id) => !groups.has(id))
    if (added.length > 0) {
      const outcome = await actionHandle(client.intent({ kind: "addChatParticipants", chatId, userIds: [], groupIds: added }), "add the group", actions).outcome
      if (outcome.status !== "confirmed") return refused(outcome.notice.text ?? "failed")
      for (const id of added) groups.add(id)
    }
    return chatId
  }

  /** Have `send` put the message in the thread, which it asks for when it has everything ready: a file that fails leaves none behind. */
  async #send(words: Pick<SendRequest, "text" | "entities">, send: (open: () => Promise<Opened | Refused>) => Promise<SendOutcome>): Promise<ChatID | Refused> {
    const plan = this.#plan(words)
    if ("status" in plan) return plan
    let chatId: ChatID | undefined
    let thread: Made | undefined
    let close: Dispose | undefined
    let done = false
    try {
      const sent = await send(async () => {
        const made = await this.#make(plan, (held) => (thread = held))
        if (typeof made !== "string") return made
        const lease = this.session.openChat(made, "latest")
        // A photo's row joins the window the pane opens with, as the text's does.
        const leaveWindow = this.options.attachments?.registerWindow(made, lease.model)
        close = () => {
          leaveWindow?.()
          lease.release()
        }
        chatId = made
        return { chatId: made, model: lease.model }
      })
      if (sent.status !== "accepted" || chatId === undefined) return refused(("reason" in sent && sent.reason) || "failed")
      done = true
    } finally {
      // The next try goes on with it.
      if (!done && thread) this.#made = thread
      close?.()
    }
    // It goes on as it began, as on the Mac.
    if (this.silent.peek()) {
      const { drafts } = this.session
      drafts.silent(chatId).set(true)
      drafts.keep(chatId)
    }
    batch(() => {
      this.#openedFor = undefined
      this.people.close()
    })
    return chatId
  }

  dispose(): void {
    this.#disposed = true
    this.#keep()
    clearTimeout(this.#timer)
    for (const dispose of this.#disposers.splice(0)) dispose()
    this.#suggestions.peek()?.dispose()
    this.people.dispose()
    this.spaces.dispose()
  }
}
