/** Notifications: the browser permission in plain words, a way to turn it on, sounds and the badge. */

import { Button } from "@inline/ui/solid"
import { Show } from "solid-js"
import type { PermissionPrompt } from "../../notifications"
import { permissionCopy } from "../format"
import type { PreferencesStore } from "../preferences"
import { Note, Row, RowAnchor, Section, SettingSwitch } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function NotificationsPage(props: {
  model: SettingsModel
  preferences: PreferencesStore
  prompt: PermissionPrompt
  sections: SettingsAccount["sections"]
}) {
  const permission = () => props.prompt.permission.get()
  const copy = () => permissionCopy(permission())
  return (
    <>
      <Section title="This Browser">
        <Row
          model={props.model}
          item="notificationPermission"
          description={copy().detail}
          control={(ids) => (
            <>
              <Note tone={permission() === "denied" ? "warning" : "strong"} live>
                {copy().status}
              </Note>
              <Show when={copy().canAsk}>
                <Button
                  variant="primary"
                  aria-describedby={ids.titleId}
                  // A real click or key press: browsers refuse prompts without one.
                  onClick={() => void props.prompt.requestPermission()}
                >
                  Turn On Notifications
                </Button>
              </Show>
            </>
          )}
        />
        <Row
          model={props.model}
          item="notificationSounds"
          description="Play the system sound with each notification."
          control={(ids) => (
            <SettingSwitch
              value={props.preferences.notificationSounds}
              onChange={(on) => props.preferences.set("notificationSounds", on)}
              ids={ids}
            />
          )}
        />
        <Row
          model={props.model}
          item="appBadge"
          description="Show the number of important unread chats in the tab title and icon, and on the app icon when Inline is installed."
          control={(ids) => (
            <SettingSwitch value={props.preferences.appBadge} onChange={(on) => props.preferences.set("appBadge", on)} ids={ids} />
          )}
        />
      </Section>

      <Section title="Notify Me About" note="For your account, on every device.">
        <RowAnchor model={props.model} item="notificationMode">
          {props.sections.notificationMode()}
        </RowAnchor>
        <Row
          model={props.model}
          item="reactionNotifications"
          description="Notify your phone and Mac when someone reacts to your message."
          control={props.sections.reactionNotifications}
        />
      </Section>
    </>
  )
}
