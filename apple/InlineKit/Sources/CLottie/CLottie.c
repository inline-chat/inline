#include "CLottie.h"

#include "tlottie/tlottie.h"

CLottieAnimation *clottie_create(const uint8_t *json, size_t size, CLottieInfo *info) {
  TLottieInstance *animation =
    tlottie_new_with_options(json, size, TLOTTIE_FITZ_NONE, NULL, 0, NULL, 0, TLOTTIE_CHANNEL_BGRA);
  if (animation == NULL) return NULL;
  info->width = tlottie_width(animation);
  info->height = tlottie_height(animation);
  info->frame_count = tlottie_frame_count(animation);
  info->frame_rate = tlottie_frame_rate(animation);
  return animation;
}

void clottie_destroy(CLottieAnimation *animation) { tlottie_drop(animation); }

bool clottie_draw(CLottieAnimation *animation, uint32_t frame, uint32_t width, uint32_t height, uint32_t *pixels) {
  return tlottie_render(animation, (float)frame, width, height, pixels, (size_t)width * height, 1) == TLOTTIE_OK;
}
