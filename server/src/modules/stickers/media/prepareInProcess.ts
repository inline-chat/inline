import { join } from "node:path"
import type { PreparedSticker, StickerFileFormat } from "./prepare"
import { StickerFileError } from "./webm"

const TIMEOUT_MS = 30_000
// The production build puts the script beside the server.
const entry = import.meta.path.endsWith(".ts")
  ? join(import.meta.dir, "../../../../scripts/sticker-process.ts")
  : join(import.meta.dir, "sticker-process.js")

/** `prepareSticker` in a process of its own. Throws `StickerFileError` when the file is to blame. */
export async function prepareStickerInProcess(source: Uint8Array, signal?: AbortSignal): Promise<PreparedSticker> {
  const startedAt = performance.now()
  const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
    stdin: source,
    stdout: "pipe",
    stderr: "ignore",
    env: { NODE_ENV: "production" },
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
    signal,
  })
  const [output, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited])
  if (child.signalCode && performance.now() - startedAt >= TIMEOUT_MS) throw new StickerFileError("The file took too long to read")
  // Ended by the server stopping or by the system, for want of memory. That may be another file's doing.
  if (child.signalCode) throw new Error(`sticker process was ended by ${child.signalCode}`)
  if (code !== 0 || output.byteLength < 4) throw new Error(`sticker process exited with ${code}`)

  const answer = Buffer.from(output)
  const bodyStart = 4 + answer.readUInt32LE(0)
  const header = JSON.parse(answer.subarray(4, bodyStart).toString()) as
    | { error: string }
    | { format: StickerFileFormat; width: number; height: number; stillBytes: number; fileBytes: number }
  if ("error" in header) throw new StickerFileError(header.error)
  const fileStart = bodyStart + header.stillBytes
  if (answer.length !== fileStart + header.fileBytes) throw new Error("sticker process answered with too few bytes")
  return {
    format: header.format,
    width: header.width,
    height: header.height,
    still: answer.subarray(bodyStart, fileStart),
    file: answer.subarray(fileStart),
  }
}
