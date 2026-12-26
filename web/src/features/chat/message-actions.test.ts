// @vitest-environment happy-dom
import type { MessageRow, QueryDescriptor, WindowResource } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { manualTime, signal } from "@inline/reactive"
import { message } from "@inline/reactive/testing"
import type { DialogController, PopoverController } from "@inline/ui"
import { AccountSession, messageRowActions } from "@inline/view/features"
import { MessageSelection } from "./message-selection"
import { describe, expect, it } from "vitest"
import { coreHarness, microtasks } from "../../app/test-fixtures"
import { MESSAGE_ROW_ATTRIBUTE, MessageActionsController, QUICK_ACTION_ATTRIBUTE } from "../message/actions"
import { noteAlbum } from "./albums"
import { MessageActions, type ActionComposer, type MessageActionsOptions } from "./message-actions"
import { MessageLayers, type LayerControllers } from "./message-layers"

/**
 * Message actions against the real session (its `SessionActions`, a
 * resident chat over a scripted core): reply and edit reach the chat's
 * composer, Delete asks first and Cancel does not, the picker toggles the
 * viewer's reaction, and refusals become toasts in the model's tone.
 */

const me = "1" as UserID
const chat = "5" as ChatID
const theirs = message(5, 1, "from Ada", { fromId: "7" as UserID })
const own = message(5, 2, "from me", { fromId: me, out: true })
const sending = message(5, 3, "on its way", { fromId: me, out: true, state: "sending", clientKey: "k3" })

const windowResource = (): WindowResource => ({ kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" })

/** Stand-ins for the kit's top-layer controllers (no DOM in these tests). */
const layer = (onClose: () => void) => {
  const isOpen = signal(false)
  return {
    isOpen,
    open: () => isOpen.set(true),
    close: () => {
      if (!isOpen.peek()) return
      isOpen.set(false)
      onClose()
    },
  }
}

type Layers = NonNullable<MessageActionsOptions["layers"]>

const standIns = (callbacks: { pickerClosed(): void; confirmClosed(): void; forwardClosed(): void }): LayerControllers => ({
  picker: layer(callbacks.pickerClosed) as unknown as PopoverController,
  confirm: layer(callbacks.confirmClosed) as unknown as DialogController,
  forward: layer(callbacks.forwardClosed) as unknown as DialogController,
})

const here: Layers = (host) => new MessageLayers(host, standIns)
const kit: Layers = (host) => new MessageLayers(host)

/** Layers whose code arrives when the test says (the layers chunk over the network). */
const deferredLayers = () => {
  let arrive: (() => void) | undefined
  let fail: ((error: Error) => void) | undefined
  const factory: Layers = (host) =>
    new Promise((resolve, reject) => {
      arrive = () => resolve(new MessageLayers(host, standIns))
      fail = reject
    })
  return { factory, arrive: () => arrive?.(), fail: () => fail?.(new Error("offline")) }
}

const setup = async (layers?: MessageActionsOptions["layers"]) => {
  const time = manualTime()
  const core = coreHarness(time)
  const session = new AccountSession({ userId: me, token: "t", connect: () => core.connection, clock: time })
  const lease = session.openChat(chat)
  const isWindow = (query: QueryDescriptor) => query.kind === "chatWindow" && query.chatId === chat
  core.list(isWindow, [theirs, own, sending])
  core.endpoint.patch({ resources: [{ sub: core.sub(isWindow), value: windowResource() }] })
  time.frame()
  await microtasks()
  const toasts: { title: string; tone?: string }[] = []
  const copied: string[] = []
  let copies = true
  const actions = new MessageActions({
    session,
    copyText: async (text) => (copied.push(text), copies),
    toast: (input) => void toasts.push(input),
    origin: "https://app.test",
    layers: layers ?? here,
  })
  actions.attach()
  const calls: string[] = []
  const composer: ActionComposer = {
    composer: {
      setReply: (target) => void calls.push(`reply:${target?.messageId}`),
      startEdit: (target, content) => void calls.push(`edit:${target.messageId}:${content.text}`),
    },
    focus: () => {
      calls.push("focus")
      return true
    },
  }
  const intents = () => core.endpoint.commands("intent").map((command) => command.intent as { kind: string })
  const actionsFor = (rowId: string) => messageRowActions(session.actions, rowId)
  const refuseCopies = () => void (copies = false)
  return {
    time,
    core,
    session,
    lease,
    actions,
    actionsFor,
    toasts,
    copied,
    refuseCopies,
    composer,
    calls,
    intents,
    /** What opens above the page, once its code is here. */
    get layers() {
      return actions.layers.peek()
    },
  }
}

const run = (s: Awaited<ReturnType<typeof setup>>, row: MessageRow, id: string) => {
  const action = s.actionsFor(row.id).find((candidate) => candidate.id === id)
  if (!action) throw new Error(`no ${id} action`)
  action.run({ rowId: row.id, via: "menu" })
}

describe("message actions", () => {
  it("reply and edit go to the composer of the pane showing the chat, and focus it", async () => {
    const s = await setup()
    const stop = s.actions.registerComposer(chat, s.composer)
    run(s, theirs, "reply")
    run(s, own, "edit")
    expect(s.calls).toEqual([`reply:${"1" as MessageID}`, "focus", `edit:${"2" as MessageID}:from me`, "focus"])
    // Not offered on someone else's message.
    expect(s.actionsFor(theirs.id).map((action) => action.id)).not.toContain("edit")
    stop()
    run(s, theirs, "reply")
    expect(s.calls).toHaveLength(4)
  })

  it("reply leaves an edit in progress before it sets the reply", async () => {
    const s = await setup()
    const composer: ActionComposer = {
      composer: { ...s.composer.composer, cancelEdit: () => void s.calls.push("cancelEdit") },
      focus: s.composer.focus,
    }
    s.actions.registerComposer(chat, composer)
    run(s, theirs, "reply")
    expect(s.calls).toEqual(["cancelEdit", `reply:${"1" as MessageID}`, "focus"])
  })

  it("with one chat in two panes, reply goes to the composer of the pane last touched", async () => {
    const s = await setup()
    const paneComposer = (name: string): ActionComposer => ({
      composer: { setReply: (target) => void s.calls.push(`${name}:reply:${target?.messageId}`), startEdit: () => {} },
      focus: () => true,
    })
    const left = new MessageSelection({ selectable: () => true, paint: { background: "x", edge: "x" } })
    const right = new MessageSelection({ selectable: () => true, paint: { background: "x", edge: "x" } })
    const leftRoot = document.createElement("div")
    const rightRoot = document.createElement("div")
    left.attach(leftRoot)
    right.attach(rightRoot)
    s.actions.registerSelection(chat, left, "left")
    s.actions.registerSelection(chat, right, "right")
    s.actions.registerComposer(chat, paneComposer("left"), "left")
    s.actions.registerComposer(chat, paneComposer("right"), "right")

    leftRoot.dispatchEvent(new Event("contextmenu", { bubbles: true }))
    run(s, theirs, "reply")
    rightRoot.dispatchEvent(new Event("contextmenu", { bubbles: true }))
    run(s, theirs, "reply")
    expect(s.calls).toEqual([`left:reply:${"1" as MessageID}`, `right:reply:${"1" as MessageID}`])

    // The reaction picker stands at the message in that pane too.
    const shown: string[] = []
    const paneList = (name: string) => ({
      setPickerAnchor: (rowId: unknown) => void (rowId && shown.push(name)),
      reactionAnchor: () => ({ x: 0, y: 0, width: 1, height: 1 }),
    })
    s.actions.registerPickerAnchors(chat, paneList("left"), "left")
    s.actions.registerPickerAnchors(chat, paneList("right"), "right")
    leftRoot.dispatchEvent(new Event("contextmenu", { bubbles: true }))
    run(s, theirs, "react")
    s.layers?.picker.close()
    rightRoot.dispatchEvent(new Event("contextmenu", { bubbles: true }))
    run(s, theirs, "react")
    expect(shown).toEqual(["left", "right"])
  })

  it("asks before deleting, and deletes only on confirmation", async () => {
    const s = await setup()
    run(s, own, "delete")
    expect(s.layers?.pendingConfirm.peek()?.target?.rowId).toBe(own.id)
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
    expect(s.intents().filter((intent) => intent.kind === "deleteMessages")).toHaveLength(0)

    s.layers?.cancelPending()
    expect(s.layers?.pendingConfirm.peek()).toBeUndefined()
    expect(s.intents().filter((intent) => intent.kind === "deleteMessages")).toHaveLength(0)

    run(s, own, "delete")
    s.layers?.confirmPending()
    expect(s.layers?.confirm.isOpen.peek() ?? false).toBe(false)
    expect(s.intents().filter((intent) => intent.kind === "deleteMessages")).toHaveLength(1)
  })

  it("asks before a keyboard delete too: the command goes through the same confirmation", async () => {
    const s = await setup()
    const deletes = () => s.intents().filter((intent) => intent.kind === "deleteMessages")
    s.session.actions.setFocused(own.id)
    // Mod+Backspace runs `message.delete` (the command bar and a native menu run the same command).
    expect(s.session.registry.run("message.delete", { source: "keyboard" })).toBe(true)
    expect(s.layers?.pendingConfirm.peek()?.target?.rowId).toBe(own.id)
    expect(s.layers?.pendingConfirm.peek()).toMatchObject({ title: "Delete message?", confirmLabel: "Delete", destructive: true })
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
    expect(deletes()).toHaveLength(0)

    s.layers?.cancelPending()
    expect(deletes()).toHaveLength(0)
    expect(s.layers?.pendingConfirm.peek()).toBeUndefined()

    s.session.registry.run("message.delete", { source: "keyboard" })
    s.layers?.confirmPending()
    expect(deletes()).toHaveLength(1)
  })

  it("cancels a message still sending without asking, from the menu and the keyboard", async () => {
    const s = await setup()
    const deletes = () => s.intents().filter((intent) => intent.kind === "deleteMessages")
    run(s, sending, "cancel")
    expect(s.layers?.confirm.isOpen.peek() ?? false).toBe(false)
    expect(deletes()).toHaveLength(1)
    s.session.actions.setFocused(sending.id)
    s.session.registry.run("message.delete", { source: "keyboard" })
    expect(s.layers?.confirm.isOpen.peek() ?? false).toBe(false)
    expect(deletes()).toHaveLength(2)
  })

  it("asks through the session's confirmDelete hook, without replacing the session's delete", async () => {
    const s = await setup()
    expect(Object.hasOwn(s.session.actions, "delete")).toBe(false)
    expect(typeof s.actions.hooks().confirmDelete).toBe("function")
  })

  it("stops asking when detached: the hooks, the confirmation among them, are gone", async () => {
    const s = await setup()
    const detach = s.actions.attach()
    detach()
    s.session.actions.setFocused(own.id)
    s.session.registry.run("message.delete", { source: "keyboard" })
    expect(s.layers?.confirm.isOpen.peek() ?? false).toBe(false)
    expect(s.intents().filter((intent) => intent.kind === "deleteMessages")).toHaveLength(1)
  })

  it("asks anything else in the same alert: confirm runs it, Cancel declines it", async () => {
    const s = await setup()
    const calls: string[] = []
    s.actions.ask({ title: "Open link?", confirmLabel: "Open", run: () => calls.push("run"), cancel: () => calls.push("cancel") })
    expect(s.layers?.pendingConfirm.peek()?.target).toBeUndefined()
    s.layers?.cancelPending()
    s.actions.ask({ title: "Open link?", confirmLabel: "Open", run: () => calls.push("run"), cancel: () => calls.push("cancel") })
    s.layers?.confirmPending()
    expect(calls).toEqual(["cancel", "run"])
  })

  it("the picker toggles the viewer's reaction on the message it opened for", async () => {
    const s = await setup()
    run(s, theirs, "react")
    expect(s.layers?.pickerTarget.peek()?.rowId).toBe(theirs.id)
    s.layers?.choose("👍")
    expect(s.layers?.pickerTarget.peek()).toBeUndefined()
    expect(s.intents().at(-1)).toMatchObject({ kind: "react", messageId: theirs.messageId, emoji: "👍" })
  })

  it("the picker points where the chat's list says, keeps the row active while open, and lets go on close", async () => {
    let anchorOf: (() => unknown) | undefined
    const s = await setup(
      (host) =>
        new MessageLayers(host, (callbacks) => {
          anchorOf = callbacks.anchor
          return standIns(callbacks)
        }),
    )
    // The real row actions controller of the chat's list (no DOM here: its own anchor is null).
    const list = new MessageActionsController({ actionsFor: s.actionsFor })
    const asked: string[] = []
    const reactButton = { x: 40, y: 300, width: 24, height: 24 }
    const detach = s.actions.registerPickerAnchors(chat, {
      setPickerAnchor: (rowId, rect) => {
        asked.push(rowId === null ? "clear" : `set:${rowId}`)
        list.setPickerAnchor(rowId, rect)
      },
      reactionAnchor: (rowId) => (rowId === theirs.id ? reactButton : list.reactionAnchor(rowId)),
    })
    // From the menu: at the row's Add Reaction button (`reactionAnchor`), and the row stays active.
    run(s, theirs, "react")
    expect(anchorOf?.()).toEqual(reactButton)
    expect(list.pickerAnchor.peek()).toEqual({ rowId: theirs.id, rect: reactButton })
    expect(list.isActive(theirs.id).peek()).toBe(true)
    // Closing lets go.
    s.layers?.picker.close()
    expect(list.pickerAnchor.peek()).toBeNull()
    // From a quick action: at the button's rectangle it was given.
    const quick = { x: 1, y: 2, width: 3, height: 4 }
    const target = s.session.actions.target(own.id)!
    s.layers?.openPicker(target, quick)
    expect(anchorOf?.()).toEqual(quick)
    expect(list.pickerAnchor.peek()).toEqual({ rowId: own.id, rect: quick })
    s.layers?.choose("👍")
    expect(list.pickerAnchor.peek()).toBeNull()
    // A list that goes away while its picker is open lets go too, and later pickers fall back to the row.
    s.layers?.openPicker(target)
    detach()
    expect(list.pickerAnchor.peek()).toBeNull()
    expect(asked).toEqual([`set:${theirs.id}`, "clear", `set:${own.id}`, "clear", `set:${own.id}`, "clear"])
    list.dispose()
  })

  it("says a message was forwarded once it was, and not when it was refused", async () => {
    const s = await setup()
    const settle = async (result: { status: "confirmed" } | { status: "rejected"; reason: "server" }) => {
      s.core.endpoint.patch({ settled: [{ tx: s.core.endpoint.commands("intent").at(-1)!.tx, ...result }] })
      s.time.frame()
      await microtasks()
    }
    const forwarded = () => s.toasts.filter((toast) => toast.title === "Forwarded to Ada")
    run(s, theirs, "forward")
    s.layers?.forwardTo("9" as ChatID, "Ada")
    expect(s.intents().at(-1)).toMatchObject({ kind: "forwardMessages" })
    await settle({ status: "rejected", reason: "server" })
    expect(forwarded()).toEqual([])
    run(s, theirs, "forward")
    s.layers?.forwardTo("9" as ChatID, "Ada")
    expect(forwarded()).toEqual([])
    await settle({ status: "confirmed" })
    expect(forwarded()).toHaveLength(1)
  })

  it("messages to forward wait for the picker's code, and are let go when it cannot load", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    run(s, theirs, "forward")
    layers.fail()
    await microtasks()
    expect(s.toasts.at(-1)).toMatchObject({ title: "Couldn't open that", tone: "error" })
    s.actions.startForward([s.session.actions.target(own.id)!])
    layers.arrive()
    await microtasks()
    expect(s.layers?.forward.isOpen.peek()).toBe(true)
    expect(s.layers?.forwardTargets.peek()?.map((target) => target.rowId)).toEqual([own.id])
  })

  it("deletes an album whole, after a question that says how many", async () => {
    const s = await setup()
    // Drawn as one bubble, whose row is `own`.
    noteAlbum(own.id, [theirs, own])
    try {
      run(s, own, "delete")
      expect(s.layers?.pendingConfirm.peek()?.title).toBe("Delete 2 messages?")
      s.layers?.confirmPending()
      expect(s.intents().at(-1)).toMatchObject({ kind: "deleteMessages", messageIds: [theirs.messageId, own.messageId] })
    } finally {
      noteAlbum(own.id, [own])
    }
  })

  it("copies a message link as an app URL", async () => {
    const s = await setup()
    run(s, theirs, "copyLink")
    expect(s.copied).toEqual([`https://app.test/c/${chat}/m/${theirs.messageId}`])
    await microtasks()
    expect(s.toasts.map(({ title }) => title)).toEqual(["Copied message link"])
    s.refuseCopies()
    run(s, theirs, "copyLink")
    await microtasks()
    expect(s.toasts.map(({ title }) => title)).toEqual(["Copied message link", "Failed to copy message link"])
  })

  it("shows a refusal as a toast in the tone the model gives it", async () => {
    const s = await setup()
    const hooks = s.actions.hooks()
    hooks.notify?.({ kind: "uncertain", tone: "warning", title: "Not confirmed yet", text: "…" })
    hooks.notify?.({ kind: "offline", tone: "error", title: "You're offline", text: "…" })
    expect(s.toasts.map((toast) => [toast.title, toast.tone])).toEqual([
      ["Not confirmed yet", "warning"],
      ["You're offline", "error"],
    ])
  })

  it("a delete asked before the layers' code arrives waits for it, then asks; nothing is deleted unasked", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    const deletes = () => s.intents().filter((intent) => intent.kind === "deleteMessages")
    s.session.actions.setFocused(own.id)
    s.session.registry.run("message.delete", { source: "keyboard" })
    expect(s.layers).toBeUndefined()
    expect(deletes()).toHaveLength(0)
    layers.arrive()
    await microtasks()
    expect(s.layers?.pendingConfirm.peek()?.target?.rowId).toBe(own.id)
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
    s.layers?.confirmPending()
    expect(deletes()).toHaveLength(1)
  })

  it("of two questions asked before the layers' code arrives, the first is declined and the second opens", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    const calls: string[] = []
    const question = (name: string) => ({ title: name, confirmLabel: "Open", run: () => calls.push(`run ${name}`), cancel: () => calls.push(`cancel ${name}`) })
    s.actions.ask(question("first"))
    s.actions.ask(question("second"))
    expect(calls).toEqual(["cancel first"])
    layers.arrive()
    await microtasks()
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
    s.layers?.confirmPending()
    expect(calls).toEqual(["cancel first", "run second"])
  })

  it("a question the session ended on is not asked when the code arrives", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    run(s, own, "delete")
    s.actions.dispose()
    layers.arrive()
    await microtasks()
    expect(s.layers).toBeUndefined()
    expect(s.intents().filter((intent) => intent.kind === "deleteMessages")).toHaveLength(0)
  })

  it("Add Reaction again closes the picker it opened; another message's button moves it there", async () => {
    // The kit's own popover, and the row actions as the chat's list has them.
    const s = await setup(kit)
    const list = new MessageActionsController({ actionsFor: s.actionsFor })
    const detach = s.actions.registerPickerAnchors(chat, list)
    const addReaction = (row: MessageRow) => {
      const button = document.body.appendChild(document.createElement("button"))
      const action = s.actionsFor(row.id).find((candidate) => candidate.id === "react")!
      return () => {
        button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }))
        list.runQuick(row.id, action, { x: 1, y: 2, width: 24, height: 24 }, button)
      }
    }
    const [onTheirs, onOwn] = [addReaction(theirs), addReaction(own)]
    const shown = () => (s.layers?.picker.isOpen.peek() ? s.layers?.pickerTarget.peek()?.rowId : undefined)
    onTheirs()
    expect(shown()).toBe(theirs.id)
    onTheirs()
    expect(shown()).toBeUndefined()
    expect(s.layers?.pickerTarget.peek()).toBeUndefined()
    expect(list.pickerAnchor.peek()).toBeNull()
    onTheirs()
    expect(shown()).toBe(theirs.id)
    onOwn()
    expect(shown()).toBe(own.id)
    expect(list.pickerAnchor.peek()?.rowId).toBe(own.id)
    onOwn()
    expect(shown()).toBeUndefined()
    detach()
    list.dispose()
    document.body.replaceChildren()
  })

  it("a picker opened from the message's menu stands at its Add Reaction button, which closes it", async () => {
    const s = await setup(kit)
    const list = new MessageActionsController({ actionsFor: s.actionsFor })
    const element = document.body.appendChild(document.createElement("div"))
    const row = element.appendChild(document.createElement("div"))
    row.setAttribute(MESSAGE_ROW_ATTRIBUTE, theirs.id)
    const button = row.appendChild(document.createElement("button"))
    button.setAttribute(QUICK_ACTION_ATTRIBUTE, "react")
    const detachList = list.list.attach(element) as () => void
    const detach = s.actions.registerPickerAnchors(chat, list)
    run(s, theirs, "react")
    expect(s.layers?.picker.isOpen.peek()).toBe(true)
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }))
    list.runQuick(theirs.id, s.actionsFor(theirs.id).find((action) => action.id === "react")!, undefined, button)
    expect(s.layers?.picker.isOpen.peek()).toBe(false)
    detach()
    detachList()
    list.dispose()
    document.body.replaceChildren()
  })

  it("the picker opened before its code arrives opens with it, for the same message", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    run(s, theirs, "react")
    layers.arrive()
    await microtasks()
    expect(s.layers?.pickerTarget.peek()?.rowId).toBe(theirs.id)
    expect(s.layers?.picker.isOpen.peek()).toBe(true)
    s.layers?.choose("👍")
    expect(s.intents().at(-1)).toMatchObject({ kind: "react", emoji: "👍" })
  })

  it("when the layers' code cannot load, the question is declined with a toast and a later one tries again", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    const deletes = () => s.intents().filter((intent) => intent.kind === "deleteMessages")
    let declined = 0
    s.actions.ask({ title: "Open link?", confirmLabel: "Open", run: () => {}, cancel: () => void declined++ })
    layers.fail()
    await microtasks()
    expect(declined).toBe(1)
    expect(s.toasts.at(-1)).toMatchObject({ title: "Couldn't open that", tone: "error" })
    run(s, own, "delete")
    layers.arrive()
    await microtasks()
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
    expect(deletes()).toHaveLength(0)
  })

  it("warming makes the layers before anyone asks; asking then opens in the same task", async () => {
    const layers = deferredLayers()
    const s = await setup(layers.factory)
    const warm = s.actions.loadLayers()
    layers.arrive()
    await warm
    expect(s.actions.layers.peek()).toBeDefined()
    run(s, own, "delete")
    expect(s.layers?.confirm.isOpen.peek()).toBe(true)
  })
})
