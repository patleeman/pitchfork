//! Typed error surface for `fkd` HTTP and WebSocket operations.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("HTTP request failed: {0}")]
    Http(#[from] reqwest::Error),

    #[error("API error {status}: {message}")]
    Api { status: u16, message: String },

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Invalid URL: {0}")]
    Url(#[from] url::ParseError),

    #[error("WebSocket error: {0}")]
    WebSocket(String),
    #[error("Invalid request: {0}")]
    Invalid(String),

    #[error("Stale response discarded (generation {got} != {expected})")]
    StaleGeneration { got: u64, expected: u64 },
}

impl ClientError {
    pub fn is_auth_error(&self) -> bool {
        matches!(
            self,
            Self::Api {
                status: 401 | 403,
                ..
            }
        )
    }

    pub fn is_missing_route(&self) -> bool {
        matches!(
            self,
            Self::Api {
                status: 404 | 405 | 501,
                ..
            }
        )
    }
}
