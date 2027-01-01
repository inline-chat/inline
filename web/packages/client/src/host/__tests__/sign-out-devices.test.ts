import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import type { TxId } from "@inline/core-protocol"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

describe("signing out another device", () => {
  it.each([
    ["session_too_new", "Wait 24 hours after signing in, or use a device that's been signed in longer."],
    ["session_too_new_check_email", "Check your email. Open the link we sent you to sign out that device."],
  ])("says what to do when the server answers %s", async (reason, message) => {
    const mh = new ModelHost()
    running.push(mh)
    await mh.start()
    mh.respond = (method) =>
      method === Method.REVOKE_SESSION ? { error: { code: RpcError_Code.BAD_REQUEST, message: reason } } : undefined
    const tx = "revoke" as TxId
    mh.intent(tx, { kind: "revokeSession", sessionId: "2" })
    expect(await mh.final(tx)).toMatchObject({ status: "rejected", reason: "server", message })
  })
})
