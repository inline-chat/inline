import { SessionsModel, type PushSession } from "@in/server/db/models/sessions"
import { getApnProvider } from "@in/server/libs/apn"
import { getFcmClient, type FcmMessage } from "@in/server/libs/fcm"
import { isSuppressedApnFailure, summarizeApnFailure } from "@in/server/libs/apnFailures"
import {
  getExpoPushClient,
  isExpoPushToken,
  type ExpoPushMessage,
  type ExpoPushTicket,
} from "@in/server/libs/expoPush"
import { decodeWebPushToken, sendWebPush, webPushHost } from "@in/server/libs/webPush"
import { getCachedUserSettings } from "@in/server/modules/cache/userSettings"
import { Log } from "@in/server/utils/log"
import { Notification } from "apn"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { configureAlertNotification, configureBackgroundNotification, iOSTopic } from "./utils"
import { PUSH_TEXT, type PushLoc } from "./pushText"
import { notificationSyncOpsTracker, type NotificationSyncOps } from "./notificationSyncOps"
import { maxNotificationNameBytes, notificationBodyText, notificationText } from "./messagePreview"
import {
  encryptSendMessagePushContent,
  PUSH_CONTENT_ALERT_VERSION,
  PUSH_CONTENT_ALGORITHM,
  PUSH_CONTENT_VERSION,
  type EncryptedAlertPushContent,
  type EncryptedAndroidPushContent,
  type EncryptedSendMessagePushContent,
} from "@in/server/modules/notifications/pushContentEncryption"
import { UserSettingsNotificationsMode } from "@in/server/db/models/userSettings/types"
import { normalizeGlobalNotificationMode } from "./notificationSettingsCompat"
import { resolveEffectiveNotificationMode } from "./dialogNotificationSettings"
import { getInheritedDialogNotificationSettings } from "./inheritedDialogNotificationSettings"
import { getAppBadgeCount } from "./appBadge"
import { connectionDirectory } from "@in/server/modules/internalMessaging/directory"
import { connectionManager } from "@in/server/ws/connections"
import { devOutboxDeliversToApns, devOutboxDir, recordDevPush } from "@in/server/modules/devOutbox/devOutbox"
import { isTest } from "@in/server/env"

type AlertPushPayload = {
  kind: "alert"
  senderUserId: number
  /** The chat this alert is about, so the recipient's chat mute applies. Absent for account-level alerts. */
  chatId?: number
  threadId: string
  title: string
  body: string
  subtitle?: string
  /** Localization of `title` / of the end of `body`; see pushText.ts. */
  titleLoc?: PushLoc
  bodyLoc?: PushLoc
  isThread?: boolean
  isReplyThread?: boolean
  threadEmoji?: string
  /** Set for reactions only: the recipient's message that was reacted to. */
  reactedMessageId?: string
}

type SendMessagePushPayload = {
  kind: "send_message"
  senderUserId: number
  threadId: string
  title: string
  body: string
  subtitle?: string
  isThread?: boolean
  isReplyThread?: boolean
  messageId: string
  titleLoc?: PushLoc
  bodyLoc?: PushLoc
  isUrgentNudge?: boolean
  senderDisplayName?: string
  senderProfilePhotoUrl?: string
  senderHasProfilePhoto?: boolean
  threadEmoji?: string
  /** Capability carried only inside encrypted Apple push content. */
  photoUrl?: string
}

type MessageDeletedPushPayload = {
  kind: "message_deleted"
  threadId: string
  messageIds: string[]
}

type MessagesReadUpToPushPayload = {
  kind: "messages_read"
  threadId: string
  readUpToMessageId: string
}

export type PushToUserPayload =
  | AlertPushPayload
  | SendMessagePushPayload
  | MessageDeletedPushPayload
  | MessagesReadUpToPushPayload

type SendPushToUserInput = {
  userId: number
  payload: PushToUserPayload
}

const log = new Log("notifications.sendToUser")

type ApsOverrides = {
  ["interruption-level"]?: "time-sensitive"
}

const configureTimeSensitive = (notification: Notification) => {
  const aps = notification.aps as unknown as ApsOverrides
  aps["interruption-level"] = "time-sensitive"
  notification.priority = 10
}

export const shouldPlayNotificationSound = ({
  silent,
  isUrgentNudge,
}: {
  silent: boolean
  isUrgentNudge?: boolean
}) => {
  return isUrgentNudge || !silent
}

const configureSound = ({
  notification,
  silent,
  isUrgentNudge,
}: {
  notification: Notification
  silent: boolean
  isUrgentNudge?: boolean
}) => {
  if (shouldPlayNotificationSound({ silent, isUrgentNudge })) {
    notification.sound = "default"
  }
}

const configureGenericSendMessageNotification = ({
  notification,
  payload,
  silent,
}: {
  notification: Notification
  payload: SendMessagePushPayload
  silent: boolean
}) => {
  const senderPayload: Record<string, unknown> = { id: payload.senderUserId }

  const apsPayload: Record<string, unknown> = {
    userId: payload.senderUserId,
    threadId: payload.threadId,
    isThread: payload.isThread ?? false,
    isReplyThread: payload.isReplyThread ?? false,
    sender: senderPayload,
    messageId: payload.messageId,
    placeholderReason: "no_device_key" satisfies PushPlaceholderReason,
  }

  notification.payload = apsPayload
  notification.contentAvailable = true
  notification.mutableContent = true
  configureAlertNotification(notification)

  configureSound({ notification, silent, isUrgentNudge: payload.isUrgentNudge })
  if (payload.isUrgentNudge) {
    configureTimeSensitive(notification)
  }
  setGenericMessageAlert(notification)
}

const genericEncryptedAlertTitle = PUSH_TEXT.newMessage
const genericEncryptedAlertBody = PUSH_TEXT.openToRead

/** The clear placeholder shown when the extension cannot decrypt. The loc keys let iOS show it translated. */
const setGenericMessageAlert = (notification: Notification) => {
  notification.alert = {
    title: genericEncryptedAlertTitle,
    body: genericEncryptedAlertBody,
    "title-loc-key": genericEncryptedAlertTitle,
    "loc-key": genericEncryptedAlertBody,
  }
}

const optionalNotificationText = (value: string | undefined, maxBytes: number): string | undefined => {
  const projected = value ? notificationText(value, maxBytes) : ""
  return projected || undefined
}

const normalizeNotificationPayload = (payload: PushToUserPayload): PushToUserPayload => {
  if (payload.kind === "send_message") {
    return {
      ...payload,
      title: notificationText(payload.title, maxNotificationNameBytes) || genericEncryptedAlertTitle,
      body: notificationBodyText(payload.body),
      subtitle: optionalNotificationText(payload.subtitle, maxNotificationNameBytes),
      threadEmoji: optionalNotificationText(payload.threadEmoji, 64),
      senderDisplayName: optionalNotificationText(payload.senderDisplayName, maxNotificationNameBytes),
    }
  }
  if (payload.kind === "alert") {
    return {
      ...payload,
      title: notificationText(payload.title, maxNotificationNameBytes) || "Inline",
      body: notificationBodyText(payload.body),
      subtitle: optionalNotificationText(payload.subtitle, maxNotificationNameBytes),
      threadEmoji: optionalNotificationText(payload.threadEmoji, 64),
    }
  }
  return payload
}

const messagePushContent = (
  payload: SendMessagePushPayload,
  syncOps: NotificationSyncOps | undefined,
): EncryptedSendMessagePushContent => ({
  kind: "send_message",
  sender: {
    id: payload.senderUserId,
    displayName: payload.senderDisplayName,
    profilePhotoUrl: payload.senderProfilePhotoUrl,
    hasProfilePhoto: payload.senderHasProfilePhoto,
  },
  title: payload.title,
  body: payload.body,
  subtitle: payload.subtitle,
  threadId: payload.threadId,
  messageId: payload.messageId,
  isThread: payload.isThread ?? false,
  isReplyThread: payload.isReplyThread ?? false,
  threadEmoji: payload.threadEmoji,
  photoUrl: payload.photoUrl,
  ...(payload.titleLoc ? { titleLoc: payload.titleLoc } : {}),
  ...(payload.bodyLoc ? { bodyLoc: payload.bodyLoc } : {}),
  ...(syncOps ? { sync: syncOps } : {}),
})

const alertPushContent = (payload: AlertPushPayload): EncryptedAlertPushContent => ({
  kind: "alert",
  title: payload.title,
  body: payload.body,
  subtitle: payload.subtitle,
  threadId: payload.threadId,
  isThread: payload.isThread ?? false,
  isReplyThread: payload.isReplyThread ?? false,
  ...(payload.titleLoc ? { titleLoc: payload.titleLoc } : {}),
  ...(payload.bodyLoc ? { bodyLoc: payload.bodyLoc } : {}),
})

type PushContentSession = Pick<
  PushSession,
  | "pushContentKeyPublic"
  | "pushContentKeyId"
  | "pushContentVersion"
  | "pushContentKeyAlgorithm"
>

const sessionSupportsEncryptedAlerts = (
  session: PushContentSession,
): session is PushContentSession & { pushContentKeyPublic: Uint8Array; pushContentVersion: number } =>
  sessionSupportsEncryptedPushContent(session) && session.pushContentVersion >= PUSH_CONTENT_ALERT_VERSION

/** Visible pushes older than this are noise; APNs otherwise stores them for an offline device for weeks. */
const visiblePushLifetimeSeconds = 24 * 60 * 60

const sessionSupportsEncryptedPushContent = (
  session: PushContentSession,
): session is PushContentSession & {
  pushContentKeyPublic: Uint8Array
  pushContentVersion: number
  pushContentKeyAlgorithm: string
} => {
  if (!session.pushContentKeyPublic || session.pushContentKeyPublic.length === 0) return false
  if (!session.pushContentVersion || session.pushContentVersion < PUSH_CONTENT_VERSION) return false
  return session.pushContentKeyAlgorithm === PUSH_CONTENT_ALGORITHM
}

/**
 * Why a message push carries only the generic alert, in clear text for the notification
 * extension's health telemetry. Never content: only which server path produced the placeholder.
 */
export type PushPlaceholderReason = "no_device_key" | "encryption_failed" | "too_large" | "generic_alert"

export const buildApnNotification = ({
  session,
  recipientUserId,
  payload,
  silent,
  topic,
  nowSeconds,
  encrypt = encryptSendMessagePushContent,
  onEncryptionError,
  onPayloadTooLarge,
  syncOps,
  badge,
}: {
  session: PushContentSession
  recipientUserId: number
  payload: PushToUserPayload
  silent: boolean
  topic: string
  nowSeconds: number
  /** Recent read/delete state carried inside encrypted message content. */
  syncOps?: NotificationSyncOps
  /** App icon badge for visible pushes. Background pushes cannot carry one. */
  badge?: number
  encrypt?: typeof encryptSendMessagePushContent
  onEncryptionError?: (error: unknown) => void
  onPayloadTooLarge?: (bytes: number) => void
}): Notification | undefined => {
  payload = normalizeNotificationPayload(payload)
  const notification = new Notification()
  notification.topic = topic
  notification.threadId = payload.threadId

  const finalize = (): Notification | undefined => {
    notification.payload = { ...notification.payload, recipientUserId: String(recipientUserId) }
    // apn.length() caches compilation permanently; measure before any fallback mutation.
    const bytes = Buffer.byteLength(JSON.stringify(notification), "utf8")
    if (bytes <= 4_096) return notification
    onPayloadTooLarge?.(bytes)
    if (payload.kind === "alert" && notification.payload?.["encryptedContent"]) {
      const { encryptedContent: _dropped, ...routing } = notification.payload as Record<string, unknown>
      notification.payload = routing
      return Buffer.byteLength(JSON.stringify(notification), "utf8") <= 4_096 ? notification : undefined
    }
    if (payload.kind !== "send_message") return undefined
    // Never send an oversized envelope or expose encrypted content as plaintext.
    // Existing chat/message identity still lets the app open the original message.
    notification.payload = {
      kind: "send_message_encrypted",
      recipientUserId: String(recipientUserId),
      threadId: payload.threadId,
      messageId: payload.messageId,
      placeholderReason: "too_large" satisfies PushPlaceholderReason,
    }
    setGenericMessageAlert(notification)
    return Buffer.byteLength(JSON.stringify(notification), "utf8") <= 4_096 ? notification : undefined
  }

  if (payload.kind === "send_message" || payload.kind === "alert") {
    notification.expiry = nowSeconds + visiblePushLifetimeSeconds
    if (badge !== undefined) notification.badge = badge
  }
  if (payload.kind === "send_message") {
    // A retried send of the same message replaces the shown alert instead of stacking a duplicate.
    notification.collapseId = `${payload.threadId}:${payload.messageId}`.slice(0, 64)
  }

  if (payload.kind === "send_message") {
    let encryptedContent: ReturnType<typeof encryptSendMessagePushContent> | undefined
    if (sessionSupportsEncryptedPushContent(session)) {
      try {
        encryptedContent = encrypt({
          recipientPublicKey: session.pushContentKeyPublic,
          recipientKeyId: session.pushContentKeyId ?? undefined,
          content: messagePushContent(payload, syncOps),
        })
      } catch (error) {
        onEncryptionError?.(error)
      }
    }

    if (sessionSupportsEncryptedPushContent(session)) {
      notification.payload = {
        kind: "send_message_encrypted",
        threadId: payload.threadId,
        messageId: payload.messageId,
        ...(encryptedContent
          ? { encryptedContent }
          : { placeholderReason: "encryption_failed" satisfies PushPlaceholderReason }),
      }
      notification.contentAvailable = true
      notification.mutableContent = true
      configureAlertNotification(notification)
      configureSound({ notification, silent, isUrgentNudge: payload.isUrgentNudge })
      if (payload.isUrgentNudge) {
        configureTimeSensitive(notification)
      }
      setGenericMessageAlert(notification)
      notification.payload = { ...notification.payload, recipientUserId: String(recipientUserId) }
      if (syncOps && encryptedContent && Buffer.byteLength(JSON.stringify(notification), "utf8") > 4_096) {
        // Sync ops are best-effort cleanup. Drop them before any message content.
        return buildApnNotification({
          session, recipientUserId, payload,
          silent, topic, nowSeconds, encrypt, onEncryptionError, onPayloadTooLarge,
        })
      }
      if (payload.photoUrl && encryptedContent && Buffer.byteLength(JSON.stringify(notification), "utf8") > 4_096) {
        // The image is optional. Preserve the encrypted caption before using the generic fallback.
        return buildApnNotification({
          session, recipientUserId, payload: { ...payload, photoUrl: undefined },
          silent, topic, nowSeconds, encrypt, onEncryptionError, onPayloadTooLarge,
        })
      }
    } else {
      configureGenericSendMessageNotification({ notification, payload, silent })
    }
    return finalize()
  }

  if (payload.kind === "alert") {
    let encryptedContent: ReturnType<typeof encryptSendMessagePushContent> | undefined
    if (sessionSupportsEncryptedAlerts(session)) {
      try {
        encryptedContent = encrypt({
          recipientPublicKey: session.pushContentKeyPublic,
          recipientKeyId: session.pushContentKeyId ?? undefined,
          content: alertPushContent(payload),
        })
      } catch (error) {
        onEncryptionError?.(error)
      }
    }
    notification.payload = {
      kind: "alert",
      userId: payload.senderUserId,
      threadId: payload.threadId,
      isThread: payload.isThread ?? false,
      isReplyThread: payload.isReplyThread ?? false,
      ...(encryptedContent
        ? { encryptedContent }
        : {
            placeholderReason: (sessionSupportsEncryptedAlerts(session)
              ? "encryption_failed"
              : "generic_alert") satisfies PushPlaceholderReason,
          }),
    }
    notification.contentAvailable = true
    // Every visible push passes through the extension, so its account check applies to alerts too.
    notification.mutableContent = true
    configureAlertNotification(notification)
    configureSound({ notification, silent })
    notification.alert = { title: "Inline", body: PUSH_TEXT.openToSeeUpdate, "loc-key": PUSH_TEXT.openToSeeUpdate }
    return finalize()
  }

  if (payload.kind === "message_deleted") {
    if (!payload.messageIds.length) return undefined
    configureBackgroundNotification({ notification, expirySeconds: nowSeconds + 60 * 60 })
    notification.payload = {
      kind: "message_deleted",
      threadId: payload.threadId,
      messageIds: payload.messageIds,
    }
    return finalize()
  }

  if (!payload.readUpToMessageId) return undefined
  configureBackgroundNotification({
    notification,
    expirySeconds: nowSeconds + 60 * 10,
    collapseId: `messages_read:${payload.threadId}`,
  })
  notification.payload = {
    kind: "messages_read",
    threadId: payload.threadId,
    readUpToMessageId: payload.readUpToMessageId,
  }
  return finalize()
}

/**
 * Sets the app icon badge and nothing else: no alert, no sound, no extension, no app launch.
 * Unlike background pushes it also reaches an app the person force-quit.
 */
export const buildApnBadgeNotification = ({
  badge,
  recipientUserId,
  topic,
  nowSeconds,
}: {
  badge: number
  recipientUserId: number
  topic: string
  nowSeconds: number
}): Notification => {
  const notification = new Notification()
  notification.topic = topic
  configureAlertNotification(notification)
  notification.priority = 5
  notification.badge = badge
  notification.expiry = nowSeconds + 60 * 60
  notification.collapseId = "badge"
  notification.payload = { kind: "badge", recipientUserId: String(recipientUserId) }
  return notification
}

export type PreparedPushSubmission = () => Promise<void>

/** Resolve devices and build payloads before the caller's final content-access check. */
export const preparePushNotificationToUser = async (
  { userId, payload }: SendPushToUserInput,
  /** The user's push sessions when the caller loaded them for many recipients at once. */
  preloaded?: { sessions: PushSession[] },
): Promise<PreparedPushSubmission | undefined> => {
  try {
    const userSessions = uniquePushSessions(preloaded?.sessions ?? await SessionsModel.getValidPushSessionsByUserId(userId))

    if (!userSessions.length) {
      return
    }

    let silent = false
    if (payload.kind === "send_message" || payload.kind === "alert") {
      let settings: Awaited<ReturnType<typeof getCachedUserSettings>> | undefined
      try {
        settings = await getCachedUserSettings(userId)
        silent = settings?.notifications.silent ?? false
      } catch (error) {
        log.error("Failed to load notification sound settings", {
          error,
          userId,
        })
      }
      if (payload.kind === "alert" && !(await alertAllowedByNotificationSettings(userId, settings, payload.chatId))) {
        return
      }
    }

    const hasApnsSession = userSessions.some((session) => session.pushNotificationProvider === "apns")
    let syncOps: NotificationSyncOps | undefined
    if (hasApnsSession || userSessions.some((session) => session.pushNotificationProvider === "fcm")) {
      try {
        if (payload.kind === "messages_read") {
          await notificationSyncOpsTracker.recordRead(userId, payload.threadId, payload.readUpToMessageId)
        } else if (payload.kind === "message_deleted") {
          await notificationSyncOpsTracker.recordDeleted(userId, payload.threadId, payload.messageIds)
        } else if (payload.kind === "send_message" && userSessions.some(sessionSupportsEncryptedPushContent)) {
          syncOps = await notificationSyncOpsTracker.recent(userId)
        }
      } catch (error) {
        log.warn("Notification sync ops unavailable", { error, userId })
      }
    }

    // Visible pushes carry the badge; a read also sends a badge-only push to lower it.
    let badge: number | undefined
    if (hasApnsSession && payload.kind !== "message_deleted") {
      try {
        badge = await getAppBadgeCount(userId)
      } catch (error) {
        log.warn("App badge count unavailable", { error, userId })
      }
    }

    const webPushText = userSessions.some((session) => session.pushNotificationProvider === "web_push")
      ? buildWebPushText({ recipientUserId: userId, payload, silent })
      : undefined
    const connectedSessionIds = webPushText ? await getConnectedSessionIds(userId) : undefined

    const submissions: PreparedPushSubmission[] = []
    for (const session of userSessions) {
      if (session.pushNotificationProvider === "expo_android") {
        submissions.push(...prepareExpoPush({ session, payload, silent, userId }))
        continue
      }
      if (session.pushNotificationProvider === "fcm") {
        const submission = prepareFcmPush({ session, payload, silent, userId, syncOps })
        if (submission) submissions.push(submission)
        continue
      }
      if (session.pushNotificationProvider === "web_push") {
        // A browser with Inline open shows its own notifications.
        const connected = connectedSessionIds?.has(session.id) || connectionManager.getConnectionBySession(userId, session.id)
        if (webPushText && !connected) submissions.push(...prepareWebPush({ session, text: webPushText, userId }))
        continue
      }

      // Dev outbox (scripts/verify): every push is also written to a file; it reaches APNs only
      // with INLINE_DEV_OUTBOX_APNS=1 (a simulator's real sandbox token).
      const outbox = devOutboxDir()
      const apnProvider = !outbox || devOutboxDeliversToApns() ? getApnProvider() : undefined
      if (!apnProvider && !outbox) {
        Log.shared.error("APN provider not found", { userId, sessionId: session.id })
        continue
      }

      const topic = iOSTopic
      if (!topic) continue

      const notification = buildApnNotification({
        session,
        recipientUserId: userId,
        payload,
        silent,
        topic,
        nowSeconds: Math.floor(Date.now() / 1_000),
        syncOps,
        badge,
        onEncryptionError: (error) => {
          log.error("Failed to encrypt push content", {
            error,
            userId,
            sessionId: session.id,
            threadId: payload.threadId,
          })
        },
        onPayloadTooLarge: (bytes) => {
          log.warn("Notification payload exceeded APNs byte budget", { bytes, userId, sessionId: session.id })
        },
      })
      if (!notification) continue
      const notifications = [notification]
      if (payload.kind === "messages_read" && badge !== undefined) {
        notifications.push(
          buildApnBadgeNotification({ badge, recipientUserId: userId, topic, nowSeconds: Math.floor(Date.now() / 1_000) }),
        )
      }

      const token = session.applePushToken
      const sendPush = async (notification: Notification) => {
        if (!token) return
        if (outbox) {
          // The apn typings leave out these two methods the library has at run time.
          const wire = notification as Notification & { headers(): Record<string, unknown>; compile(): string }
          recordDevPush({
            userId, sessionId: session.id, token, topic: notification.topic,
            headers: wire.headers(), payload: JSON.parse(wire.compile()),
          }, outbox)
        }
        if (!apnProvider) return
        try {
          const result = await apnProvider.send(notification, token)
          if (result.failed.length > 0) {
            const summaries = result.failed.map((failure) => summarizeApnFailure(failure))
            const suppressed = summaries.filter((s) => isSuppressedApnFailure(s))
            const important = summaries.filter((s) => !isSuppressedApnFailure(s))

            if (!shouldClearApplePushTokenForFailures(result.failed)) {
              log.warn("Failed to send push notification", {
                failures: important,
                suppressedFailureCount: suppressed.length,
                userId,
                sessionId: session.id,
                threadId: payload.threadId,
              })
            } else if (!apnTokenRejections.record("rejected")) {
              log.error("APNs is rejecting every device token; keeping tokens (check APNs environment and topic)", {
                failures: suppressed,
                sessionId: session.id,
              })
            } else {
              const released = await SessionsModel.releaseRejectedPushToken(session.id, token)
              log.debug("Failed to send push notification (expected)", {
                failures: suppressed,
                released,
                userId,
                sessionId: session.id,
                threadId: payload.threadId,
              })
            }
          } else {
            apnTokenRejections.record("delivered")
            log.debug("Push notification sent successfully", {
              userId,
              threadId: payload.threadId,
            })
          }
        } catch (error) {
          log.error("Error sending push notification", {
            error,
            userId,
            threadId: payload.threadId,
          })
        }
      }

      submissions.push(() => {
        // APNs completion stays detached from the caller as before. Register
        // it so shutdown and test teardown still join the provider result.
        for (const notification of notifications) applicationBackgroundWork.track(sendPush(notification))
        return Promise.resolve()
      })
    }

    if (submissions.length === 0) return undefined
    // Calling the closure starts every prepared provider submission before
    // awaiting any result. No asynchronous preparation follows admission.
    return () => Promise.all(submissions.map((submit) => submit())).then(() => undefined)
  } catch (error) {
    log.error("Error sending push notification", {
      error,
      userId,
      threadId: payload.threadId,
    })
  }
}

export const sendPushNotificationToUser = async (input: SendPushToUserInput): Promise<void> => {
  const submit = await preparePushNotificationToUser(input)
  await submit?.()
}

/**
 * One push per device token. Registration releases a token from superseded sessions, but rows
 * written before that rule can still share a token; delivering both shows the real message next to
 * a placeholder from the session whose key the device no longer has. Keep the newest session that
 * can carry encrypted content.
 */
export function uniquePushSessions<T extends Pick<PushSession, "id" | "applePushToken"> & PushContentSession>(
  sessions: readonly T[],
): T[] {
  const byToken = new Map<string, T>()
  for (const session of sessions) {
    const current = byToken.get(session.applePushToken)
    if (!current) {
      byToken.set(session.applePushToken, session)
      continue
    }
    const rank = (candidate: T) => [sessionSupportsEncryptedPushContent(candidate) ? 1 : 0, candidate.id] as const
    const [currentKey, currentId] = rank(current)
    const [candidateKey, candidateId] = rank(session)
    if (candidateKey > currentKey || (candidateKey === currentKey && candidateId > currentId)) {
      byToken.set(session.applePushToken, session)
    }
  }
  return [...byToken.values()]
}

export function shouldClearApplePushTokenForFailures(failures: readonly unknown[]): boolean {
  return failures.length > 0 && failures.every((failure) => isSuppressedApnFailure(summarizeApnFailure(failure)))
}

/**
 * A misconfigured provider (sandbox vs production, wrong topic) makes APNs reject every token as
 * BadDeviceToken. Releasing on those would wipe every device's registration, so token release
 * pauses while a minute holds many rejections and no delivery.
 */
export class ApnTokenRejectionGuard {
  private events: { at: number; delivered: boolean }[] = []

  constructor(
    private readonly windowMs = 60_000,
    private readonly threshold = 20,
    private readonly now = () => Date.now(),
  ) {}

  /** Records an outcome. For a rejection, returns whether releasing the token is safe. */
  record(outcome: "delivered" | "rejected"): boolean {
    const now = this.now()
    this.events = this.events.filter((event) => now - event.at < this.windowMs)
    this.events.push({ at: now, delivered: outcome === "delivered" })
    if (this.events.length > 4 * this.threshold) this.events.splice(0, this.events.length - 4 * this.threshold)
    if (outcome === "delivered") return true
    const rejected = this.events.filter((event) => !event.delivered).length
    return rejected < this.threshold || this.events.some((event) => event.delivered)
  }
}

const apnTokenRejections = new ApnTokenRejectionGuard()

/**
 * Alerts (invites, integrations, agent attention) follow the same mute settings as messages, as if
 * the recipient was mentioned: only "no notifications", globally or for the chat, silences them.
 */
export async function alertAllowedByNotificationSettings(
  userId: number,
  settings: Awaited<ReturnType<typeof getCachedUserSettings>> | undefined,
  chatId: number | undefined,
): Promise<boolean> {
  try {
    const globalMode = normalizeGlobalNotificationMode(settings)
    const dialogNotificationSettings =
      chatId !== undefined ? (await getInheritedDialogNotificationSettings(chatId, [userId])).get(userId) : undefined
    return resolveEffectiveNotificationMode({ globalMode, dialogNotificationSettings }) !== UserSettingsNotificationsMode.None
  } catch (error) {
    log.warn("Alert notification settings unavailable; delivering", { error, userId })
    return true
  }
}

/**
 * Google passes these on and can't read them: all of it is encrypted for this one install, also
 * who wrote and in which chat. The app opens it and shows the notification itself.
 */
export const buildFcmMessage = ({
  session,
  fid,
  recipientUserId,
  payload,
  silent,
  syncOps,
  encrypt = encryptSendMessagePushContent,
}: {
  session: PushContentSession
  fid: string
  recipientUserId: number
  payload: PushToUserPayload
  silent: boolean
  syncOps?: NotificationSyncOps
  encrypt?: typeof encryptSendMessagePushContent
}): FcmMessage | undefined => {
  if (!sessionSupportsEncryptedPushContent(session)) return undefined
  payload = normalizeNotificationPayload(payload)

  const seal = (content: EncryptedAndroidPushContent): Record<string, string> => ({
    // Another account can have been signed in on the phone since.
    recipientUserId: String(recipientUserId),
    encryptedContent: JSON.stringify(
      encrypt({
        recipientPublicKey: session.pushContentKeyPublic,
        recipientKeyId: session.pushContentKeyId ?? undefined,
        content,
      }),
    ),
  })
  const fits = (data: Record<string, string>) =>
    Object.entries(data).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0) <= 4_096
  const ttl = `${visiblePushLifetimeSeconds}s`

  if (payload.kind === "message_deleted" || payload.kind === "messages_read") {
    if (payload.kind === "message_deleted" ? payload.messageIds.length === 0 : !payload.readUpToMessageId) return undefined
    const data = seal(payload)
    // Nobody sees these, so a sleeping phone may get them when it wakes up.
    return fits(data) ? { fid, data, android: { priority: "NORMAL", ttl } } : undefined
  }

  const urgent = payload.kind === "send_message" && payload.isUrgentNudge === true
  const delivery = { ...(silent && !urgent ? { silent: true } : {}), ...(urgent ? { urgent: true } : {}) }
  // What can be missed goes first when there is too much of it, and then the end of the text.
  const contents: EncryptedAndroidPushContent[] =
    payload.kind === "alert"
      ? [{ ...alertPushContent(payload), ...delivery }]
      : [
          { ...messagePushContent(payload, syncOps), ...delivery },
          { ...messagePushContent(payload, undefined), ...delivery },
          { ...messagePushContent({ ...payload, photoUrl: undefined }, undefined), ...delivery },
          {
            ...messagePushContent({ ...payload, photoUrl: undefined, senderProfilePhotoUrl: undefined }, undefined),
            ...delivery,
            body: notificationBodyText(payload.body, 240),
          },
        ]
  for (const content of contents) {
    const data = seal(content)
    if (fits(data)) return { fid, data, android: { priority: "HIGH", ttl } }
  }
  return undefined
}

const fcmTokenRejections = new ApnTokenRejectionGuard()

/** Whether pushes for Android can leave this server. One that can't send them doesn't register a phone either. */
export const canSendFcm = (): boolean => isTest || devOutboxDir() !== undefined || getFcmClient() !== undefined

function prepareFcmPush({
  session,
  payload,
  silent,
  userId,
  syncOps,
}: {
  session: PushSession
  payload: PushToUserPayload
  silent: boolean
  userId: number
  syncOps?: NotificationSyncOps
}): PreparedPushSubmission | undefined {
  const about = { userId, sessionId: session.id, threadId: payload.threadId }
  const fid = session.applePushToken
  let message: FcmMessage | undefined
  try {
    message = buildFcmMessage({ session, fid, recipientUserId: userId, payload, silent, syncOps })
  } catch (error) {
    log.error("Failed to encrypt push content", { error, ...about })
  }
  if (!message) return undefined

  const outbox = devOutboxDir()
  const client = getFcmClient()
  if (!client && !outbox) {
    log.error("No key for Google's push service", about)
    return undefined
  }

  const send = async (message: FcmMessage) => {
    if (outbox) recordDevPush({ userId, sessionId: session.id, token: fid, headers: message.android, payload: message.data }, outbox)
    if (!client) return
    const result = await client.send(message)
    if (result.status === "sent") {
      fcmTokenRejections.record("delivered")
      log.debug("Push notification sent successfully", about)
    } else if (result.status === "failed") {
      log.warn("Failed to send push notification", { reason: result.reason, httpStatus: result.httpStatus, ...about })
    } else if (!fcmTokenRejections.record("rejected")) {
      log.error("Google knows none of the phones; keeping their registrations (check the Firebase project)", { reason: result.reason, ...about })
    } else {
      const released = await SessionsModel.releaseRejectedPushToken(session.id, fid)
      log.debug("Failed to send push notification (expected)", { reason: result.reason, released, ...about })
    }
  }
  return () => {
    applicationBackgroundWork.track(
      send(message).catch((error: unknown) => log.error("Error sending push notification", { error, ...about })),
    )
    return Promise.resolve()
  }
}

function prepareExpoPush({
  session,
  payload,
  silent,
  userId,
}: {
  session: PushSession
  payload: PushToUserPayload
  silent: boolean
  userId: number
}): PreparedPushSubmission[] {
  if (!session.applePushToken || !isExpoPushToken(session.applePushToken)) {
    log.warn("Invalid Expo push token", {
      userId,
      sessionId: session.id,
      threadId: payload.threadId,
    })
    return []
  }

  const message = buildExpoPushMessage({
    to: session.applePushToken,
    payload,
    silent,
  })
  if (!message) return []

  const expo = getExpoPushClient()
  const chunks = expo.chunkPushNotifications([message])

  return chunks.map((chunk) => async () => {
    try {
      const tickets = await expo.sendPushNotificationsAsync(chunk)
      await handleExpoTickets({ tickets, session, payload, userId })
    } catch (error) {
      log.error("Error sending Expo push notification", {
        error,
        userId,
        sessionId: session.id,
        threadId: payload.threadId,
      })
    }
  })
}

export function buildExpoPushMessage({
  to,
  payload,
  silent,
}: {
  to: string
  payload: PushToUserPayload
  silent: boolean
}): ExpoPushMessage | undefined {
  payload = normalizeNotificationPayload(payload)
  const baseData = expoDataForPayload(payload)
  const shouldSound =
    payload.kind === "send_message"
      ? shouldPlayNotificationSound({ silent, isUrgentNudge: payload.isUrgentNudge })
      : payload.kind === "alert"
        ? shouldPlayNotificationSound({ silent })
        : false

  if (payload.kind === "send_message") {
    const message: ExpoPushMessage = {
      to,
      title: genericEncryptedAlertTitle,
      body: genericEncryptedAlertBody,
      data: baseData,
      sound: shouldSound ? "default" : undefined,
      priority: payload.isUrgentNudge ? "high" : "default",
      channelId: payload.isUrgentNudge ? "urgent" : silent ? "messages_silent" : "messages",
    }
    return message
  }

  if (payload.kind === "alert") {
    return {
      to,
      title: "Inline",
      body: "Open Inline to see the update.",
      data: baseData,
      sound: shouldSound ? "default" : undefined,
      priority: "default",
      channelId: silent ? "messages_silent" : "messages",
    }
  }

  if (payload.kind === "message_deleted" || payload.kind === "messages_read") {
    return {
      to,
      data: baseData,
      priority: "normal",
    }
  }

  return undefined
}

function expoDataForPayload(payload: PushToUserPayload): Record<string, unknown> {
  if (payload.kind === "send_message") {
    return {
      kind: "send_message",
      userId: payload.senderUserId,
      senderUserId: payload.senderUserId,
      threadId: payload.threadId,
      isThread: payload.isThread ?? false,
      isReplyThread: payload.isReplyThread ?? false,
      messageId: payload.messageId,
      isUrgentNudge: payload.isUrgentNudge ?? false,
    }
  }

  if (payload.kind === "alert") {
    return {
      kind: "alert",
      userId: payload.senderUserId,
      threadId: payload.threadId,
      isThread: payload.isThread ?? false,
      isReplyThread: payload.isReplyThread ?? false,
    }
  }

  if (payload.kind === "message_deleted") {
    return {
      kind: "message_deleted",
      threadId: payload.threadId,
      messageIds: payload.messageIds,
    }
  }

  return {
    kind: "messages_read",
    threadId: payload.threadId,
    readUpToMessageId: payload.readUpToMessageId,
  }
}

/** What the browser's service worker gets. Undefined for what is not sent to browsers: all but messages and reactions. */
function buildWebPushText({
  recipientUserId,
  payload,
  silent,
}: {
  recipientUserId: number
  payload: PushToUserPayload
  silent: boolean
}): string | undefined {
  payload = normalizeNotificationPayload(payload)
  if (payload.kind !== "send_message" && payload.kind !== "alert") return undefined
  const messageId = payload.kind === "send_message" ? payload.messageId : payload.reactedMessageId
  const chatId = /^chat_(\d+)$/.exec(payload.threadId)?.[1]
  if (!messageId || !chatId) return undefined

  const urgent = payload.kind === "send_message" && payload.isUrgentNudge === true
  return JSON.stringify({
    v: 1,
    userId: String(recipientUserId),
    kind: payload.kind === "send_message" ? "message" : "reaction",
    chatId,
    messageId,
    title: payload.title,
    body: payload.body,
    silent: !shouldPlayNotificationSound({ silent, isUrgentNudge: urgent }),
    urgent,
  })
}

/** Sessions with an open connection to any server. Without an answer nobody counts as connected. */
async function getConnectedSessionIds(userId: number): Promise<Set<number>> {
  try {
    const view = await connectionDirectory.list(userId)
    return new Set(view.status === "available" ? view.connections.map((connection) => connection.sessionId) : [])
  } catch (error) {
    log.warn("Connected sessions unavailable", { error, userId })
    return new Set()
  }
}

function prepareWebPush({
  session,
  text,
  userId,
}: {
  session: PushSession
  text: string
  userId: number
}): PreparedPushSubmission[] {
  const subscription = decodeWebPushToken(session.applePushToken)
  if (!subscription) {
    log.warn("Invalid browser push subscription", { userId, sessionId: session.id })
    return []
  }
  const details = { userId, sessionId: session.id, host: webPushHost(subscription.endpoint) }

  const outbox = devOutboxDir()
  if (outbox) {
    return [async () => {
      recordDevPush({ userId, sessionId: session.id, token: details.host ?? "", headers: {}, payload: JSON.parse(text) }, outbox)
    }]
  }

  const send = async () => {
    try {
      const status = await sendWebPush(subscription, text)
      if (status >= 200 && status < 300) {
        log.debug("Browser push accepted", details)
      } else if (status === 404 || status === 410) {
        const released = await SessionsModel.releaseRejectedPushToken(session.id, session.applePushToken)
        log.debug("Browser push subscription ended", { ...details, status, released })
      } else if (status === 400 || status === 401 || status === 403) {
        log.error("Push service refused our browser push", { ...details, status })
      } else {
        log.warn("Browser push failed", { ...details, status })
      }
    } catch (error) {
      // Never the error itself: Bun's names the whole address.
      log.warn("Browser push failed", { ...details, errorName: error instanceof Error ? error.name : "UnknownError" })
    }
  }
  return [() => {
    // As for APNs: the caller does not wait for a push service, shutdown does.
    applicationBackgroundWork.track(send())
    return Promise.resolve()
  }]
}

async function handleExpoTickets({
  tickets,
  session,
  payload,
  userId,
}: {
  tickets: ExpoPushTicket[]
  session: PushSession
  payload: PushToUserPayload
  userId: number
}) {
  for (const ticket of tickets) {
    if (ticket.status === "ok") {
      log.debug("Expo push notification queued", {
        userId,
        sessionId: session.id,
        threadId: payload.threadId,
        ticketId: ticket.id,
      })
      continue
    }

    log.warn("Expo push notification failed", {
      userId,
      sessionId: session.id,
      threadId: payload.threadId,
      message: ticket.message,
      details: ticket.details,
    })

    if (ticket.details?.error === "DeviceNotRegistered") {
      await SessionsModel.releaseRejectedPushToken(session.id, session.applePushToken)
    }
  }
}
