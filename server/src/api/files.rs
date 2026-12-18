//! File & chunk endpoints.
//!
//! The server treats all file data as opaque encrypted blobs. It only tracks
//! chunk indices, sizes, and storage paths. The encrypted manifest (containing
//! file name, mime, etc.) is also stored as an opaque blob.

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::header,
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::models::FileRow;
use crate::state::AppState;
use crate::storage;

/// Canonical UUID spelling keeps the link between file rows and storage
/// objects unambiguous for requests and stored shares.
pub(super) fn blob_id(id: &str) -> ApiResult<uuid::Uuid> {
    let uuid = uuid::Uuid::try_parse(id).map_err(|_| ApiError::NotFound)?;
    if uuid.hyphenated().to_string() != id {
        return Err(ApiError::NotFound);
    }
    Ok(uuid)
}

#[derive(Debug, Serialize)]
pub struct FileMeta {
    pub id: String,
    pub owner_id: String,
    pub status: String,
    pub total_size: u64,
    pub chunk_count: u32,
    pub encrypted_manifest: Option<String>,
    pub encrypted_manifest_nonce: Option<String>,
    pub encrypted_file_key: Option<String>,
    pub encrypted_file_key_nonce: Option<String>,
    pub encrypted_parent_id: Option<String>,
    pub encrypted_parent_id_nonce: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<FileRow> for FileMeta {
    fn from(r: FileRow) -> Self {
        FileMeta {
            id: r.id,
            owner_id: r.owner_id,
            status: r.status,
            total_size: r.total_size as u64,
            chunk_count: r.chunk_count as u32,
            encrypted_manifest: r.encrypted_manifest,
            encrypted_manifest_nonce: r.encrypted_manifest_nonce,
            encrypted_file_key: r.encrypted_file_key,
            encrypted_file_key_nonce: r.encrypted_file_key_nonce,
            encrypted_parent_id: r.encrypted_parent_id,
            encrypted_parent_id_nonce: r.encrypted_parent_id_nonce,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

pub async fn list(State(state): State<AppState>, user: AuthUser) -> ApiResult<Json<Value>> {
    let mut tx = state.db.begin().await?;
    let rows: Vec<FileRow> = sqlx::query_as(
        "SELECT id, owner_id, status, total_size, chunk_count, \
         encrypted_manifest, encrypted_manifest_nonce, \
         encrypted_file_key, encrypted_file_key_nonce, \
         encrypted_parent_id, encrypted_parent_id_nonce, \
         created_at, updated_at \
         FROM files WHERE owner_id = ? AND status != 'deleted' \
         ORDER BY created_at DESC")
        .bind(&user.user_id)
        .fetch_all(&mut *tx).await?;
    let snapshot = super::tree_snapshot::Listing::Files.token(&mut tx, &user.user_id).await?;
    tx.commit().await?;
    let files: Vec<FileMeta> = rows.into_iter().map(FileMeta::from).collect();
    Ok(Json(json!({ "files": files, "snapshot": snapshot })))
}

#[derive(Debug, Deserialize)]
pub struct CreateFileRequest {
    pub expected_folder_snapshot: Option<String>,
    pub total_size: u64,
    pub chunk_count: u32,
    pub encrypted_file_key: String,
    pub encrypted_file_key_nonce: String,
    #[serde(default)]
    pub encrypted_parent_id: Option<String>,
    #[serde(default)]
    pub encrypted_parent_id_nonce: Option<String>,
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<CreateFileRequest>,
) -> ApiResult<Json<Value>> {
    if req.chunk_count == 0 || req.chunk_count > i32::MAX as u32 {
        return Err(ApiError::BadRequest("chunk_count must be in 1..=2147483647".into()));
    }
    if req.total_size == 0 && req.chunk_count != 1 {
        return Err(ApiError::BadRequest("an empty file requires exactly one encrypted chunk".into()));
    }
    let max = state.settings.limits.max_file_bytes;
    if max > 0 && req.total_size > max {
        return Err(ApiError::PayloadTooLarge);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    super::tree_snapshot::Listing::Folders.verify(&mut tx, &user.user_id, req.expected_folder_snapshot.as_deref()).await?;
    sqlx::query(
        "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
         encrypted_file_key, encrypted_file_key_nonce, \
         encrypted_parent_id, encrypted_parent_id_nonce, storage_decoration) \
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, \
                 (SELECT storage_decoration FROM users WHERE id = ?))")
        .bind(&id)
        .bind(&user.user_id)
        .bind(req.total_size as i64)
        .bind(req.chunk_count as i32)
        .bind(&req.encrypted_file_key)
        .bind(&req.encrypted_file_key_nonce)
        .bind(&req.encrypted_parent_id)
        .bind(&req.encrypted_parent_id_nonce)
        .bind(&user.user_id)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({
        "id": id,
        "upload_url": format!("/api/files/{}/chunks/{{idx}}", id),
    })))
}

pub async fn get_manifest(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT encrypted_manifest, encrypted_manifest_nonce FROM files \
         WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.user_id)
        .fetch_optional(&state.db).await?;
    match row {
        None => Err(ApiError::NotFound),
        Some((m, n)) => Ok(Json(json!({
            "encrypted_manifest": m,
            "encrypted_manifest_nonce": n,
        }))),
    }
}

#[derive(Debug, Deserialize)]
pub struct PutManifestRequest {
    pub encrypted_manifest: String,
    pub encrypted_manifest_nonce: String,
    pub expected_updated_at: Option<String>,
}

pub async fn put_manifest(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<PutManifestRequest>,
) -> ApiResult<Json<Value>> {
    let now = chrono::Utc::now().to_rfc3339();
    let res = sqlx::query(
        "UPDATE files SET encrypted_manifest = ?, encrypted_manifest_nonce = ?, updated_at = ? \
         WHERE id = ? AND owner_id = ? AND (? IS NULL OR updated_at = ?)")
        .bind(&req.encrypted_manifest)
        .bind(&req.encrypted_manifest_nonce)
        .bind(&now)
        .bind(&id)
        .bind(&user.user_id)
        .bind(&req.expected_updated_at).bind(&req.expected_updated_at)
        .execute(&state.db).await?;
    if res.rows_affected() == 0 {
        return Err(if req.expected_updated_at.is_some() {
            ApiError::Conflict("File changed since it was loaded".into())
        } else { ApiError::NotFound });
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn get_chunk(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, idx)): Path<(String, u32)>,
) -> ApiResult<impl IntoResponse> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT status FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id).bind(&user.user_id)
        .fetch_optional(&state.db).await?;
    match row {
        None => Err(ApiError::NotFound),
        Some((status,)) if status != "ready" => {
            Err(ApiError::BadRequest("file is not ready".into()))
        }
        Some(_) => {
            let bytes = storage::read_chunk(&state, blob_id(&id)?, idx)
                .await?
                .ok_or(ApiError::NotFound)?;
            Ok((
                [(header::CONTENT_TYPE, "application/octet-stream")],
                bytes,
            ))
        }
    }
}

pub async fn list_chunks(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let row: Option<(i32, String)> = sqlx::query_as(
        "SELECT chunk_count, status FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.user_id)
        .fetch_optional(&state.db).await?;
    let (chunk_count, status) = match row {
        None => return Err(ApiError::NotFound),
        Some((c, s)) => (c, s),
    };
    let rows: Vec<(i32,)> = sqlx::query_as(
        "SELECT idx FROM file_chunks WHERE file_id = ? ORDER BY idx")
        .bind(&id)
        .fetch_all(&state.db).await?;
    let indices: Vec<i32> = rows.into_iter().map(|(i,)| i).collect();
    Ok(Json(json!({
        "indices": indices,
        "chunk_count": chunk_count,
        "status": status,
    })))
}

pub async fn put_chunk(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, idx)): Path<(String, u32)>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let max = state.settings.limits.max_chunk_bytes;
    if max > 0 && (bytes.len() as u64) > max {
        return Err(ApiError::PayloadTooLarge);
    }
    let (policy, count, status): (Option<String>, i32, String) = sqlx::query_as(
        "SELECT storage_decoration, chunk_count, status FROM files WHERE id = ? AND owner_id = ?",
    ).bind(&id).bind(&user.user_id).fetch_one(&state.db).await?;
    if idx >= count as u32 || status != "pending" {
        return Err(ApiError::BadRequest("expected a pending chunk in range".into()));
    }
    let pending = storage::PendingChunk::prepare(
        &state, blob_id(&id)?, idx, policy.as_deref(), bytes,
    ).await?;
    let result: ApiResult<()> = async {
        // Recheck after the (potentially slow) encoding and disk writes. An
        // in-flight PUT must not republish a deleted or already finalized file.
        let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
        let current: String = sqlx::query_scalar(
            "SELECT status FROM files WHERE id = ? AND owner_id = ?",
        ).bind(&id).bind(&user.user_id).fetch_one(&mut *tx).await?;
        if current != "pending" {
            return Err(ApiError::Conflict("upload already finalized".into()));
        }
        pending.publish(&mut tx).await?;
        tx.commit().await?;
        Ok(())
    }.await;
    pending.finish(&state, result.is_ok()).await?;
    result?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn finalize(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let file: Option<(i32,)> = sqlx::query_as(
        "SELECT chunk_count FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id).bind(&user.user_id)
        .fetch_optional(&state.db).await?;
    let chunk_count = match file {
        None => return Err(ApiError::NotFound),
        Some((c,)) => c,
    };
    let count: (i64,) = sqlx::query_as(
        "SELECT count(*) FROM file_chunks WHERE file_id = ?")
        .bind(&id).fetch_one(&state.db).await?;
    if count.0 != chunk_count as i64 {
        return Err(ApiError::BadRequest(format!(
            "expected {} chunks, found {}", chunk_count, count.0)));
    }
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query("UPDATE files SET status = 'ready', updated_at = ? WHERE id = ?")
        .bind(&now).bind(&id)
        .execute(&state.db).await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let blob = blob_id(&id)?;
    let deleted = sqlx::query("DELETE FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id).bind(&user.user_id)
        .execute(&state.db).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    storage::delete_file_chunks(&state, blob).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Move a file to a new parent (or root). The client supplies the already
/// re-wrapped file_key + the new encrypted parent; the server does no crypto.
pub async fn patch_move(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    let now = chrono::Utc::now().to_rfc3339();
    let get_str = |k: &str| -> ApiResult<String> {
        req.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
            .ok_or_else(|| ApiError::BadRequest(format!("{k} must be a string")))
    };
    let encrypted_file_key = get_str("encrypted_file_key")?;
    let encrypted_file_key_nonce = get_str("encrypted_file_key_nonce")?;
    let (encrypted_parent_id, encrypted_parent_id_nonce) = match req.get("encrypted_parent_id") {
        None | Some(Value::Null) => (None, None),
        Some(_) => (Some(get_str("encrypted_parent_id")?), Some(get_str("encrypted_parent_id_nonce")?)),
    };

    let expected = req.get("expected_updated_at").map(|v| v.as_str()
        .ok_or_else(|| ApiError::BadRequest("expected_updated_at must be a string".into()))).transpose()?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    super::tree_snapshot::check(&mut tx, &user.user_id, &req).await?;
    let res = sqlx::query(
        "UPDATE files SET encrypted_file_key = ?, encrypted_file_key_nonce = ?, \
         encrypted_parent_id = ?, encrypted_parent_id_nonce = ?, updated_at = ? \
         WHERE id = ? AND owner_id = ? AND (? IS NULL OR updated_at = ?)")
        .bind(&encrypted_file_key)
        .bind(&encrypted_file_key_nonce)
        .bind(&encrypted_parent_id)
        .bind(&encrypted_parent_id_nonce)
        .bind(&now).bind(&id).bind(&user.user_id)
        .bind(expected).bind(expected)
        .execute(&mut *tx).await?;
    if res.rows_affected() == 0 {
        return Err(if expected.is_some() {
            ApiError::Conflict("File changed since it was loaded".into())
        } else { ApiError::NotFound });
    }
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

/// Max plaintext bytes accepted by `replace_content`. Mirrors the web
/// client's editable-text cap (`PREVIEW_CAPS.text`) and, being < the 4 MiB
/// chunk size, guarantees the replacement is always exactly one chunk.
const REPLACE_MAX_PLAINTEXT_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct ReplaceContentRequest {
    pub total_size: u64,
    pub encrypted_file_key: String,
    pub encrypted_file_key_nonce: String,
    pub encrypted_manifest: String,
    pub encrypted_manifest_nonce: String,
    /// base64 ciphertext of the single replacement chunk
    pub chunk: String,
    /// Optimistic-concurrency guard: must equal the row's current updated_at.
    pub expected_updated_at: String,
}

/// Atomically replace a ready single-chunk file's content in place.
///
/// Publish a new immutable object map in the same transaction as the new key
/// and manifest. The previous generation remains intact until commit.
pub async fn replace_content(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ReplaceContentRequest>,
) -> ApiResult<Json<Value>> {
    let row: Option<(String, String, i32, Option<String>)> = sqlx::query_as(
        "SELECT status, updated_at, chunk_count, storage_decoration FROM files WHERE id = ? AND owner_id = ?")
        .bind(&id).bind(&user.user_id)
        .fetch_optional(&state.db).await?;
    let (status, updated_at, chunk_count, policy) = match row {
        None => return Err(ApiError::NotFound),
        Some(r) => r,
    };
    if status != "ready" {
        return Err(ApiError::BadRequest("file is not ready".into()));
    }
    if chunk_count != 1 {
        return Err(ApiError::BadRequest(
            "only single-chunk files can be replaced".into()));
    }
    if req.expected_updated_at != updated_at {
        return Err(ApiError::Conflict(
            "file was modified since it was loaded".into()));
    }
    if req.total_size == 0 {
        return Err(ApiError::BadRequest("total_size must be > 0".into()));
    }
    if req.total_size > REPLACE_MAX_PLAINTEXT_BYTES {
        return Err(ApiError::PayloadTooLarge);
    }
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&req.chunk)
        .map_err(|_| ApiError::BadRequest("chunk is not valid base64".into()))?;
    let max = state.settings.limits.max_chunk_bytes;
    if max > 0 && (bytes.len() as u64) > max {
        return Err(ApiError::PayloadTooLarge);
    }

    let pending = storage::PendingChunk::prepare(
        &state, blob_id(&id)?, 0, policy.as_deref(), Bytes::from(bytes),
    ).await?;
    let db_result: ApiResult<String> = async {
        let now = chrono::Utc::now().to_rfc3339();
        let mut tx = state.db.begin().await?;
        let res = sqlx::query(
            "UPDATE files SET total_size = ?, chunk_count = 1, \
             encrypted_file_key = ?, encrypted_file_key_nonce = ?, \
             encrypted_manifest = ?, encrypted_manifest_nonce = ?, updated_at = ? \
             WHERE id = ? AND owner_id = ? AND updated_at = ?")
            .bind(req.total_size as i64)
            .bind(&req.encrypted_file_key)
            .bind(&req.encrypted_file_key_nonce)
            .bind(&req.encrypted_manifest)
            .bind(&req.encrypted_manifest_nonce)
            .bind(&now)
            .bind(&id).bind(&user.user_id).bind(&req.expected_updated_at)
            .execute(&mut *tx).await?;
        if res.rows_affected() == 0 {
            // Lost a race with a concurrent replace between the SELECT and here.
            return Err(ApiError::Conflict(
                "file was modified since it was loaded".into()));
        }
        pending.publish(&mut tx).await?;
        // Robustness: a replace always leaves exactly one chunk (idx 0).
        // Normally there is nothing to delete here (replace_content only
        // ever runs against single-chunk files), but this guards against
        // any stray higher-index rows left by an earlier bug or manual edit.
        sqlx::query("DELETE FROM file_chunks WHERE file_id = ? AND idx >= 1")
            .bind(&id)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(now)
    }
    .await;

    pending.finish(&state, db_result.is_ok()).await?;
    let now = db_result?;
    Ok(Json(json!({ "ok": true, "updated_at": now })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Settings;
    use crate::db;
    use crate::state::AppState;
    use std::sync::Arc;
    use std::collections::HashSet;

    /// Returns a fresh migrated state backed by a temp SQLite file. The
    /// caller MUST bind the returned `TempDir` to a local var (e.g. `_guard`)
    /// so it outlives the queries — dropping it would delete the db file.
    async fn files_state() -> (AppState, tempfile::TempDir) {
        let mut settings = Settings::default();
        settings.jwt.secret = "test".into();
        let dir = tempfile::tempdir().unwrap();
        // Isolate blob storage under the same tempdir so chunk-writing tests
        // don't race on the shared `./data` default across parallel tests.
        settings.storage.data_dir = dir.path().join("data");
        let db_path = dir.path().join("t.db").to_string_lossy().replace('\\', "/");
        let url = format!("sqlite://{}?mode=rwc", db_path);
        let pool = db::connect(&url).await.unwrap();
        db::migrate(&pool).await.unwrap();
        (AppState::new(Arc::new(settings), pool), dir)
    }

    async fn seed_user(state: &AppState, uid: &str) {
        sqlx::query(
            "INSERT INTO users (id, username, kdf_salt, server_salt, verifier_hash, \
             encrypted_master_key, encrypted_master_key_nonce) \
             VALUES (?, ?, 's', 's', 'h', 'k', 'n')",
        )
        .bind(uid).bind(uid).execute(&state.db).await.unwrap();
    }

    fn auth(uid: &str) -> AuthUser {
        AuthUser { user_id: uid.into(), device_id: "test-device".into() }
    }

    #[tokio::test]
    async fn list_returns_only_caller_files() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        // u1 owns one ready file
        sqlx::query(
            "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
             encrypted_file_key, encrypted_file_key_nonce) \
             VALUES ('f1', 'u1', 'ready', 10, 1, 'k', 'kn')",
        ).execute(&state.db).await.unwrap();
        // u2 owns a different file
        sqlx::query(
            "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
             encrypted_file_key, encrypted_file_key_nonce) \
             VALUES ('f2', 'u2', 'ready', 20, 1, 'k', 'kn')",
        ).execute(&state.db).await.unwrap();

        let res = list(State(state.clone()), auth("u1")).await.unwrap();
        let ids: HashSet<String> = res.0["files"]
            .as_array().unwrap().iter()
            .map(|f| f["id"].as_str().unwrap().to_string())
            .collect();
        assert!(ids.contains("f1"));
        assert!(!ids.contains("f2"));
    }

    #[tokio::test]
    async fn create_inserts_pending_row_and_returns_id() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let req = CreateFileRequest {
            expected_folder_snapshot: None,
            total_size: 123,
            chunk_count: 1,
            encrypted_file_key: "k".into(),
            encrypted_file_key_nonce: "kn".into(),
            encrypted_parent_id: None,
            encrypted_parent_id_nonce: None,
        };
        let res = create(State(state.clone()), auth("u1"), Json(req)).await.unwrap();
        let id = res.0["id"].as_str().unwrap().to_string();
        assert!(!id.is_empty());

        let row: (String, i64) = sqlx::query_as(
            "SELECT status, total_size FROM files WHERE id = ?")
            .bind(&id).fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, "pending");
        assert_eq!(row.1, 123);
    }

    #[tokio::test]
    async fn empty_file_requires_one_authenticated_chunk() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let request = |chunk_count| CreateFileRequest {
            expected_folder_snapshot: None,
            total_size: 0, chunk_count,
            encrypted_file_key: "k".into(), encrypted_file_key_nonce: "kn".into(),
            encrypted_parent_id: None, encrypted_parent_id_nonce: None,
        };
        assert!(matches!(create(State(state.clone()), auth("u1"), Json(request(2))).await,
            Err(ApiError::BadRequest(_))));
        let res = create(State(state.clone()), auth("u1"), Json(request(1))).await.unwrap();
        let id = res.0["id"].as_str().unwrap().to_owned();
        assert!(finalize(State(state.clone()), auth("u1"), Path(id.clone())).await.is_err());
        // An AES-GCM tag remains even when the plaintext is empty.
        let _ = put_chunk(State(state.clone()), auth("u1"), Path((id.clone(), 0)), Bytes::from(vec![0; 16]))
            .await.unwrap();
        let _ = finalize(State(state.clone()), auth("u1"), Path(id.clone())).await.unwrap();
        let row: (String, i64) = sqlx::query_as("SELECT status, total_size FROM files WHERE id = ?")
            .bind(id).fetch_one(&state.db).await.unwrap();
        assert_eq!(row, ("ready".into(), 0));
    }

    #[tokio::test]
    async fn create_rejects_zero_chunk_count() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let req = CreateFileRequest {
            expected_folder_snapshot: None,
            total_size: 10, chunk_count: 0,
            encrypted_file_key: "k".into(), encrypted_file_key_nonce: "kn".into(),
            encrypted_parent_id: None, encrypted_parent_id_nonce: None,
        };
        let err = create(State(state.clone()), auth("u1"), Json(req)).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn create_rejects_oversized_total() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let req = CreateFileRequest {
            expected_folder_snapshot: None,
            total_size: state.settings.limits.max_file_bytes + 1,
            chunk_count: 1,
            encrypted_file_key: "k".into(), encrypted_file_key_nonce: "kn".into(),
            encrypted_parent_id: None, encrypted_parent_id_nonce: None,
        };
        let err = create(State(state.clone()), auth("u1"), Json(req)).await.unwrap_err();
        assert!(matches!(err, ApiError::PayloadTooLarge));
    }

    async fn seed_ready_file(state: &AppState, id: &str, owner: &str) {
        sqlx::query(
            "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
             encrypted_file_key, encrypted_file_key_nonce) \
             VALUES (?, ?, 'pending', 10, 1, 'k', 'kn')",
        )
        .bind(id).bind(owner).execute(&state.db).await.unwrap();
    }

    #[tokio::test]
    async fn put_then_get_manifest_round_trips() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, "f1", "u1").await;
        put_manifest(
            State(state.clone()), auth("u1"), Path("f1".into()),
            Json(PutManifestRequest {
                expected_updated_at: None,
                encrypted_manifest: "EM".into(),
                encrypted_manifest_nonce: "EN".into(),
            }),
        ).await.unwrap();
        let res = get_manifest(State(state.clone()), auth("u1"), Path("f1".into())).await.unwrap();
        assert_eq!(res.0["encrypted_manifest"], "EM");
        assert_eq!(res.0["encrypted_manifest_nonce"], "EN");
    }

    #[tokio::test]
    async fn stale_file_revision_cannot_replace_a_newer_manifest_or_move_its_old_key() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "owner").await;
        seed_ready_file(&state, "file", "owner").await;
        let old = list(State(state.clone()), auth("owner")).await.unwrap().0["files"][0]["updated_at"].clone();
        let update = |stamp: &Value, manifest: &str| put_manifest(State(state.clone()), auth("owner"), Path("file".into()),
            Json(PutManifestRequest { encrypted_manifest: manifest.into(), encrypted_manifest_nonce: "nonce".into(),
                expected_updated_at: Some(stamp.as_str().unwrap().into()) }));
        update(&old, "new").await.unwrap();
        assert!(matches!(update(&old, "stale").await, Err(ApiError::Conflict(_))));
        let moved = patch_move(State(state.clone()), auth("owner"), Path("file".into()),
            Json(json!({ "expected_updated_at": old, "encrypted_file_key": "stale-key", "encrypted_file_key_nonce": "nonce" }))).await;
        assert!(matches!(moved, Err(ApiError::Conflict(_))));
        let result = get_manifest(State(state), auth("owner"), Path("file".into())).await.unwrap();
        assert_eq!(result.0["encrypted_manifest"], "new");
    }

    #[tokio::test]
    async fn get_manifest_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        seed_ready_file(&state, "f1", "u1").await;
        let err = get_manifest(State(state.clone()), auth("u2"), Path("f1".into())).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn put_manifest_returns_404_when_missing() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let err = put_manifest(
            State(state.clone()), auth("u1"), Path("nope".into()),
            Json(PutManifestRequest { expected_updated_at: None, encrypted_manifest: "x".into(), encrypted_manifest_nonce: "y".into() }),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    const FILE_ID: &str = "abcd1234-5678-4abc-8123-123456789abc";

    #[test]
    fn disk_ids_must_match_the_database_uuid_spelling() {
        for invalid in ["", "名字", "../other", "a/b", r"a\b", "abcd123456784abc8123123456789abc",
                        "ABCD1234-5678-4ABC-8123-123456789ABC"] {
            assert!(matches!(blob_id(invalid), Err(ApiError::NotFound)));
        }
        assert_eq!(blob_id(FILE_ID).unwrap().to_string(), FILE_ID);
    }

    #[tokio::test]
    async fn put_chunk_writes_bytes_and_row() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let body = Bytes::from_static(b"cipherdata");
        put_chunk(
            State(state.clone()), auth("u1"),
            Path((FILE_ID.to_string(), 0u32)), body,
        ).await.unwrap();
        let on_disk = storage::read_chunk(&state, blob_id(FILE_ID).unwrap(), 0).await.unwrap();
        assert_eq!(on_disk, Some(b"cipherdata".to_vec()));
        let count: (i64,) = sqlx::query_as("SELECT count(*) FROM file_chunks WHERE file_id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(count.0, 1);
    }

    #[tokio::test]
    async fn put_chunk_returns_413_when_oversized() {
        let (mut state, _guard) = files_state().await;
        // Shrink the limit so the test allocates a few bytes, not ~100 MiB.
        Arc::get_mut(&mut state.settings).unwrap().limits.max_chunk_bytes = 5;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let big = Bytes::from_static(b"123456"); // 6 bytes > 5
        let err = put_chunk(
            State(state.clone()), auth("u1"),
            Path((FILE_ID.to_string(), 0u32)), big,
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::PayloadTooLarge));
    }

    #[tokio::test]
    async fn put_chunk_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let err = put_chunk(
            State(state.clone()), auth("u2"),
            Path((FILE_ID.to_string(), 0u32)), Bytes::from_static(b"x"),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn get_chunk_returns_stored_bytes() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), 0, b"payload").await.unwrap();
        sqlx::query("UPDATE files SET status = 'ready' WHERE id = ?").bind(FILE_ID)
            .execute(&state.db).await.unwrap();
        let resp = get_chunk(
            State(state.clone()), auth("u1"),
            Path((FILE_ID.to_string(), 0u32)),
        ).await.unwrap().into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
        assert_eq!(&bytes[..], b"payload");
    }

    #[tokio::test]
    async fn finalize_marks_ready_when_chunk_count_matches() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), 0, b"x").await.unwrap();
        finalize(State(state.clone()), auth("u1"), Path(FILE_ID.into())).await.unwrap();
        let row: (String,) = sqlx::query_as("SELECT status FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, "ready");
    }

    #[tokio::test]
    async fn finalize_rejects_when_count_mismatch() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        // file declares chunk_count=1 but no chunk rows exist
        seed_ready_file(&state, FILE_ID, "u1").await;
        let err = finalize(State(state.clone()), auth("u1"), Path(FILE_ID.into())).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn delete_hard_deletes_row_and_removes_chunks() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), 0, b"abc").await.unwrap();
        delete(State(state.clone()), auth("u1"), Path(FILE_ID.into())).await.unwrap();
        let row: Option<(String,)> = sqlx::query_as("SELECT id FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_optional(&state.db).await.unwrap();
        assert!(row.is_none(), "hard delete must remove the row entirely");
        assert!(storage::read_chunk(&state, blob_id(FILE_ID).unwrap(), 0).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn delete_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let err = delete(State(state.clone()), auth("u2"), Path(FILE_ID.into())).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn patch_move_updates_parent_and_file_key() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        patch_move(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(json!({
                "encrypted_parent_id": "encP", "encrypted_parent_id_nonce": "encPn",
                "encrypted_file_key": "newK", "encrypted_file_key_nonce": "newKn",
            })),
        ).await.unwrap();
        let row: (Option<String>, String) = sqlx::query_as(
            "SELECT encrypted_parent_id, encrypted_file_key FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0.as_deref(), Some("encP"));
        assert_eq!(row.1, "newK");
    }

    #[tokio::test]
    async fn patch_move_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let err = patch_move(
            State(state.clone()), auth("u2"), Path(FILE_ID.into()),
            Json(json!({
                "encrypted_parent_id": null, "encrypted_parent_id_nonce": null,
                "encrypted_file_key": "k", "encrypted_file_key_nonce": "kn",
            })),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn list_chunks_returns_indices_chunk_count_and_status() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        // file declares chunk_count=1 in seed_ready_file; override to 3
        sqlx::query("UPDATE files SET chunk_count = 3 WHERE id = ?").bind(FILE_ID)
            .execute(&state.db).await.unwrap();
        storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), 0, b"a").await.unwrap();
        storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), 2, b"c").await.unwrap();

        let res = list_chunks(State(state.clone()), auth("u1"), Path(FILE_ID.into()))
            .await.unwrap();
        let v = res.0;
        assert_eq!(v["indices"], serde_json::json!([0, 2]));
        assert_eq!(v["chunk_count"], 3);
        assert_eq!(v["status"], "pending");
    }

    #[tokio::test]
    async fn list_chunks_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let err = list_chunks(State(state.clone()), auth("u2"), Path(FILE_ID.into()))
            .await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn list_chunks_empty_for_fresh_pending() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        let res = list_chunks(State(state.clone()), auth("u1"), Path(FILE_ID.into()))
            .await.unwrap();
        assert_eq!(res.0["indices"], serde_json::json!([]));
        assert_eq!(res.0["chunk_count"], 1);
    }

    #[tokio::test]
    async fn put_chunk_is_idempotent_on_re_put() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await;
        put_chunk(
            State(state.clone()), auth("u1"),
            Path((FILE_ID.to_string(), 0u32)), Bytes::from_static(b"first"),
        ).await.unwrap();
        put_chunk(
            State(state.clone()), auth("u1"),
            Path((FILE_ID.to_string(), 0u32)), Bytes::from_static(b"second"),
        ).await.unwrap();
        let count: (i64,) = sqlx::query_as(
            "SELECT count(*) FROM file_chunks WHERE file_id = ? AND idx = 0").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(count.0, 1, "re-put must update, not duplicate");
        assert_eq!(
            storage::read_chunk(&state, blob_id(FILE_ID).unwrap(), 0).await.unwrap(),
            Some(b"second".to_vec()),
        );
    }

    #[tokio::test]
    async fn finalize_marks_ready_for_multi_chunk() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        // a 3-chunk file
        sqlx::query(
            "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
             encrypted_file_key, encrypted_file_key_nonce) \
             VALUES (?, 'u1', 'pending', 30, 3, 'k', 'kn')",
        ).bind(FILE_ID).execute(&state.db).await.unwrap();
        for i in 0..3u32 {
            storage::write_chunk(&state, blob_id(FILE_ID).unwrap(), i, b"x").await.unwrap();
        }
        finalize(State(state.clone()), auth("u1"), Path(FILE_ID.into())).await.unwrap();
        let row: (String,) = sqlx::query_as("SELECT status FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, "ready");
    }

    /// Seed a ready single-chunk file with a live chunk on disk + row,
    /// returning its updated_at (needed for expected_updated_at).
    async fn seed_replaceable_file(state: &AppState, id: &str, owner: &str) -> String {
        sqlx::query(
            "INSERT INTO files (id, owner_id, status, total_size, chunk_count, \
             encrypted_file_key, encrypted_file_key_nonce, \
             encrypted_manifest, encrypted_manifest_nonce) \
             VALUES (?, ?, 'ready', 3, 1, 'oldK', 'oldKn', 'oldM', 'oldMn')",
        )
        .bind(id).bind(owner).execute(&state.db).await.unwrap();
        storage::write_chunk(state, blob_id(id).unwrap(), 0, b"old").await.unwrap();
        let (updated_at,): (String,) =
            sqlx::query_as("SELECT updated_at FROM files WHERE id = ?")
                .bind(id).fetch_one(&state.db).await.unwrap();
        updated_at
    }

    fn replace_req(expected_updated_at: &str) -> ReplaceContentRequest {
        use base64::Engine as _;
        ReplaceContentRequest {
            total_size: 5,
            encrypted_file_key: "newK".into(),
            encrypted_file_key_nonce: "newKn".into(),
            encrypted_manifest: "newM".into(),
            encrypted_manifest_nonce: "newMn".into(),
            chunk: base64::engine::general_purpose::STANDARD.encode(b"fresh"),
            expected_updated_at: expected_updated_at.into(),
        }
    }

    async fn create_decorated(state: &AppState, carrier: storage::decoration::Carrier) -> String {
        create_with_policy(state, storage::decoration::Policy {
            shape: true, mean_kib: 64, std_kib: 0, carrier, ..Default::default()
        }).await
    }

    async fn create_with_policy(state: &AppState, policy: storage::decoration::Policy) -> String {
        use crate::api::storage_decoration;
        let saved = storage_decoration::put(State(state.clone()), auth("u1"), Json(policy.clone())).await.unwrap();
        assert_eq!(saved.0, policy);
        let req = CreateFileRequest {
            expected_folder_snapshot: None, total_size: 80_000, chunk_count: 1,
            encrypted_file_key: "key".into(), encrypted_file_key_nonce: "nonce".into(),
            encrypted_parent_id: Some("opaque".into()), encrypted_parent_id_nonce: Some("encrypted".into()),
        };
        let created = create(State(state.clone()), auth("u1"), Json(req)).await.unwrap();
        created.0["id"].as_str().unwrap().to_string()
    }

    fn blob_entries(state: &AppState) -> HashSet<std::path::PathBuf> {
        let root = state.settings.storage.data_dir.join("blobs");
        let mut files = HashSet::new();
        for entry in std::fs::read_dir(root).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                let bucket = path.file_name().unwrap().to_str().unwrap();
                assert_eq!(bucket.len(), 2);
                for part in std::fs::read_dir(&path).unwrap() {
                    let part = part.unwrap().path();
                    assert!(part.is_file());
                    assert!(part.file_name().unwrap().to_str().unwrap().starts_with(bucket));
                    files.insert(part);
                }
            } else {
                files.insert(path);
            }
        }
        files
    }

    #[tokio::test]
    async fn decoration_snapshot_survives_retry_share_edit_and_cascade_delete() {
        for flat in [false, true] {
            check_decoration_snapshot(false, flat).await;
            check_decoration_snapshot(true, flat).await;
        }
    }

    async fn check_decoration_snapshot(dense: bool, flat: bool) {
        use crate::api::{folders, shares, storage_decoration};
        use storage::decoration::{Carrier, Policy};
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        let policy = Policy {
            shape: true, min_kib: 68, max_kib: 70, mean_kib: 68, std_kib: 0, carrier: Carrier::Png, dense, flat,
        };
        let id = create_with_policy(&state, policy.clone()).await;
        let other = storage_decoration::get(State(state.clone()), auth("u2")).await.unwrap();
        assert_eq!(other.0, Policy::default());
        let invalid = Policy { std_kib: 2049, ..Policy::default() };
        assert!(matches!(storage_decoration::put(State(state.clone()), auth("u1"), Json(invalid)).await,
            Err(ApiError::BadRequest(_))));
        let impossible = Policy {
            shape: true, min_kib: 64, max_kib: 65, mean_kib: 64, carrier: Carrier::Avi, ..Policy::default()
        };
        assert!(matches!(storage_decoration::put(State(state.clone()), auth("u1"), Json(impossible)).await,
            Err(ApiError::BadRequest(_))));
        let saved = storage_decoration::get(State(state.clone()), auth("u1")).await.unwrap();
        assert_eq!(saved.0, policy);
        // Neither a resumed upload nor an edit consults the new user policy.
        let next = Policy { flat: !flat, ..Default::default() };
        let _ = storage_decoration::put(State(state.clone()), auth("u1"), Json(next)).await.unwrap();
        let payload = Bytes::from(vec![41; 80_016]);
        let upload = |chunk, body| put_chunk(State(state.clone()), auth("u1"), Path((id.clone(), chunk)), body);
        assert!(matches!(upload(1, payload.clone()).await, Err(ApiError::BadRequest(_))));
        let _ = upload(0, payload.clone()).await.unwrap();
        let first = blob_entries(&state);
        assert_eq!(first.len(), if dense { 2 } else { 3 });
        for path in &first {
            assert_eq!(path.parent().unwrap() == state.settings.storage.data_dir.join("blobs"), flat);
            assert!(path.is_file() && path.extension().unwrap() == "png");
            assert!((68 * 1024..=70 * 1024).contains(&path.metadata().unwrap().len()));
            assert!(std::fs::read(path).unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        let _ = upload(0, payload.clone()).await.unwrap();
        let second = blob_entries(&state);
        assert_eq!(second.len(), first.len());
        assert!(first.is_disjoint(&second));
        let _ = finalize(State(state.clone()), auth("u1"), Path(id.clone())).await.unwrap();
        assert!(upload(0, Bytes::from_static(b"stale")).await.is_err());

        sqlx::query("INSERT INTO shares (id, file_id, owner_id, share_salt, encrypted_file_key, encrypted_file_key_nonce) \
                     VALUES ('link', ?, 'u1', 's', 'k', 'n')")
            .bind(&id).execute(&state.db).await.unwrap();
        let share = shares::get_chunk(State(state.clone()), Path(("link".into(), 0))).await.unwrap().into_response();
        assert_eq!(axum::body::to_bytes(share.into_body(), 100_000).await.unwrap(), payload);
        let stamp: String = sqlx::query_scalar("SELECT updated_at FROM files WHERE id = ?")
            .bind(&id).fetch_one(&state.db).await.unwrap();
        let _ = replace_content(State(state.clone()), auth("u1"), Path(id.clone()), Json(replace_req(&stamp))).await.unwrap();
        let last = blob_entries(&state);
        assert_eq!(last.len(), 1);
        assert_eq!(last.iter().next().unwrap().parent().unwrap() == state.settings.storage.data_dir.join("blobs"), flat);
        assert!((68 * 1024..=70 * 1024).contains(&last.iter().next().unwrap().metadata().unwrap().len()));
        assert!(last.is_disjoint(&second));
        let read = get_chunk(State(state.clone()), auth("u1"), Path((id.clone(), 0))).await.unwrap().into_response();
        assert_eq!(&axum::body::to_bytes(read.into_body(), 16).await.unwrap()[..], b"fresh");

        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) \
                     VALUES ('dir', 'u1', 'k', 'n', 'name', 'n')")
            .execute(&state.db).await.unwrap();
        let _ = folders::delete(State(state.clone()), auth("u1"), Path("dir".into()),
            Json(json!({ "folder_ids": ["dir"], "file_ids": [id] }))).await.unwrap();
        assert!(blob_entries(&state).is_empty());
    }

    #[tokio::test]
    async fn decoration_recovery_preserves_published_and_unrelated_objects() {
        use storage::decoration::Carrier;
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let id = create_decorated(&state, Carrier::Raw).await;
        let blob = blob_id(&id).unwrap();
        let payload = Bytes::from_static(b"stored");
        let _ = put_chunk(State(state.clone()), auth("u1"), Path((id.clone(), 0)), payload.clone()).await.unwrap();
        let live = blob_entries(&state);
        assert_eq!(live.len(), 1);
        assert_eq!(live.iter().next().unwrap().metadata().unwrap().len(), 65536);
        let policy: String = sqlx::query_scalar("SELECT storage_decoration FROM files WHERE id = ?")
            .bind(&id).fetch_one(&state.db).await.unwrap();

        // Simulate a crash after writing an immutable generation and a
        // transaction rollback while swapping it in.
        let pending = storage::PendingChunk::prepare(&state, blob, 0, Some(&policy), Bytes::from_static(b"new")).await.unwrap();
        let mut tx = state.db.begin().await.unwrap();
        pending.publish(&mut tx).await.unwrap();
        tx.rollback().await.unwrap();
        drop(pending);
        assert_eq!(blob_entries(&state).len(), 2);
        storage::recover(&state).await.unwrap();
        assert_eq!(blob_entries(&state), live);
        assert_eq!(storage::read_chunk(&state, blob, 0).await.unwrap().unwrap(), payload);

        let sibling = create_decorated(&state, Carrier::Pdf).await;
        let _ = put_chunk(State(state.clone()), auth("u1"), Path((sibling.clone(), 0)), payload.clone()).await.unwrap();
        let _ = delete(State(state.clone()), auth("u1"), Path(id)).await.unwrap();
        assert!(blob_entries(&state).is_disjoint(&live));
        assert_eq!(storage::read_chunk(&state, blob_id(&sibling).unwrap(), 0).await.unwrap().unwrap(), payload);
        let path = blob_entries(&state).into_iter().next().unwrap();
        std::fs::write(&path, b"truncated").unwrap();
        assert!(storage::read_chunk(&state, blob_id(&sibling).unwrap(), 0).await.is_err());
        // Crash between a committed cascade and the unlink calls.
        sqlx::query("DELETE FROM files WHERE id = ?").bind(&sibling).execute(&state.db).await.unwrap();
        storage::recover(&state).await.unwrap();
        assert!(blob_entries(&state).is_empty());
    }

    #[tokio::test]
    async fn default_hash_buckets_preserve_chunk_bytes_and_random_access() {
        use crate::api::storage_decoration;
        use storage::decoration::Policy;
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let policy = storage_decoration::get(State(state.clone()), auth("u1")).await.unwrap();
        assert!(!policy.0.flat);
        let mut value = serde_json::to_value(policy.0).unwrap();
        assert!(value.get("flat").is_none());
        value["flat"] = json!(false);
        assert_eq!(serde_json::from_value::<Policy>(value.clone()).unwrap(), Policy::default());
        value["flat"] = json!(true);
        assert!(serde_json::from_value::<Policy>(value.clone()).unwrap().flat);
        value["flat"] = json!("false");
        assert!(serde_json::from_value::<Policy>(value).is_err());
        let request = CreateFileRequest {
            expected_folder_snapshot: None, total_size: 15, chunk_count: 2,
            encrypted_file_key: "key".into(), encrypted_file_key_nonce: "nonce".into(),
            encrypted_parent_id: None, encrypted_parent_id_nonce: None,
        };
        let response = create(State(state.clone()), auth("u1"), Json(request)).await.unwrap();
        let id = response.0["id"].as_str().unwrap().to_string();
        let blob = blob_id(&id).unwrap();
        let chunks = [Bytes::from_static(b"first"), Bytes::from_static(b"second")];
        for idx in [1, 0] {
            let _ = put_chunk(State(state.clone()), auth("u1"), Path((id.clone(), idx)), chunks[idx as usize].clone())
                .await.unwrap();
        }
        let _ = finalize(State(state.clone()), auth("u1"), Path(id.clone())).await.unwrap();
        let entries = blob_entries(&state);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|path| path.is_file() && path.extension().is_none()));
        let root = state.settings.storage.data_dir.join("blobs");
        assert!(entries.iter().all(|path| path.parent().unwrap().parent().unwrap() == root));
        for (idx, bytes) in chunks.iter().enumerate() {
            assert!(entries.iter().any(|path| std::fs::read(path).unwrap() == *bytes));
            assert_eq!(storage::read_chunk(&state, blob, idx as u32).await.unwrap().unwrap(), bytes.as_ref());
        }
        let _ = delete(State(state.clone()), auth("u1"), Path(id)).await.unwrap();
        assert!(blob_entries(&state).is_empty());
    }

    #[tokio::test]
    async fn decorated_files_support_concurrent_retries_and_deletion() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let id = create_decorated(&state, storage::decoration::Carrier::Avi).await;
        let blob = blob_id(&id).unwrap();
        let left = Bytes::from(vec![1; 80_016]);
        let right = Bytes::from(vec![2; 80_016]);
        let upload = |body| put_chunk(State(state.clone()), auth("u1"), Path((id.clone(), 0)), body);
        let (a, b) = tokio::join!(upload(left.clone()), upload(right.clone()));
        let _ = a.unwrap();
        let _ = b.unwrap();
        let result = storage::read_chunk(&state, blob, 0).await.unwrap().unwrap();
        assert!(result == left || result == right);
        let entries = blob_entries(&state);
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().all(|path| path.extension().unwrap() == "avi"));
        let _ = delete(State(state.clone()), auth("u1"), Path(id)).await.unwrap();
        assert!(blob_entries(&state).is_empty());
    }

    #[tokio::test]
    async fn replace_content_swaps_row_and_chunk() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        // A stray idx-1 chunk row (e.g. left over from a bug, or a file that
        // was replaced before it was ever multi-chunk in some odd history).
        // chunk_count stays 1 so the pre-check still passes; replace_content
        // must clean this up regardless.
        sqlx::query(
            "INSERT INTO file_chunks (file_id, idx, cipher_size, storage_path) \
             VALUES (?, 1, 9, 'stray')",
        ).bind(FILE_ID)
        .execute(&state.db).await.unwrap();

        let res = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(replace_req(&stamp)),
        ).await.unwrap();
        assert_eq!(res.0["ok"], true);
        let new_stamp = res.0["updated_at"].as_str().unwrap();
        assert_ne!(new_stamp, stamp);

        let row: (i64, i32, String, String, String) = sqlx::query_as(
            "SELECT total_size, chunk_count, encrypted_file_key, \
             encrypted_manifest, updated_at FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, 5);
        assert_eq!(row.1, 1);
        assert_eq!(row.2, "newK");
        assert_eq!(row.3, "newM");
        assert_eq!(row.4, new_stamp);
        assert_eq!(
            storage::read_chunk(&state, blob_id(FILE_ID).unwrap(), 0).await.unwrap(),
            Some(b"fresh".to_vec())
        );
        let (cipher_size,): (i64,) = sqlx::query_as(
            "SELECT cipher_size FROM file_chunks WHERE file_id = ? AND idx = 0").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(cipher_size, 5);
        let stray: Option<(i32,)> = sqlx::query_as(
            "SELECT idx FROM file_chunks WHERE file_id = ? AND idx = 1").bind(FILE_ID)
            .fetch_optional(&state.db).await.unwrap();
        assert!(stray.is_none(), "the stray idx-1 row must be deleted by the replace");
    }

    #[tokio::test]
    async fn replace_content_leaves_no_staged_files_behind() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(replace_req(&stamp)),
        ).await.unwrap();

        let entries = blob_entries(&state);
        assert_eq!(entries.len(), 1);
        assert_eq!(std::fs::read(entries.iter().next().unwrap()).unwrap(), b"fresh");
        let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM object_cleanup")
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(pending, 0);
    }

    #[tokio::test]
    async fn replace_content_returns_404_for_non_owner() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        let err = replace_content(
            State(state.clone()), auth("u2"), Path(FILE_ID.into()),
            Json(replace_req(&stamp)),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn replace_content_rejects_non_ready_file() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_ready_file(&state, FILE_ID, "u1").await; // helper seeds status='pending'
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(replace_req("whatever")),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn replace_content_rejects_multi_chunk_file() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        sqlx::query("UPDATE files SET chunk_count = 2 WHERE id = ?").bind(FILE_ID)
            .execute(&state.db).await.unwrap();
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(replace_req(&stamp)),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn replace_content_returns_409_on_stale_stamp_and_keeps_old_content() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        seed_replaceable_file(&state, FILE_ID, "u1").await;
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()),
            Json(replace_req("2000-01-01T00:00:00+00:00")),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // old content untouched on every failure path
        assert_eq!(
            storage::read_chunk(&state, blob_id(FILE_ID).unwrap(), 0).await.unwrap(),
            Some(b"old".to_vec())
        );
        let (key,): (String,) = sqlx::query_as(
            "SELECT encrypted_file_key FROM files WHERE id = ?").bind(FILE_ID)
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(key, "oldK");
    }

    #[tokio::test]
    async fn replace_content_rejects_zero_total_size() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        let mut req = replace_req(&stamp);
        req.total_size = 0;
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()), Json(req),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn replace_content_returns_413_over_cap() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        let mut req = replace_req(&stamp);
        req.total_size = REPLACE_MAX_PLAINTEXT_BYTES + 1;
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()), Json(req),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::PayloadTooLarge));
    }

    #[tokio::test]
    async fn replace_content_rejects_invalid_base64() {
        let (state, _guard) = files_state().await;
        seed_user(&state, "u1").await;
        let stamp = seed_replaceable_file(&state, FILE_ID, "u1").await;
        let mut req = replace_req(&stamp);
        req.chunk = "!!! not base64 !!!".into();
        let err = replace_content(
            State(state.clone()), auth("u1"), Path(FILE_ID.into()), Json(req),
        ).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }
}
