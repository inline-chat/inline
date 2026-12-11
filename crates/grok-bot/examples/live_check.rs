//! Live check of the Grok Bot connector against the owner's real bots.
//!
//! `GROK_SESSION=session.json live_check` lists the bots.
//! `GROK_SESSION=session.json live_check NAME [--send TEXT]` runs one bot's
//! connector, optionally sends TEXT, and prints events until the reply.
//! `GROK_COOKIES=cookies.json` (DevTools cookie JSON) is accepted instead and
//! saved to `GROK_SESSION`. Prints no cookies.
//! `GROK_KIT=kit.json` keeps the avatar kit; with `GROK_PROFILE=DIR` (a
//! Chrome profile) a missing kit is read from Grok's picker, headless.
//! `live_check --avatars OUT` writes every bot's avatar to OUT.
//! `live_check --ping` checks grok.com answers the JSON-RPC ping the
//! socket watchdog sends.
//! `live_check --interrupt NAME` asks NAME to stop its run (harmless when
//! idle) and clears its unread mark.

use std::sync::Arc;
use std::time::Duration;

use inline_grok_bot::avatar::Avatars;
use inline_grok_bot::browser::{CaptureConfig, find_chrome};
use inline_grok_bot::{GrokAgentConnector, GrokSettings, Session, SharedHub};
use inline_relay::{Connector, ConnectorEvent, ConnectorHealth, OutboundMessage, Speaker};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let session_path = std::path::PathBuf::from(std::env::var("GROK_SESSION")?);
    if let Ok(cookies) = std::env::var("GROK_COOKIES") {
        Session::from_cookie_json(&std::fs::read_to_string(cookies)?)?.save(&session_path)?;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let shared = Arc::new(SharedHub::new(session_path.clone()));
    let capture = std::env::var("GROK_PROFILE")
        .ok()
        .map(|profile| CaptureConfig {
            chrome: find_chrome().expect("Chrome"),
            profile_dir: profile.into(),
            session_path: session_path.clone(),
        });
    let kit = std::env::var("GROK_KIT").unwrap_or_else(|_| "avatar-kit.json".into());
    let avatars = Arc::new(Avatars::new(kit.into(), capture));
    let hub = shared.get().await?;
    println!("connected; {} capabilities", hub.capabilities().len());
    if args.first().map(String::as_str) == Some("--ping") {
        let started = std::time::Instant::now();
        let answer = hub
            .rpc("ping", serde_json::json!({}), Duration::from_secs(10))
            .await?;
        println!(
            "ping answered in {} ms: {answer}",
            started.elapsed().as_millis()
        );
        return Ok(());
    }
    let main = hub.main_agent_id().await?;
    let agents = hub.list_agents().await?;
    for agent in &agents {
        println!(
            "{:<14} mirror={} main={} avatar={:?}",
            agent.name,
            agent.is_mirrorable(),
            main.as_deref() == Some(agent.id.as_str()),
            avatars.locator(agent)
        );
    }
    if args.first().map(String::as_str) == Some("--interrupt") {
        let name = args.get(1).ok_or("--interrupt NAME")?;
        let agent = agents
            .iter()
            .find(|a| &a.name == name)
            .ok_or("no such bot")?;
        if agent.is_running_turn || agent.is_composing_message {
            return Err("that bot is working; not interrupting it from a check".into());
        }
        let had_run = hub.interrupt_run(&agent.id).await?;
        println!("interruptAgentRun: hadActiveRun={had_run}");
        hub.mark_agent_read(&agent.id).await?;
        println!("setAgentUnread: ok");
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--avatars") {
        let out = std::path::PathBuf::from(args.get(1).ok_or("--avatars OUT")?);
        std::fs::create_dir_all(&out)?;
        for agent in agents.iter().filter(|a| a.is_mirrorable()) {
            let mut locator = avatars.locator(agent).ok_or("no avatar")?;
            if let Some((shape, color)) = Avatars::approximate_look(&locator) {
                let started = std::time::Instant::now();
                let has = avatars.refresh_for(&agent.id, shape, color).await;
                println!(
                    "kit refresh for {}: {has} in {} ms",
                    agent.name,
                    started.elapsed().as_millis()
                );
                locator = avatars.locator(agent).ok_or("no avatar")?;
            }
            let file = avatars.render(&locator).ok_or("not drawn")?;
            let path = out.join(format!("{}.png", agent.name));
            std::fs::write(&path, &file.bytes)?;
            println!("{} -> {} ({locator})", agent.name, path.display());
        }
        return Ok(());
    }
    let Some(name) = args.first() else {
        return Ok(());
    };
    let agent = agents
        .iter()
        .find(|a| &a.name == name)
        .ok_or("no bot with that name")?;
    let text = args
        .iter()
        .position(|a| a == "--send")
        .and_then(|i| args.get(i + 1))
        .cloned();

    let connector = Arc::new(GrokAgentConnector::new(
        shared.clone(),
        agent.id.clone(),
        GrokSettings::default(),
        avatars.clone(),
    ));
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let runner = {
        let connector = connector.clone();
        tokio::spawn(async move { connector.run(None, tx).await })
    };

    let mut sent = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(150);
    while let Ok(Some(event)) = tokio::time::timeout_at(deadline, rx.recv()).await {
        match &event {
            ConnectorEvent::Message(m) => {
                let preview: String = m.text.chars().take(160).collect();
                println!(
                    "message {:?} id={} rev={} nonce={:?} options={:?}: {preview}",
                    m.speaker, m.id, m.revision, m.client_request_id, m.options
                );
                if sent && m.speaker == Speaker::Agent {
                    // Give a follow-up message a moment, then stop.
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    while let Ok(event) = rx.try_recv() {
                        println!("{event:?}");
                    }
                    break;
                }
            }
            other => println!("{other:?}"),
        }
        if matches!(event, ConnectorEvent::Health(ConnectorHealth::Ready))
            && let Some(text) = text.as_ref()
            && !sent
        {
            sent = true;
            let message = OutboundMessage {
                request_id: format!("inline-check-{}", uuid::Uuid::new_v4()),
                text: text.clone(),
                file: None,
                reply_to: None,
                context: None,
            };
            let started = std::time::Instant::now();
            let result = connector.send(&message).await;
            println!("send -> {result:?} in {} ms", started.elapsed().as_millis());
            if let Ok(id) = &result {
                let found = connector.find_sent(&message.request_id, None).await;
                println!(
                    "find_sent -> {found:?} (matches: {})",
                    found.as_ref().ok().and_then(|f| f.as_ref()) == Some(id)
                );
            }
        }
        if text.is_none() && matches!(event, ConnectorEvent::Health(ConnectorHealth::Ready)) {
            break;
        }
    }
    println!("{}", connector.describe().await);
    runner.abort();
    Ok(())
}
