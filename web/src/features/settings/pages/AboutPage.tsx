/** About: the build, with Copy Diagnostics for a report, the update waiting (with Reload to Update), and the legal links. */

import type { Platform } from "@inline/platform"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createSignal, Show } from "solid-js"
import { APP_VERSION_LABEL } from "../../../core/build"
import { updateCopy } from "../format"
import { Note, Row, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"
import { PRIVACY_URL, TERMS_URL } from "../types"

export function AboutPage(props: { model: SettingsModel; platform: Platform; buildId: string; copyDiagnostics: () => Promise<boolean> }) {
  // View-only: what the last press of Copy Diagnostics did.
  const [copied, setCopied] = createSignal<boolean | undefined>(undefined)
  const update = () => updateCopy(props.platform.updater.state.get())
  // Links keep their address (copy, middle click) but open through the platform's checked capability.
  const openExternal = (event: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    event.preventDefault()
    props.platform.links.openExternal(event.currentTarget.href)
  }
  return (
      <Section>
        <Row
          model={props.model}
          item="version"
          description={
            <span dir="ltr" {...stylex.attrs(styles.build)}>
              {APP_VERSION_LABEL} ({props.buildId})
            </span>
          }
          control={(ids) => (
            <>
              <Note tone={copied() === false ? "warning" : "normal"} live>
                {copied() === undefined ? "" : copied() ? "Copied" : "Couldn't copy"}
              </Note>
              <Button aria-describedby={ids.titleId} onClick={() => void props.copyDiagnostics().then(setCopied, () => setCopied(false))}>
                Copy Diagnostics
              </Button>
            </>
          )}
        />
        <Row
          model={props.model}
          item="softwareUpdate"
          control={(ids) => (
            <>
              <Note live>{update().status}</Note>
              <Show when={update().canApply}>
                <Button variant="primary" aria-describedby={ids.titleId} onClick={() => props.platform.updater.apply()}>
                  Reload to Update
                </Button>
              </Show>
            </>
          )}
        />
        <Row
          model={props.model}
          item="legal"
          control={() => (
            <span {...stylex.attrs(styles.links)}>
              <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" onClick={openExternal} {...stylex.attrs(styles.link)}>
                Terms of Service
              </a>
              <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" onClick={openExternal} {...stylex.attrs(styles.link)}>
                Privacy Policy
              </a>
            </span>
          )}
        />
      </Section>
  )
}

const styles = stylex.create({
  build: {
    fontFamily: font.familyMono,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
    userSelect: "text",
  },
  links: { display: "flex", flexWrap: "wrap", gap: space.lg },
  link: {
    fontSize: font.sizeBody,
    color: color.link,
    textDecoration: { default: "none", ":hover": "underline" },
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
})
