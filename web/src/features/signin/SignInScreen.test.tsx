// @vitest-environment happy-dom
/** Signing in on the real screen, over the real flow and a scripted server: every step is reached by pressing and typing. */
import { AuthStore } from "@inline/auth/core"
import { createSignInApi, createSignInModel, systemClock, type SignInModel } from "@inline/auth/flows"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { button, field, hasButton, press, typeIn, watchConsole } from "../../app/test-view"
import { SignInScreen, type SignInScreenProps } from "./SignInScreen"

type Answer = { ok: true; result: unknown } | { ok: false; error: string }
const user = (extra: object = {}) => ({ id: "42", firstName: "Ada", pendingSetup: false, ...extra })
const signedIn = (extra: object = {}): Answer => ({ ok: true, result: { userId: "42", token: "t42", user: user(extra) } })
const codeSent = (extra: object = {}): Answer => ({ ok: true, result: { existingUser: true, needsInviteCode: false, challengeToken: "c1", ...extra } })
const refused = (error: string): Answer => ({ ok: false, error })

let mounted: Mounted | undefined
let model: SignInModel
let authStore: AuthStore
let requests: { path: string; body: Record<string, unknown> }[]
let answers: Record<string, Answer[]>
let watched: ReturnType<typeof watchConsole>

beforeEach(() => {
  watched = watchConsole()
  requests = []
  answers = {}
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  model.dispose()
  document.body.replaceChildren()
  watched.check()
})

const show = (props: Partial<SignInScreenProps> = {}) => {
  authStore = new AuthStore({ storage: { load: async () => ({ status: "ready", session: null }), save: async () => {}, clear: async () => {} } })
  const api = createSignInApi({
    fetch: async (url, init) => {
      const path = new URL(url).pathname
      requests.push({ path, body: JSON.parse(String(init.body)) })
      const answer = answers[path]?.shift()
      if (!answer) throw new Error(`No answer for ${path}`)
      return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 400, headers: { "content-type": "application/json" } })
    },
    apiBaseUrl: "https://api.test",
    device: { deviceId: "d", deviceName: "Chrome", clientVersion: "1", timeZone: "UTC" },
    clock: systemClock,
  })
  model = createSignInModel({ api, authStore, clock: systemClock })
  mounted = mount(() => <SignInScreen model={model} {...props} />)
}
const title = () => document.querySelector("h1")?.textContent
const said = () => document.querySelector('[role="status"]')?.textContent
const reach = (heading: string) =>
  vi.waitFor(() => {
    update(() => {})
    expect(title()).toBe(heading)
  })
const says = (text: string) =>
  vi.waitFor(() => {
    update(() => {})
    expect(said()).toContain(text)
  })
/** Return in a field. */
const submit = (name: string) => update(() => field(name).form!.requestSubmit())
const last = () => requests.at(-1)

describe("signing in", () => {
  it("with an email: the address, then its code, and the account is here", async () => {
    show()
    answers = { "/sendEmailCode": [codeSent()], "/verifyEmailCode": [signedIn()] }
    press("Continue with email")
    await reach("Continue with email")
    expect(document.activeElement).toBe(field("email"))
    typeIn(field("email"), "ada@example.com")
    submit("email")
    await reach("Check your email")
    expect(last()).toMatchObject({ path: "/sendEmailCode", body: { email: "ada@example.com" } })
    expect(document.activeElement).toBe(field("code"))
    typeIn(field("code"), "123 456")
    expect(field("code").value).toBe("123456")
    submit("code")
    await reach("You're signed in")
    expect(last()).toMatchObject({ path: "/verifyEmailCode", body: { email: "ada@example.com", code: "123456", challengeToken: "c1" } })
    expect(authStore.getState()).toMatchObject({ status: "authenticated", currentUserId: "42", token: "t42" })
  })

  it("with a phone number", async () => {
    show()
    answers = { "/sendSmsCode": [{ ok: true, result: { existingUser: true, needsInviteCode: false, phoneNumber: "+15550100", formattedPhoneNumber: "+1 555 0100" } }], "/verifySmsCode": [signedIn()] }
    press("Continue with phone")
    await reach("Continue with phone")
    typeIn(field("phone"), "+1 555 0100")
    press("Continue")
    await reach("Check your messages")
    expect(last()?.path).toBe("/sendSmsCode")
    typeIn(field("code"), "123456")
    submit("code")
    await reach("You're signed in")
    expect(last()?.path).toBe("/verifySmsCode")
  })

  it("sends the code itself once it has all its digits, when the length is known", async () => {
    show({ codeLength: 6 })
    answers = { "/sendEmailCode": [codeSent()], "/verifyEmailCode": [signedIn()] }
    press("Continue with email")
    typeIn(field("email"), "ada@example.com")
    submit("email")
    await reach("Check your email")
    typeIn(field("code"), "12345")
    expect(requests).toHaveLength(1)
    typeIn(field("code"), "123456")
    await reach("You're signed in")
  })

  it("says a wrong code was wrong, empties the field and takes the next one", async () => {
    show()
    answers = { "/sendEmailCode": [codeSent()], "/verifyEmailCode": [refused("EMAIL_CODE_INVALID"), signedIn()] }
    press("Continue with email")
    typeIn(field("email"), "ada@example.com")
    submit("email")
    await reach("Check your email")
    typeIn(field("code"), "000000")
    submit("code")
    await says("code")
    await vi.waitFor(() => expect(field("code").value).toBe(""))
    expect(title()).toBe("Check your email")
    typeIn(field("code"), "123456")
    expect(said()).toBe("")
    submit("code")
    await reach("You're signed in")
  })

  it("goes back a step, with the address still in its field", async () => {
    show()
    answers = { "/sendEmailCode": [codeSent()] }
    press("Continue with email")
    typeIn(field("email"), "ada@example.com")
    submit("email")
    await reach("Check your email")
    press("Back")
    await reach("Continue with email")
    expect(field("email").value).toBe("ada@example.com")
    press("Back")
    await reach("Welcome to Inline")
    expect(hasButton("Back")).toBe(false)
  })

  it("asks a new account for its invite code, then its name", async () => {
    show()
    answers = {
      "/sendEmailCode": [codeSent({ existingUser: false, needsInviteCode: true })],
      "/checkInviteCode": [{ ok: true, result: { valid: true } }],
      "/verifyEmailCode": [signedIn({ firstName: null, pendingSetup: true })],
      "/updateProfile": [{ ok: true, result: { user: user({ firstName: "Grace" }) } }],
    }
    press("Continue with email")
    typeIn(field("email"), "grace@example.com")
    submit("email")
    await reach("Enter your access invite code")
    typeIn(field("invite"), "abcd-1234")
    expect(field("invite").value).toBe("ABCD1234")
    submit("invite")
    await reach("Check your email")
    typeIn(field("code"), "123456")
    submit("code")
    await reach("Set up your profile")
    expect(last()?.body).toMatchObject({ code: "123456", inviteCode: "ABCD1234" })
    typeIn(field("firstName"), "Grace")
    typeIn(field("username"), "grace")
    submit("firstName")
    await reach("You're signed in")
    expect(last()?.body).toMatchObject({ firstName: "Grace", username: "grace" })
  })

  it("keeps Google and Apple off until the server takes them, and then goes where the flow says", () => {
    show()
    expect(button("Continue with Google").disabled).toBe(true)
    expect(button("Continue with Apple").disabled).toBe(true)
    mounted!.unmount()
    const went: string[] = []
    show({ enabledProviders: ["google"], navigate: (url) => void went.push(url) })
    const start = vi.spyOn(model, "startProvider").mockResolvedValue("https://api.test/google")
    press("Continue with Google")
    expect(start).toHaveBeenCalledWith("google")
    return vi.waitFor(() => expect(went).toEqual(["https://api.test/google"]))
  })
})
