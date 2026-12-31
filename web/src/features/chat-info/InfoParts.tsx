/** What the pages about a chat, a space and a person are made of: the column, the header, a person's card, a member's tag. */

import { sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { PersonParts } from "./person-parts"
import { rows } from "./rows"

export function InfoPage(props: { label: string; children: JSX.Element }) {
  return (
    <section aria-label={props.label} {...stylex.attrs(styles.page)}>
      {props.children}
    </section>
  )
}

/**
 * An 88 px picture, the name and a quiet line. `subtitle`: "" keeps the line's
 * room for what is on its way; without one there is no line. `children`: more under it.
 */
export function InfoHeader(props: { picture: JSX.Element; title: string; subtitle: string | undefined; children?: JSX.Element }) {
  return (
    <header {...stylex.attrs(styles.header)}>
      <span aria-hidden="true" {...stylex.attrs(styles.picture)}>
        {props.picture}
      </span>
      <h2 dir="auto" {...stylex.attrs(styles.title)}>
        {props.title}
      </h2>
      <Show when={props.subtitle !== undefined}>
        <InfoLine>{props.subtitle}</InfoLine>
      </Show>
      {props.children}
    </header>
  )
}

export function InfoLine(props: { children: JSX.Element }) {
  return <p {...stylex.attrs(styles.subtitle)}>{props.children}</p>
}

/** What a person says about themselves, their username (a click copies it) and email. No card without any. */
export function PersonCard(props: { person: PersonParts | undefined; onCopyUsername?: (username: string) => void }) {
  const person = () => props.person
  const field = (label: string, value: () => string | undefined) => (
    <>
      <span {...stylex.attrs(styles.fieldLabel)}>{label}</span>
      <span dir="auto" {...stylex.attrs(styles.fieldValue)}>
        {value()}
      </span>
    </>
  )
  return (
    <Show when={person()}>
      <div role="group" aria-label="About" {...stylex.attrs(rows.card)}>
        <div {...stylex.attrs(rows.cardList)}>
          <Show when={person()?.bio}>
            <div {...stylex.attrs(styles.field, rows.line, styles.fieldText)}>{field("bio", () => person()?.bio)}</div>
          </Show>
          <Show when={person()?.username}>
            {(username) => (
              <button type="button" title="Copy username" onClick={() => props.onCopyUsername?.(username())} {...stylex.attrs(styles.field, rows.line, styles.fieldAction)}>
                {field("username", username)}
              </button>
            )}
          </Show>
          <Show when={person()?.email}>
            {(email) => (
              <a href={`mailto:${encodeURIComponent(email()).replace("%40", "@")}`} title="Write an email" {...stylex.attrs(styles.field, rows.line, styles.fieldAction)}>
                {field("email", email)}
              </a>
            )}
          </Show>
        </div>
      </div>
    </Show>
  )
}

/** "Owner", "Admin" or a quieter word at the end of a member's row. */
export function MemberTag(props: { label: string }) {
  return <span {...sx(styles.tag, props.label === "Owner" && styles.owner, props.label === "Admin" && styles.admin)}>{props.label}</span>
}

/** A person with a plus, as the Mac's row (`person.badge.plus`). */
export const AddPersonIcon = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
    <circle cx="8" cy="5.6" r="2.9" />
    <path d="M2.4 15c.3-3 2.6-4.7 5.6-4.7 1 0 1.9.2 2.7.5M13.6 10.8v4.8M11.2 13.2H16" />
  </svg>
)

const styles = stylex.create({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: space.xxl,
    boxSizing: "border-box",
    inlineSize: "100%",
    // The Mac's column: 640 and 20 at each side.
    maxInlineSize: "680px",
    marginInline: "auto",
    paddingBlock: space.xxl,
    paddingInline: space.xxl,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  header: { marginBlockEnd: "14px", display: "flex", flexDirection: "column", alignItems: "center", gap: space.sm, textAlign: "center" },
  picture: { display: "inline-flex", marginBlockEnd: space.xs },
  title: {
    margin: 0,
    fontSize: font.sizeTitle2,
    fontWeight: font.weightSemibold,
    maxInlineSize: "100%",
    overflowWrap: "anywhere",
  },
  subtitle: { margin: 0, userSelect: "text", minBlockSize: "1lh", color: color.secondaryLabel, fontSize: font.sizeCallout },
  // The Mac's field row: a small caption over the value.
  field: {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    gap: "2px",
    inlineSize: "100%",
    paddingInline: space.lg,
    paddingBlock: space.md,
    borderWidth: 0,
    color: color.label,
    fontFamily: "inherit",
    fontSize: "inherit",
    lineHeight: font.lineHeightBody,
    textAlign: "start",
    textDecoration: "none",
  },
  fieldText: { userSelect: "text" },
  fieldAction: {
    cursor: "default",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  fieldLabel: { color: color.secondaryLabel, fontSize: font.sizeSubheadline, lineHeight: "calc(13em / 11)" },
  fieldValue: { overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
  tag: {
    flexShrink: 0,
    paddingBlock: "1px",
    paddingInline: space.sm,
    borderRadius: radius.small,
    backgroundColor: color.controlTrack,
    color: color.secondaryLabel,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightSemibold,
  },
  // The Mac's purple and green on a tint of themselves, with enough of the label's colour to read at this size.
  owner: { color: `color-mix(in srgb, ${color.purple} 80%, ${color.label})`, backgroundColor: `color-mix(in srgb, ${color.purple} 14%, transparent)` },
  admin: { color: `color-mix(in srgb, ${color.green} 55%, ${color.label})`, backgroundColor: `color-mix(in srgb, ${color.green} 14%, transparent)` },
})
