//! Encrypted folder endpoints.
//!
//! Folders are zero-knowledge: the server stores only opaque encrypted blobs.
//! The client builds the tree locally — the server never sees names or structure.

use axum::{
    extract::{Path, State},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::models::FolderRow;
use crate::state::AppState;
use crate::storage;
use super::external_libraries::ExternalDestination;

#[derive(Debug, Serialize)]
pub struct FolderMeta {
    pub id: String,
    pub encrypted_parent_id: Option<String>,
    pub encrypted_parent_id_nonce: Option<String>,
    pub encrypted_folder_key: String,
    pub encrypted_folder_key_nonce: String,
    pub encrypted_name: String,
    pub encrypted_name_nonce: String,
    pub encrypted_type: Option<String>,
    pub encrypted_type_nonce: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<FolderRow> for FolderMeta {
    fn from(r: FolderRow) -> Self {
        FolderMeta {
            id: r.id,
            encrypted_parent_id: r.encrypted_parent_id,
            encrypted_parent_id_nonce: r.encrypted_parent_id_nonce,
            encrypted_folder_key: r.encrypted_folder_key,
            encrypted_folder_key_nonce: r.encrypted_folder_key_nonce,
            encrypted_name: r.encrypted_name,
            encrypted_name_nonce: r.encrypted_name_nonce,
            encrypted_type: r.encrypted_type,
            encrypted_type_nonce: r.encrypted_type_nonce,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
) -> ApiResult<Json<Value>> {
    let mut tx = state.db.begin().await?;
    let rows: Vec<FolderRow> = sqlx::query_as(
        "SELECT id, encrypted_parent_id, encrypted_parent_id_nonce, \
         encrypted_folder_key, encrypted_folder_key_nonce, \
         encrypted_name, encrypted_name_nonce, encrypted_type, encrypted_type_nonce, created_at, updated_at \
         FROM folders WHERE owner_id = ? ORDER BY created_at ASC",
    )
    .bind(&user.user_id)
    .fetch_all(&mut *tx)
    .await?;
    let snapshot = super::tree_snapshot::Listing::Folders.token(&mut tx, &user.user_id).await?;
    tx.commit().await?;
    let folders: Vec<FolderMeta> = rows.into_iter().map(FolderMeta::from).collect();
    Ok(Json(json!({ "folders": folders, "snapshot": snapshot })))
}

// A type update must be atomic. Omitted keys preserve the current preference;
// two nulls clear it. Only clients with the folder key interpret the payload.
fn validate_type_fields(obj: &serde_json::Map<String, Value>) -> ApiResult<()> {
    match (obj.get("encrypted_type"), obj.get("encrypted_type_nonce")) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => Ok(()),
        (Some(Value::String(cipher)), Some(Value::String(nonce)))
            if STANDARD.decode(cipher).is_ok_and(|bytes| bytes.len() > 16)
                && STANDARD.decode(nonce).is_ok_and(|bytes| bytes.len() == 12) => Ok(()),
        _ => Err(ApiError::BadRequest(
            "expected encrypted_type and encrypted_type_nonce as a ciphertext/nonce pair or two nulls".into(),
        )),
    }
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    let obj = req
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("expected object".into()))?;
    validate_type_fields(obj)?;
    let get_str = |k: &str| -> ApiResult<String> {
        obj.get(k)
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .ok_or_else(|| ApiError::BadRequest(format!("{k} must be a string")))
    };
    let encrypted_folder_key = get_str("encrypted_folder_key")?;
    let encrypted_folder_key_nonce = get_str("encrypted_folder_key_nonce")?;
    let encrypted_name = get_str("encrypted_name")?;
    let encrypted_name_nonce = get_str("encrypted_name_nonce")?;
    let (encrypted_parent_id, encrypted_parent_id_nonce) = match obj.get("encrypted_parent_id") {
        None | Some(Value::Null) => (None, None),
        Some(_) => (Some(get_str("encrypted_parent_id")?), Some(get_str("encrypted_parent_id_nonce")?)),
    };

    let id = uuid::Uuid::new_v4().to_string();
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    super::tree_snapshot::check(&mut tx, &user.user_id, &req).await?;
    sqlx::query(
        "INSERT INTO folders (id, owner_id, encrypted_parent_id, encrypted_parent_id_nonce, \
         encrypted_folder_key, encrypted_folder_key_nonce, \
         encrypted_name, encrypted_name_nonce, encrypted_type, encrypted_type_nonce) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&user.user_id)
    .bind(&encrypted_parent_id)
    .bind(&encrypted_parent_id_nonce)
    .bind(&encrypted_folder_key)
    .bind(&encrypted_folder_key_nonce)
    .bind(&encrypted_name)
    .bind(&encrypted_name_nonce)
    .bind(obj.get("encrypted_type").and_then(Value::as_str))
    .bind(obj.get("encrypted_type_nonce").and_then(Value::as_str))
    .execute(&mut *tx)
    .await?;
    let snapshot = super::tree_snapshot::Listing::Folders.token(&mut tx, &user.user_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id, "snapshot": snapshot })))
}

pub async fn patch(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    let obj = req
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("expected object".into()))?;
    validate_type_fields(obj)?;
    let now = chrono::Utc::now().to_rfc3339();
    let mut updates: Vec<(&str, Option<String>)> = Vec::new();
    updates.push(("updated_at", Some(now)));

    for (json_key, col) in [
        ("encrypted_type", "encrypted_type"),
        ("encrypted_type_nonce", "encrypted_type_nonce"),
        ("encrypted_name", "encrypted_name"),
        ("encrypted_name_nonce", "encrypted_name_nonce"),
        ("encrypted_parent_id", "encrypted_parent_id"),
        ("encrypted_parent_id_nonce", "encrypted_parent_id_nonce"),
        ("encrypted_folder_key", "encrypted_folder_key"),
        ("encrypted_folder_key_nonce", "encrypted_folder_key_nonce"),
    ] {
        if let Some(v) = obj.get(json_key) {
            let val = match v {
                Value::Null => None,
                Value::String(s) => Some(s.clone()),
                _ => return Err(ApiError::BadRequest(format!("{json_key} must be string or null"))),
            };
            updates.push((col, val));
        }
    }
    if updates.len() == 1 {
        return Err(ApiError::BadRequest("no fields to update".into()));
    }

    let set_clause: Vec<String> = updates
        .iter()
        .map(|(col, val)| {
            if val.is_some() {
                format!("{col} = ?")
            } else {
                format!("{col} = NULL")
            }
        })
        .collect();
    let sql = format!("UPDATE folders SET {} WHERE id = ? AND owner_id = ?", set_clause.join(", "));
    let mut q = sqlx::query(&sql);
    for (_, val) in &updates {
        if let Some(v) = val {
            q = q.bind(v);
        }
    }
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    super::tree_snapshot::check(&mut tx, &user.user_id, &req).await?;
    let res = q.bind(&id).bind(&user.user_id).execute(&mut *tx).await?;
    if res.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    tx.commit().await?;
    let mut response = json!({ "ok": true });
    if obj.contains_key("encrypted_type") {
        response["folder_type_updated"] = json!(true);
    }
    Ok(Json(response))
}

pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    delete_items(state, user, req, DeleteMode::Folder(id)).await
}

pub async fn delete_selection(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    if req.get("expected_folder_snapshot").is_none() || req.get("expected_file_snapshot").is_none() {
        return Err(ApiError::BadRequest("both source snapshots are required".into()));
    }
    let destination = req.get("destination")
        .filter(|v| v.is_object())
        .and_then(|v| ExternalDestination::deserialize(v).ok())
        .ok_or_else(|| ApiError::BadRequest("expected destination library_id and revision".into()))?;
    delete_items(state, user, req, DeleteMode::Move(destination)).await
}

enum DeleteMode {
    Folder(String),
    Move(ExternalDestination),
}

async fn delete_items(
    state: AppState,
    user: AuthUser,
    req: Value,
    mode: DeleteMode,
) -> ApiResult<Json<Value>> {
    let folder_ids: Vec<String> = req
        .get("folder_ids")
        .and_then(|v| v.as_array())
        .ok_or_else(|| ApiError::BadRequest("folder_ids must be an array".into()))?
        .iter()
        .map(|v| v.as_str().map(|s| s.to_string()).ok_or_else(|| ApiError::BadRequest("folder_ids must be strings".into())))
        .collect::<Result<_, _>>()?;
    let file_ids: Vec<uuid::Uuid> = req
        .get("file_ids")
        .and_then(|v| v.as_array())
        .ok_or_else(|| ApiError::BadRequest("file_ids must be an array".into()))?
        .iter()
        .map(|v| {
            let id = v.as_str().ok_or_else(|| ApiError::BadRequest("file_ids must be strings".into()))?;
            super::files::blob_id(id)
        })
        .collect::<ApiResult<_>>()?;

    if folder_ids.is_empty() && file_ids.is_empty() {
        return Err(ApiError::BadRequest("empty selection".into()));
    }
    if let DeleteMode::Folder(id) = &mode {
        if !folder_ids.contains(id) {
            return Err(ApiError::BadRequest("target id must be included in folder_ids".into()));
        }
    }

    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    super::tree_snapshot::check(&mut tx, &user.user_id, &req).await?;
    if let DeleteMode::Move(destination) = &mode {
        destination.verify(&mut tx, &user.user_id).await?;
    }
    // Bound the number of SQL parameters even for a large recursive move.
    for batch in folder_ids.chunks(500) {
        let mut qb = sqlx::QueryBuilder::new("DELETE FROM folders WHERE owner_id = ");
        qb.push_bind(&user.user_id).push(" AND id IN (");
        let mut sep = qb.separated(", ");
        for fid in batch {
            sep.push_bind(fid);
        }
        sep.push_unseparated(")");
        let res = qb.build().execute(&mut *tx).await?;
        if res.rows_affected() != batch.len() as u64 {
            tx.rollback().await?;
            return Err(ApiError::NotFound);
        }
    }
    for batch in file_ids.chunks(500) {
        let mut qb = sqlx::QueryBuilder::new("DELETE FROM files WHERE owner_id = ");
        qb.push_bind(&user.user_id);
        if matches!(mode, DeleteMode::Move(_)) {
            qb.push(" AND status = 'ready'");
        }
        qb.push(" AND id IN (");
        let mut sep = qb.separated(", ");
        for fid in batch {
            sep.push_bind(fid.to_string());
        }
        sep.push_unseparated(")");
        let res = qb.build().execute(&mut *tx).await?;
        if res.rows_affected() != batch.len() as u64 {
            tx.rollback().await?;
            return Err(ApiError::NotFound);
        }
    }
    tx.commit().await?;

    for fid in &file_ids {
        storage::delete_file_chunks(&state, *fid).await?;
    }
    Ok(Json(json!({ "ok": true, "deleted_folders": folder_ids.len(), "deleted_files": file_ids.len() })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Settings;
    use crate::db;
    use crate::state::AppState;
    use std::sync::Arc;

    async fn folders_state() -> (AppState, tempfile::TempDir) {
        let mut settings = Settings::default();
        settings.jwt.secret = "test".into();
        let dir = tempfile::tempdir().unwrap();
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

    fn create_body(parent: Option<&str>) -> Value {
        let mut v = json!({
            "encrypted_folder_key": "fk", "encrypted_folder_key_nonce": "fkn",
            "encrypted_name": "n", "encrypted_name_nonce": "nn",
        });
        if let Some(p) = parent {
            v["encrypted_parent_id"] = json!(p);
            v["encrypted_parent_id_nonce"] = json!("pn");
        }
        v
    }

    #[tokio::test]
    async fn create_inserts_row_and_returns_id() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        let res = create(State(state.clone()), auth("u1"), Json(create_body(None))).await.unwrap();
        let id = res.0["id"].as_str().unwrap().to_string();
        assert!(!id.is_empty());
        let listing = list(State(state.clone()), auth("u1")).await.unwrap();
        assert_eq!(res.0["snapshot"], listing.0["snapshot"]);
        let row: (String,) = sqlx::query_as("SELECT encrypted_name FROM folders WHERE id = ?")
            .bind(&id).fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, "n");
    }

    #[tokio::test]
    async fn list_returns_only_caller_folders() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('f1','u1','k','kn','n','nn')").execute(&state.db).await.unwrap();
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('f2','u2','k','kn','n','nn')").execute(&state.db).await.unwrap();
        let res = list(State(state.clone()), auth("u1")).await.unwrap();
        let ids: Vec<String> = res.0["folders"].as_array().unwrap().iter()
            .map(|f| f["id"].as_str().unwrap().to_string()).collect();
        assert!(ids.contains(&"f1".to_string()));
        assert!(!ids.contains(&"f2".to_string()));
    }

    #[tokio::test]
    async fn patch_rename_updates_only_name() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        let res = create(State(state.clone()), auth("u1"), Json(create_body(None))).await.unwrap();
        let id = res.0["id"].as_str().unwrap();
        patch(State(state.clone()), auth("u1"), Path(id.to_string()),
            Json(json!({ "encrypted_name": "n2", "encrypted_name_nonce": "nn2" }))).await.unwrap();
        let row: (String, Option<String>) = sqlx::query_as(
            "SELECT encrypted_name, encrypted_parent_id FROM folders WHERE id = ?")
            .bind(id).fetch_one(&state.db).await.unwrap();
        assert_eq!(row.0, "n2");
        assert!(row.1.is_none(), "parent must be untouched by a rename");
    }

    #[tokio::test]
    async fn folder_type_round_trips_and_survives_unrelated_edits() {
        let (state, _guard) = folders_state().await;
        seed_user(&state, "owner").await;
        seed_user(&state, "other").await;
        let created = create(State(state.clone()), auth("owner"), Json(create_body(None))).await.unwrap();
        let id = created.0["id"].as_str().unwrap();
        let read_row = || async {
            list(State(state.clone()), auth("owner")).await.unwrap().0["folders"][0].clone()
        };
        assert!(read_row().await["encrypted_type"].is_null());
        let payload = json!({
            "encrypted_type": STANDARD.encode([1u8; 22]),
            "encrypted_type_nonce": STANDARD.encode([2u8; 12])
        });
        let update = |who, fields| patch(State(state.clone()), auth(who), Path(id.to_owned()), Json(fields));
        assert!(matches!(update("other", payload.clone()).await, Err(ApiError::NotFound)));
        assert_eq!(update("owner", payload.clone()).await.unwrap().0["folder_type_updated"], true);
        let _ = update("owner", json!({ "encrypted_name": "renamed", "encrypted_name_nonce": "nonce" })).await.unwrap();
        let row = read_row().await;
        assert_eq!(row["encrypted_type"], payload["encrypted_type"]);
        assert_eq!(row["encrypted_type_nonce"], payload["encrypted_type_nonce"]);
        let _ = update("owner", json!({ "encrypted_type": null, "encrypted_type_nonce": null })).await.unwrap();
        let cleared = read_row().await;
        assert!(cleared["encrypted_type"].is_null() && cleared["encrypted_type_nonce"].is_null());
    }

    #[tokio::test]
    async fn concurrent_changes_invalidate_the_tree_used_for_moves_and_recursive_deletes() {
        let (state, _guard) = folders_state().await;
        seed_user(&state, "owner").await;
        let root = create(State(state.clone()), auth("owner"), Json(create_body(None))).await.unwrap().0["id"]
            .as_str().unwrap().to_owned();
        let folders = || async { list(State(state.clone()), auth("owner")).await.unwrap().0["snapshot"].clone() };
        let files = || async { crate::api::files::list(State(state.clone()), auth("owner")).await.unwrap().0["snapshot"].clone() };
        let old_tree = folders().await;
        let _ = create(State(state.clone()), auth("owner"), Json(create_body(Some("cipher")))).await.unwrap();
        let mut stale_create = create_body(Some("cipher"));
        stale_create["expected_folder_snapshot"] = old_tree.clone();
        assert!(matches!(create(State(state.clone()), auth("owner"), Json(stale_create)).await, Err(ApiError::Conflict(_))));
        let change = |expected| patch(State(state.clone()), auth("owner"), Path(root.clone()),
            Json(json!({ "expected_folder_snapshot": expected, "encrypted_name": "new", "encrypted_name_nonce": "n" })));
        assert!(matches!(change(old_tree).await, Err(ApiError::Conflict(_))));
        change(folders().await).await.unwrap();
        let tree = folders().await;
        let old_files = files().await;
        sqlx::query("INSERT INTO files (id, owner_id, total_size, chunk_count) VALUES ('new', 'owner', 0, 1)")
            .execute(&state.db).await.unwrap();
        let remove = |expected| delete(State(state.clone()), auth("owner"), Path(root.clone()),
            Json(json!({ "expected_folder_snapshot": tree, "expected_file_snapshot": expected,
                "folder_ids": [&root], "file_ids": [] })));
        assert!(matches!(remove(old_files).await, Err(ApiError::Conflict(_))));
        assert_eq!(tree, folders().await);
        remove(files().await).await.unwrap();
    }

    #[test]
    fn type_changes_require_a_matching_ciphertext_and_nonce() {
        for invalid in [
            json!({ "encrypted_type": null }),
            json!({ "encrypted_type_nonce": null }),
            json!({ "encrypted_type": null, "encrypted_type_nonce": "abc" }),
            json!({ "encrypted_type": "photos", "encrypted_type_nonce": "invalid" }),
        ] {
            assert!(matches!(validate_type_fields(invalid.as_object().unwrap()), Err(ApiError::BadRequest(_))));
        }
    }

    #[tokio::test]
    async fn patch_move_sets_parent_null_for_root() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_parent_id, encrypted_parent_id_nonce, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('c','u1','p','pn','k','kn','n','nn')").execute(&state.db).await.unwrap();
        patch(State(state.clone()), auth("u1"), Path("c".into()),
            Json(json!({ "encrypted_parent_id": null, "encrypted_parent_id_nonce": null, "encrypted_folder_key": "k2", "encrypted_folder_key_nonce": "kn2" }))).await.unwrap();
        let row: (Option<String>, String) = sqlx::query_as(
            "SELECT encrypted_parent_id, encrypted_folder_key FROM folders WHERE id = 'c'")
            .fetch_one(&state.db).await.unwrap();
        assert!(row.0.is_none(), "move-to-root must NULL the parent");
        assert_eq!(row.1, "k2");
    }

    #[tokio::test]
    async fn patch_returns_404_for_non_owner() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        seed_user(&state, "u2").await;
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('f1','u1','k','kn','n','nn')").execute(&state.db).await.unwrap();
        let err = patch(State(state.clone()), auth("u2"), Path("f1".into()),
            Json(json!({ "encrypted_name": "x", "encrypted_name_nonce": "y" }))).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
    }

    #[tokio::test]
    async fn delete_cascade_removes_listed_folders_and_files() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('fo','u1','k','kn','n','nn'),('ch','u1','k','kn','n','nn')").execute(&state.db).await.unwrap();
        let file_id = uuid::Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO files (id, owner_id, status, total_size, chunk_count, encrypted_file_key, encrypted_file_key_nonce) VALUES (?,'u1','ready',1,1,'k','kn')").bind(&file_id).execute(&state.db).await.unwrap();
        let res = delete(State(state.clone()), auth("u1"), Path("fo".into()),
            Json(json!({ "folder_ids": ["fo","ch"], "file_ids": [file_id] }))).await.unwrap();
        assert_eq!(res.0["deleted_folders"], 2);
        assert_eq!(res.0["deleted_files"], 1);
        let (fc,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM folders WHERE owner_id='u1'").fetch_one(&state.db).await.unwrap();
        assert_eq!(fc, 0);
        let (fic,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM files WHERE owner_id='u1'").fetch_one(&state.db).await.unwrap();
        assert_eq!(fic, 0, "hard delete removes the row");
    }

    #[tokio::test]
    async fn moving_a_selection_requires_both_snapshots_and_a_live_destination() {
        let (state, _dir) = folders_state().await;
        seed_user(&state, "owner").await;
        let folder = create(State(state.clone()), auth("owner"), Json(create_body(None)))
            .await.unwrap().0["id"].clone();
        let file = uuid::Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO files (id, owner_id, status, total_size, chunk_count) \
                     VALUES (?, 'owner', 'ready', 0, 1)")
            .bind(&file).execute(&state.db).await.unwrap();
        let library = uuid::Uuid::new_v4().to_string();
        let remove = |body| delete_selection(State(state.clone()), auth("owner"), Json(body));
        let mut request = json!({
            "folder_ids": [folder], "file_ids": [file],
            "expected_folder_snapshot": "1", "expected_file_snapshot": "1",
            "destination": {"library_id": library, "revision": 1},
        });
        for key in ["folder_ids", "file_ids", "expected_folder_snapshot", "expected_file_snapshot", "destination"] {
            let mut missing = request.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(matches!(remove(missing).await, Err(ApiError::BadRequest(_))));
        }
        assert!(matches!(remove(request.clone()).await, Err(ApiError::Conflict(_))));
        sqlx::query("INSERT INTO external_libraries (user_id, id, revision, nonce, ciphertext) \
                     VALUES ('owner', ?, 1, 'n', 'c')")
            .bind(&library).execute(&state.db).await.unwrap();
        let mut stale = request.clone();
        stale["destination"]["revision"] = json!(2);
        assert!(matches!(remove(stale).await, Err(ApiError::Conflict(_))));
        for key in ["expected_folder_snapshot", "expected_file_snapshot"] {
            let mut stale = request.clone();
            stale[key] = json!("0");
            assert!(matches!(remove(stale).await, Err(ApiError::Conflict(_))));
        }
        let mut invalid = request.clone();
        invalid["file_ids"] = json!([file, uuid::Uuid::new_v4()]);
        assert!(matches!(remove(invalid).await, Err(ApiError::NotFound)));
        // The failed file deletion must roll back the folder deletion and its revision too.
        let mut only_file = request.clone();
        only_file["folder_ids"] = json!([]);
        request["file_ids"] = json!([]);
        let mut empty = request.clone();
        empty["folder_ids"] = json!([]);
        assert!(matches!(remove(empty).await, Err(ApiError::BadRequest(_))));
        assert_eq!(remove(only_file).await.unwrap().0["deleted_files"], 1);
        assert!(matches!(remove(request.clone()).await, Err(ApiError::Conflict(_))));
        request["expected_file_snapshot"] = json!("2");
        assert_eq!(remove(request).await.unwrap().0["deleted_folders"], 1);
    }

    #[tokio::test]
    async fn delete_returns_404_when_any_id_not_owned() {
        let (state, _g) = folders_state().await;
        seed_user(&state, "u1").await;
        sqlx::query("INSERT INTO folders (id, owner_id, encrypted_folder_key, encrypted_folder_key_nonce, encrypted_name, encrypted_name_nonce) VALUES ('fo','u1','k','kn','n','nn')").execute(&state.db).await.unwrap();
        let err = delete(State(state.clone()), auth("u1"), Path("fo".into()),
            Json(json!({ "folder_ids": ["fo","not-mine"], "file_ids": [] }))).await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound));
        let (fc,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM folders WHERE id='fo'").fetch_one(&state.db).await.unwrap();
        assert_eq!(fc, 1, "transaction must roll back");
    }
}
