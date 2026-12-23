import { createFileRoute } from "@tanstack/react-router"
import { stickerPackPageResponse } from "~/lib/stickerPackPage"

export const Route = createFileRoute("/stickers/$slug")({
  server: {
    handlers: {
      GET: ({ params }) => stickerPackPageResponse(params.slug),
      HEAD: ({ params }) => stickerPackPageResponse(params.slug, false),
    },
  },
})
