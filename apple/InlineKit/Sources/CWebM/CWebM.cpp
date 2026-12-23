#include "CWebM.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <new>

#include "common/webmids.h"
#include "mkvparser/mkvparser.h"
#include "mkvparser/mkvreader.h"
#include "vpx/vp8dx.h"
#include "vpx/vpx_decoder.h"
#include "vpx/vpx_frame_buffer.h"

namespace {

// Real clusters hold a few thousand frames: the 32 seconds a cluster can span of 2.5 ms sound with
// 60 fps video is 15,000. The parser keeps every frame of the cluster it is in, and a laced block
// holds up to 256 of them, so the frames are what is counted.
constexpr long kMaximumClusterFrames = 1 << 15;

// A damaged file can carry any time at all. These keep sums of them far from overflowing, and a jump
// in the times from becoming hours of silence. Longer recordings are sent as files.
constexpr long long kSecond = 1000000000;
constexpr long long kMaximumLength = 4 * 60 * 60 * kSecond;
constexpr long long kMaximumStart = 100LL * 365 * 24 * 60 * 60 * kSecond;

// A track whose times go back further than this restarted its clock. Following the times would
// silently cut the video short, so the file is sent as it is instead.
constexpr long long kMaximumStepBack = kSecond;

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

  // Where `cwebm_next` is: a frame within a block within a cluster. The file parses its own copy of
  // one cluster at a time and drops it when it moves on. mkvparser's segment would keep every block
  // of every cluster until the file is closed, and a small file with many of them would take
  // gigabytes.
  std::unique_ptr<mkvparser::Cluster> cluster;
  long long clusterEnd = 0;
  long clusterCount = 0;
  long frameCount = 0;
  const mkvparser::BlockEntry *entry = nullptr;
  int frame = 0;

  // Larger packets are damage, or a file made to take memory.
  long maxPacketBytes = 0;
  uint8_t *buffer = nullptr;
  size_t capacity = 0;

  ~CWebMFile() { free(buffer); }

  // Back to the start of the segment: the walk passes over its headers to the first cluster.
  void rewind() {
    cluster.reset();
    clusterEnd = segment->m_start;
    clusterCount = 0;
    entry = nullptr;
    frame = 0;
  }

  long long time() const { return entry->GetBlock()->GetTime(cluster.get()); }

  // Opens the next cluster, passing over the file's other elements. 1: there is one, 0: end,
  // -1: damaged.
  int openCluster() {
    long long total = 0;
    long long available = 0;
    if (reader.Length(&total, &available) < 0) return -1;
    const long long end = segment->m_size < 0 ? total : std::min(total, segment->m_start + segment->m_size);
    long long position = clusterEnd;
    while (position < end) {
      long idLength = 0;
      const long long id = mkvparser::ReadID(&reader, position, idLength);
      if (id < 0 || position + idLength >= end) return -1;
      long sizeLength = 0;
      const long long size = mkvparser::ReadUInt(&reader, position + idLength, sizeLength);
      if (size < 0) return -1;
      if (id == libwebm::kMkvCluster) {
        cluster.reset(mkvparser::Cluster::Create(segment.get(), clusterCount++, position - segment->m_start));
        frameCount = 0;
        entry = nullptr;
        return cluster ? 1 : -1;
      }
      // Only a cluster may leave its size open: nothing else says where it ends.
      if (size == (1LL << (7 * sizeLength)) - 1) return -1;
      position += idLength + sizeLength + size;
      if (position > end) return -1;
    }
    return 0;
  }

  // Moves to the next block that belongs to `first` or `second`. 1: there is one, 0: end, -1: damaged.
  int nextBlock(long long first, long long second) {
    for (;;) {
      if (!cluster) {
        const int status = openCluster();
        if (status != 1) return status;
      }
      const mkvparser::BlockEntry *next = nullptr;
      const long status = entry == nullptr ? cluster->GetFirst(next) : cluster->GetNext(entry, next);
      if (status < 0) return -1;
      if (next == nullptr || next->EOS()) {
        // A cluster that left its size open knows it once all of it has been read.
        const long long size = cluster->GetElementSize();
        if (size <= 0) return -1;
        clusterEnd = cluster->m_element_start + size;
        cluster.reset();
        entry = nullptr;
        continue;
      }
      entry = next;
      frame = 0;
      const mkvparser::Block *block = entry->GetBlock();
      if (block == nullptr) return -1;
      frameCount += block->GetFrameCount();
      if (frameCount > kMaximumClusterFrames) return -1;
      const long long track = block->GetTrackNumber();
      // A picture to a block: video isn't laced, and a laced block's frames all have its time.
      if (track == videoTrack && block->GetFrameCount() != 1) return -1;
      if (track == first || track == second) return 1;
    }
  }

  // Reads every block's time, from the current one on: the latest of them, or -1 when the file is
  // damaged, longer than `kMaximumLength`, or a track restarts its clock.
  long long latestTime() {
    long long latest = start;
    long long videoTime = start;
    long long audioTime = start;
    int status = 1;
    for (; status == 1; status = nextBlock(videoTrack, audioTrack)) {
      const long long time = this->time();
      if (time < start - kMaximumLength || time > start + kMaximumLength) return -1;
      long long &previous = entry->GetBlock()->GetTrackNumber() == videoTrack ? videoTime : audioTime;
      if (time < previous - kMaximumStepBack) return -1;
      previous = time;
      latest = std::max(latest, time);
    }
    return status == 0 ? latest : -1;
  }
};

CWebMFile *cwebm_open(const char *path, bool measure, size_t max_packet_bytes, CWebMInfo *info) {
  *info = {};
  std::unique_ptr<CWebMFile> file(new (std::nothrow) CWebMFile);
  if (!file || file->reader.Open(path) != 0) return nullptr;
  file->maxPacketBytes = static_cast<long>(std::min<size_t>(max_packet_bytes, 1 << 30));

  long long position = 0;
  mkvparser::EBMLHeader header;
  if (header.Parse(&file->reader, position) < 0) return nullptr;

  mkvparser::Segment *segment = nullptr;
  const long long created = mkvparser::Segment::CreateInstance(&file->reader, position, segment);
  file->segment.reset(segment);
  // Reads the headers, up to the first cluster. The clusters are left to `CWebMFile`.
  if (created != 0 || segment == nullptr || segment->ParseHeaders() != 0) return nullptr;

  const mkvparser::Tracks *tracks = segment->GetTracks();
  if (tracks == nullptr || segment->GetInfo() == nullptr) return nullptr;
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
  file->start = file->time();
  if (file->start < -kMaximumLength || file->start > kMaximumStart) return nullptr;
  info->start_ns = file->start;

  // Recordings made in a browser have no duration of their own, so the blocks give the end.
  // Reading them all also turns away, before any converting, what the conversion would fail on.
  long long end = segment->GetDuration();
  if (end > file->start + kMaximumLength) end = file->start;
  if (measure) {
    const long long latest = file->latestTime();
    if (latest < 0) return nullptr;
    end = std::max(end, latest);
  }
  info->end_ns = std::max(end, file->start);
  file->rewind();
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
  const long long time = file->time();
  if (time < file->start - kMaximumLength || time > file->start + kMaximumLength) return -1;
  packet->time_ns = time;
  packet->continues = file->frame > 0;
  const mkvparser::Block::Frame &frame = block->GetFrame(file->frame++);
  if (frame.len <= 0 || frame.len > file->maxPacketBytes) return -1;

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

namespace {

// Reads a VP9 frame header one bit at a time, first bit first. -1 past its end.
struct HeaderBits {
  const uint8_t *data;
  size_t size;
  size_t position = 0;

  long read(int count) {
    long value = 0;
    for (int i = 0; i < count; ++i, ++position) {
      if (position / 8 >= size) return -1;
      value = (value << 1) | ((data[position / 8] >> (7 - position % 8)) & 1);
    }
    return value;
  }
};

// The size a VP9 inter frame gives itself instead of taking a reference's (frame_size_with_refs),
// which `vpx_codec_peek_stream_info` doesn't read. False when it gives none, or isn't an inter frame.
bool interFrameSize(const uint8_t *data, size_t size, uint64_t *pixels) {
  HeaderBits bits{data, size};
  if (bits.read(2) != 2) return false;  // frame_marker
  const long low = bits.read(1);
  const long high = bits.read(1);
  if (low < 0 || high < 0) return false;
  if (low + 2 * high == 3 && bits.read(1) != 0) return false;  // reserved_zero
  if (bits.read(1) != 0) return false;  // show_existing_frame: no size of its own
  if (bits.read(1) != 1) return false;  // frame_type: a keyframe, which the peek reads
  const long show = bits.read(1);
  const long resilient = bits.read(1);
  if (show < 0 || resilient < 0) return false;
  if (show == 0 && bits.read(1) != 0) return false;  // intra_only, which the peek reads
  if (resilient == 0 && bits.read(2) < 0) return false;  // reset_frame_context
  if (bits.read(8) < 0) return false;  // refresh_frame_flags
  for (int i = 0; i < 3; ++i) {
    if (bits.read(4) < 0) return false;  // ref_frame_idx and its sign bias
  }
  for (int i = 0; i < 3; ++i) {
    if (bits.read(1) != 0) return false;  // found_ref: a reference's size, checked when it was set
  }
  const long width = bits.read(16);
  const long height = bits.read(16);
  if (width < 0 || height < 0) return false;
  *pixels = static_cast<uint64_t>(width + 1) * static_cast<uint64_t>(height + 1);
  return true;
}

// The frame buffers a VP9 decoder may hold: its own minimum for decoders given their buffers.
constexpr int kFrameBufferCount = VP9_MAXIMUM_REF_BUFFERS + VPX_MAXIMUM_WORK_BUFFERS;

struct FrameBuffer {
  uint8_t *data = nullptr;
  size_t size = 0;
  bool used = false;
};

}  // namespace

struct CWebMDecoder {
  vpx_codec_ctx_t context;
  vpx_codec_iface_t *interface;
  CWebMVideoCodec codec;
  uint64_t maxPixels;

  // VP9 asks this decoder for its frame buffers, and is refused any larger than a picture of
  // `maxPixels` needs at any shape. A frame the checks before decoding can't see (one VP9 packet
  // can hold several, back to back) then fails before its picture takes memory.
  size_t maxFrameBufferBytes = 0;
  bool refusedFrameBuffer = false;
  FrameBuffer frameBuffers[kFrameBufferCount];

  ~CWebMDecoder() {
    for (FrameBuffer &buffer : frameBuffers) free(buffer.data);
  }

  // Each frame of a packet within `maxPixels`, as far as its header says before decoding.
  bool fits(const uint8_t *data, size_t size) const {
    if (codec != CWebMVideoCodecVP9) return fitsFrame(data, size);
    // A superframe ends in an index of its frames' sizes, some of them frames never shown. libvpx
    // refuses an index that doesn't match its packet.
    const uint8_t marker = data[size - 1];
    if ((marker & 0xe0) == 0xc0) {
      const size_t frames = (marker & 0x7) + 1;
      const size_t bytes = ((marker >> 3) & 0x3) + 1;
      const size_t indexSize = 2 + bytes * frames;
      if (size >= indexSize && data[size - indexSize] == marker) {
        const uint8_t *entry = data + size - indexSize + 1;
        size_t offset = 0;
        for (size_t i = 0; i < frames; ++i) {
          size_t frameSize = 0;
          for (size_t j = 0; j < bytes; ++j) frameSize |= static_cast<size_t>(*entry++) << (8 * j);
          if (frameSize > size - offset) return true;
          if (frameSize > 0 && !fitsFrame(data + offset, frameSize)) return false;
          offset += frameSize;
        }
        return true;
      }
    }
    return fitsFrame(data, size);
  }

  // A keyframe, and in VP9 an intra-only frame, gives its size before the decoder allocates for it.
  // So can a VP9 inter frame. VP8 inter frames can't change the size.
  bool fitsFrame(const uint8_t *data, size_t size) const {
    vpx_codec_stream_info_t stream = {sizeof(stream), 0, 0, 0};
    if (vpx_codec_peek_stream_info(interface, data, static_cast<unsigned int>(size), &stream) == VPX_CODEC_OK &&
        static_cast<uint64_t>(stream.w) * stream.h > maxPixels) {
      return false;
    }
    uint64_t pixels = 0;
    return codec != CWebMVideoCodecVP9 || !interFrameSize(data, size, &pixels) || pixels <= maxPixels;
  }

  // As libvpx's own: a free buffer, grown and zeroed when too small.
  static int getFrameBuffer(void *owner, size_t minimumSize, vpx_codec_frame_buffer_t *frameBuffer) {
    auto *decoder = static_cast<CWebMDecoder *>(owner);
    if (minimumSize > decoder->maxFrameBufferBytes) {
      decoder->refusedFrameBuffer = true;
      return -1;
    }
    for (FrameBuffer &buffer : decoder->frameBuffers) {
      if (buffer.used) continue;
      if (buffer.size < minimumSize) {
        free(buffer.data);
        buffer.data = static_cast<uint8_t *>(calloc(1, minimumSize));
        buffer.size = buffer.data == nullptr ? 0 : minimumSize;
        if (buffer.data == nullptr) return -1;
      }
      buffer.used = true;
      frameBuffer->data = buffer.data;
      frameBuffer->size = buffer.size;
      frameBuffer->priv = &buffer;
      return 0;
    }
    return -1;
  }

  static int releaseFrameBuffer(void *, vpx_codec_frame_buffer_t *frameBuffer) {
    if (auto *buffer = static_cast<FrameBuffer *>(frameBuffer->priv)) buffer->used = false;
    return 0;
  }
};

CWebMDecoder *cwebm_decoder_create(CWebMVideoCodec codec, unsigned int threads, uint64_t max_pixels) {
  if (codec == CWebMVideoCodecUnsupported) return nullptr;
  std::unique_ptr<CWebMDecoder> decoder(new (std::nothrow) CWebMDecoder);
  if (!decoder) return nullptr;
  decoder->interface = codec == CWebMVideoCodecVP8 ? vpx_codec_vp8_dx() : vpx_codec_vp9_dx();
  decoder->codec = codec;
  decoder->maxPixels = std::min<uint64_t>(max_pixels, 1ULL << 40);
  // Three full planes (4:4:4) of the picture with the 32-pixel border VP9 decodes with, its sides
  // rounded up to 8 and its rows to 32: the border adds under a million pixels at the 5120-pixel
  // sides this build allows.
  decoder->maxFrameBufferBytes = static_cast<size_t>(3 * (decoder->maxPixels + 1'000'000));
  const vpx_codec_dec_cfg_t config = {threads, 0, 0};
  if (vpx_codec_dec_init(&decoder->context, decoder->interface, &config, 0) != VPX_CODEC_OK) return nullptr;
  if (codec == CWebMVideoCodecVP9 &&
      vpx_codec_set_frame_buffer_functions(
        &decoder->context, CWebMDecoder::getFrameBuffer, CWebMDecoder::releaseFrameBuffer, decoder.get()
      ) != VPX_CODEC_OK) {
    vpx_codec_destroy(&decoder->context);
    return nullptr;
  }
  return decoder.release();
}

void cwebm_decoder_destroy(CWebMDecoder *decoder) {
  if (decoder == nullptr) return;
  vpx_codec_destroy(&decoder->context);
  delete decoder;
}

int cwebm_decoder_decode(CWebMDecoder *decoder, const CWebMPacket *packet, CWebMPicture *picture) {
  if (packet->size == 0 || packet->size > UINT32_MAX) return -1;
  // The container's own size can be anything: each frame's is checked before it is decoded.
  if (!decoder->fits(packet->data, packet->size)) return -2;
  if (vpx_codec_decode(&decoder->context, packet->data, static_cast<unsigned int>(packet->size), nullptr, 0) != VPX_CODEC_OK) {
    return decoder->refusedFrameBuffer ? -2 : -1;
  }
  const vpx_image_t *image = nullptr;
  vpx_codec_iter_t iterator = nullptr;
  while (const vpx_image_t *next = vpx_codec_get_frame(&decoder->context, &iterator)) image = next;
  if (image == nullptr) return 0;
  if (static_cast<uint64_t>(image->d_w) * image->d_h > decoder->maxPixels) return -2;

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

bool cwebm_picture_copy_bgra(
  const CWebMPicture *picture,
  const CWebMPicture *alpha,
  int32_t shrink,
  uint8_t *bgra,
  size_t stride
) {
  if (shrink < 1 || (alpha != nullptr && (alpha->width != picture->width || alpha->height != picture->height))) {
    return false;
  }
  // 16.16 fixed point. A picture that doesn't name its matrix is BT.601, as ffmpeg and Telegram have it.
  const bool is709 = picture->matrix == CWebMMatrix709;
  const bool full = picture->full_range;
  const int black = full ? 0 : 16;
  const int yScale = full ? 65536 : 76309;
  const int redV = is709 ? (full ? 103206 : 117489) : (full ? 91881 : 104597);
  const int greenU = is709 ? (full ? 12276 : 13975) : (full ? 22554 : 25675);
  const int greenV = is709 ? (full ? 30679 : 34925) : (full ? 46802 : 53279);
  const int blueU = is709 ? (full ? 121609 : 138438) : (full ? 116130 : 132201);
  const auto clamp = [](int value) { return std::min(std::max(value, 0), 255); };

  const int samples = shrink * shrink;
  for (int row = 0; row < picture->height / shrink; ++row) {
    uint8_t *out = bgra + static_cast<size_t>(row) * stride;
    for (int column = 0; column < picture->width / shrink; ++column, out += 4) {
      int blue = 0, green = 0, red = 0, opacity = 0;
      for (int y = row * shrink; y < (row + 1) * shrink; ++y) {
        const uint8_t *yRow = picture->planes[0] + y * picture->strides[0];
        const uint8_t *uRow = picture->planes[1] + (y >> picture->chroma_shift_y) * picture->strides[1];
        const uint8_t *vRow = picture->planes[2] + (y >> picture->chroma_shift_y) * picture->strides[2];
        const uint8_t *aRow = alpha == nullptr ? nullptr : alpha->planes[0] + y * alpha->strides[0];
        for (int x = column * shrink; x < (column + 1) * shrink; ++x) {
          const int a = aRow == nullptr ? 255 : aRow[x];
          if (a == 0) continue;
          const int light = (yRow[x] - black) * yScale + 32768;
          const int u = uRow[x >> picture->chroma_shift_x] - 128;
          const int v = vRow[x >> picture->chroma_shift_x] - 128;
          red += clamp((light + redV * v) >> 16) * a;
          green += clamp((light - greenU * u - greenV * v) >> 16) * a;
          blue += clamp((light + blueU * u) >> 16) * a;
          opacity += a;
        }
      }
      const int half = 255 * samples / 2;
      out[0] = static_cast<uint8_t>((blue + half) / (255 * samples));
      out[1] = static_cast<uint8_t>((green + half) / (255 * samples));
      out[2] = static_cast<uint8_t>((red + half) / (255 * samples));
      out[3] = static_cast<uint8_t>((opacity + samples / 2) / samples);
    }
  }
  return true;
}
