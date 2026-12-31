/**
 * The HTTP headers `app.inline.chat` is served with, in one place: the Bun
 * server in the Docker image (`tooling/serve.ts`) sends them, and the build
 * writes them as a `_headers` file for static hosts that read one
 * (Cloudflare Pages and Workers static assets, Netlify).
 *
 * The document also carries the policy as a meta tag (`vite.config.ts`), but
 * a meta policy does not apply to workers and cannot set `frame-ancestors`:
 * the core worker holds the token and the network, so the header is what
 * protects it (security review, for-mo item 12).
 */

/** Hosts the app talks to besides its own origin. */
export const API_ORIGINS = ["https://api.inline.chat", "wss://api.inline.chat"] as const

/**
 * Where media bytes come from: photos through the API's proxy, videos and
 * documents through presigned R2 URLs (`server/src/modules/files/path.ts`).
 */
export const MEDIA_ORIGINS = ["https://*.r2.cloudflarestorage.com", "https://media.inline.chat"] as const

/** Where the team's browsers report errors: our one project at Sentry and nothing else there (`src/faults/report.ts`). */
export const REPORT_ADDRESS = "https://o124360.ingest.us.sentry.io/api/4512696662622208/envelope/"

/**
 * Extra `connect-src` hosts from `INLINE_WEB_EXTRA_CONNECT` (space separated),
 * for a production build smoke-tested against a local API
 * (`http://localhost:8000 ws://localhost:8000`). Empty in a real deploy.
 */
export const envExtraConnect = (): string[] =>
  (typeof process === "undefined" ? "" : (process.env["INLINE_WEB_EXTRA_CONNECT"] ?? "")).split(/\s+/).filter(Boolean)

export const contentSecurityPolicy = (options: { extraConnect?: readonly string[] } = {}): string =>
  [
    "default-src 'self'",
    // sqlite-wasm compiles WebAssembly; nothing else may evaluate code.
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self'",
    `connect-src 'self' ${[...API_ORIGINS, ...MEDIA_ORIGINS, REPORT_ADDRESS, ...(options.extraConnect ?? envExtraConnect())].join(" ")}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    // Two named policies, no `default`: same-origin script URLs for the core
    // worker and the service worker (src/sw/trusted-script-url.ts), and Solid's
    // compiled templates (src/app/trusted-templates.ts).
    "trusted-types inline-script-url inline-template",
  ].join("; ")

/** Headers for every response. */
export const securityHeaders = (options: { extraConnect?: readonly string[] } = {}): Record<string, string> => ({
  "Content-Security-Policy": contentSecurityPolicy(options),
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(self), geolocation=(), payment=(), usb=(), interest-cohort=()",
  // An internal preview (src/app/preview-gate.ts): kept out of search with the page's
  // `robots` meta and public/robots.txt as well.
  "X-Robots-Tag": "noindex, nofollow",
})

/** Cache rules by path: hashed assets forever, the document and the service worker never. */
export const cacheControl = (pathname: string): string => {
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable"
  if (pathname === "/sw.js" || pathname.endsWith(".webmanifest")) return "no-cache"
  if (pathname.endsWith(".html") || !pathname.includes(".")) return "no-cache"
  return "public, max-age=3600"
}

/** The `_headers` file for static hosts. */
export const headersFile = (): string => {
  const lines: string[] = ["/*"]
  for (const [name, value] of Object.entries(securityHeaders())) lines.push(`  ${name}: ${value}`)
  lines.push("", "/assets/*", `  Cache-Control: ${cacheControl("/assets/x")}`, "", "/sw.js", "  Cache-Control: no-cache", "")
  lines.push("/index.html", "  Cache-Control: no-cache", "")
  return lines.join("\n")
}
