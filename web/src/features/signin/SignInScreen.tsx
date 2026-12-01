/**
 * The sign-in screen: renders a `SignInModel` from `@inline/auth/flows`.
 *
 * Every step shares one frame (mark, title, body, fields, one message region,
 * actions) and a back control above it. All flow logic, pending state, errors
 * and the resend countdown come from the model's signals, read where they are
 * shown; this file only renders them and forwards input. See README.md.
 */

import {
  INVITE_CODE_LENGTH,
  type PendingAction,
  type ProviderName,
  type SignInError,
  type SignInMethod,
  type SignInModel,
} from "@inline/auth/flows"
import { attach } from "@inline/reactive/solid"
import { Button, Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js"
import { Field } from "./Field"
import { focusFieldAfterError, focusOnMount } from "./focus"
import { formatCountdown, isCodeComplete, normalizeCodeInput, normalizeInviteInput, prefillContact } from "./format"
import { BackIcon, ErrorIcon, InlineMark, SuccessIcon } from "./icons"
import {
  clearsCode,
  codeSubmitLabel,
  displayName,
  errorMessage,
  isFieldError,
  pendingLabel,
  providerLabel,
  resendLabel,
} from "./messages"

export type SignInScreenProps = {
  model: SignInModel
  /**
   * Providers whose buttons are active. Default none: the server's provider
   * route does not accept a web client yet, so Google and Apple render
   * disabled with a short reason.
   */
  enabledProviders?: readonly ProviderName[]
  /** Sends the tab to the provider's start URL. Defaults to `location.assign`. */
  navigate?: (url: string) => void
  /**
   * The expected code length, when known. With it, the code is sent as soon
   * as that many digits are typed or pasted. The model does not expose one yet.
   */
  codeLength?: number
}

type Message = { tone: "error" | "success"; text: string }

type StepProps = {
  model: SignInModel
  /** The ID of the step's message region, for `aria-describedby`. */
  messageId: string
}

type FormSubmitEvent = SubmitEvent & { currentTarget: HTMLFormElement }

const PROVIDERS: readonly ProviderName[] = ["google", "apple"]
const TERMS_URL = "https://inline.chat/legal/terms"
const PRIVACY_URL = "https://inline.chat/legal/privacy"

const assignLocation = (url: string) => {
  window.location.assign(url)
}

/** The sign-in screen. Fills its container; give it the full window. */
export function SignInScreen(props: SignInScreenProps) {
  const step = () => props.model.step.get()
  const messageId = createUniqueId()
  const enabledProviders = () => props.enabledProviders ?? []
  const navigate = (url: string) => (props.navigate ?? assignLocation)(url)
  return (
    <div {...stylex.attrs(styles.screen)}>
      <div {...stylex.attrs(styles.column)}>
        <BackBar model={props.model} />
        <div {...stylex.attrs(styles.mark)}>
          <InlineMark size={40} />
        </div>
        {/* Each step is made fresh when the step changes, so its field takes focus. */}
        <Switch>
          <Match when={step() === "welcome"}>
            <WelcomeStep model={props.model} messageId={messageId} enabledProviders={enabledProviders()} navigate={navigate} />
          </Match>
          <Match when={step() === "email"}>
            <EmailStep model={props.model} messageId={messageId} />
          </Match>
          <Match when={step() === "phone"}>
            <PhoneStep model={props.model} messageId={messageId} />
          </Match>
          <Match when={step() === "invite"}>
            <InviteStep model={props.model} messageId={messageId} />
          </Match>
          <Match when={step() === "code"}>
            <CodeStep model={props.model} messageId={messageId} codeLength={props.codeLength} />
          </Match>
          <Match when={step() === "provider"}>
            <ProviderStep model={props.model} messageId={messageId} enabledProviders={enabledProviders()} navigate={navigate} />
          </Match>
          <Match when={step() === "setup"}>
            <SetupStep model={props.model} messageId={messageId} />
          </Match>
          <Match when={step() === "done"}>
            <DoneStep model={props.model} messageId={messageId} />
          </Match>
        </Switch>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared frame

/**
 * The back control. Its row is always there, so steps do not move when it
 * appears. After sign-in the model's back signs out, so it says so.
 */
function BackBar(props: { model: SignInModel }) {
  const step = () => props.model.step.get()
  const pending = () => props.model.pending.get()
  const visible = () => props.model.canGoBack.get() && step() !== "done"
  const signsOut = () => step() === "setup"
  return (
    <div {...stylex.attrs(styles.backBar)}>
      <Show when={visible()}>
        <Button
          variant="plain"
          size="small"
          icon={signsOut() ? undefined : <BackIcon />}
          disabled={pending() === "signOut"}
          onClick={() => void props.model.back()}
        >
          {signsOut() ? (pending() === "signOut" ? "Signing out…" : "Sign out") : "Back"}
        </Button>
      </Show>
    </div>
  )
}

function StepFrame(props: {
  title: string
  body?: JSX.Element
  /** Focus the title when the step mounts (steps without a field). Read once. */
  focusTitle?: boolean
  icon?: JSX.Element
  messageId: string
  message: Message | null
  busy?: boolean
  /** With a handler the fields and actions are a form, so Enter submits. */
  onSubmit?: (event: FormSubmitEvent) => void
  children?: JSX.Element
  actions?: JSX.Element
  footer?: JSX.Element
}) {
  const titleId = createUniqueId()
  // Resolved once: they are tested and then shown, and a step may pass an empty `<Show>`.
  const body = children(() => props.body)
  const actions = children(() => props.actions)
  // Rendered in one of the two branches below, never both.
  const content = () => (
    <>
      {props.children}
      <MessageRegion id={props.messageId} message={props.message} />
      <Show when={actions()}>
        <div {...stylex.attrs(styles.actions)}>{actions()}</div>
      </Show>
    </>
  )
  return (
    <section aria-labelledby={titleId} {...stylex.attrs(styles.step)}>
      <header {...stylex.attrs(styles.header)}>
        {props.icon}
        <h1
          id={titleId}
          tabindex={props.focusTitle ? -1 : undefined}
          ref={props.focusTitle ? attach(focusOnMount) : undefined}
          {...stylex.attrs(styles.title)}
        >
          {props.title}
        </h1>
        <Show when={body()}>
          <p {...stylex.attrs(styles.body)}>{body()}</p>
        </Show>
      </header>
      <Show
        when={props.onSubmit !== undefined}
        fallback={
          <div aria-busy={props.busy ? "true" : undefined} {...stylex.attrs(styles.content)}>
            {content()}
          </div>
        }
      >
        <form
          novalidate
          aria-labelledby={titleId}
          aria-busy={props.busy ? "true" : undefined}
          onSubmit={(event) => props.onSubmit?.(event)}
          {...stylex.attrs(styles.content)}
        >
          {content()}
        </form>
      </Show>
      {props.footer}
    </section>
  )
}

/**
 * The one place a step's error or notice appears. Always rendered, so screen
 * readers announce what is put into it (politely), and it reserves a line so
 * an error does not push the actions down.
 */
function MessageRegion(props: { id: string; message: Message | null }) {
  return (
    <p
      id={props.id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      {...stylex.attrs(styles.message, props.message?.tone === "error" ? styles.messageError : styles.messageSuccess)}
    >
      <Show when={props.message}>
        {(message) => (
          <>
            <span {...sx(styles.messageIcon, message().tone === "error" ? styles.iconError : styles.iconSuccess)}>
              <Show when={message().tone === "error"} fallback={<SuccessIcon />}>
                <ErrorIcon />
              </Show>
            </span>
            <span>{message().text}</span>
          </>
        )}
      </Show>
    </p>
  )
}

/**
 * The step's submit button. While a request runs it is disabled and shows a
 * spinner over its label, which keeps its width, so nothing moves.
 */
function SubmitButton(props: { label: string; pending: PendingAction | null; busyFor: readonly PendingAction[] }) {
  const busy = () => props.pending !== null && props.busyFor.includes(props.pending)
  return (
    <Button
      type="submit"
      variant="primary"
      size="large"
      disabled={props.pending !== null}
      style={[styles.wide, styles.submit, busy() && styles.busyButton]}
    >
      <span {...sx(busy() && styles.hiddenLabel)}>{props.label}</span>
      <Show when={busy() ? props.pending : null}>
        {(pending) => (
          <span {...stylex.attrs(styles.spinnerSlot)}>
            <Progress variant="spinner" label={pendingLabel(pending())} />
          </span>
        )}
      </Show>
    </Button>
  )
}

/**
 * A contact or name inside a sentence, isolated so the surrounding text's
 * direction does not reorder it. Emails and phone numbers are left to right;
 * a name picks its own direction.
 */
function Contact(props: { value: string; dir?: "ltr" | "auto" }) {
  return (
    <bdi dir={props.dir ?? "auto"} {...stylex.attrs(styles.contact)}>
      {props.value}
    </bdi>
  )
}

const errorOf = (error: SignInError | null, method: SignInMethod | null): Message | null =>
  error ? { tone: "error", text: errorMessage(error, method) } : null

// ---------------------------------------------------------------------------
// Steps

function WelcomeStep(props: StepProps & { enabledProviders: readonly ProviderName[]; navigate: (url: string) => void }) {
  const pending = () => props.model.pending.get()
  const reasonId = createUniqueId()
  const anyDisabled = () => PROVIDERS.some((provider) => !props.enabledProviders.includes(provider))
  const start = async (provider: ProviderName) => {
    const url = await props.model.startProvider(provider)
    if (url) props.navigate(url)
  }
  return (
    <StepFrame
      title="Welcome to Inline"
      body="Sign in or create an account to continue."
      focusTitle
      messageId={props.messageId}
      message={errorOf(props.model.error.get(), props.model.method.get())}
      busy={pending() !== null}
      actions={
        <>
          <Button
            variant="primary"
            size="large"
            style={styles.wide}
            disabled={pending() !== null}
            onClick={() => props.model.chooseEmail()}
          >
            Continue with email
          </Button>
          <Button
            variant="secondary"
            size="large"
            style={styles.wide}
            disabled={pending() !== null}
            onClick={() => props.model.choosePhone()}
          >
            Continue with phone
          </Button>
          <div role="separator" {...stylex.attrs(styles.divider)} />
          <For each={PROVIDERS}>
            {(provider) => (
              <Button
                variant="secondary"
                size="large"
                style={styles.wide}
                disabled={!props.enabledProviders.includes(provider) || pending() !== null}
                aria-describedby={props.enabledProviders.includes(provider) ? undefined : reasonId}
                onClick={() => void start(provider)}
              >
                Continue with {providerLabel(provider)}
              </Button>
            )}
          </For>
          <Show when={anyDisabled()}>
            <p id={reasonId} {...stylex.attrs(styles.note)}>
              Google and Apple sign-in aren't available on the web yet.
            </p>
          </Show>
        </>
      }
      footer={
        <p {...stylex.attrs(styles.footer)}>
          By continuing, you agree to the{" "}
          <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" {...stylex.attrs(styles.link)}>
            Terms of Service
          </a>{" "}
          and{" "}
          <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" {...stylex.attrs(styles.link)}>
            Privacy Policy
          </a>
          .
        </p>
      }
    />
  )
}

function EmailStep(props: StepProps) {
  const pending = () => props.model.pending.get()
  const error = () => props.model.error.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const form = event.currentTarget
    const value = fieldValue(form, "email")
    await props.model.submitEmail(value)
    if (props.model.error.peek() && props.model.step.peek() === "email") focusFieldAfterError(form, { select: true })
  }
  return (
    <StepFrame
      title="Continue with email"
      body="We'll send a code to confirm it's you."
      messageId={props.messageId}
      message={errorOf(error(), props.model.method.get())}
      busy={pending() !== null}
      onSubmit={(event) => void submit(event)}
      actions={<SubmitButton label="Continue" pending={pending()} busyFor={["sendCode"]} />}
    >
      <Field
        ref={attach(focusOnMount)}
        label="Email"
        name="email"
        type="email"
        inputmode="email"
        autocomplete="email"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        enterkeyhint="go"
        defaultValue={prefillContact("email", props.model.contact.get())}
        readonly={pending() !== null}
        invalid={error() !== null && isFieldError(error()!)}
        messageId={props.messageId}
        onInput={() => {
          if (props.model.error.peek()) props.model.clearError()
        }}
      />
    </StepFrame>
  )
}

function PhoneStep(props: StepProps) {
  const pending = () => props.model.pending.get()
  const error = () => props.model.error.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const form = event.currentTarget
    await props.model.submitPhone(fieldValue(form, "phone"))
    if (props.model.error.peek() && props.model.step.peek() === "phone") focusFieldAfterError(form, { select: true })
  }
  return (
    <StepFrame
      title="Continue with phone"
      body="We'll text you a code to confirm it's you."
      messageId={props.messageId}
      message={errorOf(error(), props.model.method.get())}
      busy={pending() !== null}
      onSubmit={(event) => void submit(event)}
      actions={<SubmitButton label="Continue" pending={pending()} busyFor={["sendCode"]} />}
    >
      <Field
        ref={attach(focusOnMount)}
        label="Phone number"
        hint="Start with the country code, for example +1 for the US."
        name="phone"
        type="tel"
        inputmode="tel"
        autocomplete="tel"
        dir="ltr"
        enterkeyhint="go"
        defaultValue={prefillContact("phone", props.model.contact.get())}
        readonly={pending() !== null}
        invalid={error() !== null && isFieldError(error()!)}
        messageId={props.messageId}
        onInput={() => {
          if (props.model.error.peek()) props.model.clearError()
        }}
      />
    </StepFrame>
  )
}

function InviteStep(props: StepProps) {
  const pending = () => props.model.pending.get()
  const error = () => props.model.error.get()
  const method = () => props.model.method.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const form = event.currentTarget
    await props.model.submitInvite(fieldValue(form, "invite"))
    if (props.model.error.peek() && props.model.step.peek() === "invite") focusFieldAfterError(form, { select: true })
  }
  const sentTo = () => (method() === "phone" ? "phone" : "email")
  return (
    <StepFrame
      title="Enter your access invite code"
      body={`Inline needs an invite code to create an account. It's separate from the verification code sent to your ${sentTo()}.`}
      messageId={props.messageId}
      message={errorOf(error(), method())}
      busy={pending() !== null}
      onSubmit={(event) => void submit(event)}
      actions={<SubmitButton label="Continue" pending={pending()} busyFor={["checkInvite", "verifyCode"]} />}
    >
      <Field
        ref={attach(focusOnMount)}
        label="Access invite code"
        hint={`${INVITE_CODE_LENGTH} letters and numbers`}
        name="invite"
        autocomplete="off"
        autocapitalize="characters"
        autocorrect="off"
        spellcheck="false"
        dir="ltr"
        enterkeyhint="go"
        defaultValue={props.model.inviteCode.get() ?? ""}
        readonly={pending() !== null}
        invalid={error() !== null && isFieldError(error()!)}
        messageId={props.messageId}
        onInput={(event) => {
          const input = event.currentTarget
          const next = normalizeInviteInput(input.value, INVITE_CODE_LENGTH)
          if (next !== input.value) input.value = next
          if (props.model.error.peek()) props.model.clearError()
        }}
      />
    </StepFrame>
  )
}

function CodeStep(props: StepProps & { codeLength: number | undefined }) {
  const pending = () => props.model.pending.get()
  const error = () => props.model.error.get()
  const method = () => props.model.method.get()
  const contact = () => props.model.contact.get()
  const resendSeconds = () => props.model.resendSeconds.get()
  // View-local: "a new code was sent" after a resend that succeeded.
  const [resent, setResent] = createSignal(false)

  const verify = async (form: HTMLFormElement, code: string) => {
    setResent(false)
    await props.model.submitCode(code)
    const failed = props.model.error.peek()
    if (!failed || props.model.step.peek() !== "code") return
    // A wrong or expired code is not shown back to the user.
    const input = form.elements.namedItem("code")
    if (clearsCode(failed) && input instanceof HTMLInputElement) input.value = ""
    focusFieldAfterError(form, { select: true })
  }

  const resend = async (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    const form = event.currentTarget.form
    setResent(false)
    await props.model.resendCode()
    if (props.model.step.peek() !== "code") return
    if (!props.model.error.peek()) {
      setResent(true)
      const input = form?.elements.namedItem("code")
      if (input instanceof HTMLInputElement) input.value = ""
    }
    focusFieldAfterError(form ?? null)
  }

  const message = (): Message | null => {
    const failed = error()
    if (failed) return errorOf(failed, method())
    if (!resent()) return null
    const sentTo = contact()
    return { tone: "success", text: sentTo ? `We sent a new code to ${sentTo}.` : "We sent a new code." }
  }

  return (
    <StepFrame
      title={method() === "phone" ? "Check your messages" : "Check your email"}
      body={
        <Show when={contact()} fallback="Enter the code we sent you.">
          {(sentTo) => (
            <>
              Enter the code we sent to <Contact value={sentTo()} dir="ltr" />.
            </>
          )}
        </Show>
      }
      messageId={props.messageId}
      message={message()}
      busy={pending() !== null}
      onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        void verify(form, fieldValue(form, "code"))
      }}
      actions={
        <>
          <SubmitButton label={codeSubmitLabel(props.model.existingUser.get())} pending={pending()} busyFor={["verifyCode"]} />
          <Button
            variant="plain"
            style={[styles.wide, styles.tabular]}
            disabled={!props.model.canResend.get()}
            onClick={(event) => void resend(event)}
          >
            {resendLabel(resendSeconds(), pending() === "resendCode", formatCountdown(resendSeconds()))}
          </Button>
        </>
      }
    >
      <Field
        ref={attach(focusOnMount)}
        label="Code"
        name="code"
        variant="code"
        inputmode="numeric"
        autocomplete="one-time-code"
        autocorrect="off"
        spellcheck="false"
        dir="ltr"
        enterkeyhint="done"
        defaultValue=""
        readonly={pending() !== null}
        invalid={error() !== null && isFieldError(error()!)}
        messageId={props.messageId}
        onInput={(event) => {
          const input = event.currentTarget
          const next = normalizeCodeInput(input.value, props.codeLength)
          if (next !== input.value) input.value = next
          if (props.model.error.peek()) props.model.clearError()
          if (resent()) setResent(false)
          if (isCodeComplete(next, props.codeLength) && props.model.pending.peek() === null && input.form) {
            void verify(input.form, next)
          }
        }}
      />
    </StepFrame>
  )
}

function ProviderStep(props: StepProps & { enabledProviders: readonly ProviderName[]; navigate: (url: string) => void }) {
  const pending = () => props.model.pending.get()
  const method = () => props.model.method.get()
  const provider = () => {
    const current = method()
    return current === "google" || current === "apple" ? current : null
  }
  const name = () => {
    const current = provider()
    return current ? providerLabel(current) : null
  }
  const canRetry = () => {
    const current = provider()
    return current !== null && props.enabledProviders.includes(current)
  }
  const retry = async () => {
    const current = provider()
    if (!current) return
    const url = await props.model.startProvider(current)
    if (url) props.navigate(url)
  }

  return (
    <Show
      when={props.model.error.get()}
      fallback={
        <StepFrame
          title={pending() === "providerRedeem" ? "Finishing sign-in" : name() ? `Continue with ${name()}` : "Continue in your browser"}
          body={
            <span {...stylex.attrs(styles.inlineProgress)}>
              <Progress variant="spinner" label={pending() ? pendingLabel(pending()!) : "Waiting for sign-in"} />
              {pending() === "providerRedeem"
                ? "Checking your account…"
                : name()
                  ? `Opening ${name()} sign-in…`
                  : "Waiting for sign-in…"}
            </span>
          }
          focusTitle
          busy
          messageId={props.messageId}
          message={null}
        />
      }
    >
      {(error) => (
        <StepFrame
          title="Sign-in didn't finish"
          body={name() ? `Nothing was changed. You can try ${name()} again or go back.` : "Nothing was changed. Go back to try again."}
          focusTitle
          messageId={props.messageId}
          message={{ tone: "error", text: errorMessage(error(), method()) }}
          actions={
            <Show when={canRetry()}>
              <Button variant="primary" size="large" style={styles.wide} onClick={() => void retry()}>
                Try {name()} again
              </Button>
            </Show>
          }
        />
      )}
    </Show>
  )
}

function SetupStep(props: StepProps) {
  const pending = () => props.model.pending.get()
  const error = () => props.model.error.get()
  const user = () => props.model.user.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const form = event.currentTarget
    await props.model.submitProfile({
      firstName: fieldValue(form, "firstName"),
      lastName: fieldValue(form, "lastName"),
      username: fieldValue(form, "username"),
    })
    if (props.model.error.peek() && props.model.step.peek() === "setup") {
      const kind = props.model.error.peek()?.kind
      const target = form.elements.namedItem(kind === "nameInvalid" ? "firstName" : "username")
      if (target instanceof HTMLInputElement) {
        target.focus()
        target.select()
      }
    }
  }
  const nameError = () => error()?.kind === "nameInvalid"
  const usernameError = () => error()?.kind === "usernameInvalid" || error()?.kind === "usernameTaken"
  return (
    <StepFrame
      title="Set up your profile"
      body="This is how people see you in Inline."
      messageId={props.messageId}
      message={errorOf(error(), props.model.method.get())}
      busy={pending() !== null}
      onSubmit={(event) => void submit(event)}
      actions={<SubmitButton label="Continue" pending={pending()} busyFor={["saveProfile"]} />}
    >
      <Field
        ref={attach(focusOnMount)}
        label="First name"
        name="firstName"
        autocomplete="given-name"
        enterkeyhint="next"
        maxlength={64}
        defaultValue={user()?.firstName ?? ""}
        readonly={pending() !== null}
        invalid={nameError()}
        messageId={props.messageId}
        onInput={() => {
          if (props.model.error.peek()) props.model.clearError()
        }}
      />
      <Field
        label="Last name (optional)"
        name="lastName"
        autocomplete="family-name"
        enterkeyhint="next"
        maxlength={64}
        defaultValue={user()?.lastName ?? ""}
        readonly={pending() !== null}
        invalid={false}
        messageId={props.messageId}
      />
      <Field
        label="Username (optional)"
        hint="People can find and mention you with it."
        name="username"
        autocomplete="username"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        dir="ltr"
        enterkeyhint="go"
        maxlength={64}
        defaultValue={user()?.username ?? ""}
        readonly={pending() !== null}
        invalid={usernameError()}
        messageId={props.messageId}
        onInput={() => {
          if (props.model.error.peek()) props.model.clearError()
        }}
      />
    </StepFrame>
  )
}

function DoneStep(props: StepProps) {
  const name = () => displayName(props.model.user.get(), props.model.contact.get())
  return (
    <StepFrame
      icon={
        <span {...stylex.attrs(styles.doneIcon)}>
          <SuccessIcon size={28} />
        </span>
      }
      title="You're signed in"
      body={
        <Show when={name()} fallback="Welcome to Inline.">
          {(name) => (
            <>
              Welcome, <Contact value={name()} />.
            </>
          )}
        </Show>
      }
      focusTitle
      messageId={props.messageId}
      message={null}
    />
  )
}

/** Reads a named field's current text from the form (the fields are uncontrolled). */
const fieldValue = (form: HTMLFormElement, name: string): string => {
  const field = form.elements.namedItem(name)
  return field instanceof HTMLInputElement ? field.value : ""
}

// ---------------------------------------------------------------------------
// Styles

const styles = stylex.create({
  screen: {
    boxSizing: "border-box",
    minBlockSize: "100%",
    display: "grid",
    placeItems: "center",
    paddingBlock: space.huge,
    paddingInline: space.xl,
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  column: {
    display: "flex",
    flexDirection: "column",
    gap: space.lg,
    inlineSize: "100%",
    maxInlineSize: "360px",
    minWidth: 0,
  },
  backBar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-start",
    // The control's height is reserved even when it is hidden.
    minBlockSize: size.controlSmall,
    marginInlineStart: `calc(-1 * ${space.md})`,
  },
  mark: { display: "flex", justifyContent: "center", color: color.label },
  step: { display: "flex", flexDirection: "column", gap: space.xxl, minWidth: 0 },
  header: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.sm,
    textAlign: "center",
  },
  title: {
    margin: 0,
    fontSize: font.sizeTitle1,
    fontWeight: font.weightSemibold,
    lineHeight: font.lineHeightTight,
    outline: "none",
    overflowWrap: "anywhere",
  },
  body: {
    margin: 0,
    fontSize: font.sizeTitle3,
    color: color.secondaryLabel,
    overflowWrap: "anywhere",
  },
  content: { display: "flex", flexDirection: "column", gap: space.lg, minWidth: 0 },
  actions: { display: "flex", flexDirection: "column", gap: space.md },
  wide: { inlineSize: "100%" },
  tabular: { fontVariantNumeric: "tabular-nums" },
  submit: { position: "relative" },
  busyButton: { opacity: 1 },
  hiddenLabel: { visibility: "hidden" },
  spinnerSlot: {
    position: "absolute",
    inset: 0,
    display: "grid",
    placeItems: "center",
  },
  message: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.sm,
    margin: 0,
    // One line is always reserved, so a one-line error moves nothing.
    minBlockSize: "1lh",
    fontSize: font.sizeBody,
    overflowWrap: "anywhere",
  },
  messageError: { color: color.red },
  messageSuccess: { color: color.label },
  messageIcon: { display: "flex", paddingBlockStart: "1px" },
  iconError: { color: color.red },
  iconSuccess: { color: color.green },
  divider: {
    blockSize: "1px",
    marginBlock: space.xs,
    backgroundColor: color.separator,
  },
  note: {
    margin: 0,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    textAlign: "center",
  },
  footer: {
    margin: 0,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    textAlign: "center",
  },
  link: {
    color: color.link,
    textDecoration: { default: "none", ":hover": "underline" },
  },
  contact: { color: color.label, fontWeight: font.weightMedium },
  inlineProgress: { display: "inline-flex", alignItems: "center", gap: space.sm },
  doneIcon: { display: "flex", color: color.green },
})
