/** Files and voice messages bring the list to them when they appear, as a text send does. */
import type { ChatID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import type { PaneId } from "@inline/view"
import { DraftSaves } from "@inline/view/features"
import { afterEach, describe, expect, it, vi } from "vitest"
import { UnsavedWork } from "../../app/unsaved-work"
import { scriptedCore } from "../media/test-support"
import { SessionAttachments } from "./chat-attachments"
import { createChatComposer, type ChatComposerDeps } from "./chat-composer"
import type { OpenChat } from "./chat-pane-model"

const log: string[] = []

/** The recorder's part of a voice send: the row goes in where `placeRow` says. */
vi.mock("./voice-message", () => ({
  VoiceMessage: class {
    readonly recorder = { state: signal("idle"), elapsed: signal(0), level: signal(0) }
    readonly error = signal(null)
    constructor(readonly options: { placeRow(row: unknown): unknown }) {}
    async start() {}
    async send() {
      this.options.placeRow({})
      log.push("row")
      return true
    }
    dispose() {}
  },
}))

afterEach(() => {
  log.length = 0
  vi.unstubAllGlobals()
})

const chatId = "7" as ChatID
const userId = "9" as UserID

const setup = (extra: Partial<ChatComposerDeps> = {}) => {
  const chat = {
    chatId,
    disposed: false,
    drafts: new DraftSaves({} as never),
    model: { draft: signal(undefined), draftKnown: signal(true), messageRow: () => undefined, draftSent: () => {}, takeUnfinishedEdit: () => undefined, windowSub: 1, window: signal({ atLatest: true }) },
    timeline: { userSent: () => log.push("to latest") },
    initialDraft: () => undefined,
    saveDraft: () => {},
    send: async () => ({ status: "accepted" }),
  } as unknown as OpenChat
  return createChatComposer({
    chat,
    paneId: "p" as PaneId,
    safeUrl: (url) => url,
    shell: { registerComposer: () => () => {} },
    unsaved: new UnsavedWork(),
    focusTimeline: () => {},
    ...extra,
  })
}

describe("the list after a media send", () => {
  it("goes to a sent file when its message appears, not at the key press or the core's answer", async () => {
    const core = scriptedCore()
    const shown = vi.spyOn(core.client.store, "addOverlay")
    const session = new SessionAttachments({ client: core.client, userId })
    const { model, dispose } = setup({ attachments: { model: session.forChat(chatId), session } })
    model.composer.pasteFiles([new File(["x"], "notes.pdf", { type: "application/pdf" })])
    await core.flush()
    const sending = model.composer.send()
    await core.flush()
    expect(log).toEqual([])
    core.media(core.mediaSubs()[0]!.sub, {
      state: "ready",
      attachment: { kind: "document", fileName: "notes.pdf", mimeType: "application/pdf", size: 1 },
      upload: { state: "staged", sentBytes: 0, totalBytes: 1 },
    })
    core.settle(core.intents("attachFile")[0]!.tx, "confirmed")
    await core.flush()
    expect(core.intents("sendMedia")).toHaveLength(1)
    // The row joins the open chat's list with the send, not with the core's answer.
    expect(shown).toHaveBeenCalledWith(core.intents("sendMedia")[0]!.tx, [expect.objectContaining({ appendTo: [1] })])
    expect(log).toEqual(["to latest"])
    core.settle(core.intents("sendMedia")[0]!.tx, "accepted")
    expect(await sending).toBe(true)
    expect(log).toEqual(["to latest"])
    dispose()
    session.dispose()
  })

  it("goes to a voice message once its row is in the list", async () => {
    vi.stubGlobal("window", {})
    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true })
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => {} } })
    const { model, dispose } = setup({ voice: { client: scriptedCore().client, userId } })
    await model.voice!.start()
    await model.voice!.send()
    expect(log).toEqual(["row", "to latest"])
    dispose()
  })
})
