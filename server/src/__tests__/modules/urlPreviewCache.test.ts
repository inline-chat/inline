import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { and, eq } from "drizzle-orm"
import * as urlPreview from "@inline-chat/url-preview"

import { MessageEntity_Type, type MessageEntities } from "@inline-chat/protocol/core"
import { db, schema } from "@in/server/db"
import { MessageModel } from "@in/server/db/models/messages"
import { addSpaceUrlPreviewExclusion } from "@in/server/functions/space.urlPreviewExclusions"
import { encrypt } from "@in/server/modules/encryption/encryption"
import { processOutgoingText } from "@in/server/modules/message/processOutgoingText"
import { isSpaceUrlPreviewExcluded } from "@in/server/modules/urlPreview/exclusions"
import {
  getPreviewRoutesFromMessage,
  processUrlPreview,
  processUrlPreviews,
  resolveUrlPreview,
} from "@in/server/modules/urlPreview/processUrlPreview"
import {
  getCachedPreviewPhotoId,
  getFreshPreviewCache,
  hashPreviewUrl,
  upsertPreviewCache,
} from "@in/server/modules/urlPreview/cache"
import { setupTestLifecycle, testUtils } from "../setup"

const originalFetch = globalThis.fetch
const originalFetchUrlPreview = urlPreview.fetchUrlPreview
const originalFetchBinary = urlPreview.fetchBinary

describe("URL preview candidates", () => {
  it("previews literal HTTP URLs but not labeled TEXT_URL entity targets", () => {
    const text = "our links and https://literal.example/docs"
    const entities: MessageEntities = {
      entities: [
        {
          type: MessageEntity_Type.TEXT_URL,
          offset: 0n,
          length: 9n,
          entity: {
            oneofKind: "textUrl",
            textUrl: { url: "https://labeled.example/docs" },
          },
        },
      ],
    }

    expect(getPreviewRoutesFromMessage(text, entities)).toEqual([
      { kind: "general", url: "https://literal.example/docs" },
    ])
  })

  it("allows up to five URL previews", () => {
    const text = [
      "https://one.example",
      "https://two.example",
      "https://three.example",
      "https://four.example",
      "https://five.example",
      "https://six.example",
    ].join(" ")

    expect(getPreviewRoutesFromMessage(text)).toEqual([
      { kind: "general", url: "https://one.example/" },
      { kind: "general", url: "https://two.example/" },
      { kind: "general", url: "https://three.example/" },
      { kind: "general", url: "https://four.example/" },
      { kind: "general", url: "https://five.example/" },
    ])
  })

  it("does not preview literal URLs inside inline or fenced code", async () => {
    const inlineUrl = "https://inline-code.example/private"
    const fencedUrl = "https://fenced-code.example/private"
    const outsideUrl = "https://outside.example/docs"
    const text = `😀 code ${inlineUrl}\noutput ${fencedUrl}\nreference ${outsideUrl}`
    const entities: MessageEntities = {
      entities: [
        {
          type: MessageEntity_Type.CODE,
          offset: BigInt(text.indexOf(inlineUrl)),
          length: BigInt(inlineUrl.length),
          entity: { oneofKind: undefined },
        },
        {
          type: MessageEntity_Type.PRE,
          offset: BigInt(text.indexOf(fencedUrl)),
          length: BigInt(fencedUrl.length),
          entity: { oneofKind: "pre", pre: { language: "json" } },
        },
      ],
    }

    expect(getPreviewRoutesFromMessage(text, entities)).toEqual([
      { kind: "general", url: "https://outside.example/docs" },
    ])

    const parsed = await processOutgoingText({
      text: `~~~json\n{"url":"${fencedUrl}"}\n~~~\nreference ${outsideUrl}`,
      entities: undefined,
      parseMarkdown: true,
    })
    expect(parsed.entities?.entities.some((entity) => entity.type === MessageEntity_Type.PRE)).toBe(true)
    expect(getPreviewRoutesFromMessage(parsed.text, parsed.entities)).toEqual([
      { kind: "general", url: "https://outside.example/docs" },
    ])
  })
})

describe("URL preview candidates in disclosures", () => {
  it("skips URLs inside disclosures, including nested ones", async () => {
    const parsed = await processOutgoingText({
      text: [
        "see https://outside.example/docs",
        "",
        '<details open>',
        '<summary kind="progress">Fetching https://summary.example/a</summary>',
        "",
        "curl https://body.example/b",
        "",
        "<details>",
        "<summary>Nested</summary>",
        "",
        "https://nested.example/c",
        "</details>",
        "</details>",
      ].join("\n"),
      entities: undefined,
      parseMarkdown: true,
    })

    expect(parsed.blockContent?.blocks.some((block) => block.kind.oneofKind === "disclosure")).toBe(true)
    expect(getPreviewRoutesFromMessage(parsed.text, parsed.entities, parsed.blockContent)).toEqual([
      { kind: "general", url: "https://outside.example/docs" },
    ])
  })
})

describe("URL preview cache", () => {
  setupTestLifecycle()

  // Exercise real parsing/cache behavior through the package's explicit transport seam.
  // Replacing global fetch alone must not disable production DNS pinning.
  const lookup: urlPreview.LookupFn = async () => [{ address: "93.184.216.34", family: 4 }]
  let previewSpy: ReturnType<typeof spyOn<typeof urlPreview, "fetchUrlPreview">>
  let binarySpy: ReturnType<typeof spyOn<typeof urlPreview, "fetchBinary">>
  beforeEach(() => {
    const fetchImpl: urlPreview.FetchImpl = (input, init) => globalThis.fetch(input, init)
    globalThis.fetch = Object.assign(
      async () => {
        throw new Error("Unexpected preview network request in cache test")
      },
      { preconnect: originalFetch.preconnect },
    )
    previewSpy = spyOn(urlPreview, "fetchUrlPreview").mockImplementation((url, options) =>
      originalFetchUrlPreview(url, { ...options, lookup, fetchImpl }),
    )
    binarySpy = spyOn(urlPreview, "fetchBinary").mockImplementation((url, options) =>
      originalFetchBinary(url, { ...options, lookup, fetchImpl }),
    )
  })

  afterEach(() => {
    previewSpy.mockRestore()
    binarySpy.mockRestore()
    globalThis.fetch = originalFetch
  })

  it("stores fresh metadata by normalized url and ignores expired rows", async () => {
    const now = new Date("2026-05-31T10:00:00Z")
    const authorPhotoUrl = "https://pbs.twimg.com/profile_images/123/avatar_normal.jpg"
    const [authorPhoto] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
    if (!authorPhoto) {
      throw new Error("Failed to create author photo fixture")
    }

    const cache = await upsertPreviewCache({
      now,
      photoId: null,
      authorPhotoId: authorPhoto.id,
      metadata: {
        url: "https://example.com/article?utm_source=share&id=1",
        finalUrl: "https://example.com/article?id=1",
        siteName: "Example",
        title: "Example article",
        description: "A short preview",
        mediaType: "video",
        provider: "generic",
        author: "Inline",
        authorPhotoUrl,
        media: {
          kind: "embed",
          url: "https://example.com/embed/article",
          embedType: "iframe",
          width: 640,
          height: 360,
          duration: 42,
        },
        layout: {
          hasLargeMedia: true,
          showLargeMedia: true,
        },
      },
    })

    const fresh = await getFreshPreviewCache("https://example.com/article?id=1", now)
    expect(fresh?.id).toBe(cache.id)
    expect(fresh?.mediaType).toBe("video")
    expect(fresh?.mediaKind).toBe("embed")
    expect(fresh?.embedType).toBe("iframe")
    expect(fresh?.embedWidth).toBe(640)
    expect(fresh?.embedHeight).toBe(360)
    expect(fresh?.embedDuration).toBe(42)
    expect(fresh?.hasLargeMedia).toBe(true)
    expect(fresh?.showLargeMedia).toBe(true)
    expect(fresh?.authorPhotoId).toBe(authorPhoto.id)
    expect(fresh?.authorImageUrlHash).toBeInstanceOf(Buffer)
    expect(await getCachedPreviewPhotoId(authorPhotoUrl)).toBe(authorPhoto.id)

    await db
      .update(schema.urlPreviewCache)
      .set({ expiresAt: new Date(now.getTime() - 1_000) })
      .where(eq(schema.urlPreviewCache.id, cache.id))

    const expired = await getFreshPreviewCache("https://example.com/article?id=1", now)
    expect(expired).toBeNull()
  })

  it("does not cache urls rejected by the preview normalizer", async () => {
    await expect(
      upsertPreviewCache({
        photoId: null,
        metadata: {
          url: "https://example.com/oauth/callback?code=secret",
          finalUrl: "https://example.com/oauth/callback?code=secret",
          title: "Do not cache",
          provider: "generic",
        },
      }),
    ).rejects.toThrow("Cannot cache invalid URL preview URL")
  })

  it("does not mark typed media available when the backing media was not stored", async () => {
    const cache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://example.com/photo",
        finalUrl: "https://example.com/photo",
        title: "Image page",
        mediaType: "image",
        provider: "generic",
        media: {
          kind: "photo",
          url: "https://example.com/photo.jpg",
        },
      },
    })

    expect(cache.mediaType).toBe("image")
    expect(cache.mediaKind).toBeNull()
    expect(cache.photoId).toBeNull()
  })

  it("uses cache hits without fetching the url again", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("URL Preview Cache", ["preview-cache@example.com"])
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create cache test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create cache test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://example.com/cached",
    })

    const cache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://example.com/cached",
        finalUrl: "https://example.com/cached",
        siteName: "Facebook &amp; Video",
        title: "&#x1f534; &#x6b63;&#x5728;&#x76f4;&#x64ad;&#xff01;Amy &#x5e36;&#x4f60;",
        description: "Fish &amp; chips &quot;safe&quot; &#169;",
        mediaType: "video",
        provider: "generic",
      },
    })

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      throw new Error("network fetch should not run for cache hits")
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://example.com/cached",
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cache.id)).limit(1)
    if (!preview) {
      throw new Error("Expected preview row cloned from cache")
    }
    expect(fetchCalls).toBe(0)
    expect(preview.cacheId).toBe(cache.id)
    expect(preview.mediaType).toBe("video")

    const attachments = await db._query.messageAttachments.findMany({ with: { linkEmbed: true } })
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.urlPreviewId).toBe(BigInt(preview.id))

    const [attachment] = MessageModel.processAttachments(attachments)
    expect(attachment?.linkEmbed?.siteName).toBe("Facebook & Video")
    expect(attachment?.linkEmbed?.title).toBe("\u{1f534} \u6b63\u5728\u76f4\u64ad\uff01Amy \u5e36\u4f60")
    expect(attachment?.linkEmbed?.description).toBe('Fish & chips "safe" \u00a9')
  })

  it("keeps the card and fallback poster when a Cap-style thumbnail redirects to a private address", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "URL Preview Image Fallback",
      ["preview-image-fallback@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create image fallback test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create image fallback test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://example.com/recording",
    })
    const primaryImageUrl = "https://example.com/api/video/preview?id=abc"
    const fallbackImageUrl = "https://example.com/api/video/og?id=abc"
    const [fallbackPhoto] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
    if (!fallbackPhoto) {
      throw new Error("Failed to create fallback photo fixture")
    }

    await upsertPreviewCache({
      photoId: fallbackPhoto.id,
      metadata: {
        url: "https://example.com/fallback-source",
        finalUrl: "https://example.com/fallback-source",
        title: "Fallback source",
        imageUrl: fallbackImageUrl,
        provider: "generic",
      },
    })
    const staleCache = await upsertPreviewCache({
      now: new Date(Date.now() - 120_000),
      photoId: null,
      metadata: {
        url: "https://example.com/recording",
        finalUrl: "https://example.com/recording",
        title: "Self-hosted recording",
        imageUrl: primaryImageUrl,
        provider: "generic",
      },
    })

    const html = `
      <html>
        <head>
          <meta property="og:title" content="Self-hosted recording">
          <meta property="og:image" content="${primaryImageUrl}">
          <meta property="og:image" content="${fallbackImageUrl}">
        </head>
      </html>
    `
    const fetchedUrls: string[] = []
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url === "https://example.com/recording") {
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      }
      if (url === primaryImageUrl) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://0.0.0.0:3000/api/video/og?videoId=abc" },
        })
      }
      throw new Error(`Unexpected URL preview fetch: ${url}`)
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://example.com/recording",
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(fetchedUrls).toEqual(["https://example.com/recording", primaryImageUrl])
    const refreshedCache = await getFreshPreviewCache("https://example.com/recording")
    expect(refreshedCache?.id).toBe(staleCache.id)
    expect(refreshedCache?.photoId).toBe(fallbackPhoto.id)
    expect(refreshedCache?.imageUrlHash).toEqual(hashPreviewUrl(fallbackImageUrl))

    const [preview] = await db
      .select()
      .from(schema.urlPreview)
      .where(eq(schema.urlPreview.cacheId, staleCache.id))
      .limit(1)
    expect(preview?.photoId).toBe(fallbackPhoto.id)
  })

  it("retains the cached text card when a later thumbnail-recovery request fails", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Preview Recovery", ["preview-recovery@example.com"])
    const user = users[0]
    if (!space || !user) throw new Error("Failed to create preview recovery fixtures")
    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) throw new Error("Failed to create preview recovery chat")
    const url = "https://example.com/failed-thumbnail"
    const message = await testUtils.createTestMessage({ chatId: chat.id, fromId: user.id, messageId: 1, text: url })
    const cached = await upsertPreviewCache({
      now: new Date(Date.now() - 120_000), photoId: null,
      metadata: { url, finalUrl: url, title: "Recording", provider: "generic", imageUrl: "https://example.com/poster.png" },
    })
    let requests = 0
    globalThis.fetch = Object.assign(async () => { requests++; throw new Error("Temporary upstream failure") }, {
      preconnect: originalFetch.preconnect,
    })
    await processUrlPreview({
      message, previewUrl: url, chatId: chat.id, currentUserId: user.id,
      inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
    })
    expect(requests).toBe(1)
    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cached.id)).limit(1)
    expect(preview).toBeDefined()
    expect(preview?.title).not.toBeNull()
    expect(preview?.photoId).toBeNull()
    expect(await getFreshPreviewCache(url)).not.toBeNull()
  })

  it("recalculates cached large preview display per message URL count", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "URL Preview Layout",
      ["preview-layout@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create layout test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create layout test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://www.youtube.com/watch?v=abcDEF12345 https://example.com/also",
    })

    const youtubeCache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://www.youtube.com/watch?v=abcDEF12345",
        finalUrl: "https://www.youtube.com/watch?v=abcDEF12345",
        siteName: "YouTube",
        title: "Demo video",
        mediaType: "video",
        provider: "youtube",
        media: {
          kind: "embed",
          url: "https://www.youtube.com/embed/abcDEF12345",
          embedType: "iframe",
        },
        layout: {
          hasLargeMedia: true,
          showLargeMedia: true,
        },
      },
    })
    const otherCache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://example.com/also",
        finalUrl: "https://example.com/also",
        siteName: "Example",
        title: "Other link",
        provider: "generic",
      },
    })

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      throw new Error("network fetch should not run for cache hits")
    }) as unknown as typeof fetch

    try {
      await processUrlPreviews({
        message,
        previewUrls: ["https://www.youtube.com/watch?v=abcDEF12345", "https://example.com/also"],
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const [youtubePreview] = await db
      .select()
      .from(schema.urlPreview)
      .where(eq(schema.urlPreview.cacheId, youtubeCache.id))
      .limit(1)
    const [otherPreview] = await db
      .select()
      .from(schema.urlPreview)
      .where(eq(schema.urlPreview.cacheId, otherCache.id))
      .limit(1)

    expect(fetchCalls).toBe(0)
    expect(youtubePreview?.hasLargeMedia).toBe(true)
    expect(youtubePreview?.showLargeMedia).toBe(false)
    expect(otherPreview?.showLargeMedia).toBeNull()
  })

  it("replaces a cached X shell with a real video card and reuses it in compose", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("X recovery", ["x-recovery@example.com"])
    const user = users[0]
    if (!space || !user) throw new Error("Missing X recovery test fixtures")
    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) throw new Error("Missing X recovery chat")
    const url = "https://x.com/inline/status/123"
    const message = await testUtils.createTestMessage({ chatId: chat.id, fromId: user.id, messageId: 1, text: url })
    const compose = { url, chatId: chat.id, currentUserId: user.id }
    const send = () => processUrlPreview({
      message, previewUrl: url, chatId: chat.id, currentUserId: user.id,
      inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
    })
    const shell = await upsertPreviewCache({
      photoId: null, metadata: { url, finalUrl: url, title: "X", provider: "x" },
    })
    const [poster, avatar] = await db.insert(schema.photos).values([{ format: "jpeg" }, { format: "jpeg" }]).returning()
    if (!poster || !avatar) throw new Error("Missing cached images")
    const imageUrl = "https://pbs.twimg.com/ext_tw_video_thumb/123/img/poster.jpg?name=medium"
    const authorPhotoUrl = "https://pbs.twimg.com/profile_images/123/inline_200x200.jpg"
    await upsertPreviewCache({
      photoId: poster.id,
      authorPhotoId: avatar.id,
      metadata: { url: url + "4", finalUrl: url + "4", provider: "x", imageUrl, authorPhotoUrl },
    })

    let available = false
    const requests: string[] = []
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const request = String(input)
      requests.push(request)
      if (request.includes("cdn.syndication.twimg.com")) return new Response(null, { status: 403 })
      if (request === imageUrl.replace("medium", "large")) return Response.redirect("https://example.org/poster")
      if (request !== url) return Response.json({})
      return new Response(available ? `<script data-tsr-stream-part="">
        router({metadata:$R[8]={focalTweetId:"123",status:"available",authorName:"Inline",screenName:"inline",
        authorAvatarUrl:"${authorPhotoUrl}",headMetadata:$R[25]={description:"Recovered post",
        image:$R[28]={isContent:!0,url:"${imageUrl.replace("medium", "large")}",preloadUrl:"${imageUrl}",width:640,height:360}}}})
        </script>` : "<title>X</title>", { headers: { "content-type": "text/html" } })
    }, { preconnect: originalFetch.preconnect })

    expect(await resolveUrlPreview(compose)).toBeNull()
    await send()
    expect(await db.select().from(schema.messageAttachments)).toHaveLength(0)
    available = true
    requests.length = 0
    await send()
    const cached = await getFreshPreviewCache(url)
    expect(cached).toMatchObject({
      id: shell.id, mediaKind: "embed", embedWidth: 640, embedHeight: 360, photoId: poster.id, authorPhotoId: avatar.id,
    })
    const attachments = await db._query.messageAttachments.findMany({ with: { linkEmbed: true } })
    expect(MessageModel.processAttachments(attachments)[0]?.linkEmbed?.description).toBe("Recovered post")
    expect(await resolveUrlPreview(compose)).toMatchObject({
      metadata: {
        author: "Inline", description: "Recovered post", mediaType: "video", imageUrl,
        media: { kind: "embed", url: "https://x.com/i/videos/tweet/123" },
        layout: { hasLargeMedia: true, showLargeMedia: true },
      },
      photoId: poster.id,
      authorPhotoId: avatar.id,
    })
    expect(requests).toEqual([url, imageUrl.replace("medium", "large")])
  })

  it("uses the single-link X/Twitter large preview policy for cached rows", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "X Preview Layout",
      ["x-preview-layout@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create X layout test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create X layout test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://x.com/inline/status/123",
    })

    const cache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://x.com/inline/status/123",
        finalUrl: "https://x.com/inline/status/123",
        siteName: "X",
        title: "Inline on X",
        provider: "generic",
        layout: {
          hasLargeMedia: true,
          showLargeMedia: false,
        },
      },
    })

    await processUrlPreview({
      message,
      previewUrl: "https://x.com/inline/status/123",
      chatId: chat.id,
      currentUserId: user.id,
      inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
    })

    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cache.id)).limit(1)
    expect(preview?.hasLargeMedia).toBe(true)
    expect(preview?.showLargeMedia).toBe(true)
  })

  it("uses the X/Twitter card policy for cached text-only rows", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "X Text Preview Layout",
      ["x-text-preview-layout@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create X text layout test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create X text layout test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://x.com/ludwig/status/2072005832716292415?s=20",
    })

    const cache = await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://x.com/ludwig/status/2072005832716292415?s=20",
        finalUrl: "https://x.com/ludwig/status/2072005832716292415?s=20",
        siteName: "X",
        title: "Ludwig (@ludwig) on X",
        description: "stream starts soon\nnew video after\n\nsee you there",
        provider: "x",
        author: "Ludwig",
      },
    })

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      throw new Error("network fetch should not run for cache hits")
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://x.com/ludwig/status/2072005832716292415?s=20",
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cache.id)).limit(1)
    expect(fetchCalls).toBe(0)
    expect(preview?.hasLargeMedia).toBe(true)
    expect(preview?.showLargeMedia).toBe(true)
  })

  it("refetches pre-fallback cached X note tweet compatibility text", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "X Note Tweet Cache",
      ["x-note-tweet-cache@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create X note tweet cache test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create X note tweet cache test chat")
    }

    const url = "https://x.com/MaximeRivest/status/2074531129646776401"
    const compatibilityText = [
      "I don't read hacker News much, someone told me my reMarkable project made it there.",
      "",
      "I don't recommend reading the comments.",
      "",
      "While it does not affect me emotionally, I was pretty baffle at how negative and suspicions people are. I have a hard time seeing the benefits of being",
    ].join("\n")
    const fullText = `${compatibilityText} soo gloomy :o`
    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: url,
    })

    const cache = await upsertPreviewCache({
      now: new Date("2026-07-09T13:02:00.000Z"),
      photoId: null,
      metadata: {
        url,
        finalUrl: url,
        siteName: "X",
        title: "Maxime Rivest (@MaximeRivest) on X",
        description: compatibilityText,
        provider: "x",
        author: "Maxime Rivest",
      },
    })
    await db
      .update(schema.urlPreviewCache)
      .set({ expiresAt: new Date("2999-01-01T00:00:00.000Z") })
      .where(eq(schema.urlPreviewCache.id, cache.id))

    const payload = {
      __typename: "Tweet",
      text: compatibilityText,
      note_tweet: {
        id: "Tm90ZVR3ZWV0UmVzdWx0czoyMDc0NTMxMTI5NTcxMzUyNTc2",
      },
      user: {
        name: "Maxime Rivest",
        screen_name: "MaximeRivest",
      },
      entities: {},
      mediaDetails: [],
    }
    const html = `
      <html>
        <body>
          <div dir="auto" class="font-chirp max-w-full whitespace-pre-wrap break-words text-text text-body font-normal">
            <span>${fullText.replaceAll("'", "&#x27;")}</span>
          </div>
        </body>
      </html>
    `
    const fetchedUrls: string[] = []
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const fetchedUrl = String(input)
      fetchedUrls.push(fetchedUrl)
      if (fetchedUrl.includes("cdn.syndication.twimg.com/tweet-result")) {
        return Response.json(payload)
      }
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: url,
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(fetchedUrls).toHaveLength(2)
    expect(fetchedUrls[0]).toContain("cdn.syndication.twimg.com/tweet-result")
    expect(fetchedUrls[1]).toBe("https://x.com/i/status/2074531129646776401")

    const attachments = await db._query.messageAttachments.findMany({ with: { linkEmbed: true } })
    const [attachment] = MessageModel.processAttachments(attachments)
    expect(attachment?.linkEmbed?.description).toBe(fullText)
  })

  it("refetches cached X article placeholders", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "X Article Cache",
      ["x-article-cache@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create X article cache test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create X article cache test chat")
    }

    const url = "https://x.com/mitchellh/status/2041566958681014418"
    const articleTitle = "The Building Block Economy"
    const articleDescription =
      "The most effective way to build software and get massive adoption is through building blocks."
    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: url,
    })

    const cache = await upsertPreviewCache({
      now: new Date("2026-08-04T19:15:00.000Z"),
      photoId: null,
      metadata: {
        url,
        finalUrl: url,
        siteName: "X",
        title: "Mitchell Hashimoto (@mitchellh) on X",
        description: "https://t.co/RZlp39Wkrf",
        provider: "x",
        author: "Mitchell Hashimoto",
      },
    })
    await db
      .update(schema.urlPreviewCache)
      .set({ expiresAt: new Date("2999-01-01T00:00:00.000Z") })
      .where(eq(schema.urlPreviewCache.id, cache.id))

    const payload = {
      __typename: "Tweet",
      text: "https://t.co/RZlp39Wkrf",
      article: {
        id: "QXJ0aWNsZUVudGl0eToyMDQxNTQ4Nzc1MzI4ODI5NDQw",
        rest_id: "2041548775328829440",
        title: articleTitle,
        preview_text: articleDescription,
      },
      user: {
        name: "Mitchell Hashimoto",
        screen_name: "mitchellh",
      },
      entities: {
        urls: [
          {
            url: "https://t.co/RZlp39Wkrf",
            expanded_url: "http://x.com/i/article/2041548775328829440",
          },
        ],
      },
    }
    const fetchedUrls: string[] = []
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      fetchedUrls.push(String(input))
      return Response.json(payload)
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: url,
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(fetchedUrls).toHaveLength(1)
    expect(fetchedUrls[0]).toContain("cdn.syndication.twimg.com/tweet-result")

    const attachments = await db._query.messageAttachments.findMany({ with: { linkEmbed: true } })
    const [attachment] = MessageModel.processAttachments(attachments)
    expect(attachment?.linkEmbed?.title).toBe(articleTitle)
    expect(attachment?.linkEmbed?.description).toBe(articleDescription)
    expect(attachment?.linkEmbed?.mediaType).toBe("article")
  })

  it("moves stale cached X profile images out of primary preview media", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "X Stale Author Image Cache",
      ["x-stale-author-image@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create stale X cache test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create stale X cache test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://x.com/inline/status/456",
    })

    const [avatar] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
    if (!avatar) {
      throw new Error("Failed to create avatar photo fixture")
    }

    const cache = await upsertPreviewCache({
      photoId: avatar.id,
      metadata: {
        url: "https://x.com/inline/status/456",
        finalUrl: "https://x.com/inline/status/456",
        siteName: "X",
        title: "Inline (@inline) on X",
        provider: "generic",
        author: "Inline",
        imageUrl: "https://pbs.twimg.com/profile_images/123/avatar_normal.jpg",
        layout: {
          hasLargeMedia: true,
          showLargeMedia: true,
        },
      },
    })

    globalThis.fetch = (async () => {
      throw new Error("refresh should fall back to stale cache")
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://x.com/inline/status/456",
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cache.id)).limit(1)
    expect(preview?.photoId).toBeNull()
    expect(preview?.authorPhotoId).toBe(avatar.id)
    expect(preview?.hasLargeMedia).toBe(false)
    expect(preview?.showLargeMedia).toBe(false)
  })

  it("reuses the canonical YouTube preview for short links without bypassing URL filtering", async () => {
    const url = "https://www.youtube.com/watch?v=abcDEF12345"
    const cache = await upsertPreviewCache({
      photoId: null,
      metadata: { url, finalUrl: url, provider: "youtube", title: "Demo video" },
    })
    expect(await getFreshPreviewCache("https://youtu.be/abcDEF12345?token=private")).toBeNull()
    expect(await getFreshPreviewCache("https://youtu.be/abcDEF12346")).toBeNull()
    expect((await getFreshPreviewCache("https://youtu.be/abcDEF12345?si=share"))?.id).toBe(cache.id)
    expect((await getFreshPreviewCache("https://www.youtube.com/shorts/abcDEF12345"))?.id).toBe(cache.id)
  })

  it("moves stale cached YouTube channel avatars out of primary preview media", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers(
      "YouTube Stale Author Image Cache",
      ["youtube-stale-author-image@example.com"],
    )
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create stale YouTube cache test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create stale YouTube cache test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://www.youtube.com/watch?v=abcDEF12345",
    })

    const [avatar] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
    if (!avatar) {
      throw new Error("Failed to create avatar photo fixture")
    }

    const cache = await upsertPreviewCache({
      photoId: avatar.id,
      metadata: {
        url: "https://www.youtube.com/watch?v=abcDEF12345",
        finalUrl: "https://www.youtube.com/watch?v=abcDEF12345",
        siteName: "YouTube",
        title: "Demo video",
        provider: "youtube",
        imageUrl: "https://yt3.ggpht.com/channel-avatar=s88-c-k-c0x00ffffff-no-rj",
        mediaType: "video",
        media: {
          kind: "embed",
          url: "https://www.youtube.com/embed/abcDEF12345",
          embedType: "iframe",
        },
        layout: {
          hasLargeMedia: true,
          showLargeMedia: true,
        },
      },
    })

    globalThis.fetch = (async () => {
      throw new Error("refresh should fall back to stale cache")
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://www.youtube.com/watch?v=abcDEF12345",
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const [preview] = await db.select().from(schema.urlPreview).where(eq(schema.urlPreview.cacheId, cache.id)).limit(1)
    expect(preview?.photoId).toBeNull()
    expect(preview?.authorPhotoId).toBe(avatar.id)
    expect(preview?.mediaKind).toBe("embed")
    expect(preview?.hasLargeMedia).toBe(true)
    expect(preview?.showLargeMedia).toBe(true)
  })

  it("skips excluded space URL previews before fetch or cache work", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("URL Preview Exclusion", ["preview-excluded@example.com"])
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create exclusion test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create exclusion test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://secure.example.com/private/page",
    })

    await db.insert(schema.spaceUrlPreviewExclusions).values({
      spaceId: space.id,
      host: "secure.example.com",
      pathPrefix: "/private",
      createdBy: user.id,
    })

    expect(await isSpaceUrlPreviewExcluded({ spaceId: space.id, url: "https://secure.example.com/private/page" })).toBe(
      true,
    )
    expect(await isSpaceUrlPreviewExcluded({ spaceId: space.id, url: "https://example.com/private/page" })).toBe(false)
    expect(await isSpaceUrlPreviewExcluded({ spaceId: space.id, url: "https://secure.example.com/public/page" })).toBe(
      false,
    )

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      throw new Error("network fetch should not run for excluded previews")
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewUrl: "https://secure.example.com/private/page",
        chatId: chat.id,
        spaceId: space.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    const attachments = await db.select().from(schema.messageAttachments)
    expect(fetchCalls).toBe(0)
    expect(attachments).toHaveLength(0)
  })

  it("adds an exclusion and removes matching previews from the current message", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("URL Preview Cleanup", ["preview-cleanup@example.com"])
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create cleanup test fixtures")
    }
    await db
      .update(schema.members)
      .set({ role: "owner" })
      .where(and(eq(schema.members.spaceId, space.id), eq(schema.members.userId, user.id)))

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create cleanup test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://private.example.com/dashboard",
    })

    await upsertPreviewCache({
      photoId: null,
      metadata: {
        url: "https://private.example.com/dashboard",
        finalUrl: "https://private.example.com/dashboard",
        siteName: "Private",
        title: "Dashboard",
        provider: "generic",
      },
    })

    await processUrlPreview({
      message,
      previewUrl: "https://private.example.com/dashboard",
      chatId: chat.id,
      spaceId: space.id,
      currentUserId: user.id,
      inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
    })

    expect(await db.select().from(schema.messageAttachments)).toHaveLength(1)

    const result = await addSpaceUrlPreviewExclusion(
      {
        spaceId: BigInt(space.id),
        host: "private.example.com",
        peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
        messageId: BigInt(message.messageId),
      },
      testUtils.functionContext({ userId: user.id, sessionId: 1 }),
    )

    if (!result.exclusion) {
      throw new Error("Expected add exclusion result")
    }
    expect(result.exclusion.host).toBe("private.example.com")
    expect(result.exclusion.createdBy).toBe(BigInt(user.id))
    expect(result.updates).toHaveLength(1)
    expect(await db.select().from(schema.messageAttachments)).toHaveLength(0)
  })

  it("does not store authenticated Notion previews in the global cache", async () => {
    const { space, users } = await testUtils.createSpaceWithMembers("Notion URL Preview", ["notion-preview@example.com"])
    const user = users[0]
    if (!space || !user) {
      throw new Error("Failed to create Notion preview test fixtures")
    }

    const chat = await testUtils.createChat(space.id, "Preview Thread", "thread", true, user.id)
    if (!chat) {
      throw new Error("Failed to create Notion preview test chat")
    }

    const message = await testUtils.createTestMessage({
      chatId: chat.id,
      fromId: user.id,
      messageId: 1,
      text: "https://www.notion.so/workspace/Roadmap-0123456789abcdef0123456789abcdef",
    })

    const token = encrypt(JSON.stringify({ data: { access_token: "notion-token" } }))
    await db.insert(schema.integrations).values({
      provider: "notion",
      spaceId: space.id,
      userId: user.id,
      accessTokenEncrypted: token.encrypted,
      accessTokenIv: token.iv,
      accessTokenTag: token.authTag,
    })

    const [previewRoute] = getPreviewRoutesFromMessage(
      "https://www.notion.so/workspace/Roadmap-0123456789abcdef0123456789abcdef",
    )
    if (!previewRoute || previewRoute.kind !== "authenticated") {
      throw new Error("Expected authenticated Notion preview route")
    }

    const fetchedUrls: string[] = []
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      fetchedUrls.push(String(url))
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer notion-token")
      expect(new Headers(init?.headers).get("Notion-Version")).toBe("2026-03-11")
      return Response.json({
        object: "page",
        properties: {
          Name: {
            type: "title",
            title: [{ plain_text: "Product roadmap" }],
          },
          Summary: {
            type: "rich_text",
            rich_text: [{ plain_text: "Launch plan and milestones." }],
          },
        },
      })
    }) as unknown as typeof fetch

    try {
      await processUrlPreview({
        message,
        previewRoute,
        chatId: chat.id,
        currentUserId: user.id,
        inputPeer: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } },
      })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(fetchedUrls).toEqual(["https://api.notion.com/v1/pages/01234567-89ab-cdef-0123-456789abcdef"])

    const cacheRows = await db.select().from(schema.urlPreviewCache)
    expect(cacheRows).toHaveLength(0)

    const [preview] = await db.select().from(schema.urlPreview).limit(1)
    if (!preview) {
      throw new Error("Expected authenticated preview row")
    }
    expect(preview.provider).toBe("notion")
    expect(preview.cacheId).toBeNull()

    const attachments = await db.select().from(schema.messageAttachments)
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.urlPreviewId).toBe(BigInt(preview.id))
  })
})
