import {
  DEFAULT_DESCRIPTION_LENGTH,
  DEFAULT_SITE_NAME_LENGTH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TITLE_LENGTH,
  DEFAULT_USER_AGENT,
} from "../constants.js"
import { previewErrorDiagnostic, reportPreviewDiagnostic } from "../diagnostics.js"
import { UrlPreviewError } from "../errors.js"
import { objectValue, parseJsonObject } from "../json.js"
import { defaultLookup, fetchWithRedirects, readResponseText } from "../network.js"
import { normalizeMetadataUrl } from "../normalize.js"
import { asFiniteNumber, asString, cleanField, cleanMultilineField, stripTags } from "../text.js"
import type { FetchImpl, FetchUrlPreviewOptions, PreviewMedia, PreviewMediaType, UrlPreviewResult } from "../types.js"
import { previewLayout, textCardLayout } from "../layout.js"
import type { UrlPreviewProvider } from "./types.js"
import { fetchXPage, parseXPage, xImageUrl, xPageDescription, xProfileImageUrl, xStatus } from "./xPage.js"

const X_SYNDICATION_URL = "https://cdn.syndication.twimg.com/tweet-result"
const X_SYNDICATION_TOKEN = "x"
const X_NOTE_TWEET_TEXT_LIMIT = 4_000
const X_OEMBED_URL = "https://publish.x.com/oembed"
const syndicationRetryAt = new WeakMap<FetchImpl, number>()

type XMediaPreview = {
  imageUrl?: string
  mediaType?: PreviewMediaType
  media?: PreviewMedia
  duration?: number
}

type XArticlePreview = {
  title?: string
  description?: string
}

export const xProvider: UrlPreviewProvider = {
  name: "x",
  canHandle: isXStatusUrl,
  exclusive: true,
  fetch: fetchXPreview,
}

export function isXStatusUrl(url: string): boolean {
  return xStatus(url) != null
}

async function fetchXPreview(
  url: string,
  options: FetchUrlPreviewOptions,
): Promise<UrlPreviewResult | null> {
  const status = xStatus(url)
  if (!status) return null
  const { handle, id } = status
  const fetchImpl = options.fetchImpl ?? fetch
  const startedAt = Date.now()
  // Keep the former upper bound of a provider attempt and a generic fetch.
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = startedAt + 2 * timeoutMs
  const remaining = () => Math.min(timeoutMs, deadline - Date.now())
  if (startedAt >= (syndicationRetryAt.get(fetchImpl) ?? 0)) {
    try {
      const endpoint = new URL(X_SYNDICATION_URL)
      endpoint.searchParams.set("id", id)
      endpoint.searchParams.set("token", X_SYNDICATION_TOKEN)
      endpoint.searchParams.set("lang", "en")
      const data = await fetchXJson(endpoint, options)
      if (data?.["__typename"] === "TweetTombstone" || data?.["__typename"] === "TweetUnavailable") return null
      if (data?.["__typename"] === "Tweet" && (data["id_str"] == null || data["id_str"] === id)) {
        const preview = await syndicationPreview(url, id, data, options)
        if (preview) return preview
      }
    } catch (error) {
      if (error instanceof UrlPreviewError && error.code === "capacity") throw error
      // When X stops serving syndication to this transport, use its public
      // post pages directly for a while instead of paying for a 403 per link.
      if (error instanceof UrlPreviewError && (error.status === 403 || error.status === 429)) {
        syndicationRetryAt.set(fetchImpl, Date.now() + 5 * 60_000)
      }
      reportPreviewDiagnostic(options, {
        stage: "provider",
        provider: "x",
        outcome: "error",
        elapsedMs: Date.now() - startedAt,
        ...previewErrorDiagnostic(error),
      })
    }
  }

  const pageStartedAt = Date.now()
  try {
    const html = await fetchXPage(handle, id, { ...options, timeoutMs: remaining() })
    if (html) {
      const preview = await parseXPage(html, url, id, { ...options, timeoutMs: remaining() })
      if (preview === "unavailable") return null
      if (preview) return preview
    }
  } catch (error) {
    if (error instanceof UrlPreviewError && (error.status === 404 || error.status === 410)) return null
    if (error instanceof UrlPreviewError && error.code === "capacity") throw error
    reportPreviewDiagnostic(options, {
      stage: "provider",
      provider: "x",
      outcome: "error",
      elapsedMs: Date.now() - pageStartedAt,
      ...previewErrorDiagnostic(error),
    })
  }
  if (remaining() <= 0) return null
  return fetchXOEmbed(url, id, { ...options, timeoutMs: remaining() })
}

async function fetchXOEmbed(
  url: string,
  id: string,
  options: FetchUrlPreviewOptions,
): Promise<UrlPreviewResult | null> {
  const endpoint = new URL(X_OEMBED_URL)
  endpoint.searchParams.set("url", `https://x.com/i/status/${id}`)
  endpoint.searchParams.set("omit_script", "true")
  endpoint.searchParams.set("hide_thread", "true")
  const data = await fetchXJson(endpoint, options)
  const post = xStatus(asString(data?.["url"]) ?? "")
  const paragraph = asString(data?.["html"])?.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1]
  if (!post || post.id !== id || !paragraph) return null
  const author = cleanField(asString(data?.["author_name"]), options.maxSiteNameLength ?? DEFAULT_SITE_NAME_LENGTH)
  const description = cleanMultilineField(
    htmlFragmentText(paragraph).replace(/\s*pic\.(?:twitter|x)\.com\/\w+\s*$/i, ""),
    options.maxDescriptionLength ?? DEFAULT_DESCRIPTION_LENGTH,
  )
  if (!author || !description) return null
  return {
    url,
    finalUrl: url,
    siteName: "X",
    provider: "x",
    author,
    title: cleanField(tweetTitle(author, post.handle), options.maxTitleLength ?? DEFAULT_TITLE_LENGTH) ?? undefined,
    description,
    layout: textCardLayout("x", true),
  }
}

async function syndicationPreview(
  url: string,
  id: string,
  data: Record<string, unknown>,
  options: FetchUrlPreviewOptions,
): Promise<UrlPreviewResult | null> {
  const user = objectValue(data["user"])
  const author = cleanField(asString(user?.["name"]), options.maxSiteNameLength ?? DEFAULT_SITE_NAME_LENGTH)
  const screenName = cleanField(asString(user?.["screen_name"]), 80)
  const article = xArticle(data, options)
  const tweetText = article ? undefined : await resolvedTweetText(id, data, options)
  const authorPhotoUrl = xProfileImageUrl(user?.["profile_image_url_https"])
  const media = tweetMedia(data)
  const title =
    article?.title ?? cleanField(tweetTitle(author, screenName), options.maxTitleLength ?? DEFAULT_TITLE_LENGTH)
  const description = article?.description ?? tweetText
  const layout = media.media ? previewLayout(media.media) : textCardLayout("x", article != null || Boolean(tweetText))

  if (!article && !description && !media.imageUrl && !media.media) {
    return null
  }

  return {
    url,
    finalUrl: url,
    siteName: "X",
    title: title ?? undefined,
    description: description ?? undefined,
    imageUrl: media.imageUrl,
    duration: media.duration,
    mediaType: article ? "article" : media.mediaType,
    provider: "x",
    author: author ?? undefined,
    authorPhotoUrl,
    media: media.media,
    layout,
  }
}

async function resolvedTweetText(
  id: string,
  data: Record<string, unknown>,
  options: FetchUrlPreviewOptions,
): Promise<string | undefined> {
  const rawTweetText = tweetTextWithoutAttachedMediaUrls(data)
  const text = (await fetchXNoteTweetText(id, data, rawTweetText, options)) ?? rawTweetText
  return cleanMultilineField(text, options.maxDescriptionLength ?? DEFAULT_DESCRIPTION_LENGTH) ?? undefined
}

function xArticle(data: Record<string, unknown>, options: FetchUrlPreviewOptions): XArticlePreview | null {
  const article = objectValue(data["article"])
  if (!article) {
    return null
  }

  const title = cleanField(asString(article["title"]), options.maxTitleLength ?? DEFAULT_TITLE_LENGTH)
  const description = cleanMultilineField(
    asString(article["preview_text"]),
    options.maxDescriptionLength ?? DEFAULT_DESCRIPTION_LENGTH,
  )
  return title || description
    ? {
        title: title ?? undefined,
        description: description ?? undefined,
      }
    : null
}

async function fetchXJson(endpoint: URL, options: FetchUrlPreviewOptions): Promise<Record<string, unknown> | null> {
  const result = await fetchWithRedirects(endpoint.toString(), {
    fetchImpl: options.fetchImpl ?? fetch,
    lookup: options.lookup ?? defaultLookup,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: 0,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    accept: "application/json",
    // The fixed X endpoint calls its public anti-scraping value a "token".
    // It is constructed above and must not weaken filtering for message URLs.
    trustedProviderEndpoint: endpoint.origin + endpoint.pathname === X_SYNDICATION_URL ? endpoint.href : undefined,
  })
  if (!result.response.ok) {
    void result.response.body?.cancel().catch(() => undefined)
    throw new UrlPreviewError("X returned an error", "http_status", result.response.status)
  }
  return parseJsonObject(await readResponseText(result.response, 256 * 1024))
}

async function fetchXNoteTweetText(
  id: string,
  data: Record<string, unknown>,
  compatibilityText: string | undefined,
  options: FetchUrlPreviewOptions,
): Promise<string | null> {
  if (!hasNoteTweet(data) || !compatibilityText) {
    return null
  }

  const html = await fetchXPage("i", id, options).catch(() => null)
  if (!html) {
    return null
  }

  const cleanedCompatibilityText = cleanMultilineField(compatibilityText, X_NOTE_TWEET_TEXT_LIMIT)
  if (!cleanedCompatibilityText) {
    return null
  }

  const candidates = [xPageDescription(html, id), ...extractLoggedOutTweetTexts(html)]
    .filter((candidate): candidate is string => !!candidate)
    .filter((candidate) => textExtendsCompatibilityText(candidate, cleanedCompatibilityText))
    .sort((a, b) => b.length - a.length)

  return candidates[0] ?? null
}

function extractLoggedOutTweetTexts(html: string): string[] {
  const texts = new Set<string>()

  for (const match of html.matchAll(/<div\b(?=[^>]*\bdir\s*=\s*(?:"auto"|'auto'))([^>]*)>([\s\S]*?)<\/div>/gi)) {
    const className = tagClassName(match[1] ?? "")
    if (!className || !hasClassName(className, "whitespace-pre-wrap") || !hasClassName(className, "text-body")) {
      continue
    }

    const text = cleanMultilineField(htmlFragmentText(match[2] ?? ""), X_NOTE_TWEET_TEXT_LIMIT)
    if (text) {
      texts.add(text)
    }
  }

  return Array.from(texts)
}

function htmlFragmentText(html: string): string {
  return stripTags(html.replace(/<br\s*\/?>/gi, "\n")) ?? ""
}

function tagClassName(attributes: string): string | null {
  const match = attributes.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
  return (match?.[1] ?? match?.[2])?.trim() ?? null
}

function hasClassName(className: string, expected: string): boolean {
  return className.split(/\s+/).includes(expected)
}

function textExtendsCompatibilityText(candidate: string, compatibilityText: string): boolean {
  const comparableCandidate = compactTweetText(candidate)
  const comparableCompatibility = compactTweetText(compatibilityText)
  if (!comparableCandidate || comparableCandidate.length <= comparableCompatibility.length) {
    return false
  }

  if (comparableCandidate.startsWith(comparableCompatibility)) {
    return true
  }

  const prefixLength = Math.min(180, Math.floor(comparableCompatibility.length * 0.75))
  const prefix = comparableCompatibility.slice(0, prefixLength)
  return prefix.length >= 40 && comparableCandidate.startsWith(prefix)
}

function compactTweetText(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function hasNoteTweet(data: Record<string, unknown>): boolean {
  return data["note_tweet"] != null
}

function tweetTitle(author: string | null, screenName: string | null): string | null {
  if (author && screenName) {
    return `${author} (@${screenName}) on X`
  }

  if (author) {
    return `${author} on X`
  }

  return null
}

function tweetMedia(data: Record<string, unknown>): XMediaPreview {
  const details = arrayValue(data["mediaDetails"]).map(objectValue).filter((item) => item != null)
  const fallback = objectValue(data["video"])
  const media = details[0] ?? (fallback ? { type: "video", media_url_https: fallback["poster"] } : undefined)
  if (!media) {
    return {}
  }

  const imageUrl = xImageUrl(media["media_url_https"])
  const width = originalWidth(media)
  const height = originalHeight(media)
  const type = asString(media["type"])?.toLowerCase()

  if (type === "photo" && imageUrl) {
    const photo: PreviewMedia = {
      kind: "photo",
      url: imageUrl,
      width,
      height,
    }

    return {
      imageUrl,
      mediaType: "image",
      media: photo,
    }
  }

  if (type === "video" || type === "animated_gif") {
    const video = xVideo(media) ?? xSyndicationVideo(fallback)
    if (!video) {
      return {
        imageUrl,
        mediaType: "video",
      }
    }

    return {
      imageUrl,
      mediaType: "video",
      duration: video.duration,
      media: {
        kind: "external_video",
        url: video.url,
        mimeType: video.mimeType,
        width,
        height,
        duration: video.duration,
      },
    }
  }

  return imageUrl ? { imageUrl } : {}
}

function tweetTextWithoutAttachedMediaUrls(data: Record<string, unknown>): string | undefined {
  const text = asString(data["text"])
  if (!text) {
    return undefined
  }

  const mediaUrls = attachedMediaUrls(data)
  if (mediaUrls.length === 0) {
    return text
  }

  let output = text
  for (const url of mediaUrls) {
    output = output.split(url).join("")
  }

  return output
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
}

function attachedMediaUrls(data: Record<string, unknown>): string[] {
  const urls = new Set<string>()
  const entities = objectValue(data["entities"])
  for (const item of arrayValue(entities?.["media"]).map(objectValue)) {
    const url = asString(item?.["url"])
    if (url) {
      urls.add(url)
    }
  }
  for (const item of arrayValue(data["mediaDetails"]).map(objectValue)) {
    const url = asString(item?.["url"])
    if (url) {
      urls.add(url)
    }
  }
  return Array.from(urls)
}

function xVideo(media: Record<string, unknown>): { url: string; mimeType?: string; duration?: number } | null {
  const info = objectValue(media["video_info"])
  const variants = arrayValue(info?.["variants"]).flatMap((value) => {
    const item = objectValue(value)
    const url = normalizeMetadataUrl(asString(item?.["url"]), "https://x.com")
    const mimeType = asString(item?.["content_type"])?.toLowerCase()
    if (!url?.startsWith("https://video.twimg.com/")) return []
    if (!["video/mp4", "application/x-mpegurl", "application/vnd.apple.mpegurl"].includes(mimeType ?? "")) return []
    const dimensions = new URL(url).pathname.match(/\/(\d+)x(\d+)\//)
    const quality = asFiniteNumber(item?.["bitrate"]) ?? (dimensions ? Number(dimensions[1]) * Number(dimensions[2]) : 0)
    return [{ url, mimeType, quality }]
  }).sort((a, b) => Number(b.mimeType === "video/mp4") - Number(a.mimeType === "video/mp4") || b.quality - a.quality)
  const selected = variants[0]
  if (!selected) {
    return null
  }

  const durationMs = asFiniteNumber(info?.["duration_millis"])
  return {
    url: selected.url,
    mimeType: selected.mimeType,
    duration: durationMs == null ? undefined : Math.max(1, Math.round(durationMs / 1_000)),
  }
}

function xSyndicationVideo(video: Record<string, unknown> | null): ReturnType<typeof xVideo> {
  if (!video) return null
  return xVideo({
    video_info: {
      duration_millis: video["durationMs"],
      variants: arrayValue(video["variants"]).map((value) => {
        const item = objectValue(value)
        return { url: item?.["src"], content_type: item?.["type"] }
      }),
    },
  })
}

function originalWidth(media: Record<string, unknown>): number | undefined {
  return asFiniteNumber(objectValue(media["original_info"])?.["width"]) ?? undefined
}

function originalHeight(media: Record<string, unknown>): number | undefined {
  return asFiniteNumber(objectValue(media["original_info"])?.["height"]) ?? undefined
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
