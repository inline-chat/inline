/**
 * Settings > Notifications: which messages notify you on every device (the
 * Mac's notification popover). A native radio group, so arrow keys move the
 * choice and assistive technology reads it as one; the change is saved at
 * once through the core and comes back from the server to every device.
 */

import { useModel, useSignal } from "@inline/reactive/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { ACCOUNT_NOTIFICATION_CHOICES, AccountSettings, type AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { useId, useState } from "react"

export function NotificationModePicker(props: { session: AccountSession }) {
  const settings = useModel(() => new AccountSettings(props.session), [props.session])
  const mode = useSignal(settings.notificationMode)
  // View-local: a refusal's words until the next choice.
  const [error, setError] = useState<string | undefined>(undefined)
  const name = useId()
  return (
    <fieldset {...stylex.props(styles.group)}>
      <legend {...stylex.props(styles.legend)}>Notify me about</legend>
      {ACCOUNT_NOTIFICATION_CHOICES.map((choice) => (
        <Choice
          key={choice.mode}
          name={name}
          choice={choice}
          checked={mode === choice.mode}
          onChoose={() => {
            setError(undefined)
            void settings.setNotificationMode(choice.mode).outcome.then((outcome) => {
              if (outcome.status === "rejected") setError(outcome.notice.text)
            })
          }}
        />
      ))}
      {error ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {error}
        </p>
      ) : null}
    </fieldset>
  )
}

function Choice(props: { name: string; choice: (typeof ACCOUNT_NOTIFICATION_CHOICES)[number]; checked: boolean; onChoose: () => void }) {
  const id = useId()
  return (
    <label {...stylex.props(styles.option, props.checked && styles.selected)}>
      <input
        type="radio"
        name={props.name}
        value={props.choice.mode}
        checked={props.checked}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
        onChange={props.onChoose}
        {...stylex.props(styles.radio)}
      />
      <span {...stylex.props(styles.text)}>
        <span id={`${id}-title`} {...stylex.props(styles.title)}>
          {props.choice.title}
        </span>
        <span id={`${id}-description`} {...stylex.props(styles.description)}>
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

/** Settings > Account > Privacy: whether others find you in global search (the Mac's Discovery toggle). */
export function PrivacyControls(props: { session: AccountSession }) {
  const settings = useModel(() => new AccountSettings(props.session), [props.session])
  const discoverable = useSignal(settings.appearInGlobalSearch)
  const [error, setError] = useState<string | undefined>(undefined)
  const id = useId()
  return (
    <div {...stylex.props(styles.group)}>
      <label {...stylex.props(styles.option)}>
        <input
          type="checkbox"
          checked={discoverable}
          aria-describedby={`${id}-description`}
          onChange={(event) => {
            setError(undefined)
            void settings.setAppearInGlobalSearch(event.currentTarget.checked).outcome.then((outcome) => {
              if (outcome.status === "rejected") setError(outcome.notice.text)
            })
          }}
          {...stylex.props(styles.radio)}
        />
        <span {...stylex.props(styles.text)}>
          <span {...stylex.props(styles.title)}>Appear in Global Search</span>
          <span id={`${id}-description`} {...stylex.props(styles.description)}>
            Allow other people to find you by username in global search.
          </span>
        </span>
      </label>
      {error ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {error}
        </p>
      ) : null}
    </div>
  )
}
