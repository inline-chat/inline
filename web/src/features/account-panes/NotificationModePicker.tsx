/**
 * Settings > Notifications: which messages notify you on every device (the
 * Mac's notification popover). A native radio group, so arrow keys move the
 * choice and assistive technology reads it as one; the change is saved at
 * once through the core and comes back from the server to every device.
 */

import { effect, signal } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { ACCOUNT_NOTIFICATION_CHOICES, AccountSettings, type AccountSession } from "@inline/view/features"
import { Note, SettingSwitch, type RowIds } from "../settings/Rows"
import * as stylex from "@stylexjs/stylex"
import { createSignal, createUniqueId, For, Show } from "solid-js"

export function NotificationModePicker(props: { session: AccountSession }) {
  // The session is fixed for the signed-in shell's life.
  const settings = createModel(() => new AccountSettings(props.session))
  // View-local: a refusal's words until the next choice.
  const [error, setError] = createSignal<string | undefined>(undefined)
  const name = createUniqueId()
  return (
    <fieldset {...stylex.attrs(styles.group)}>
      <legend {...stylex.attrs(styles.legend)}>Notify me about</legend>
      <For each={ACCOUNT_NOTIFICATION_CHOICES}>
        {(choice) => (
          <Choice
            name={name}
            choice={choice}
            checked={settings.notificationMode.get() === choice.mode}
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

/** Settings > Notifications: whether a reaction to one of your messages notifies you, on every device. */
export function ReactionsSwitch(props: { session: AccountSession; ids: RowIds }) {
  // The session is fixed for the signed-in shell's life.
  const settings = createModel(() => new AccountSettings(props.session))
  // The switch moves with the press; the row says the same a moment later, or not when it is refused.
  const shown = createModel(() => {
    const on = signal(settings.reactionNotifications.peek())
    return { on, dispose: effect(() => on.set(settings.reactionNotifications.get())) }
  })
  const [error, setError] = createSignal<string | undefined>(undefined)
  return (
    <>
      <Show when={error()}>
        {(text) => (
          <Note tone="warning" live>
            {text()}
          </Note>
        )}
      </Show>
      {/* Not before the server has said it (it is not stored here): On would be a guess. */}
      <Show when={settings.row.get()?.notifications?.reactions !== undefined}>
        <SettingSwitch
          value={shown.on}
          onChange={(on) => {
            setError(undefined)
            shown.on.set(on)
            void settings.setReactionNotifications(on).outcome.then((outcome) => {
              if (outcome.status !== "rejected") return
              shown.on.set(settings.reactionNotifications.peek())
              setError(outcome.notice.text)
            })
          }}
          ids={props.ids}
        />
      </Show>
    </>
  )
}

/** Settings > Account > Privacy: whether others find you in global search (the Mac's Discovery toggle), and voice transcription. */
const PRIVACY = {
  appearInGlobalSearch: {
    title: "Appear in Global Search",
    description: "Allow other people to find you by username in global search.",
    isOn: (settings: AccountSettings) => settings.appearInGlobalSearch.get(),
    set: (settings: AccountSettings, on: boolean) => settings.setAppearInGlobalSearch(on),
  },
  transcribeVoiceMessages: {
    title: "Transcribe Voice Messages",
    description:
      "Voice messages you send are transcribed by an AI service so people can read them. Turn this off to keep your recordings from being sent for transcription.",
    isOn: (settings: AccountSettings) => settings.transcribeVoiceMessages.get(),
    set: (settings: AccountSettings, on: boolean) => settings.setTranscribeVoiceMessages(on),
  },
}

/** One of them, so that Settings can show each as its own row in search. */
export function PrivacyControl(props: { session: AccountSession; setting: keyof typeof PRIVACY }) {
  // The session is fixed for the signed-in shell's life.
  const settings = createModel(() => new AccountSettings(props.session))
  const [error, setError] = createSignal<string | undefined>(undefined)
  const spec = () => PRIVACY[props.setting]
  return (
    <>
      <PrivacyToggle
        title={spec().title}
        description={spec().description}
        checked={spec().isOn(settings)}
        onChange={(on) => {
          setError(undefined)
          void spec()
            .set(settings, on)
            .outcome.then((outcome) => {
              if (outcome.status === "rejected") setError(outcome.notice.text)
            })
        }}
      />
      <Show when={error()}>
        <p role="alert" {...stylex.attrs(styles.error)}>
          {error()}
        </p>
      </Show>
    </>
  )
}

function PrivacyToggle(props: { title: string; description: string; checked: boolean; onChange: (on: boolean) => void }) {
  const id = createUniqueId()
  return (
    <label {...stylex.attrs(styles.option)}>
      <input
        type="checkbox"
        checked={props.checked}
        aria-describedby={`${id}-description`}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
        {...stylex.attrs(styles.radio)}
      />
      <span {...stylex.attrs(styles.text)}>
        <span {...stylex.attrs(styles.title)}>{props.title}</span>
        <span id={`${id}-description`} {...stylex.attrs(styles.description)}>
          {props.description}
        </span>
      </span>
    </label>
  )
}
