import { describe, expect, it } from "bun:test"
import { isInviteCodesRequired } from "@in/server/env"
import { AdminServerConfigKey, AdminServerConfigValue } from "@in/server/controllers/adminSchemas.effect"
import { resolveServerConfigValue, SERVER_CONFIG_KEYS } from "./index"

describe("server configuration precedence", () => {
  it("uses server, environment, database, legacy, then default order", () => {
    expect(resolveServerConfigValue("email.default_provider", {
      serverOverride: "ses",
      environmentOverride: "resend",
      databaseValue: "ses",
      legacyEnvironmentValue: "resend",
    })).toEqual({ value: "ses", source: "server_override" })

    expect(resolveServerConfigValue("email.default_provider", {
      environmentOverride: "ses",
      databaseValue: "resend",
      legacyEnvironmentValue: "resend",
    })).toEqual({ value: "ses", source: "environment" })

    expect(resolveServerConfigValue("email.default_provider", {
      databaseValue: "ses",
      legacyEnvironmentValue: "resend",
    })).toEqual({ value: "ses", source: "database" })

    expect(resolveServerConfigValue("email.default_provider", {
      legacyEnvironmentValue: "ses",
    })).toEqual({ value: "ses", source: "legacy_environment" })

    expect(resolveServerConfigValue("email.default_provider", {})).toEqual({
      value: "resend",
      source: "default",
    })

    expect(resolveServerConfigValue("auth.signup_mode", {})).toEqual({
      value: "open",
      source: "default",
    })

    expect(resolveServerConfigValue("auth.phone_code_mode", {})).toEqual({
      value: "prelude",
      source: "default",
    })

    expect(resolveServerConfigValue("auth.session_upgrade_mode", {})).toEqual({
      value: "native",
      source: "default",
    })
    expect(resolveServerConfigValue("auth.session_upgrade_mode", {
      environmentOverride: "disabled",
    })).toEqual({ value: "disabled", source: "environment" })

    expect(resolveServerConfigValue("realtime.upgraded_session_transport", {})).toEqual({
      value: "v3",
      source: "default",
    })
    expect(resolveServerConfigValue("realtime.upgraded_session_transport", {
      environmentOverride: "v2",
    })).toEqual({ value: "v2", source: "environment" })
    expect(resolveServerConfigValue("realtime.upgraded_session_transport", {
      environmentOverride: "legacy",
    })).toEqual({ value: "v3", source: "default" })

    expect(resolveServerConfigValue("auth.phone_code_mode", {
      environmentOverride: "custom",
      databaseValue: "prelude",
    })).toEqual({ value: "custom", source: "environment" })
  })

  it("ignores malformed higher-precedence values", () => {
    expect(resolveServerConfigValue("auth.signup_mode", {
      serverOverride: "maybe",
      environmentOverride: 42,
      databaseValue: "disabled",
      legacyEnvironmentValue: "open",
    })).toEqual({ value: "disabled", source: "database" })

    expect(resolveServerConfigValue("auth.signup_mode", {
      serverOverride: "maybe",
      environmentOverride: "closed",
      legacyEnvironmentValue: "typo",
    })).toEqual({ value: "open", source: "default" })

    expect(resolveServerConfigValue("auth.phone_code_mode", {
      environmentOverride: "enabled",
      databaseValue: "prelude",
    })).toEqual({ value: "prelude", source: "database" })
  })

  it("keeps the deprecated legacy helper opt-in instead of restrictive by default", () => {
    const priorLegacyMode = process.env["INVITE_CODES_REQUIRED"]
    try {
      delete process.env["INVITE_CODES_REQUIRED"]
      expect(isInviteCodesRequired()).toBe(false)

      process.env["INVITE_CODES_REQUIRED"] = "typo"
      expect(isInviteCodesRequired()).toBe(false)

      process.env["INVITE_CODES_REQUIRED"] = "true"
      expect(isInviteCodesRequired()).toBe(true)

      process.env["INVITE_CODES_REQUIRED"] = "1"
      expect(isInviteCodesRequired()).toBe(true)
    } finally {
      if (priorLegacyMode === undefined) delete process.env["INVITE_CODES_REQUIRED"]
      else process.env["INVITE_CODES_REQUIRED"] = priorLegacyMode
    }
  })
})

describe("the admin settings page", () => {
  it("knows every setting, or none of them load", () => {
    expect([...AdminServerConfigKey.literals].sort()).toEqual([...SERVER_CONFIG_KEYS].sort())
    expect(AdminServerConfigValue.literals).toContain(resolveServerConfigValue("gifs.klipy", {}).value)
    expect(resolveServerConfigValue("gifs.klipy", {})).toEqual({ value: "off", source: "default" })
  })
})
