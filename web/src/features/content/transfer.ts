/**
 * Rules for drawing a file on its way: a send's upload, or a download being
 * saved (`TransferViews`). Pure.
 */

import { formatFileSize } from "@inline/chat-ui"
import type { MessageState } from "@inline/core-protocol"
import type { DownloadProgress } from "./env"
import type { UploadSourceState } from "./sources"

/** The ring never looks empty while something is happening (`PhotoUploadProgressView.minimumFraction`). */
export const MINIMUM_RING_FRACTION = 0.04

const shownFraction = (fraction: number): number => Math.max(MINIMUM_RING_FRACTION, Math.min(1, fraction))

/** The fraction the ring shows for an upload's state: full once the bytes are all sent. */
export const uploadFraction = (state: UploadSourceState): number =>
  state.phase === "complete" || state.phase === "processing" ? 1 : shownFraction(state.fraction ?? 0)

/** The fraction the ring shows for a download. */
export const downloadFraction = ({ received, total }: DownloadProgress): number => shownFraction(total > 0 ? received / total : 0)

/** A file's size, or "1.2 MB / 5 MB" once some of it is here (the Mac's `DocumentView`). */
export const downloadSizeText = (sizeText: string, progress: DownloadProgress | undefined, locale?: string): string =>
  progress && progress.received > 0 ? `${formatFileSize(progress.received, locale)} / ${sizeText}` : sizeText

/** Whether a row in this state draws an upload control: the ring with "Cancel Upload", or "Resend". */
export const showsUpload = (state: MessageState): boolean => state === "sending" || state === "failed"
