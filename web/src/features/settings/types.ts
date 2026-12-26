/** The settings view's inputs. The shell builds these once per signed-in session. */

import type { UserRow } from "@inline/core-protocol"
import type { Platform } from "@inline/platform"
import type { ReadSignal } from "@inline/reactive"
import type { Clock } from "@inline/ui"
import type { AppearanceController } from "@inline/ui/theme"
import type { SettingsPage, ShortcutReference } from "@inline/view"
import type { PermissionPrompt } from "../notifications"
import type { CachedMedia } from "./cached-media"
import type { SettingsPageId } from "./catalog"
import type { PreferencesStore } from "./preferences"
import type { RowIds } from "./Rows"

type Element = import("@solidjs/web").JSX.Element
type AccountControl = (ids: RowIds) => Element

/** The signed-in account. */
export type SettingsAccount = {
  /** `session.me`. Undefined until the core answers. */
  readonly me: ReadSignal<UserRow | undefined>
  /** This device's name ("Chrome on macOS"), once known. */
  readonly deviceName: ReadSignal<string | undefined>
  /** `app.signOut()`. Called after the user confirms. */
  readonly signOut: () => void | Promise<unknown>
  /** What the account panes draw and save (`features/account-panes`), made as their page opens. */
  readonly sections: {
    /** Photo, name, username and bio. */
    readonly profile: () => Element
    readonly otherDevices: () => Element
    readonly bots: () => Element
    /** Which messages notify on every device. */
    readonly notificationMode: () => Element
    readonly reactionNotifications: AccountControl
    readonly appearInGlobalSearch: AccountControl
    readonly shareTimeZone: AccountControl
    readonly transcribeVoiceMessages: AccountControl
  }
}

/** Fixed for the view's life; what changes is a signal. */
export type SettingsViewProps = {
  /** The destination's page: `destination.page` of `{ kind: "settings" }`; undefined for `/settings`. */
  readonly page: ReadSignal<SettingsPage | undefined>
  /** One column: the list of pages, or one of them. */
  readonly narrow: ReadSignal<boolean>
  readonly onNavigate: (page: SettingsPageId) => void
  /** From a page back to the list, in one column. */
  readonly onShowList: () => void
  /** Back to the chats. */
  readonly onLeave: () => void
  /** What the window has to say (offline, storage), under the list. */
  readonly status?: Element
  /** The document's controller from `startDocumentAppearance()`. */
  readonly appearance: AppearanceController
  readonly platform: Platform
  readonly preferences: PreferencesStore
  readonly account: SettingsAccount
  /** At least how many messages are not sent yet (`UnsentMessages`), for the sign-out warning. */
  readonly pendingCount: ReadSignal<number>
  /** `buildShortcutReference(app.registry, platform)` for this platform. */
  readonly shortcuts: ShortcutReference
  /** The notifications feature's prompt (`notifications.prompt`); without it one is made from `platform.notifications`. */
  readonly notificationPrompt?: PermissionPrompt
  readonly cachedMedia: CachedMedia
  /** The build ID to show on About. */
  readonly buildId: string
  /** Copies the redacted diagnostics. Resolves to whether it worked. */
  readonly copyDiagnostics: () => Promise<boolean>
  /** For the search highlight. Default: the system clock. */
  readonly clock?: Clock
}

export const TERMS_URL = "https://inline.chat/legal/terms"
export const PRIVACY_URL = "https://inline.chat/legal/privacy"
