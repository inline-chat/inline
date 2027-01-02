/** Notifications: whether this browser shows them, sounds and the badge. */

import type { NotificationSwitch } from "../../notifications"
import { permissionCopy } from "../format"
import type { PreferencesStore } from "../preferences"
import { Note, Row, RowAnchor, Section, SettingSwitch } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function NotificationsPage(props: {
  model: SettingsModel
  preferences: PreferencesStore
  notifications: NotificationSwitch
  sections: SettingsAccount["sections"]
}) {
  // The switch is the app's, fixed for the page's life.
  const { notifications } = props
  const copy = () => permissionCopy(notifications.permission.get(), notifications.whenClosed)
  return (
    <>
      <Section title="This Browser">
        <Row
          model={props.model}
          item="showNotifications"
          description={copy().detail}
          control={(ids) => (
            <>
              <Note tone="warning" live>
                {copy().status}
              </Note>
              <SettingSwitch
                value={notifications.on}
                onChange={(on) => (on ? void notifications.turnOn() : notifications.turnOff())}
                ids={ids}
                disabled={() => copy().status !== undefined}
              />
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
              disabled={() => !notifications.on.get()}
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
