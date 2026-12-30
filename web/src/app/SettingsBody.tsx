/**
 * Settings, in the settings chunk (`settings-chunk.ts`): `SettingsPaneModel`
 * and `SettingsView`, with the account's own controls. The window around it is
 * `SettingsPage.tsx`, so none of this is in the shell's chunk.
 */

import { createModel } from "@inline/reactive/solid"
import { detectOS } from "@inline/view"
import type { JSX } from "@solidjs/web"
import { AccountSwitch, BotList, BotsSection, DeviceList, LocalTimeAudience, NotificationModePicker, OtherDevices, PageForms, ProfileEditor } from "../features/account-panes"
import { CachedMedia, SettingsView, UnsentMessages } from "../features/settings"
import type { AppServices } from "./services"
import { SettingsPaneModel } from "./settings-pane"
import type { ShellModel } from "./shell-model"

/** The services and the shell are the body's for its life, so everything is built once. */
export function SettingsBody(props: { services: AppServices; shell: ShellModel; status: JSX.Element }) {
  const { services, shell } = props
  const { session } = shell
  const model = createModel(
    () =>
      new SettingsPaneModel({
        workspace: session.workspace,
        narrow: shell.narrow,
        deviceName: services.deviceName,
        registry: services.runtime.app.registry,
        platform: detectOS(navigator),
      }),
  )
  const unsent = createModel(() => new UnsentMessages(session.client))
  const cachedMedia = createModel(() => new CachedMedia(session))
  const prompt = services.notificationPrompt.peek()
  // Asked for as Settings opens, so their pages have them at once.
  const devices = createModel(() => new DeviceList(session))
  const bots = createModel(() => new BotList(session))
  const sections = {
    profile: () => <ProfileEditor session={session} draft={shell.pageForms((keeping) => new PageForms(session, keeping)).profile} />,
    otherDevices: () => <OtherDevices session={session} list={devices} />,
    bots: () => <BotsSection session={session} list={bots} />,
    notificationMode: () => <NotificationModePicker session={session} />,
    reactionNotifications: (ids) => <AccountSwitch session={session} setting="reactionNotifications" ids={ids} />,
    appearInGlobalSearch: (ids) => <AccountSwitch session={session} setting="appearInGlobalSearch" ids={ids} />,
    shareTimeZone: () => <LocalTimeAudience session={session} />,
    transcribeVoiceMessages: (ids) => <AccountSwitch session={session} setting="transcribeVoiceMessages" ids={ids} />,
  } satisfies Parameters<typeof SettingsView>[0]["account"]["sections"]
  return (
    <SettingsView
      page={model.page}
      narrow={shell.narrow}
      onNavigate={(page) => model.openPage(page)}
      onShowList={() => model.showList()}
      onLeave={() => shell.leavePage()}
      status={props.status}
      appearance={services.appearance}
      platform={services.platform}
      preferences={services.preferences}
      account={{ me: session.me, deviceName: model.deviceName, signOut: () => services.runtime.signOut(), sections }}
      pendingCount={unsent.count}
      shortcuts={model.shortcuts}
      {...(prompt ? { notificationPrompt: prompt } : {})}
      cachedMedia={cachedMedia}
      buildId={services.buildId}
      copyDiagnostics={services.copyDiagnostics}
    />
  )
}
