/** Small display primitives: Badge, Avatar, Progress. */

import * as stylex from "@stylexjs/stylex"
import { sx } from "./styles"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { avatarLetter, avatarStyle } from "../avatar/avatar"
import { AvatarPhoto, shownPhoto } from "./AvatarPhoto"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger"

/** A count or short status. Counts above `max` show as "max+". */
export function Badge(props: { children?: JSX.Element; count?: number; max?: number; tone?: BadgeTone; label?: string }) {
  return (
    <span aria-label={props.label} {...stylex.attrs(styles.badge, badgeTones[props.tone ?? "neutral"])}>
      {props.count === undefined ? props.children : props.count > (props.max ?? 99) ? `${props.max ?? 99}+` : props.count}
    </span>
  )
}

export type AvatarSize = "tiny" | "mini" | "small" | "medium" | "regular" | "minimal" | "large" | "hero"

/**
 * A person's photo, or without one that can be shown their letter on the Apple apps' color for `seed`
 * (see avatarSeed). A thread's picture is `ThreadAvatar`. The image reserves its box before it loads.
 * `transparent` says whether the photo is see-through, when that is known.
 */
export function Avatar(props: {
  name: string
  seed?: string
  src?: string
  transparent?: boolean
  size?: AvatarSize
  label?: string
}) {
  const palette = () => avatarStyle(props.seed ?? props.name)
  const { photo, missing } = shownPhoto(() => props.src)
  return (
    <span
      role="img"
      aria-label={props.label ?? props.name}
      {...sx(
        styles.avatar,
        avatarSizes[props.size ?? "regular"],
        !!photo() && styles.avatarWithPhoto,
        !photo() && dynamic.avatarColors(palette().gradientTop, palette().background, palette().border),
      )}
    >
      <Show when={photo()} fallback={<span aria-hidden="true">{avatarLetter(props.name)}</span>}>
        {(src) => <AvatarPhoto src={src()} transparent={props.transparent} onMissing={missing} />}
      </Show>
    </span>
  )
}

/** Determinate when `value` is given (0..1), indeterminate otherwise. */
export function Progress(props: {
  value?: number
  label: string
  variant?: "bar" | "spinner"
  tone?: "warning" | undefined
  /** A spinner in the colour of the text around it: on a button, whatever its fill. */
  inherit?: boolean
}) {
  const determinate = () => props.value !== undefined
  const value = () => Math.min(1, Math.max(0, props.value ?? 0))
  const percent = () => (determinate() ? Math.round(value() * 100) : undefined)
  return (
    <Show
      when={props.variant === "spinner"}
      fallback={
        <span
          role="progressbar"
          aria-label={props.label}
          aria-valuemin={determinate() ? 0 : undefined}
          aria-valuemax={determinate() ? 100 : undefined}
          aria-valuenow={percent()}
          {...stylex.attrs(styles.track)}
        >
          <span {...sx(styles.fill, props.tone === "warning" && styles.fillWarning, determinate() ? dynamic.fillScale(value()) : styles.indeterminate)} />
        </span>
      }
    >
      <span
        role="progressbar"
        aria-label={props.label}
        aria-valuemin={determinate() ? 0 : undefined}
        aria-valuemax={determinate() ? 100 : undefined}
        aria-valuenow={percent()}
        {...sx(styles.spinner, props.inherit && styles.spinnerInherit)}
      />
    </Show>
  )
}

const spin = stylex.keyframes({ to: { transform: "rotate(360deg)" } })
const slide = stylex.keyframes({
  from: { transform: "translateX(-100%)" },
  to: { transform: "translateX(250%)" },
})

const styles = stylex.create({
  badge: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "18px",
    height: "18px",
    paddingInline: space.sm,
    boxSizing: "border-box",
    borderRadius: radius.pill,
    fontSize: font.sizeSubheadline,
    fontWeight: font.weightSemibold,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
  },
  avatar: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
    borderRadius: radius.pill,
    color: "#ffffff",
    userSelect: "none",
    backgroundColor: color.controlTrack,
  },
  // The photo draws its own shape.
  avatarWithPhoto: { overflow: "visible", borderRadius: 0, backgroundColor: "transparent" },
  track: {
    position: "relative",
    display: "block",
    width: "100%",
    height: "4px",
    overflow: "hidden",
    borderRadius: radius.pill,
    backgroundColor: color.controlTrack,
  },
  fill: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: 0,
    width: "100%",
    borderRadius: radius.pill,
    backgroundColor: color.accent,
    transformOrigin: { default: "left center", ":dir(rtl)": "right center" },
    transitionProperty: "transform",
    transitionDuration: motion.durationNormal,
  },
  fillWarning: { backgroundColor: color.orange },
  indeterminate: {
    width: { default: "40%", "@media (prefers-reduced-motion: reduce)": "100%" },
    opacity: { default: null, "@media (prefers-reduced-motion: reduce)": 0.4 },
    // Under reduced motion the bar stays still: a dimmed full track, not a 40% fill that reads as determinate.
    animationName: { default: slide, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "1.2s",
    animationIterationCount: "infinite",
    animationTimingFunction: motion.easeStandard,
  },
  spinner: {
    display: "inline-block",
    width: size.icon,
    height: size.icon,
    boxSizing: "border-box",
    borderRadius: radius.pill,
    borderWidth: "2px",
    borderStyle: "solid",
    borderColor: color.controlTrack,
    borderTopColor: color.secondaryLabel,
    // Under reduced motion the ring stays still (the role and label still say "busy").
    animationName: { default: spin, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "0.8s",
    animationIterationCount: "infinite",
    animationTimingFunction: "linear",
  },
  spinnerInherit: {
    borderColor: "color-mix(in srgb, currentColor 25%, transparent)",
    borderTopColor: "currentColor",
  },
})

const badgeTones = stylex.create({
  neutral: { backgroundColor: color.controlTrack, color: color.label },
  accent: { backgroundColor: color.accent, color: color.onAccent },
  success: { backgroundColor: color.green, color: color.onAccent },
  warning: { backgroundColor: color.orange, color: color.onAccent },
  danger: { backgroundColor: color.red, color: color.onAccent },
})

// The letter is 0.55 of the circle, as on the Mac (`InitialsCircle`), on a line as tall as the circle, which centers it.
const avatarSizes = stylex.create({
  tiny: { width: size.avatarTiny, height: size.avatarTiny, fontSize: "6.6px", lineHeight: size.avatarTiny },
  mini: { width: size.avatarMini, height: size.avatarMini, fontSize: "8.8px", lineHeight: size.avatarMini },
  small: { width: size.avatarSmall, height: size.avatarSmall, fontSize: "11px", lineHeight: size.avatarSmall },
  medium: { width: size.avatarMedium, height: size.avatarMedium, fontSize: "13.2px", lineHeight: size.avatarMedium },
  regular: { width: size.avatar, height: size.avatar, fontSize: "15.4px", lineHeight: size.avatar },
  minimal: { width: size.avatarMinimal, height: size.avatarMinimal, fontSize: "16.5px", lineHeight: size.avatarMinimal },
  large: { width: size.avatarLarge, height: size.avatarLarge, fontSize: "22px", lineHeight: size.avatarLarge },
  hero: { width: size.avatarHero, height: size.avatarHero, fontSize: "48px", lineHeight: size.avatarHero },
})

const dynamic = stylex.create({
  avatarColors: (top: string, bottom: string, border: string) => ({
    backgroundImage: `linear-gradient(to bottom, ${top}, ${bottom})`,
    boxShadow: `inset 0 0 0 0.5px ${border}`,
  }),
  fillScale: (value: number) => ({ transform: `scaleX(${value})` }),
})
