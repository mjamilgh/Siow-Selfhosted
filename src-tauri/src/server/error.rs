use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryInfo {
    /// Whole seconds the client should wait before retrying (`Retry-After`).
    pub after_secs: u64,
    /// Unix timestamp (seconds) when the request is expected to be allowed again.
    pub at_unix: u64,
}

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
    /// Optional retry metadata for 429 responses (Retry-After + JSON fields).
    pub retry: Option<RetryInfo>,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            retry: None,
        }
    }
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }
    pub fn too_many(message: impl Into<String>) -> Self {
        Self::new(StatusCode::TOO_MANY_REQUESTS, message)
    }
    /// 429 response carrying machine-readable retry metadata so clients can
    /// show an accurate countdown instead of a vague "wait a moment" error.
    pub fn too_many_retry(
        message: impl Into<String>,
        retry_after_secs: u64,
        retry_at_unix: u64,
    ) -> Self {
        let after_secs = retry_after_secs.max(1);
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: message.into(),
            retry: Some(RetryInfo {
                after_secs,
                at_unix: retry_at_unix.max(after_secs),
            }),
        }
    }
    pub fn payload_too_large(message: impl Into<String>) -> Self {
        Self::new(StatusCode::PAYLOAD_TOO_LARGE, message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, message)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let ApiError {
            status,
            message,
            retry,
        } = self;
        let mut body = json!({ "error": message });
        if let Some(info) = retry {
            body["retry_after_secs"] = json!(info.after_secs);
            body["retry_at"] = json!(info.at_unix);
        }
        let mut res = (status, Json(body)).into_response();
        if let Some(info) = retry {
            if let Ok(value) = HeaderValue::from_str(&info.after_secs.to_string()) {
                res.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        res
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        tracing::error!("database error: {e}");
        ApiError::internal("internal server error")
    }
}
