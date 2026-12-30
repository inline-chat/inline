//! Where one command in a line of shell ends and the next one starts.
//!
//! An approval card hides secrets, and hiding must stop where something else
//! runs. This follows a shell's quoting, comments, substitutions and
//! here-documents far enough to find those places. Where a command can be
//! read two ways it cuts once more: a part more only shows more.

use std::collections::VecDeque;

/// A piece of a command, never longer than up to the next thing that runs.
#[derive(Debug, PartialEq)]
pub(crate) struct ShellPart<'a> {
    pub text: &'a str,
    /// It starts within a quoted string or a here-document's text.
    pub inside: bool,
}

/// What is open at a place in the command, and where it opened.
#[derive(Clone, Copy, PartialEq)]
enum Open {
    Quote(usize),
    Parenthesis(usize),
    Arithmetic,
    Backtick,
    /// A here-document's text.
    Document,
    /// The rest behind a here-document that is never closed. It may be text or
    /// commands, so operators cut it and quotes open nothing.
    Unclosed,
}

/// A `<<WORD` whose text starts on a later line.
struct Document {
    word: String,
    /// `<<-`: tabs before the closing word don't count.
    tabs: bool,
    /// The word was quoted, so nothing in the text runs.
    literal: bool,
}

/// The text of a here-document that is being read.
struct Body {
    end: usize,
    /// Behind the line with the closing word.
    after: usize,
    /// How much was open before it.
    depth: usize,
    /// The documents of the same line that come next.
    waiting: VecDeque<Document>,
}

/// What ends a word without a space.
const OPERATORS: [char; 8] = [';', '&', '|', '<', '>', '(', ')', '`'];

struct Cutter<'a> {
    command: &'a str,
    parts: Vec<ShellPart<'a>>,
    from: usize,
    inside: bool,
}

impl Cutter<'_> {
    fn cut(&mut self, at: usize, inside: bool) {
        if at > self.from {
            self.parts.push(ShellPart {
                text: &self.command[self.from..at],
                inside: self.inside,
            });
            self.from = at;
        }
        self.inside = inside;
    }
}

/// Cuts `command` around every operator, redirection and substitution, at the
/// end of each line that is not quoted, and behind a quoted string that was
/// cut itself. Joined, the parts are the command.
pub(crate) fn shell_parts(command: &str) -> Vec<ShellPart<'_>> {
    let mut cutter = Cutter {
        command,
        parts: Vec::new(),
        from: 0,
        inside: false,
    };
    let mut open: Vec<Open> = Vec::new();
    let mut bodies: Vec<Body> = Vec::new();
    let mut documents: VecDeque<Document> = VecDeque::new();
    let mut line_ended = false;
    let mut word = 0;
    // Behind the last substitution: the same word may go on there.
    let mut substituted = 0;
    let mut index = 0;
    loop {
        if let Some(body) = bodies.pop_if(|body| index >= body.end) {
            open.truncate(body.depth);
            index = body.after;
            word = index;
            cutter.cut(index, inside(&open));
            documents = body.waiting;
            line_ended = true;
            continue;
        }
        if line_ended && let Some(document) = documents.pop_front() {
            let limit = bodies.last().map_or(command.len(), |body| body.end);
            match document.text(&command[..limit], index) {
                Some((_, after)) if document.literal => {
                    cutter.cut(index, true);
                    index = after;
                    word = index;
                    cutter.cut(index, inside(&open));
                }
                Some((end, after)) => {
                    cutter.cut(index, true);
                    bodies.push(Body {
                        end,
                        after,
                        depth: open.len(),
                        waiting: std::mem::take(&mut documents),
                    });
                    open.push(Open::Document);
                    line_ended = false;
                }
                None => {
                    cutter.cut(index, true);
                    documents.clear();
                    open.push(Open::Unclosed);
                    line_ended = false;
                }
            }
            continue;
        }
        line_ended = false;

        let rest = &command[index..];
        let Some(character) = rest.chars().next() else {
            break;
        };
        let start = index;
        let is_quoted = matches!(open.last(), Some(Open::Quote(_) | Open::Document));
        let is_unclosed = open.contains(&Open::Unclosed);
        index += character.len_utf8();
        // Whether to cut before and behind what is read now.
        let (mut before, mut behind) = (false, false);
        match character {
            '\\' => {
                let escaped = rest[1..].chars().next();
                index += escaped.map_or(0, char::len_utf8);
                behind = escaped == Some('\n') && !is_quoted;
            }
            '\'' | '"' if is_unclosed => {}
            // Backticks end at the next one, whatever is open in them.
            '\'' if !is_quoted => {
                let in_backticks = open.contains(&Open::Backtick);
                index = rest[1..]
                    .find(|end| end == '\'' || (in_backticks && end == '`'))
                    .map_or(command.len(), |end| start + 1 + end);
                index += usize::from(command[index..].starts_with('\''));
                behind = command[start..index].contains('\n');
            }
            '$' if !is_quoted && !is_unclosed && rest.starts_with("$'") => {
                index = start + 2 + escaped_quote_end(&rest[2..]);
                behind = command[start..index].contains('\n');
            }
            '"' => match open.last() {
                Some(Open::Quote(opened)) => {
                    behind = cutter.from > *opened || command[*opened..start].contains('\n');
                    open.pop();
                }
                Some(Open::Document) => {}
                _ => open.push(Open::Quote(start)),
            },
            '$' if rest.starts_with("$((") => {
                index = start + 3;
                open.extend([Open::Parenthesis(start + 1), Open::Arithmetic]);
                (before, behind) = (true, true);
            }
            '$' if rest.starts_with("$(") => {
                index = start + 2;
                open.push(Open::Parenthesis(start + 1));
                (before, behind) = (true, true);
            }
            '`' => {
                match open.iter().rposition(|open| *open == Open::Backtick) {
                    Some(opened) => {
                        open.truncate(opened);
                        substituted = index;
                    }
                    None => open.push(Open::Backtick),
                }
                (before, behind) = (true, true);
            }
            '(' if !is_quoted && !is_unclosed => {
                let doubled = start > 0 && open.last() == Some(&Open::Parenthesis(start - 1));
                open.push(if doubled {
                    Open::Arithmetic
                } else {
                    Open::Parenthesis(start)
                });
                (before, behind) = (true, true);
            }
            ')' if matches!(open.last(), Some(Open::Parenthesis(_) | Open::Arithmetic)) => {
                if let Some(Open::Parenthesis(opened)) = open.pop()
                    && command[..opened].ends_with(['$', '<', '>'])
                {
                    substituted = index;
                }
                (before, behind) = (true, true);
            }
            // A comment: its quotes open nothing.
            '#' if !is_quoted
                && !is_unclosed
                && (start != substituted || start == 0)
                && starts_word(&command[..start]) =>
            {
                let in_backticks = open.contains(&Open::Backtick);
                index = rest
                    .find(|end| end == '\n' || (in_backticks && end == '`'))
                    .map_or(command.len(), |end| start + end);
                // In a substitution, old versions of bash end it at a `)`.
                if open.iter().any(|open| matches!(open, Open::Parenthesis(_))) {
                    for (operator, _) in command[start..index].match_indices(OPERATORS) {
                        cutter.cut(start + operator, false);
                        cutter.cut(start + operator + 1, false);
                    }
                }
            }
            '<' if !is_quoted && rest.starts_with("<<<") => {
                index = start + 3;
                (before, behind) = (true, true);
            }
            '<' if !is_quoted
                && !is_unclosed
                && rest.starts_with("<<")
                && open.last() != Some(&Open::Arithmetic) =>
            {
                let (document, length) = Document::read(&rest[2..]);
                index = start + 2 + length;
                documents.extend(document);
                (before, behind) = (true, true);
            }
            // A URL typed without quotes keeps its query in one piece.
            '&' if !is_quoted
                && command[word..start].contains("://")
                && starts_parameter(&rest[1..]) => {}
            '(' | ')' if is_unclosed => (before, behind) = (true, true),
            ';' | '|' | '&' | '<' | '>' if !is_quoted => (before, behind) = (true, true),
            '\n' if !is_quoted => {
                behind = true;
                line_ended = true;
            }
            _ => {}
        }
        if before {
            cutter.cut(start, is_quoted || is_unclosed);
        }
        if behind {
            cutter.cut(index, inside(&open));
        }
        if behind || (character.is_whitespace() && !is_quoted) {
            word = index;
        }
    }
    cutter.cut(command.len(), false);
    cutter.parts
}

/// Whether text, rather than a command, goes on here.
fn inside(open: &[Open]) -> bool {
    matches!(
        open.last(),
        Some(Open::Quote(_) | Open::Document | Open::Unclosed)
    )
}

/// Where a `$'…'` string ends, read from behind its opening quote.
fn escaped_quote_end(text: &str) -> usize {
    let mut escaped = false;
    for (index, character) in text.char_indices() {
        match character {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '\'' => return index + 1,
            _ => {}
        }
    }
    text.len()
}

fn starts_word(before: &str) -> bool {
    before.chars().next_back().is_none_or(|previous| {
        previous.is_whitespace() || matches!(previous, ';' | '&' | '|' | '(' | ')' | '`')
    })
}

/// Whether `name=` comes before the word or the parameter ends.
fn starts_parameter(text: &str) -> bool {
    text.find(|c: char| c.is_whitespace() || "=&;|<>()'\"`".contains(c))
        .is_some_and(|end| text[end..].starts_with('='))
}

impl Document {
    /// Reads what follows `<<`; also returns how long it is.
    fn read(text: &str) -> (Option<Self>, usize) {
        let mut document = Self {
            word: String::new(),
            tabs: text.starts_with('-'),
            literal: false,
        };
        let mut characters = text.char_indices().peekable();
        characters.next_if(|_| document.tabs);
        while characters
            .next_if(|(_, space)| matches!(space, ' ' | '\t'))
            .is_some()
        {}
        while let Some((_, character)) =
            characters.next_if(|(_, c)| !c.is_whitespace() && !OPERATORS.contains(c))
        {
            match character {
                '\'' | '"' => {
                    document.literal = true;
                    let inside = characters.by_ref().map(|(_, inside)| inside);
                    document
                        .word
                        .extend(inside.take_while(|inside| *inside != character));
                }
                '\\' => {
                    document.literal = true;
                    document
                        .word
                        .extend(characters.next().map(|(_, escaped)| escaped));
                }
                _ => document.word.push(character),
            }
        }
        let length = characters.peek().map_or(text.len(), |(index, _)| *index);
        let named = document.literal || !document.word.is_empty();
        (named.then_some(document), length)
    }

    /// Where the text that starts at `from` ends, and where the line with the
    /// closing word does.
    fn text(&self, command: &str, from: usize) -> Option<(usize, usize)> {
        let mut start = from;
        let mut joined = false;
        for line in command[from..].split_inclusive('\n') {
            let content = line.strip_suffix('\n').unwrap_or(line);
            let closing = if self.tabs {
                content.trim_start_matches('\t')
            } else {
                content
            };
            if closing == self.word && !joined {
                return Some((start, start + line.len()));
            }
            // A backslash at the end joins the next line to this one.
            let backslashes = content.len() - content.trim_end_matches('\\').len();
            joined = !self.literal && backslashes % 2 == 1;
            start += line.len();
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every place where the command `next` starts, as the shell reads it, is
    /// the start of a part.
    #[test]
    fn the_next_command_starts_a_part() {
        for command in [
            "cat <<EOF\nit's (\nEOF\nx;next",
            "cat <<-'E F' >a\n\tit's \"\n\tE F\nx;next",
            "cat <<\\EOF\n$(\nEOF\nx;next",
            "cat <<A <<\"B\"\nit's\nA\nit's\nB\nx;next",
            "cat <<EOF;next\nhi\nEOF",
            "cat <<EOF\n\"a $(x;next)\nEOF",
            "cat <<EOF\na \\\nEOF\nit's\nEOF\nx;next",
            "cat <<A\n$(cat <<B\nit's\nB\nx;next)\nA",
            "echo $((1<<2))\nx;next",
            "((a=1<<2))\nx;next",
            "cat <<A\nit's `next`",
            "cat <<A\nit's $(x;next)\nB",
            "cat <<A\n(it's `next`'",
            "`x 'a `;next",
            "ls # it's \"\nx;next",
            "`ls # it's`;next",
            "echo $'it\\'s';next",
            "echo \"a `x;next`\"",
            "echo \"a $(echo \")\";next)\"",
            "echo a#b's c';next",
            "`a`#b's\n';next",
            "$(a)#b's\n';next",
            "(a)#b's\nx;next",
            "#b's\nx;next",
            "curl https://a.example?a=1&next",
            "x>&2;next",
            "echo \"a $( # b)\";next",
        ] {
            let parts = shell_parts(command);
            let joined: String = parts.iter().map(|part| part.text).collect();
            assert_eq!(joined, command);
            assert!(
                parts
                    .iter()
                    .any(|part| part.text.starts_with("next") && !part.inside),
                "{command}: {parts:?}"
            );
        }
    }

    #[test]
    fn quoted_text_is_not_cut() {
        for command in [
            "echo 'a;b' \"c|d (e) & 'f\" g",
            "curl https://a.example?a=1&token=b",
            "echo a\\;b \\\" c",
            "echo \"\\$(a) \\`b\"",
        ] {
            let parts = shell_parts(command);
            assert_eq!(parts.len(), 1, "{command}: {parts:?}");
        }
        let document = shell_parts("cat <<'EOF'\n$(a); b\nEOF\n");
        assert!(document.contains(&ShellPart {
            text: "$(a); b\nEOF\n",
            inside: true
        }));
    }

    /// Whatever the bytes, the parts are the command and it ends.
    #[test]
    fn any_command_is_cut_without_loss() {
        let pieces = [
            "'", "\"", "\\", "`", "$(", "$((", "(", ")", "<<A", "<<-'A'", "<<<", "\nA\n", "\n",
            "\t", " ", "#", "&", ";", "é", "$'", "x=y", "://",
        ];
        let mut state = 7_u64;
        for _ in 0..20_000 {
            let mut command = String::new();
            for _ in 0..12 {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                command.push_str(pieces[(state >> 33) as usize % pieces.len()]);
            }
            let joined: String = shell_parts(&command).iter().map(|part| part.text).collect();
            assert_eq!(joined, command);
        }
    }
}
