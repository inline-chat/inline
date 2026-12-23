// The process one sticker file is prepared in: it gets the file on stdin and none of the server's environment, and
// is killed if it takes too long. A file that crashes a decoder or fills the memory ends this process, not the server.
//
// Answer on stdout: a four-byte length, that much JSON, then the still picture and the file.
import { writeFileSync } from "node:fs"
import { prepareSticker } from "../src/modules/stickers/media/prepare"
import { StickerFileError } from "../src/modules/stickers/media/webm"

if (process.platform === "linux") {
  // When memory runs out, Linux ends the process with the highest score first.
  try { writeFileSync("/proc/self/oom_score_adj", "1000") } catch { /* Only a preference. */ }
}

const source = new Uint8Array(await Bun.stdin.arrayBuffer())
let header: object
let body: Uint8Array[] = []
try {
  const { file, still, ...facts } = await prepareSticker(source)
  header = { ...facts, stillBytes: still.length, fileBytes: file.length }
  body = [still, file]
} catch (error) {
  if (!(error instanceof StickerFileError)) throw error
  header = { error: error.message }
}
const json = Buffer.from(JSON.stringify(header))
const length = Buffer.alloc(4)
length.writeUInt32LE(json.length)
await Bun.write(Bun.stdout, Buffer.concat([length, json, ...body]))
process.exit(0)
