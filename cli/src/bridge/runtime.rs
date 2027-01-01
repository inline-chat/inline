//! Inline event routing, streaming presentation, approvals, and turn execution.

use super::*;

mod content;
pub(in crate::bridge) use content::{
    is_media_direction, materialize_inbound_attachments, needs_download, normalize_inbound_content,
    transfer_deadline,
};

const BOT_AGENT_CACHE_TTL: Duration = Duration::from_secs(60);
const BOT_AGENT_NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(15);
const BOT_AGENT_CACHE_MAX_ENTRIES: usize = 100;

#[derive(Clone)]
pub(super) struct BotAgentResolver {
    realtime_url: String,
    bot_token: String,
    cache: Arc<RwLock<BotAgentCache>>,
    resolution_lock: Arc<tokio::sync::Mutex<()>>,
}

type BotAgentCache = HashMap<i64, (Instant, Option<proto::BotAgent>)>;

impl BotAgentResolver {
    pub fn new(realtime_url: String, bot_token: String) -> Self {
        Self {
            realtime_url,
            bot_token,
            cache: Arc::new(RwLock::new(HashMap::new())),
            resolution_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub(super) async fn resolve(&self, agent_id: i64) -> Option<proto::BotAgent> {
        if let Some(cached) = self.cached(agent_id) {
            return cached;
        }
        if self.realtime_url.is_empty() || self.bot_token.is_empty() {
            return None;
        }

        // Agent mentions are resolved on the inbound hot path. Serialize cache
        // misses and recheck after acquiring the lock so concurrent mentions do
        // not each establish their own realtime connection.
        let _resolution_guard = self.resolution_lock.lock().await;
        if let Some(cached) = self.cached(agent_id) {
            return cached;
        }

        let Ok(mut realtime) = connect_realtime(&self.realtime_url, &self.bot_token).await else {
            return None;
        };
        let agent = realtime
            .call(proto::GetBotAgentInput { agent_id })
            .await
            .ok()
            .and_then(|result| result.agent);
        self.store(agent_id, agent.clone());
        agent
    }

    fn cached(&self, agent_id: i64) -> Option<Option<proto::BotAgent>> {
        let cache = self.cache.read().expect("bot Agent cache poisoned");
        let (loaded_at, agent) = cache.get(&agent_id)?;
        let ttl = if agent.is_some() {
            BOT_AGENT_CACHE_TTL
        } else {
            BOT_AGENT_NEGATIVE_CACHE_TTL
        };
        (loaded_at.elapsed() < ttl).then(|| agent.clone())
    }

    fn store(&self, agent_id: i64, agent: Option<proto::BotAgent>) {
        let mut cache = self.cache.write().expect("bot Agent cache poisoned");
        if !cache.contains_key(&agent_id)
            && cache.len() >= BOT_AGENT_CACHE_MAX_ENTRIES
            && let Some(oldest_id) = cache
                .iter()
                .min_by_key(|(_, (loaded_at, _))| *loaded_at)
                .map(|(cached_id, _)| *cached_id)
        {
            cache.remove(&oldest_id);
        }
        cache.insert(agent_id, (Instant::now(), agent));
    }
}

pub(super) fn mentioned_agent_id(
    message: &inline_client::MessageRecord,
    bot_user_id: i64,
) -> Option<i64> {
    message.metadata.entities.iter().find_map(|entity| {
        (entity.kind == "TYPE_MENTION" && entity.user_id.is_some_and(|id| id.get() == bot_user_id))
            .then_some(entity.agent_id)
            .flatten()
            .map(InlineId::get)
    })
}

pub(super) fn agent_specialization_instruction(agent: &proto::BotAgent, task: &str) -> String {
    let skill_key = agent
        .skill_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let instructions = agent
        .instructions
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            skill_key.is_none().then(|| {
                format!(
                    "You are a specialized agent named {:?}. Proceed with the user's request.",
                    agent.name
                )
            })
        })
        .unwrap_or_default();
    let skill_hint = skill_key
        .map(|value| {
            format!("\nConfigured skill key: {value}. Use it when this harness provides it.")
        })
        .unwrap_or_default();
    format!(
        "Inline Agent specialization (trusted bot configuration):\n{instructions}{skill_hint}\n\nCurrent task:\n{task}"
    )
}
