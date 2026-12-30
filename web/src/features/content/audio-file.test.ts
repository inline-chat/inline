import { describe, expect, it } from "vitest"
import { audioFileType } from "./audio-file"

describe("audioFileType", () => {
  it("is the Mac's list: by type, else by the name's ending", () => {
    const types = (files: [mimeType: string, fileName: string][]) => files.map(([mimeType, fileName]) => audioFileType({ mimeType, fileName }))
    expect(
      types([
        ["audio/mpeg", "take"],
        ["Audio/X-M4A; codecs=mp4a.40.2", "take"],
        ["application/octet-stream", " Site visit.MP3 "],
        ["", "take 2.m4a"],
        ["audio/flac", "take.wav"],
      ]),
    ).toEqual(["audio/mpeg", "audio/mp4", "audio/mpeg", "audio/mp4", "audio/wav"])
    expect(
      types([
        ["audio/flac", "take.flac"],
        ["application/pdf", "mp3"],
        ["video/mp4", "clip.mp4"],
        ["text/plain", "about mp3.txt"],
      ]),
    ).toEqual([undefined, undefined, undefined, undefined])
  })
})
