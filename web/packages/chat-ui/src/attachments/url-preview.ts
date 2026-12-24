/**
 * Link preview cards, by the Mac's rules (`InlineMac/Views/Message/Attachments/
 * URLPreviewAttachmentLayout.swift`, `InlineKit/.../UrlPreview.swift`,
 * `UrlPreviewDisplay.swift`).
 *
 * Every URL passes through `safeLink`. The card opens only a web link; a
 * preview whose URL is refused still shows its text, but nothing is clickable.
 * Media URLs (external video, embeds) must be web links too, and embeds are
 * never framed: the card shows the preview image and opens the link.
 */

import type { PhotoInfo, UrlPreviewAttachment, VideoInfo } from "@inline/core-protocol"
import { safeLink, type WebLink } from "../links"
import { formatDuration } from "../media/files"
import { photoDimensions, type Box, type TimelineStyle } from "../media/layout"
import { strippedJpeg } from "../media/stripped"

export const urlPreviewMetrics = {
  bubbleWidth: 260,
  minimalWidth: 350,
  compactDescriptionLimit: 110,
  largeDescriptionLimit: 420,
} as const

const providerNames: Readonly<Record<string, string>> = {
  loom: "Loom",
  youtube: "YouTube",
  vimeo: "Vimeo",
  github: "GitHub",
  figma: "Figma",
  notion: "Notion",
  linear: "Linear",
  sentry: "Sentry",
  x: "X",
  twitter: "X",
  reddit: "Reddit",
  tiktok: "TikTok",
  instagram: "Instagram",
  linkedin: "LinkedIn",
}

export type UrlPreviewModel = {
  readonly key: string
  /** Large: a picture or a video across the top, words under it, or a post's words alone. */
  readonly layout: "compact" | "large"
  /** The link the card opens; undefined when the URL is not a safe web link. */
  readonly link: WebLink | undefined
  /** Undefined in the large card of a post on X, which has a `body`. */
  readonly title: string | undefined
  /** "youtube.com" or the provider's name. */
  readonly source: string | undefined
  /** Source (unless the title or the author's line says it), duration and description, joined with " • ". */
  readonly subtitle: string | undefined
  /** What a post on X says, in its large card. */
  readonly body: string | undefined
  /** The line under a large card's words: a video's channel or a post's author, over the source. */
  readonly author: UrlPreviewAuthorModel | undefined
  readonly iconEmoji: string | undefined
  readonly media: UrlPreviewMediaModel | undefined
  /** The width the card asks for; in a wider bubble it fills the bubble. */
  readonly width: number
}

export type UrlPreviewAuthorModel = {
  readonly name: string | undefined
  readonly photo: PhotoInfo | undefined
  readonly preview: Uint8Array | undefined
}

export type UrlPreviewMediaModel = {
  readonly kind: "image" | "video"
  /** Width / height, more than 0. */
  readonly aspect: number
  readonly photo: PhotoInfo | undefined
  readonly video: VideoInfo | undefined
  /** A remote stream to play in a `<video>` (web link only). */
  readonly stream: WebLink | undefined
  readonly preview: Uint8Array | undefined
}

const webOnly = (url: string | undefined): WebLink | undefined => {
  const link = safeLink(url)
  return link?.kind === "web" ? link : undefined
}

const hostOf = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  const link = safeLink(value, { bareDomain: true })
  const host = link?.kind === "web" ? link.host : undefined
  return host?.toLowerCase().replace(/^www\./, "")
}

const clip = (value: string | undefined, limit: number): string | undefined => {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= limit) return trimmed
  // Cut on a code point boundary.
  let end = limit - 3
  const unit = trimmed.charCodeAt(end - 1)
  if (unit >= 0xd800 && unit <= 0xdbff) end -= 1
  return `${trimmed.slice(0, end)}...`
}

const nonBlank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

const sameWords = (left: string | undefined, right: string | undefined): boolean =>
  left?.trim().replace(/\s+/g, " ").toLowerCase() === right?.trim().replace(/\s+/g, " ").toLowerCase()

/** The stream's own length first, then what the page says. */
const durationOf = (preview: UrlPreviewAttachment): number | undefined => {
  if (!isVideo(preview)) return undefined
  const media = preview.media
  return (media?.kind === "externalVideo" || media?.kind === "embed" ? media.duration : undefined) || preview.duration || undefined
}

const isVideo = (preview: UrlPreviewAttachment): boolean =>
  preview.mediaType === "video" ||
  preview.media?.kind === "video" ||
  preview.media?.kind === "externalVideo" ||
  preview.media?.kind === "embed"

const primaryPhoto = (preview: UrlPreviewAttachment): PhotoInfo | undefined => {
  if (preview.media?.kind === "photo") return preview.media.photo
  if (preview.media?.kind === "video") return preview.media.video.thumbnail ?? preview.photo
  return preview.photo
}

/** The Mac's large-or-compact rule: what the server asks for, or a video with a picture when it says nothing. */
export const prefersLargeMedia = (preview: UrlPreviewAttachment): boolean => {
  const layout = preview.layout
  if (layout) return layout.showLargeMedia && layout.hasLargeMedia
  return isVideo(preview) && primaryPhoto(preview) !== undefined
}

const aspectOf = (preview: UrlPreviewAttachment): number => {
  const media = preview.media
  if ((media?.kind === "externalVideo" || media?.kind === "embed") && media.width && media.height) {
    return media.width / media.height
  }
  if (media?.kind === "video" && media.video.width > 0 && media.video.height > 0) return media.video.width / media.video.height
  const photo: Box | undefined = photoDimensions(primaryPhoto(preview))
  if (photo) return photo.width / photo.height
  return 16 / 9
}

export type UrlPreviewOptions = {
  readonly style?: TimelineStyle
}

export const urlPreviewModel = (preview: UrlPreviewAttachment, options: UrlPreviewOptions = {}): UrlPreviewModel => {
  const provider = preview.provider?.toLowerCase()
  const providerName = provider ? providerNames[provider] : undefined
  const source = providerName ?? hostOf(preview.displayUrl) ?? hostOf(preview.url) ?? nonBlank(preview.siteName)
  const onX = provider === "x" || provider === "twitter"
  const large = prefersLargeMedia(preview)
  const post = large && onX && preview.mediaType !== "article"
  const title = post ? undefined : (nonBlank(preview.title) ?? source ?? nonBlank(preview.url))
  const description = clip(
    preview.description,
    large ? urlPreviewMetrics.largeDescriptionLimit : urlPreviewMetrics.compactDescriptionLimit,
  )
  const authorName = nonBlank(preview.author)
  const author: UrlPreviewAuthorModel | undefined =
    large && (provider === "youtube" || onX) && (authorName !== undefined || preview.authorPhoto !== undefined)
      ? { name: authorName, photo: preview.authorPhoto, preview: strippedJpeg(preview.authorPhoto?.stripped) }
      : undefined
  const seconds = durationOf(preview)
  const subtitle = [
    author?.name === undefined && !sameWords(source, title) ? source : undefined,
    seconds !== undefined ? formatDuration(seconds) : undefined,
    description,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" • ")
  const photo = primaryPhoto(preview)
  const video = isVideo(preview)
  const media: UrlPreviewMediaModel | undefined =
    video || (photo !== undefined && (large || preview.media?.kind !== "document"))
      ? {
          kind: video ? "video" : "image",
          aspect: aspectOf(preview),
          photo,
          video: preview.media?.kind === "video" ? preview.media.video : undefined,
          stream: preview.media?.kind === "externalVideo" ? webOnly(preview.media.url) : undefined,
          preview: strippedJpeg(photo?.stripped),
        }
      : undefined
  return {
    key: `preview:${preview.id}`,
    layout: large ? "large" : "compact",
    link: webOnly(preview.url),
    title,
    source,
    subtitle: post || subtitle.length === 0 ? undefined : subtitle,
    body: post ? description : undefined,
    author,
    iconEmoji: nonBlank(preview.iconEmoji),
    media,
    width: options.style === "minimal" ? urlPreviewMetrics.minimalWidth : urlPreviewMetrics.bubbleWidth,
  }
}
