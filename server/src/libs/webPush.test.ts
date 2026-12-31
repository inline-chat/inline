import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test"
import { createPublicKey, verify } from "node:crypto"
import { fakeBrowser } from "@in/server/__tests__/browserPush"
import {
  decodeWebPushToken,
  encodeWebPushToken,
  encryptWebPush,
  MAX_WEB_PUSH_TEXT_BYTES,
  parseWebPushSubscription,
  sendWebPush,
  webPushHost,
  webPushPublicKey,
} from "./webPush"

const bytes = (value: string) => Buffer.from(value, "base64url")
const rootKey = process.env["ENCRYPTION_KEY"]

afterEach(() => {
  setSystemTime()
  if (rootKey === undefined) delete process.env["ENCRYPTION_KEY"]
  else process.env["ENCRYPTION_KEY"] = rootKey
})

describe("Web Push encryption", () => {
  it("gives the example of RFC 8291 section 5, byte for byte", () => {
    const body = encryptWebPush(
      {
        p256dh: bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
        auth: bytes("BTBZMqHH6r4Tts7J_aSIgg"),
      },
      Buffer.from("When I grow up, I want to be a watermelon"),
      { privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: bytes("DGv6ra1nlYgDCS1FRnbzlw") },
    )
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    )
  })

  it("uses a new key and salt for each message", () => {
    const browser = fakeBrowser()
    const [first, second] = [1, 2].map(() => encryptWebPush(browser.subscription, Buffer.from("same")))
    expect(first!.subarray(0, 16)).not.toEqual(second!.subarray(0, 16))
    expect(first!.subarray(21, 86)).not.toEqual(second!.subarray(21, 86))
    expect([browser.read(first!), browser.read(second!)]).toEqual(["same", "same"])
  })

  it("fills one record of 4096 bytes and refuses more", () => {
    const { subscription } = fakeBrowser()
    expect(encryptWebPush(subscription, Buffer.alloc(MAX_WEB_PUSH_TEXT_BYTES))).toHaveLength(4_096)
    expect(() => encryptWebPush(subscription, Buffer.alloc(MAX_WEB_PUSH_TEXT_BYTES + 1))).toThrow(RangeError)
  })
})

describe("Web Push subscriptions", () => {
  const { subscription } = fakeBrowser()
  const parse = (change: Partial<typeof subscription>) => parseWebPushSubscription({ ...subscription, ...change })

  it("takes the push services of Chrome, Firefox, Safari and Edge", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://FCM.googleapis.com:443/wp/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/abc",
      "https://wns2-by3p.notify.windows.com/w/?token=abc",
    ]) {
      expect([endpoint, parse({ endpoint })?.endpoint]).toEqual([endpoint, new URL(endpoint).href])
    }
  })

  it("refuses every other address", () => {
    for (const endpoint of [
      "",
      "not an address",
      "http://fcm.googleapis.com/fcm/send/abc",
      "wss://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user@fcm.googleapis.com/fcm/send/abc",
      "https://:password@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com@example.com/",
      "https://fcm.googleapis.com.example.com/",
      "https://fcm.googleapis.com./fcm/send/abc",
      "https://a.fcm.googleapis.com/",
      "https://storage.googleapis.com/",
      "https://push.apple.com/abc",
      "https://.push.apple.com/abc",
      "https://evilpush.apple.com/abc",
      "https://webpush.apple.com.example.com/abc",
      "https://notify.windows.com/abc",
      "https://evilnotify.windows.com/abc",
      "https://localhost/abc",
      "https://127.0.0.1/abc",
      "https://[::1]/abc",
      "https://169.254.169.254/latest/meta-data",
      `https://fcm.googleapis.com/${"a".repeat(2_048)}`,
      // Short as sent, too long once written out.
      `https://fcm.googleapis.com/${"€".repeat(400)}`,
    ]) {
      expect([endpoint, parse({ endpoint })]).toEqual([endpoint, undefined])
    }
  })

  it("refuses a key that is not a point on the curve and a secret of the wrong size", () => {
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)])
    const compressed = Buffer.concat([Buffer.from([2]), subscription.p256dh.subarray(1, 33)])
    const otherForm = Buffer.concat([Buffer.from([6]), subscription.p256dh.subarray(1)])
    for (const p256dh of [offCurve, compressed, otherForm, Buffer.alloc(0), subscription.p256dh.subarray(0, 64)]) {
      expect(parse({ p256dh })).toBeUndefined()
    }
    for (const length of [0, 15, 17]) expect(parse({ auth: Buffer.alloc(length) })).toBeUndefined()
  })

  it("stores a subscription as one string and checks it again when it is read", () => {
    const token = encodeWebPushToken(subscription)
    const read = decodeWebPushToken(token)!
    expect(encodeWebPushToken(read)).toBe(token)
    expect(read.endpoint).toBe(subscription.endpoint)
    expect(decodeWebPushToken(token.replace("fcm.googleapis.com", "internal.example.com"))).toBeUndefined()
    for (const junk of ["", "null", "[]", "{}", "ExponentPushToken[abc]"]) expect(decodeWebPushToken(junk)).toBeUndefined()
  })

  it("gives only the host for the logs", () => {
    expect(webPushHost("https://user:pass@example.com:99/secret?token=secret")).toBe("example.com")
    expect(webPushHost("secret")).toBeUndefined()
  })
})

describe("Web Push signing key", () => {
  it("stays the same for one server key", () => {
    process.env["ENCRYPTION_KEY"] = "0123456789abcdef".repeat(4)
    // Worked out apart from this code. A change here ends every browser's subscription.
    expect(webPushPublicKey()).toBe(
      "BMTWzXcDSAImXuRns8PeWCIRsO41DgHKSyljdhD9JQ_N5298qxSxLSxnPtrzjFtS7CtmWW012VYJlWMziGaSaW0",
    )
    process.env["ENCRYPTION_KEY"] = "1123456789abcdef".repeat(4)
    const other = webPushPublicKey()!
    expect(other).not.toStartWith("BMTWzXcD")
    expect(bytes(other)).toHaveLength(65)
  })

  it("is missing without a usable server key", () => {
    delete process.env["ENCRYPTION_KEY"]
    expect(webPushPublicKey()).toBeUndefined()
    process.env["ENCRYPTION_KEY"] = "short"
    expect(webPushPublicKey()).toBeUndefined()
  })
})

describe("Web Push request", () => {
  const send = async (endpoint: string, text = "hello", status = 201) => {
    const browser = fakeBrowser(endpoint)
    const fetching = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("answer", { status })) as unknown as typeof fetch)
    try {
      expect(await sendWebPush(browser.subscription, text)).toBe(status)
      const [url, init] = fetching.mock.calls[0]!
      return { browser, url, init: init!, headers: new Headers(init!.headers) }
    } finally {
      fetching.mockRestore()
    }
  }
  const claims = (headers: Headers) => {
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(headers.get("authorization")!)!
    const [header, payload, signature] = token!.split(".") as [string, string, string]
    const point = bytes(key!)
    const publicKey = createPublicKey({
      format: "jwk",
      key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    })
    expect(verify("sha256", Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes(signature))).toBe(true)
    expect(JSON.parse(bytes(header).toString())).toEqual({ typ: "JWT", alg: "ES256" })
    return { token, key, payload: JSON.parse(bytes(payload).toString()) as { aud: string; exp: number; sub: string } }
  }

  it("posts the encrypted text, to be kept two minutes, and follows no redirect", async () => {
    const { browser, url, init, headers } = await send("https://web.push.apple.com/secret-path", "Ann: hello")
    expect(url).toBe("https://web.push.apple.com/secret-path")
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("error")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(headers.get("ttl")).toBe("120")
    expect(headers.get("urgency")).toBe("high")
    expect(headers.get("content-encoding")).toBe("aes128gcm")
    expect(headers.has("topic")).toBe(false)
    expect(browser.read(init.body as Uint8Array)).toBe("Ann: hello")
  })

  it("signs for the push service it sends to and keeps the token for hours", async () => {
    const start = Date.now()
    setSystemTime(new Date(start))
    const first = claims((await send("https://web.push.apple.com/one")).headers)
    expect(first.key).toBe(webPushPublicKey())
    expect(first.payload).toEqual({
      aud: "https://web.push.apple.com",
      exp: Math.floor(start / 1_000) + 12 * 60 * 60,
      sub: "https://inline.chat",
    })
    setSystemTime(new Date(start + 10 * 60 * 60 * 1_000))
    expect(claims((await send("https://web.push.apple.com/two")).headers).token).toBe(first.token)
    expect(claims((await send("https://fcm.googleapis.com/one")).headers).payload.aud).toBe("https://fcm.googleapis.com")
    // An hour before it ends there is a new one.
    setSystemTime(new Date(start + 11 * 60 * 60 * 1_000))
    expect(claims((await send("https://web.push.apple.com/three")).headers).token).not.toBe(first.token)
  })

  it("passes on what the push service answers", async () => {
    for (const status of [201, 404, 410, 429, 500]) await send("https://fcm.googleapis.com/one", "hello", status)
  })
})
