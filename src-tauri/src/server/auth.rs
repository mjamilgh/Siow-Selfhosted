use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::password_hash::rand_core::OsRng as PwOsRng;
use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use axum::http::header::AUTHORIZATION;

use super::error::ApiError;
use super::models::UserRow;
use super::util::token_hash;
use super::AppState;

pub fn hash_password_sync(password: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut PwOsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| e.to_string())
}

pub fn verify_password_sync(hash: &str, password: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

pub async fn hash_password(password: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || hash_password_sync(&password))
        .await
        .map_err(|e| e.to_string())?
}

pub async fn verify_password(hash: String, password: String) -> bool {
    tokio::task::spawn_blocking(move || verify_password_sync(&hash, &password))
        .await
        .unwrap_or(false)
}

/// Extract a bearer token from the Authorization header or the `token` query parameter.
/// The query parameter is used only where headers are not possible (WebSocket handshake,
/// media elements and downloads).
pub fn token_from_parts(parts: &Parts) -> Option<String> {
    if let Some(value) = parts.headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(token) = value.strip_prefix("Bearer ") {
            let token = token.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    if let Some(query) = parts.uri.query() {
        if let Ok(map) = serde_urlencoded::from_str::<HashMap<String, String>>(query) {
            if let Some(token) = map.get("token") {
                if !token.is_empty() {
                    return Some(token.clone());
                }
            }
        }
    }
    None
}

pub fn resolve_session(
    state: &AppState,
    token: &str,
) -> Result<Option<(UserRow, String)>, ApiError> {
    let hash = token_hash(token);
    let now = super::util::now_secs();
    let Some(user) = state.db.user_by_session(&hash, now)? else {
        return Ok(None);
    };
    if user.is_banned() || user.is_kicked() {
        let _ = state.db.delete_session(&hash);
        return Ok(None);
    }
    let session_id = state
        .db
        .session_id_for_token(&hash, now)?
        .unwrap_or_default();
    let _ = state.db.touch_session(&hash, now);
    Ok(Some((user, session_id)))
}

pub fn resolve_token(state: &AppState, token: &str) -> Result<Option<UserRow>, ApiError> {
    Ok(resolve_session(state, token)?.map(|(u, _)| u))
}

/// Extractor that requires a valid session.
pub struct AuthUser {
    pub user: UserRow,
    pub token: String,
    pub session_id: String,
}

impl FromRequestParts<Arc<AppState>> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let token = token_from_parts(parts)
            .ok_or_else(|| ApiError::unauthorized("authentication required"))?;
        let (user, session_id) = resolve_session(state, &token)?
            .ok_or_else(|| ApiError::unauthorized("invalid or expired session"))?;
        Ok(AuthUser {
            user,
            token,
            session_id,
        })
    }
}

/// Best-effort client IP for rate limiting (direct connection or reverse proxy).
pub struct ClientIp(pub String);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        // Only trust the socket address, not arbitrary forwarded headers, so rate
        // limits cannot be bypassed by spoofing X-Forwarded-For. Behind a reverse
        // proxy all clients share the proxy address, which is still rate limited.
        let ip = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip().to_string())
            .unwrap_or_else(|| "local".to_string());
        Ok(ClientIp(ip))
    }
}

#[derive(Debug, Clone, Copy)]
struct RateHit {
    at: Instant,
    seq: u64,
}

struct RateBucket {
    hits: VecDeque<RateHit>,
    window: Duration,
}

/// A single recorded hit in a sliding window. Dropping the reservation keeps
/// the hit charged; use `RateLimiter::release` (or a `RateGuard`) to refund it
/// when the protected action did not actually happen.
#[derive(Debug, Clone, Copy)]
pub struct RateReservation {
    at: Instant,
    seq: u64,
}

/// Metadata returned when a per-user rate limit is exhausted so callers can
/// tell the client exactly when a retry is likely to succeed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitInfo {
    pub retry_after_secs: u64,
    pub retry_at_unix: u64,
}

/// A charge on a rate-limit bucket that is automatically refunded on drop
/// unless `commit` is called. This keeps failed/validation requests from
/// consuming a user's budget while still bounding concurrent in-flight work.
pub struct RateGuard<'a> {
    limiter: &'a RateLimiter,
    key: String,
    reservation: RateReservation,
    committed: bool,
}

impl<'a> RateGuard<'a> {
    /// Keep the charge (the protected action succeeded).
    pub fn commit(mut self) {
        self.committed = true;
    }

    /// Refund the charge immediately (the action was a no-op or duplicate).
    pub fn cancel(mut self) {
        self.committed = true;
        self.limiter.release(&self.key, self.reservation);
    }
}

impl Drop for RateGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.limiter.release(&self.key, self.reservation);
        }
    }
}

pub struct RateLimiter {
    buckets: Mutex<HashMap<String, RateBucket>>,
    next_seq: AtomicU64,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            next_seq: AtomicU64::new(1),
        }
    }

    fn prune_bucket(bucket: &mut RateBucket, now: Instant) {
        while let Some(front) = bucket.hits.front() {
            if now.duration_since(front.at) >= bucket.window {
                bucket.hits.pop_front();
            } else {
                break;
            }
        }
    }

    /// Try to record a hit. On success the returned reservation stays charged
    /// until explicitly released; on failure the returned metadata says how
    /// long the caller must wait before retrying.
    pub fn reserve(
        &self,
        key: &str,
        max: usize,
        window: Duration,
    ) -> Result<RateReservation, RateLimitInfo> {
        let now = Instant::now();
        let mut buckets = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        // Opportunistic cleanup to keep the map small. Each bucket is checked
        // against its own window, not the window of the current call.
        if buckets.len() > 2048 {
            buckets.retain(|_, b| {
                b.hits
                    .back()
                    .map(|h| now.duration_since(h.at) < b.window)
                    .unwrap_or(false)
            });
        }
        let bucket = buckets.entry(key.to_string()).or_insert_with(|| RateBucket {
            hits: VecDeque::new(),
            window,
        });
        bucket.window = window;
        Self::prune_bucket(bucket, now);
        if bucket.hits.len() >= max {
            let remaining = bucket
                .hits
                .front()
                .map(|h| window.saturating_sub(now.duration_since(h.at)))
                .unwrap_or(window);
            // Round up so a client that waits this many whole seconds is
            // guaranteed to have a free slot (at least 1 second).
            let mut secs = remaining.as_secs();
            if remaining > Duration::from_secs(secs) || secs == 0 {
                secs = secs.saturating_add(1);
            }
            let now_unix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            return Err(RateLimitInfo {
                retry_after_secs: secs.max(1),
                retry_at_unix: now_unix.saturating_add(secs.max(1)),
            });
        }
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        bucket.hits.push_back(RateHit { at: now, seq });
        Ok(RateReservation { at: now, seq })
    }

    /// Refund a previously recorded reservation (no-op if it already expired).
    pub fn release(&self, key: &str, reservation: RateReservation) {
        let mut buckets = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        let mut remove_bucket = false;
        if let Some(bucket) = buckets.get_mut(key) {
            if let Some(pos) = bucket
                .hits
                .iter()
                .position(|h| h.seq == reservation.seq && h.at == reservation.at)
            {
                bucket.hits.remove(pos);
            }
            remove_bucket = bucket.hits.is_empty();
        }
        if remove_bucket {
            buckets.remove(key);
        }
    }

    /// Reserve a hit and return an RAII guard that refunds it on failure.
    pub fn guard(
        &self,
        key: &str,
        max: usize,
        window: Duration,
    ) -> Result<RateGuard<'_>, RateLimitInfo> {
        let reservation = self.reserve(key, max, window)?;
        Ok(RateGuard {
            limiter: self,
            key: key.to_string(),
            reservation,
            committed: false,
        })
    }

    /// Returns true if the action is allowed. Records a hit when allowed.
    pub fn check(&self, key: &str, max: usize, window: Duration) -> bool {
        self.reserve(key, max, window).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_blocks_after_limit() {
        let rl = RateLimiter::new();
        for _ in 0..3 {
            assert!(rl.check("k", 3, Duration::from_secs(60)));
        }
        assert!(!rl.check("k", 3, Duration::from_secs(60)));
        assert!(rl.check("other", 3, Duration::from_secs(60)));
    }

    #[test]
    fn rate_limiter_reports_retry_after_and_retry_at() {
        let rl = RateLimiter::new();
        let window = Duration::from_secs(600);
        for _ in 0..3 {
            assert!(rl.check("emoji_upload:user-a", 3, window));
        }
        let err = rl
            .reserve("emoji_upload:user-a", 3, window)
            .expect_err("4th hit must be rejected");
        assert!(
            (599..=600).contains(&err.retry_after_secs),
            "retry_after_secs should reflect the 10 minute window, got {}",
            err.retry_after_secs
        );
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        assert!(err.retry_at_unix >= now_unix + err.retry_after_secs);
        assert!(err.retry_at_unix <= now_unix + err.retry_after_secs + 2);
    }

    #[test]
    fn rate_limiter_refunds_failed_and_cancelled_requests() {
        let rl = RateLimiter::new();
        let window = Duration::from_secs(600);
        for _ in 0..3 {
            let guard = rl.guard("k", 3, window).expect("slot available");
            if guard.key.is_empty() {
                unreachable!();
            }
            // Dropping without commit refunds the slot.
        }
        // All three failed attempts were refunded, so three more must succeed.
        let g1 = rl.guard("k", 3, window).unwrap();
        let g2 = rl.guard("k", 3, window).unwrap();
        let g3 = rl.guard("k", 3, window).unwrap();
        g1.commit();
        g2.cancel();
        g3.commit();
        // 2 committed hits + 1 refunded slot = room for exactly one more hit.
        assert!(rl.check("k", 3, window));
        let err = rl
            .reserve("k", 3, window)
            .expect_err("3 committed hits block the next attempt");
        assert!(err.retry_after_secs > 0);
    }

    #[test]
    fn rate_limiter_is_per_key_and_recovers_after_window() {
        let rl = RateLimiter::new();
        let window = Duration::from_millis(80);
        assert!(rl.check("user-a", 2, window));
        assert!(rl.check("user-a", 2, window));
        let err = rl
            .reserve("user-a", 2, window)
            .expect_err("limited after two hits");
        assert!((1..=2).contains(&err.retry_after_secs));
        // A second user has an independent bucket.
        assert!(rl.check("user-b", 2, window));
        assert!(rl.check("user-b", 2, window));
        // After the window passes the first user recovers without intervention.
        std::thread::sleep(Duration::from_millis(110));
        assert!(rl.check("user-a", 2, window));
    }

    #[test]
    fn password_hash_roundtrip() {
        let hash = hash_password_sync("correct horse battery staple").unwrap();
        assert!(verify_password_sync(&hash, "correct horse battery staple"));
        assert!(!verify_password_sync(&hash, "wrong password"));
    }
}
