import { describe, expect, it, vi } from "vitest"
import { answerToast as toastFor } from "./bot-answer"

const pressedAt = 1_000_000
const answerToast = (answer: Parameters<typeof toastFor>[0], open: (url: string) => void, isActive = () => true, after = 800) =>
  toastFor(answer, open, pressedAt, { isActive, now: () => pressedAt + after })

describe("a bot's answer", () => {
  it("shows its words", () => {
    expect(answerToast({ kind: "toast", text: "Stopping" }, vi.fn())).toEqual({ title: "Stopping", tone: "neutral" })
    expect(answerToast({ kind: "alert", title: "Limit", text: "Try at 3" }, vi.fn())).toMatchObject({ title: "Limit", description: "Try at 3" })
  })

  it("opens its page right after the press", () => {
    const open = vi.fn()
    expect(answerToast({ kind: "url", url: "https://example.com/login?code=1" }, open, () => true)).toBeUndefined()
    expect(open).toHaveBeenCalledWith("https://example.com/login?code=1")
  })

  it("asks for a click when the browser would not open it, and never shows the address", () => {
    const open = vi.fn()
    const toast = answerToast({ kind: "url", url: "https://example.com/login?code=1" }, open, () => false)!
    expect(open).not.toHaveBeenCalled()
    expect(JSON.stringify(toast)).not.toContain("example.com")
    toast.action!.onAction()
    expect(open).toHaveBeenCalledOnce()
  })

  it("waits for a click when the answer comes late, whatever was typed or pressed meanwhile", () => {
    const open = vi.fn()
    const toast = answerToast({ kind: "url", url: "https://example.com/login" }, open, () => true, 9_000)!
    expect(open).not.toHaveBeenCalled()
    expect(toast).toMatchObject({ title: "A page is ready.", action: { label: "Open" } })
  })

  it.each(["127.0.0.1:4100", "127.0.0.2", "localhost:3000", "agent.localhost", "[::1]:80"])("says that a page on the agent's own machine may not open here: %s", (host) => {
    const open = vi.fn()
    const answer = { kind: "url" as const, url: `http://${host}/x`, host: "Studio", unreachable: "Turn on Tailscale." }
    expect(answerToast(answer, open, () => true)).toMatchObject({ title: "This page opens on Studio.", description: "Turn on Tailscale." })
    expect(open).not.toHaveBeenCalled()
  })

  it("does not open what is not a web page", () => {
    const open = vi.fn()
    expect(answerToast({ kind: "url", url: "javascript:alert(1)" }, open, () => true)).toMatchObject({ tone: "error" })
    expect(open).not.toHaveBeenCalled()
  })
})
