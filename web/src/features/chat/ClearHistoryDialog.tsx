/**
 * The "Delete History for Everyone" dialog (`clear-history.ts`). The toolbar
 * loads this module when Delete History is chosen and mounts
 * `ClearHistoryLauncher`, which opens the dialog at once.
 */

import type { ChatID } from "@inline/ids"
import { attach, createModel } from "@inline/reactive/solid"
import { DialogController } from "@inline/ui"
import type { AccountSession } from "@inline/view/features"
import { Button, Dialog, holdWhileBusy, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createUniqueId, For, Show } from "solid-js"
import { ClearHistoryForm, HISTORY_RANGES, MAX_KEEP_DAYS } from "./clear-history"

/** A fresh dialog, open from its first frame (mount a new one for each Delete History). */
export function ClearHistoryLauncher(props: { session: AccountSession; chatId: ChatID; chatTitle: string; onDone: () => void }) {
  const controller = createModel(() => new DialogController({ role: "alertdialog" }))
  // A launcher lives for one Delete History of one chat: its session and chat do not change.
  const form = createModel(() => new ClearHistoryForm(props.session, props.chatId))
  // Open once in the document, after the dialog's own element is attached (its part attaches after this one).
  const openOnMount = () => queueMicrotask(() => controller.open())
  return (
    <span ref={attach(openOnMount)} {...stylex.attrs(styles.host)}>
      <ClearHistoryDialog controller={controller} form={form} chatTitle={props.chatTitle} onDone={() => props.onDone()} />
    </span>
  )
}

export function ClearHistoryDialog(props: { controller: DialogController; form: ClearHistoryForm; chatTitle: string; onDone: () => void }) {
  const busy = () => props.form.busy.get()
  const error = () => props.form.error.get()
  const name = createUniqueId()
  return (
    <Dialog
      controller={props.controller}
      title="Delete History for Everyone"
      description={props.chatTitle}
      footer={
        <>
          <Button onClick={() => props.controller.close("button")} busy={busy()}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            busy={busy()}
            onClick={() =>
              void props.form.submit().then((done) => {
                if (!done) return
                props.controller.close("action")
                props.onDone()
              })
            }
          >
            {busy() ? "Deleting…" : props.form.confirming.get() ? "Delete History" : "Delete…"}
          </Button>
        </>
      }
    >
      <fieldset {...stylex.attrs(styles.group)}>
        <legend {...stylex.attrs(styles.legend)}>Range</legend>
        <For each={HISTORY_RANGES}>
          {(choice) => (
            <label {...sx(styles.option, busy() && styles.busy)}>
              <input
                ref={attach(holdWhileBusy)}
                type="radio"
                name={name}
                checked={props.form.range.get() === choice.range}
                aria-disabled={busy() ? "true" : undefined}
                onChange={() => props.form.setRange(choice.range)}
              />
              {choice.label}
            </label>
          )}
        </For>
      </fieldset>
      <Show when={props.form.range.get() === "custom"}>
        <label {...sx(styles.option, busy() && styles.busy)}>
          Keep last
          {/* Uncontrolled while typing (a cleared field is not 1); a whole number of days counts, and leaving the field shows what will be sent. */}
          <input
            type="number"
            min={1}
            max={MAX_KEEP_DAYS}
            defaultValue={props.form.customDays.peek()}
            readonly={busy()}
            aria-disabled={busy() ? "true" : undefined}
            onInput={(event) => {
              const days = event.currentTarget.valueAsNumber
              if (Number.isFinite(days) && days >= 1) props.form.setCustomDays(days)
            }}
            onBlur={(event) => {
              event.currentTarget.value = String(props.form.customDays.peek())
            }}
            {...stylex.attrs(styles.days)}
          />
          days
        </label>
      </Show>
      <label {...sx(styles.option, busy() && styles.busy)}>
        <input
          ref={attach(holdWhileBusy)}
          type="checkbox"
          checked={props.form.deleteReplyThreads.get()}
          aria-disabled={busy() ? "true" : undefined}
          onChange={(event) => props.form.setDeleteReplyThreads(event.currentTarget.checked)}
        />
        Delete reply threads
      </label>
      <Show when={props.form.confirming.get() && !error()}>
        <p role="alert" {...stylex.attrs(styles.warning)}>
          {props.form.confirmation.get()}
        </p>
      </Show>
      <Show when={error()}>
        <p role="alert" {...stylex.attrs(styles.error)}>
          {error()}
        </p>
      </Show>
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
  busy: { opacity: 0.5 },
  days: { inlineSize: "80px", fontSize: font.sizeBody },
  warning: { marginBlock: `${space.sm} 0`, fontSize: font.sizeCallout, color: color.secondaryLabel },
  error: { marginBlock: `${space.sm} 0`, fontSize: font.sizeCallout, color: color.red },
})
