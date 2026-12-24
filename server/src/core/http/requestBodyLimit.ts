import { routedPath } from "./routedPath"

/** Bot uploads keep the listener cap Bun had before `/v1/uploadFile` got its own. */
export const DEFAULT_HTTP_REQUEST_MAX_BYTES = 128 * 1024 * 1024

/** The longest message (MAX_MESSAGE_TEXT_UTF16_UNITS) stays under 1 MB fully escaped. */
export const SIGNED_IN_REQUEST_MAX_BYTES = 2 * 1024 * 1024

/** A full skill catalog (BOT_SKILL_LIMIT) is 6.5 MB with every character escaped. */
export const BOT_SKILLS_REQUEST_MAX_BYTES = 8 * 1024 * 1024

/** Longer bodies, and those sent without a length, are read once the sender is signed in. */
export const SIGNED_OUT_REQUEST_MAX_BYTES = 64 * 1024

/** HTTP RPC and the transcription worker check their caller first and read at most this much. */
export const SELF_BOUNDED_REQUEST_MAX_BYTES = 256 * 1024

/** The most a signed-in and a signed-out sender may send, whatever the content type. */
export const httpRequestBodyCaps = (request: Request): readonly [signedIn: number, signedOut: number] => {
  const path = routedPath(new URL(request.url).pathname)
  if (path === "/v1/rpc" || path.startsWith("/_internal/grid-transcription/")) {
    return [SELF_BOUNDED_REQUEST_MAX_BYTES, SELF_BOUNDED_REQUEST_MAX_BYTES]
  }
  // `/bot/<method>` and `/bot<token>/<method>`.
  const botMethod = /^\/bot[^/]*\/(setmyskills|uploadfile)$/.exec(path)?.[1]
  if (botMethod === "uploadfile") return [DEFAULT_HTTP_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES]
  if (botMethod === "setmyskills") return [BOT_SKILLS_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES]
  return [SIGNED_IN_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES]
}

export const isLegacyFileUploadRequest = (request: Request): boolean =>
  request.method === "POST" && routedPath(new URL(request.url).pathname) === "/v1/uploadfile"

const awaitingSignIn = new WeakMap<Request, () => void>()

/**
 * Set for a body to be read after sign-in: the route authenticates first,
 * then calls this to raise the cap. Routes that never do keep the smaller one.
 */
export const bodyAwaitingSignIn = (request: Request): (() => void) | undefined => awaitingSignIn.get(request)

/** Enforce the cap before raw compatibility parsers can buffer the body. */
export const limitHttpRequestBody = (
  request: Request,
  maxBytes = DEFAULT_HTTP_REQUEST_MAX_BYTES,
  signedOutMaxBytes = maxBytes,
): Response | { request: Request; limitReached: Promise<Response> } => {
  const tooLarge = () => new Response("Request body too large", { status: 413 })
  const contentLength = request.headers.get("content-length")
  if (contentLength !== null && Number(contentLength) > maxBytes) return tooLarge()
  let reached!: (response: Response) => void
  const limitReached = new Promise<Response>((resolve) => { reached = resolve })
  if (!request.body) return { request, limitReached }
  const controller = new AbortController()
  let received = 0
  let allowed = signedOutMaxBytes
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      received += chunk.byteLength
      if (received > allowed) {
        const reason = new RangeError("Request body too large")
        reached(tooLarge())
        controller.abort(reason)
        throw reason
      }
      output.enqueue(chunk)
    },
  }))
  const init: RequestInit & { readonly duplex: "half" } = {
    method: request.method,
    body,
    signal: AbortSignal.any([request.signal, controller.signal]),
    duplex: "half",
  }
  const limited = new Request(request, init)
  if (signedOutMaxBytes < maxBytes && (contentLength === null || Number(contentLength) > signedOutMaxBytes)) {
    awaitingSignIn.set(limited, () => { allowed = maxBytes })
  }
  return { request: limited, limitReached }
}
