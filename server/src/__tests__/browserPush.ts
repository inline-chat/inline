import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto"
import { SessionsModel } from "@in/server/db/models/sessions"
import { encodeWebPushToken, type WebPushSubscription } from "@in/server/libs/webPush"

/** A browser's side of a push subscription: it holds the private key and reads what a push service hands it. */
export function fakeBrowser(endpoint = "https://fcm.googleapis.com/fcm/send/secret-path") {
  const ecdh = createECDH("prime256v1")
  ecdh.generateKeys()
  const auth = randomBytes(16)
  const subscription: WebPushSubscription = { endpoint, p256dh: ecdh.getPublicKey(), auth }
  return {
    subscription,
    token: encodeWebPushToken(subscription),
    register: (sessionId: number) =>
      SessionsModel.updatePushNotificationDetails(sessionId, {
        applePushToken: encodeWebPushToken(subscription),
        pushNotificationProvider: "web_push",
      }),
    /** RFC 8291 section 3.4, the receiver's half. */
    read(body: Uint8Array): string {
      const bytes = Buffer.from(body)
      const salt = bytes.subarray(0, 16)
      const senderKey = bytes.subarray(21, 21 + bytes[20]!)
      const record = bytes.subarray(21 + bytes[20]!)
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), senderKey])
      const secret = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(senderKey), auth, info, 32))
      const key = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: aes128gcm\0", 16))
      const nonce = Buffer.from(hkdfSync("sha256", secret, salt, "Content-Encoding: nonce\0", 12))
      const decipher = createDecipheriv("aes-128-gcm", key, nonce)
      decipher.setAuthTag(record.subarray(-16))
      const padded = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()])
      if (padded.at(-1) !== 2) throw new Error("Not a single, last record")
      return padded.subarray(0, -1).toString("utf8")
    },
  }
}
