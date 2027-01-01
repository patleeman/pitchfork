//! Tauri command wrapping the hardened HTTP/HTTPS client in `client.rs`.

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::Webview;

use crate::client;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    body: Option<String>,
    body_base64: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    status: u16,
    content_type: String,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
}

#[tauri::command]
pub async fn fkd_http(webview: Webview, request: HttpRequest) -> Result<HttpResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may invoke fkd_http".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let timeout = Duration::from_millis(request.timeout_ms.unwrap_or(20_000).max(500));
        let binary_body = match (&request.body_base64, &request.body) {
            (Some(b64), _) => Some(client::decode_base64(b64)?),
            (None, Some(text)) => Some(text.as_bytes().to_vec()),
            (None, None) => None,
        };
        client::send(
            &request.method,
            &request.url,
            &request.headers,
            binary_body.as_deref(),
            timeout,
        )
        .map(|reply| HttpResponse {
            status: reply.status,
            content_type: reply.content_type,
            body: reply.body,
            body_base64: reply.body_base64,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}
