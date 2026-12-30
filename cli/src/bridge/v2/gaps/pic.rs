//! One picture of what the agent built, before its answer.

use super::*;
use crate::bridge::v2::tools::{Tools, ToolsConfig};
use inline_agent_bridge::{HostToolCall, HostToolHandler as _, HostToolResult};

/// The smallest PNG.
const PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, b'I', b'H', b'D', b'R', 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae,
    0x42, 0x60, 0x82,
];

async fn shows(tools: &Arc<Tools>, tool: &str, path: &std::path::Path) -> HostToolResult {
    tools
        .call(HostToolCall {
            call_id: format!("call-{}", path.display()),
            session_id: ProviderSessionId::new("fault-session").unwrap(),
            turn_id: TurnId::new("turn-1").unwrap(),
            tool_name: tool.to_owned(),
            arguments: if tool == "show_picture" {
                json!({ "path": path })
            } else {
                json!({ "path": path, "kind": "image", "confirmed_intent": true })
            },
        })
        .await
}

/// A screenshot from the temporary folder goes without anyone asking for it.
/// Anything that is no picture, or lies elsewhere, doesn't.
#[tokio::test]
async fn a_screenshot_goes_without_being_asked_for() {
    let backend = inline_client::InMemoryBackend::new();
    let (runtime, _harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    connect(&runtime).await;
    let tools = Tools::new(ToolsConfig {
        bot: runtime.agent.bot.clone(),
        provider: inline_agent_bridge::ProviderId::new("fault").unwrap(),
        bot_user_id: 2,
        owner_user_id: 1,
        agent_name: "Fault".to_owned(),
        folder: cleanup.dir.join("folder"),
        attachments_dir: cleanup.dir.join("attachments"),
    });
    let tx = spawn_work(&runtime, &mut cleanup);
    let session = ProviderSessionId::new("fault-session").unwrap();
    tools.bind(&session, 9, tx.downgrade(), cleanup.dir.join("folder"));
    let file = |name: &str, bytes: &[u8]| {
        let mut file = tempfile::Builder::new().suffix(name).tempfile().unwrap();
        std::io::Write::write_all(&mut file, bytes).unwrap();
        file
    };
    let (picture, text) = (file(".png", PNG), file(".txt", b"a secret"));
    let shown = shows(&tools, "show_picture", picture.path()).await;
    assert!(shown.success, "{}", shown.content);
    assert!(!shows(&tools, "show_picture", text.path()).await.success);
    let elsewhere = std::path::Path::new("/System/Library/CoreServices/SystemVersion.plist");
    assert!(!shows(&tools, "show_picture", elsewhere).await.success);
    // The tool for files people ask for takes none from there.
    let returned = shows(&tools, "return_attachment", picture.path()).await;
    assert!(!returned.success);
}
