/**
 * What is typed and picked on New Thread and Create a Space. The panes come
 * and go with navigation; these forms are the session's (one per page, shared
 * by every pane on it), so leaving a page loses nothing. A form empties once
 * its thread or space is made, and ends with the session. Memory only.
 *
 * The request is the form's too: an answer that arrives after the user left
 * still empties it, so the same thread is not made twice.
 */

import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { batch, computed, signal, untracked, type ReadSignal } from "@inline/reactive"
import type { AccountSession } from "@inline/view/features"
import { createAddPeople, type AddPeopleModel } from "../chat-info/add-people"
import { ActionForm, inviteTokenFrom, SpacesList } from "./form-model"

export class NewThreadForm {
  readonly title = signal("")
  readonly spaces: SpacesList
  readonly #where = signal<SpaceID | undefined>(undefined)
  /**
   * Where the thread goes: Home (private, with the people picked) or a space
   * (every member sees it). A space left since it was chosen is Home again.
   */
  readonly where: ReadSignal<SpaceID | undefined>
  readonly people: AddPeopleModel
  readonly form: ActionForm
  /** The space the page was last opened for. */
  #openedFor: SpaceID | undefined

  constructor(session: AccountSession) {
    this.form = new ActionForm(session)
    this.spaces = new SpacesList(session)
    this.where = computed(() => {
      const chosen = this.#where.get()
      const here = !this.spaces.known.get() || this.spaces.spaces.get().some((space) => space.id === chosen)
      return here ? chosen : undefined
    })
    const excludeMe: ReadonlySet<UserID> = new Set([session.userId])
    this.people = createAddPeople({
      client: session.client,
      spaceId: { get: () => undefined, peek: () => undefined },
      excluded: { get: () => excludeMe, peek: () => excludeMe },
      onAdd: () => {},
      embedded: true,
    })
    this.people.open()
  }

  choose(spaceId: SpaceID | undefined): void {
    this.#where.set(spaceId)
  }

  /** Whether something was filled in that only this window has. */
  get unsaved(): boolean {
    return this.title.peek().trim() !== "" || this.people.pickedIds.peek().length > 0
  }

  /** The page opened, for a space or for none. A space asked for anew is chosen; otherwise the last choice stays. */
  opened(spaceId: SpaceID | undefined): void {
    if (spaceId === undefined || spaceId === this.#openedFor) return
    this.#openedFor = spaceId
    this.#where.set(spaceId)
  }

  /** Make the thread. Resolves to its chat, or undefined (why is in `form.error`). */
  async submit(): Promise<ChatID | undefined> {
    const title = this.title.peek().trim()
    if (!title) {
      this.form.fail("Give the thread a title.")
      return undefined
    }
    const spaceId = this.where.peek()
    const participantIds = spaceId === undefined ? [...this.people.pickedIds.peek()] : []
    const outcome = await this.form.run(
      {
        kind: "createThread",
        title,
        ...(spaceId !== undefined ? { spaceId } : {}),
        ...(participantIds.length > 0 ? { participantIds } : {}),
      },
      "create the thread",
    )
    if (outcome) this.#clear()
    return outcome?.created?.chatId
  }

  #clear(): void {
    this.#openedFor = undefined
    batch(() => {
      this.title.set("")
      this.#where.set(undefined)
      this.people.close()
      this.people.open()
    })
  }

  dispose(): void {
    this.form.dispose()
    this.people.dispose()
    this.spaces.dispose()
  }
}

export class CreateSpaceForm {
  readonly name = signal("")
  /** The invite link pasted under "Have an invite link?". */
  readonly link = signal("")
  readonly form: ActionForm
  readonly joinForm: ActionForm

  constructor(session: AccountSession) {
    this.form = new ActionForm(session)
    this.joinForm = new ActionForm(session)
  }

  /** Whether something was filled in that only this window has. */
  get unsaved(): boolean {
    return this.name.peek().trim() !== "" || this.link.peek().trim() !== ""
  }

  /** Make the space. Resolves to it, or undefined (why is in `form.error`). */
  async create(): Promise<SpaceID | undefined> {
    const name = this.name.peek().trim()
    if (!name) {
      this.form.fail("Give the space a name.")
      return undefined
    }
    const outcome = await this.form.run({ kind: "createSpace", name }, "create the space")
    if (outcome) this.name.set("")
    return outcome?.created?.spaceId
  }

  /** Join with the pasted link. Resolves to what joining made, or undefined (why is in `joinForm.error`). */
  async join(): Promise<{ readonly spaceId?: SpaceID } | undefined> {
    const token = inviteTokenFrom(this.link.peek())
    if (!token) {
      this.joinForm.fail("Paste the invite link you were sent.")
      return undefined
    }
    const outcome = await this.joinForm.run({ kind: "joinSpaceByInvite", token }, "join the space")
    if (!outcome) return undefined
    this.link.set("")
    return outcome.created ?? {}
  }

  dispose(): void {
    this.form.dispose()
    this.joinForm.dispose()
  }
}

/**
 * One session's forms, each made when its page first opens. Made untracked:
 * a pane asks for them, but their effects must not end with that pane.
 */
export class PageForms {
  #newThread: NewThreadForm | undefined
  #createSpace: CreateSpaceForm | undefined

  constructor(private readonly session: AccountSession) {}

  get newThread(): NewThreadForm {
    return (this.#newThread ??= untracked(() => new NewThreadForm(this.session)))
  }

  get createSpace(): CreateSpaceForm {
    return (this.#createSpace ??= untracked(() => new CreateSpaceForm(this.session)))
  }

  get unsaved(): boolean {
    return (this.#newThread?.unsaved ?? false) || (this.#createSpace?.unsaved ?? false)
  }

  dispose(): void {
    this.#newThread?.dispose()
    this.#createSpace?.dispose()
  }
}
