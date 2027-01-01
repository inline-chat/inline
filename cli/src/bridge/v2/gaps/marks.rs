//! Links, code and quotes reach the agent as they were typed.

use super::*;

fn mark(
    text: &str,
    kind: &str,
    part: &str,
    value: Option<&str>,
) -> inline_client::MessageEntityRecord {
    let at = text.find(part).unwrap();
    inline_client::MessageEntityRecord {
        kind: kind.into(),
        offset: text[..at].encode_utf16().count() as i64,
        length: part.encode_utf16().count() as i64,
        user_id: None,
        agent_id: None,
        group_id: None,
        chat_id: None,
        value: value.map(str::to_owned),
    }
}

/// Sends `text` with its marks and returns what the agent gets.
async fn agent_reads(text: &str, marks: Vec<inline_client::MessageEntityRecord>) -> String {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let mut message = dm_message(840, text);
    message.metadata.entities = marks;
    runtime.on_message(&message).await.unwrap();
    until(|| received(&harness).len() == 1).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    received(&harness).pop().unwrap().content.text
}

#[tokio::test]
async fn an_agent_reads_a_message_as_it_was_typed() {
    let text = "👋 Follow the spec\nKeep the old name\nin both\nNo, _init_ is in, use:\nlet name = \"new\"\nand `x` with care";
    let marks = |kind, part, value| mark(text, kind, part, value);
    let entities = vec![
        marks(
            "TYPE_TEXT_URL",
            "the spec",
            Some("https://ietf.org/rfc9110"),
        ),
        marks("TYPE_BLOCKQUOTE", "Keep the old name\nin both", None),
        marks("TYPE_ITALIC", "_init_", None),
        marks("TYPE_PRE", "let name = \"new\"", Some("swift")),
        marks("TYPE_CODE", "`x`", None),
        marks("TYPE_BOLD", "care", None),
        // Not a mark: nothing to say about it.
        marks("TYPE_URL", "both", None),
    ];
    assert_eq!(
        agent_reads(text, entities).await,
        "👋 Follow [the spec](https://ietf.org/rfc9110)\n> Keep the old name\n> in both\nNo, __init__ is in, use:\n```swift\nlet name = \"new\"\n```\nand `` `x` `` with **care**"
    );
}

/// As the iPhone app sends "Use ```await sleep(delay)``` add some".
#[tokio::test]
async fn code_in_a_sentence_gets_lines_of_its_own() {
    let text = "Use await sleep(delay)add some";
    let code = mark(text, "TYPE_PRE", "await sleep(delay)", None);
    assert_eq!(
        agent_reads(text, vec![code]).await,
        "Use \n```\nawait sleep(delay)\n```\nadd some"
    );
    let text = "> no\nlet a";
    let quoted = vec![
        mark(text, "TYPE_BLOCKQUOTE", text, None),
        mark(text, "TYPE_PRE", "let a", None),
    ];
    assert_eq!(
        agent_reads(text, quoted).await,
        "> > no\n> ```\n> let a\n> ```"
    );
}

/// The command is cut out of `/queue`, and a mention stays addressed.
#[tokio::test]
async fn marks_leave_commands_and_addresses_alone() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let text = "/queue read the spec";
    let mut message = dm_message(841, text);
    message.metadata.entities = vec![
        mark(text, "TYPE_BOLD", text, None),
        mark(text, "TYPE_BOT_COMMAND", "/queue", None),
        mark(text, "TYPE_TEXT_URL", "the spec", Some("https://a.b/c(d)")),
    ];
    runtime.on_message(&message).await.unwrap();
    until(|| received(&harness).len() == 1).await;
    assert_eq!(
        received(&harness)[0].content.text,
        "read [the spec](<https://a.b/c(d)>)"
    );
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn two_marks_on_the_same_words_stay_nested() {
    let text = "very big";
    let both = vec![
        mark(text, "TYPE_BOLD", "big", None),
        mark(text, "TYPE_ITALIC", "big", None),
    ];
    assert_eq!(agent_reads(text, both).await, "very **_big_**");
    for swapped in [false, true] {
        let text = "see parse()";
        let mut both = vec![
            mark(text, "TYPE_CODE", "parse()", None),
            mark(text, "TYPE_TEXT_URL", "parse()", Some("https://a.b/p")),
        ];
        if swapped {
            both.reverse();
        }
        let reads = agent_reads(text, both).await;
        assert_eq!(reads, "see [`parse()`](https://a.b/p)");
    }
}

/// Also what was said before the agent came in.
#[tokio::test]
async fn earlier_messages_keep_their_links() {
    let text = "Follow the spec";
    let mut message = dm_message(842, text);
    message.metadata.entities = vec![mark(
        text,
        "TYPE_TEXT_URL",
        "the spec",
        Some("https://a.b/c"),
    )];
    assert_eq!(
        crate::bridge::v2::intake::typed_text(&message),
        "Follow [the spec](https://a.b/c)"
    );
}
