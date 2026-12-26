import { describe, expect, it } from "vitest"
import { frameLevel, MIN_VOICE_MS, VoiceRecorder, voiceMimeType, waveformFromLevels, type VoiceRecorderEnv } from "./voice-recorder"

describe("voice recording helpers", () => {
  it("picks MP4 first, then Ogg, and nothing the server would refuse", () => {
    expect(voiceMimeType((type) => type.startsWith("audio/mp4"))).toBe('audio/mp4;codecs="mp4a.40.2"')
    expect(voiceMimeType((type) => type === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus")
    expect(voiceMimeType((type) => type === "audio/webm;codecs=opus")).toBeUndefined()
    expect(voiceMimeType(undefined)).toBeUndefined()
  })

  it("turns levels into at most 100 bytes with the loudest at 255", () => {
    const levels = Array.from({ length: 400 }, (_, i) => (i % 4) / 4)
    const waveform = waveformFromLevels(levels)
    expect(waveform.length).toBe(100)
    expect(Math.max(...waveform)).toBe(255)
    expect(waveformFromLevels([0.2, 0.4])).toEqual(Uint8Array.from([128, 255]))
    expect(waveformFromLevels([])).toEqual(new Uint8Array())
    expect(frameLevel(new Uint8Array([128, 128]))).toBe(0)
    expect(frameLevel(new Uint8Array([0, 255]))).toBeGreaterThan(0.9)
  })
})

describe("VoiceRecorder", () => {
  const setup = () => {
    let now = 0
    const ticks: (() => void)[] = []
    const stopped: string[] = []
    const stream = { getTracks: () => [{ stop: () => void stopped.push("track") }] } as unknown as MediaStream
    let recorder: { state: string; ondataavailable: ((e: { data: Blob }) => void) | null; onstop: (() => void) | null; onerror?: (() => void) | null; start(): void; stop(): void } | undefined
    const env: VoiceRecorderEnv = {
      mediaDevices: { getUserMedia: async () => stream },
      isTypeSupported: (type) => type === "audio/mp4",
      createRecorder: () => {
        recorder = {
          state: "inactive",
          ondataavailable: null,
          onstop: null,
          start() {
            this.state = "recording"
          },
          stop() {
            this.state = "inactive"
            this.ondataavailable?.({ data: new Blob(["abc"], { type: "audio/mp4" }) })
            this.onstop?.()
          },
        }
        return recorder
      },
      createAnalyser: () => ({ analyser: { fftSize: 4, getByteTimeDomainData: (a) => a.fill(200) }, close: () => void stopped.push("audio") }),
      now: () => now,
      setInterval: (fn) => ticks.push(fn),
      clearInterval: () => {
        ticks.length = 0
        stopped.push("timer")
      },
    }
    return { recorder: new VoiceRecorder(env), advance: (ms: number) => ((now += ms), ticks.forEach((tick) => tick())), stopped, browser: () => recorder! }
  }

  it("records, then returns the clip with its length and waveform and releases the microphone", async () => {
    const s = setup()
    expect(s.recorder.supported).toBe(true)
    await s.recorder.start()
    expect(s.recorder.state.peek()).toBe("recording")
    s.advance(400)
    s.advance(800)
    expect(s.recorder.elapsed.peek()).toBe(1200)
    const clip = await s.recorder.stop()
    expect(clip).toMatchObject({ mimeType: "audio/mp4", fileName: "voice.m4a", durationMs: 1200 })
    expect(clip!.waveform.length).toBe(2)
    expect(s.stopped).toEqual(expect.arrayContaining(["timer", "track", "audio"]))
    expect(s.recorder.state.peek()).toBe("idle")
  })

  it("drops a slip shorter than half a second, and cancel keeps nothing", async () => {
    const s = setup()
    await s.recorder.start()
    s.advance(MIN_VOICE_MS - 100)
    expect(await s.recorder.stop()).toBeUndefined()
    await s.recorder.start()
    s.recorder.cancel()
    expect(s.recorder.state.peek()).toBe("idle")
  })

  it.each(["stop", "error"])("keeps what was recorded when the browser ends it (%s), with the length it had then", async (how) => {
    const s = setup()
    let lost = 0
    await s.recorder.start(undefined, () => (lost += 1))
    s.advance(3_000)
    if (how === "stop") s.browser().stop()
    else {
      s.browser().ondataavailable?.({ data: new Blob(["abc"], { type: "audio/mp4" }) })
      s.browser().onerror?.()
      s.browser().stop()
    }
    s.advance(60_000)
    expect(lost).toBe(1)
    expect(s.recorder.state.peek()).toBe("recording")
    expect(s.recorder.elapsed.peek()).toBe(3_000)
    expect(s.stopped).toEqual(expect.arrayContaining(["timer", "track", "audio"]))
    const clip = await s.recorder.stop()
    expect(clip).toMatchObject({ durationMs: 3_000 })
    expect(clip!.blob.size).toBeGreaterThan(0)
    expect(s.recorder.state.peek()).toBe("idle")
    await s.recorder.start()
    s.advance(1_000)
    expect(await s.recorder.stop()).toMatchObject({ durationMs: 1_000 })
  })

  it("gives a second Send the same recording instead of dropping it", async () => {
    const s = setup()
    await s.recorder.start()
    s.advance(1000)
    const [first, second] = await Promise.all([s.recorder.stop(), s.recorder.stop()])
    expect(first).toBeDefined()
    expect(second).toBe(first)
  })
})
