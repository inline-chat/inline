#include "ScannerStateGuard.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Tree-sitter's TREE_SITTER_SERIALIZATION_BUFFER_SIZE.
#define STATE_SIZE 1024
// The YAML scanner writes at most 2 bytes too many and the shell scanner 3.
#define ROOM 64
#define SUPPORTED_ABI 14

// A generated grammar as laid out in ABI 14 (tree_sitter/parser.h). Only the scanner's functions are
// used here; the rest is copied as it is.
struct TSLanguage {
  uint32_t version;
  uint32_t counts[8];
  uint16_t max_alias_sequence_length;
  const void *tables[12];
  const void *lex_modes;
  bool (*lex_fn)(void *, uint16_t);
  bool (*keyword_lex_fn)(void *, uint16_t);
  uint16_t keyword_capture_token;
  struct {
    const bool *states;
    const uint16_t *symbol_map;
    void *(*create)(void);
    void (*destroy)(void *);
    bool (*scan)(void *, void *, const bool *);
    unsigned (*serialize)(void *, char *);
    void (*deserialize)(void *, const char *, unsigned);
  } external_scanner;
  const uint16_t *primary_state_ids;
};

#if __SIZEOF_POINTER__ == 8
_Static_assert(
  sizeof(TSLanguage) == 232 && offsetof(TSLanguage, external_scanner.serialize) == 208, "not the ABI 14 layout"
);
#endif

typedef unsigned (*Serialize)(void *, char *);

static unsigned guarded(Serialize serialize, void *scanner, char *buffer) {
  char state[STATE_SIZE + ROOM];
  unsigned size = serialize(scanner, state);
  if (size > STATE_SIZE) return 0;
  memcpy(buffer, state, size);
  return size;
}

// A scanner function gets no context, so each grammar needs its own.
#define GUARD(NAME)                                                                                 \
  static TSLanguage NAME##_language;                                                                \
  static Serialize NAME##_serialize;                                                                \
  static unsigned NAME##_guarded(void *scanner, char *buffer) {                                     \
    return guarded(NAME##_serialize, scanner, buffer);                                              \
  }                                                                                                 \
  const TSLanguage *scanner_state_guard_##NAME(const TSLanguage *language) {                        \
    if (language->version != SUPPORTED_ABI) return language;                                        \
    NAME##_serialize = language->external_scanner.serialize;                                        \
    NAME##_language = *language;                                                                    \
    NAME##_language.external_scanner.serialize = NAME##_guarded;                                    \
    return &NAME##_language;                                                                        \
  }

GUARD(yaml)
GUARD(bash)
