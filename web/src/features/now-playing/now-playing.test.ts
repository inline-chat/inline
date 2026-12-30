import type { MediaResource, MessageRow, Row } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { effect, manualTime, signal } from "@inline/reactive"
import { AccountSession } from "@inline/view/features"
import { afterEach, describe, expect, it, vi } from "vitest"
import { coreHarness, microtasks } from "../../app/test-fixtures"
import { FakeAudio } from "../content/fake-audio"
import type { MediaSourceState } from "../content/sources"
import { type VoiceNote, VoicePlayback } from "../content/voice-playback"
import { NowPlaying } from "./now-playing"

const chatId = "5" as ChatID
const message = (extra: Partial<MessageRow> = {}): MessageRow => ({
  kind: "message",
  id: "5:1",
  chatId,
  messageId: "1" as MessageID,
  fromId: "2" as UserID,
  out: false,
  date: 1,
  text: "",
  state: "sent",
  media: { kind: "voice", voice: { id: "6", duration: 12, size: 1, fileUniqueId: "f", mimeType: "audio/ogg" } as never },
  ...extra,
})
const people = [
  { kind: "user", id: "2", firstName: "Priya", lastName: "Nair" },
  { kind: "user", id: "7", firstName: "Nora", lastName: "Berg" },
] as unknown as Row[]
const thread = { kind: "chat", id: "5", type: "thread", title: "Launch week" } as unknown as Row
const direct = { kind: "chat", id: "5", type: "private", title: "", peerUserId: "2" } as unknown as Row

let end: (() => void)[] = []
afterEach(() => {
  for (const stop of end.splice(0)) stop()
})

const setup = (rows: Row[]) => {
  const time = manualTime()
  const harness = coreHarness(time)
  const session = new AccountSession({ userId: "7" as UserID, token: "t", connect: () => harness.connection, clock: time })
  const window = harness.client.subscribe({ kind: "chatWindow", chatId, anchor: { kind: "latest" } } as never)
  const settle = async () => {
    await microtasks()
    time.frame()
    await microtasks()
  }
  harness.list((query) => query.kind === "chatWindow", rows)
  const audios: FakeAudio[] = []
  const playback = new VoicePlayback({
    createAudio: () => {
      const audio = new FakeAudio()
      audios.push(audio)
      return audio as unknown as HTMLAudioElement
    },
  })
  const saved: unknown[][] = []
  const asked: unknown[][] = []
  const server = signal<MediaSourceState>({ status: "ready", url: "blob:server" })
  const player = new NowPlaying({
    playback,
    session,
    save: (...args) => void saved.push(args),
    sound: (...args) => (asked.push(args), { state: server, retry: () => {} }),
  })
  end.push(() => {
    player.dispose()
    playback.dispose()
    session.dispose?.()
  })
  const state = signal<MediaSourceState>({ status: "ready", url: "blob:a" })
  const play = (extra: Partial<VoiceNote> = {}) => {
    playback.play({ key: rows.find((row) => row.kind === "message")!.id, source: { state, retry: () => {} }, duration: 12, ...extra })
    audios.at(-1)!.fire("playing")
  }
  const media = (resource: Partial<MediaResource>) =>
    harness.endpoint.patch({
      resources: [{ sub: harness.sub((query) => query.kind === "media"), value: { kind: "media", ...resource } as MediaResource }],
    })
  return { harness, session, playback, player, play, media, saved, settle, window, state, asked, audios }
}
const says = (player: NowPlaying) => [player.item.peek()?.title, player.item.peek()?.detail]

describe("the small player", () => {
  it("names the sender and the chat of what plays, and keeps the names when the chat is left", async () => {
    const s = setup([message(), thread, ...people])
    await s.settle()
    expect(s.player.shown.peek()).toBe(false)
    s.play()
    expect([s.player.shown.peek(), s.player.status(), ...says(s.player)]).toEqual([true, "playing", "Priya Nair", "Launch week"])
    s.window.unsubscribe()
    await s.settle()
    expect(says(s.player)).toEqual(["Priya Nair", "Launch week"])
    s.player.close()
    expect([s.player.shown.peek(), s.playback.statusOf("5:1")]).toEqual([false, "idle"])
  })

  it("does not say one name twice in a direct chat, and says You for the user's own", async () => {
    const s = setup([message(), direct, ...people])
    await s.settle()
    s.play()
    expect(says(s.player)).toEqual(["Priya Nair", "Voice message"])
    const mine = setup([message({ out: true, fromId: "7" as UserID }), direct, ...people])
    await mine.settle()
    mine.play()
    expect(says(mine.player)).toEqual(["You", "Priya Nair"])
  })

  it("names an audio file, and the chat it is in", async () => {
    const media = { kind: "document", document: { id: "6", fileName: "Site visit.mp3", size: 1, mimeType: "audio/mpeg" } as never } as const
    const s = setup([message({ media }), direct, ...people])
    await s.settle()
    s.play()
    expect(says(s.player)).toEqual(["Site visit.mp3", "Priya Nair"])
  })

  it("is not shown while the message is on screen in the focused chat", async () => {
    const s = setup([message(), thread, ...people])
    await s.settle()
    const onScreen = signal(true)
    vi.spyOn(s.playback, "isOnScreen").mockImplementation(() => onScreen.get())
    s.session.workspace.open({ kind: "chat", chatId })
    s.play()
    expect(s.player.shown.peek()).toBe(false)
    onScreen.set(false)
    expect(s.player.shown.peek()).toBe(true)
    onScreen.set(true)
    // On screen beside the chat the user is in.
    s.session.workspace.open({ kind: "chat", chatId: "9" as ChatID }, { intent: "otherPane" })
    expect(s.player.shown.peek()).toBe(true)
  })

  it("stops when the message is deleted, also before its sound came, but not before the core has looked", async () => {
    const s = setup([message(), thread, ...people])
    await s.settle()
    s.play()
    s.media({ state: "absent" })
    await s.settle()
    expect(s.playback.statusOf("5:1")).toBe("playing")
    s.media({ state: "queued" })
    await s.settle()
    s.media({ state: "absent" })
    await s.settle()
    expect([s.playback.statusOf("5:1"), s.player.shown.peek()]).toEqual(["idle", false])
  })

  it("shows the message and saves its file; one still being sent has neither until it is", async () => {
    const sending = message({ messageId: undefined, state: "sending" } as Partial<MessageRow>)
    const s = setup([sending, thread, ...people])
    await s.settle()
    s.play()
    s.player.save()
    expect([s.player.canSave(), s.saved]).toEqual([false, []])
    s.player.showMessage()
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "chat", chatId })
    s.harness.list((query) => query.kind === "chatWindow", [message(), thread, ...people])
    await s.settle()
    s.player.save()
    expect(s.saved).toEqual([["5:1", message().media, { chatId, messageId: "1" }]])
    s.player.showMessage()
    expect(s.session.workspace.focusedDestination.peek()).toEqual({ kind: "message", chatId, messageId: "1" })
  })

  it("goes on with the server's copy of a message that was sent while it played, also when its chat was left", async () => {
    const s = setup([message({ messageId: undefined, state: "sending" } as Partial<MessageRow>), thread, ...people])
    await s.settle()
    s.play({ sending: true })
    s.harness.list((query) => query.kind === "chatWindow", [message(), thread, ...people])
    // The send is through: its local copy goes, and what plays goes on.
    s.state.set({ status: "pending" })
    await s.settle()
    s.audios[0]!.at(4)
    expect(s.player.status()).toBe("playing")
    s.player.toggle()
    s.harness.list((query) => query.kind === "chatWindow", [])
    s.window.unsubscribe()
    await s.settle()
    let hidden = false
    const watch = effect(() => void (hidden ||= !s.player.shown.get()))
    s.player.toggle()
    watch()
    expect(s.asked).toEqual([[message().media, { chatId, messageId: "1" }]])
    expect([s.audios.at(-1)!.src, s.audios.at(-1)!.currentTime, s.audios.length]).toEqual(["blob:server", 4, 2])
    s.audios.at(-1)!.fire("playing")
    expect([s.player.status(), hidden, ...says(s.player)]).toEqual(["playing", false, "Priya Nair", "Launch week"])
  })
})
