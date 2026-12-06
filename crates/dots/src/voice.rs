//! Dot voice calls: the four HTTP calls around a WebRTC session.
//!
//! The media itself never passes through this crate. A WebRTC peer (the
//! Inline app) makes an SDP offer with an `oai-events` data channel and one
//! send/receive audio track; the bridge holds the ChatGPT token and uses
//! these calls to turn that offer into an answer, hand the call to the Dot,
//! hang up, and read the transcript afterwards. Shapes follow the
//! 2026-12-04 live probe against ChatGPT.app 26.1120.

use std::time::Duration;

use reqwest::{Method, header};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::client::{Body, DotsClient, Retry, read_json, read_limited};
use crate::error::{DotsError, DotsResult};

const CREATE: &str = "/tbo/{dot}/voice/calls";
const ATTACH: &str = "/tbo/{dot}/voice/calls/{call}/attach";
const STOP: &str = "/tbo/{dot}/voice/calls/{call}/stop";
const TRANSCRIPT: &str = "/tbo/{dot}/voice/calls/{call}/transcript";
/// Largest SDP accepted in either direction. Real ones are 1.5 to 3 KB.
pub const MAX_SDP_BYTES: usize = 64 * 1024;

/// A call ChatGPT allocated for an SDP offer.
#[derive(Clone)]
pub struct VoiceCall {
    /// Realtime call id (`rtc_…`), from the `Location` header.
    pub call_id: String,
    /// SDP answer to apply to the offering peer.
    pub answer_sdp: String,
    /// `OpenAI-Root-Thread-ID`: the Dot thread the call belongs to.
    pub root_thread_id: Option<String>,
    /// `OpenAI-Voice-Thread-ID`.
    pub voice_thread_id: Option<String>,
    /// `OpenAI-Cache-Expires-At`, as sent.
    pub cache_expires_at: Option<String>,
    /// Who hands the call to the Dot.
    pub attachment_owner: AttachmentOwner,
}

impl std::fmt::Debug for VoiceCall {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("VoiceCall")
            .field("call_id", &crate::redact_id(&self.call_id))
            .field("answer_len", &self.answer_sdp.len())
            .field("attachment_owner", &self.attachment_owner)
            .finish_non_exhaustive()
    }
}

impl VoiceCall {
    /// Whether the caller must `attach` the call. The ChatGPT app skips it
    /// only when the voice backend says it attaches the call itself.
    pub fn needs_attach(&self) -> bool {
        self.attachment_owner == AttachmentOwner::Client
    }
}

/// `OpenAI-Voice-Attachment-Owner`; absent means `client`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentOwner {
    /// The caller attaches the call (`POST …/attach`).
    Client,
    /// The voice backend attaches it.
    VoiceBackend,
}

/// Transcript ChatGPT keeps for a finished call.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct VoiceTranscript {
    /// `ready`, `unavailable`, or another state ChatGPT adds later.
    #[serde(default)]
    pub transcript_status: String,
    /// Lines in call order.
    #[serde(default)]
    pub messages: Vec<VoiceTranscriptLine>,
}

impl VoiceTranscript {
    /// Whether the transcript is final.
    pub fn is_ready(&self) -> bool {
        self.transcript_status == "ready"
    }
}

/// One spoken line. ChatGPT labels every line `role: user`, the Dot's lines
/// included, so callers that need the speaker take it from the live call's
/// `turn.done` events, not from here.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct VoiceTranscriptLine {
    /// Line id.
    #[serde(default)]
    pub id: String,
    /// RFC 3339 time.
    #[serde(default)]
    pub created_at: String,
    /// As sent; see the type docs.
    #[serde(default)]
    pub role: String,
    /// Spoken text.
    #[serde(default, deserialize_with = "text_of_content")]
    pub content: String,
}

fn text_of_content<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = Value::deserialize(deserializer)?;
    Ok(value
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned())
}

impl DotsClient {
    /// `POST /tbo/{dot}/voice/calls`: allocates a call for `offer_sdp` and
    /// returns ChatGPT's SDP answer. `dot_id` is the Dot's aeon id. A
    /// started call must be ended with [`DotsClient::stop_voice_call`].
    pub async fn start_voice_call(&self, dot_id: &str, offer_sdp: &str) -> DotsResult<VoiceCall> {
        check_sdp("offer", offer_sdp)?;
        let response = self
            .request(
                Method::POST,
                self.api(&["tbo", dot_id, "voice", "calls"]),
                Some(Body::Json(json!({ "sdp": offer_sdp }))),
                // A 401 means nothing was allocated, so one refresh is safe.
                Retry::OnUnauthorized,
            )
            .await?;
        let status = response.status();
        let headers = response.headers().clone();
        let content_type = header_str(&headers, header::CONTENT_TYPE.as_str()).unwrap_or_default();
        if !status.is_success() || content_type.starts_with("text/html") {
            // read_json maps challenges, rate limits and error details.
            read_json(CREATE, response).await?;
            return Err(DotsError::Challenge { endpoint: CREATE });
        }
        let call_id = header_str(&headers, header::LOCATION.as_str())
            .and_then(|location| call_id_from_location(&location))
            .ok_or_else(|| DotsError::Protocol(format!("{CREATE}: no call id in Location")))?;
        let bytes = read_limited(response, MAX_SDP_BYTES).await?;
        let answer_sdp = String::from_utf8(bytes)
            .map_err(|_| DotsError::Protocol(format!("{CREATE}: answer is not text")))?;
        check_sdp("answer", &answer_sdp)
            .map_err(|_| DotsError::Protocol(format!("{CREATE}: answer is not SDP")))?;
        let attachment_owner =
            match header_str(&headers, "openai-voice-attachment-owner").as_deref() {
                None | Some("client") => AttachmentOwner::Client,
                Some("voice-backend") => AttachmentOwner::VoiceBackend,
                Some(other) => {
                    return Err(DotsError::Protocol(format!(
                        "{CREATE}: unknown attachment owner {other:?}"
                    )));
                }
            };
        Ok(VoiceCall {
            call_id,
            answer_sdp,
            root_thread_id: header_str(&headers, "openai-root-thread-id"),
            voice_thread_id: header_str(&headers, "openai-voice-thread-id"),
            cache_expires_at: header_str(&headers, "openai-cache-expires-at"),
            attachment_owner,
        })
    }

    /// `POST /tbo/{dot}/voice/calls/{call}/attach`: hands the call to the
    /// Dot. Send it right after the peer applied the answer; the session
    /// may already be live before it returns.
    pub async fn attach_voice_call(&self, dot_id: &str, call_id: &str) -> DotsResult<()> {
        let url = self.api(&["tbo", dot_id, "voice", "calls", call_id, "attach"]);
        let response = self
            .request(Method::POST, url, None, Retry::OnUnauthorized)
            .await?;
        read_json(ATTACH, response).await.map(drop)
    }

    /// `POST /tbo/{dot}/voice/calls/{call}/stop`: hangs up. `duration` is
    /// how long the client was connected, when known.
    pub async fn stop_voice_call(
        &self,
        dot_id: &str,
        call_id: &str,
        duration: Option<Duration>,
    ) -> DotsResult<()> {
        let url = self.api(&["tbo", dot_id, "voice", "calls", call_id, "stop"]);
        let body = duration.map(|duration| {
            Body::Json(json!({
                "client_duration_ms": u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
            }))
        });
        let response = self
            .request(Method::POST, url, body, Retry::OnUnauthorized)
            .await?;
        read_json(STOP, response).await.map(drop)
    }

    /// `GET /tbo/{dot}/voice/calls/{call}/transcript`. Poll until
    /// [`VoiceTranscript::is_ready`]; a just-ended call may still be
    /// processing.
    pub async fn voice_call_transcript(
        &self,
        dot_id: &str,
        call_id: &str,
    ) -> DotsResult<VoiceTranscript> {
        let url = self.api(&["tbo", dot_id, "voice", "calls", call_id, "transcript"]);
        let response = self
            .request(Method::GET, url, None, Retry::OnUnauthorized)
            .await?;
        let value = read_json(TRANSCRIPT, response).await?;
        serde_json::from_value(value)
            .map_err(|error| DotsError::Protocol(format!("{TRANSCRIPT}: {error}")))
    }
}

fn check_sdp(what: &'static str, sdp: &str) -> DotsResult<()> {
    if sdp.len() > MAX_SDP_BYTES || !sdp.starts_with("v=0") || !sdp.contains("\nm=audio ") {
        return Err(DotsError::Attachment(format!(
            "the voice call {what} is not an audio SDP"
        )));
    }
    Ok(())
}

fn header_str(headers: &header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Last path segment of `Location` (`/v1/realtime/calls/rtc_…`), when it is
/// a plain id.
fn call_id_from_location(location: &str) -> Option<String> {
    let path = location.split(['?', '#']).next()?;
    let id = path.trim_end_matches('/').rsplit('/').next()?;
    let plain = !id.is_empty()
        && id.len() <= 200
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    plain.then(|| id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn call_id_comes_from_the_location_path() {
        assert_eq!(
            call_id_from_location("/v1/realtime/calls/rtc_u189_AbC-9?x=1").as_deref(),
            Some("rtc_u189_AbC-9")
        );
        assert_eq!(
            call_id_from_location("https://chatgpt.com/v1/realtime/calls/rtc_1/").as_deref(),
            Some("rtc_1")
        );
        assert_eq!(call_id_from_location("/v1/realtime/calls/a%2Fb"), None);
        assert_eq!(call_id_from_location(""), None);
    }

    #[test]
    fn only_audio_sdp_is_accepted() {
        let sdp = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
        assert!(check_sdp("offer", sdp).is_ok());
        assert!(check_sdp("offer", "").is_err());
        assert!(check_sdp("offer", "v=0\r\nm=video 9 UDP 96\r\n").is_err());
        assert!(check_sdp("offer", &format!("{sdp}{}", "a".repeat(MAX_SDP_BYTES))).is_err());
    }

    #[test]
    fn transcript_lines_keep_text() {
        let transcript: VoiceTranscript = serde_json::from_value(json!({
            "transcript_status": "ready",
            "messages": [{"id": "voice-1", "created_at": "2026-12-04T13:05:59Z", "role": "user",
                "account_user_id": "m", "content": {"text": "Hi", "attachments": []}}]
        }))
        .unwrap();
        assert!(transcript.is_ready());
        assert_eq!(transcript.messages[0].content, "Hi");
    }
}
