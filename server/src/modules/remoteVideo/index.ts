import {
  MessageEntity_Type, type InputMediaRemoteVideo, type Message, type MessageEntities, type MessageEntity, type RemoteVideo,
} from "@inline-chat/protocol/core"
import { getServerConfig } from "@in/server/modules/serverConfig"
import { RealtimeRpcError } from "@in/server/realtime/errors"

type Site = {
  /** What clients get as `provider`. */
  id: string
  /** Where its files are. A viewer's device calls these, so they are only ever sites we chose. */
  fileHosts: readonly string[]
  /** What its IDs look like. Clients put them in its addresses. */
  videoId: RegExp
  /** The page of a video. */
  page: (videoId: string) => string
  /** Whether new videos from it may be sent. The ones already sent stay. */
  isOn: () => Promise<boolean>
}

export const isKlipyOn = async (): Promise<boolean> => (await getServerConfig("gifs.klipy")).value === "on"

const SITES: readonly Site[] = [
  {
    id: "klipy",
    fileHosts: ["static.klipy.com", "static1.klipy.com", "static2.klipy.com"],
    videoId: /^[\w-]{1,200}$/,
    page: (videoId) => `https://klipy.com/gifs/${videoId}`,
    isOn: isKlipyOn,
  },
]

const MAX_URL_LENGTH = 2048
const MAX_SIDE = 8192
const MAX_DURATION = 60 * 60
const MAX_TITLE_LENGTH = 200

const isHostedBy = (value: string, hosts: readonly string[]): boolean => {
  if (value.length > MAX_URL_LENGTH) return false
  const url = URL.parse(value)
  return url !== null && url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash &&
    hosts.includes(url.hostname) && url.href === value
}

const isWithin = (value: number, low: number, high: number): boolean => Number.isInteger(value) && value >= low && value <= high

/**
 * Checks a remote video a client wants to send, or saved a copy of, and works out its site and page. Nothing is
 * fetched: what the file really holds isn't known.
 */
export async function checkRemoteVideo(video: InputMediaRemoteVideo): Promise<RemoteVideo & { providerId: string }> {
  const site = SITES.find((candidate) => isHostedBy(video.url, candidate.fileHosts))
  if (!site || !await site.isOn()) {
    throw RealtimeRpcError.BadRequestWithReason("Videos from this site can't be used.")
  }
  if (
    !new URL(video.url).pathname.toLowerCase().endsWith(".mp4") ||
    !isWithin(video.w, 1, MAX_SIDE) || !isWithin(video.h, 1, MAX_SIDE) ||
    (video.duration !== undefined && !isWithin(video.duration, 0, MAX_DURATION)) ||
    (video.stillUrl !== undefined && !isHostedBy(video.stillUrl, site.fileHosts)) ||
    !video.providerId || !site.videoId.test(video.providerId)
  ) {
    throw RealtimeRpcError.BadRequest()
  }
  return {
    url: video.url, w: video.w, h: video.h, duration: video.duration, isAnimated: video.isAnimated,
    stillUrl: video.stillUrl, pageUrl: site.page(video.providerId),
    title: Array.from(video.title?.trim() ?? "").slice(0, MAX_TITLE_LENGTH).join("") || undefined,
    provider: site.id, providerId: video.providerId,
  }
}

/** The link that stands for a remote video wherever it can't be shown. */
const linkOf = (video: RemoteVideo): string => video.pageUrl ?? video.url

type StoredText = {
  text?: string | null | undefined
  entities?: MessageEntities | null | undefined
  blockContent?: unknown
  remoteVideo?: RemoteVideo | null | undefined
}

function addLink(text: string | null | undefined, entities: MessageEntities | null | undefined, video: RemoteVideo) {
  const own = text ? `${text}\n` : ""
  const link: MessageEntity = {
    type: MessageEntity_Type.URL, offset: BigInt(own.length), length: BigInt(linkOf(video).length), entity: { oneofKind: undefined },
  }
  return { text: own + linkOf(video), entities: { entities: [...entities?.entities ?? [], link] } }
}

/**
 * A stored message as readers that only know text get it: with its remote video's link on the last line. Blocks
 * would be shown in place of that text, so there are none.
 */
export const withRemoteVideoLink = <M extends StoredText>(message: M): M => message.remoteVideo
  ? { ...message, ...addLink(message.text, message.entities, message.remoteVideo), blockContent: null }
  : message

/** Adds a remote video to an encoded message, in the same way. */
export function withRemoteVideo(message: Message, video: RemoteVideo | null): Message {
  if (!video) return message
  const { text, entities } = addLink(message.message, message.entities, video)
  return { ...message, remoteVideo: video, message: text, entities, blockContent: undefined }
}

/** Text a client sent for a message with a remote video, without the link that readers of only text are shown. */
export function withoutRemoteVideoLink(
  text: string, entities: MessageEntities | undefined, video: RemoteVideo,
): { text: string; entities: MessageEntities | undefined } {
  const link = linkOf(video)
  const isSpace = (at: number): boolean => at >= 0 && at < text.length && /\s/.test(text[at]!)
  const isAlone = (at: number): boolean =>
    (at === 0 || isSpace(at - 1)) && (at + link.length === text.length || isSpace(at + link.length))
  let start = text.lastIndexOf(link)
  while (start > 0 && !isAlone(start)) start = text.lastIndexOf(link, start - 1)
  if (start < 0 || !isAlone(start)) return { text, entities }

  // The space after it goes too, or the space before it when nothing follows.
  let end = start + link.length
  while (isSpace(end)) end++
  if (end === text.length) while (isSpace(start - 1)) start--
  const moved = (at: number): number => at <= start ? at : at >= end ? at - (end - start) : start
  return {
    text: text.slice(0, start) + text.slice(end),
    entities: entities && {
      entities: entities.entities.flatMap((entity) => {
        const from = moved(Number(entity.offset))
        const length = moved(Number(entity.offset + entity.length)) - from
        return length > 0 ? [{ ...entity, offset: BigInt(from), length: BigInt(length) }] : []
      }),
    },
  }
}
