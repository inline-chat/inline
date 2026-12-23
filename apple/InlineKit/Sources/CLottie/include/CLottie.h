#ifndef CLOTTIE_H
#define CLOTTIE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Draws Lottie animations with tlottie. Not thread-safe: use one animation on one thread at a time.

typedef struct TLottieInstance CLottieAnimation;

typedef struct {
  uint32_t width;
  uint32_t height;
  uint32_t frame_count;
  float frame_rate;
} CLottieInfo;

// Null when the JSON isn't an animation tlottie can draw. Keeps nothing of `json`.
CLottieAnimation *clottie_create(const uint8_t *json, size_t size, CLottieInfo *info);
void clottie_destroy(CLottieAnimation *animation);

// Replaces `pixels` with a frame as premultiplied BGRA, rows packed.
bool clottie_draw(CLottieAnimation *animation, uint32_t frame, uint32_t width, uint32_t height, uint32_t *pixels);

#endif
