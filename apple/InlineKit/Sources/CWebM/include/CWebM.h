#ifndef CWEBM_H
#define CWEBM_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Reads WebM and Matroska files (libwebm) and decodes their VP8 and VP9 video (libvpx).
// Nothing here is thread-safe: use one file and one decoder per thread.

typedef enum {
  CWebMVideoCodecUnsupported = 0,
  CWebMVideoCodecVP8 = 1,
  CWebMVideoCodecVP9 = 2,
} CWebMVideoCodec;

typedef enum {
  CWebMAudioCodecNone = 0,
  CWebMAudioCodecOpus = 1,
  CWebMAudioCodecUnsupported = 2,
} CWebMAudioCodec;

typedef enum {
  CWebMTrackVideo = 0,
  CWebMTrackAudio = 1,
} CWebMTrack;

typedef struct {
  CWebMVideoCodec video_codec;
  CWebMAudioCodec audio_codec;
  // Size of the encoded picture, and its shape on screen when the pixels aren't square.
  int64_t width;
  int64_t height;
  int64_t display_width;
  int64_t display_height;
  int64_t audio_channels;
  // Sound at the start of the audio track that only primes its decoder.
  int64_t audio_codec_delay_ns;
  // Time of the first picture or sound, and of the end of the file.
  int64_t start_ns;
  int64_t end_ns;
  // The container's own color matrix (ISO 23091-4 / H.273), or 0 when it names none.
  int64_t matrix_coefficients;
} CWebMInfo;

typedef struct {
  const uint8_t *data;
  size_t size;
  // Within four hours of the file's start.
  int64_t time_ns;
  // Follows the packet before it directly. The file gives both the same time.
  bool continues;
} CWebMPacket;

typedef struct CWebMFile CWebMFile;

// Null when the file isn't WebM or Matroska, or is too damaged to read. With `measure`, it also
// reads every block's time for `end_ns`, and is null for a file the conversion would fail on: a
// damaged cluster, a recording over four hours, a track whose times jump back, or video blocks
// holding more than one picture. Without it, `end_ns` is only the file's own duration, if it gives
// one. Packets over `max_packet_bytes` are damage: `cwebm_next` gives -1 for them.
CWebMFile *cwebm_open(const char *path, bool measure, size_t max_packet_bytes, CWebMInfo *info);
void cwebm_close(CWebMFile *file);

// Reads one track's packets in order. 1: a packet, valid until the next call. 0: the end.
// -1: damaged. A file can follow only one track; open it twice to read both.
int cwebm_next(CWebMFile *file, CWebMTrack track, CWebMPacket *packet);

typedef struct CWebMDecoder CWebMDecoder;

typedef enum {
  CWebMMatrixUnknown = 0,
  CWebMMatrix601 = 1,
  CWebMMatrix709 = 2,
  CWebMMatrix2020 = 3,
} CWebMMatrix;

typedef struct {
  const uint8_t *planes[3];
  ptrdiff_t strides[3];
  int32_t width;
  int32_t height;
  int32_t chroma_shift_x;
  int32_t chroma_shift_y;
  CWebMMatrix matrix;
  bool full_range;
} CWebMPicture;

// Refuses pictures of more than `max_pixels`, before decoding when their headers give their size.
CWebMDecoder *cwebm_decoder_create(CWebMVideoCodec codec, unsigned int threads, uint64_t max_pixels);
void cwebm_decoder_destroy(CWebMDecoder *decoder);

// 1: a picture, valid until the next call. 0: nothing to show for this packet. -1: damaged, or
// a kind of VP8 or VP9 this build doesn't decode (10-bit, RGB, VP9 over 5120 pixels on a side).
// -2: a picture larger than the decoder's `max_pixels`, shown or not.
int cwebm_decoder_decode(CWebMDecoder *decoder, const CWebMPacket *packet, CWebMPicture *picture);

// Copies a picture as 4:2:0 with interleaved chroma (NV12). The planes must hold
// `width` x `height` luma and half that, rounded up, of chroma pairs.
void cwebm_picture_copy_nv12(
  const CWebMPicture *picture,
  uint8_t *luma,
  size_t luma_stride,
  uint8_t *chroma,
  size_t chroma_stride
);

// Writes a picture as premultiplied BGRA at 1/`shrink` of its size, averaging the pixels behind each
// one. The other picture's brightness is its transparency, as in WebM's alpha streams; null for none.
// `bgra` must hold `width / shrink` x `height / shrink` pixels. False when the two differ in size.
bool cwebm_picture_copy_bgra(
  const CWebMPicture *picture,
  const CWebMPicture *alpha,
  int32_t shrink,
  uint8_t *bgra,
  size_t stride
);

#ifdef __cplusplus
}
#endif

#endif
