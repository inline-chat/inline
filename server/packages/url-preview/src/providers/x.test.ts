import { describe, expect, it } from "bun:test"
import { fetchUrlPreview, isXStatusUrl, type FetchImpl, type PreviewDiagnostic } from "../index.js"

const lookup = async () => [{ address: "93.184.216.34", family: 4 }]
const id = "2070457314524459100"
const url = `https://x.com/inline/status/${id}`
const avatar = "https://pbs.twimg.com/profile_images/123/inline_normal.jpg"
const poster = "https://pbs.twimg.com/amplify_video_thumb/123/img/poster?format=webp&name=large"
const photo = "https://pbs.twimg.com/media/photo?format=webp&name=large"

// Reduced from the public card page. The Open Graph image contains a rendered
// screenshot of the whole tweet, while headMetadata has the actual attachment.
function cardHtml(description: string, imageUrl?: string, article = false) {
  return `<html><head>
    <meta property="og:url" content="${url}">
    <meta property="og:title" content="Inline (@inline) on X">
    <meta property="og:type" content="article">
    <meta property="og:description" content="">
    <meta property="og:image" content="https://jf.x.com/images/post/${id}.png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    </head><body>
    <script nonce="fixture" data-tsr-stream-part="">$_TSR.init()</script>
    <script nonce="fixture" data-tsr-stream-part="">(self.$R=router({
      focalTweetId:"${id}",metadata:$R[8]={authorAvatarUrl:"${avatar}",
      authorDescription:$R[9]={text:"bio",entities:$R[10]=[{indices:[0,1],id:void 0}],other:$R[10]},
      authorName:"Inline",focalTweetId:"${id}",hasArticle:${article ? "!0" : "!1"},
      headMetadata:$R[25]={bodyText:"truncated https://t.co/attachment",canonicalUrl:"${url}",
      description:${JSON.stringify(description)},image:$R[28]={alt:void 0,height:964,isContent:${imageUrl ? "!0" : "!1"},
      preloadUrl:"${imageUrl?.replace("large", "medium") ?? avatar}",url:"${imageUrl ?? avatar}",width:1714},
      isArticle:${article ? "!0" : "!1"}},screenName:"inline",status:"available",text:"truncated"},
      isSinglePost:!0}));$_TSR.e()</script></body></html>`
}

function html(body: string) {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
}

const post = {
  url,
  author_name: "Inline",
  author_url: "https://x.com/inline",
  html: `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">It&#39;s live &amp; ready!<br><br>See
    <a href="https://t.co/docs">inline.chat</a> <a href="https://t.co/photo">pic.twitter.com/photo</a></p>
    &mdash; Inline (@inline) <a href="${url}">June 26, 2026</a></blockquote>
    <script src="https://platform.twitter.com/widgets.js"></script>`,
}

describe("X post previews", () => {
  it("recognizes web status and media links without accepting partial IDs or lookalike domains", () => {
    expect(isXStatusUrl(`https://twitter.com/i/web/status/${id}?s=20`)).toBe(true)
    expect(isXStatusUrl(`https://mobile.twitter.com/inline/statuses/${id}/photo/1`)).toBe(true)
    expect(isXStatusUrl(`https://x.com/i/status/${id}/video/1`)).toBe(true)
    expect(isXStatusUrl(`${url}garbage`)).toBe(false)
    expect(isXStatusUrl(`https://x.com.example.org/inline/status/${id}`)).toBe(false)
  })

  it("extracts the original video poster and player across a canonical status redirect", async () => {
    const shared = `https://mobile.twitter.com/i/web/status/${id}/video/1?s=20&t=private`
    const requests: string[] = []
    const agents: string[] = []
    const preview = await fetchUrlPreview(shared, {
      lookup,
      fetchImpl: async (input, init) => {
        requests.push(String(input))
        if (new URL(input).hostname === "cdn.syndication.twimg.com") return new Response(null, { status: 403 })
        const agent = new Headers(init?.headers).get("user-agent") ?? ""
        agents.push(agent)
        if (!agent.includes("facebookexternalhit/1.1")) return html("<title>X</title>")
        if (String(input) !== url) return Response.redirect(url, 307)
        return html(cardHtml("First line\n\nSecond line", poster))
      },
    })
    expect(requests.slice(1)).toEqual([`https://x.com/i/status/${id}`, url])
    expect(requests.join(" ")).not.toContain("private")
    expect(agents.every((agent) => agent.startsWith("InlineUrlPreview/"))).toBe(true)
    expect(preview).toMatchObject({
      url: shared, finalUrl: shared, provider: "x", author: "Inline", title: "Inline (@inline) on X",
      authorPhotoUrl: avatar.replace("_normal", "_200x200"),
      description: "First line\n\nSecond line",
      imageUrl: poster, fallbackImageUrls: [poster.replace("large", "medium")], mediaType: "video",
      media: { kind: "embed", embedType: "iframe", url: `https://x.com/i/videos/tweet/${id}`, width: 1714, height: 964 },
    })
  })

  it("preserves multiline notes and treats script-like post text as plain text", async () => {
    const description = 'A "quote", } {, !0, $R[7]=, void 0, status:"deleted" 📝\n\n' + "abc ".repeat(65) + "last line"
    const preview = await fetchUrlPreview(url, {
      lookup,
      fetchImpl: async (input) => String(input) === url ? html(cardHtml(description, photo)) : Response.json({}),
    })
    expect(preview).toMatchObject({
      description, imageUrl: photo, mediaType: "image", media: { kind: "photo", width: 1714, height: 964, url: photo },
    })
  })

  it("can reconstruct a card without router data or a working JSON endpoint", async () => {
    const requests: string[] = []
    const preview = await fetchUrlPreview(url, {
      lookup,
      fetchImpl: async (input) => {
        requests.push(new URL(input).hostname)
        if (String(input) !== url) return new Response(null, { status: 503 })
        return html(`<meta property="og:url" content="${url}">
          <title>Inline on X: &quot;First line\n\nPhotos &amp; text&quot; / X</title>
          <meta property="og:title" content="Inline (@inline) on X">
          <meta property="og:image" content="https://jf.x.com/images/post/${id}.png">
          <meta property="og:image:width" content="1200">
          <meta property="og:image:height" content="630">
          <link rel="preload" as="image" href="https://example.org/ad.jpg">
          <link rel="preload" as="image" imageSrcSet="https://pbs.twimg.com/media/photo?format=webp&amp;name=small 680w,
            https://pbs.twimg.com/media/photo?format=webp&amp;name=large 2048w">
          <img alt="Inline" src="${avatar}">`)
      },
    })
    expect(requests).toEqual(["cdn.syndication.twimg.com", "x.com"])
    expect(preview).toMatchObject({
      author: "Inline", authorPhotoUrl: avatar.replace("_normal", "_200x200"),
      description: "First line\n\nPhotos & text", imageUrl: photo, media: { kind: "photo", url: photo },
    })
    if (preview?.media?.kind !== "photo") throw new Error("Missing photo")
    expect(preview.media.width).toBeUndefined()
  })

  it("keeps the X page bounded and refuses a title and preload with no matching canonical ID", async () => {
    const page = `<title>Inline on X: &quot;Wrong post&quot; / X</title>
      <link rel="preload" href="${poster}" as="image">
      <meta property="og:title" content="Inline (@inline) on X">`
    const preview = await fetchUrlPreview(url, {
      lookup,
      maxHtmlBytes: page.length,
      fetchImpl: async (input) => String(input) === url ? html(page + cardHtml("Out of bounds")) : Response.json({}),
    })
    expect(preview).toBeNull()
  })

  it("avoids repeated blocked syndication requests and keeps avatars out of text-only cards", async () => {
    const requests: string[] = []
    const fetchImpl: FetchImpl = async (input) => {
      requests.push(new URL(input).hostname)
      return String(input) === url ? html(cardHtml("text only")) : new Response(null, { status: 429 })
    }
    for (let i = 0; i < 2; i++) {
      const preview = await fetchUrlPreview(url, { lookup, fetchImpl })
      expect(preview?.description).toBe("text only")
      expect(preview?.authorPhotoUrl).toBe(avatar.replace("_normal", "_200x200"))
      expect(preview?.imageUrl).toBeUndefined()
      expect(preview?.fallbackImageUrls).toBeUndefined()
      expect(preview?.media).toBeUndefined()
      expect(preview?.mediaType).toBeUndefined()
    }
    expect(requests).toEqual(["cdn.syndication.twimg.com", "x.com", "x.com"])
  })

  it("reads article summaries only from the same public X article and retains the headline on failure", async () => {
    const articleUrl = `https://x.com/inline/article/${id}`
    for (const matched of [true, false]) {
      const requests: string[] = []
      const preview = await fetchUrlPreview(url, {
        lookup,
        fetchImpl: async (input) => {
          requests.push(String(input))
          if (String(input) === url) return html(cardHtml("Headline", undefined, true))
          if (String(input) !== articleUrl) return Response.json({})
          return html(`<meta property="og:url" content="${matched ? articleUrl : articleUrl + "0"}">
            <meta property="og:title" content="Headline">
            <meta property="og:description" content="Article summary">
            <meta property="og:image" content="${photo}">
            <meta property="og:image:width" content="900">
            <meta property="og:image:height" content="500">`)
        },
      })
      expect(requests.slice(1)).toEqual([url, articleUrl])
      expect(preview).toMatchObject({ title: "Headline", author: "Inline", mediaType: "article" })
      expect(preview?.description).toBe(matched ? "Article summary" : undefined)
      expect(preview?.imageUrl).toBe(matched ? photo : undefined)
      expect(preview?.media).toEqual(matched ? { kind: "photo", url: photo, width: 900, height: 500 } : undefined)
    }
  })

  it("rejects cross-origin and different-post redirects before resolving them", async () => {
    for (const location of ["https://example.org/status/1", "https://x.com/inline/status/42", "https://x.com/login"]) {
      const hosts: string[] = []
      const preview = await fetchUrlPreview(url, {
        lookup: async (host) => { hosts.push(host); return lookup() },
        fetchImpl: async (input) => String(input) === url ? Response.redirect(location) : Response.json({}),
      })
      expect(hosts).toEqual(["cdn.syndication.twimg.com", "x.com", "publish.x.com"])
      expect(preview).toBeNull()
    }
  })

  it("never passes non-X images, avatars or video streams to the client or downloader", async () => {
    const other = "https://pbs.twimg.com.example.org/media/123"
    for (const source of ["page", "syndication"]) {
      const preview = await fetchUrlPreview(url, {
        lookup,
        fetchImpl: async (input) => {
          if (String(input) === url) return html(cardHtml("Only text", other).replaceAll(avatar, other))
          return Response.json(source === "page" ? {} : {
            __typename: "Tweet", text: "Only text", user: { name: "Inline", profile_image_url_https: other },
            video: { poster: other, variants: [{ src: "https://example.org/movie.mp4", type: "video/mp4" }] },
          })
        },
      })
      expect(preview?.description).toBe("Only text")
      expect(preview?.media).toBeUndefined()
      expect(preview?.authorPhotoUrl).toBeUndefined()
      expect(preview?.imageUrl).toBeUndefined()
      expect(preview?.fallbackImageUrls).toBeUndefined()
    }
  })

  it("falls back to X oEmbed for unparseable router data without using the screenshot or error page", async () => {
    for (const page of [
      cardHtml("untrusted").replace('status:"available"', "status:window.getData()"),
      cardHtml("different post").replaceAll(id, "123"),
      '<meta property="og:title" content="Post Not Found - X | 404 Error">',
    ]) {
      const preview = await fetchUrlPreview(url, {
        lookup,
        fetchImpl: async (input) => {
          if (String(input) === url) return html(page)
          return Response.json(new URL(input).hostname === "publish.x.com" ? post : {})
        },
      })
      expect(preview?.description).toStartWith("It's live")
      expect(preview?.imageUrl).toBeUndefined()
    }
  })

  it("recovers a public post after syndication returns 403, without forwarding share parameters", async () => {
    const shared = `https://mobile.twitter.com/i/web/status/${id}?s=20&t=private`
    const requests: URL[] = []
    const diagnostics: PreviewDiagnostic[] = []
    const preview = await fetchUrlPreview(shared, {
      lookup,
      onDiagnostic: (event) => diagnostics.push(event),
      fetchImpl: async (input) => {
        const request = new URL(input)
        requests.push(request)
        if (request.hostname === "publish.x.com") return Response.json(post)
        if (request.hostname === "cdn.syndication.twimg.com") {
          return Response.json({ error: "Forbidden." }, { status: 403 })
        }
        return new Response("<title>X</title>", { headers: { "content-type": "text/html" } })
      },
    })
    expect(preview).toMatchObject({
      url: shared,
      finalUrl: shared,
      provider: "x",
      siteName: "X",
      title: "Inline (@inline) on X",
      author: "Inline",
      description: "It's live & ready!\n\nSee\ninline.chat",
      layout: { hasLargeMedia: true, showLargeMedia: true },
    })
    const embed = requests.find((request) => request.hostname === "publish.x.com")
    expect(embed?.pathname).toBe("/oembed")
    expect(embed?.searchParams.get("url")).toBe(`https://x.com/i/status/${id}`)
    expect(embed?.searchParams.get("omit_script")).toBe("true")
    expect(embed?.searchParams.get("hide_thread")).toBe("true")
    expect(requests.map(String).join(" ")).not.toContain("private")
    expect(JSON.stringify(diagnostics)).not.toContain(id)
    expect(JSON.stringify(diagnostics)).not.toContain("private")
  })

  it("honors configured text limits on the oEmbed fallback", async () => {
    const preview = await fetchUrlPreview(url, {
      lookup,
      maxTitleLength: 10,
      maxDescriptionLength: 8,
      fetchImpl: async (input) => new URL(input).hostname === "publish.x.com"
        ? Response.json(post)
        : Response.json({}),
    })
    expect(preview?.title).toBe("Inline (@…")
    expect(preview?.description).toBe("It's li…")
  })

  it("does not turn mismatched posts or the logged-out X shell into cached cards", async () => {
    const preview = await fetchUrlPreview(url, {
      lookup,
      fetchImpl: async (input) => {
        switch (new URL(input).hostname) {
          case "cdn.syndication.twimg.com": return Response.json({ __typename: "Tweet", id_str: "42", text: "Wrong" })
          case "publish.x.com": return Response.json({ ...post, url: "https://x.com/inline/status/42" })
          default: return new Response("<html><title>X</title></html>", { headers: { "content-type": "text/html" } })
        }
      },
    })
    expect(preview).toBeNull()
  })

  it("stops at explicit tombstones", async () => {
    const hosts: string[] = []
    const preview = await fetchUrlPreview(url, {
      lookup,
      fetchImpl: async (input) => {
        const host = new URL(input).hostname
        hosts.push(host)
        return host === "cdn.syndication.twimg.com"
          ? Response.json({ __typename: "TweetTombstone" })
          : new Response("<title>X</title>", { headers: { "content-type": "text/html" } })
      },
    })
    expect(hosts).toEqual(["cdn.syndication.twimg.com"])
    expect(preview).toBeNull()
  })

  it("stops when X reports that a post is unavailable, even if a stale oEmbed response exists", async () => {
    for (const response of [
      new Response(null, { status: 404 }),
      new Response(null, { status: 410 }),
      html(cardHtml("Stale", photo).replace('status:"available"', 'status:"unavailable"')),
    ]) {
      const hosts: string[] = []
      const preview = await fetchUrlPreview(url, {
        lookup,
        fetchImpl: async (input) => {
          const host = new URL(input).hostname
          hosts.push(host)
          if (host === "x.com") return response
          return Response.json(host === "publish.x.com" ? post : {})
        },
      })
      expect(hosts).toEqual(["cdn.syndication.twimg.com", "x.com"])
      expect(preview).toBeNull()
    }
  })
})
