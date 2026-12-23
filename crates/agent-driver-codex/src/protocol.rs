//! The Codex app-server shapes this driver reads as types. Everything else is
//! read from the JSON where it is used.

use inline_agent_bridge::sanitize_diagnostic_text;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientInfo {
    pub name: String,
    pub title: Option<String>,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InitializeParams {
    pub client_info: ClientInfo,
    pub capabilities: InitializeCapabilities,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InitializeCapabilities {
    pub experimental_api: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opt_out_notification_methods: Vec<String>,
}

impl InitializeParams {
    pub fn inline(version: impl Into<String>) -> Self {
        Self {
            client_info: ClientInfo {
                name: "inline_agent_bridge".to_string(),
                title: Some("Inline Agent Bridge".to_string()),
                version: version.into(),
            },
            capabilities: InitializeCapabilities {
                experimental_api: true,
                // The turn's whole diff again after every edit; Inline shows
                // each file change from its own item.
                opt_out_notification_methods: vec!["turn/diff/updated".to_string()],
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelListResponse {
    pub data: Vec<CodexModelOption>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexModelOption {
    pub model: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub supported_reasoning_efforts: Vec<CodexReasoningOption>,
    #[serde(default)]
    pub default_reasoning_effort: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexReasoningOption {
    pub reasoning_effort: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PermissionProfileListResponse {
    pub data: Vec<CodexPermissionOption>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexPermissionOption {
    pub id: String,
    pub description: Option<String>,
    /// Older stable app-server responses omitted this field. Treat omission as
    /// selectable; an explicit `false` is the only safe reason to disable it.
    #[serde(default)]
    pub allowed: Option<bool>,
}

/// `project/list` (experimental API): Codex's saved projects.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectListResponse {
    pub data: Vec<CodexProject>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexProject {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub roots: Vec<CodexProjectRoot>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct CodexProjectRoot {
    pub path: std::path::PathBuf,
}

/// Project only usage windows; never forward account, credit or billing fields.
pub(crate) fn normalize_usage_limits(value: &Value) -> Vec<inline_agent_bridge::DriverUsageWindow> {
    let buckets = match value.get("rateLimitsByLimitId").and_then(Value::as_object) {
        Some(buckets) => buckets.values().take(8).collect::<Vec<_>>(),
        None => value.get("rateLimits").into_iter().collect(),
    };
    let mut windows = Vec::new();
    // The workspace's monthly cap on this person. Every bucket repeats it.
    let spend = buckets
        .iter()
        .filter_map(|bucket| bucket.get("individualLimit"))
        .find(|limit| {
            limit
                .get("limit")
                .and_then(Value::as_str)
                .is_some_and(|limit| limit != "unlimited")
        });
    for bucket in &buckets {
        let label = bucket
            .get("limitName")
            .and_then(Value::as_str)
            .or_else(|| bucket.get("limitId").and_then(Value::as_str))
            .and_then(sanitize_diagnostic_text)
            .filter(|label| !label.trim().is_empty())
            .unwrap_or_else(|| "Codex".to_string());
        for key in ["primary", "secondary"] {
            let Some(window) = bucket.get(key) else {
                continue;
            };
            let Some(used) = window.get("usedPercent").and_then(Value::as_i64) else {
                continue;
            };
            windows.push(inline_agent_bridge::DriverUsageWindow {
                label: label.chars().take(80).collect(),
                used_percent: used.clamp(0, 100) as u8,
                window_minutes: window
                    .get("windowDurationMins")
                    .and_then(Value::as_i64)
                    .filter(|value| *value > 0),
                resets_at: window
                    .get("resetsAt")
                    .and_then(Value::as_i64)
                    .filter(|value| *value > 0),
            });
        }
    }
    if let Some(spend) = spend
        && let Some(left) = spend.get("remainingPercent").and_then(Value::as_i64)
    {
        windows.push(inline_agent_bridge::DriverUsageWindow {
            label: if spend.get("unit").and_then(Value::as_str) == Some("usd") {
                "Monthly spend".to_string()
            } else {
                "Monthly credit limit".to_string()
            },
            used_percent: (100 - left.clamp(0, 100)) as u8,
            window_minutes: None,
            resets_at: spend
                .get("resetsAt")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0),
        });
    }
    windows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_windows_prefer_current_buckets_and_preserve_unknown_data() {
        let windows = normalize_usage_limits(&serde_json::json!({
            "rateLimits": {"primary": {"usedPercent": 0}},
            "rateLimitsByLimitId": {"codex": {
                "limitName": "Codex", "planType": "private-plan", "credits": {"balance": "private"},
                "primary": {"usedPercent": -1, "windowDurationMins": 300, "resetsAt": null},
                "secondary": {"usedPercent": 120, "windowDurationMins": 10080, "resetsAt": 1788600000}
            }}
        }));
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].used_percent, 0);
        assert_eq!(windows[0].resets_at, None);
        assert_eq!(windows[1].used_percent, 100);
        assert_eq!(windows[1].window_minutes, Some(10080));
        assert_eq!(windows[1].resets_at, Some(1788600000));
        assert!(!serde_json::to_string(&windows).unwrap().contains("private"));
        assert!(
            normalize_usage_limits(&serde_json::json!({"rateLimits":{"primary":{}}})).is_empty()
        );
        assert!(normalize_usage_limits(&serde_json::json!({"rateLimits":null})).is_empty());
        // A workspace's monthly cap, once however many buckets repeat it.
        let cap = serde_json::json!({"unit": "usd", "limit": "50.00", "used": "40.00",
            "remainingPercent": 20, "resetsAt": 1_900_000_000});
        let windows = normalize_usage_limits(&serde_json::json!({"rateLimitsByLimitId": {
            "codex": {"individualLimit": cap}, "other": {"individualLimit": cap}}}));
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "Monthly spend");
        assert_eq!(windows[0].used_percent, 80);
        assert_eq!(windows[0].resets_at, Some(1_900_000_000));
        assert!(
            normalize_usage_limits(&serde_json::json!({"rateLimits": {
                "individualLimit": {"limit": "unlimited", "remainingPercent": 100}}}))
            .is_empty()
        );
        assert!(normalize_usage_limits(&serde_json::json!({"rateLimitsByLimitId":{}, "rateLimits":{"primary":{"usedPercent":0}}})).is_empty());
    }

    #[test]
    fn initialize_identifies_inline() {
        let value = serde_json::to_value(InitializeParams::inline("0.6.2"))
            .expect("serialize initialize params");
        assert_eq!(value["clientInfo"]["name"], "inline_agent_bridge");
        assert_eq!(value["clientInfo"]["version"], "0.6.2");
        assert_eq!(value["capabilities"]["experimentalApi"], true);
        assert_eq!(
            value["capabilities"]["optOutNotificationMethods"],
            serde_json::json!(["turn/diff/updated"])
        );
    }
}
