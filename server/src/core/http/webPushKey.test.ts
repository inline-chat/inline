import { afterEach, expect, it } from "bun:test"
import { webPushPublicKey } from "@in/server/libs/webPush"
import { handleWebPushKey } from "./webPushKey"

const address = "https://api.inline.chat/.well-known/inline-web-push-key"
const rootKey = process.env["ENCRYPTION_KEY"]
afterEach(() => {
  if (rootKey === undefined) delete process.env["ENCRYPTION_KEY"]
  else process.env["ENCRYPTION_KEY"] = rootKey
})

it("gives any web page the key to subscribe with", async () => {
  const response = handleWebPushKey(new Request(address))!
  expect(response.status).toBe(200)
  expect(response.headers.get("access-control-allow-origin")).toBe("*")
  expect(response.headers.get("cache-control")).toBe("no-store")
  const key = await response.text()
  expect(key).toBe(webPushPublicKey()!)
  expect(key).toMatch(/^[A-Za-z0-9_-]{87}$/)
  expect(Buffer.from(key, "base64url")).toHaveLength(65)
})

it("has no key when the server has none to derive it from", () => {
  delete process.env["ENCRYPTION_KEY"]
  const response = handleWebPushKey(new Request(address))!
  expect(response.status).toBe(404)
  expect(response.headers.get("access-control-allow-origin")).toBe("*")
})

it("leaves every other request alone", () => {
  expect(handleWebPushKey(new Request(address, { method: "POST" }))).toBeUndefined()
  expect(handleWebPushKey(new Request(`${address}/`))).toBeUndefined()
  expect(handleWebPushKey(new Request("https://api.inline.chat/.well-known/inline-protocol"))).toBeUndefined()
})
