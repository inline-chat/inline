/**
 * A TCP proxy with bad weather: every connection through it is sometimes cut, frozen or refused.
 *
 *   bun scripts/e2e/flaky-proxy.ts <listen-port> <server-port> <seconds-of-trouble> [seed]
 */
import { createConnection, createServer, type Socket } from "node:net"

const [listen, server, seconds, seed = 1] = process.argv.slice(2).map(Number)
if (!listen || !server || !seconds) throw new Error("usage: flaky-proxy.ts <listen> <server> <seconds> [seed]")

let state = BigInt(seed) * 77_777n + 5n
const dice = (limit: number) => {
  state = BigInt.asUintN(64, state ^ (state << 13n))
  state ^= state >> 7n
  state = BigInt.asUintN(64, state ^ (state << 17n))
  return Number(state % BigInt(limit))
}

type Pair = { near: Socket; far: Socket }
const pairs = new Set<Pair>()
let refusing = false
const made: Record<string, number> = { cut: 0, frozen: 0, refused: 0 }

const cut = (pair: Pair) => {
  pairs.delete(pair)
  pair.near.destroy()
  pair.far.destroy()
}

createServer((near) => {
  if (refusing) return near.destroy()
  const far = createConnection(server, "127.0.0.1")
  const pair = { near, far }
  pairs.add(pair)
  near.pipe(far)
  far.pipe(near)
  for (const socket of [near, far]) {
    socket.on("error", () => cut(pair))
    socket.on("close", () => cut(pair))
  }
}).listen(listen, "127.0.0.1")

const until = Date.now() + seconds * 1000
const trouble = () => {
  if (Date.now() >= until) {
    console.log(JSON.stringify(made))
    return
  }
  const all = [...pairs]
  const pair = all[dice(Math.max(1, all.length))]
  const kind = dice(10)
  if (kind < 5 && pair) {
    made.cut!++
    cut(pair)
  } else if (kind < 8 && pair) {
    made.frozen!++
    const { near, far } = pair
    near.unpipe(far)
    far.unpipe(near)
    near.pause()
    far.pause()
    setTimeout(() => {
      if (!pairs.has(pair)) return
      near.pipe(far)
      far.pipe(near)
    }, 500 + dice(6000))
  } else {
    made.refused!++
    refusing = true
    for (const one of all) cut(one)
    setTimeout(() => (refusing = false), 500 + dice(4000))
  }
  setTimeout(trouble, 300 + dice(1700))
}
setTimeout(trouble, 1500)
