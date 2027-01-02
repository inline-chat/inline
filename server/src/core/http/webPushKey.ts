import { webPushPublicKey } from "@in/server/libs/webPush"

const WEB_PUSH_KEY_PATH = "/.well-known/inline-web-push-key"

/** The key a browser subscribes with, as plain text: the 65 byte P-256 point in base64url. 404 where Web Push is off. */
export const handleWebPushKey = (request: Request): Response | undefined => {
  if (request.method !== "GET" || new URL(request.url).pathname !== WEB_PUSH_KEY_PATH) return undefined
  const key = webPushPublicKey()
  return new Response(key ?? "Not found", {
    status: key ? 200 : 404,
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
    },
  })
}
