/**
 * Sign-in lab: `SignInScreen` over a real sign-in model whose `fetch` is a
 * scripted server (lab-server.ts). The strip chooses the server's next answer
 * and the appearance; the panel prints the model's state, which is also on
 * `globalThis.__signinLab` as plain data.
 *
 * Query parameters set the starting state for screenshots:
 *   lab-signin.html?theme=dark&dir=rtl&width=320
 */

import { createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { For, Show } from "solid-js"
import { SignInScreen } from "../../features/signin"
import { LAB_ANSWER_LABELS, LAB_ANSWERS, type LabAnswer } from "./lab-server"
import {
  applyDir,
  applyTheme,
  exposeLab,
  SignInLab,
  type LabDir,
  type LabTheme,
  type LabWidth,
} from "./lab-session"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const lab = new SignInLab()
exposeLab(lab)

const params = new URLSearchParams(location.search)
const initialTheme: LabTheme =
  params.get("theme") === "dark" ? "dark" : params.get("theme") === "light" ? "light" : "system"
const initialDir: LabDir = params.get("dir") === "rtl" ? "rtl" : "ltr"
lab.theme.set(initialTheme)
lab.dir.set(initialDir)
lab.width.set(params.get("width") === "320" ? "320" : "auto")
applyTheme(initialTheme)
applyDir(initialDir)

function Lab() {
  return (
    <div {...stylex.attrs(styles.page)}>
      <ControlStrip />
      {/* A new generation (Reset) builds a fresh model: remount what owns it. */}
      <Show when={String(lab.generation.get())} keyed>
        {(generation) => <Stage generation={generation} />}
      </Show>
    </div>
  )
}

/** The screen and the state panel over one model, owned here and disposed on Reset. */
function Stage(props: { generation: string }) {
  const model = createModel(() => lab.createModel())
  return (
    <main data-lab-generation={props.generation} {...stylex.attrs(styles.main)}>
      <div {...sx(styles.stage, lab.width.get() === "320" && styles.stageNarrow)}>
        <SignInScreen
          model={model}
          enabledProviders={lab.providersEnabled.get() ? ["google", "apple"] : []}
          navigate={lab.navigate}
          codeLength={lab.autoSubmitLength.get() ?? undefined}
        />
      </div>
      <StatePanel model={model} />
    </main>
  )
}

function ControlStrip() {
  return (
    <header {...stylex.attrs(styles.strip)}>
      <h1 {...stylex.attrs(styles.title)}>Sign-in lab</h1>
      <Segmented<LabAnswer>
        label="Next answer"
        value={lab.server.next.get()}
        options={LAB_ANSWERS}
        labels={LAB_ANSWER_LABELS}
        onChange={(answer) => lab.setNext(answer)}
      />
      <label {...stylex.attrs(styles.check)}>
        <input
          type="checkbox"
          checked={lab.server.newAccount.get()}
          onChange={(event) => lab.server.newAccount.set(event.currentTarget.checked)}
        />
        New account (needs setup)
      </label>
      <label {...stylex.attrs(styles.check)}>
        <input
          type="checkbox"
          checked={lab.autoSubmitLength.get() !== null}
          onChange={(event) => lab.autoSubmitLength.set(event.currentTarget.checked ? 6 : null)}
        />
        Send code at 6 digits
      </label>
      <label {...stylex.attrs(styles.check)}>
        <input
          type="checkbox"
          checked={lab.providersEnabled.get()}
          onChange={(event) => lab.providersEnabled.set(event.currentTarget.checked)}
        />
        Enable Google and Apple
      </label>
      <fieldset {...stylex.attrs(styles.group)}>
        <legend {...stylex.attrs(styles.legend)}>Provider return</legend>
        <button type="button" onClick={() => void lab.returnFromProvider("ticket")}>
          With ticket
        </button>
        <button type="button" onClick={() => void lab.returnFromProvider("cancelled")}>
          Cancelled
        </button>
        <button type="button" onClick={() => void lab.returnFromProvider("mismatch")}>
          Other tab
        </button>
      </fieldset>
      <Segmented<LabTheme>
        label="Appearance"
        value={lab.theme.get()}
        options={["system", "light", "dark"]}
        onChange={(value) => {
          applyTheme(value)
          lab.theme.set(value)
        }}
      />
      <Segmented<LabDir>
        label="Direction"
        value={lab.dir.get()}
        options={["ltr", "rtl"]}
        onChange={(value) => {
          applyDir(value)
          lab.dir.set(value)
        }}
      />
      <Segmented<LabWidth> label="Width" value={lab.width.get()} options={["auto", "320"]} onChange={(value) => lab.width.set(value)} />
      <button type="button" onClick={() => lab.reset()}>
        Reset
      </button>
    </header>
  )
}

/** The model's state as text. Reads every signal inside the JSX expression, so any change rewrites it. */
function StatePanel(props: { model: ReturnType<SignInLab["createModel"]> }) {
  const state = () => {
    const model = props.model
    return {
      step: model.step.get(),
      method: model.method.get(),
      pending: model.pending.get(),
      error: model.error.get(),
      contact: model.contact.get(),
      existingUser: model.existingUser.get(),
      inviteCode: model.inviteCode.get(),
      resendSeconds: model.resendSeconds.get(),
      canResend: model.canResend.get(),
      canGoBack: model.canGoBack.get(),
      signedInUserId: model.signedInUserId.get(),
      user: model.user.get(),
    }
  }
  const server = () => ({
    next: lab.server.next.get(),
    newAccount: lab.server.newAccount.get(),
    lastNavigation: lab.lastNavigation.get(),
    requests: lab.server.requests.get().map((request) => `${request.route} → ${request.answer}`),
  })
  return (
    <section aria-labelledby="lab-state-title" {...stylex.attrs(styles.panel)}>
      <h2 id="lab-state-title" {...stylex.attrs(styles.panelTitle)}>
        Model state
      </h2>
      <pre data-testid="signin-lab-state" {...stylex.attrs(styles.pre)}>
        {JSON.stringify(state(), null, 2)}
      </pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Server</h2>
      <pre data-testid="signin-lab-server" {...stylex.attrs(styles.pre)}>
        {JSON.stringify(server(), null, 2)}
      </pre>
    </section>
  )
}

/** The lab's own switcher: plain radio buttons, so it does not depend on the screen it tests. */
function Segmented<T extends string>(props: {
  label: string
  value: T
  options: readonly T[]
  labels?: Partial<Record<T, string>>
  onChange: (value: T) => void
}) {
  return (
    <fieldset {...stylex.attrs(styles.group)}>
      <legend {...stylex.attrs(styles.legend)}>{props.label}</legend>
      <For each={props.options}>
        {(option) => (
          <label {...stylex.attrs(styles.check)}>
            <input
              type="radio"
              name={props.label}
              value={option}
              checked={props.value === option}
              onChange={() => props.onChange(option)}
            />
            {props.labels?.[option] ?? option}
          </label>
        )}
      </For>
    </fieldset>
  )
}

const styles = stylex.create({
  page: {
    position: "fixed",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    overflow: "auto",
    backgroundColor: color.sidebarBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  strip: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: color.sidebarBackground,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
  },
  title: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  group: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
    margin: 0,
    paddingBlock: space.xxs,
    paddingInline: space.md,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.control,
  },
  legend: { float: "inline-start", marginInlineEnd: space.md, color: color.secondaryLabel },
  check: { display: "inline-flex", alignItems: "center", gap: space.xxs },
  main: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-start",
    gap: space.xl,
    padding: space.xl,
  },
  stage: {
    display: "grid",
    flexGrow: 1,
    flexBasis: "420px",
    minBlockSize: "640px",
    overflow: "hidden",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.content,
  },
  stageNarrow: { flexGrow: 0, flexBasis: "320px", inlineSize: "320px" },
  panel: {
    flexGrow: 1,
    flexBasis: "280px",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
  },
  panelTitle: { margin: 0, fontSize: font.sizeHeadline, fontWeight: font.weightSemibold },
  pre: {
    margin: 0,
    padding: space.md,
    overflow: "auto",
    fontFamily: font.familyMono,
    fontSize: font.sizeCallout,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.control,
  },
})

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root")

render(() => <Lab />, root)
