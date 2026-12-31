import {
  PushNotificationProvider,
  PushContentEncryptionKey_Algorithm,
  type RegisterDeviceInput,
  type RegisterDeviceResult,
} from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { updatePushNotificationDetails as updatePushNotificationDetailsFunction } from "@in/server/functions/user.updatePushNotificationDetails"
import type { SessionPushNotificationProvider } from "@in/server/db/models/sessions"
import { PUSH_CONTENT_ALERT_VERSION } from "@in/server/modules/notifications/pushContentEncryption"
import { canSendFcm } from "@in/server/modules/notifications/sendToUser"
import { encodeWebPushToken, parseWebPushSubscription, webPushHost, webPushPublicKey } from "@in/server/libs/webPush"
import { Log } from "@in/server/utils/log"

const log = new Log("user.updatePushNotificationDetails")

export const updatePushNotificationDetailsHandler = async (
  input: RegisterDeviceInput,
  handlerContext: HandlerContext,
): Promise<RegisterDeviceResult> => {
  const legacyToken = input.applePushToken?.trim()
  let pushToken = legacyToken
  let pushNotificationProvider: SessionPushNotificationProvider | undefined

  if (input.notificationMethod) {
    const provider = input.notificationMethod.provider
    const method = input.notificationMethod.method

    if (provider === PushNotificationProvider.APNS && method.oneofKind === "apns") {
      pushToken = method.apns.deviceToken.trim()
      pushNotificationProvider = "apns"
    } else if (provider === PushNotificationProvider.EXPO_ANDROID && method.oneofKind === "expoAndroid") {
      pushToken = method.expoAndroid.expoPushToken.trim()
      pushNotificationProvider = "expo_android"
    } else if (provider === PushNotificationProvider.FCM && method.oneofKind === "fcm") {
      // Without a key we could only say that something came, and Android shows nothing by itself.
      if (!input.pushContentEncryptionKey || (input.pushContentVersion ?? 0) < PUSH_CONTENT_ALERT_VERSION) {
        throw RealtimeRpcError.BadRequest()
      }
      // The app looks for another way when a server can't do this, so it has to hear of it.
      if (!canSendFcm()) throw RealtimeRpcError.BadRequest()
      pushToken = method.fcm.installationId.trim()
      pushNotificationProvider = "fcm"
    } else if (provider === PushNotificationProvider.WEB_PUSH && method.oneofKind === "webPush" && webPushPublicKey()) {
      const { endpoint, p256Dh: p256dh, auth } = method.webPush
      const subscription = parseWebPushSubscription({ endpoint, p256dh, auth })
      if (!subscription) {
        log.warn("Refused a browser push subscription", { host: webPushHost(endpoint) })
        throw RealtimeRpcError.BadRequest()
      }
      pushToken = encodeWebPushToken(subscription)
      pushNotificationProvider = "web_push"
    } else {
      throw RealtimeRpcError.BadRequest()
    }
  }

  if (!pushToken) {
    throw RealtimeRpcError.BadRequest()
  }

  // Web Push brings its own encryption key.
  if (
    (pushNotificationProvider === "expo_android" || pushNotificationProvider === "web_push") &&
    input.pushContentEncryptionKey
  ) {
    throw RealtimeRpcError.BadRequest()
  }

  if (input.pushContentEncryptionKey) {
    const key = input.pushContentEncryptionKey
    if (key.publicKey.length !== 32) {
      throw RealtimeRpcError.BadRequest()
    }
    if (key.algorithm !== PushContentEncryptionKey_Algorithm.X25519_HKDF_SHA256_AES256_GCM) {
      throw RealtimeRpcError.BadRequest()
    }
  }

  await updatePushNotificationDetailsFunction(
    {
      applePushToken: pushToken,
      pushNotificationProvider,
      pushContentEncryptionKey: input.pushContentEncryptionKey
        ? {
            publicKey: input.pushContentEncryptionKey.publicKey,
            keyId: input.pushContentEncryptionKey.keyId || undefined,
            algorithm:
              input.pushContentEncryptionKey.algorithm !== PushContentEncryptionKey_Algorithm.UNSPECIFIED
                ? PushContentEncryptionKey_Algorithm[input.pushContentEncryptionKey.algorithm]
                : undefined,
          }
        : undefined,
      pushContentVersion: input.pushContentVersion !== undefined ? Number(input.pushContentVersion) : undefined,
      // `supportsFilteredSyncPushes` is ignored: Inline has no notification filtering entitlement,
      // so read/delete sync always travels as a background push.
    },
    {
      currentSessionId: handlerContext.sessionId,
      currentUserId: handlerContext.userId,
    },
  )

  return {}
}
