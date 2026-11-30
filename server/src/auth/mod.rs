//! Authentication primitives: JWT issuance & middleware.
//!
//! IMPORTANT: the server NEVER verifies the user's password directly. Instead, the
//! client derives an `auth_verifier` from its password (Argon2id over a
//! password-derived key) and submits that. The server only verifies this verifier
//! against a stored hash. This keeps the password and master_key entirely client-side.

use axum::{
    async_trait,
    extract::{FromRequestParts, State},
    http::{header::USER_AGENT, request::Parts, HeaderMap},
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;

use crate::error::ApiError;
use crate::state::AppState;
use crate::util::{client_ip::ClientIp, ua::native_android_name};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessClaims {
    pub sub: String, // user id
    pub dev: String, // device id (required post-P4)
    pub exp: i64,
    // Required even for a valid signature. Legacy JWTs used the same shape for both roles.
    token_use: TokenUse,
    pub jti: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum TokenUse {
    Access,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenPair {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: i64,
    pub session_expires_at: i64,
}

pub type AuthResult<T> = Result<T, ApiError>;

fn issue_access_token(
    state: &AppState,
    user_id: &str,
    device_id: &str,
    expires_at: i64,
) -> AuthResult<String> {
    let claims = AccessClaims {
        sub: user_id.to_owned(),
        dev: device_id.to_owned(),
        exp: expires_at,
        token_use: TokenUse::Access,
        jti: uuid::Uuid::new_v4().to_string(),
    };
    let encoding = EncodingKey::from_secret(state.settings.jwt.secret.as_bytes());
    encode(&Header::default(), &claims, &encoding)
        .map_err(|e| ApiError::Internal(anyhow::anyhow!(e)))
}

pub fn verify_access_token(state: &AppState, token: &str) -> AuthResult<AccessClaims> {
    let decoding = DecodingKey::from_secret(state.settings.jwt.secret.as_bytes());
    let mut validation = Validation::default();
    validation.leeway = 0;
    let data = decode::<AccessClaims>(token, &decoding, &validation)
        .map_err(|_| ApiError::Unauthorized)?;
    if data.claims.exp <= Utc::now().timestamp() {
        return Err(ApiError::Unauthorized);
    }
    Ok(data.claims)
}

struct RefreshGrant {
    id: String,
    started_at: i64,
    expires_at: i64,
}

struct RefreshExchange {
    lookup_hash: String,
    successor_secret: String,
}

impl RefreshExchange {
    fn new(token: &str, rotation_id: &str) -> AuthResult<Self> {
        if rotation_id.len() != 32
            || !rotation_id
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(ApiError::BadRequest(
                "rotation_id must be 32 lowercase hexadecimal characters".into(),
            ));
        }
        // Separate domains so the stored lookup value cannot serve as the
        // successor secret. Recovery requires both the old credential and the ID.
        let derive = |domain: &[u8]| {
            let mut mac = Hmac::<sha2::Sha256>::new_from_slice(token.as_bytes())
                .expect("HMAC accepts keys of any length");
            mac.update(domain);
            mac.update(rotation_id.as_bytes());
            hex::encode(mac.finalize().into_bytes())
        };
        Ok(Self {
            lookup_hash: derive(b"dragonfox:refresh:receipt:v1:"),
            successor_secret: derive(b"dragonfox:refresh:successor:v1:"),
        })
    }
}

fn issue_pair(
    state: &AppState,
    user_id: &str,
    device_id: &str,
    grant_id: &str,
    secret: &str,
    session_expires_at: i64,
    now: DateTime<Utc>,
) -> AuthResult<TokenPair> {
    let expires_at = session_expires_at.min(
        now.timestamp()
            .saturating_add(state.settings.jwt.access_ttl_seconds),
    );
    if expires_at <= now.timestamp() {
        return Err(ApiError::Unauthorized);
    }
    Ok(TokenPair {
        access_token: issue_access_token(state, user_id, device_id, expires_at)?,
        refresh_token: format!("{grant_id}.{secret}"),
        expires_in: expires_at - now.timestamp(),
        session_expires_at,
    })
}

async fn store_grant(
    state: &AppState,
    conn: &mut SqliteConnection,
    user_id: &str,
    device_id: &str,
    grant: RefreshGrant,
    previous: Option<(&RefreshExchange, i64)>,
    now: DateTime<Utc>,
) -> AuthResult<TokenPair> {
    let (secret, previous_hash, previous_expiry) = match previous {
        Some((exchange, expiry)) => (
            exchange.successor_secret.clone(),
            Some(&exchange.lookup_hash),
            Some(expiry),
        ),
        None => {
            let mut bytes = [0u8; 32];
            OsRng.fill_bytes(&mut bytes);
            (hex::encode(bytes), None, None)
        }
    };
    let pair = issue_pair(
        state,
        user_id,
        device_id,
        &grant.id,
        &secret,
        grant.expires_at,
        now,
    )?;
    sqlx::query(
        "INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at, created_at, \
         previous_exchange_hash, previous_expires_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', ?, 'unixepoch'), datetime(?, 'unixepoch'), ?, ?)",
    )
    .bind(grant.id)
    .bind(user_id)
    .bind(device_id)
    .bind(crate::crypto::hash_refresh_token(&pair.refresh_token))
    .bind(grant.expires_at)
    .bind(grant.started_at)
    .bind(previous_hash)
    .bind(previous_expiry)
    .execute(conn)
    .await?;
    Ok(pair)
}

pub async fn start_session(
    state: &AppState,
    conn: &mut SqliteConnection,
    user_id: &str,
    device_id: &str,
) -> AuthResult<TokenPair> {
    let (started_at, expires_at): (i64, i64) = sqlx::query_as(
        "UPDATE devices SET session_expires_at = COALESCE(session_expires_at, unixepoch(created_at) + ?) \
         WHERE id = ? AND user_id = ? RETURNING unixepoch(created_at), session_expires_at",
    )
    .bind(state.settings.jwt.refresh_ttl_seconds)
    .bind(device_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    let grant = RefreshGrant {
        id: uuid::Uuid::new_v4().to_string(),
        started_at,
        expires_at,
    };
    store_grant(state, conn, user_id, device_id, grant, None, Utc::now()).await
}

pub async fn renew_session(
    state: &AppState,
    token: &str,
    rotation_id: Option<&str>,
    headers: &HeaderMap,
    ip: ClientIp,
    now: DateTime<Utc>,
) -> AuthResult<TokenPair> {
    let exchange = rotation_id
        .map(|id| RefreshExchange::new(token, id))
        .transpose()?;
    let mut tx = state.db.begin().await?;
    // Taking the write lock before lookup serializes exchanges and retries.
    // A legacy JWT can be exchanged by its original, persisted hash as well.
    let active: Option<(String, i64, String, String, i64)> = sqlx::query_as(
        "DELETE FROM refresh_tokens WHERE token_hash = ? AND revoked_at IS NULL \
         AND unixepoch(expires_at) > ? AND device_id IS NOT NULL \
         RETURNING id, unixepoch(created_at), user_id, device_id, unixepoch(expires_at)",
    )
    .bind(crate::crypto::hash_refresh_token(token))
    .bind(now.timestamp())
    .fetch_optional(&mut *tx)
    .await?;

    let pair = if let Some((id, started_at, user_id, device_id, expiry)) = active {
        let deadline = record_activity(&mut tx, &user_id, &device_id, headers, ip, now).await?;
        // Preserve a shorter expiry already imposed by an older server.
        let grant = RefreshGrant {
            id,
            started_at,
            expires_at: expiry.min(deadline),
        };
        store_grant(
            state,
            &mut tx,
            &user_id,
            &device_id,
            grant,
            exchange.as_ref().map(|request| (request, expiry)),
            now,
        )
        .await?
    } else {
        let exchange = exchange.ok_or(ApiError::Unauthorized)?;
        let (id, user_id, device_id, expiry): (String, String, String, i64) = sqlx::query_as(
            "SELECT id, user_id, device_id, unixepoch(expires_at) FROM refresh_tokens \
             WHERE previous_exchange_hash = ? AND previous_expires_at > ? \
             AND unixepoch(expires_at) > ? AND revoked_at IS NULL AND device_id IS NOT NULL",
        )
        .bind(exchange.lookup_hash)
        .bind(now.timestamp())
        .bind(now.timestamp())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::Unauthorized)?;
        let deadline = record_activity(&mut tx, &user_id, &device_id, headers, ip, now).await?;
        // Return the same successor without resetting its issuance or expiry.
        issue_pair(
            state,
            &user_id,
            &device_id,
            &id,
            &exchange.successor_secret,
            expiry.min(deadline),
            now,
        )?
    };
    tx.commit().await?;
    Ok(pair)
}

/// Verify the session still belongs to this user on every request. The same read
/// checks whether activity needs persisting, avoiding a write on each chunk.
async fn record_activity(
    conn: &mut SqliteConnection,
    user_id: &str,
    device_id: &str,
    headers: &HeaderMap,
    ip: ClientIp,
    now: DateTime<Utc>,
) -> AuthResult<i64> {
    let observed_ip = ip.0.map(|address| address.to_string());
    let app_name = headers
        .get(USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .and_then(native_android_name);
    let (name, stored_ip, due, deadline): (String, Option<String>, bool, i64) = sqlx::query_as(
        "SELECT name, ip_address, COALESCE(unixepoch(last_seen_at) <= unixepoch('now') - 60, 1), session_expires_at \
         FROM devices WHERE id = ? AND user_id = ? AND session_expires_at > ?",
    )
    .bind(device_id)
    .bind(user_id)
    .bind(now.timestamp())
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(ApiError::Unauthorized)?;

    let ip_changed = observed_ip.is_some() && observed_ip != stored_ip;
    let version_changed = app_name.as_ref().is_some_and(|value| value != &name);
    if due || ip_changed || version_changed {
        // Metadata is best effort. Missing observations must not erase known values.
        let _ = sqlx::query(
            "UPDATE devices SET last_seen_at = ?, ip_address = COALESCE(?, ip_address), \
             name = COALESCE(?, name) WHERE id = ? AND user_id = ?",
        )
        .bind(Utc::now().to_rfc3339())
        .bind(observed_ip)
        .bind(app_name)
        .bind(device_id)
        .bind(user_id)
        .execute(conn)
        .await;
    }
    Ok(deadline)
}

/// Extractor that authenticates a request via `Authorization: Bearer <jwt>`.
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: String,
    pub device_id: String,
}

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let auth_header = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .ok_or(ApiError::Unauthorized)?;

        let token = auth_header
            .strip_prefix("Bearer ")
            .ok_or(ApiError::Unauthorized)?;

        let claims = verify_access_token(state, token)?;

        let device_id = claims.dev;

        let mut conn = state.db.acquire().await?;
        record_activity(
            &mut conn,
            &claims.sub,
            &device_id,
            &parts.headers,
            ClientIp::from_parts(parts, state),
            Utc::now(),
        )
        .await?;
        Ok(AuthUser {
            user_id: claims.sub,
            device_id,
        })
    }
}

// `State<AppState>` is used by handlers in api/auth.rs via `extract::State`.
#[allow(dead_code)]
fn _state_used(_: State<AppState>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use crate::config::Settings;
    use crate::db;
    use crate::state::AppState;
    use axum::extract::FromRequestParts;
    use axum::http::Request;
    use std::sync::Arc;

    async fn test_state() -> AppState {
        let mut settings = Settings::default();
        settings.jwt.secret = "test-secret".into();
        let pool = db::connect("sqlite::memory:").await.unwrap();
        AppState::new(Arc::new(settings), pool)
    }

    #[tokio::test]
    async fn issue_and_verify_round_trip() {
        let state = test_state().await;
        let access_token = issue_access_token(&state, "user-1", "dev-1", Utc::now().timestamp() + 300).unwrap();
        let claims = verify_access_token(&state, &access_token).unwrap();
        assert_eq!(claims.sub, "user-1");
        assert_eq!(claims.dev, "dev-1");
    }

    #[tokio::test]
    async fn verify_rejects_token_signed_with_a_different_secret() {
        let state = test_state().await;
        let access_token = issue_access_token(&state, "u", "dev", Utc::now().timestamp() + 300).unwrap();
        let mut other_state = test_state().await;
        Arc::get_mut(&mut other_state.settings)
            .unwrap()
            .jwt
            .secret = "different-secret".into();
        match verify_access_token(&other_state, &access_token) {
            Err(ApiError::Unauthorized) => {}
            other => panic!("expected Unauthorized, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn verify_rejects_malformed_token() {
        let state = test_state().await;
        assert!(matches!(
            verify_access_token(&state, "not.a.jwt"),
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn verify_rejects_expired_token() {
        let state = test_state().await;
        for expiry in [Utc::now().timestamp() - 1, Utc::now().timestamp()] {
            let token = issue_access_token(&state, "u", "dev", expiry).unwrap();
            assert!(matches!(
                verify_access_token(&state, &token),
                Err(ApiError::Unauthorized)
            ));
        }
    }

    #[tokio::test]
    async fn auth_user_extractor_rejects_missing_header() {
        let state = test_state().await;
        let req = Request::<String>::default();
        let (mut parts, _body) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn auth_user_extractor_rejects_non_bearer_scheme() {
        let state = test_state().await;
        let req = Request::builder()
            .header("authorization", "Basic dXNlcjpwdw==")
            .body::<String>(String::new())
            .unwrap();
        let (mut parts, _body) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn auth_user_extractor_rejects_a_token_with_no_dev_claim() {
        // A token minted by an old binary (pre-P4) has no `dev` claim. The new
        // extractor must reject it rather than fall back to None — otherwise the
        // per-request device-revocation check would have nothing to look up.
        let state = test_state().await;
        let claims = serde_json::json!({
            "sub": "user-x",
            "exp": (Utc::now() + Duration::seconds(300)).timestamp(),
            "jti": "no-dev-jti",
        });
        let encoding = EncodingKey::from_secret(b"test-secret");
        let token = encode(&Header::default(), &claims, &encoding).unwrap();
        let req = Request::builder()
            .header("authorization", format!("Bearer {token}"))
            .body::<String>(String::new())
            .unwrap();
        let (mut parts, _body) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn active_legacy_device_gets_its_current_address_and_app_version() {
        use axum::extract::ConnectInfo;
        use std::net::SocketAddr;
        let (state, _dir) = test_state_with_db().await;
        seed_user(&state, "owner").await;
        sqlx::query("INSERT INTO devices (id, user_id, name) VALUES ('phone','owner','Unknown browser · Android')")
            .execute(&state.db).await.unwrap();
        db::initialize_session_deadlines(&state.db, state.settings.jwt.refresh_ttl_seconds).await.unwrap();
        let access_token = issue_access_token(&state, "owner", "phone", Utc::now().timestamp() + 300).unwrap();
        for remote in ["192.0.2.2:1234", "[2001:db8::42]:1234"] {
            let req = Request::builder()
                .extension(ConnectInfo(remote.parse::<SocketAddr>().unwrap()))
                .header("authorization", format!("Bearer {}", access_token))
                .header("user-agent", "DragonFoxDrive/1.2.3 (Android 14)")
                .body(()).unwrap();
            let (mut parts, _) = req.into_parts();
            AuthUser::from_request_parts(&mut parts, &state).await.unwrap();
        }
        let valid = AuthUser { user_id: "owner".into(), device_id: "phone".into() };
        let list = crate::api::devices::list(State(state.clone()), valid).await.unwrap();
        assert_eq!(list.0.devices[0].ip_address.as_deref(), Some("2001:db8::42"));
        assert_eq!(list.0.devices[0].name, "DragonFox Drive 1.2.3 · Android 14");
        assert!(list.0.devices[0].last_seen_at.is_some());
    }

    /// A migrated file-backed AppState (refresh_tokens requires real tables).
    async fn test_state_with_db() -> (AppState, tempfile::TempDir) {
        let mut settings = Settings::default();
        settings.jwt.secret = "test-secret".into();
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir
            .path()
            .join("test.db")
            .to_string_lossy()
            .replace('\\', "/");
        let url = format!("sqlite://{}?mode=rwc", db_path);
        let pool = db::connect(&url).await.unwrap();
        db::migrate(&pool).await.unwrap();
        (AppState::new(Arc::new(settings), pool), dir)
    }

    /// Insert a minimal parent user row so refresh_tokens.user_id satisfies its FK.
    async fn seed_user(state: &AppState, user_id: &str) {
        sqlx::query(
            "INSERT INTO users \
             (id, username, kdf_salt, server_salt, verifier_hash, \
              encrypted_master_key, encrypted_master_key_nonce) \
             VALUES (?, ?, 'salt', 'salt', 'hash', 'key', 'nonce')",
        )
        .bind(user_id)
        .bind(user_id)
        .execute(&state.db)
        .await
        .unwrap();
    }

    /// Insert a device row.
    async fn seed_device(state: &AppState, device_id: &str, user_id: &str) {
        sqlx::query("INSERT INTO devices (id, user_id, name, session_expires_at) VALUES (?, ?, 'Test', unixepoch() + ?)")
            .bind(device_id)
            .bind(user_id)
            .bind(state.settings.jwt.refresh_ttl_seconds)
            .execute(&state.db)
            .await
            .unwrap();
    }

    /// Hard-delete a device row (cascades to its refresh_tokens via FK).
    async fn delete_device(state: &AppState, device_id: &str) {
        sqlx::query("DELETE FROM devices WHERE id = ?")
            .bind(device_id)
            .execute(&state.db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn auth_user_extractor_rejects_a_deleted_device() {
        let (state, _dir) = test_state_with_db().await;
        seed_user(&state, "u1").await;
        seed_device(&state, "dev-1", "u1").await;
        let access_token = issue_access_token(&state, "u1", "dev-1", Utc::now().timestamp() + 300).unwrap();
        delete_device(&state, "dev-1").await;

        let req = Request::builder()
            .header("authorization", format!("Bearer {}", access_token))
            .body::<String>(String::new())
            .unwrap();
        let (mut parts, _body) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn auth_user_extractor_rejects_an_unknown_device() {
        let (state, _dir) = test_state_with_db().await;
        seed_user(&state, "u1").await;
        // No device row for "ghost-device".
        let access_token = issue_access_token(&state, "u1", "ghost-device", Utc::now().timestamp() + 300).unwrap();
        let req = Request::builder()
            .header("authorization", format!("Bearer {}", access_token))
            .body::<String>(String::new())
            .unwrap();
        let (mut parts, _body) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn auth_user_extractor_accepts_an_active_device() {
        let (state, _dir) = test_state_with_db().await;
        seed_user(&state, "u1").await;
        seed_device(&state, "dev-1", "u1").await;
        let access_token = issue_access_token(&state, "u1", "dev-1", Utc::now().timestamp() + 300).unwrap();

        let req = Request::builder()
            .header("authorization", format!("Bearer {}", access_token))
            .body::<String>(String::new())
            .unwrap();
        let (mut parts, _body) = req.into_parts();
        let user = AuthUser::from_request_parts(&mut parts, &state).await.unwrap();
        assert_eq!(user.user_id, "u1");
        assert_eq!(user.device_id, "dev-1");
    }

    async fn seed_grant(state: &AppState, start: DateTime<Utc>) -> TokenPair {
        seed_user(state, "owner").await;
        sqlx::query("INSERT INTO devices (id, user_id, name, created_at) VALUES ('phone', 'owner', 'Test', datetime(?, 'unixepoch'))")
            .bind(start.timestamp()).execute(&state.db).await.unwrap();
        let mut conn = state.db.acquire().await.unwrap();
        start_session(state, &mut conn, "owner", "phone")
            .await
            .unwrap()
    }

    async fn exchange(state: &AppState, token: &str, now: DateTime<Utc>) -> AuthResult<TokenPair> {
        renew_session(state, token, None, &HeaderMap::new(), ClientIp(None), now).await
    }

    #[tokio::test]
    async fn refresh_keeps_the_login_deadline_and_caps_the_final_access_token() {
        let (state, _dir) = test_state_with_db().await;
        let start = Utc::now();
        let mut pair = seed_grant(&state, start).await;
        let deadline = start + Duration::days(30);
        assert_eq!(pair.expires_in, 8 * 3600);
        assert_eq!(pair.session_expires_at, deadline.timestamp());
        for when in [
            start + Duration::days(1),
            start + Duration::days(29),
            deadline - Duration::seconds(1),
        ] {
            let previous = pair.refresh_token;
            pair = exchange(&state, &previous, when).await.unwrap();
            let expected_ttl = (8 * 3600).min((deadline - when).num_seconds());
            assert_eq!(pair.expires_in, expected_ttl);
            assert_eq!(pair.session_expires_at, deadline.timestamp());
            let claims = verify_access_token(&state, &pair.access_token).unwrap();
            assert_eq!(claims.exp, when.timestamp() + expected_ttl);
            assert!(matches!(
                exchange(&state, &previous, when).await,
                Err(ApiError::Unauthorized)
            ));
        }
        let expiry: i64 = sqlx::query_scalar("SELECT unixepoch(expires_at) FROM refresh_tokens")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(expiry, deadline.timestamp());
        assert!(matches!(
            exchange(&state, &pair.refresh_token, deadline).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn previous_rolling_session_cannot_outlive_the_device_login_on_upgrade() {
        let (state, _dir) = test_state_with_db().await;
        let now = Utc::now();
        let old = seed_grant(&state, now).await;
        let current = exchange_with_id(&state, &old.refresh_token, ROTATION_ID, now)
            .await
            .unwrap();
        // Simulate an old device whose renewable grant and retry receipt are both recent.
        sqlx::query(
            "UPDATE devices SET created_at = datetime(?, 'unixepoch'), session_expires_at = NULL",
        )
        .bind((now - Duration::days(31)).timestamp())
        .execute(&state.db)
        .await
        .unwrap();
        db::initialize_session_deadlines(&state.db, Duration::days(30).num_seconds())
            .await
            .unwrap();
        db::initialize_session_deadlines(&state.db, Duration::days(60).num_seconds())
            .await
            .unwrap();
        assert!(matches!(
            exchange(&state, &current.refresh_token, now).await,
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange_with_id(&state, &old.refresh_token, ROTATION_ID, now).await,
            Err(ApiError::Unauthorized)
        ));
        let req = Request::builder()
            .header("authorization", format!("Bearer {}", current.access_token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        assert!(matches!(
            AuthUser::from_request_parts(&mut parts, &state).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn concurrent_refreshes_can_only_spend_a_credential_once() {
        let (state, _dir) = test_state_with_db().await;
        let now = Utc::now();
        let pair = seed_grant(&state, now).await;
        let (a, b) = tokio::join!(
            exchange(&state, &pair.refresh_token, now),
            exchange(&state, &pair.refresh_token, now),
        );
        let next = match (a, b) {
            (Ok(pair), Err(ApiError::Unauthorized)) | (Err(ApiError::Unauthorized), Ok(pair)) => {
                pair
            }
            other => panic!("unexpected concurrent results: {other:?}"),
        };
        exchange(&state, &next.refresh_token, now).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM refresh_tokens")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(count, 1);
    }

    const ROTATION_ID: &str = "0123456789abcdef0123456789abcdef";
    const DIFFERENT_ID: &str = "fedcba9876543210fedcba9876543210";

    async fn exchange_with_id(
        state: &AppState,
        token: &str,
        rotation_id: &str,
        now: DateTime<Utc>,
    ) -> AuthResult<TokenPair> {
        renew_session(
            state,
            token,
            Some(rotation_id),
            &HeaderMap::new(),
            ClientIp(None),
            now,
        )
        .await
    }

    #[tokio::test]
    async fn lost_response_recovers_exact_successor_without_extending_expiry() {
        let (mut state, _dir) = test_state_with_db().await;
        let now = Utc::now();
        let original = seed_grant(&state, now).await;
        let old = &original.refresh_token;
        let (first, duplicate) = tokio::join!(
            exchange_with_id(&state, old, ROTATION_ID, now),
            exchange_with_id(&state, old, ROTATION_ID, now),
        );
        let current = first.unwrap().refresh_token;
        assert_eq!(duplicate.unwrap().refresh_token, current);
        assert_ne!(old, &current);

        Arc::get_mut(&mut state.settings).unwrap().jwt.secret = "restarted".into();
        let later = now + Duration::days(2);
        let recovered = exchange_with_id(&state, old, ROTATION_ID, later)
            .await
            .unwrap();
        assert_eq!(recovered.refresh_token, current);
        assert!(verify_access_token(&state, &recovered.access_token).is_ok());
        let (started, expires): (i64, i64) = sqlx::query_as(
            "SELECT unixepoch(created_at), unixepoch(expires_at) FROM refresh_tokens",
        )
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert_eq!(started, now.timestamp());
        assert_eq!(expires, (now + Duration::days(30)).timestamp());
        assert!(matches!(
            exchange(&state, old, later).await,
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange_with_id(&state, old, DIFFERENT_ID, later).await,
            Err(ApiError::Unauthorized)
        ));
        exchange_with_id(&state, &current, DIFFERENT_ID, later)
            .await
            .unwrap();
        assert!(matches!(
            exchange_with_id(&state, old, ROTATION_ID, later).await,
            Err(ApiError::Unauthorized)
        ));
        delete_device(&state, "phone").await;
        assert!(matches!(
            exchange_with_id(&state, &current, DIFFERENT_ID, later).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn recovery_and_successor_expire_at_the_same_fixed_deadline() {
        let (state, _dir) = test_state_with_db().await;
        let now = Utc::now();
        let original = seed_grant(&state, now).await;
        let old = &original.refresh_token;
        for invalid in ["", "123", "0123456789ABCDEF0123456789ABCDEF"] {
            assert!(matches!(
                exchange_with_id(&state, old, invalid, now).await,
                Err(ApiError::BadRequest(_))
            ));
        }
        let current = exchange_with_id(&state, old, ROTATION_ID, now + Duration::days(29))
            .await
            .unwrap();
        let deadline = now + Duration::days(30);
        let recovered = exchange_with_id(&state, old, ROTATION_ID, deadline - Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(current.refresh_token, recovered.refresh_token);
        assert_eq!(recovered.expires_in, 1);
        assert_eq!(
            verify_access_token(&state, &recovered.access_token)
                .unwrap()
                .exp,
            deadline.timestamp()
        );
        assert!(matches!(
            exchange_with_id(&state, old, ROTATION_ID, deadline).await,
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange(&state, &current.refresh_token, deadline).await,
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange_with_id(&state, &current.refresh_token, DIFFERENT_ID, deadline).await,
            Err(ApiError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn legacy_refresh_survives_restart_and_is_upgraded_only_once() {
        let (mut state, _dir) = test_state_with_db().await;
        let now = Utc::now();
        let original = seed_grant(&state, now).await;
        let legacy = encode(&Header::default(), &serde_json::json!({
            "sub": "owner", "dev": "phone", "jti": "old", "exp": (now + Duration::days(30)).timestamp()
        }), &EncodingKey::from_secret(state.settings.jwt.secret.as_bytes())).unwrap();
        sqlx::query("UPDATE refresh_tokens SET token_hash = ?")
            .bind(crate::crypto::hash_refresh_token(&legacy))
            .execute(&state.db)
            .await
            .unwrap();
        assert!(matches!(
            verify_access_token(&state, &legacy),
            Err(ApiError::Unauthorized)
        ));
        Arc::get_mut(&mut state.settings).unwrap().jwt.secret = "after-restart".into();
        assert!(matches!(
            verify_access_token(&state, &original.access_token),
            Err(ApiError::Unauthorized)
        ));
        let pair = exchange(&state, &legacy, now).await.unwrap();
        assert!(verify_access_token(&state, &pair.access_token).is_ok());
        assert!(matches!(
            verify_access_token(&state, &pair.refresh_token),
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange(&state, &pair.access_token, now).await,
            Err(ApiError::Unauthorized)
        ));
        assert!(matches!(
            exchange(&state, &legacy, now).await,
            Err(ApiError::Unauthorized)
        ));
        Arc::get_mut(&mut state.settings).unwrap().jwt.secret = "another-restart".into();
        let next = exchange(&state, &pair.refresh_token, now).await.unwrap();
        sqlx::query("UPDATE refresh_tokens SET revoked_at = datetime('now')")
            .execute(&state.db)
            .await
            .unwrap();
        assert!(matches!(
            exchange(&state, &next.refresh_token, now).await,
            Err(ApiError::Unauthorized)
        ));
    }
}
