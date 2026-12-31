// @vitest-environment happy-dom
import type { MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AlbumFiles } from "./AlbumGrid"
import { createContentEnv } from "./env"
import { FakeAudio } from "./fake-audio"
import { MessageContent } from "./MessageContent"
import type { MediaSource, MediaSourceState } from "./sources"
import { pauseVoice, type VoiceNote, VoicePlayback, type VoicePlaybackOptions } from "./voice-playback"

const playbacks: VoicePlayback[] = []
const setup = (options: Pick<VoicePlaybackOptions, "storage" | "canPlayType"> = {}) => {
  const audios: FakeAudio[] = []
  const playback = new VoicePlayback({
    canPlayType: () => "maybe",
    ...options,
    createAudio: () => {
      const audio = new FakeAudio()
      audios.push(audio)
      return audio as unknown as HTMLAudioElement
    },
  })
  playbacks.push(playback)
  return { playback, audios }
}

/** A file: where it is, how many hold it, and what a retry brings. */
const file = (initial: MediaSourceState) => {
  const state = signal<MediaSourceState>(initial)
  const log = { held: 0, retries: 0 }
  const source: MediaSource = {
    state,
    retry: () => void (log.retries += 1),
    part: {
      attach: () => {
        log.held += 1
        return () => void (log.held -= 1)
      },
    },
  }
  return { state, source, log }
}
const ready = (url: string): MediaSourceState => ({ status: "ready", url })
const note = (key: string, source: MediaSource, extra: Partial<VoiceNote> = {}): VoiceNote => ({ key, source, duration: 12, ...extra })

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  for (const playback of playbacks.splice(0)) playback.dispose()
})

describe("VoicePlayback", () => {
  it("plays, says where it is, seeks, pauses and ends", () => {
    const { playback, audios } = setup()
    const { source, log } = file(ready("blob:a"))
    const a = note("7:1", source)
    expect(playback.statusOf(a.key)).toBe("idle")
    expect(playback.durationOf(a)).toBe(12)

    playback.toggle(a)
    const audio = audios[0]!
    expect([audio.src, audio.plays, playback.statusOf(a.key), log.held]).toEqual(["blob:a", 1, "loading", 1])
    audio.fire("playing")
    audio.duration = 16
    audio.fire("loadedmetadata")
    audio.at(4)
    expect([playback.statusOf(a.key), playback.positionOf(a.key), playback.durationOf(a)]).toEqual(["playing", 4, 16])
    playback.seek(a, 0.5)
    expect([audio.currentTime, playback.positionOf(a.key)]).toEqual([8, 8])
    // Another note's row shows nothing of it.
    expect([playback.statusOf("7:2"), playback.positionOf("7:2")]).toEqual(["idle", 0])

    playback.toggle(a)
    expect([audio.paused, playback.statusOf(a.key), log.held]).toEqual([true, "paused", 1])
    playback.toggle(a)
    audio.fire("playing")
    audio.fire("ended")
    expect([playback.statusOf(a.key), playback.positionOf(a.key), log.held]).toEqual(["idle", 0, 0])
    expect(log.retries).toBe(0)
  })

  it("follows the browser's own pause and play (media keys), and buffering", () => {
    const { playback, audios } = setup()
    const a = note("7:1", file(ready("blob:a")).source)
    playback.play(a)
    const audio = audios[0]!
    audio.fire("playing")
    audio.fire("waiting")
    expect(playback.statusOf(a.key)).toBe("loading")
    audio.fire("playing")
    audio.pause()
    expect(playback.statusOf(a.key)).toBe("paused")
    audio.fire("playing")
    expect(playback.statusOf(a.key)).toBe("playing")
  })

  it("asks for a note that is not on the device and plays it once it is", () => {
    const { playback, audios } = setup()
    const { state, source, log } = file({ status: "pending" })
    const a = note("7:1", source)
    playback.play(a)
    expect([log.retries, playback.statusOf(a.key), audios[0]!.plays]).toEqual([1, "loading", 0])
    state.set({ status: "pending", progress: 0.5 })
    state.set(ready("blob:a"))
    expect([audios[0]!.src, audios[0]!.plays]).toEqual(["blob:a", 1])

    // Paused while it was still coming: it stays quiet, and is there for the next click.
    const late = file({ status: "pending" })
    const b = note("7:2", late.source)
    playback.play(b)
    playback.toggle(b)
    late.state.set(ready("blob:b"))
    expect([playback.statusOf(b.key), audios[1]!.plays]).toEqual(["paused", 0])
    playback.toggle(b)
    expect([audios[1]!.src, audios[1]!.plays]).toEqual(["blob:b", 1])
  })

  it("says when a file cannot be had, and tries again on a click", () => {
    const { playback, audios } = setup()
    const { state, source, log } = file({ status: "failed" })
    const a = note("7:1", source)
    playback.play(a)
    // The media layer keeps its last answer until it has a new one.
    expect([log.retries, playback.statusOf(a.key)]).toEqual([1, "failed"])
    state.set({ status: "pending" })
    expect(playback.statusOf(a.key)).toBe("loading")
    state.set({ status: "failed" })
    expect(playback.statusOf(a.key)).toBe("failed")
    // It comes back on its own later (another row asked): nobody pressed play for it now.
    state.set(ready("blob:a"))
    expect(audios[0]!.plays).toBe(0)
    playback.toggle(a)
    expect([audios[0]!.plays, log.retries]).toEqual([1, 1])

    // A source that has nothing to offer says so at once.
    const none = note("7:2", { state: signal<MediaSourceState>({ status: "failed" }), retry: () => {} })
    playback.play(none)
    expect(playback.statusOf(none.key)).toBe("failed")
  })

  it("plays a new copy of bytes that would not play, after one click", () => {
    const { playback, audios } = setup()
    const { state, source, log } = file(ready("blob:old"))
    const a = note("7:1", source)
    playback.play(a)
    const audio = audios[0]!
    audio.fire("error")
    expect(playback.statusOf(a.key)).toBe("failed")
    playback.toggle(a)
    expect([log.retries, audio.src]).toEqual([1, "blob:old"])
    audio.fire("error")
    state.set(ready("blob:new"))
    expect([audio.src, playback.statusOf(a.key)]).toEqual(["blob:new", "loading"])
    audio.fire("playing")
    expect(playback.statusOf(a.key)).toBe("playing")
  })

  it("does not take a link the server refused for a format it cannot play", () => {
    const { playback, audios } = setup()
    const play = (key: string, url: string) => {
      const played = note(key, file(ready(url)).source)
      playback.play(played)
      Object.defineProperty(audios.at(-1)!, "error", { value: { code: 4 } })
      audios.at(-1)!.fire("error")
      return [playback.statusOf(played.key), playback.cannotPlay(played.key, undefined)]
    }
    expect(play("7:1", "https://media.test/a")).toEqual(["failed", false])
    expect(play("7:2", "blob:b")).toEqual(["idle", true])
  })

  it("plays one note at a time, in any pane, and goes on from where each was left", () => {
    const { playback, audios } = setup()
    const other = setup()
    const first = file(ready("blob:a"))
    const a = note("7:1", first.source)
    const b = note("7:2", file(ready("blob:b")).source)
    playback.play(a)
    audios[0]!.fire("playing")
    audios[0]!.at(5)
    playback.play(b)
    expect([audios[0]!.paused, first.log.held]).toEqual([true, 0])
    expect([playback.statusOf(a.key), playback.positionOf(a.key)]).toEqual(["idle", 5])
    // A late event of the first element says nothing about the second.
    audios[0]!.at(9)
    expect([playback.positionOf(a.key), playback.positionOf(b.key)]).toEqual([5, 0])

    audios[1]!.fire("playing")
    other.playback.play(a)
    expect(playback.statusOf(b.key)).toBe("paused")
    other.audios[0]!.fire("playing")
    pauseVoice()
    expect(other.playback.statusOf(a.key)).toBe("paused")

    playback.play(a)
    expect(audios[2]!.currentTime).toBe(5)
    playback.stop()
    expect([playback.statusOf(a.key), playback.positionOf(a.key)]).toEqual(["idle", 5])
    // Moved while it is not playing: it starts there.
    playback.seek(a, 0.75)
    playback.play(a)
    expect(audios[3]!.currentTime).toBe(9)
  })

  it("stops when its message is deleted, and plays on when a send from this device completes", () => {
    const { playback, audios } = setup()
    const sent = file(ready("blob:local"))
    const sending = note("7:r1", sent.source, { sending: true })
    playback.play(sending)
    audios[0]!.fire("playing")
    sent.state.set({ status: "pending" })
    expect([playback.statusOf(sending.key), audios[0]!.paused]).toEqual(["playing", false])

    const received = file(ready("blob:a"))
    const a = note("7:1", received.source)
    playback.play(a)
    audios[1]!.fire("playing")
    received.state.set({ status: "pending" })
    expect([playback.statusOf(a.key), audios[1]!.paused]).toEqual(["idle", true])
  })

  it("goes on with the server's copy when the send completed while it was paused", () => {
    const { playback, audios } = setup()
    const sent = file(ready("blob:local"))
    playback.play(note("7:r1", sent.source, { sending: true }))
    audios[0]!.fire("playing")
    audios[0]!.at(5)
    playback.pause()
    sent.state.set({ status: "pending" })
    const landed = note("7:r1", file(ready("blob:server")).source)
    expect([playback.statusOf(landed.key), playback.positionOf(landed.key)]).toEqual(["paused", 5])
    playback.toggle(landed)
    expect([audios[1]?.src, audios[1]?.currentTime, audios[1]?.paused]).toEqual(["blob:server", 5, false])
    audios[1]!.fire("playing")
    expect([playback.statusOf(landed.key), sent.log.held]).toEqual(["playing", 0])
  })
})

describe("speed", () => {
  const stored = (initial?: string) => {
    let value: string | null = initial ?? null
    return { getItem: () => value, setItem: (_key: string, next: string) => void (value = next), value: () => value }
  }

  it("is one value for the device, for what plays now and what plays next, with the voice's pitch kept", () => {
    const storage = stored()
    const { playback, audios } = setup({ storage })
    playback.play(note("7:1", file(ready("blob:a")).source))
    expect([playback.rate.peek(), audios[0]!.playbackRate, audios[0]!.preservesPitch]).toEqual([1, 1, true])
    playback.setRate(1.5)
    expect([playback.rate.peek(), audios[0]!.playbackRate]).toEqual([1.5, 1.5])
    playback.play(note("7:2", file(ready("blob:b")).source))
    expect(audios[1]!.playbackRate).toBe(1.5)

    // Another tab, opened before: it goes by the device's value when it starts something.
    const again = setup({ storage })
    expect(again.playback.rate.peek()).toBe(1.5)
    playback.setRate(2)
    again.playback.play(note("7:1", file(ready("blob:a")).source))
    expect([again.playback.rate.peek(), again.audios[0]!.playbackRate]).toEqual([2, 2])
  })

  it("stays when a new copy of the file is loaded", () => {
    const { playback, audios } = setup()
    const { state, source, log } = file(ready("blob:a"))
    const a = note("7:1", source)
    playback.setRate(1.25)
    playback.play(a)
    audios[0]!.fire("error")
    playback.toggle(a)
    expect(log.retries).toBe(1)
    state.set(ready("blob:a2"))
    expect([audios[0]!.src, audios[0]!.playbackRate]).toEqual(["blob:a2", 1.25])
  })

  it("is 1 for a stored value that is not one of them, and without storage lasts as long as the page", () => {
    expect(setup({ storage: stored("fast") }).playback.rate.peek()).toBe(1)
    expect(setup({ storage: stored("16") }).playback.rate.peek()).toBe(1)
    const blocked = { getItem: () => { throw new Error("blocked") }, setItem: () => { throw new Error("blocked") } }
    const { playback } = setup({ storage: blocked })
    playback.setRate(2)
    playback.play(note("7:1", file(ready("blob:a")).source))
    expect(playback.rate.peek()).toBe(2)
  })
})

describe("rows on screen", () => {
  it("says whether a note's row can be seen, in any pane, and not once it is gone", () => {
    let report: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {}
    const watched = new Set<Element>()
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof report) {
          report = callback
        }
        observe = (element: Element) => void watched.add(element)
        unobserve = (element: Element) => void watched.delete(element)
        disconnect() {}
      },
    )
    const { playback } = setup()
    const [here, beside] = [document.createElement("div"), document.createElement("div")]
    const leave = playback.row("7:1").attach(here)
    const leaveBeside = playback.row("7:1").attach(beside)
    expect(playback.isOnScreen("7:1")).toBe(false)
    report([here, beside].map((target) => ({ target, isIntersecting: true })))
    expect([playback.isOnScreen("7:1"), playback.isOnScreen("7:2")]).toEqual([true, false])
    leave()
    expect(playback.isOnScreen("7:1")).toBe(true)
    report([{ target: beside, isIntersecting: false }])
    expect(playback.isOnScreen("7:1")).toBe(false)
    leaveBeside()
    expect(watched.size).toBe(0)
    vi.unstubAllGlobals()
  })
})

describe("a voice note's row", () => {
  const message: MessageRow = {
    kind: "message",
    id: "7:m1",
    chatId: "7" as ChatID,
    messageId: "1" as MessageID,
    fromId: "9" as UserID,
    out: false,
    date: 1,
    text: "",
    state: "sent",
    media: { kind: "voice", voice: { id: "6" as never, duration: 12, size: 1, fileUniqueId: "f", mimeType: "audio/ogg" } as never },
  }
  const button = () => mounted!.container.querySelector<HTMLButtonElement>("button[aria-label*='voice message']")!

  it("goes away without stopping its note, and shows it playing when it is back", () => {
    const { playback, audios } = setup()
    const { state, source } = file({ status: "pending" })
    const env = createContentEnv({ sources: { photo: () => source, video: () => source, voice: () => source }, playback })
    const show = () => (mounted = mount(() => <MessageContent message={message} env={env} />))
    show()
    // Not downloaded: a click is how the user asks for it.
    expect([button().getAttribute("aria-label"), button().disabled]).toEqual(["Play voice message", false])
    update(() => button().click())
    update(() => state.set(ready("blob:a")))
    update(() => audios[0]!.fire("playing"))
    expect(button().getAttribute("aria-label")).toBe("Pause voice message")

    mounted!.unmount()
    expect(audios[0]!.paused).toBe(false)
    audios[0]!.at(6)
    show()
    expect(button().getAttribute("aria-label")).toBe("Pause voice message")
    expect(mounted!.container.querySelector("[role=slider]")!.getAttribute("aria-valuenow")).toBe("6")
    update(() => button().click())
    expect(audios[0]!.paused).toBe(true)
  })

  describe("that this browser cannot play", () => {
    const show = (canPlayType: (type: string) => string, media: Partial<MessageRow> = {}) => {
      const { playback, audios } = setup({ canPlayType })
      const { source } = file(ready("blob:a"))
      const saved: string[] = []
      const env = createContentEnv({
        sources: { photo: () => source, video: () => source, voice: () => source },
        playback,
        downloads: { progress: () => undefined, start: (rowId) => void saved.push(rowId), cancel: () => {} },
      })
      mounted = mount(() => <MessageContent message={{ ...message, ...media }} env={env} />)
      const labels = () => [...mounted!.container.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))
      return { playback, audios, saved, labels, row: mounted.container }
    }

    it("says so and offers the file: by its type, before it is asked to", () => {
      const asked: string[] = []
      const { labels, saved, row } = show((type) => (asked.push(type), ""))
      expect(asked).toEqual(["audio/ogg"])
      expect(labels()).toEqual(["Download voice message"])
      expect(row.textContent).toContain("Can’t play here")
      update(() => row.querySelector("button")!.click())
      expect(saved).toEqual([message.id])
    })

    it("and by its bytes; what the network or a broken file did can be tried again", () => {
      const { playback, audios, labels, row } = show(() => "maybe")
      update(() => row.querySelector("button")!.click())
      update(() => audios[0]!.fail(2))
      expect(labels()).toEqual(["Couldn’t play. Try again"])
      update(() => row.querySelector("button")!.click())
      update(() => audios[0]!.fail(3))
      expect(labels()).toEqual(["Couldn’t play. Try again"])
      update(() => row.querySelector("button")!.click())
      update(() => audios[0]!.fail(4))
      expect([labels(), playback.current.peek()]).toEqual([["Download voice message"], undefined])
      expect(row.textContent).toContain("Can’t play here")
    })
  })

  it("has the speed while it plays or is paused partway, and the choice is what plays", () => {
    const { playback, audios } = setup()
    const { source } = file(ready("blob:a"))
    const env = createContentEnv({ sources: { photo: () => source, video: () => source, voice: () => source }, playback })
    mounted = mount(() => <MessageContent message={message} env={env} />)
    const speed = () => mounted!.container.querySelector<HTMLButtonElement>("button[aria-label^='Playback speed']")
    expect(speed()).toBeNull()
    update(() => button().click())
    update(() => audios[0]!.fire("playing"))
    expect(speed()!.textContent).toBe("1x")
    update(() => speed()!.click())
    const faster = [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find((item) => item.textContent === "1.5x")!
    update(() => faster.click())
    expect([speed()!.textContent, audios[0]!.playbackRate]).toEqual(["1.5x", 1.5])
    update(() => button().click())
    expect(speed()!.textContent).toBe("1.5x")
    update(() => playback.stop())
    expect(speed()).toBeNull()
  })

  it("says how much of a note is here while it comes, once it was asked for, and that it could not be had", () => {
    const { playback } = setup()
    const { state, source } = file({ status: "pending", progress: 0.2 })
    const env = createContentEnv({ sources: { photo: () => source, video: () => source, voice: () => source }, playback })
    mounted = mount(() => <MessageContent message={message} env={env} />)
    const says = () => mounted!.container.textContent
    expect(says()).toBe("0:12")
    update(() => button().click())
    expect(says()).toBe("20%")
    update(() => state.set({ status: "pending", progress: 0.999 }))
    expect(says()).toBe("99%")
    update(() => state.set({ status: "failed" }))
    expect(says()).toBe("Failed")
    expect(mounted.container.querySelector("button")!.getAttribute("aria-label")).toBe("Couldn’t play. Try again")
  })
})

describe("a sound sent as a file", () => {
  const song = {
    kind: "message",
    id: "8:1",
    chatId: "8" as ChatID,
    messageId: "1" as MessageID,
    fromId: "2" as UserID,
    out: false,
    date: 1,
    text: "",
    state: "sent",
    media: { kind: "document", document: { id: "8", fileName: "Site visit.mp3", mimeType: "audio/mpeg", size: 5_000_000, fileUniqueId: "f8" } },
  } as MessageRow
  const show = (source: MediaSource, canPlayType: (type: string) => string = () => "maybe") => {
    const { playback, audios } = setup({ canPlayType })
    const env = createContentEnv({ sources: { photo: () => source, video: () => source, voice: () => source }, playback })
    mounted = mount(() => <MessageContent message={song} env={env} />)
    const row = mounted.container
    const press = (label: string) => update(() => row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
    return { playback, audios, row, press }
  }

  it("plays in its row, and only then is its file asked for", () => {
    const { state, source, log } = file({ status: "pending" })
    const { audios, row, press } = show(source)
    expect(log.held).toBe(0)
    expect(row.textContent).toContain("Site visit.mp35 MB")
    press("Play Site visit.mp3")
    expect([log.held, log.retries]).toEqual([1, 1])
    update(() => state.set({ status: "pending", progress: 0.4 }))
    // No length before it is known.
    expect(row.textContent).toContain("0:00")
    expect(row.querySelector("[role=slider]")).toBeNull()
    update(() => state.set(ready("blob:a")))
    const audio = audios[0]!
    update(() => audio.fire("playing"))
    audio.duration = 200
    update(() => audio.fire("loadedmetadata"))
    update(() => audio.at(50))
    expect(row.textContent).toContain("0:50 / 3:20")
    expect(row.querySelector("[role=slider]")!.getAttribute("aria-valuenow")).toBe("50")
    press("Pause Site visit.mp3")
    expect(audio.paused).toBe(true)
  })

  it("is watched for being on screen once, also in an album whose messages change, and any other file is not", () => {
    const watched: string[] = []
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = (element: HTMLElement) => void watched.push(`+${element.dataset.mediaBox}`)
        unobserve = (element: HTMLElement) => void watched.push(`-${element.dataset.mediaBox}`)
        disconnect() {}
      },
    )
    const { playback } = setup()
    const { source } = file({ status: "pending" })
    const asked: string[] = []
    const voice = (sound: { id: string }) => (asked.push(sound.id), source)
    const env = createContentEnv({ sources: { photo: () => source, video: () => source, voice }, playback })
    const document = (id: string, fileName: string, mimeType: string) =>
      ({ ...song, id: `8:${id}`, messageId: id, media: { kind: "document", document: { id, fileName, mimeType, size: 5, fileUniqueId: `f${id}` } } }) as unknown as MessageRow
    const rows = signal([document("1", "a.mp3", "audio/mpeg"), document("2", "b.pdf", "application/pdf")])
    mounted = mount(() => <AlbumFiles rows={rows.get()} env={env} />)
    expect([watched.length, watched[0]?.[0]]).toEqual([1, "+"])
    // A reaction: a new row with the same file.
    update(() => rows.set(rows.peek().map((row) => ({ ...row, media: structuredClone(row.media) }) as MessageRow)))
    expect(watched).toHaveLength(1)
    expect(new Set(asked)).toEqual(new Set(["1"]))
    vi.unstubAllGlobals()
  })

  it("is a plain file again, and says why, once its bytes would not play", () => {
    const { audios, row, press } = show(file(ready("blob:a")).source)
    press("Play Site visit.mp3")
    update(() => audios[0]!.fail(4))
    expect([...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Download Site visit.mp3"])
    expect(row.textContent).toContain("Can’t play here")
  })

  it("is a plain file where the browser cannot play its type", () => {
    const { row } = show(file(ready("blob:a")).source, () => "")
    expect([...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Download Site visit.mp3"])
  })
})
