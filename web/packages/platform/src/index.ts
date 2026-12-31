/**
 * @inline/platform: what the app asks of the browser. Importing this module
 * touches no browser global; only calling `createWebPlatform` (without an `env`) does.
 */

export type {
  Badge,
  BadgeSetOptions,
  Lifecycle,
  Links,
  NotificationAction,
  NotificationClick,
  NotificationData,
  NotificationPermissionState,
  NotificationPress,
  NotificationRequest,
  Notifications,
  OperatingSystem,
  PageHideEvent,
  PersistentStorage,
  Platform,
  PlatformInfo,
  StorageEstimate,
  Updater,
  UpdateState,
  WindowChrome,
} from "./platform"
export { available, unavailable, type Available, type Capability, type Unavailable } from "./capability"
export { systemClock, type Clock, type TimerHandle } from "./clock"
export {
  chatNotificationGroup,
  decideMessageNotification,
  isFreshMessage,
  isViewingConversation,
  MAX_NOTIFICATION_AGE_MS,
  messageNotificationTag,
  resolveNotificationMode,
  type ChatNotificationMode,
  type EffectiveNotificationMode,
  type GlobalNotificationMode,
  type MessageNotificationFacts,
  type NotificationDecision,
  type NotificationSkipReason,
} from "./notification-policy"
export {
  BADGE_INCREASE_DEBOUNCE_MS,
  badgeLabel,
  createBadgeController,
  normalizeCount,
  type BadgeController,
} from "./badge-policy"
export { createUpdateFeed, type UpdateFeed } from "./update-feed"
export { createWebPlatform, type WebPlatform, type WebPlatformOptions, type WorkerNotificationOptions, type WorkerNotifier } from "./web"
export { webEnvFromGlobals, type WebEnv } from "./web/env"
export type { FaviconRenderer } from "./web/favicon"
export type { ExternalUrlCheck } from "./web/links"
export { pickFiles, type FileInputLike, type PickFilesDocument, type PickFilesOptions } from "./web/pick-files"
export {
  canWriteClipboardImage,
  pagePngEnv,
  toPngBlob,
  writeClipboardImage,
  writeClipboardText,
  type ClipboardDocument,
  type ClipboardEnv,
  type ClipboardImageEnv,
  type ClipboardTextarea,
  type PngEnv,
} from "./web/clipboard"
export {
  frameLevel,
  MAX_VOICE_MS,
  MIN_VOICE_MS,
  pageVoiceEnv,
  VoiceRecorder,
  voiceMimeType,
  waveformFromLevels,
  type VoiceRecorderEnv,
  type VoiceRecorderState,
  type VoiceRecording,
} from "./web/voice-recorder"
