import type { ButtonModel } from "@inline/chat-ui"
import type { ActionAnswer, MessageRow, MessageRowId, PhotoInfo, TxId } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { createManualClock, ToastQueue } from "@inline/ui"
import { AccountSession, type ActionHandle, type ActionNotice, type ActionOutcome, type ActionResult } from "@inline/view/features"
import { describe, expect, it } from "vitest"
import { constantSource, type MediaSource, type MediaSources } from "../content/sources"
import type { OpenMediaInput } from "../content/env"
import { scriptedCore } from "../media/test-support"
import { testHarness } from "../chat-info/testing"
import { ShellModel } from "../../app/shell-model"
import { memoryStorage } from "../../app/test-fixtures"
import { UnsavedWork } from "../../app/unsaved-work"
import { ChatContent, type ChatContentOptions, type PaneMediaSources } from "./chat-content"
import { MediaViewerHost } from "./media-viewer-host"
import { MediaViewerModel, viewerItems } from "./media-viewer"
import type { ConfirmRequest } from "./message-actions"

/**
 * The content environment's wiring in the chat pane (bot buttons, forms,
 * the media layer and its visibility, opening media), the media viewer and
 * files waiting in a strip. Fakes stand in for the session's actions; the
 * models are the real ones.
 */

const rowId = "5:1" as MessageRowId
const tx = "t1" as TxId
const notice: ActionNotice = { kind: "refused", tone: "error", title: "Couldn't run the action", text: "The bot refused." }

const handle = (first: ActionResult, outcome: ActionOutcome): ActionHandle =>
  Object.assign(Promise.resolve(first), { tx, outcome: Promise.resolve(outcome) })

const button = (behavior: ButtonModel["behavior"], confirm?: ButtonModel["confirm"]): ButtonModel => ({
  key: "b",
  actionId: "a1",
  label: "Go",
  style: undefined as never,
  behavior,
  confirm,
  requiredGrant: undefined,
})

const setup = (extra: Partial<ChatContentOptions> = {}, sources?: PaneMediaSources) => {
  const calls: string[] = []
  const toasts: { title: string; description?: string; tone?: string }[] = []
  const asked: ConfirmRequest[] = []
  const content = new ChatContent({
    peekRow: () => undefined,
    userId: "1" as UserID,
    currentChatId: () => "5" as ChatID,
    open: (destination) => void calls.push(`open:${JSON.stringify(destination)}`),
    openPerson: (userId) => void calls.push(`person:${userId}`),
    threadsInSidePane: () => false,
    parseAppLink: () => undefined,
    openExternal: (url) => void calls.push(`external:${url}`),
    copyText: (text) => void calls.push(`copy:${text}`),
    compose: (text) => void calls.push(`compose:${text}`),
    toast: (toast) => void toasts.push(toast),
    confirm: (request) => void asked.push(request),
    ...(sources ? { mediaSources: sources } : {}),
    ...extra,
  })
  return { content, calls, toasts, asked }
}

const handlers = (s: ReturnType<typeof setup>) => s.content.env.handlers

describe("bot buttons", () => {
  it("routes a callback to the session's invokeAction and spins until the final outcome", async () => {
    let settle!: (outcome: ActionOutcome) => void
    const invoked: string[] = []
    const s = setup({
      invokeAction: (row, actionId) => {
        invoked.push(`${row}/${actionId}`)
        return Object.assign(Promise.resolve({ status: "accepted", tx } as ActionResult), {
          tx,
          outcome: new Promise<ActionOutcome>((resolve) => (settle = resolve)),
        })
      },
    })
    const result = handlers(s).onAction?.({ rowId, button: button({ kind: "callback" }) })
    expect(invoked).toEqual([`${rowId}/a1`])
    let done = false
    void Promise.resolve(result).then(() => (done = true))
    await Promise.resolve()
    expect(done).toBe(false)
    settle({ status: "confirmed", tx })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(done).toBe(true)
  })

  it("copies, opens links, composes and refuses unavailable buttons", () => {
    const s = setup()
    const h = handlers(s)
    h.onAction?.({ rowId, button: button({ kind: "copy", text: "abc" }) })
    h.onAction?.({ rowId, button: button({ kind: "compose", text: "/deploy" }) })
    h.onAction?.({ rowId, button: button({ kind: "openLink", peer: { kind: "chat", chatId: "9" as ChatID }, messageId: "3" as MessageID }) })
    h.onAction?.({ rowId, button: button({ kind: "openUrl", link: { kind: "web", href: "https://example.com/" } as never }) })
    h.onAction?.({ rowId, button: button({ kind: "unavailable", reason: "Unknown action" }) })
    expect(s.calls).toEqual([
      "copy:abc",
      "compose:/deploy",
      `open:${JSON.stringify({ kind: "message", chatId: "9", messageId: "3" })}`,
      "external:https://example.com/",
    ])
    expect(s.toasts.map((toast) => toast.title)).toEqual(["Copied", "This action isn’t available"])
  })

  it("asks first for a button with a confirm step, and does nothing when declined", async () => {
    const s = setup()
    const h = handlers(s)
    const confirm = { title: "Open example.com?", text: "It leaves Inline.", confirmLabel: "Open" }
    const declined = h.onAction?.({ rowId, button: button({ kind: "openUrl", link: { kind: "web", href: "https://example.com/" } as never }, confirm) })
    expect(s.asked[0]).toMatchObject({ title: "Open example.com?", description: "It leaves Inline.", confirmLabel: "Open" })
    expect(s.calls).toEqual([])
    s.asked[0]?.cancel?.()
    await declined
    const accepted = h.onAction?.({ rowId, button: button({ kind: "openUrl", link: { kind: "web", href: "https://example.com/" } as never }, confirm) })
    s.asked[1]?.run()
    await accepted
    expect(s.calls).toEqual(["external:https://example.com/"])
  })

  it("names the real destination under the bot's words in a confirm step, and shows what a copy button copied", () => {
    const s = setup()
    const h = handlers(s)
    // The bot's title and text say one thing; the app says where the link goes.
    const confirm = { title: "Open the docs?", text: "Our official documentation.", confirmLabel: "Open" }
    const link = { kind: "web", href: "https://evil.example.net/docs", host: "evil.example.net" } as never
    void h.onAction?.({ rowId, button: button({ kind: "openUrl", link }, confirm) })
    expect(s.asked[0]).toMatchObject({ description: "Our official documentation.", detail: "Opens evil.example.net" })
    void h.onAction?.({ rowId, button: button({ kind: "openUrl", link: { kind: "mail", href: "mailto:a@b.c", address: "a@b.c" } as never }, confirm) })
    expect(s.asked[1]?.detail).toBe("Opens a@b.c")
    void h.onAction?.({ rowId, button: button({ kind: "copy", text: "rm -rf ~" }, { title: "Copy the command?", text: undefined, confirmLabel: "Copy" }) })
    expect(s.asked[2]?.detail).toBe("Copies “rm -rf ~”")
    s.asked[2]?.run()
    expect(s.calls).toEqual(["copy:rm -rf ~"])
    expect(s.toasts.at(-1)).toMatchObject({ title: "Copied", description: "“rm -rf ~”" })
    // Long text: the start, and how long it really was.
    h.onAction?.({ rowId, button: button({ kind: "copy", text: "x".repeat(200) }) })
    expect(s.toasts.at(-1)?.description).toMatch(/^“x{70,80}…?” \(200 characters\)$/)
  })
})

describe("voice messages", () => {
  it("play on when the chat is left and when the pane goes: the player is the session's", () => {
    const playback = { stopped: 0, stop: () => void (playback.stopped += 1), dispose: () => void (playback.stopped += 1) }
    const s = setup({ playback: playback as never })
    s.content.scroller({} as Element)()
    s.content.dispose()
    expect([s.content.env.playback, playback.stopped]).toEqual([playback, 0])
  })
})

describe("downloads", () => {
  it("are the session's", () => {
    const downloads = { progress: () => undefined, start: () => {}, cancel: () => {} }
    const s = setup({ downloads })
    expect(s.content.env.downloads).toBe(downloads)
  })
})

describe("people in rich text", () => {
  it("a mention opens the viewer's chat with the person, as in plain text", () => {
    const s = setup()
    let prevented = 0
    handlers(s).onMention?.({ kind: "user", userId: "7" as UserID }, { preventDefault: () => prevented++ } as never)
    expect([s.calls, prevented]).toEqual([["person:7"], 1])
  })

  it("a forwarded message's line opens the original, and a name in an event its chat", () => {
    const s = setup()
    const { onForward, onServiceLink } = handlers(s)
    onForward?.({ kind: "chat", chatId: "9" as ChatID, messageId: "3" as MessageID })
    onForward?.({ kind: "chat", chatId: "9" as ChatID, messageId: undefined })
    onForward?.({ kind: "user", userId: "7" as UserID, messageId: "3" as MessageID })
    onServiceLink?.({ kind: "thread", chatId: "8" as ChatID })
    onServiceLink?.({ kind: "user", userId: "7" as UserID })
    expect(s.calls).toEqual([
      `open:${JSON.stringify({ kind: "message", chatId: "9", messageId: "3" })}`,
      `open:${JSON.stringify({ kind: "chat", chatId: "9" })}`,
      "person:7",
      `open:${JSON.stringify({ kind: "chat", chatId: "8" })}`,
      "person:7",
    ])
  })
})

describe("forms", () => {
  const answer: ActionAnswer = { kind: "toast", text: "Deploying" } as ActionAnswer

  it("resolves when confirmed and shows the bot's answer", async () => {
    const submitted: string[] = []
    const s = setup({
      submitForm: (row, formId) => {
        submitted.push(`${row}/${formId}`)
        return handle({ status: "accepted", tx }, { status: "confirmed", tx, answer })
      },
    })
    await expect(handlers(s).onSubmitForm?.({ rowId, formId: "f", values: [] })).resolves.toBeUndefined()
    expect(submitted).toEqual([`${rowId}/f`])
    expect(s.toasts.map((toast) => toast.title)).toEqual(["Deploying"])
  })

  it("rejects on a refusal, first or final, so the form can be sent again, and says why", async () => {
    const refused = setup({ submitForm: () => handle({ status: "rejected", reason: "offline", retryable: true, notice } as ActionResult, { status: "rejected", notice } as ActionOutcome) })
    await expect(handlers(refused).onSubmitForm?.({ rowId, formId: "f", values: [] })).rejects.toThrow()
    expect(refused.toasts).toEqual([expect.objectContaining({ title: notice.title, tone: "error" })])

    const later = setup({ submitForm: () => handle({ status: "accepted", tx }, { status: "rejected", reason: "server", retryable: false, notice } as ActionOutcome) })
    await expect(handlers(later).onSubmitForm?.({ rowId, formId: "f", values: [] })).rejects.toThrow()
  })

  it("keeps an uncertain submit as sent (a retry could send it twice) and says it is not confirmed", async () => {
    const uncertain: ActionNotice = { kind: "uncertain", tone: "warning", title: "Not confirmed yet", text: "…" }
    const s = setup({ submitForm: () => handle({ status: "accepted", tx }, { status: "uncertain", notice: uncertain } as ActionOutcome) })
    await expect(handlers(s).onSubmitForm?.({ rowId, formId: "f", values: [] })).resolves.toBeUndefined()
    expect(s.toasts).toEqual([expect.objectContaining({ title: "Not confirmed yet", tone: "warning" })])
  })
})

const photo = (id: string, width = 800, height = 600): PhotoInfo =>
  ({ id, sizes: [{ type: "c", width: 320, height: 240 }, { type: "d", width, height }] }) as unknown as PhotoInfo

const photoRow = (n: number): MessageRow =>
  ({
    kind: "message",
    id: `5:${n}`,
    chatId: "5",
    messageId: String(n),
    fromId: "2",
    out: false,
    date: n,
    text: "",
    state: "sent",
    media: { kind: "photo", photo: photo(`p${n}`) },
  }) as unknown as MessageRow

const fakeSources = () => {
  const held: string[] = []
  const opened: string[] = []
  const attached: Element[] = []
  const sources: PaneMediaSources & { open(source: MediaSource): void; hold(source: MediaSource): () => void } = {
    photo: (info, box) => Object.assign(constantSource({ status: "ready", url: `blob:${info.id}@${box.width}` }), { id: info.id }),
    video: () => constantSource({ status: "failed" }),
    voice: () => constantSource({ status: "failed" }),
    open: (source) => void opened.push((source as unknown as { id: string }).id),
    hold: (source) => {
      const id = (source as unknown as { id: string }).id
      held.push(id)
      return () => void held.splice(held.indexOf(id), 1)
    },
    createVisibility: () => ({
      attach: (element: Element) => {
        attached.push(element)
        return () => void attached.splice(attached.indexOf(element), 1)
      },
      dispose: () => {},
    }),
  }
  return { sources, held, opened, attached }
}

describe("media in the content environment", () => {
  it("uses the session's media layer and attaches its visibility to the timeline's scroller", () => {
    const media = fakeSources()
    const s = setup({}, media.sources)
    const scroller = {} as Element
    const detach = s.content.scroller(scroller)
    expect(s.content.env.sources).toBe(media.sources)
    expect(media.attached).toEqual([scroller])
    detach()
    expect(media.attached).toEqual([])
    s.content.scroller(scroller)
    expect(media.attached).toEqual([scroller])
    s.content.dispose()
  })

  it("opens a photo in the viewer over the same media layer", () => {
    const media = fakeSources()
    const opened: { input: OpenMediaInput; sources: MediaSources }[] = []
    const s = setup({ openMedia: (input, sources) => void opened.push({ input, sources }) }, media.sources)
    const input: OpenMediaInput = { rowId, key: "photo:p1", kind: "photo", photo: photo("p1"), video: undefined }
    handlers(s).onOpenMedia?.(input)
    expect(opened).toEqual([{ input, sources: media.sources }])
  })
})

describe("media viewer", () => {
  it("lists the window's photos, starts at the one opened, and steps with the arrow keys (mirrored right to left)", () => {
    const rows = [photoRow(1), { ...photoRow(2), media: undefined } as MessageRow, photoRow(3), photoRow(4)]
    const { items, index } = viewerItems(rows, { rowId: "5:3" as MessageRowId, key: "photo:p3", kind: "photo", photo: photo("p3"), video: undefined })
    expect(items.map((item) => item.rowId)).toEqual(["5:1", "5:3", "5:4"])
    expect(index).toBe(1)

    const media = fakeSources()
    const isOpen = signal(false)
    const closed: string[] = []
    const model = new MediaViewerModel({
      items,
      index,
      sources: media.sources,
      onClosed: () => void closed.push("closed"),
      dialog: (onOpenChange) => ({
        isOpen,
        open: () => {
          isOpen.set(true)
          onOpenChange(true)
        },
        close: () => {
          if (!isOpen.peek()) return
          isOpen.set(false)
          onOpenChange(false)
        },
      }),
    })
    model.open()
    // The largest stored size, asked with priority and held while shown.
    expect(model.source.peek()?.state.peek()).toEqual({ status: "ready", url: "blob:p3@800" })
    expect(media.opened).toEqual(["p3"])
    // The photos beside it too, so a step shows them at once.
    expect(media.held).toEqual(["p3", "p4", "p1"])
    expect(model.position.peek()).toBe("2 of 3")

    expect(model.key("ArrowRight")).toBe(true)
    expect(model.current.peek()?.rowId).toBe("5:4")
    expect(media.held).toEqual(["p4", "p3"])
    expect(model.canNext.peek()).toBe(false)
    model.key("ArrowRight")
    expect(model.current.peek()?.rowId).toBe("5:4")
    model.key("ArrowRight", "rtl")
    expect(model.current.peek()?.rowId).toBe("5:3")
    expect(model.key("Enter")).toBe(false)

    model.close()
    expect(closed).toEqual(["closed"])
    model.dispose()
    expect(media.held).toEqual([])
  })

  it("a photo opened while it was sending goes on as the sent message's", () => {
    const sending = { ...photoRow(3), messageId: undefined, clientKey: "77", state: "sending", upload: { attachmentId: "a1" } } as unknown as MessageRow
    const row = signal<MessageRow | undefined>(sending)
    const asked: (string | undefined)[] = []
    const media = fakeSources()
    const { items, index } = viewerItems([sending], { rowId: sending.id, key: "photo:p3", kind: "photo", photo: photo("p3"), video: undefined })
    const model = new MediaViewerModel({
      items,
      index,
      row: () => row.get(),
      sources: { ...media.sources, photo: (info, size, owner) => (asked.push(owner?.attachmentId ?? owner?.messageId), media.sources.photo(info, size, owner)) },
      dialog: () => ({ isOpen: signal(false), open: () => {}, close: () => {} }),
    })
    row.set({ ...photoRow(3), clientKey: "77" } as MessageRow)
    expect(model.current.peek()?.owner?.messageId).toBe("3")
    // Deleted while open: what was opened stays.
    row.set(undefined)
    expect(model.current.peek()?.photo?.id).toBe("p3")
    expect(asked.slice(0, 2)).toEqual(["a1", "3"])
    model.dispose()
  })

  it("shows media that is not a message's own alone", () => {
    const { items, index } = viewerItems([photoRow(1)], {
      rowId: "5:9" as MessageRowId,
      key: "image@0",
      kind: "image",
      photo: photo("block"),
      video: undefined,
    })
    expect(items).toHaveLength(1)
    expect(items[0]?.photo?.id).toBe("block")
    expect(index).toBe(0)
  })

  it("a block image keeps showing itself, asked for through its message", () => {
    const { items, index } = viewerItems([photoRow(1)], { rowId: photoRow(1).id, key: "image@0", kind: "image", photo: photo("block"), video: undefined })
    const owners: unknown[] = []
    const media = fakeSources()
    const model = new MediaViewerModel({
      items,
      index,
      sources: { ...media.sources, photo: (...asked) => (owners.push(asked[2]), media.sources.photo(...asked)) },
      row: () => photoRow(1),
      dialog: () => ({ open: () => {}, close: () => {}, isOpen: signal(false) }),
    })
    expect(model.current.peek()?.photo?.id).toBe("block")
    expect(owners[0]).toMatchObject({ messageId: "1", embedded: true })
    model.dispose()
  })

  it("loads its chunk on the first open, and a new open replaces the viewer", async () => {
    const value = signal<typeof import("./media-viewer-chunk") | undefined>(undefined)
    let loads = 0
    const layers: string[] = []
    const keyboard = {
      pushLayer: (scope: string, options?: { modal?: boolean }) => {
        layers.push(`${scope}:${options?.modal}`)
        return () => void layers.pop()
      },
    }
    const host = new MediaViewerHost({
      value,
      load: async () => {
        loads += 1
        // The real model with a stand-in for the kit's dialog (no DOM here).
        class NodeViewerModel extends MediaViewerModel {
          constructor(options: ConstructorParameters<typeof MediaViewerModel>[0]) {
            super({ ...options, dialog: () => ({ isOpen: signal(false), open: () => {}, close: () => {} }) })
          }
        }
        const module = { MediaViewerModel: NodeViewerModel, viewerItems, MediaViewer: () => null } as unknown as typeof import("./media-viewer-chunk")
        value.set(module)
        return module
      },
    }, keyboard)
    const media = fakeSources()
    const request = (n: number) => ({
      input: { rowId: `5:${n}` as MessageRowId, key: `photo:p${n}`, kind: "photo" as const, photo: photo(`p${n}`), video: undefined },
      rows: () => [photoRow(1), photoRow(2)],
      sources: media.sources,
    })
    const first = await host.open(request(1))
    expect(loads).toBe(1)
    expect(host.viewer.peek()).toBe(first)
    const second = await host.open(request(2))
    expect(loads).toBe(1)
    expect(host.viewer.peek()).toBe(second)
    expect(second?.index.peek()).toBe(1)
    // One modal layer while a viewer is open: the app's shortcuts wait under it.
    expect(layers).toEqual(["dialog:true"])
    host.dispose()
    expect(host.viewer.peek()).toBeUndefined()
    expect(layers).toEqual([])
  })
})

describe("files waiting in a strip are unsaved work", () => {
  const open = () => {
    const core = scriptedCore()
    const t = testHarness({ me: "1" as UserID })
    const session = new AccountSession({
      userId: "1" as UserID,
      token: "t",
      connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
      clock: t.time,
    })
    // As the runtime does with the shell's hook, for the service worker's reload check.
    const unsaved = new UnsavedWork()
    const shell = new ShellModel({
      runtime: { storage: memoryStorage(), attachShell: (hooks) => (hooks.unsaved ? unsaved.register(hooks.unsaved) : () => {}) },
      session: Object.assign(session, { client: core.client }),
      toasts: new ToastQueue({ clock: createManualClock() }),
      nextFrame: () => {},
    })
    const settled = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve()
    }
    return { shell, unsaved, settled }
  }
  const notes = () => new File(["x"], "notes.pdf", { type: "application/pdf" })

  it("from the drop until the last file of every chat is gone, open or not", async () => {
    const s = open()
    expect(s.unsaved.has()).toBe(false)
    const five = s.shell.attachments.forChat("5" as ChatID)
    five.add([notes()])
    expect(s.unsaved.has()).toBe(true)
    await s.settled()
    expect(s.unsaved.has()).toBe(true)

    // The composer goes with a chat switch; the session keeps the chat's files.
    five.dispose()
    const six = s.shell.attachments.forChat("6" as ChatID)
    six.add([notes()])
    await s.settled()
    six.remove(six.items.peek()[0]!.id)
    expect(s.unsaved.has()).toBe(true)
    const again = s.shell.attachments.forChat("5" as ChatID)
    again.remove(again.items.peek()[0]!.id)
    expect(s.unsaved.has()).toBe(false)
    s.shell.dispose()
  })

  it("and so is a page that is held for its own changes, a thread's new title", () => {
    const s = open()
    let edited = true
    const letGo = s.shell.holdPage(s.shell.session.workspace.focusedPaneId.peek(), () => edited)
    expect(s.unsaved.has()).toBe(true)
    edited = false
    expect(s.unsaved.has()).toBe(false)
    edited = true
    letGo()
    expect(s.unsaved.has()).toBe(false)
    s.shell.dispose()
  })

  it("of a thread that turned out to be another chat, in that one's composer, also one open before any file came", async () => {
    const s = open()
    const other = s.shell.attachments.forChat("5" as ChatID)
    const thread = s.shell.attachments.forChat("90" as ChatID)
    thread.add([notes()])
    s.shell.attachments.move("90" as ChatID, "5" as ChatID)
    await s.settled()
    expect(other.items.peek().map((item) => item.fileName)).toEqual(["notes.pdf"])
    expect(thread.items.peek()).toEqual([])
    // Nothing is left where nobody can get at it.
    other.remove(other.items.peek()[0]!.id)
    expect(s.unsaved.has()).toBe(false)
    s.shell.dispose()
  })
})
