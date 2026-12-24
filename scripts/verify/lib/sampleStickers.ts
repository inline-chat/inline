// Original animated stickers for scenarios and screenshots: faces drawn as Lottie shapes, in Telegram's
// .tgs form (gzipped JSON, 512 by 512, 60 frames a second).
import { gzipSync } from "node:zlib"

type Point = [number, number]
type Mouth = "smile" | "grin" | "sad" | "open" | "flat"
type Move = "bounce" | "wiggle" | "pulse" | "shake"
type Face = { name: string; emoji: string; keywords: string[]; color: string; mouth: Mouth; move: Move; eyes?: "dots" | "hearts" | "closed" }

const faces: Face[] = [
  { name: "hello", emoji: "👋", keywords: ["hello", "hi"], color: "#ffc93c", mouth: "grin", move: "wiggle" },
  { name: "love", emoji: "😍", keywords: ["love"], color: "#ff7a8a", mouth: "smile", move: "pulse", eyes: "hearts" },
  { name: "happy", emoji: "😀", keywords: ["happy"], color: "#7bd88f", mouth: "grin", move: "bounce" },
  { name: "sad", emoji: "😢", keywords: ["sad"], color: "#6ea8fe", mouth: "sad", move: "wiggle" },
  { name: "wow", emoji: "😮", keywords: ["wow", "surprised"], color: "#ff9f45", mouth: "open", move: "pulse" },
  { name: "no", emoji: "😠", keywords: ["no", "angry"], color: "#f25f5c", mouth: "sad", move: "shake" },
  { name: "sleepy", emoji: "😴", keywords: ["sleepy", "tired"], color: "#b39ddb", mouth: "flat", move: "pulse", eyes: "closed" },
  { name: "party", emoji: "🎉", keywords: ["party", "congrats"], color: "#4dd0c4", mouth: "grin", move: "shake" },
]

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
const still = (k: unknown) => ({ a: 0, k })
const moving = (values: number[][]) => ({
  a: 1,
  k: values.map((s, i) => ({
    t: (i * 120) / (values.length - 1), s, i: { x: [0.5], y: [1] }, o: { x: [0.5], y: [0] },
  })),
})
const at = (extra = {}) => ({ ty: "tr", p: still([0, 0]), a: still([0, 0]), s: still([100, 100]), r: still(0), o: still(100), ...extra })
const group = (...it: object[]) => ({ ty: "gr", it: [...it, at()] })
const fill = (hex: string, o = 100) => ({ ty: "fl", c: still([...rgb(hex), 1]), o: still(o), r: 1 })
const stroke = (hex: string, w: number) => ({ ty: "st", c: still([...rgb(hex), 1]), o: still(100), w: still(w), lc: 2, lj: 2 })
const oval = (p: Point, s: Point) => ({ ty: "el", p: still(p), s: still(s) })
const path = (v: Point[], i: Point[], o: Point[], c = false) => ({ ty: "sh", ks: still({ v, i, o, c }) })

const ink = "#2b2118"
const curve = (w: number, y: number, bend: number, closed = false) =>
  path([[-w, y], [w, y]], closed ? [[0, 0], [-w * 0.6, bend]] : [[0, 0], [-w * 0.6, bend]], [[w * 0.6, bend], [0, 0]], closed)

const mouths: Record<Mouth, object> = {
  smile: group(curve(60, 45, 55), stroke(ink, 16)),
  grin: group(curve(75, 35, 95, true), fill(ink)),
  sad: group(curve(55, 90, -50), stroke(ink, 16)),
  open: group(oval([0, 75], [64, 84]), fill(ink)),
  flat: group(curve(40, 70, 0), stroke(ink, 14)),
}

const heart = (x: number) =>
  group(
    path(
      [[x, 5], [x - 42, -45], [x, -52], [x + 42, -45]],
      [[0, 0], [0, 26], [-14, -26], [0, -26]].map(([a, b]) => [a!, b!] as Point),
      [[-20, -14], [0, -26], [14, -26], [0, 26]].map(([a, b]) => [a!, b!] as Point),
      true,
    ),
    fill("#d61f45"),
  )
const eyes = (kind: Face["eyes"]) =>
  kind === "hearts"
    ? [heart(-68), heart(68)]
    : kind === "closed"
      ? [-68, 68].map((x) => group(path([[x - 30, -30], [x + 30, -30]], [[0, 0], [-18, 22]], [[18, 22], [0, 0]]), stroke(ink, 14)))
      : [-68, 68].map((x) => group(oval([x, -30], [38, 52]), fill(ink)))

const motion: Record<Move, object> = {
  bounce: { p: moving([[256, 290, 0], [256, 220, 0], [256, 290, 0]]) },
  wiggle: { r: moving([[-9], [9], [-9]]) },
  pulse: { s: moving([[92, 92, 100], [106, 106, 100], [92, 92, 100]]) },
  shake: { p: moving([[244, 256, 0], [268, 256, 0], [244, 256, 0], [268, 256, 0], [244, 256, 0]]) },
}

const lottie = (face: Face) => ({
  tgs: 1, v: "5.5.2", fr: 60, ip: 0, op: 120, w: 512, h: 512, nm: face.name, ddd: 0, assets: [],
  layers: [{
    ddd: 0, ind: 1, ty: 4, nm: face.name, sr: 1, ip: 0, op: 120, st: 0, bm: 0,
    ks: { o: still(100), r: still(0), p: still([256, 256, 0]), a: still([0, 0, 0]), s: still([100, 100, 100]), ...motion[face.move] },
    // The first shape is on top.
    shapes: [
      ...eyes(face.eyes), mouths[face.mouth],
      group(oval([-70, -110], [90, 44]), fill("#ffffff", 35)),
      group(oval([0, 0], [400, 400]), fill(face.color), stroke("#ffffff", 18)),
    ],
  }],
})

export const sampleStickers = () =>
  faces.map((face) => ({ ...face, file: new Uint8Array(gzipSync(JSON.stringify(lottie(face)))), fileName: `${face.name}.tgs` }))
