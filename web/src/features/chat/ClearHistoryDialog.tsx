/**
 * The "Delete History for Everyone" dialog (`clear-history.ts`). The toolbar
 * loads this module when Delete History is chosen and mounts
 * `ClearHistoryLauncher`, which opens the dialog at once.
 */

import type { ChatID } from "@inline/ids"
import { useModel, useSignal } from "@inline/reactive/react"
import { DialogController } from "@inline/ui"
import type { AccountSession } from "@inline/view/features"
import { Button, Dialog } from "@inline/ui/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { useId } from "react"
import { ClearHistoryForm, HISTORY_RANGES, MAX_KEEP_DAYS } from "./clear-history"

/** A fresh dialog, open from its first frame (mount it with a new `key` for each Delete History). */
export function ClearHistoryLauncher(props: { session: AccountSession; chatId: ChatID; chatTitle: string; onDone: () => void }) {
  const controller = useModel(() => new DialogController({ role: "alertdialog" }))
  const form = useModel(() => new ClearHistoryForm(props.session, props.chatId), [props.session, props.chatId])
  // Open once mounted: a ref callback (stable, so it runs once), after the dialog's own element is attached.
  const openOnMount = useModel(
    () => (element: HTMLElement | null) => {
      if (element) queueMicrotask(() => controller.open())
    },
    [controller],
  )
  return (
    <span ref={openOnMount} {...stylex.props(styles.host)}>
      <ClearHistoryDialog controller={controller} form={form} chatTitle={props.chatTitle} onDone={props.onDone} />
    </span>
  )
}

export function ClearHistoryDialog(props: { controller: DialogController; form: ClearHistoryForm; chatTitle: string; onDone: () => void }) {
  const { form, controller } = props
  const range = useSignal(form.range)
  const customDays = useSignal(form.customDays)
  const replies = useSignal(form.deleteReplyThreads)
  const confirming = useSignal(form.confirming)
  const confirmation = useSignal(form.confirmation)
  const busy = useSignal(form.busy)
  const error = useSignal(form.error)
  const name = useId()
  return (
    <Dialog
      controller={controller}
      title="Delete History for Everyone"
      description={props.chatTitle}
      footer={
        <>
          <Button onClick={() => controller.close("button")} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() =>
              void form.submit().then((done) => {
                if (!done) return
                controller.close("action")
                props.onDone()
              })
            }
          >
            {busy ? "Deleting…" : confirming ? "Delete History" : "Delete…"}
          </Button>
        </>
      }
    >
      <fieldset {...stylex.props(styles.group)}>
        <legend {...stylex.props(styles.legend)}>Range</legend>
        {HISTORY_RANGES.map((choice) => (
          <label key={choice.range} {...stylex.props(styles.option)}>
            <input type="radio" name={name} checked={range === choice.range} disabled={busy} onChange={() => form.setRange(choice.range)} />
            {choice.label}
          </label>
        ))}
      </fieldset>
      {range === "custom" ? (
        <label {...stylex.props(styles.option)}>
          Keep last
          {/* Uncontrolled while typing (a cleared field is not 1); a whole number of days counts, and leaving the field shows what will be sent. */}
          <input
            type="number"
            min={1}
            max={MAX_KEEP_DAYS}
            defaultValue={customDays}
            disabled={busy}
            onChange={(event) => {
              const days = event.currentTarget.valueAsNumber
              if (Number.isFinite(days) && days >= 1) form.setCustomDays(days)
            }}
            onBlur={(event) => {
              event.currentTarget.value = String(form.customDays.peek())
            }}
            {...stylex.props(styles.days)}
          />
          days
        </label>
      ) : null}
      <label {...stylex.props(styles.option)}>
        <input type="checkbox" checked={replies} disabled={busy} onChange={(event) => form.setDeleteReplyThreads(event.currentTarget.checked)} />
        Delete reply threads
      </label>
      {confirming && !error ? (
        <p role="alert" {...stylex.props(styles.warning)}>
          {confirmation}
        </p>
      ) : null}
      {error ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {error}
        </p>
      ) : null}
    </Dialog>
  )
}

const styles = stylex.create({
  host: { display: "contents" },
  group: { borderWidth: 0, borderStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: space.xs },
  legend: {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
  option: { display: "flex", alignItems: "center", gap: space.sm, marginBlockStart: space.xs, fontSize: font.sizeBody, color: color.label },
  days: { inlineSize: "80px", fontSize: font.sizeBody },
  warning: { marginBlock: `${space.sm} 0`, fontSize: font.sizeCallout, color: color.secondaryLabel },
  error: { marginBlock: `${space.sm} 0`, fontSize: font.sizeCallout, color: color.red },
})
