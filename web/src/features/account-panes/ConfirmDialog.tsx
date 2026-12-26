/**
 * One question before an action, in the kit's alert dialog: Cancel has the
 * focus, and a refusal is said where the question was asked. Its state is a
 * `Confirmation` (`form-model.ts`).
 */

import { Button, Dialog } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { Confirmation } from "./form-model"

export function ConfirmDialog(props: {
  confirmation: Confirmation
  title: string
  description: string
  /** The action's button, and what it says while it runs. */
  action: string
  busyAction: string
  /** Default true. */
  destructive?: boolean
  onConfirm: () => void
}) {
  const busy = () => props.confirmation.form.busy.get()
  const error = () => props.confirmation.form.error.get()
  return (
    <Dialog
      controller={props.confirmation.dialog}
      title={props.title}
      description={props.description}
      closeButton={false}
      footer={
        <>
          <Button onClick={() => props.confirmation.dialog.close("button")} disabled={busy()}>
            Cancel
          </Button>
          <Button
            variant={props.destructive === false ? "primary" : "destructive"}
            onClick={(event) => {
              // The second press of the double click that asked is not the answer.
              if (event.detail < 2) props.onConfirm()
            }}
            disabled={busy()}
          >
            {busy() ? props.busyAction : props.action}
          </Button>
        </>
      }
    >
      <Show when={error()}>
        <p role="alert" {...stylex.attrs(styles.error)}>
          {error()}
        </p>
      </Show>
    </Dialog>
  )
}

const styles = stylex.create({
  error: { margin: 0, fontSize: font.sizeCallout, color: color.red },
})
