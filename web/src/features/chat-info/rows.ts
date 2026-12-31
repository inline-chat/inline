/** Rows and the cards that hold them, in chat info and in the people picker. */

import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"

export const rows = stylex.create({
  focusRing: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  // Clipped by its corners, so rows and the focus ring reach the edge.
  card: {
    display: "flex",
    flexDirection: "column",
    overflow: "clip",
    borderRadius: radius.content,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
  },
  // A row's own line, above it, from where its text starts: the card's edge cuts the first one off (`cardList`).
  line: {
    position: "relative",
    "::before": {
      content: '""',
      position: "absolute",
      insetBlockStart: 0,
      insetInlineStart: space.lg,
      insetInlineEnd: 0,
      blockSize: space.hairline,
      backgroundColor: color.separator,
    },
  },
  cardList: { display: "flex", flexDirection: "column", marginBlockStart: "-1px" },
  row: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: space.lg,
    minBlockSize: "42px",
    paddingInline: space.md,
    paddingBlock: space.sm,
    lineHeight: "calc(16em / 13)",
    borderRadius: radius.menuItem,
    cursor: "default",
    userSelect: "none",
    // Long lists: rows off screen skip layout and paint.
    contentVisibility: "auto",
    containIntrinsicSize: "auto 42px",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
  },
  // The Mac's row: 42 with a name and a second line in it, across its card.
  wide: { paddingInline: space.lg, borderRadius: 0 },
  // A row that is a button.
  action: {
    inlineSize: "100%",
    borderWidth: 0,
    color: color.label,
    fontFamily: "inherit",
    fontSize: "inherit",
    textAlign: "start",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  actionIcon: { alignItems: "center", justifyContent: "center", color: color.accent },
  titleLine: { display: "flex", alignItems: "center", gap: space.sm, minInlineSize: 0 },
  you: { color: color.secondaryLabel, fontSize: font.sizeSubheadline, fontWeight: font.weightSemibold, flexShrink: 0 },
  rowActive: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  rowAvatar: { display: "inline-flex", flexShrink: 0, inlineSize: size.avatar, blockSize: size.avatar },
  rowText: { display: "flex", flexDirection: "column", minInlineSize: 0, flexGrow: 1 },
  // Names line up in either script: their own direction decides the order and the ellipsis, not the side.
  rowTitle: { overflow: "hidden", textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"), textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  rowSubtitle: {
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
    color: color.secondaryLabel,
    fontSize: font.sizeSubheadline,
    lineHeight: "calc(13em / 11)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  listStatus: { margin: 0, minBlockSize: "1.2em", color: color.secondaryLabel, fontSize: font.sizeCallout },
})
