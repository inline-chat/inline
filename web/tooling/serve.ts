/**
 * Serves a production build of the web app (`web/dist`) with its hosting
 * headers (`hosting-headers.ts`). Used by the Docker image; any static host
 * that sends the same headers works too (the build also writes `_headers`).
 *
 *   bun tooling/serve.ts [dist directory]   (PORT, default 3000)
 *
 * Paths that are not files get `index.html`: the app owns its URLs
 * (`/c/<id>`, `/settings`, `/invite/<token>`).
 */

import { join, normalize, resolve, sep } from "node:path"
import { cacheControl, securityHeaders } from "./hosting-headers"

const root = resolve(process.argv[2] ?? join(import.meta.dir, "..", "dist"))
const port = Number(process.env.PORT ?? 3000)
const headers = securityHeaders()

/** Kept by nobody: while a deploy swaps two builds, the one without a file must not answer for the one that has it. */
const notFound = () => new Response("Not Found", { status: 404, headers: { ...headers, "Cache-Control": "no-store" } })

const fileFor = async (pathname: string) => {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return undefined
  }
  const path = normalize(join(root, decoded))
  // Inside the build folder only (`root + sep`, so `dist-x` beside it is not).
  if (path !== root && !path.startsWith(root + sep)) return undefined
  const file = Bun.file(path)
  return (await file.exists()) && !decoded.endsWith("/") ? file : undefined
}

const server = Bun.serve({
  port,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 })
    if (url.pathname === "/healthz") return new Response("ok")
    let pathname = url.pathname
    let file = await fileFor(pathname)
    if (!file) {
      // A missing hashed asset is a 404, not the document (a stale tab after a deploy reloads).
      if (pathname.startsWith("/assets/")) return notFound()
      pathname = "/index.html"
      file = await fileFor(pathname)
      if (!file) return notFound()
    }
    return new Response(request.method === "HEAD" ? null : file, {
      headers: { ...headers, "Cache-Control": cacheControl(pathname), "Content-Type": file.type },
    })
  },
})

console.log(`Inline web on :${server.port} from ${root}`)
