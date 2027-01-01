import { describe, expect, it } from "bun:test"
import {
  formatAuthContactConfirmedAlert,
  formatSignInAbuseAlert,
  formatOtpBudgetLowAlert,
  formatSignupCompletedAlert,
} from "./alerts"

describe("signup completion alerts", () => {
  it("includes the finalized profile, username, and available contacts", () => {
    const alert = formatSignupCompletedAlert({
      id: 1234,
      firstName: " Ada ",
      lastName: "Lovelace\nByron",
      username: "ada",
      email: "ada@example.com",
      phoneNumber: "+15555550123",
      pendingSetup: false,
    })

    expect(alert).toBe(
      [
        "Signup completed: [Ada Lovelace Byron @ada](https://admin.inline.chat/users/1234)",
        "name: Ada Lovelace Byron",
        "username: @ada",
        "email: ada@example.com",
        "phone: +15555550123",
        "client: unknown · ref: unknown",
      ].join("\n"),
    )
  })

  it("keeps missing optional profile fields explicit", () => {
    const alert = formatSignupCompletedAlert({
      id: 4321,
      firstName: null,
      lastName: null,
      username: null,
      email: null,
      phoneNumber: "+15555550456",
      pendingSetup: false,
    })

    expect(alert).toBe(
      [
        "Signup completed: [User 4321](https://admin.inline.chat/users/4321)",
        "name: not set",
        "username: not set",
        "phone: +15555550456",
        "client: unknown · ref: unknown",
      ].join("\n"),
    )
  })

  it("formats contact confirmation as a traceable auth checkpoint", () => {
    const alert = formatAuthContactConfirmedAlert({
      contact: { type: "email", value: "trace@example.com" },
      source: "/v1/verifyEmailCode",
      ip: "203.0.113.10",
      device: {
        clientType: "ios",
        clientVersion: "1.2.3",
        osVersion: "26.0",
        deviceName: "iPhone",
        deviceId: "device-123",
      },
    })

    expect(alert).toBe(
      [
        "Email confirmed: email trace@example.com",
        "flow: signup",
        "account: new",
        "profile: not created",
        "source: /v1/verifyEmailCode",
        "ip: 203.0.113.10",
        "client: ios, 1.2.3, os 26.0, device iPhone, deviceId device-123",
      ].join("\n"),
    )
  })

  it("identifies a completed existing account as a login flow", () => {
    const alert = formatAuthContactConfirmedAlert({
      contact: { type: "phone", value: "+15555550789" },
      user: {
        id: 9876,
        firstName: "Grace",
        lastName: "Hopper",
        username: "grace",
        email: null,
        phoneNumber: "+15555550789",
        pendingSetup: false,
      },
      source: "/v1/verifySmsCode",
    })

    expect(alert).toBe(
      [
        "Phone confirmed: [Grace Hopper @grace](https://admin.inline.chat/users/9876) with phone +15555550789",
        "flow: login",
        "account: existing",
        "profile: complete",
        "source: /v1/verifySmsCode",
        "ip: unknown",
        "client: unknown",
      ].join("\n"),
    )
  })
})

describe("sign-in abuse alerts", () => {
  it("names the contact, what was seen and the last address", () => {
    expect(formatSignInAbuseAlert({
      contact: { type: "phone", value: "+15555550123" },
      activity: "100 wrong codes in 24 hours",
    })).toBe("Possible sign-in abuse: phone +15555550123\n100 wrong codes in 24 hours\nlast ip: unknown")
  })

  it("says what happens when the shared limit runs out", () => {
    expect(formatOtpBudgetLowAlert({ channel: "email", used: 800, limit: 1_000 })).toBe(
      "Possible abuse, email sign-in codes running out: 800 of 1000 sent this hour\nAt 1000, nobody can get an email code until the hour is over.",
    )
  })
})
