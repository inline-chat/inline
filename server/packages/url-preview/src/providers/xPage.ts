import {
  DEFAULT_DESCRIPTION_LENGTH,
  DEFAULT_MAX_HTML_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_SITE_NAME_LENGTH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TITLE_LENGTH,
  DEFAULT_USER_AGENT,
} from "../constants.js"
import { UrlPreviewError } from "../errors.js"
import { firstMeta, parseAttributes, parseHtml, type ParsedHtml } from "../html.js"
import { metadataImageUrls, selectPreviewImage } from "../imageRoles.js"
import { objectValue, parseJsonObject } from "../json.js"
import { previewLayout, textCardLayout } from "../layout.js"
import { defaultLookup, fetchWithRedirects, readResponseTextPrefix } from "../network.js"
import { normalizeMetadataUrl } from "../normalize.js"
import { asString, cleanField, cleanMultilineField } from "../text.js"
import type { FetchUrlPreviewOptions, PreviewMedia, UrlPreviewResult } from "../types.js"

// X serves a client-only shell to ordinary HTTP clients. Advertise the Open Graph
// format we support while identifying Inline. Only send this header to x.com.
const X_CARD_AGENT = `${DEFAULT_USER_AGENT} (+https://inline.chat; compatible; facebookexternalhit/1.1)`
const X_VIDEO_POSTER_PATH = /^\/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//

export function xStatus(value: string): { handle: string; id: string } | null {
  try {
    const url = new URL(value)
    if (!/^https?:$/.test(url.protocol) || !/(^|\.)(x|twitter)\.com$/.test(url.hostname)) return null
    const match = url.pathname.match(/^\/(i\/web|\w+)\/status(?:es)?\/(\d{1,20})(?:\/|$)/)
    if (!match?.[1] || !match[2]) return null
    return { handle: match[1] === "i/web" ? "i" : match[1], id: match[2] }
  } catch {
    return null
  }
}

export async function fetchXPage(
  handle: string,
  id: string,
  options: FetchUrlPreviewOptions,
  kind: "status" | "article" = "status",
): Promise<string | null> {
  const { response } = await fetchWithRedirects(`https://x.com/${handle}/${kind}/${id}`, {
    fetchImpl: options.fetchImpl ?? fetch,
    lookup: options.lookup ?? defaultLookup,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    allowRedirect: (url) =>
      kind === "status" && url.origin === "https://x.com" && /^\/\w+\/status\/(\d+)$/.exec(url.pathname)?.[1] === id,
    userAgent: options.userAgent ?? X_CARD_AGENT,
    accept: "text/html,application/xhtml+xml",
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    throw new UrlPreviewError("X page returned an error", "http_status", response.status)
  }
  const contentType = response.headers.get("content-type")?.toLowerCase()
  if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
    void response.body?.cancel().catch(() => undefined)
    return null
  }
  return readResponseTextPrefix(response, options.maxHtmlBytes ?? DEFAULT_MAX_HTML_BYTES)
}

// New X cards often leave og:description empty and point og:image at a
// screenshot of the whole post. The underlying card is in the page's router
// data. Read only literal values, never execute page code or follow references.
function postMetadata(html: string): Record<string, unknown> | null {
  for (const script of html.matchAll(/<script\b[^>]*\bdata-tsr-stream-part[^>]*>([\s\S]*?)<\/script>/gi)) {
    const source = script[1] ?? ""
    const start = source.search(/\bmetadata:\s*(?:\$R\[\d+\]=)?\{/)
    if (start < 0) continue
    const fields = source.slice(source.indexOf("{", start))
    let depth = 0
    for (const { 0: token, index } of fields.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token === "{") depth++
      if (token === "}") depth--
      if (depth !== 0) continue
      // Skip quoted strings wholesale so text that looks like markup or JS is inert.
      const json = fields.slice(0, index + 1).replace(
        /"(?:[^"\\]|\\.)*"|\$R\[\d+\]=?|void 0|![01]|\b\w+(?=:)/g,
        (part) => {
          if (part.startsWith('"')) return part
          if (part.startsWith("$R[")) return part.endsWith("=") ? "" : "null"
          if (part === "void 0") return "null"
          if (part === "!0" || part === "!1") return part === "!0" ? "true" : "false"
          return JSON.stringify(part)
        },
      )
      const metadata = parseJsonObject(json)
      if (metadata?.["focalTweetId"]) return metadata
      break
    }
  }
  return null
}

export function xImageUrl(value: unknown): string | undefined {
  const url = normalizeMetadataUrl(asString(value), "https://x.com")
  return url?.startsWith("https://pbs.twimg.com/") || url?.startsWith("https://abs.twimg.com/sticky/default_profile_images/")
    ? url
    : undefined
}

export function xProfileImageUrl(value: unknown): string | undefined {
  return xImageUrl(value)?.replace(/_normal(\.[a-z0-9]+)(\?|$)/i, "_200x200$1$2")
}

// The document title and image preloads survive independently of the router
// format. Use them only on a page whose canonical post ID has been verified.
function staticPost(html: string) {
  const title = html.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1]
  const parts = title?.match(/^(.+?) on X: (?:&quot;|")([\s\S]*?)(?:&quot;|")? \/ X$/i)
  if (!parts) return null
  let avatar: string | undefined
  let image: string | undefined
  for (const tag of html.matchAll(/<(img|link)\s+([^>]+)>/gi)) {
    const attrs = parseAttributes(tag[2] ?? "")
    if (tag[1]?.toLowerCase() === "img" && attrs.get("alt") === parts[1]) {
      avatar ??= xProfileImageUrl(attrs.get("src"))
    }
    if (attrs.get("rel") === "preload" && attrs.get("as") === "image") {
      const src = attrs.get("href") ?? attrs.get("imagesrcset")?.split(",").at(-1)?.trim().split(/\s+/)[0]
      const candidate = xImageUrl(cleanField(src, 2_048))
      if (!candidate) continue
      const path = new URL(candidate).pathname
      if (path.startsWith("/media/") || X_VIDEO_POSTER_PATH.test(path)) image ??= candidate
    }
  }
  return { author: parts[1], description: parts[2], avatar, image }
}

function dimension(value: unknown): number | undefined {
  const size = typeof value === "string" ? Number(value) : value
  return typeof size === "number" && Number.isInteger(size) && size > 0 && size <= 65_535 ? size : undefined
}

function cardImages(tags: ParsedHtml, url: string) {
  return selectPreviewImage(url, url, metadataImageUrls(tags, url).filter(xImageUrl))
}

function cardDimensions(tags: ParsedHtml) {
  return {
    width: dimension(firstMeta(tags, ["og:image:width"])),
    height: dimension(firstMeta(tags, ["og:image:height"])),
  }
}

export function xPageDescription(html: string, id: string): string | undefined {
  const metadata = postMetadata(html)
  if (metadata?.["focalTweetId"] !== id || metadata["status"] !== "available") return undefined
  return asString(objectValue(metadata["headMetadata"])?.["description"])
}

// The status contains the headline alone. The public article uses the post ID.
async function fetchArticleTags(handle: string | undefined, id: string, options: FetchUrlPreviewOptions) {
  if (!handle || !/^\w+$/.test(handle) || (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) <= 0) return null
  const html = await fetchXPage(handle, id, options, "article")
  if (!html) return null
  const tags = await parseHtml(html)
  return firstMeta(tags, ["og:url"]) === `https://x.com/${handle}/article/${id}` ? tags : null
}

export async function parseXPage(
  html: string,
  url: string,
  id: string,
  options: FetchUrlPreviewOptions,
): Promise<UrlPreviewResult | "unavailable" | null> {
  const tags = await parseHtml(html)
  const metadata = postMetadata(html)
  const head = objectValue(metadata?.["headMetadata"])
  const canonicalUrl = firstMeta(tags, ["og:url"])
  for (const canonical of [asString(head?.["canonicalUrl"]), canonicalUrl]) {
    if (canonical && xStatus(canonical)?.id !== id) return null
  }
  if (metadata && metadata["focalTweetId"] !== id) return null
  if (metadata?.["status"] && metadata["status"] !== "available") return "unavailable"

  const cardTitle = firstMeta(tags, ["og:title", "twitter:title"]) ?? asString(head?.["socialTitle"])
  if (!metadata && cardTitle && /^(?:post not found|log in to x|sign in to x)\b/i.test(cardTitle)) return null
  const documentPost = !metadata && canonicalUrl ? staticPost(html) : null
  const author = cleanField(
    asString(metadata?.["authorName"]) ?? documentPost?.author ?? cardTitle?.match(/^(.+?)\s+\(@[^)]+\)\s+on\s+X$/i)?.[1],
    options.maxSiteNameLength ?? DEFAULT_SITE_NAME_LENGTH,
  )
  const screenName = asString(metadata?.["screenName"]) ?? firstMeta(tags, ["twitter:creator"])?.replace(/^@/, "")
  const article =
    head?.["isArticle"] === true ||
    metadata?.["hasArticle"] === true ||
    Boolean(documentPost && screenName && html.includes(`href="/${screenName}/article/${id}"`))
  const articleTags = article ? await fetchArticleTags(screenName, id, options).catch(() => null) : null
  const postText = asString(head?.["description"]) ??
    firstMeta(tags, ["og:description", "twitter:description"]) ?? documentPost?.description
  const title = article
    ? (articleTags && firstMeta(articleTags, ["og:title"])) ?? postText ?? cardTitle
    : cardTitle ?? (author && screenName ? `${author} (@${screenName}) on X` : undefined)
  const description = article
    ? articleTags && firstMeta(articleTags, ["og:description", "description"])
    : postText

  const image = objectValue(head?.["image"])
  const images = cardImages(tags, url)
  const authorPhotoUrl = xProfileImageUrl(metadata?.["authorAvatarUrl"]) ?? documentPost?.avatar ?? images.authorPhotoUrl
  const attachment = image?.["isContent"] === true ? image : null
  const cover = articleTags && cardImages(articleTags, url).primaryUrl
  const fallback = cover ? undefined : xImageUrl(attachment?.["preloadUrl"])
  const imageUrl = cover ?? xImageUrl(attachment?.["url"]) ?? fallback ?? documentPost?.image ?? images.primaryUrl
  // Only use dimensions from the source that actually supplied the image.
  const dimensions = cover
    ? cardDimensions(articleTags)
    : attachment || documentPost?.image
      ? { width: dimension(attachment?.["width"]), height: dimension(attachment?.["height"]) }
      : cardDimensions(tags)
  const video = imageUrl && X_VIDEO_POSTER_PATH.test(new URL(imageUrl).pathname)
  const media: PreviewMedia | undefined = video
    ? { kind: "embed", embedType: "iframe", url: `https://x.com/i/videos/tweet/${id}`, ...dimensions }
    : imageUrl ? { kind: "photo", url: imageUrl, ...dimensions } : undefined
  const body = cleanMultilineField(description, options.maxDescriptionLength ?? DEFAULT_DESCRIPTION_LENGTH)
  if (!body && !media && (!title || (!article && /^(?:X|Twitter|.+ on X)(?: \/ X)?$/i.test(title)))) return null
  return {
    url,
    finalUrl: url,
    provider: "x",
    siteName: "X",
    author: author ?? undefined,
    authorPhotoUrl,
    title: cleanField(title, options.maxTitleLength ?? DEFAULT_TITLE_LENGTH) ?? undefined,
    description: body ?? undefined,
    imageUrl,
    fallbackImageUrls: fallback && imageUrl && fallback !== imageUrl ? [fallback] : undefined,
    media,
    mediaType: article ? "article" : video ? "video" : imageUrl ? "image" : undefined,
    layout: media ? previewLayout(media) : textCardLayout("x", article || Boolean(body)),
  }
}
