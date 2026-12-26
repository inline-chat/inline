/**
 * Settings: the `settings` destination's view and the local preferences
 * store other features read.
 */

export { SettingsView } from "./SettingsView"
export { UnsentMessages } from "./unsent"
export type { SettingsAccount, SettingsViewProps } from "./types"
export { PreferencesStore, type SendKey } from "./preferences"
export {
  DEFAULT_SETTINGS_PAGE,
  isSettingsPageId,
  SETTINGS_ITEMS,
  SETTINGS_PAGES,
  type SettingsItemId,
  type SettingsPageId,
} from "./catalog"
export { buildSearchIndex, searchSettings, type SettingsSearchEntry } from "./search"
export { CachedMedia } from "./cached-media"
export { SettingsModel, type SettingsModelOptions } from "./settings-model"
export type { RowIds } from "./Rows"
