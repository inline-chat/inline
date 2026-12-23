// VP9 decoder for sticker conversion: one stream per instance slot (0 color, 1 alpha).
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "vpx/vp8dx.h"
#include "vpx/vpx_decoder.h"

#define EXPORT(name) __attribute__((export_name(name)))
static vpx_codec_ctx_t ctx[2];
static int ready[2];
static vpx_image_t *image[2];

EXPORT("vp9_alloc") void *vp9_alloc(size_t n) { return malloc(n); }
EXPORT("vp9_free") void vp9_free(void *p) { free(p); }

// Width and height of the picture this packet starts with, packed; 0 when it isn't a keyframe.
EXPORT("vp9_peek") uint32_t vp9_peek(const uint8_t *data, uint32_t size) {
  vpx_codec_stream_info_t si;
  memset(&si, 0, sizeof si);
  si.sz = sizeof si;
  if (vpx_codec_peek_stream_info(vpx_codec_vp9_dx(), data, size, &si)) return 0;
  if (!si.is_kf || si.w > 0xffff || si.h > 0xffff) return 0;
  return (si.w << 16) | si.h;
}

// 1 when the packet gave a picture, 0 when it gave none, -1 when it can't be decoded.
EXPORT("vp9_decode") int vp9_decode(int slot, const uint8_t *data, uint32_t size) {
  if (!ready[slot]) {
    vpx_codec_dec_cfg_t cfg = {.threads = 1};
    if (vpx_codec_dec_init(&ctx[slot], vpx_codec_vp9_dx(), &cfg, 0)) return -1;
    ready[slot] = 1;
  }
  image[slot] = NULL;
  if (vpx_codec_decode(&ctx[slot], data, size, NULL, 0)) return -1;
  vpx_codec_iter_t iter = NULL;
  vpx_image_t *next;
  while ((next = vpx_codec_get_frame(&ctx[slot], &iter))) image[slot] = next;
  if (!image[slot]) return 0;
  return image[slot]->fmt == VPX_IMG_FMT_I420 && image[slot]->bit_depth == 8 ? 1 : -1;
}
EXPORT("vp9_width") uint32_t vp9_width(int slot) { return image[slot] ? image[slot]->d_w : 0; }
EXPORT("vp9_height") uint32_t vp9_height(int slot) { return image[slot] ? image[slot]->d_h : 0; }

static inline uint8_t clamp(int v) { return v < 0 ? 0 : v > 255 ? 255 : (uint8_t)v; }

// The shown picture as RGBA (not premultiplied), with the alpha stream's luma as alpha when asked.
EXPORT("vp9_rgba") int vp9_rgba(uint8_t *out, int with_alpha) {
  const vpx_image_t *c = image[0], *a = with_alpha ? image[1] : NULL;
  if (!c || (with_alpha && (!a || a->d_w != c->d_w || a->d_h != c->d_h))) return -1;
  // libvpx names BT.709 only when the stream does; anything else is 601, as ffmpeg and Telegram treat it.
  const int is709 = c->cs == VPX_CS_BT_709, full = c->range == VPX_CR_FULL_RANGE;
  const int ky = full ? 65536 : 76309;
  const int rv = is709 ? (full ? 103206 : 117489) : (full ? 91881 : 104597);
  const int gu = is709 ? (full ? 12276 : 13975) : (full ? 22554 : 25675);
  const int gv = is709 ? (full ? 30679 : 34925) : (full ? 46802 : 53279);
  const int bu = is709 ? (full ? 121609 : 138438) : (full ? 116130 : 132201);
  for (unsigned y = 0; y < c->d_h; y++) {
    const uint8_t *Y = c->planes[0] + y * c->stride[0];
    const uint8_t *U = c->planes[1] + (y >> 1) * c->stride[1];
    const uint8_t *V = c->planes[2] + (y >> 1) * c->stride[2];
    const uint8_t *A = a ? a->planes[0] + y * a->stride[0] : NULL;
    for (unsigned x = 0; x < c->d_w; x++, out += 4) {
      const int l = ((full ? Y[x] : Y[x] - 16) * ky) + 32768, u = U[x >> 1] - 128, v = V[x >> 1] - 128;
      out[0] = clamp((l + rv * v) >> 16);
      out[1] = clamp((l - gu * u - gv * v) >> 16);
      out[2] = clamp((l + bu * u) >> 16);
      out[3] = A ? A[x] : 255;
    }
  }
  return 1;
}
