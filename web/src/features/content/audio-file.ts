/** Which files play in their row (Mac `AudioDocumentSupport`). */

import type { DocumentInfo } from "@inline/core-protocol"

// Several names for one format; a browser is asked about the common one.
const BY_MIME: Readonly<Record<string, string>> = {
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/mp4": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
}
const BY_EXTENSION: Readonly<Record<string, string>> = { m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav" }

/** The sound's type, by the file's type or else its name; undefined for any other file. */
export const audioFileType = (file: Pick<DocumentInfo, "mimeType" | "fileName">): string | undefined => {
  const mime = file.mimeType.split(";")[0]!.trim().toLowerCase()
  if (Object.hasOwn(BY_MIME, mime)) return BY_MIME[mime]
  const extension = /\.([a-z0-9]+)$/.exec(file.fileName.trim().toLowerCase())?.[1]
  return extension !== undefined && Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension] : undefined
}
