#ifndef SCANNER_STATE_GUARD_H
#define SCANNER_STATE_GUARD_H

typedef struct TSLanguage TSLanguage;

/// The same grammar, with saved scanner state that never exceeds Tree-sitter's buffer.
///
/// Tree-sitter gives a grammar's scanner 1,024 bytes to save its state in, and stops the process when
/// more is used. The YAML and shell scanners check for space but count too few bytes, so code nested
/// 254 levels deep closed the app. State that doesn't fit is dropped here: the code after it gets
/// poorer colors, and everything else is as before.
///
/// Call each once and keep the result. A grammar built for another Tree-sitter ABI is returned as it is.
const TSLanguage *scanner_state_guard_yaml(const TSLanguage *language);
const TSLanguage *scanner_state_guard_bash(const TSLanguage *language);

#endif
