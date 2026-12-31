/**
 * The account's own settings, as Settings shows them: each is saved at once
 * through the core and comes back from the server to every device.
 *
 * `NotificationModePicker` is which messages notify you on every device (the
 * Mac's notification popover): a native radio group, so arrow keys move the
 * choice and assistive technology reads it as one; the change is saved at
 * once through the core and comes back from the server to every device.
 */

import type { SettingsRow } from "@inline/core-protocol"
import { effect, signal, type ReadSignal } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { SegmentedControl, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { ACCOUNT_NOTIFICATION_CHOICES, AccountSettings, type AccountSession, type ActionHandle } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import { Note, SettingSwitch, type RowIds } from "../settings/Rows"
import * as stylex from "@stylexjs/stylex"
import { createSignal, createUniqueId, For, Show, untrack } from "solid-js"

export function NotificationModePicker(props: { session: AccountSession }) {
  // The session is fixed for the signed-in shell's life.
  const settings = createModel(() => new AccountSettings(props.session))
  // View-local: a refusal's words until the next choice.
  const [error, setError] = createSignal<string | undefined>(undefined)
  const name = createUniqueId()
  // Until the server has said it, none is chosen: any would be a guess, and a press on it would wait for the answer.
  const known = () => settings.row.get() !== undefined
  return (
    <fieldset disabled={!known()} aria-busy={known() ? undefined : "true"} {...sx(styles.group, !known() && styles.waiting)}>
      <legend {...stylex.attrs(styles.legend)}>Notify me about</legend>
      <For each={ACCOUNT_NOTIFICATION_CHOICES}>
        {(choice) => (
          <Choice
            name={name}
            choice={choice}
            checked={known() && settings.notificationMode.get() === choice.mode}
            onChoose={() => {
              setError(undefined)
              void settings.setNotificationMode(choice.mode).outcome.then((outcome) => {
                if (outcome.status === "rejected") setError(outcome.notice.text)
              })
            }}
          />
        )}
      </For>
      <Show when={error()}>
        <p role="alert" {...stylex.attrs(styles.error)}>
          {error()}
        </p>
      </Show>
    </fieldset>
  )
}

function Choice(props: { name: string; choice: (typeof ACCOUNT_NOTIFICATION_CHOICES)[number]; checked: boolean; onChoose: () => void }) {
  const id = createUniqueId()
  return (
    <label {...stylex.attrs(styles.option, props.checked && styles.selected)}>
      <input
        type="radio"
        name={props.name}
        value={props.choice.mode}
        checked={props.checked}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
        // A radio's change fires when it becomes checked.
        onChange={() => props.onChoose()}
        {...stylex.attrs(styles.radio)}
      />
      <span {...stylex.attrs(styles.text)}>
        <span id={`${id}-title`} {...stylex.attrs(styles.title)}>
          {props.choice.title}
        </span>
        <span id={`${id}-description`} {...stylex.attrs(styles.description)}>
          {props.choice.description}
        </span>
      </span>
    </label>
  )
}

const styles = stylex.create({
  group: { borderWidth: 0, borderStyle: "none", margin: 0, padding: space.xs, minInlineSize: 0, display: "flex", flexDirection: "column", gap: "2px" },
  waiting: { opacity: 0.45, pointerEvents: "none" },
  // The section title says it on screen; the legend names the group for assistive technology.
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
  option: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.control,
    cursor: "pointer",
    backgroundColor: { default: "transparent", ":hover": `color-mix(in srgb, ${color.label} 5%, transparent)` },
  },
  selected: { backgroundColor: `color-mix(in srgb, ${color.accent} 12%, transparent)` },
  radio: { marginBlockStart: "3px", accentColor: color.accent },
  text: { display: "flex", flexDirection: "column", gap: "2px" },
  title: { fontSize: font.sizeBody, color: color.label },
  description: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  error: { margin: 0, fontSize: font.sizeCallout, color: color.destructive },
})

/**
 * A setting of the account in its row: it moves with the press; the row says
 * the same a moment later, or not when it is refused.
 */
function AccountSetting(props: {
  session: AccountSession
  on: (settings: AccountSettings) => ReadSignal<boolean>
  set: (settings: AccountSettings, on: boolean) => ActionHandle
  /** Whether the server has said it. Before, any answer would be a guess. */
  known?: (row: SettingsRow) => boolean
  children: (shown: ReadSignal<boolean>, choose: (on: boolean) => void, settings: AccountSettings) => JSX.Element
}) {
  // The session is fixed for the signed-in shell's life.
  const settings = createModel(() => new AccountSettings(props.session))
  const saved = untrack(() => props.on(settings))
  const shown = createModel(() => {
    const on = signal(saved.peek())
    return { on, dispose: effect(() => on.set(saved.get())) }
  })
  // View-local: a refusal's words until the next choice.
  const [error, setError] = createSignal<string | undefined>(undefined)
  const known = () => {
    const row = settings.row.get()
    return !!row && (props.known?.(row) ?? true)
  }
  const choose = (on: boolean) => {
    setError(undefined)
    shown.on.set(on)
    void props.set(settings, on).outcome.then((outcome) => {
      if (outcome.status !== "rejected") return
      shown.on.set(saved.peek())
      setError(outcome.notice.text)
    })
  }
  return (
    <>
      <Show when={error()}>
        {(text) => (
          <Note tone="warning" live>
            {text()}
          </Note>
        )}
      </Show>
      <Show when={known()}>{props.children(shown.on, choose, settings)}</Show>
    </>
  )
}

const SWITCHES = {
  /** Settings > Notifications: a reaction to one of your messages notifies you. */
  reactionNotifications: {
    on: (settings: AccountSettings) => settings.reactionNotifications,
    set: (settings: AccountSettings, on: boolean) => settings.setReactionNotifications(on),
    // Not stored here.
    known: (row: SettingsRow) => row.notifications?.reactions !== undefined,
  },
  /** Settings > Privacy (the Mac's Discovery): others find you in global search. */
  appearInGlobalSearch: {
    on: (settings: AccountSettings) => settings.appearInGlobalSearch,
    set: (settings: AccountSettings, on: boolean) => settings.setAppearInGlobalSearch(on),
  },
  /** Settings > Privacy: the voice messages you send are transcribed. */
  transcribeVoiceMessages: {
    on: (settings: AccountSettings) => settings.transcribeVoiceMessages,
    set: (settings: AccountSettings, on: boolean) => settings.setTranscribeVoiceMessages(on),
  },
}

export function AccountSwitch(props: { session: AccountSession; setting: keyof typeof SWITCHES; ids: RowIds }) {
  const spec = untrack(() => SWITCHES[props.setting])
  return (
    <AccountSetting session={props.session} {...spec}>
      {(shown, choose) => <SettingSwitch value={shown} onChange={choose} ids={props.ids} />}
    </AccountSetting>
  )
}

const AUDIENCES = [
  { value: 1, label: "Everyone" },
  { value: 0, label: "Nobody" },
]

/** Settings > Privacy: who sees your local time. The people it is not so for are chosen in the Mac and iPhone apps, and stay. */
export function LocalTimeAudience(props: { session: AccountSession }) {
  return (
    <AccountSetting
      session={props.session}
      on={(settings) => settings.shareTimeZone}
      set={(settings, on) => settings.setShareTimeZone(on)}
    >
      {(shown, choose, settings) => {
        const exceptions = () => {
          const rule = settings.row.get()?.privacy?.timeZone
          return (shown.get() ? rule?.neverShare : rule?.alwaysShare)?.length ?? 0
        }
        return (
          <>
            <Show when={exceptions()}>
              {(count) => <Note>{count() === 1 ? "Except 1 person" : `Except ${count()} people`}</Note>}
            </Show>
            <SegmentedControl label="Who Can See My Local Time" options={AUDIENCES} value={shown.get() ? 1 : 0} onChange={(value) => choose(value === 1)} />
          </>
        )
      }}
    </AccountSetting>
  )
}
