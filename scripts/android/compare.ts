// `bun run android compare`: scrolls the made-up chat in each of the app's lists on the connected phone, and prints what
// the frames cost. Rounds take turns, so that a phone that gets warm doesn't favour one list.
import { spawnSync } from "node:child_process"

const app = "chat.inline.android.demo"
const lists = ["Drawn", "DrawnInCompose", "Compose"]
const rounds = Number(process.argv[2] ?? 3)
if (!Number.isInteger(rounds) || rounds < 1) {
  console.error("compare takes a number of rounds")
  process.exit(2)
}

const shell = (command: string) => {
  const run = spawnSync("adb", ["shell", command], { encoding: "utf8", timeout: 30_000 })
  if (run.status !== 0 && !run.stdout) throw new Error(`adb shell ${command}: ${run.stderr || run.error?.message}`)
  return run.stdout.replaceAll("\r", "").trim()
}
const sleep = (seconds: number) => Bun.sleep(seconds * 1000)
const number = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? Number.NaN)
const middle = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

type Cost = { frames: number; late: number; p50: number; p90: number; p99: number; cpu: number }

const [width, height] = shell("wm size").split("\n").at(-1)!.split(": ")[1]!.split("x").map(Number) as [number, number]
/** The app's CPU time so far, in ms, on all threads. */
const cpu = () => {
  // The name in brackets can have spaces. After it come the state and 10 more, then user and system time in ticks of 10 ms.
  const fields = shell(`cat /proc/$(pidof ${app})/stat`).split(") ")[1]!.split(" ")
  return (Number(fields[11]) + Number(fields[12])) * 10
}

const measure = async (list: string): Promise<Cost> => {
  shell(`am force-stop ${app}`)
  shell(`am start -W -n ${app}/chat.inline.android.MainActivity --ez demo true --el chat 10 --es list ${list}`)
  await sleep(3)
  if (shell(`logcat -d -s Inline --pid=$(pidof ${app})`).includes("the made-up account stays closed")) throw new Error("Someone is signed in to the demo app. Sign out there, and start this again.")
  shell(`dumpsys gfxinfo ${app} reset`)
  const before = cpu()
  const y = [0.35, 0.75].map((part) => Math.round(height * part)) as [number, number]
  const flings = (from: number, to: number) => shell(`for i in 1 2 3 4 5 6 7 8 9 10; do input swipe ${width / 2} ${from} ${width / 2} ${to} 120; sleep 0.3; done`)
  flings(...y)
  flings(y[1], y[0])
  await sleep(0.5)
  const spent = cpu() - before
  const said = shell(`dumpsys gfxinfo ${app}`)
  return {
    frames: number(said, /Total frames rendered: (\d+)/),
    late: number(said, /Janky frames: \d+ \(([\d.]+)%\)/),
    p50: number(said, /50th percentile: (\d+)ms/),
    p90: number(said, /90th percentile: (\d+)ms/),
    p99: number(said, /99th percentile: (\d+)ms/),
    cpu: spent,
  }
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

const results = new Map<string, Cost[]>(lists.map((list) => [list, []]))
try {
  shell("settings put global stay_on_while_plugged_in 7")
  // Compiled ahead for all of them, as phones do by themselves after a day or so.
  shell(`cmd package compile -m speed -f ${app}`)
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < lists.length; i++) {
      const list = lists[(i + round) % lists.length]!
      results.get(list)!.push(await measure(list))
      console.error(`round ${round + 1}, ${list}: ${JSON.stringify(results.get(list)!.at(-1))}`)
    }
  }
} finally {
  shell(`settings put global stay_on_while_plugged_in ${/^\d+$/.test(awake) ? awake : 0}`)
  shell(`am force-stop ${app}`)
}

console.log(`\nMiddle of ${rounds} rounds, 20 flings each:\n`)
console.log("| List | Frames | Late | Frame, middle | Slowest 10 % from | Slowest 1 % from | CPU time |\n| --- | --- | --- | --- | --- | --- | --- |")
for (const [list, costs] of results) {
  const of = (key: keyof Cost) => middle(costs.map((cost) => cost[key]))
  console.log(`| ${list} | ${of("frames")} | ${of("late")} % | ${of("p50")} ms | ${of("p90")} ms | ${of("p99")} ms | ${of("cpu")} ms |`)
}
