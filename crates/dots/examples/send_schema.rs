//! Lab: which extra send fields does the Dots messages endpoint accept?
//! Sends to a throwaway thread rooted at a header; prints status + body.
//! cargo run -p inline-dots --example send_schema -- /path/to/codex [variant...]
use inline_dots::{CodexAppServerTokenSource, DotsClient, DotsConfig, discover};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

fn rid() -> String {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!(
        "{:08x}-{:04x}-4{:03x}-8{:03x}-{:012x}",
        (n >> 32) as u32,
        (n >> 16) as u16,
        (n & 0xfff) as u16,
        ((n >> 4) & 0xfff) as u16,
        (n as u64) & 0xffff_ffff_ffff
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let codex = args.next().unwrap_or_else(|| "codex".into());
    let variants: Vec<String> = args.collect();
    let client = DotsClient::new(
        DotsConfig::default(),
        Arc::new(CodexAppServerTokenSource::new(codex)),
    )?;
    let room = discover(&client).await?;
    for v in variants {
        let id = rid();
        let mut body = json!({
            "content": {"text": format!("[schema lab {v}] ignore this message, no reply needed."), "attachments": []},
            "request_id": id, "idempotency_token": id, "timezone_offset_min": 0
        });
        let extra: Value = serde_json::from_str(&v)?;
        if let (Value::Object(b), Value::Object(e)) = (&mut body, extra) {
            for (k, x) in e {
                b.insert(k, x);
            }
        }
        let (status, text) = client.post_message_raw(&room.room_id, body).await?;
        println!(
            "{v}\n  -> {status} {}",
            text.replace('\n', " ")
                .chars()
                .take(700)
                .collect::<String>()
        );
    }
    Ok(())
}
