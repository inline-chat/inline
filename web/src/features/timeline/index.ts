/** The message list view. See README.md. */

export { TimelineView, type RenderTimelineItem, type TimelineViewProps } from "./TimelineView"
export {
  CONTENT_ATTRIBUTE,
  FLASH_MS,
  INSET_BOTTOM_VAR,
  INSET_TOP_VAR,
  createTimelineSurface,
  type TimelineSurface,
  type TimelineSurfaceOptions,
} from "./surface"
// `sticky.ts` loads lazily (TimelineView); import it directly where needed.
export type { StickyChrome } from "./sticky"
export { DAY_PILL_ATTRIBUTE, PIN_ATTRIBUTE } from "./sticky-attributes"
export { isEmpty, newerEdge, olderEdge, type EdgeInput, type NewerEdge, type OlderEdge } from "./chrome"
export { formatLatestCount, latestButtonLabel } from "./format"
