import { lookup as nodeLookup } from "node:dns/promises"
import { isIP } from "node:net"
import { pinnedRequest } from "./pinnedRequest.js"

import {
  ALLOWED_IMAGE_TYPES,
  DEFAULT_MAX_BINARY_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
} from "./constants.js"
import { UrlPreviewError } from "./errors.js"
import { isBlockedIp, stripIpv6Brackets } from "./filters.js"
import { normalizePreviewUrl } from "./normalize.js"
import { previewErrorDiagnostic, reportPreviewDiagnostic } from "./diagnostics.js"
import type { FetchBinaryOptions, FetchBinaryResult, FetchImpl, LookupAddress, LookupFn } from "./types.js"

export type FetchWithRedirectsOptions = {
  fetchImpl: FetchImpl
  lookup: LookupFn
  timeoutMs: number
  maxRedirects: number
  userAgent: string
  accept: string
  headers?: Record<string, string>
  /** Providers may further restrict redirect destinations before any DNS lookup. */
  allowRedirect?: (destination: URL) => boolean
  /** Exact internally constructed provider endpoint with a public, non-credential query token.
   * Only this URL may bypass query filtering; redirects still use the ordinary policy.
   */
  trustedProviderEndpoint?: string
}

export type FetchByteRangeOptions = {
  fetchImpl?: FetchImpl
  lookup?: LookupFn
  timeoutMs?: number
  maxRedirects?: number
  maxBytes?: number
  userAgent?: string
  accept?: string
}

export type FetchByteRangeResult = {
  bytes: Uint8Array
  contentType: string
  finalUrl: string
  contentRange?: string
}

export async function fetchBinary(url: string, options: FetchBinaryOptions = {}): Promise<FetchBinaryResult | null> {
  const startedAt = Date.now()
  try {
    const result = await fetchBinaryContent(url, options)
    reportPreviewDiagnostic(options, {
      stage: "image", provider: "generic", outcome: result ? "success" : "blocked", elapsedMs: Date.now() - startedAt,
      ...(!result ? { code: "invalid_url" } : {}),
    })
    return result
  } catch (error) {
    reportPreviewDiagnostic(options, {
      stage: "image", provider: "generic", outcome: "error", elapsedMs: Date.now() - startedAt,
      ...previewErrorDiagnostic(error),
    })
    if (error instanceof UrlPreviewError && ["http_status", "unsupported_content_type"].includes(error.code)) return null
    throw error
  }
}

async function fetchBinaryContent(url: string, options: FetchBinaryOptions): Promise<FetchBinaryResult | null> {
  const normalized = normalizePreviewUrl(url)
  if (!normalized) {
    return null
  }

  const response = await fetchWithRedirects(normalized, {
    fetchImpl: options.fetchImpl ?? fetch,
    lookup: options.lookup ?? defaultLookup,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.1",
  })

  if (!response.response.ok) {
    void response.response.body?.cancel().catch(() => {})
    throw new UrlPreviewError("Preview image server returned an error", "http_status", response.response.status)
  }

  const contentType = baseContentType(response.response.headers.get("content-type"))
  const allowed = options.allowedContentTypes ?? ALLOWED_IMAGE_TYPES
  // Some Loom posters arrive as generic binary data. Limit this exception to
  // the actual CDN thumbnail path and verify JPEG markers before image decoding.
  if (
    contentType === "application/octet-stream" &&
    allowed.includes("image/jpeg") &&
    /^https:\/\/cdn\.loom\.com\/sessions\/thumbnails\/[\w-]+\.jpe?g(?:\?|$)/i.test(response.finalUrl)
  ) {
    const bytes = await readResponseBytes(response.response, options.maxBytes ?? DEFAULT_MAX_BINARY_BYTES)
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
      throw new UrlPreviewError("Invalid Loom thumbnail", "unsupported_content_type")
    }
    return { bytes, contentType: "image/jpeg", finalUrl: response.finalUrl }
  }
  if (!contentType || !allowed.some((type) => contentType === type || contentType.startsWith(`${type};`))) {
    void response.response.body?.cancel().catch(() => {})
    throw new UrlPreviewError("Unsupported preview image type", "unsupported_content_type")
  }

  const bytes = await readResponseBytes(response.response, options.maxBytes ?? DEFAULT_MAX_BINARY_BYTES)
  return { bytes, contentType, finalUrl: response.finalUrl }
}

export async function fetchByteRange(
  url: string,
  range: string,
  options: FetchByteRangeOptions = {},
): Promise<FetchByteRangeResult | null> {
  const normalized = normalizePreviewUrl(url)
  if (!normalized) {
    return null
  }

  const response = await fetchWithRedirects(normalized, {
    fetchImpl: options.fetchImpl ?? fetch,
    lookup: options.lookup ?? defaultLookup,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    accept: options.accept ?? "video/*,application/octet-stream;q=0.8,*/*;q=0.1",
    headers: {
      Range: range,
    },
  })

  if (!response.response.ok && response.response.status !== 206) {
    void response.response.body?.cancel().catch(() => {})
    return null
  }

  const bytes = await readResponseBytes(response.response, options.maxBytes ?? DEFAULT_MAX_BINARY_BYTES)
  return {
    bytes,
    contentType: baseContentType(response.response.headers.get("content-type")),
    finalUrl: response.finalUrl,
    contentRange: response.response.headers.get("content-range") ?? undefined,
  }
}

let activeFetches = 0
const MAX_ACTIVE_FETCHES = 64

export async function fetchWithRedirects(
  initialUrl: string,
  options: FetchWithRedirectsOptions,
): Promise<{ response: Response; finalUrl: string }> {
  if (activeFetches >= MAX_ACTIVE_FETCHES) throw new UrlPreviewError("Preview capacity reached", "capacity")
  activeFetches++
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    activeFetches--
    clearTimeout(timer)
  }
  let currentUrl = initialUrl
  try {
    for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount++) {
      const target = await abortable(resolveSafeFetchUrl(
        currentUrl,
        options.lookup,
        redirectCount === 0 ? options.trustedProviderEndpoint : undefined,
      ), controller.signal)
      currentUrl = target.url.toString()
      const init: RequestInit = {
        redirect: "manual", signal: controller.signal,
        headers: { Accept: options.accept, "User-Agent": options.userAgent, ...options.headers },
      }
      // fetchImpl is a trusted injection seam for tests; the production default always pins DNS.
      const pending = options.fetchImpl === fetch
        ? pinnedRequest(target.url, target.address, init)
        : options.fetchImpl(currentUrl, init)
      // A supplied transport can ignore abort. Cancel a response that arrives after its deadline.
      void pending.then((response) => {
        if (controller.signal.aborted) void response.body?.cancel().catch(() => {})
      }, () => {})
      const response = await abortable(pending, controller.signal)
      const location = isRedirect(response.status) ? response.headers.get("location") : null
      if (!location) return { response: boundResponse(response, controller.signal, finish), finalUrl: currentUrl }
      void response.body?.cancel().catch(() => {})
      const destination = new URL(location, currentUrl)
      if (options.allowRedirect && !options.allowRedirect(destination)) {
        throw new UrlPreviewError("Unexpected provider redirect", "invalid_url")
      }
      currentUrl = destination.toString()
    }
    throw new UrlPreviewError("Too many redirects", "too_many_redirects")
  } catch (error) {
    controller.abort()
    finish()
    throw error
  }
}

export function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new UrlPreviewError("Preview deadline exceeded", "timeout"))
    if (signal.aborted) { abort(); return }
    signal.addEventListener("abort", abort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export function boundResponse(response: Response, signal: AbortSignal, finish: () => void): Response {
  if (!response.body) { finish(); return response }
  const reader = response.body.getReader()
  let closed = false
  let abort: () => void
  const cleanup = () => {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", abort)
    finish()
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        if (closed) return
        cleanup()
        controller.error(new UrlPreviewError("Preview deadline exceeded", "timeout"))
        void reader.cancel().catch(() => {})
      }
      signal.addEventListener("abort", abort, { once: true })
      if (signal.aborted) abort()
    },
    async pull(controller) {
      try {
        const result = await reader.read()
        if (closed) return
        if (result.done) { cleanup(); controller.close() }
        else controller.enqueue(result.value)
      } catch (error) {
        if (!closed) { cleanup(); controller.error(error) }
      }
    },
    cancel() { cleanup(); void reader.cancel().catch(() => {}) },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

export async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readResponseBytes(response, maxBytes)
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}

export async function readResponseTextPrefix(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readResponsePrefixBytes(response, maxBytes)
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}

async function resolveSafeFetchUrl(
  urlString: string,
  lookup: LookupFn,
  trustedProviderEndpoint?: string,
): Promise<{ url: URL; address: LookupAddress }> {
  // Provider URLs are constructed by code, never taken from page metadata or a
  // message. Keep host/path/credentials/IP validation even for those endpoints.
  const candidate = new URL(urlString)
  const trusted = urlString === trustedProviderEndpoint
  const providerSearch = candidate.search
  if (trusted) candidate.search = ""
  const normalized = normalizePreviewUrl(candidate.toString())
  if (!normalized) {
    throw new UrlPreviewError("URL is not previewable", "invalid_url")
  }

  const url = new URL(normalized)
  if (trusted) url.search = providerSearch
  const hostname = stripIpv6Brackets(url.hostname)

  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      throw new UrlPreviewError("IP is not previewable", "blocked_ip")
    }
    return { url, address: { address: hostname, family: isIP(hostname) } }
  }

  let addresses: LookupAddress[]
  try {
    addresses = await lookup(hostname)
  } catch (error) {
    throw new UrlPreviewError(`DNS lookup failed: ${error instanceof Error ? error.message : "unknown"}`, "dns_failed")
  }

  if (addresses.length === 0 || addresses.some((address) => isBlockedIp(address.address))) {
    throw new UrlPreviewError("Resolved address is not previewable", "blocked_ip")
  }

  return { url, address: addresses[0]! }
}

export async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
  return nodeLookup(hostname, { all: true, verbatim: true })
}

async function readResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get("content-length") ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => {})
    throw new UrlPreviewError("Response too large", "response_too_large")
  }

  if (!response.body) {
    return new Uint8Array(await response.arrayBuffer())
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    if (!value) {
      continue
    }
    total += value.byteLength
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined)
      throw new UrlPreviewError("Response too large", "response_too_large")
    }
    chunks.push(value)
  }

  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

async function readResponsePrefixBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(await response.arrayBuffer()).slice(0, maxBytes)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  while (total < maxBytes) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    if (!value) {
      continue
    }

    const available = maxBytes - total
    const chunk = value.byteLength > available ? value.slice(0, available) : value
    chunks.push(chunk)
    total += chunk.byteLength

    if (chunk.byteLength < value.byteLength) {
      void reader.cancel().catch(() => undefined)
      break
    }
  }

  void reader.cancel().catch(() => undefined)

  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

export function baseContentType(contentType: string | null): string {
  return contentType?.split(";")[0]?.trim().toLowerCase() ?? ""
}
