/** Notifications: the browser permission in plain words, a way to turn it on, sounds and the badge. */

import { userGesture, type Platform } from "@inline/platform"
import { Button } from "@inline/ui/solid"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import type { PermissionPrompt } from "../../notifications"
import { permissionCopy } from "../format"
import type { PreferencesStore } from "../preferences"
import { Note, Row, RowAnchor, Section, SettingSwitch, type RowIds } from "../Rows"
import type { SettingsModel } from "../settings-model"

export function NotificationsPage(props: {
  model: SettingsModel
  preferences: PreferencesStore
  platform: Platform
  prompt: PermissionPrompt
  /** Which messages notify, for the whole account (needs a session). */
  accountMode?: JSX.Element | undefined
  /** The switch for reactions, for the whole account too. */
  reactions?: ((ids: RowIds) => JSX.Element) | undefined
}) {
  const permission = () => props.prompt.permission.get()
  const copy = () => permissionCopy(permission(), props.platform.info.kind)
  return (
    <>
      <Section title="Notifications">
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
                  onClick={(event) => void props.prompt.requestPermission(userGesture(event))}
                >
                  Turn On Notifications
                </Button>
              </Show>
            </>
          )}
        />
      </Section>

      <Show when={props.accountMode}>
        <Section title="Messages">
          <RowAnchor model={props.model} item="notificationMode">
            {props.accountMode}
          </RowAnchor>
        </Section>
      </Show>

      <Show when={props.reactions} keyed>
        {(control) => (
          <Section title="Notify Me For">
            <Row
              model={props.model}
              item="reactionNotifications"
              description="Notify when someone reacts to your message."
              control={control}
            />
          </Section>
        )}
      </Show>

      <Section title="Sound">
        <Row
          model={props.model}
          item="notificationSounds"
          description="Play the system sound with each notification."
          control={(ids) => (
            <SettingSwitch
              value={props.preferences.notificationSounds}
              onChange={(on) => props.preferences.setNotificationSounds(on)}
              ids={ids}
            />
          )}
        />
      </Section>

      <Section title="Badge">
        <Row
          model={props.model}
          item="appBadge"
          description="Show the number of important unread chats in the tab title and icon, and on the app icon when Inline is installed."
          control={(ids) => (
            <SettingSwitch value={props.preferences.appBadge} onChange={(on) => props.preferences.setAppBadge(on)} ids={ids} />
          )}
        />
      </Section>
    </>
  )
}
