// A small S3 stand-in, enough for the server's uploads and downloads (path-style, no signature check).
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
const root = process.env.STORAGE_DIR!, port = Number(process.env.STORAGE_PORT)
mkdirSync(root, { recursive: true })
const file = (key: string) => Bun.file(join(root, createHash("sha1").update(key).digest("hex")))
const types = new Map<string, string>()
const etags = new Map<string, string>()
const uploads = new Map<string, Map<number, Uint8Array>>()
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest()
const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "content-type": "application/xml" } })
Bun.serve({ port, hostname: "127.0.0.1", maxRequestBodySize: 1 << 30, async fetch(r) {
  const url = new URL(r.url), key = decodeURIComponent(url.pathname), q = url.searchParams, id = q.get("uploadId")
  if (r.method === "POST" && q.has("uploads")) {
    const made = crypto.randomUUID(); uploads.set(made, new Map()); types.set(key, r.headers.get("content-type") ?? "application/octet-stream")
    return xml(`<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>${made}</UploadId></InitiateMultipartUploadResult>`)
  }
  if (r.method === "POST" && id) {
    const parts = uploads.get(id); if (!parts) return xml("<Error><Code>NoSuchUpload</Code></Error>", 404)
    const all = [...parts].sort((a, b) => a[0] - b[0]).map((p) => p[1])
    await Bun.write(file(key), Buffer.concat(all)); uploads.delete(id)
    const etag = createHash("md5").update(Buffer.concat(all.map(md5))).digest("hex") + `-${all.length}`; etags.set(key, etag)
    return xml(`<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`)
  }
  if (r.method === "PUT") {
    const body = new Uint8Array(await r.arrayBuffer())
    if (id) { const parts = uploads.get(id); if (!parts) return xml("<Error><Code>NoSuchUpload</Code></Error>", 404); parts.set(Number(q.get("partNumber")), body) }
    else { etags.delete(key); await Bun.write(file(key), body); types.set(key, r.headers.get("content-type") ?? "application/octet-stream") }
    return new Response(null, { headers: { etag: `"${md5(body).toString("hex")}"` } })
  }
  if (r.method === "DELETE") { if (id) uploads.delete(id); else await file(key).delete().catch(() => {}); return new Response(null, { status: 204 }) }
  const f = file(key); if (!(await f.exists())) return xml("<Error><Code>NoSuchKey</Code></Error>", 404)
  const bytes = new Uint8Array(await f.arrayBuffer()), headers: Record<string, string> = { "content-type": types.get(key) ?? "application/octet-stream", etag: `"${etags.get(key) ?? md5(bytes).toString("hex")}"`, "accept-ranges": "bytes" }
  const range = r.headers.get("range")?.match(/bytes=(\d+)-(\d*)/)
  if (range) {
    const from = Number(range[1]), to = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1)
    return new Response(r.method === "HEAD" ? null : bytes.slice(from, to + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to}/${bytes.length}`, "content-length": String(to - from + 1) } })
  }
  return new Response(r.method === "HEAD" ? null : bytes, { headers: { ...headers, "content-length": String(bytes.length) } })
} })
console.log(`storage on ${port}`)
