//! Unified attention queue wire types, mirroring `packages/core/src/attention.ts`.
//! Live REST ops are `answer`/`approve`/`ack`/`action`/`secret` (see pf-client);
//! there is no generic `/resolve` or `/dismiss` endpoint.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttentionKind {
    Decision,
    #[default]
    Notice,
    Approval,
    Secret,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttentionStatus {
    #[default]
    Open,
    Answered,
    Acknowledged,
    Approved,
    Denied,
    Fulfilled,
    Cancelled,
    Expired,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionOption {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub style: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSecretMeta {
    #[serde(default)]
    pub name: String,
    /// Display hint only; never a secret value.
    #[serde(default, alias = "secret_hint")]
    pub hint: Option<String>,
    #[serde(default, alias = "secret_key")]
    pub key: Option<String>,
    #[serde(default)]
    pub env_file: Option<String>,
    #[serde(default)]
    pub inject_threads: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: AttentionKind,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub thread_key: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub segment_id: Option<String>,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub anchor_entry_id: Option<String>,
    #[serde(default)]
    pub anchor_entry_seq: Option<u64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub options: Option<Vec<AttentionOption>>,
    #[serde(default)]
    pub action: Option<serde_json::Value>,
    #[serde(default)]
    pub secret_meta: Option<AttentionSecretMeta>,
    #[serde(default)]
    pub blocking: bool,
    #[serde(default)]
    pub urgent: bool,
    #[serde(default)]
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub cooldown_until: Option<String>,
    #[serde(default)]
    pub occurrence_count: u64,
    #[serde(default)]
    pub status: AttentionStatus,
    #[serde(default)]
    pub resolution: Option<serde_json::Value>,
    #[serde(default)]
    pub legacy_ref: Option<String>,
    #[serde(default, rename = "createdAt")]
    pub created_at: String,
    #[serde(default, rename = "updatedAt")]
    pub updated_at: String,
    #[serde(default, rename = "resolvedAt")]
    pub resolved_at: Option<String>,
}

impl AttentionItem {
    pub fn is_open(&self) -> bool {
        matches!(self.status, AttentionStatus::Open)
    }
    fn priority(&self) -> u8 {
        match self.kind {
            AttentionKind::Approval | AttentionKind::Secret => 0,
            _ if self.urgent => 1,
            _ => 2,
        }
    }
}

/// Deterministic: approvals/secrets first, then urgent, then newest (id tiebreak).
pub fn sort_open_attention(mut items: Vec<AttentionItem>) -> Vec<AttentionItem> {
    items.retain(|i| i.is_open());
    items.sort_by(|a, b| {
        a.priority()
            .cmp(&b.priority())
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    items
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSnapshot {
    #[serde(default)]
    pub items: Vec<AttentionItem>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub per_topic: std::collections::HashMap<String, u64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(id: &str, kind: AttentionKind, urgent: bool, created: &str) -> AttentionItem {
        AttentionItem {
            id: id.into(),
            kind,
            urgent,
            created_at: created.into(),
            title: format!("Title {id}"),
            ..Default::default()
        }
    }
    #[test]
    fn deserializes_live_json() {
        let j = r#"{"id":"att_1","kind":"secret","source":"secrets","threadKey":"main","threadId":null,"segmentId":null,"topicId":null,"anchorEntryId":null,"anchorEntrySeq":null,"title":"API key needed","body":"Provide key","options":null,"action":null,"secretMeta":{"name":"API_KEY","envFile":".env","injectThreads":true},"blocking":true,"urgent":true,"dedupeKey":null,"cooldownUntil":null,"occurrenceCount":1,"status":"open","resolution":null,"legacyRef":null,"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z","resolvedAt":null}"#;
        let it: AttentionItem = serde_json::from_str(j).expect("parse");
        assert_eq!(it.kind, AttentionKind::Secret);
        assert_eq!(
            it.secret_meta.as_ref().map(|m| m.name.as_str()),
            Some("API_KEY")
        );
    }
    #[test]
    fn sort_approvals_secrets_urgent_first_then_newest() {
        let mut v = sort_open_attention(vec![
            item("n1", AttentionKind::Notice, false, "2026-01-03T00:00:00Z"),
            item("a1", AttentionKind::Approval, false, "2026-01-01T00:00:00Z"),
            item("u1", AttentionKind::Notice, true, "2026-01-02T00:00:00Z"),
            item("s1", AttentionKind::Secret, false, "2026-01-01T00:00:00Z"),
        ]);
        assert_eq!(
            v.drain(..).map(|i| i.id).collect::<Vec<_>>(),
            vec!["a1", "s1", "u1", "n1"]
        );
        let mut resolved = item("x", AttentionKind::Approval, true, "2026-01-09T00:00:00Z");
        resolved.status = AttentionStatus::Approved;
        assert!(sort_open_attention(vec![resolved]).is_empty());
    }
}
