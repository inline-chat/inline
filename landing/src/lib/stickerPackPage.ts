import { linkPage, linkPageHeaders } from "./spaceJoinPage"

const slugPattern = /^[A-Za-z0-9_-]{4,80}$/

export const stickerPackDeepLink = (slug: string): string | null =>
  slugPattern.test(slug) ? `in://stickers/${slug}` : null

/** Opens a shared sticker pack in the app. The pack itself is only shown there, to signed-in people. */
export const stickerPackPageResponse = (slug: string, includeBody = true): Response => {
  const deepLink = stickerPackDeepLink(slug)
  const page = deepLink
    ? {
        title: "Stickers on Inline",
        description: "Open this sticker pack in Inline.",
        body: `<main><h1>Open this sticker pack in Inline</h1><a href="${deepLink}">Open Inline</a><p><a href="/docs/downloads">Get Inline</a></p></main>`,
      }
    : {
        title: "Sticker pack not found · Inline",
        description: "This sticker pack link is not valid.",
        body: "<main><h1>Sticker pack not found</h1></main>",
      }
  return new Response(includeBody ? linkPage(page) : null, {
    status: deepLink ? 200 : 404,
    headers: linkPageHeaders,
  })
}
