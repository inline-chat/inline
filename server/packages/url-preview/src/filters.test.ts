import { describe, expect, it } from "bun:test"
import { filterPreviewUrl, isBlockedIp } from "./filters.js"

describe("preview IP filter", () => {
  it("blocks NAT64 addresses that can embed private IPv4", () => {
    expect(isBlockedIp("64:ff9b::a9fe:a9fe")).toBe(true)
    expect(isBlockedIp("64:ff9b::7f00:1")).toBe(true)
    expect(isBlockedIp("64:ff9b:1::a00:1")).toBe(true)
  })

  it("keeps public unicast addresses previewable", () => {
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false)
    expect(isBlockedIp("93.184.216.34")).toBe(false)
  })

  it("blocks cloud metadata addresses", () => {
    expect(isBlockedIp("169.254.169.254")).toBe(true)
    expect(isBlockedIp("100.100.100.200")).toBe(true)
  })
})

describe("preview URL filter", () => {
  it("allows only the scheme's own port", () => {
    expect(filterPreviewUrl(new URL("https://example.com/page"))).toEqual({ ok: true })
    expect(filterPreviewUrl(new URL("https://example.com:443/page"))).toEqual({ ok: true })
    expect(filterPreviewUrl(new URL("http://example.com:80/page"))).toEqual({ ok: true })

    for (const url of [
      "http://93.184.216.34:6379/",
      "http://example.com:2375/",
      "http://example.com:22/",
      "https://example.com:8443/page",
      "http://example.com:8080/page",
      "http://example.com:443/",
      "https://example.com:80/",
    ]) {
      expect(filterPreviewUrl(new URL(url))).toEqual({ ok: false, reason: "blocked_port" })
    }
  })

  it("blocks loopback written as a decimal, hex, octal or short IPv4 address", () => {
    for (const url of ["http://2130706433/", "http://0x7f000001/", "http://017700000001/", "http://127.1/", "http://0x7f.1/"]) {
      expect(new URL(url).hostname).toBe("127.0.0.1")
      expect(filterPreviewUrl(new URL(url))).toEqual({ ok: false, reason: "blocked_ip" })
    }
  })

  it("blocks metadata addresses and internal names", () => {
    expect(filterPreviewUrl(new URL("http://169.254.169.254/latest/meta-data/"))).toEqual({ ok: false, reason: "blocked_ip" })
    expect(filterPreviewUrl(new URL("http://100.100.100.200/latest/meta-data/"))).toEqual({ ok: false, reason: "blocked_ip" })
    expect(filterPreviewUrl(new URL("http://inline-api.internal/"))).toEqual({ ok: false, reason: "blocked_host" })
  })
})
