/**
 * Message notifications, the switch that turns them on, and the unread badge
 * for a signed-in session. Framework-free.
 */
export { attachNotifications, type AttachNotificationsOptions, type NotificationsAttachment } from "./attach"
export { attachBadge, type BadgeControllerOptions, type BadgeTarget } from "./badge"
export {
  createNotificationController,
  type CoreRole,
  type MessageNotificationData,
  type NotificationController,
  type NotificationControllerOptions,
  type NotificationSession,
  type NotificationSettings,
  type NotificationSoundEvent,
} from "./notification-controller"
export { NotificationSwitch, NOTIFICATIONS_STORAGE_KEY, type NotificationSwitchOptions, type PermissionState } from "./switch"
export { createViewingTracker, chatsInPanes, type ViewingChannel, type ViewingTracker } from "./viewing"
export { notificationBody, notificationContent, type NotificationContent } from "./content"
