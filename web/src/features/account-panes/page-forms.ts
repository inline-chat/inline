/**
 * What is typed and picked on New Thread (`features/new-thread`), Create a Space and Settings > Account. The panes come
 * and go with navigation; these forms are the session's (one per page, shared
 * by every pane on it), so leaving a page loses nothing. A form empties once
 * its thread or space is made, and ends with the session. Memory only, except
 * New Thread with `keeping`.
 *
 * The request is the form's too: an answer that arrives after the user left
 * still empties it, so the same thread is not made twice.
 */

import type { SpaceID } from "@inline/ids"
import { signal, untracked } from "@inline/reactive"
import type { AccountSession } from "@inline/view/features"
import { NewThread, type NewThreadKeeping } from "../new-thread/new-thread"
import { ActionForm, inviteTokenFrom, ProfileDraft } from "./form-model"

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
  #newThread: NewThread | undefined
  #createSpace: CreateSpaceForm | undefined
  #profile: ProfileDraft | undefined

  constructor(
    private readonly session: AccountSession,
    private readonly keeping?: NewThreadKeeping,
  ) {}

  get newThread(): NewThread {
    return (this.#newThread ??= untracked(() => new NewThread(this.session, this.keeping)))
  }

  get createSpace(): CreateSpaceForm {
    return (this.#createSpace ??= untracked(() => new CreateSpaceForm(this.session)))
  }

  get profile(): ProfileDraft {
    return (this.#profile ??= untracked(() => new ProfileDraft(this.session)))
  }

  get unsaved(): boolean {
    return (this.#newThread?.unsaved ?? false) || (this.#createSpace?.unsaved ?? false) || (this.#profile?.unsaved ?? false)
  }

  dispose(): void {
    this.#newThread?.dispose()
    this.#createSpace?.dispose()
    this.#profile?.dispose()
  }
}
