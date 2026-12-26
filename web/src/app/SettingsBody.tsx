/**
 * The `settings` destination's body, in the settings chunk
 * (`settings-chunk.ts`): `SettingsPaneModel` for the pane (stable
 * `onNavigate`, the account, the shortcut reference) and `SettingsView`. The
 * pane around it is `ChunkPane` (title strip, then this once the chunk is
 * there), so none of this is in the shell's chunk.
 */

import { createModel } from "@inline/reactive/solid"
import type { Destination } from "@inline/view"
import { detectPlatform } from "@inline/view"
import { createMemo, Show } from "solid-js"
import { BotsSection, DeviceSessions, NotificationModePicker, PrivacyControl, ProfileEditor, ReactionsSwitch } from "../features/account-panes"
import { SettingsView, UnsentMessages, type RowIds } from "../features/settings"
import type { PaneViewProps } from "./PaneArea"
import { SettingsPaneModel } from "./settings-pane"

/** The shell and the pane are the body's for its life (the pane view stays per pane), so the model is built once. */
export function SettingsBody(props: Omit<PaneViewProps, "leading" | "trailing">) {
  const model = createModel(
    () =>
      new SettingsPaneModel({
        workspace: props.shell.session.workspace,
        paneId: props.paneId,
        me: props.shell.session.me,
        signOut: () => props.services.runtime.signOut(),
        deviceName: props.services.deviceName,
        registry: props.services.runtime.app.registry,
        platform: detectPlatform({ navigator, desktop: false }),
      }),
  )
  const unsent = createModel(() => new UnsentMessages(props.shell.session.client))
  const prompt = () => props.services.notificationPrompt.get()
  const destination = (): Extract<Destination, { kind: "settings" }> | undefined =>
    props.destination.kind === "settings" ? props.destination : undefined
  const session = () => props.shell.session
  return (
    <Show when={model.account.get()}>
      {(account) => {
        // The account pages' sections, created once with the view (not per read of the prop); the account's data stays live.
        const sections = {
          profileEditor: <ProfileEditor session={session()} />,
          devices: <DeviceSessions session={session()} />,
          notificationMode: <NotificationModePicker session={session()} />,
          reactionNotifications: (ids: RowIds) => <ReactionsSwitch session={session()} ids={ids} />,
          privacy: {
            appearInGlobalSearch: <PrivacyControl session={session()} setting="appearInGlobalSearch" />,
            transcribeVoiceMessages: <PrivacyControl session={session()} setting="transcribeVoiceMessages" />,
          },
          bots: <BotsSection session={session()} />,
        }
        // One object per account value: reading the prop again creates nothing.
        const merged = createMemo(() => ({ ...account(), ...sections }))
        return (
          <SettingsView
            page={destination()?.page}
            onNavigate={model.openPage}
            appearance={props.services.appearance}
            platform={props.services.platform}
            preferences={props.services.preferences}
            account={merged()}
            pendingCount={unsent.count.get()}
            shortcuts={model.shortcuts}
            {...(prompt() ? { notificationPrompt: prompt()! } : {})}
            buildId={props.services.buildId}
          />
        )
      }}
    </Show>
  )
}
