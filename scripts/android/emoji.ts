// Writes the emoji that the Android app offers, out of the list that the Apple apps have: `bun scripts/android/emoji.ts`.
// One per line, in Unicode's own order, and after a tab what someone may type to find it.
import { join } from "node:path"

const root = join(import.meta.dir, "../..")
const from = await Bun.file(join(root, "apple/InlineUI/Sources/EmojiAutocomplete/EmojiAutocompleteData.generated.swift")).text()
const lines = from.slice(from.indexOf('"""') + 3, from.lastIndexOf('"""')).split("\n").filter((line) => line.includes("\t"))
const out = lines.map((line) => {
  const [emoji, short = "", name = "", more = ""] = line.split("\t")
  const words = new Set(`${name} ${short} ${more}`.toLowerCase().split(/[\s,_:-]+/).filter((word) => word.length > 1))
  return `${emoji}\t${[...words].join(" ")}`
})
await Bun.write(join(root, "android/app/src/main/assets/emoji.txt"), out.join("\n") + "\n")
console.log(`${out.length} emoji`)
