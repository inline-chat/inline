// The Inline client core. See ../README.md.
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct InlineCore InlineCore;

uint32_t inline_core_abi_version(void);

// Opens a core from JSON. Never null: whether it worked is in its output.
InlineCore *inline_core_open(const uint8_t *start, size_t len);
// Does one step, given as JSON. Use a core from one thread at a time.
void inline_core_step(InlineCore *core, const uint8_t *step, size_t len);
// What the last call said, as JSON. It stays there until the next call.
const uint8_t *inline_core_output(const InlineCore *core);
size_t inline_core_output_len(const InlineCore *core);
void inline_core_close(InlineCore *core);

// For hosts that cannot lend their own memory, as in WebAssembly.
uint8_t *inline_core_alloc(size_t len);
void inline_core_dealloc(uint8_t *bytes, size_t len);

#ifdef __cplusplus
}
#endif
