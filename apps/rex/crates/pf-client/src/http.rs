//! Typed HTTP client for `fkd` with Bearer auth and connection-generation guards.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use pf_core::{
    ApprovalRecord, ApprovalsResponse, AttentionItem, AttentionKind, AttentionSnapshot,
    CreateTopicRequest, DesignComment, DesignDetail, HealthResponse, LedgerResponse,
    LibraryResponse, ModelsResponse, PageComment, PageDetail, ProvidersResponse, QueueResponse,
    SendMessageRequest, SendMessageResponse, SendReviewRequest, SendReviewResponse, SkillsResponse,
    SnapshotResponse, ThreadRecord, ThreadsResponse, Topic, TopicEnvelope, TopicHubResponse,
    TopicMergeResponse, TopicPatch, TopicsResponse, WikiCullBatch, WikiCullResponse,
    WikiNodeResponse, WikiTreeResponse, WikiUsageResponse, WikiUsageStats,
};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use url::Url;

use crate::error::ClientError;

#[derive(Debug, Clone)]
pub struct FkdClient {
    http: Client,
    base_url: String,
    token: Option<String>,
    generation: Arc<AtomicU64>,
}

impl FkdClient {
    pub fn new(base_url: impl Into<String>, token: Option<String>) -> Result<Self, ClientError> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()?;
        let base_url = base_url.into().trim().trim_end_matches('/').to_string();
        let _ = Url::parse(&base_url)?;
        Ok(Self {
            http,
            base_url,
            token: token
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty()),
            generation: Arc::new(AtomicU64::new(1)),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    pub fn host_label(&self) -> String {
        Url::parse(&self.base_url)
            .ok()
            .and_then(|u| u.host_str().map(ToOwned::to_owned))
            .unwrap_or_else(|| "fkd".to_string())
    }

    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Adopts the app-level connection generation so every async action,
    /// WebSocket frame, and resync carries the current server's token.
    pub fn set_generation(&self, generation: u64) {
        self.generation.store(generation, Ordering::SeqCst);
    }

    pub fn bump_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn check_generation(&self, expected: u64) -> Result<(), ClientError> {
        let got = self.current_generation();
        if got != expected {
            return Err(ClientError::StaleGeneration { got, expected });
        }
        Ok(())
    }

    pub fn ws_url(&self) -> Result<String, ClientError> {
        let mut url = Url::parse(&format!("{}/api/ws", self.base_url))?;
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        let _ = url.set_scheme(scheme);
        if let Some(tok) = self.token.as_deref() {
            url.query_pairs_mut().append_pair("token", tok);
        }
        Ok(url.to_string())
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.http.request(method, url);
        if let Some(tok) = self.token.as_deref() {
            req = req.bearer_auth(tok);
        }
        req
    }

    async fn send_json<T: DeserializeOwned>(
        &self,
        builder: RequestBuilder,
    ) -> Result<T, ClientError> {
        self.send_json_capped(builder, Self::MAX_JSON_BYTES).await
    }

    async fn send_json_capped<T: DeserializeOwned>(
        &self,
        builder: RequestBuilder,
        max_bytes: usize,
    ) -> Result<T, ClientError> {
        let mut resp = builder.send().await?;
        let status = resp.status();
        if !status.is_success() {
            let text = Self::read_error_text(resp, Self::MAX_ERROR_BYTES).await;
            let message = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .or_else(|| v.get("message"))
                        .and_then(|m| m.as_str())
                        .map(ToOwned::to_owned)
                })
                .unwrap_or_else(|| {
                    if text.trim().is_empty() {
                        status
                            .canonical_reason()
                            .unwrap_or("request failed")
                            .to_string()
                    } else {
                        text.trim().chars().take(240).collect()
                    }
                });
            return Err(ClientError::Api {
                status: status.as_u16(),
                message,
            });
        }
        if let Some(len) = resp.content_length()
            && len as usize > max_bytes
        {
            return Err(ClientError::Api {
                status: 413,
                message: format!("response exceeds {max_bytes} byte limit"),
            });
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(ClientError::Api {
                    status: 413,
                    message: format!("response exceeds {max_bytes} byte limit"),
                });
            }
            buf.extend_from_slice(&chunk);
        }
        if status == StatusCode::NO_CONTENT && buf.iter().all(|b| b.is_ascii_whitespace()) {
            return Ok(serde_json::from_str("null")?);
        }
        Ok(serde_json::from_slice(&buf)?)
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, ClientError> {
        self.send_json(self.request(Method::GET, path)).await
    }

    async fn post_json<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ClientError> {
        self.send_json(self.request(Method::POST, path).json(body))
            .await
    }

    async fn patch_json<B: Serialize, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ClientError> {
        self.send_json(self.request(Method::PATCH, path).json(body))
            .await
    }

    async fn delete_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, ClientError> {
        self.send_json(self.request(Method::DELETE, path)).await
    }

    /// Maximum bytes buffered for JSON API responses (32 MiB).
    pub const MAX_JSON_BYTES: usize = 32 * 1024 * 1024;
    /// Maximum bytes buffered for image/thumbnail/blob downloads (16 MiB).
    pub const MAX_MEDIA_BYTES: usize = 16 * 1024 * 1024;
    /// Maximum bytes buffered when reading an error response body (64 KiB).
    pub const MAX_ERROR_BYTES: usize = 64 * 1024;

    async fn read_error_text(mut resp: reqwest::Response, max_bytes: usize) -> String {
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            let remaining = max_bytes.saturating_sub(buf.len());
            if remaining == 0 {
                break;
            }
            let take = chunk.len().min(remaining);
            buf.extend_from_slice(&chunk[..take]);
            if take < chunk.len() {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn get_bytes(&self, path: &str) -> Result<Vec<u8>, ClientError> {
        self.get_bytes_capped(path, Self::MAX_MEDIA_BYTES).await
    }

    async fn get_bytes_capped(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, ClientError> {
        let mut resp = self.request(Method::GET, path).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let text = Self::read_error_text(resp, Self::MAX_ERROR_BYTES).await;
            return Err(ClientError::Api {
                status: status.as_u16(),
                message: if text.trim().is_empty() {
                    status
                        .canonical_reason()
                        .unwrap_or("request failed")
                        .to_string()
                } else {
                    text.trim().chars().take(240).collect()
                },
            });
        }
        if let Some(len) = resp.content_length()
            && len as usize > max_bytes
        {
            return Err(ClientError::Api {
                status: 413,
                message: format!("media response exceeds {max_bytes} byte limit"),
            });
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(ClientError::Api {
                    status: 413,
                    message: format!("media response exceeds {max_bytes} byte limit"),
                });
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    // --- Core / System ---

    pub async fn health(&self) -> Result<HealthResponse, ClientError> {
        self.get("/health").await
    }

    pub async fn status(&self) -> Result<serde_json::Value, ClientError> {
        self.get("/api/v1/status").await
    }

    pub async fn snapshot(&self) -> Result<SnapshotResponse, ClientError> {
        self.get("/api/v1/snapshot").await
    }

    pub async fn status_board(&self) -> Result<serde_json::Value, ClientError> {
        self.get("/api/v1/status-board").await
    }

    pub async fn skills(&self) -> Result<SkillsResponse, ClientError> {
        self.get("/api/v1/skills").await
    }

    pub async fn providers(&self) -> Result<ProvidersResponse, ClientError> {
        self.get("/api/v1/providers").await
    }

    pub async fn provider_models(&self, provider_id: &str) -> Result<ModelsResponse, ClientError> {
        let encoded = encode_segment(provider_id);
        self.get(&format!("/api/v1/providers/{encoded}/models"))
            .await
    }

    // --- Main / Ledger / Queue ---

    pub async fn ledger(
        &self,
        limit: usize,
        before_seq: Option<u64>,
        after_seq: Option<u64>,
    ) -> Result<LedgerResponse, ClientError> {
        let mut qs = format!("?limit={limit}");
        if let Some(b) = before_seq {
            qs.push_str(&format!("&before_seq={b}"));
        }
        if let Some(a) = after_seq {
            qs.push_str(&format!("&after_seq={a}"));
        }
        self.get(&format!("/api/v1/ledger{qs}")).await
    }

    /// Fetches every ledger entry strictly after `after_seq`, paginating until drained.
    pub async fn ledger_since(
        &self,
        mut after_seq: u64,
        page_size: usize,
    ) -> Result<Vec<pf_core::LedgerEntry>, ClientError> {
        let limit = page_size.max(1);
        let mut all = Vec::new();
        loop {
            let page = self.ledger(limit, None, Some(after_seq)).await?;
            if page.entries.is_empty() {
                break;
            }
            let page_len = page.entries.len();
            let max_seq = page
                .entries
                .iter()
                .map(|e| e.seq)
                .max()
                .unwrap_or(after_seq);
            all.extend(page.entries);
            if max_seq <= after_seq || page_len < limit {
                break;
            }
            after_seq = max_seq;
        }
        Ok(all)
    }

    pub async fn send_main_message(
        &self,
        req: &SendMessageRequest,
    ) -> Result<SendMessageResponse, ClientError> {
        self.post_json("/api/v1/main/message", req).await
    }

    pub async fn switch_main(
        &self,
        provider: &str,
        model: Option<&str>,
    ) -> Result<serde_json::Value, ClientError> {
        let body = serde_json::json!({ "provider": provider, "model": model });
        self.post_json("/api/v1/main/switch", &body).await
    }

    pub async fn reset_main(&self) -> Result<serde_json::Value, ClientError> {
        self.post_json("/api/v1/main/reset", &serde_json::json!({}))
            .await
    }

    pub async fn interrupt_main(&self) -> Result<serde_json::Value, ClientError> {
        self.post_json("/api/v1/main/interrupt", &serde_json::json!({}))
            .await
    }

    pub async fn queue(&self, owner_id: &str) -> Result<QueueResponse, ClientError> {
        self.get(&format!("/api/v1/queue?owner={}", encode_segment(owner_id)))
            .await
    }

    pub async fn reorder_queue(
        &self,
        ordered_ids: &[String],
    ) -> Result<QueueResponse, ClientError> {
        self.post_json(
            "/api/v1/queue/reorder",
            &serde_json::json!({ "orderedIds": ordered_ids }),
        )
        .await
    }

    pub async fn send_queue_now(&self, id: &str) -> Result<serde_json::Value, ClientError> {
        self.post_json(
            &format!("/api/v1/queue/{}/send-now", encode_segment(id)),
            &serde_json::json!({}),
        )
        .await
    }

    pub async fn fork_queue_now(&self, id: &str) -> Result<serde_json::Value, ClientError> {
        self.post_json(
            &format!("/api/v1/queue/{}/fork-now", encode_segment(id)),
            &serde_json::json!({}),
        )
        .await
    }

    pub async fn delete_queue_item(&self, id: &str) -> Result<serde_json::Value, ClientError> {
        self.delete_json(&format!("/api/v1/queue/{}", encode_segment(id)))
            .await
    }

    // --- Threads ---

    pub async fn threads(&self) -> Result<ThreadsResponse, ClientError> {
        self.get("/api/v1/threads").await
    }

    pub async fn thread_detail(&self, id: &str) -> Result<ThreadRecord, ClientError> {
        let env: serde_json::Value = self
            .get(&format!("/api/v1/threads/{}", encode_segment(id)))
            .await?;
        let inner = env.get("thread").cloned().unwrap_or(env);
        Ok(serde_json::from_value(inner)?)
    }

    // --- Projects (Topics) ---

    pub async fn topics(&self, include_closed: bool) -> Result<TopicsResponse, ClientError> {
        let qs = if include_closed {
            "?include_closed=1"
        } else {
            ""
        };
        self.get(&format!("/api/v1/topics{qs}")).await
    }

    pub async fn create_topic(&self, req: &CreateTopicRequest) -> Result<Topic, ClientError> {
        let env: TopicEnvelope = self.post_json("/api/v1/topics", req).await?;
        Ok(env.topic)
    }

    pub async fn patch_topic(&self, id: &str, patch: &TopicPatch) -> Result<Topic, ClientError> {
        let env = self.patch_topic_envelope(id, patch).await?;
        Ok(env.topic)
    }

    pub async fn patch_topic_envelope(
        &self,
        id: &str,
        patch: &TopicPatch,
    ) -> Result<TopicEnvelope, ClientError> {
        self.patch_json(&format!("/api/v1/topics/{}", encode_segment(id)), patch)
            .await
    }

    pub async fn merge_topics(
        &self,
        source_ids: &[String],
        target_id: &str,
    ) -> Result<Topic, ClientError> {
        let env: TopicMergeResponse = self
            .post_json(
                "/api/v1/topics/merge",
                &serde_json::json!({ "sourceIds": source_ids, "targetId": target_id }),
            )
            .await?;
        Ok(env.target)
    }

    pub async fn mark_topic_quiet_read(&self, topic_id: &str) -> Result<Topic, ClientError> {
        let env: TopicEnvelope = self
            .post_json(
                &format!("/api/v1/topics/{}/quiet-read", encode_segment(topic_id)),
                &serde_json::json!({}),
            )
            .await?;
        Ok(env.topic)
    }

    pub async fn create_topic_quiet_update(
        &self,
        topic_id: &str,
        text: &str,
    ) -> Result<serde_json::Value, ClientError> {
        self.post_json(
            &format!("/api/v1/topics/{}/quiet-updates", encode_segment(topic_id)),
            &serde_json::json!({ "text": text }),
        )
        .await
    }

    pub async fn topic_hub(&self, topic_id: &str) -> Result<TopicHubResponse, ClientError> {
        self.get(&format!("/api/v1/topics/{}/hub", encode_segment(topic_id)))
            .await
    }

    // --- Attention (unified queue; live ops: answer/approve/ack/action/secret) ---

    pub async fn list_attention(&self) -> Result<AttentionSnapshot, ClientError> {
        self.get("/api/v1/attention?status=open").await
    }
    /// Resolve by kind: decision->answer, approval->approve, secret->secret, notice->ack.
    /// `choice` is an option id (decision) or decision string (approval); `text` free text.
    pub async fn resolve_attention(
        &self,
        item: &AttentionItem,
        choice: Option<&str>,
        text: Option<&str>,
    ) -> Result<AttentionItem, ClientError> {
        let id = encode_segment(&item.id);
        let (path, body) = match item.kind {
            AttentionKind::Decision => {
                let mut b = serde_json::json!({});
                if let Some(c) = choice {
                    b["optionId"] = serde_json::json!(c);
                }
                if let Some(t) = text {
                    b["text"] = serde_json::json!(t);
                }
                (format!("/api/v1/attention/{id}/answer"), b)
            }
            AttentionKind::Approval => {
                let d = choice.unwrap_or("allow");
                (
                    format!("/api/v1/attention/{id}/approve"),
                    serde_json::json!({"decision": d}),
                )
            }
            AttentionKind::Secret => {
                let v = text.ok_or_else(|| ClientError::Invalid("secret value required".into()))?;
                (
                    format!("/api/v1/attention/{id}/secret"),
                    serde_json::json!({"value": v}),
                )
            }
            AttentionKind::Notice => (format!("/api/v1/attention/{id}/ack"), serde_json::json!({})),
        };
        let v: serde_json::Value = self.post_json(&path, &body).await?;
        serde_json::from_value(v.get("item").cloned().unwrap_or(v)).map_err(ClientError::Json)
    }
    /// Submit strictly to /secret for the pinned id — never /answer.
    pub async fn submit_secret(&self, id: &str, value: &str) -> Result<AttentionItem, ClientError> {
        if value.is_empty() {
            return Err(ClientError::Invalid("secret value required".into()));
        }
        let v: serde_json::Value = self
            .post_json(
                &format!("/api/v1/attention/{}/secret", encode_segment(id)),
                &serde_json::json!({"value": value}),
            )
            .await?;
        serde_json::from_value(v.get("item").cloned().unwrap_or(v)).map_err(ClientError::Json)
    }
    pub async fn post_attention_action(&self, id: &str) -> Result<AttentionItem, ClientError> {
        let v: serde_json::Value = self
            .post_json(
                &format!("/api/v1/attention/{}/action", encode_segment(id)),
                &serde_json::json!({}),
            )
            .await?;
        serde_json::from_value(v.get("item").cloned().unwrap_or(v)).map_err(ClientError::Json)
    }
    pub async fn dismiss_attention(&self, id: &str) -> Result<AttentionItem, ClientError> {
        // Live dismiss = ack (notice acknowledgement).
        let v: serde_json::Value = self
            .post_json(
                &format!("/api/v1/attention/{}/ack", encode_segment(id)),
                &serde_json::json!({}),
            )
            .await?;
        serde_json::from_value(v.get("item").cloned().unwrap_or(v)).map_err(ClientError::Json)
    }
    /// Cancel/dismiss an open `secret` or `decision` (or `notice`) via `/cancel`.
    /// Approvals stay fail-closed (daemon returns HTTP 409).
    pub async fn cancel_attention(
        &self,
        id: &str,
        reason: Option<&str>,
    ) -> Result<AttentionItem, ClientError> {
        let body = match reason.map(str::trim).filter(|r| !r.is_empty()) {
            Some(r) => serde_json::json!({ "reason": r }),
            None => serde_json::json!({}),
        };
        let v: serde_json::Value = self
            .post_json(
                &format!("/api/v1/attention/{}/cancel", encode_segment(id)),
                &body,
            )
            .await?;
        serde_json::from_value(v.get("item").cloned().unwrap_or(v)).map_err(ClientError::Json)
    }

    pub async fn approvals(&self, status: Option<&str>) -> Result<ApprovalsResponse, ClientError> {
        let qs = status
            .map(|s| format!("?status={}", encode_segment(s)))
            .unwrap_or_default();
        self.get(&format!("/api/v1/approvals{qs}")).await
    }

    pub async fn approve_or_deny(
        &self,
        approval_id: &str,
        approve: bool,
        reason: Option<&str>,
    ) -> Result<ApprovalRecord, ClientError> {
        let action = if approve { "approve" } else { "deny" };
        let body = if let Some(r) = reason {
            serde_json::json!({ "reason": r })
        } else {
            serde_json::json!({})
        };
        let env: serde_json::Value = self
            .post_json(
                &format!("/api/v1/approvals/{}/{action}", encode_segment(approval_id)),
                &body,
            )
            .await?;
        let inner = env.get("approval").cloned().unwrap_or(env);
        Ok(serde_json::from_value(inner)?)
    }

    // --- Library / Pages / Designs / Wiki / Reviews / Settings ---

    pub async fn library(&self) -> Result<LibraryResponse, ClientError> {
        self.get("/api/v1/library").await
    }

    pub async fn design_thumbnail(
        &self,
        design_id: &str,
        rev: Option<&str>,
    ) -> Result<Vec<u8>, ClientError> {
        let qs = rev
            .filter(|r| !r.is_empty())
            .map(|r| format!("?v={}", encode_segment(r)))
            .unwrap_or_default();
        self.get_bytes(&format!(
            "/api/v1/designs/{}/thumbnail{qs}",
            encode_segment(design_id)
        ))
        .await
    }

    pub async fn blob_bytes(&self, hash: &str) -> Result<Vec<u8>, ClientError> {
        self.get_bytes(&format!("/api/v1/blobs/{}", encode_segment(hash)))
            .await
    }

    pub async fn page_read(&self, id: &str) -> Result<PageDetail, ClientError> {
        self.post_json("/api/v1/pages/pagesRead", &serde_json::json!({ "id": id }))
            .await
    }

    pub async fn page_create(
        &self,
        title: &str,
        body: &str,
        topic_id: Option<&str>,
    ) -> Result<PageDetail, ClientError> {
        let mut payload = serde_json::json!({
            "title": title,
            "body": body,
            "kind": "note",
        });
        if let Some(tid) = topic_id {
            payload["topicId"] = serde_json::json!(tid);
        }
        self.post_json("/api/v1/pages/pagesCreate", &payload).await
    }

    pub async fn page_edit(
        &self,
        id: &str,
        expected_rev: &str,
        body: &str,
        title: Option<&str>,
    ) -> Result<PageDetail, ClientError> {
        let mut payload = serde_json::json!({
            "id": id,
            "expectedRev": expected_rev,
            "body": body,
        });
        if let Some(t) = title {
            payload["title"] = serde_json::json!(t);
        }
        self.post_json("/api/v1/pages/pagesEdit", &payload).await
    }

    pub async fn page_comments(&self, page_id: &str) -> Result<Vec<PageComment>, ClientError> {
        let env: serde_json::Value = self
            .post_json(
                "/api/v1/pages/pagesComments",
                &serde_json::json!({ "pageId": page_id }),
            )
            .await?;
        if env.is_array() {
            Ok(serde_json::from_value(env)?)
        } else {
            let arr = env
                .get("comments")
                .cloned()
                .unwrap_or(serde_json::json!([]));
            Ok(serde_json::from_value(arr)?)
        }
    }

    pub async fn page_comment_add(
        &self,
        page_id: &str,
        body: &str,
        quote: Option<&str>,
        section_heading: Option<&str>,
        state: Option<&str>,
    ) -> Result<PageComment, ClientError> {
        let mut payload = serde_json::json!({
            "pageId": page_id,
            "body": body,
            "state": state.unwrap_or("draft"),
        });
        if let Some(q) = quote.filter(|s| !s.is_empty()) {
            payload["quote"] = serde_json::json!(q);
        }
        if let Some(h) = section_heading.filter(|s| !s.is_empty()) {
            payload["sectionHeading"] = serde_json::json!(h);
        }
        self.post_json("/api/v1/pages/pagesCommentAdd", &payload)
            .await
    }

    pub async fn page_comment_reply(
        &self,
        page_id: &str,
        comment_id: &str,
        body: &str,
    ) -> Result<PageComment, ClientError> {
        self.post_json(
            "/api/v1/pages/pagesCommentReply",
            &serde_json::json!({
                "pageId": page_id,
                "commentId": comment_id,
                "body": body,
            }),
        )
        .await
    }

    pub async fn page_comment_resolve(
        &self,
        page_id: &str,
        comment_id: &str,
        resolution_note: Option<&str>,
    ) -> Result<PageComment, ClientError> {
        let mut payload = serde_json::json!({
            "pageId": page_id,
            "commentId": comment_id,
        });
        if let Some(n) = resolution_note.filter(|s| !s.is_empty()) {
            payload["resolutionNote"] = serde_json::json!(n);
        }
        self.post_json("/api/v1/pages/pagesCommentResolve", &payload)
            .await
    }

    pub async fn design_read(&self, id: &str) -> Result<DesignDetail, ClientError> {
        self.get(&format!("/api/v1/designs/{}", encode_segment(id)))
            .await
    }

    pub async fn design_create(
        &self,
        title: &str,
        topic_id: Option<&str>,
    ) -> Result<DesignDetail, ClientError> {
        let mut payload = serde_json::json!({ "title": title });
        if let Some(tid) = topic_id {
            payload["topicId"] = serde_json::json!(tid);
        }
        self.post_json("/api/v1/designs/create", &payload).await
    }

    pub async fn design_comments(
        &self,
        design_id: &str,
    ) -> Result<Vec<DesignComment>, ClientError> {
        let env: serde_json::Value = self
            .post_json(
                "/api/v1/designs/comments",
                &serde_json::json!({ "designId": design_id }),
            )
            .await?;
        if env.is_array() {
            Ok(serde_json::from_value(env)?)
        } else {
            let arr = env
                .get("comments")
                .cloned()
                .unwrap_or(serde_json::json!([]));
            Ok(serde_json::from_value(arr)?)
        }
    }

    pub async fn design_comment_add(
        &self,
        design_id: &str,
        screen_id: &str,
        body: &str,
        state: Option<&str>,
    ) -> Result<DesignComment, ClientError> {
        self.post_json(
            "/api/v1/designs/commentAdd",
            &serde_json::json!({
                "designId": design_id,
                "screenId": screen_id,
                "body": body,
                "state": state.unwrap_or("draft"),
            }),
        )
        .await
    }

    pub async fn design_comment_reply(
        &self,
        design_id: &str,
        comment_id: &str,
        body: &str,
    ) -> Result<DesignComment, ClientError> {
        self.post_json(
            "/api/v1/designs/commentReply",
            &serde_json::json!({
                "designId": design_id,
                "commentId": comment_id,
                "body": body,
            }),
        )
        .await
    }

    pub async fn design_comment_resolve(
        &self,
        design_id: &str,
        comment_id: &str,
        resolution_note: Option<&str>,
    ) -> Result<DesignComment, ClientError> {
        let mut payload = serde_json::json!({
            "designId": design_id,
            "commentId": comment_id,
        });
        if let Some(n) = resolution_note.filter(|s| !s.is_empty()) {
            payload["resolutionNote"] = serde_json::json!(n);
        }
        self.post_json("/api/v1/designs/commentResolve", &payload)
            .await
    }

    pub async fn design_screen_html(
        &self,
        design_id: &str,
        screen_id: &str,
        rev: Option<&str>,
    ) -> Result<String, ClientError> {
        let mut payload = serde_json::json!({
            "designId": design_id,
            "screenId": screen_id,
        });
        if let Some(r) = rev.filter(|s| !s.is_empty()) {
            payload["rev"] = serde_json::json!(r);
        }
        let env: serde_json::Value = self
            .post_json("/api/v1/designs/screenHtml", &payload)
            .await?;
        Ok(env
            .get("html")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string())
    }

    pub async fn wiki_tree(&self, prefix: Option<&str>) -> Result<WikiTreeResponse, ClientError> {
        let qs = prefix
            .map(|p| format!("?prefix={}", encode_segment(p)))
            .unwrap_or_default();
        self.get(&format!("/api/v1/wiki/tree{qs}")).await
    }

    pub async fn wiki_node(&self, path: &str) -> Result<WikiNodeResponse, ClientError> {
        let env: serde_json::Value = self
            .get(&format!("/api/v1/wiki/node?path={}", encode_segment(path)))
            .await?;
        let wiki_commit = env
            .get("wikiCommit")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let inner = env.get("node").cloned().unwrap_or(env);
        let mut node: WikiNodeResponse = serde_json::from_value(inner)?;
        if node.wiki_commit.is_none() {
            node.wiki_commit = wiki_commit;
        }
        Ok(node)
    }

    pub async fn wiki_node_save(
        &self,
        path: &str,
        content: &str,
        reason: &str,
    ) -> Result<WikiNodeResponse, ClientError> {
        let payload = serde_json::json!({
            "path": path,
            "content": content,
            "reason": reason,
        });
        let env: serde_json::Value = self.post_json("/api/v1/wiki/node", &payload).await?;
        let git_commit = env
            .get("gitCommit")
            .or_else(|| env.get("wikiCommit"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let inner = env.get("node").cloned().unwrap_or(env);
        let mut node: WikiNodeResponse = serde_json::from_value(inner)?;
        if node.wiki_commit.is_none() {
            node.wiki_commit = git_commit;
        }
        Ok(node)
    }

    pub async fn wiki_usage(&self, zero_hits: bool) -> Result<serde_json::Value, ClientError> {
        let qs = if zero_hits { "?zero_hits=1" } else { "" };
        self.get(&format!("/api/v1/wiki/usage{qs}")).await
    }

    pub async fn wiki_usage_rows(
        &self,
        zero_hits: bool,
    ) -> Result<Vec<WikiUsageStats>, ClientError> {
        let qs = if zero_hits { "?zero_hits=1" } else { "" };
        let resp: WikiUsageResponse = self.get(&format!("/api/v1/wiki/usage{qs}")).await?;
        Ok(resp.rows)
    }

    pub async fn wiki_cull(&self) -> Result<WikiCullResponse, ClientError> {
        self.get("/api/v1/wiki/cull").await
    }

    pub async fn wiki_cull_trigger(
        &self,
        reason: Option<&str>,
    ) -> Result<serde_json::Value, ClientError> {
        let payload = match reason.filter(|r| !r.trim().is_empty()) {
            Some(r) => serde_json::json!({ "reason": r }),
            None => serde_json::json!({}),
        };
        self.post_json("/api/v1/wiki/cull", &payload).await
    }

    pub async fn wiki_cull_action(
        &self,
        batch_id: &str,
        apply: bool,
    ) -> Result<WikiCullBatch, ClientError> {
        let verb = if apply { "apply" } else { "dismiss" };
        let env: serde_json::Value = self
            .post_json(
                &format!("/api/v1/wiki/cull/{}/{verb}", encode_segment(batch_id)),
                &serde_json::json!({}),
            )
            .await?;
        let inner = env.get("batch").cloned().unwrap_or(env);
        Ok(serde_json::from_value(inner)?)
    }

    /// Always sends reviews with `async: true` so the client never blocks waiting on turns.
    pub async fn send_review(
        &self,
        mut req: SendReviewRequest,
    ) -> Result<SendReviewResponse, ClientError> {
        req.is_async = true;
        self.post_json("/api/v1/reviews/send", &req).await
    }

    pub async fn settings(&self) -> Result<serde_json::Value, ClientError> {
        self.get("/api/v1/settings").await
    }

    pub async fn patch_settings(
        &self,
        patch: &serde_json::Value,
    ) -> Result<serde_json::Value, ClientError> {
        self.patch_json("/api/v1/settings", patch).await
    }

    // ── Extensions v2 API ───────────────────────────────────────────────────

    pub async fn extensions(&self) -> Result<pf_core::ExtensionsSnapshot, ClientError> {
        self.get("/api/v1/extensions").await
    }

    pub async fn reload_extensions(&self) -> Result<pf_core::ExtensionReloadResult, ClientError> {
        self.post_json("/api/v1/extensions/reload", &serde_json::json!({}))
            .await
    }

    pub async fn set_extension_enabled(
        &self,
        id: &str,
        enabled: bool,
    ) -> Result<pf_core::ExtensionLifecycleResult, ClientError> {
        let action = if enabled { "enable" } else { "disable" };
        let path = format!("/api/v1/extensions/{}/{action}", encode_segment(id));
        let resp = self
            .request(Method::POST, &path)
            .json(&serde_json::json!({}))
            .send()
            .await?;
        let status = resp.status();
        let bytes = resp.bytes().await?;
        if (status.is_success() || status.as_u16() == 409)
            && let Ok(parsed) = serde_json::from_slice::<pf_core::ExtensionLifecycleResult>(&bytes)
        {
            return Ok(parsed);
        }
        Err(ClientError::Api {
            status: status.as_u16(),
            message: String::from_utf8_lossy(&bytes).chars().take(240).collect(),
        })
    }

    pub async fn approve_extension(
        &self,
        id: &str,
        capabilities: Option<&[String]>,
    ) -> Result<pf_core::ExtensionLifecycleResult, ClientError> {
        let path = format!("/api/v1/extensions/{}/approve", encode_segment(id));
        let body = match capabilities {
            Some(caps) => serde_json::json!({ "capabilities": caps }),
            None => serde_json::json!({}),
        };
        let resp = self.request(Method::POST, &path).json(&body).send().await?;
        let status = resp.status();
        let bytes = resp.bytes().await?;
        if (status.is_success() || status.as_u16() == 409)
            && let Ok(parsed) = serde_json::from_slice::<pf_core::ExtensionLifecycleResult>(&bytes)
        {
            return Ok(parsed);
        }
        Err(ClientError::Api {
            status: status.as_u16(),
            message: String::from_utf8_lossy(&bytes).chars().take(240).collect(),
        })
    }

    pub async fn delete_extension(
        &self,
        id: &str,
    ) -> Result<pf_core::ExtensionDeleteResult, ClientError> {
        let path = format!("/api/v1/extensions/{}", encode_segment(id));
        self.delete_json(&path).await
    }

    pub async fn extension_view(
        &self,
        ext_id: &str,
        view_id: &str,
    ) -> Result<pf_core::ExtensionViewPayload, ClientError> {
        let path = format!(
            "/api/v1/ext/{}/views/{}",
            encode_segment(ext_id),
            encode_segment(view_id)
        );
        self.get(&path).await
    }

    pub async fn extension_action(
        &self,
        ext_id: &str,
        action_id: &str,
        payload: &serde_json::Value,
    ) -> Result<pf_core::ExtensionActionResult, ClientError> {
        let path = format!(
            "/api/v1/ext/{}/actions/{}",
            encode_segment(ext_id),
            encode_segment(action_id)
        );
        self.post_json(&path, payload).await
    }

    pub async fn extension_command(
        &self,
        ext_id: &str,
        cmd_name: &str,
        args: &[String],
    ) -> Result<pf_core::ExtensionCommandResult, ClientError> {
        let path = format!(
            "/api/v1/ext/{}/commands/{}",
            encode_segment(ext_id),
            encode_segment(cmd_name)
        );
        self.post_json(&path, &serde_json::json!({ "args": args }))
            .await
    }
}

fn encode_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn encode_segment_uses_percent_encoding_for_spaces_and_symbols() {
        assert_eq!(encode_segment("hello world"), "hello%20world");
        assert_eq!(encode_segment("a+b/c?d=1&e#f"), "a%2Bb%2Fc%3Fd%3D1%26e%23f");
        assert_eq!(encode_segment("unreserved-_.~123"), "unreserved-_.~123");
    }

    async fn serve_once(status_line: &'static str, body: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut req_buf = [0u8; 1024];
                let _ = sock.read(&mut req_buf).await;
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn send_json_capped_rejects_oversized_response_and_caps_error_body() {
        let big = format!(r#"{{"data":"{}"}}"#, "x".repeat(256));
        let url = serve_once("200 OK", big).await;
        let client = FkdClient::new(url, None).expect("client");
        let err = client
            .send_json_capped::<serde_json::Value>(client.request(Method::GET, "/big"), 64)
            .await
            .expect_err("must reject oversized JSON");
        assert!(matches!(err, ClientError::Api { status: 413, .. }));

        let big_err = "e".repeat(100_000);
        let url_err = serve_once("500 Internal Server Error", big_err).await;
        let client_err = FkdClient::new(url_err, None).expect("client");
        let err = client_err
            .send_json_capped::<serde_json::Value>(client_err.request(Method::GET, "/err"), 1024)
            .await
            .expect_err("must return API error");
        match err {
            ClientError::Api { status, message } => {
                assert_eq!(status, 500);
                assert!(message.len() <= 240);
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn wiki_node_save_does_not_retry_with_put_on_405() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 1024];
                let _ = sock.read(&mut req_buf).await;
                let resp = "HTTP/1.1 405 Method Not Allowed\r\nContent-Type: application/json\r\nContent-Length: 23\r\nConnection: close\r\n\r\n{\"error\":\"not allowed\"}";
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let client = FkdClient::new(format!("http://{addr}"), None).expect("client");
        let err = client
            .wiki_node_save("/test.md", "# test", "reason")
            .await
            .expect_err("must return 405 without PUT fallback");
        assert!(matches!(err, ClientError::Api { status: 405, .. }));
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.abort();
    }
}
