//! What the agent shows before its answer: pictures, files and pages.

use super::*;
use crate::bridge::v2::tools::{Tools, ToolsConfig};
use inline_agent_bridge::{HostToolCall, HostToolHandler as _, HostToolResult};
use inline_client::{HistoryRequest, MediaKind, MessageContent};

/// The smallest PNG.
const PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, b'I', b'H', b'D', b'R', 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae,
    0x42, 0x60, 0x82,
];

async fn calls(tools: &Arc<Tools>, tool: &str, arguments: serde_json::Value) -> HostToolResult {
    tools
        .call(HostToolCall {
            call_id: format!("call-{arguments}").chars().take(200).collect(),
            session_id: ProviderSessionId::new("fault-session").unwrap(),
            turn_id: TurnId::new("turn-1").unwrap(),
            tool_name: tool.to_owned(),
            arguments,
        })
        .await
}

/// The files in the chat, oldest first, with what they say.
async fn sent_media(runtime: &Runtime) -> Vec<(&'static str, Option<String>)> {
    let page = runtime.agent.bot.history(HistoryRequest {
        chat_id: inline_client::InlineId::new(9),
        limit: Some(50),
        before_message_id: None,
        after_message_id: None,
    });
    let mut messages = page.await.unwrap().messages;
    messages.sort_by_key(|message| message.message_id.get());
    let kinds = messages
        .into_iter()
        .filter_map(|message| match message.content {
            MessageContent::Media { kind, caption, .. } => Some((
                match kind {
                    MediaKind::Photo => "photo",
                    MediaKind::Video => "video",
                    _ => "file",
                },
                caption,
            )),
            _ => None,
        });
    kinds.collect()
}

/// Photos, files and a page go in order; one bad path sends none. A session
/// that began with an older bridge has the tool of before.
#[tokio::test]
async fn an_agent_shows_pictures_files_and_pages() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, _harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    connect(&runtime).await;
    let folder = cleanup.dir.join("folder");
    let tools = Tools::new(ToolsConfig {
        bot: runtime.agent.bot.clone(),
        provider: inline_agent_bridge::ProviderId::new("fault").unwrap(),
        bot_user_id: 2,
        owner_user_id: 1,
        agent_name: "Fault".to_owned(),
        folder: folder.clone(),
        attachments_dir: cleanup.dir.join("attachments"),
    });
    let tx = spawn_work(&runtime, &mut cleanup);
    let session = ProviderSessionId::new("fault-session").unwrap();
    tools.bind(&session, 9, tx.downgrade(), folder.clone());
    std::fs::create_dir_all(&folder).unwrap();
    let file = |name: &str, bytes: &[u8]| {
        let path = folder.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    };
    let (shot, text) = (file("shot.png", PNG), file("notes.txt", b"hello"));
    let page = file("page.html", b"<title>Signups</title><p>42</p>");
    let secret = file(".env", b"KEY=1");

    let refused = json!({ "paths": [shot, secret] });
    let refused = calls(&tools, "show_files", refused).await;
    assert!(!refused.success && refused.content.starts_with("Nothing was sent."));
    assert!(sent_media(&runtime).await.is_empty());

    let all = json!({ "paths": [shot, page, text], "caption": "Before and after" });
    let shown = calls(&tools, "show_files", all.clone()).await;
    assert!(shown.success, "{}", shown.content);
    assert!(
        shown
            .content
            .contains("shot.png is in the chat as an image.")
    );
    let photo = ("photo", Some("Before and after".to_owned()));
    assert_eq!(sent_media(&runtime).await, [photo, ("file", None)]);
    {
        let posted = posted.lock().unwrap();
        let (_, title) = posted.messages.iter().next().unwrap();
        assert_eq!((posted.messages.len(), title.as_str()), (1, "Signups"));
    }
    // Its app calls the tool again when the answer got lost.
    assert!(calls(&tools, "show_files", all).await.success);
    assert_eq!(posted.lock().unwrap().messages.len(), 1);

    let old = json!({ "path": shot, "kind": "file", "confirmed_intent": true });
    let old = calls(&tools, "return_attachment", old).await;
    assert!(old.success, "{}", old.content);
    assert_eq!(sent_media(&runtime).await.last().unwrap().0, "file");
}
