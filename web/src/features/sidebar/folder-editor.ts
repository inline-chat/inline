/**
 * Making a folder in the sidebar, or changing one's name and emoji (Mac
 * `RenameSidebarFolderSheet`). Framework-free; `FolderDialog.tsx` draws it.
 */

import { computed, signal, type ReadSignal } from "@inline/reactive"
import { DialogController } from "@inline/ui"
import type { AccountSession, SidebarFolder } from "@inline/view/features"
import { ActionForm } from "../account-panes/form-model"
import { ComposerEmojiPicker } from "../emoji/composer-picker"
import type { EmojiServices } from "../emoji/services"

/** The longest name the server takes. */
export const MAX_FOLDER_TITLE = 80

export class FolderEditor {
  readonly form: ActionForm
  readonly dialog: DialogController
  readonly picker: ComposerEmojiPicker
  /** The folder being changed; undefined for a new one. */
  readonly folder: ReadSignal<SidebarFolder | undefined>
  readonly title = signal("")
  readonly emoji = signal<string | undefined>(undefined)
  /** The name's field, which has the focus first. */
  readonly field = signal<HTMLInputElement | undefined>(undefined)
  readonly canSave: ReadSignal<boolean>
  readonly #folder = signal<SidebarFolder | undefined>(undefined)

  constructor(session: AccountSession, emoji: EmojiServices) {
    this.form = new ActionForm(session)
    this.folder = this.#folder
    this.dialog = new DialogController({
      held: () => this.form.busy.peek(),
      initialFocus: () => {
        const field = this.field.peek()
        if (!field) return undefined
        // The first time the view has yet to fill it in: with nothing to choose, typing would go after the old name.
        field.value = this.title.peek()
        field.select()
        return field
      },
    })
    this.picker = new ComposerEmojiPicker({ services: emoji, onInsert: (value) => this.emoji.set(value), placement: "bottom-start" })
    this.canSave = computed(() => titleOf(this.title.get()).length > 0)
  }

  create(): void {
    this.#open(undefined)
  }

  /** `emoji`: start with choosing one. */
  edit(folder: SidebarFolder, emoji = false): void {
    this.#open(folder)
    if (emoji) this.picker.open()
  }

  #open(folder: SidebarFolder | undefined): void {
    this.form.clearError()
    this.#folder.set(folder)
    this.title.set(folder?.title ?? "")
    this.emoji.set(folder?.emoji)
    this.dialog.open()
  }

  async save(): Promise<void> {
    if (!this.canSave.peek()) return
    const folder = this.#folder.peek()
    const title = titleOf(this.title.peek())
    const emoji = this.emoji.peek()
    if (folder && folder.title === title && folder.emoji === emoji) return this.dialog.close("action")
    const done = folder
      ? await this.form.run({ kind: "updateFolder", folderId: folder.id, title, emoji: emoji ?? null }, "change the folder")
      : await this.form.run({ kind: "createFolder", chatIds: [], title, ...(emoji ? { emoji } : {}) }, "create the folder")
    if (done) this.dialog.close("action")
  }

  dispose(): void {
    this.form.dispose()
    this.picker.dispose()
    this.dialog.dispose()
  }
}

const titleOf = (text: string) => text.trim().replace(/\s+/g, " ")
