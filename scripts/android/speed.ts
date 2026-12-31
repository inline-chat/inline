// `bun run android speed`: scrolls a long made-up chat and lets an agent answer in another one on the connected phone, and
// prints how even the pictures were that reached the screen. The app's own count (gfxinfo) calls pictures late that weren't.
import { spawnSync } from "node:child_process"

const app = `chat.inline.android.demo${process.env.INLINE_BESIDE ?? ""}`
const rounds = Number(process.argv[2] ?? 3)
if (!Number.isInteger(rounds) || rounds < 1) {
  console.error("speed takes a number of rounds")
  process.exit(2)
}

const shell = (command: string) => {
  const run = spawnSync("adb", ["shell", command], { encoding: "utf8", timeout: 40_000 })
  if (run.status !== 0 && !run.stdout) throw new Error(`adb shell ${command}: ${run.stderr || run.error?.message}`)
  return run.stdout.replaceAll("\r", "").trim()
}
const sleep = (seconds: number) => Bun.sleep(seconds * 1000)
const number = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? Number.NaN)
const middle = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

type Cost = { shown: number; late: number; cpu: number }

const [width, height] = shell("wm size").split("\n").at(-1)!.split(": ")[1]!.split("x").map(Number) as [number, number]
/** The app's CPU time so far, in ms, on all threads. */
const cpu = () => {
  // The name in brackets can have spaces. After it come the state and 10 more, then user and system time in ticks of 10 ms.
  const fields = shell(`cat /proc/$(pidof ${app})/stat`).split(") ")[1]!.split(" ")
  return (Number(fields[11]) + Number(fields[12])) * 10
}
const open = async (chat: number) => {
  shell(`am force-stop ${app}`)
  shell(`am start -W -n ${app}/chat.inline.android.MainActivity --ez demo true --el chat ${chat}`)
  await sleep(2)
  if (shell(`logcat -d -s Inline --pid=$(pidof ${app})`).includes("the made-up account stays closed")) throw new Error("Someone is signed in to the demo app. Sign out there, and start this again.")
}
/** Taps the middle of what a screen reader calls [name]. */
const tap = (name: string) => {
  const node = shell("uiautomator dump /data/local/tmp/ui.xml >/dev/null; cat /data/local/tmp/ui.xml; rm /data/local/tmp/ui.xml").split("<node").find((it) => it.includes(`="${name}"`))
  const [x1, y1, x2, y2] = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node ?? "")?.slice(1).map(Number) ?? []
  if (!x1 || !y1 || !x2 || !y2) throw new Error(`"${name}" isn't on the screen`)
  shell(`input tap ${(x1 + x2) / 2} ${(y1 + y2) / 2}`)
}
const measure = async (act: () => unknown): Promise<Cost> => {
  shell("dumpsys SurfaceFlinger --timestats -clear -enable >/dev/null")
  const before = cpu()
  await act()
  const spent = cpu() - before
  const said = shell("dumpsys SurfaceFlinger --timestats -dump; dumpsys SurfaceFlinger --timestats -disable -clear >/dev/null")
  const hz = number(shell("dumpsys display"), /renderFrameRate[= ]+([\d.]+)/)
  // How long each picture stayed, as `8ms=870 16ms=6 …`. Longer than 100 ms, nothing was moving.
  const window = said.split("layerName = ").slice(1).filter((part) => /* "VRI-" can stand before it. */ part.split("\n")[0]!.includes(`${app}/`)).toSorted((a, b) => number(b, /totalFrames = (\d+)/) - number(a, /totalFrames = (\d+)/))[0]
  const stays = [...(/present2present histogram is as below:\n(.*)/.exec(window ?? "")?.[1] ?? "").matchAll(/(\d+)ms=(\d+)/g)].map((it) => [Number(it[1]), Number(it[2])] as const).filter(([ms]) => ms <= 100)
  const count = (from: number) => stays.reduce((sum, [ms, times]) => sum + (ms > from ? times : 0), 0)
  return { shown: count(-1), late: count(1500 / hz), cpu: spent }
}

const wake = shell("dumpsys power")
if (!wake.includes("mWakefulness=Awake") || /isKeyguardShowing=true|mShowingLockscreen=true/.test(shell("dumpsys window"))) {
  console.error("Unlock the phone, leave it lying with its screen on, and start this again.")
  process.exit(1)
}
const awake = shell("settings get global stay_on_while_plugged_in")
const battery = shell("dumpsys battery")
console.log(`${shell("getprop ro.product.manufacturer")} ${shell("getprop ro.product.model")}, Android ${shell("getprop ro.build.version.release")}, ${shell("nproc")} cores, ${Math.round(number(shell("cat /proc/meminfo"), /MemTotal:\s+(\d+)/) / 1e6)} GB, ${width}×${height}, ${Math.round(number(shell("dumpsys display"), /renderFrameRate[= ]+([\d.]+)/))} Hz`)
console.log(`battery ${number(battery, /level: (\d+)/)} %, ${number(battery, /temperature: (\d+)/) / 10} °C, power saver ${shell("settings get global low_power") === "1" ? "ON: turn it off, it slows everything" : "off"}\n`)

const acts: Record<string, () => Promise<Cost>> = {
  "20 flings through a long chat": async () => {
    await open(10)
    const y = [0.35, 0.75].map((part) => Math.round(height * part)) as [number, number]
    const flings = (from: number, to: number) => shell(`for i in 1 2 3 4 5 6 7 8 9 10; do input swipe ${width / 2} ${from} ${width / 2} ${to} 120; sleep 0.3; done`)
    return measure(() => { flings(...y); flings(y[1], y[0]) })
  },
  "A message sent, and 6 s of an answer": async () => {
    await open(12)
    tap("Message"); await sleep(1); shell("input text Go"); await sleep(0.5)
    return measure(async () => { tap("Send"); await sleep(6) })
  },
}
const results = new Map<string, Cost[]>(Object.keys(acts).map((name) => [name, []]))
try {
  shell("settings put global stay_on_while_plugged_in 7")
  // Compiled ahead, as phones do by themselves after a day or so.
  shell(`cmd package compile -m speed -f ${app}`)
  for (let round = 0; round < rounds; round++) {
    for (const [name, act] of Object.entries(acts)) {
      results.get(name)!.push(await act())
      console.error(`round ${round + 1}, ${name}: ${JSON.stringify(results.get(name)!.at(-1))}`)
    }
  }
} finally {
  shell(`settings put global stay_on_while_plugged_in ${/^\d+$/.test(awake) ? awake : 0}`)
  shell(`am force-stop ${app}`)
}

console.log(`\nMiddle of ${rounds} rounds:\n`)
console.log("| | Pictures | Late | CPU time |\n| --- | --- | --- | --- |")
for (const [name, costs] of results) {
  const of = (key: keyof Cost) => middle(costs.map((cost) => cost[key]))
  console.log(`| ${name} | ${of("shown")} | ${of("late")} | ${of("cpu")} ms |`)
}
