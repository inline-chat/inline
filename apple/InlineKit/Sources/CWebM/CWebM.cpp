#include "CWebM.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <new>

#include "mkvparser/mkvparser.h"
#include "mkvparser/mkvreader.h"
#include "vpx/vp8dx.h"
#include "vpx/vpx_decoder.h"

namespace {

// More than any real packet; keeps a damaged size field from asking for gigabytes.
constexpr long kMaximumPacketBytes = 64 * 1024 * 1024;

// A damaged file can carry any time at all. These keep sums of them far from overflowing, and
// nobody sends a recording longer than a day.
constexpr long long kSecond = 1000000000;
constexpr long long kMaximumLength = 24 * 60 * 60 * kSecond;
constexpr long long kMaximumStart = 100 * 365 * kMaximumLength;

// Compressed or encrypted track data would need undoing before decoding.
bool hasEncodings(const mkvparser::Track *track) {
  return track->GetContentEncodingCount() > 0;
}

CWebMVideoCodec videoCodec(const mkvparser::Track *track) {
  const char *codec = track->GetCodecId();
  if (codec == nullptr || hasEncodings(track)) return CWebMVideoCodecUnsupported;
  if (strcmp(codec, "V_VP8") == 0) return CWebMVideoCodecVP8;
  if (strcmp(codec, "V_VP9") == 0) return CWebMVideoCodecVP9;
  return CWebMVideoCodecUnsupported;
}

CWebMAudioCodec audioCodec(const mkvparser::Track *track) {
  const char *codec = track->GetCodecId();
  if (codec == nullptr || hasEncodings(track)) return CWebMAudioCodecUnsupported;
  return strcmp(codec, "A_OPUS") == 0 ? CWebMAudioCodecOpus : CWebMAudioCodecUnsupported;
}

}  // namespace

struct CWebMFile {
  mkvparser::MkvReader reader;
  std::unique_ptr<mkvparser::Segment> segment;
  long long videoTrack = 0;
  long long audioTrack = 0;
  long long start = 0;

  // Where `cwebm_next` is: a frame within a block within a cluster.
  const mkvparser::Cluster *cluster = nullptr;
  const mkvparser::BlockEntry *entry = nullptr;
  int frame = 0;

  uint8_t *buffer = nullptr;
  size_t capacity = 0;

  ~CWebMFile() { free(buffer); }

  void rewind() {
    cluster = segment->GetFirst();
    entry = nullptr;
    frame = 0;
  }

  // Moves to the next block that belongs to `first` or `second`. 1: there is one, 0: end, -1: damaged.
  int nextBlock(long long first, long long second) {
    while (cluster != nullptr && !cluster->EOS()) {
      const mkvparser::BlockEntry *next = nullptr;
      const long status = entry == nullptr ? cluster->GetFirst(next) : cluster->GetNext(entry, next);
      if (status < 0) return -1;
      if (next == nullptr || next->EOS()) {
        cluster = segment->GetNext(cluster);
        entry = nullptr;
        continue;
      }
      entry = next;
      frame = 0;
      const mkvparser::Block *block = entry->GetBlock();
      if (block == nullptr) return -1;
      const long long track = block->GetTrackNumber();
      if (track == first || track == second) return 1;
    }
    return 0;
  }
};

CWebMFile *cwebm_open(const char *path, CWebMInfo *info) {
  *info = {};
  std::unique_ptr<CWebMFile> file(new (std::nothrow) CWebMFile);
  if (!file || file->reader.Open(path) != 0) return nullptr;

  long long position = 0;
  mkvparser::EBMLHeader header;
  if (header.Parse(&file->reader, position) < 0) return nullptr;

  mkvparser::Segment *segment = nullptr;
  const long long created = mkvparser::Segment::CreateInstance(&file->reader, position, segment);
  file->segment.reset(segment);
  if (created != 0 || segment == nullptr || segment->Load() < 0) return nullptr;

  const mkvparser::Tracks *tracks = segment->GetTracks();
  if (tracks == nullptr) return nullptr;
  for (unsigned long i = 0; i < tracks->GetTracksCount(); ++i) {
    const mkvparser::Track *track = tracks->GetTrackByIndex(i);
    if (track == nullptr) continue;
    if (track->GetType() == mkvparser::Track::kVideo && file->videoTrack == 0) {
      const auto *video = static_cast<const mkvparser::VideoTrack *>(track);
      file->videoTrack = video->GetNumber();
      info->video_codec = videoCodec(video);
      info->width = video->GetWidth();
      info->height = video->GetHeight();
      // Units 0 (pixels) and 3 (aspect ratio) both give the shape; the others are physical sizes.
      if (video->GetDisplayUnit() == 0 || video->GetDisplayUnit() == 3) {
        info->display_width = video->GetDisplayWidth();
        info->display_height = video->GetDisplayHeight();
      }
      const mkvparser::Colour *colour = video->GetColour();
      if (colour != nullptr && colour->matrix_coefficients != mkvparser::Colour::kValueNotPresent) {
        info->matrix_coefficients = colour->matrix_coefficients;
      }
    } else if (track->GetType() == mkvparser::Track::kAudio && file->audioTrack == 0) {
      const auto *audio = static_cast<const mkvparser::AudioTrack *>(track);
      file->audioTrack = audio->GetNumber();
      info->audio_codec = audioCodec(audio);
      info->audio_channels = audio->GetChannels();
      info->audio_codec_delay_ns = static_cast<int64_t>(std::min<unsigned long long>(audio->GetCodecDelay(), kSecond));
    }
  }
  if (file->videoTrack == 0) return nullptr;

  file->rewind();
  if (file->nextBlock(file->videoTrack, file->audioTrack) != 1) return nullptr;
  file->start = file->entry->GetBlock()->GetTime(file->cluster);
  if (file->start < -kMaximumLength || file->start > kMaximumStart) return nullptr;
  info->start_ns = file->start;
  file->rewind();

  // Recordings made in a browser often have no duration of their own, so look at the last block too.
  const long long latest = file->start + kMaximumLength;
  long long end = segment->GetDuration();
  if (end > latest) end = file->start;
  const mkvparser::Cluster *last = segment->GetLast();
  if (last != nullptr && !last->EOS()) end = std::max(end, last->GetLastTime());
  info->end_ns = std::min(std::max(end, file->start), latest);
  return file.release();
}

void cwebm_close(CWebMFile *file) { delete file; }

int cwebm_next(CWebMFile *file, CWebMTrack track, CWebMPacket *packet) {
  const long long number = track == CWebMTrackVideo ? file->videoTrack : file->audioTrack;
  if (number == 0) return 0;

  if (file->entry == nullptr || file->frame >= file->entry->GetBlock()->GetFrameCount()) {
    const int status = file->nextBlock(number, number);
    if (status != 1) return status;
    if (file->entry->GetBlock()->GetFrameCount() < 1) return -1;
  }
  const mkvparser::Block *block = file->entry->GetBlock();
  const long long time = block->GetTime(file->cluster);
  if (time < file->start - kMaximumLength || time > file->start + kMaximumLength) return -1;
  packet->time_ns = time;
  packet->continues = file->frame > 0;
  const mkvparser::Block::Frame &frame = block->GetFrame(file->frame++);
  if (frame.len <= 0 || frame.len > kMaximumPacketBytes) return -1;

  const size_t size = static_cast<size_t>(frame.len);
  if (size > file->capacity) {
    auto *grown = static_cast<uint8_t *>(realloc(file->buffer, size));
    if (grown == nullptr) return -1;
    file->buffer = grown;
    file->capacity = size;
  }
  if (frame.Read(&file->reader, file->buffer) != 0) return -1;

  packet->data = file->buffer;
  packet->size = size;
  return 1;
}

struct CWebMDecoder {
  vpx_codec_ctx_t context;
};

CWebMDecoder *cwebm_decoder_create(CWebMVideoCodec codec, unsigned int threads) {
  if (codec == CWebMVideoCodecUnsupported) return nullptr;
  std::unique_ptr<CWebMDecoder> decoder(new (std::nothrow) CWebMDecoder);
  if (!decoder) return nullptr;
  vpx_codec_iface_t *interface = codec == CWebMVideoCodecVP8 ? vpx_codec_vp8_dx() : vpx_codec_vp9_dx();
  const vpx_codec_dec_cfg_t config = {threads, 0, 0};
  if (vpx_codec_dec_init(&decoder->context, interface, &config, 0) != VPX_CODEC_OK) return nullptr;
  return decoder.release();
}

void cwebm_decoder_destroy(CWebMDecoder *decoder) {
  if (decoder == nullptr) return;
  vpx_codec_destroy(&decoder->context);
  delete decoder;
}

int cwebm_decoder_decode(CWebMDecoder *decoder, const CWebMPacket *packet, CWebMPicture *picture) {
  if (vpx_codec_decode(&decoder->context, packet->data, static_cast<unsigned int>(packet->size), nullptr, 0) !=
      VPX_CODEC_OK) {
    return -1;
  }
  const vpx_image_t *image = nullptr;
  vpx_codec_iter_t iterator = nullptr;
  while (const vpx_image_t *next = vpx_codec_get_frame(&decoder->context, &iterator)) image = next;
  if (image == nullptr) return 0;

  switch (image->fmt) {
    case VPX_IMG_FMT_I420:
    case VPX_IMG_FMT_I422:
    case VPX_IMG_FMT_I440:
    case VPX_IMG_FMT_I444:
      break;
    default:
      return -1;
  }
  switch (image->cs) {
    case VPX_CS_SRGB:
      return -1;
    case VPX_CS_BT_601:
    case VPX_CS_SMPTE_170:
      picture->matrix = CWebMMatrix601;
      break;
    case VPX_CS_BT_709:
      picture->matrix = CWebMMatrix709;
      break;
    case VPX_CS_BT_2020:
      picture->matrix = CWebMMatrix2020;
      break;
    default:
      picture->matrix = CWebMMatrixUnknown;
  }
  for (int plane = 0; plane < 3; ++plane) {
    picture->planes[plane] = image->planes[plane];
    picture->strides[plane] = image->stride[plane];
  }
  picture->width = static_cast<int32_t>(image->d_w);
  picture->height = static_cast<int32_t>(image->d_h);
  picture->chroma_shift_x = static_cast<int32_t>(image->x_chroma_shift);
  picture->chroma_shift_y = static_cast<int32_t>(image->y_chroma_shift);
  picture->full_range = image->range == VPX_CR_FULL_RANGE;
  return picture->width > 0 && picture->height > 0 ? 1 : -1;
}

void cwebm_picture_copy_nv12(
  const CWebMPicture *picture,
  uint8_t *luma,
  size_t luma_stride,
  uint8_t *chroma,
  size_t chroma_stride
) {
  const int width = picture->width;
  const int height = picture->height;
  for (int y = 0; y < height; ++y) {
    memcpy(luma + y * luma_stride, picture->planes[0] + y * picture->strides[0], static_cast<size_t>(width));
  }

  const int outputWidth = (width + 1) / 2;
  const int outputHeight = (height + 1) / 2;
  if (picture->chroma_shift_x == 1 && picture->chroma_shift_y == 1) {
    for (int y = 0; y < outputHeight; ++y) {
      const uint8_t *u = picture->planes[1] + y * picture->strides[1];
      const uint8_t *v = picture->planes[2] + y * picture->strides[2];
      uint8_t *out = chroma + y * chroma_stride;
      for (int x = 0; x < outputWidth; ++x) {
        out[2 * x] = u[x];
        out[2 * x + 1] = v[x];
      }
    }
    return;
  }

  // 4:2:2, 4:4:0 and 4:4:4: average the two or four chroma samples behind each output one.
  const int sourceWidth = picture->chroma_shift_x == 1 ? outputWidth : width;
  const int sourceHeight = picture->chroma_shift_y == 1 ? outputHeight : height;
  for (int y = 0; y < outputHeight; ++y) {
    const int top = picture->chroma_shift_y == 1 ? y : 2 * y;
    const int bottom = picture->chroma_shift_y == 1 ? y : std::min(top + 1, sourceHeight - 1);
    uint8_t *out = chroma + y * chroma_stride;
    for (int x = 0; x < outputWidth; ++x) {
      const int left = picture->chroma_shift_x == 1 ? x : 2 * x;
      const int right = picture->chroma_shift_x == 1 ? x : std::min(left + 1, sourceWidth - 1);
      for (int plane = 1; plane <= 2; ++plane) {
        const uint8_t *upper = picture->planes[plane] + top * picture->strides[plane];
        const uint8_t *lower = picture->planes[plane] + bottom * picture->strides[plane];
        out[2 * x + plane - 1] =
          static_cast<uint8_t>((upper[left] + upper[right] + lower[left] + lower[right] + 2) / 4);
      }
    }
  }
}
