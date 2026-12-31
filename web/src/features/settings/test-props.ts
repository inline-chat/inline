/** What `SettingsView` needs, for tests: a signed-in account whose own controls are words. */

import type { UserRow } from "@inline/core-protocol"
import { userId } from "@inline/ids"
import { createFakePlatform } from "@inline/platform/testing"
import { signal } from "@inline/reactive"
import { AppearanceController } from "@inline/ui/theme"
import type { SettingsPage } from "@inline/view"
import type { CachedMedia, SettingsAccount, SettingsViewProps } from "."
import { PreferencesStore } from "."
import { NotificationSwitch } from "../notifications"
import { memoryAppearanceStorage } from "../../../packages/ui/src/theme/storage"
import { fakeBinding } from "../../../packages/ui/src/theme/testing"

export const fakeAccount = (extra: Partial<SettingsAccount> = {}): SettingsAccount => ({
  me: signal<UserRow | undefined>({ kind: "user", id: userId("1"), firstName: "Ada", username: "ada", email: "ada@example.com" }),
  deviceName: signal<string | undefined>("Chrome"),
  signOut: () => {},
  sections: {
    profile: () => "(profile)",
    otherDevices: () => "(devices)",
    bots: () => "(bots)",
    notificationMode: () => "(modes)",
    reactionNotifications: () => "(switch)",
    appearInGlobalSearch: () => "(switch)",
    shareTimeZone: () => "(choice)",
    transcribeVoiceMessages: () => "(switch)",
  },
  ...extra,
})

export const fakeCachedMedia = (bytes = 0) => {
  const usage = signal<{ bytes: number; limitBytes: number } | undefined>({ bytes, limitBytes: 1_000_000_000 })
  const media = {
    usage,
    state: signal<"idle" | "cleared">("idle"),
    unavailable: signal(false),
    refresh: async () => {},
    clear: async () => {
      usage.set({ ...usage.peek()!, bytes: 0 })
      media.state.set("cleared")
    },
    setLimit: async (limitBytes: number) => usage.set({ ...usage.peek()!, limitBytes }),
  }
  return media as typeof media & CachedMedia
}

export const settingsProps = (page: SettingsPage | undefined, extra: Partial<SettingsViewProps> = {}): SettingsViewProps => {
  const shown = signal(page)
  const { platform } = createFakePlatform()
  return {
    page: shown,
    narrow: signal(false),
    onNavigate: (next) => shown.set(next),
    onShowList: () => shown.set(undefined),
    onLeave: () => {},
    appearance: new AppearanceController({ storage: memoryAppearanceStorage(), binding: fakeBinding, writeBootRecord: false }),
    platform,
    preferences: new PreferencesStore(),
    notificationSwitch: new NotificationSwitch({ notifications: platform.notifications, account: signal(userId("1")) }),
    account: fakeAccount(),
    pendingCount: signal(0),
    shortcuts: { categories: [] } as unknown as SettingsViewProps["shortcuts"],
    cachedMedia: fakeCachedMedia(),
    buildId: "b",
    copyDiagnostics: async () => true,
    ...extra,
  }
}
