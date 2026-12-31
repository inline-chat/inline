import { describe, expect, it } from "vitest"
import { linkExpiresAt } from "./link-expiry"

describe("linkExpiresAt", () => {
  it("reads a storage link's and the server's own", () => {
    expect(linkExpiresAt("https://media.example/a.mp4?X-Amz-Date=20261224T100000Z&X-Amz-Expires=604800&X-Amz-Signature=x")).toBe(
      Date.UTC(2026, 11, 31, 10),
    )
    expect(linkExpiresAt("https://api.example/file?id=INP1&exp=1798711200&sig=x")).toBe(1_798_711_200_000)
  })

  it("does not know for any other", () => {
    for (const link of ["https://media.example/a.mp4", "https://media.example/a?X-Amz-Date=20261224T100000Z", "https://a.example/?exp=soon", "nothing"])
      expect(linkExpiresAt(link)).toBeUndefined()
  })
})
