import { afterEach, expect, it, vi } from "vitest"
import { fetchServerKey } from "./push-chunk"

afterEach(() => void vi.unstubAllGlobals())

it("gives up on a server that does not answer: turning notifications off waits for what runs", async () => {
  const limit = new AbortController()
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal)
  vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit = {}) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))))
  const asked = fetchServerKey()
  limit.abort()
  await expect(Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 100, "still waiting"))])).rejects.toThrow("aborted")
  expect(timeout).toHaveBeenCalledOnce()
  timeout.mockRestore()
})
