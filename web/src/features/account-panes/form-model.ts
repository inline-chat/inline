/**
 * Models for the account panes (new thread, create space, invitation, space
 * members, profile): framework-free, one per pane, disposed with it.
 *
 * `ActionForm` runs one online account action at a time through the
 * session's store client and follows it to its final result, keeping
 * `busy` and a readable `error`; the view reads both and renders nothing
 * else stateful.
 */

import type { BotSummary, ChatRow, DeviceSession, Intent, MemberRole, MemberRow, ResourceValue, Row, RowKey, SpaceRow, SubId, UserGroupRow, UserRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { computed, effect, signal, untracked, type ReadSignal, type Signal } from "@inline/reactive"
import { DialogController } from "@inline/ui"
import type { AccountSession } from "@inline/view/features"
import { actionHandle, isOnline, type ActionHandle, type ActionOutcome } from "@inline/view/features"

export type ConfirmedOutcome = Extract<ActionOutcome, { status: "confirmed" }>

/** One action at a time, with its busy state and the last error's text. */
export class ActionForm {
  readonly #busy = signal(false)
  readonly #error = signal<string | undefined>(undefined)
  readonly #done = signal(false)
  #disposed = false

  constructor(private readonly session: AccountSession) {}

  get busy(): ReadSignal<boolean> {
    return this.#busy
  }

  get error(): ReadSignal<string | undefined> {
    return this.#error
  }

  /** True after the last action was confirmed, until the next input or action. */
  get done(): ReadSignal<boolean> {
    return this.#done
  }

  clearError(): void {
    if (this.#error.peek() !== undefined) this.#error.set(undefined)
    if (this.#done.peek()) this.#done.set(false)
  }

  /** Show a local validation message. */
  fail(text: string): void {
    this.#error.set(text)
  }

  /**
   * Send `intent` and wait for its final result. Resolves with the confirmed
   * outcome, or undefined after a refusal (whose text is in `error`).
   * `what` names the action after "Couldn't": "create the thread".
   */
  run(intent: Intent, what: string): Promise<ConfirmedOutcome | undefined> {
    const { client, intents } = this.session
    return this.follow(() => actionHandle(client.intent(intent), what, { store: client.store, tracker: intents }), what)
  }

  /** The same for an action the session carries out. */
  async follow(start: () => ActionHandle, what: string): Promise<ConfirmedOutcome | undefined> {
    if (this.#busy.peek() || this.#disposed) return undefined
    this.#busy.set(true)
    this.#error.set(undefined)
    this.#done.set(false)
    try {
      const outcome = await start().outcome
      if (this.#disposed) return undefined
      if (outcome.status === "confirmed") {
        this.#done.set(true)
        return outcome
      }
      this.#error.set(outcome.notice.text === "The server refused it." ? `Couldn't ${what}.` : outcome.notice.text)
      return undefined
    } finally {
      if (!this.#disposed) this.#busy.set(false)
    }
  }

  dispose(): void {
    this.#disposed = true
  }
}

/**
 * Whether what the core answered `sub` with is all there is. Before the account has caught up a device may simply not
 * have a space or a person yet (a new browser), so a page does not say it isn't there.
 */
const caughtUp = (session: AccountSession, sub: SubId): ReadSignal<boolean> => {
  const answered = session.client.store.answered(sub)
  return computed(() => answered.get() && session.coreResource.get()?.connection === "connected")
}

/** Why a list may not be all there is: it is on its way, or could not be loaded. */
const missingOf = (state: ResourceValue | undefined): "loading" | "failed" | undefined => {
  if (state?.kind !== "roster") return "loading"
  return state.complete ? undefined : state.failed ? "failed" : "loading"
}

/** An action that asks first: the alert (`ConfirmDialog`) and the action's own form, whose refusal the alert shows. */
export class Confirmation {
  readonly form: ActionForm
  /** Stays while the action runs: its answer is said there, and the next question would find the form busy. */
  readonly dialog: DialogController
  /** What is typed in the alert, when it asks for a word first. */
  readonly typed = signal("")
  /** The field for the word, which then has the focus instead of Cancel. */
  readonly field = signal<HTMLInputElement | undefined>(undefined)

  /** `word`: to be typed before the action can be pressed. */
  constructor(
    session: AccountSession,
    readonly word?: string,
  ) {
    this.form = new ActionForm(session)
    this.dialog = new DialogController({ role: "alertdialog", held: () => this.form.busy.peek(), ...(word ? { initialFocus: () => this.field.peek() } : {}) })
  }

  ask(): void {
    this.form.clearError()
    this.typed.set("")
    this.dialog.open()
  }

  /** Run what was asked about. The alert closes once it is done, and stays to say why it was not. */
  async confirm<T>(run: (form: ActionForm) => Promise<T | undefined>): Promise<T | undefined> {
    if (this.word !== undefined && this.typed.peek() !== this.word) return undefined
    const outcome = await run(this.form)
    if (outcome !== undefined) this.dialog.close("action")
    return outcome
  }

  dispose(): void {
    this.form.dispose()
    this.dialog.dispose()
  }
}

/** The account's spaces, for a space picker. Subscribes while the pane is open. */
export class SpacesList {
  readonly spaces: ReadSignal<readonly SpaceRow[]>
  /** Whether the core has answered: before, a space missing here may still be one. */
  readonly known: ReadSignal<boolean>
  readonly #unsubscribe: () => void

  constructor(session: AccountSession) {
    const handle = session.client.subscribe({ kind: "spaces" })
    const store = session.client.store
    this.#unsubscribe = () => handle.unsubscribe()
    this.known = store.answered(handle.sub)
    this.spaces = computed(() =>
      handle.list
        .get()
        .map((key: RowKey) => store.rowByKey(key).get() as SpaceRow | undefined)
        .filter((row): row is SpaceRow => row?.kind === "space"),
    )
  }

  dispose(): void {
    this.#unsubscribe()
  }
}

/**
 * Where a thread lives and who sees it (Mac Move Thread and thread
 * visibility): public to its space or private to its participants, and its
 * space or Home. Going private keeps the people in it now.
 */
export class ThreadPlacement {
  readonly form: ActionForm
  readonly chat: ReadSignal<ChatRow | undefined>
  readonly spaces: SpacesList
  /** The viewer's role in the thread's space. */
  readonly role: ReadSignal<MemberRole | undefined>
  readonly #participants: ReadSignal<readonly UserID[]>
  readonly #unsubscribe: () => void

  constructor(
    readonly session: AccountSession,
    readonly chatId: ChatID,
  ) {
    this.form = new ActionForm(session)
    this.spaces = new SpacesList(session)
    const store = session.client.store
    const row = store.row("chat", chatId)
    this.chat = computed(() => row.get() as ChatRow | undefined)
    this.role = computed(() => {
      const spaceId = this.chat.get()?.spaceId
      if (spaceId === undefined) return undefined
      return this.spaceMembers(spaceId).get().find(({ member }) => member.userId === session.userId)?.member.role
    })
    const roster = session.client.subscribe({ kind: "chatParticipants", chatId })
    this.#unsubscribe = () => roster.unsubscribe()
    this.#participants = computed(() =>
      roster.list.get().flatMap((key: RowKey) => {
        const member = store.rowByKey(key).get() as MemberRow | undefined
        return member?.kind === "member" ? [member.userId] : []
      }),
    )
  }

  /** Everyone in the thread's space, for choosing who keeps a private thread. Subscribed on first use. */
  spaceMembers(spaceId: SpaceID): ReadSignal<readonly { member: MemberRow; user: UserRow | undefined }[]> {
    if (this.#members?.spaceId !== spaceId) {
      this.#members?.stop()
      const store = this.session.client.store
      const roster = this.session.client.subscribe({ kind: "spaceMembers", spaceId })
      const list = computed(() =>
        roster.list.get().flatMap((key: RowKey) => {
          const member = store.rowByKey(key).get() as MemberRow | undefined
          if (member?.kind !== "member") return []
          return [{ member, user: store.row("user", member.userId).get() as UserRow | undefined }]
        }),
      )
      this.#members = { spaceId, list, stop: () => roster.unsubscribe() }
    }
    return this.#members.list
  }

  #members: { spaceId: SpaceID; list: ReadSignal<readonly { member: MemberRow; user: UserRow | undefined }[]>; stop: () => void } | undefined

  /** The people in the thread now (empty for a public thread, which has no roster of its own). */
  get participants(): readonly UserID[] {
    return this.#participants.peek()
  }

  /** `form`: the alert's that asked. */
  makePublic(form: ActionForm) {
    return form.run({ kind: "setChatVisibility", chatId: this.chatId, isPublic: true }, "make the thread public")
  }

  /** Private to these people (the server keeps the one who asks). */
  makePrivate(participantIds: readonly UserID[]) {
    return this.form.run(
      { kind: "setChatVisibility", chatId: this.chatId, isPublic: false, participantIds: [...participantIds] },
      "make the thread private",
    )
  }

  /** To a space, or Home when undefined. */
  move(spaceId: SpaceID | undefined) {
    return this.form.run({ kind: "moveThread", chatId: this.chatId, ...(spaceId !== undefined ? { spaceId } : {}) }, "move the thread")
  }

  dispose(): void {
    this.#unsubscribe()
    this.#members?.stop()
    this.spaces.dispose()
    this.form.dispose()
  }
}

/**
 * A thread's title and icon while somebody edits them (Mac Edit Thread). Chat
 * info keeps it: its form is gone while another tab shows. What was not
 * touched follows the thread; what was stays when somebody else renames it.
 */
export class ThreadDraft {
  readonly form: ActionForm
  readonly title: ReadSignal<string>
  /** Empty for none. */
  readonly emoji: ReadSignal<string>
  /** What the thread has now. */
  readonly saved: ReadSignal<{ readonly title: string; readonly emoji: string }>
  /** Whether Save has something to save. A thread keeps some title, as on the Mac. */
  readonly savable: ReadSignal<boolean>
  readonly #title = signal<string | undefined>(undefined)
  readonly #emoji = signal<string | undefined>(undefined)

  constructor(
    session: AccountSession,
    private readonly chatId: ChatID,
  ) {
    this.form = new ActionForm(session)
    const row = session.client.store.row("chat", chatId)
    this.saved = computed(() => {
      const chat = row.get() as ChatRow | undefined
      return { title: chat?.title ?? "", emoji: chat?.emoji ?? "" }
    })
    this.title = computed(() => this.#title.get() ?? this.saved.get().title)
    this.emoji = computed(() => this.#emoji.get() ?? this.saved.get().emoji)
    this.savable = computed(() => {
      const saved = this.saved.get()
      const title = this.title.get().trim()
      return title !== "" && (title !== saved.title || this.emoji.get() !== saved.emoji)
    })
  }

  /** Whether leaving would lose something, savable or not. */
  get unsaved(): boolean {
    const saved = this.saved.peek()
    return this.title.peek() !== saved.title || this.emoji.peek() !== saved.emoji
  }

  setTitle(text: string): void {
    this.form.clearError()
    this.#title.set(text)
  }

  setEmoji(emoji: string): void {
    this.form.clearError()
    this.#emoji.set(emoji)
  }

  async save(): Promise<boolean> {
    if (!this.savable.peek()) return false
    const intent = { kind: "updateChatInfo", chatId: this.chatId, title: this.title.peek().trim(), emoji: this.emoji.peek() } as const
    if (!(await this.form.run(intent, "rename the thread"))) return false
    this.#title.set(undefined)
    this.#emoji.set(undefined)
    return true
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type ProfileField = "firstName" | "lastName" | "username" | "bio"

/**
 * The account's name, username and bio while somebody edits them. The session
 * keeps it (`PageForms`), so leaving Settings loses nothing. As with
 * `ThreadDraft`, what was not touched follows the account.
 */
export class ProfileDraft {
  readonly form: ActionForm
  /** The photo's own request: it is saved when it is picked. */
  readonly photo: ActionForm
  /** Whether Save has something to save. */
  readonly changed: ReadSignal<boolean>
  readonly #typed = signal<Partial<Record<ProfileField, string>>>({})

  constructor(private readonly session: AccountSession) {
    this.form = new ActionForm(session)
    this.photo = new ActionForm(session)
    this.changed = computed(() => {
      const typed = this.#typed.get()
      return (Object.keys(typed) as ProfileField[]).some((field) => typed[field] !== this.#saved(field))
    })
  }

  value(field: ProfileField): string {
    return this.#typed.get()[field] ?? this.#saved(field)
  }

  set(field: ProfileField, text: string): void {
    this.form.clearError()
    this.#typed.set({ ...this.#typed.peek(), [field]: text })
    this.#letGo()
  }

  /** The page opens: what an earlier visit ended with is not news. */
  shown(): void {
    for (const form of [this.form, this.photo]) if (!form.busy.peek()) form.clearError()
    this.#letGo()
  }

  /** A field that says what the account has follows it again. */
  #letGo(): void {
    const typed = this.#typed.peek()
    const kept = Object.entries(typed).filter(([field, text]) => text !== untracked(() => this.#saved(field as ProfileField)))
    if (kept.length < Object.keys(typed).length) this.#typed.set(Object.fromEntries(kept))
  }

  get unsaved(): boolean {
    return this.changed.peek()
  }

  /** Resolves to true once the server has it. Only what changed is sent: a bio this device has not seen yet stays. */
  async save(): Promise<boolean> {
    const typed = this.#typed.peek()
    const changes: Partial<Record<ProfileField, string>> = {}
    for (const field of Object.keys(typed) as ProfileField[]) {
      const text = typed[field]!.trim().replace(field === "username" ? /^@/ : "", "")
      if (text !== untracked(() => this.#saved(field))) changes[field] = text
    }
    if (changes.firstName === "") return this.#refuse("Enter a first name.")
    // A username can be changed, not taken away.
    if (changes.username === "") return this.#refuse("Enter a username.")
    if (Object.keys(changes).length > 0 && !(await this.form.run({ kind: "updateProfile", ...changes }, "save your profile"))) return false
    // What was typed since stays typed.
    const now = this.#typed.peek()
    this.#typed.set(Object.fromEntries(Object.entries(now).filter(([field, text]) => text !== typed[field as ProfileField])))
    return true
  }

  setPhoto(file: File) {
    return this.photo.run({ kind: "setProfilePhoto", file, fileName: file.name, mimeType: file.type || "image/jpeg" }, "change your photo")
  }

  removePhoto() {
    return this.photo.run({ kind: "removeProfilePhoto" }, "remove your photo")
  }

  dispose(): void {
    this.form.dispose()
    this.photo.dispose()
  }

  #saved(field: ProfileField): string {
    return this.session.me.get()?.[field] ?? ""
  }

  #refuse(text: string): false {
    this.form.fail(text)
    return false
  }
}

/** A space's user groups (Mac User Groups settings): listed, created, edited and deleted by admins. */
export class SpaceGroups {
  readonly form: ActionForm
  readonly groups: ReadSignal<readonly UserGroupRow[]>
  /** The list may not be all of them: it is on its way, or could not be loaded. */
  readonly missing: ReadSignal<"loading" | "failed" | undefined>
  readonly #unsubscribe: () => void

  constructor(
    session: AccountSession,
    readonly spaceId: SpaceID,
  ) {
    this.form = new ActionForm(session)
    const handle = session.client.subscribe({ kind: "userGroups", spaceId })
    this.#unsubscribe = () => handle.unsubscribe()
    const store = session.client.store
    this.groups = computed(() =>
      handle.list.get().flatMap((key: RowKey) => {
        const row = store.rowByKey(key).get() as UserGroupRow | undefined
        return row?.kind === "userGroup" ? [row] : []
      }),
    )
    this.missing = computed(() => missingOf(handle.resource.get()))
  }

  /** Create (no `groupId`) or update a group. Resolves true when the server took it. */
  async save(groupId: string | undefined, name: string, userIds: readonly UserID[]): Promise<boolean> {
    const trimmed = name.trim()
    if (!trimmed) {
      this.form.fail("Give the group a name.")
      return false
    }
    const outcome = groupId
      ? await this.form.run({ kind: "updateUserGroup", groupId, name: trimmed, userIds: [...userIds] }, "save the group")
      : await this.form.run({ kind: "createUserGroup", spaceId: this.spaceId, name: trimmed, userIds: [...userIds] }, "create the group")
    return outcome !== undefined
  }

  dispose(): void {
    this.#unsubscribe()
    this.form.dispose()
  }
}

/**
 * A list only the server has: asked for once connected (a settings page opened
 * at startup comes before the connection), and again by hand after a refusal,
 * which `load` keeps.
 */
export class ServerList<T> {
  readonly rows = signal<readonly T[] | undefined>(undefined)
  readonly load: ActionForm
  /** No network, so there is nothing to wait for. */
  readonly offline: ReadSignal<boolean>
  readonly #fetch: (form: ActionForm) => Promise<readonly T[] | undefined>
  readonly #stop: () => void

  constructor(session: AccountSession, fetch: (form: ActionForm) => Promise<readonly T[] | undefined>) {
    this.load = new ActionForm(session)
    this.#fetch = fetch
    this.offline = computed(() => session.coreResource.get()?.connection === "waitingForNetwork")
    this.#stop = effect(() => {
      if (isOnline(session.coreResource.get()?.connection) && this.rows.peek() === undefined) void untracked(() => this.refresh())
    })
  }

  async refresh(): Promise<void> {
    if (this.load.busy.peek()) return
    const before = this.rows.peek()
    const rows = await this.#fetch(this.load)
    // Not over what was changed here meanwhile.
    if (rows && this.rows.peek() === before) this.rows.set(rows)
  }

  /** A page shows it again: what is here, and then what the server says now. */
  shown(): void {
    if (this.rows.peek()) void this.refresh()
  }

  dispose(): void {
    this.#stop()
    this.load.dispose()
  }
}

const BOT_USERNAME = /^[A-Za-z0-9_]*bot$/i

/**
 * The bots this account made (Mac Settings > Bots): listed from the server,
 * made with a name and a username ending in "bot", their token shown on
 * request (or replaced, which revokes the old one), deleted.
 */
export class BotList {
  readonly form: ActionForm
  readonly list: ServerList<BotSummary>
  /** The token on screen, for one bot at a time. */
  readonly token = signal<{ botUserId: UserID; token: string } | undefined>(undefined)

  constructor(session: AccountSession) {
    this.form = new ActionForm(session)
    this.list = new ServerList(session, async (form) => {
      const outcome = await form.run({ kind: "listBots" }, "load your bots")
      return outcome && (outcome.bots ?? [])
    })
  }

  get bots(): Signal<readonly BotSummary[] | undefined> {
    return this.list.rows
  }

  async create(name: string, username: string): Promise<boolean> {
    const handle = username.trim().replace(/^@/, "")
    if (!name.trim()) {
      this.form.fail("Give the bot a name.")
      return false
    }
    if (!BOT_USERNAME.test(handle)) {
      this.form.fail("The username ends in \u201cbot\u201d and has only letters, digits and underscores.")
      return false
    }
    const outcome = await this.form.run({ kind: "createBot", name: name.trim(), username: handle }, "create the bot")
    if (!outcome) return false
    const made = outcome.bots?.[0]
    if (made) {
      const bots = this.bots.peek()
      if (bots) this.bots.set([...bots, made])
      // The other bots are not here yet: ask for all of them.
      else void this.list.refresh()
      if (outcome.token) this.token.set({ botUserId: made.userId, token: outcome.token })
    }
    return true
  }

  async reveal(botUserId: UserID): Promise<void> {
    this.#show(botUserId, await this.form.run({ kind: "revealBotToken", botUserId }, "show the token"))
  }

  /** A new token, shown at once. `form`: the question's. */
  async rotate(form: ActionForm, botUserId: UserID): Promise<ConfirmedOutcome | undefined> {
    return this.#show(botUserId, await form.run({ kind: "rotateBotToken", botUserId }, "replace the token"))
  }

  #show(botUserId: UserID, outcome: ConfirmedOutcome | undefined): ConfirmedOutcome | undefined {
    if (outcome?.token) this.token.set({ botUserId, token: outcome.token })
    return outcome
  }

  /** Its page opens: an earlier refusal is not news. */
  shown(): void {
    if (!this.form.busy.peek()) this.form.clearError()
    this.list.shown()
  }

  hideToken(): void {
    this.token.set(undefined)
  }

  /** Rename the bot or change its username (Mac bot profile editor). Resolves true once the server has it. */
  async update(botUserId: UserID, name: string, username: string): Promise<boolean> {
    const current = this.bots.peek()?.find((bot) => bot.userId === botUserId)
    const handle = username.trim().replace(/^@/, "")
    if (!name.trim()) {
      this.form.fail("Give the bot a name.")
      return false
    }
    if (!BOT_USERNAME.test(handle)) {
      this.form.fail("The username ends in \u201cbot\u201d and has only letters, digits and underscores.")
      return false
    }
    const changes = {
      ...(name.trim() !== current?.name ? { name: name.trim() } : {}),
      ...(handle.toLowerCase() !== (current?.username ?? "").toLowerCase() ? { username: handle } : {}),
    }
    if (Object.keys(changes).length === 0) return true
    return this.#updated(botUserId, await this.form.run({ kind: "updateBot", botUserId, ...changes }, "update the bot"))
  }

  /** A new photo for the bot. */
  async setPhoto(botUserId: UserID, file: File): Promise<boolean> {
    const photo = { file, fileName: file.name || "photo.jpg", mimeType: file.type || "image/jpeg" }
    return this.#updated(botUserId, await this.form.run({ kind: "updateBot", botUserId, photo }, "change the bot's photo"))
  }

  #updated(botUserId: UserID, outcome: Awaited<ReturnType<ActionForm["run"]>>): boolean {
    if (!outcome) return false
    const bot = outcome.bots?.[0]
    if (bot) this.bots.set((this.bots.peek() ?? []).map((each) => (each.userId === botUserId ? bot : each)))
    return true
  }

  /** Delete the bot. `form`: the question's. */
  async remove(form: ActionForm, botUserId: UserID): Promise<ConfirmedOutcome | undefined> {
    const outcome = await form.run({ kind: "deleteBot", botUserId }, "delete the bot")
    if (!outcome) return undefined
    this.bots.set((this.bots.peek() ?? []).filter((bot) => bot.userId !== botUserId))
    if (this.token.peek()?.botUserId === botUserId) this.token.set(undefined)
    return outcome
  }

  dispose(): void {
    this.list.dispose()
    this.form.dispose()
    this.token.set(undefined)
  }
}

/** One person's row, subscribed while the pane is open. */
export class UserProfile {
  readonly user: ReadSignal<UserRow | undefined>
  /** Whether a person missing here is not there at all (`caughtUp`). */
  readonly known: ReadSignal<boolean>
  /** Whether the page is about to show: not before the device has said if it has a chat with them, nor when it has (`onDirectChat`). */
  readonly ready: ReadSignal<boolean>
  readonly #ready = signal(false)
  readonly #unsubscribe: () => void
  readonly #stop: () => void

  /** `onDirectChat`: the device has a chat with them as the page opens. One that is made later is the business of what made it. */
  constructor(session: AccountSession, userId: UserID, onDirectChat: (chatId: ChatID) => void) {
    const { store } = session.client
    const handle = session.client.subscribe({ kind: "user", userId })
    this.#unsubscribe = () => handle.unsubscribe()
    this.known = caughtUp(session, handle.sub)
    this.ready = this.#ready
    const row = store.rowByKey(rowKey("user", userId))
    this.user = computed(() => row.get() as UserRow | undefined)
    const answered = store.answered(handle.sub)
    let decided = false
    this.#stop = effect(() => {
      if (!answered.get() || decided) return
      decided = true
      untracked(() => {
        const dialog = handle.list
          .peek()
          .map((key) => store.rowByKey(key).peek() as Row | undefined)
          .find((each) => each?.kind === "dialog")
        if (dialog) onDirectChat(dialog.chatId)
        else this.#ready.set(true)
      })
    })
  }

  dispose(): void {
    this.#stop()
    this.#unsubscribe()
  }
}

const roleRank = (member: MemberRow): number => (member.role === "owner" ? 0 : member.role === "admin" ? 1 : 2)

/** One space's row and its invite link, loaded on request. */
export class SpaceInvites {
  readonly space: ReadSignal<SpaceRow | undefined>
  /** Whether a space missing here is not there at all (`caughtUp`). */
  readonly known: ReadSignal<boolean>
  readonly link = signal<string | undefined>(undefined)
  /** The invite link's request. */
  readonly form: ActionForm
  /** The email invitation's request, apart so one does not block the other. */
  readonly emailForm: ActionForm
  readonly invited = signal<readonly string[]>([])
  /** The space's members with their user rows: the owner, the admins, then the others, each as the core lists them. */
  readonly members: ReadSignal<readonly { member: MemberRow; user: UserRow | undefined }[]>
  /** The list is not all here: it is on its way, or could not be loaded. */
  readonly membersMissing: ReadSignal<"loading" | "failed" | undefined>
  /** Role changes and removals (admins and the owner). */
  readonly memberForm: ActionForm
  readonly #unsubscribe: () => void

  constructor(
    session: AccountSession,
    readonly spaceId: SpaceID,
  ) {
    this.form = new ActionForm(session)
    this.emailForm = new ActionForm(session)
    this.memberForm = new ActionForm(session)
    const handle = session.client.subscribe({ kind: "spaces" })
    const roster = session.client.subscribe({ kind: "spaceMembers", spaceId })
    this.#unsubscribe = () => {
      handle.unsubscribe()
      roster.unsubscribe()
    }
    const store = session.client.store
    this.known = caughtUp(session, handle.sub)
    const row = store.rowByKey(rowKey("space", spaceId))
    this.space = computed(() => row.get() as SpaceRow | undefined)
    this.members = computed(() =>
      roster.list
        .get()
        .map((key) => store.rowByKey(key).get())
        .filter((value): value is MemberRow => (value as MemberRow | undefined)?.kind === "member")
        .map((member) => ({ member, user: store.rowByKey(rowKey("user", member.userId)).get() as UserRow | undefined }))
        .sort((left, right) => roleRank(left.member) - roleRank(right.member)),
    )
    this.membersMissing = computed(() => missingOf(roster.resource.get()))
  }

  /** True after the server said the space has no invite link (an admin may create one). */
  readonly noLink = signal(false)

  /** Show the link; with `create`, turn one on when there is none (admins). */
  async loadLink(create = false): Promise<void> {
    const outcome = await this.form.run(
      { kind: "spaceInviteLink", spaceId: this.spaceId, ...(create ? { create: true } : {}) },
      create ? "create the invite link" : "get the invite link",
    )
    if (!outcome) return
    if (outcome.link) this.link.set(outcome.link)
    this.noLink.set(!outcome.link)
  }

  async inviteEmail(email: string): Promise<boolean> {
    const value = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      this.emailForm.fail("Enter a valid email address.")
      return false
    }
    const outcome = await this.emailForm.run({ kind: "inviteToSpace", spaceId: this.spaceId, email: value }, "send the invitation")
    if (!outcome) return false
    this.invited.set([...this.invited.peek(), value])
    return true
  }

  dispose(): void {
    this.form.dispose()
    this.emailForm.dispose()
    this.memberForm.dispose()
    this.#unsubscribe()
  }
}

/** The token of an invite link or a bare token, or undefined. */
export const inviteTokenFrom = (value: string): string | undefined => {
  const text = value.trim()
  if (!text) return undefined
  const match = /\/(?:invite|join)\/([A-Za-z0-9_-]{6,256})\/?(?:[?#].*)?$/.exec(text)
  if (match) return match[1]
  return /^[A-Za-z0-9_-]{6,256}$/.test(text) ? text : undefined
}

/** The account's signed-in devices: loaded when made, refreshed after a sign-out. */
export class DeviceList {
  readonly list: ServerList<DeviceSession>
  /** Every device but this one. */
  readonly others: ReadSignal<readonly DeviceSession[] | undefined> = computed(() => this.list.rows.get()?.filter((device) => !device.current))
  #stopWaiting: (() => void) | undefined

  constructor(session: AccountSession) {
    this.list = new ServerList(session, async (form) => (await form.run({ kind: "listSessions" }, "list your devices"))?.sessions)
  }

  /** `form`: the question's. */
  async signOut(form: ActionForm, sessionId: string): Promise<ConfirmedOutcome | undefined> {
    const outcome = await form.run({ kind: "revokeSession", sessionId }, "sign the device out")
    if (outcome) this.list.rows.set((this.list.rows.peek() ?? []).filter((device) => device.id !== sessionId))
    else this.#refreshOnReturn()
    return outcome
  }

  shown(): void {
    this.list.shown()
  }

  /** A refusal may mean confirming from an email, which happens in another tab. */
  #refreshOnReturn(): void {
    this.#stopWaiting?.()
    const returned = () => {
      this.#stopWaiting?.()
      void this.list.refresh()
    }
    window.addEventListener("focus", returned)
    this.#stopWaiting = () => {
      window.removeEventListener("focus", returned)
      this.#stopWaiting = undefined
    }
  }

  dispose(): void {
    this.#stopWaiting?.()
    this.list.dispose()
  }
}
