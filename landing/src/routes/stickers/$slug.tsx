import { createFileRoute } from "@tanstack/react-router"
import { stickerPackPageResponse } from "~/lib/stickerPackPage"

// Stickers aren't announced yet, so their links don't exist on the website. Set to true at launch.
const launched: boolean = false

const respond = (slug: string, includeBody?: boolean): Response =>
  launched ? stickerPackPageResponse(slug, includeBody) : new Response(null, { status: 404 })

export const Route = createFileRoute("/stickers/$slug")({
  server: {
    handlers: {
      GET: ({ params }) => respond(params.slug),
      HEAD: ({ params }) => respond(params.slug, false),
    },
  },
})
