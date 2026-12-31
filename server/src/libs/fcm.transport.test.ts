import { afterEach, describe, expect, it } from "bun:test"
import { generateKeyPairSync, verify } from "node:crypto"
import { FcmClient, classifyFcmFailure, parseServiceAccount, type FcmMessage } from "./fcm"

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const key = {
  project_id: "inline-test",
  client_email: "push@inline-test.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
}
const message: FcmMessage = { fid: "device", data: { a: "b" }, android: { priority: "HIGH", ttl: "86400s" } }

type Answer = { status: number; body?: unknown; headers?: Record<string, string> }
const servers: { stop(force: boolean): Promise<void> }[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

/** A stand-in for both of Google's servers, which gives these answers one after the other and then says yes. */
const google = (answers: Answer[] = [], access: Answer[] = []) => {
  const asked: { form: URLSearchParams }[] = []
  const pushed: { path: string; authorization: string | null; body: unknown }[] = []
  const waits: number[] = []
  let now = 1_800_000_000_000
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/token") {
        asked.push({ form: new URLSearchParams(await request.text()) })
        const answer = access.shift() ?? { status: 200, body: { access_token: `access-${asked.length}`, expires_in: 3_600 } }
        return Response.json(answer.body ?? {}, { status: answer.status })
      }
      pushed.push({ path: url.pathname, authorization: request.headers.get("authorization"), body: await request.json() })
      const answer = answers.shift() ?? { status: 200, body: { name: "projects/inline-test/messages/1" } }
      return Response.json(answer.body ?? {}, { status: answer.status, headers: answer.headers })
    },
  })
  servers.push(server)
  const account = parseServiceAccount(JSON.stringify({ ...key, token_uri: `${server.url.origin}/token` }))!
  const client = new FcmClient(account, {
    origin: server.url.origin,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms)
      now += ms
    },
  })
  return { client, asked, pushed, waits, later: (ms: number) => (now += ms), tokenUri: account.tokenUri }
}
const failure = (errorCode: string, more: object[] = []) => ({
  error: { status: "X", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }, ...more] },
})

describe("FCM transport", () => {
  it("signs in once and sends the message as Google wants it", async () => {
    const { client, asked, pushed, tokenUri } = google()
    expect(await Promise.all([client.send(message), client.send(message)])).toEqual([{ status: "sent" }, { status: "sent" }])
    expect(asked).toHaveLength(1)
    expect(asked[0]!.form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer")
    const [header, claims, signature] = asked[0]!.form.get("assertion")!.split(".")
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, "base64url"))).toBe(true)
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: key.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: tokenUri,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    })
    expect(pushed[0]).toEqual({ path: "/v1/projects/inline-test/messages:send", authorization: "Bearer access-1", body: { message } })
  })

  it("asks for access again before it ends, and when Google doesn't take it any more", async () => {
    const { client, asked, pushed, waits, later } = google()
    await client.send(message)
    later(54 * 60_000)
    await client.send(message)
    expect(asked).toHaveLength(1)
    later(2 * 60_000)
    await client.send(message)
    expect(asked).toHaveLength(2)

    const refused = google([{ status: 401, body: { error: { status: "UNAUTHENTICATED" } } }])
    expect(await refused.client.send(message)).toEqual({ status: "sent" })
    expect(refused.pushed.map((one) => one.authorization)).toEqual(["Bearer access-1", "Bearer access-2"])
    expect(refused.waits).toEqual([])
    expect(pushed).toHaveLength(3)
    expect(waits).toEqual([])
  })

  it("waits as long as Google says, and gives up in the end", async () => {
    const busy = google([{ status: 429, body: failure("QUOTA_EXCEEDED"), headers: { "retry-after": "7" } }])
    expect(await busy.client.send(message)).toEqual({ status: "sent" })
    expect(busy.waits).toHaveLength(1)
    expect(busy.waits[0]).toBeWithin(7_000, 8_401)

    const restarting = google([{ status: 503, body: failure("UNAVAILABLE") }])
    expect(await restarting.client.send(message)).toEqual({ status: "sent" })
    expect(restarting.waits[0]).toBeWithin(10_000, 12_001)

    // All of it together takes no longer than a restarting server has.
    const down = google(Array.from({ length: 5 }, () => ({ status: 500, body: failure("INTERNAL") })))
    expect(await down.client.send(message)).toEqual({ status: "failed", reason: "INTERNAL", httpStatus: 500 })
    expect(down.pushed).toHaveLength(2)

    const quota = google([{ status: 429, body: failure("QUOTA_EXCEEDED") }])
    expect(await quota.client.send(message)).toMatchObject({ status: "failed", reason: "QUOTA_EXCEEDED" })
    expect(quota.waits).toEqual([])

    const long = google([{ status: 503, body: failure("UNAVAILABLE"), headers: { "retry-after": "600" } }])
    expect(await long.client.send(message)).toMatchObject({ status: "failed", reason: "UNAVAILABLE" })
    expect(long.waits).toEqual([])
  })

  it("doesn't throw when the key isn't good or nobody answers", async () => {
    const wrong = google([], [{ status: 400, body: { error: "invalid_grant" } }])
    expect(await wrong.client.send(message)).toEqual({ status: "failed", reason: "ACCESS_invalid_grant" })
    expect(wrong.pushed).toHaveLength(0)

    const slept: number[] = []
    const nobody = new FcmClient(parseServiceAccount(JSON.stringify({ ...key, token_uri: "http://127.0.0.1:1/token" }))!, {
      sleep: async (ms) => void slept.push(ms),
    })
    expect(await nobody.send(message)).toEqual({ status: "failed", reason: "NETWORK" })
    expect(slept).toHaveLength(2)
  })
})

describe("what a refusal says about the phone", () => {
  const violation = (field: string) => ({ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field }] })
  it("gives up a phone only when it is gone", () => {
    expect(classifyFcmFailure(404, failure("UNREGISTERED"))).toEqual({ status: "gone", reason: "UNREGISTERED" })
    expect(classifyFcmFailure(403, failure("SENDER_ID_MISMATCH"))).toEqual({ status: "failed", reason: "SENDER_ID_MISMATCH", httpStatus: 403 })
    expect(classifyFcmFailure(400, failure("INVALID_ARGUMENT", [violation("message.token")]))).toMatchObject({ status: "gone" })
    expect(classifyFcmFailure(400, failure("INVALID_ARGUMENT", [violation("message.fid")]))).toMatchObject({ status: "gone" })
    expect(classifyFcmFailure(400, failure("INVALID_ARGUMENT", [violation("message.data")]))).toMatchObject({ status: "failed" })
    expect(classifyFcmFailure(400, failure("INVALID_ARGUMENT"))).toMatchObject({ status: "failed" })
    expect(classifyFcmFailure(403, { error: { status: "PERMISSION_DENIED" } })).toMatchObject({ status: "failed", reason: "PERMISSION_DENIED" })
    expect(classifyFcmFailure(404, undefined)).toEqual({ status: "failed", reason: "HTTP_404", httpStatus: 404 })
  })
})

describe("service account key", () => {
  it("reads the file as it is and as base64", () => {
    const text = JSON.stringify(key)
    expect(parseServiceAccount(text)?.projectId).toBe("inline-test")
    expect(parseServiceAccount(Buffer.from(text).toString("base64"))?.clientEmail).toBe(key.client_email)
    expect(parseServiceAccount(undefined)).toBeUndefined()
    expect(parseServiceAccount("{}")).toBeUndefined()
  })
})
