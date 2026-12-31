/** A folder's name and emoji (`folder-editor.ts`). */

import { attach } from "@inline/reactive/solid"
import { Button, Dialog, holdWhileBusy, sx, TextField, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createUniqueId, Show } from "solid-js"
import { ComposerEmojiPopover } from "../emoji/ComposerEmojiButton"
import { MAX_FOLDER_TITLE, type FolderEditor } from "./folder-editor"
import { FolderIcon } from "./icons"

export function FolderDialog(props: { editor: FolderEditor }) {
  const id = createUniqueId()
  const busy = () => props.editor.form.busy.get()
  const isNew = () => props.editor.folder.get() === undefined
  return (
    <Dialog
      controller={props.editor.dialog}
      title={isNew() ? "New Folder" : "Rename Folder"}
      closeButton={false}
      footer={
        <>
          <Button onClick={() => props.editor.dialog.close("button")} busy={busy()}>
            Cancel
          </Button>
          <Button type="submit" form={id} variant="primary" busy={busy()} disabled={!props.editor.canSave.get()}>
            {isNew() ? "Create" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id={id}
        onSubmit={(event) => {
          event.preventDefault()
          void props.editor.save()
        }}
        {...stylex.attrs(styles.form)}
      >
        <button
          type="button"
          ref={[attach(holdWhileBusy), attach(props.editor.picker.trigger)]}
          aria-label="Folder emoji"
          title="Choose an emoji for this folder"
          aria-disabled={busy() ? "true" : undefined}
          {...sx(styles.emoji, busy() && styles.busy)}
        >
          <Show when={props.editor.emoji.get()} fallback={<FolderIcon size={18} />}>
            {(emoji) => <ThreadAvatar size={24} emoji={emoji()} bare />}
          </Show>
        </button>
        <TextField
          ref={attach((element: HTMLInputElement) => props.editor.field.set(element))}
          label="Folder name"
          hideLabel
          placeholder="Folder name"
          autocomplete="off"
          maxlength={MAX_FOLDER_TITLE}
          value={props.editor.title.get()}
          onInput={(event) => props.editor.title.set(event.currentTarget.value)}
          busy={busy()}
          style={styles.name}
        />
      </form>
      <Show when={props.editor.form.error.get()}>
        {(error) => (
          <p role="alert" {...stylex.attrs(styles.error)}>
            {error()}
          </p>
        )}
      </Show>
      <ComposerEmojiPopover controller={props.editor.picker} />
    </Dialog>
  )
}

const styles = stylex.create({
  form: { display: "flex", alignItems: "center", gap: space.sm },
  emoji: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: size.control,
    blockSize: size.control,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.control,
    color: color.secondaryLabel,
    backgroundColor: { default: color.controlHover, ":hover": color.controlPressed },
    cursor: "default",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  busy: { opacity: 0.5 },
  name: { flexGrow: 1 },
  error: { marginBlock: `${space.sm} 0`, marginInline: 0, fontSize: font.sizeCallout, color: color.red },
})
