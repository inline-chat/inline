//! Live check of the Rust Muse link against a real VM.
//!
//! `MUSE_CREDS=path/to/creds.json [MUSE_SOCKS5=127.0.0.1:1080] link_check [SIDE_CHAT_ID [--send]]`
//!
//! Without `--send` it only reads (identity, sessions, history). With
//! `--send` it posts one labelled message to the given side chat and prints
//! the streamed events until the reply is done. Prints no tokens.

use std::time::{Duration, Instant};

use inline_muse::{Credentials, LinkOptions, MuseClient, SendChat};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let creds: Credentials =
        serde_json::from_str(&std::fs::read_to_string(std::env::var("MUSE_CREDS")?)?)?;
    let options = LinkOptions {
        socks5: std::env::var("MUSE_SOCKS5").ok(),
    };
    let args: Vec<String> = std::env::args().skip(1).collect();
    let side_chat = args.first().cloned();
    let send = args.iter().any(|a| a == "--send");

    let t0 = Instant::now();
    let client = MuseClient::connect(&creds, &options).await?;
    println!("connect ok in {} ms", t0.elapsed().as_millis());

    let identity = client.identity().await?;
    println!(
        "identity keys: {:?}",
        identity
            .as_object()
            .map(|o| o.keys().cloned().collect::<Vec<_>>())
    );
    let sessions = client.sessions().await?;
    println!(
        "sessions: {} ({} side chats)",
        sessions.len(),
        sessions
            .iter()
            .filter(|s| s.get("is_thread").and_then(|v| v.as_bool()) == Some(true))
            .count()
    );

    let (events, more) = client.history(side_chat.as_deref(), 6, None).await?;
    println!("history: {} events, has_more={more}", events.len());
    for e in &events {
        let text = e
            .str("display_text")
            .unwrap_or("")
            .chars()
            .take(60)
            .collect::<String>();
        println!(
            "  {} {} {:?}",
            e.name,
            e.message_id()
                .map(inline_muse::redact_id)
                .unwrap_or_default(),
            text
        );
    }

    if send {
        let session = side_chat.ok_or("--send needs a side chat id")?;
        let mut events = client.subscribe(Some(&session)).await?;
        let t1 = Instant::now();
        let ack = client
            .send(&SendChat {
                text: "[Inline bridge probe, Rust] Reply with exactly: RUST PONG".into(),
                session_id: Some(session.clone()),
                in_reply_to: None,
                request_id: Some(uuid::Uuid::new_v4().to_string()),
                context: None,
                image: None,
            })
            .await?;
        println!(
            "sent {} thread={}",
            inline_muse::redact_id(&ack.message_id),
            ack.is_thread
        );
        let deadline = Instant::now() + Duration::from_secs(120);
        let mut reply = String::new();
        while Instant::now() < deadline {
            let Ok(next) = tokio::time::timeout(Duration::from_secs(30), events.next()).await
            else {
                break;
            };
            let Some(event) = next? else { break };
            match event.name.as_str() {
                "delta.text_append" => reply.push_str(event.str("text").unwrap_or("")),
                "delta.message_done" => {
                    println!(
                        "event {} after {} ms; reply {:?}",
                        event.name,
                        t1.elapsed().as_millis(),
                        reply
                    );
                    break;
                }
                other => println!("event {other}"),
            }
        }
    }
    println!(
        "link still open: {}",
        client.link().close_reason().is_none()
    );
    Ok(())
}
