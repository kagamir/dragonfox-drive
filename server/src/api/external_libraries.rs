//! Account-scoped, opaque external library catalogs. File bytes are transferred separately.

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    routing::{get, put},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::{Uuid, Variant, Version};

use super::tree_snapshot::Listing;
use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
// GET returns a complete snapshot for the account. Bound both dimensions.
const MAX_ACCOUNT_ENCODED_BYTES: i64 = 32 * 1024 * 1024;
const MAX_SAVED_LIBRARIES: i64 = 256;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/external-libraries", get(list))
        .route(
            "/api/external-libraries/:id",
            put(save).patch(set_connection).delete(remove),
        )
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("private, no-store"),
        ))
}

#[derive(Serialize, sqlx::FromRow)]
struct Catalog {
    id: String,
    revision: i64,
    nonce: String,
    ciphertext: String,
    disconnected: bool,
}

#[derive(Deserialize)]
struct ListOptions {
    #[serde(default)]
    include_disconnected: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetConnection {
    expected_revision: i64,
    disconnected: bool,
}

#[derive(Serialize)]
struct Connection {
    revision: i64,
    disconnected: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveCatalog {
    expected_revision: i64,
    nonce: String,
    ciphertext: String,
    #[serde(default, deserialize_with = "destination_if_present")]
    destination: Option<Destination>,
}

// Omitting the guard is valid for ordinary catalog edits. An explicit null
// or a partial guard must never silently downgrade a move to an ordinary edit.
fn destination_if_present<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Destination>, D::Error> {
    let fields = serde_json::Map::deserialize(deserializer)?;
    Destination::deserialize(serde_json::Value::Object(fields))
        .map(Some)
        .map_err(serde::de::Error::custom)
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Destination {
    External(ExternalDestination),
    Local {
        folder_snapshot: String,
        file_snapshot: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ExternalDestination {
    library_id: String,
    revision: i64,
}

impl ExternalDestination {
    pub(super) async fn verify(
        &self,
        db: &mut sqlx::SqliteConnection,
        owner: &str,
    ) -> ApiResult<()> {
        validate_id(&self.library_id)?;
        if self.revision < 1 {
            return Err(ApiError::BadRequest("expected a positive revision".into()));
        }
        let current: Option<i64> = sqlx::query_scalar(
            "SELECT revision FROM external_libraries \
             WHERE user_id = ? AND id = ? AND ciphertext IS NOT NULL AND disconnected = 0",
        )
        .bind(owner)
        .bind(&self.library_id)
        .fetch_optional(db)
        .await?;
        if current != Some(self.revision) {
            return Err(conflict());
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Revision {
    revision: i64,
}

fn validate_id(id: &str) -> ApiResult<()> {
    if !Uuid::parse_str(id).is_ok_and(|uuid| {
        uuid.get_version() == Some(Version::Random)
            && uuid.get_variant() == Variant::RFC4122
            && uuid.to_string() == id
    }) {
        return Err(ApiError::BadRequest(
            "expected a lowercase UUID v4 library ID".into(),
        ));
    }
    Ok(())
}

fn validate_catalog(catalog: &SaveCatalog) -> ApiResult<()> {
    if !(0..i64::MAX).contains(&catalog.expected_revision) {
        return Err(ApiError::BadRequest("invalid expected_revision".into()));
    }
    if catalog.nonce.len() != 16 || !STANDARD.decode(&catalog.nonce).is_ok_and(|n| n.len() == 12) {
        return Err(ApiError::BadRequest(
            "expected a base64 12-byte nonce".into(),
        ));
    }
    if catalog.ciphertext.len() > MAX_CATALOG_BYTES.div_ceil(3) * 4 {
        return Err(ApiError::PayloadTooLarge);
    }
    let cipher = STANDARD
        .decode(&catalog.ciphertext)
        .map_err(|_| ApiError::BadRequest("invalid base64 ciphertext".into()))?;
    if cipher.len() <= 16 {
        return Err(ApiError::BadRequest(
            "ciphertext has no catalog payload".into(),
        ));
    }
    if cipher.len() > MAX_CATALOG_BYTES {
        return Err(ApiError::PayloadTooLarge);
    }
    Ok(())
}

fn conflict() -> ApiError {
    ApiError::Conflict("external library changed; reload its catalog".into())
}

async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Query(options): Query<ListOptions>,
) -> ApiResult<Json<Vec<Catalog>>> {
    let rows = sqlx::query_as(
        "SELECT id, revision, nonce, ciphertext, disconnected FROM external_libraries \
         WHERE user_id = ? AND ciphertext IS NOT NULL AND (disconnected = 0 OR ?) ORDER BY id",
    )
    .bind(&user.user_id)
    .bind(options.include_disconnected)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

// Both transitions invalidate prior listings, even across a fast disconnect
// and reconnect. Keep the catalog byte-for-byte, including any pending deletes.
async fn set_connection(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(change): Json<SetConnection>,
) -> ApiResult<Json<Connection>> {
    validate_id(&id)?;
    if !(1..i64::MAX).contains(&change.expected_revision) {
        return Err(ApiError::BadRequest("invalid expected_revision".into()));
    }
    let result = sqlx::query(
        "UPDATE external_libraries SET disconnected = ?, revision = revision + 1 \
         WHERE user_id = ? AND id = ? AND revision = ? AND ciphertext IS NOT NULL \
         AND disconnected <> ?",
    )
    .bind(change.disconnected)
    .bind(&user.user_id)
    .bind(id)
    .bind(change.expected_revision)
    .bind(change.disconnected)
    .execute(&state.db)
    .await?;
    if result.rows_affected() == 0 {
        return Err(conflict());
    }
    Ok(Json(Connection {
        revision: change.expected_revision + 1,
        disconnected: change.disconnected,
    }))
}

async fn save(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(catalog): Json<SaveCatalog>,
) -> ApiResult<Json<Revision>> {
    validate_id(&id)?;
    validate_catalog(&catalog)?;

    // Take the write lock before checking the aggregate limit so concurrent
    // creations cannot overrun the snapshot budget.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(destination) = &catalog.destination {
        if catalog.expected_revision == 0 {
            return Err(ApiError::BadRequest(
                "moves require an existing source".into(),
            ));
        }
        match destination {
            Destination::External(target) => {
                if target.library_id == id {
                    return Err(ApiError::BadRequest(
                        "source and destination must differ".into(),
                    ));
                }
                target.verify(&mut tx, &user.user_id).await?;
            }
            Destination::Local {
                folder_snapshot,
                file_snapshot,
            } => {
                Listing::Folders
                    .verify(&mut tx, &user.user_id, Some(folder_snapshot))
                    .await?;
                Listing::Files
                    .verify(&mut tx, &user.user_id, Some(file_snapshot))
                    .await?;
            }
        }
    }
    let revision = catalog.expected_revision + 1;
    let changed = if catalog.expected_revision == 0 {
        sqlx::query(
            "INSERT INTO external_libraries (user_id, id, revision, nonce, ciphertext) \
             VALUES (?, ?, 1, ?, ?) ON CONFLICT(user_id, id) DO NOTHING",
        )
        .bind(&user.user_id)
        .bind(&id)
        .bind(&catalog.nonce)
        .bind(&catalog.ciphertext)
        .execute(&mut *tx)
        .await?
    } else {
        sqlx::query(
            "UPDATE external_libraries SET revision = ?, nonce = ?, ciphertext = ? \
             WHERE user_id = ? AND id = ? AND revision = ? AND ciphertext IS NOT NULL \
             AND disconnected = 0",
        )
        .bind(revision)
        .bind(&catalog.nonce)
        .bind(&catalog.ciphertext)
        .bind(&user.user_id)
        .bind(&id)
        .bind(catalog.expected_revision)
        .execute(&mut *tx)
        .await?
    };
    if changed.rows_affected() == 0 {
        return Err(conflict());
    }

    let (count, bytes): (i64, i64) = sqlx::query_as(
        "SELECT count(*), sum(octet_length(ciphertext)) FROM external_libraries \
         WHERE user_id = ? AND ciphertext IS NOT NULL",
    )
    .bind(&user.user_id)
    .fetch_one(&mut *tx)
    .await?;
    if count > MAX_SAVED_LIBRARIES || bytes > MAX_ACCOUNT_ENCODED_BYTES {
        return Err(ApiError::PayloadTooLarge);
    }
    tx.commit().await?;
    Ok(Json(Revision { revision }))
}

async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(expected): Query<Revision>,
) -> ApiResult<StatusCode> {
    validate_id(&id)?;
    if expected.revision < 1 {
        return Err(ApiError::BadRequest("expected a positive revision".into()));
    }
    // Explicit deletion retires either state. A revision obtained before a
    // disconnect or reconnect cannot authorize removal of the current index.
    let changed = sqlx::query(
        "UPDATE external_libraries SET nonce = NULL, ciphertext = NULL, disconnected = 0 \
         WHERE user_id = ? AND id = ? AND revision = ? AND ciphertext IS NOT NULL",
    )
    .bind(&user.user_id)
    .bind(id)
    .bind(expected.revision)
    .execute(&state.db)
    .await?;
    if changed.rows_affected() == 0 {
        return Err(conflict());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::Settings, db};
    use serde_json::json;
    use std::sync::Arc;

    const ID: &str = "39174d1a-fdb5-4d27-8dda-7ec7ca31fe66";
    const OTHER: &str = "f3ee3e9f-7249-49e9-969c-2bf99a0ef71a";

    async fn state() -> (AppState, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("library.db")
            .to_string_lossy()
            .replace('\\', "/");
        let pool = db::connect(&format!("sqlite://{path}?mode=rwc"))
            .await
            .unwrap();
        db::migrate(&pool).await.unwrap();
        for owner in ["alice", "bob"] {
            sqlx::query(
                "INSERT INTO users (id, username, kdf_salt, server_salt, verifier_hash, \
                 encrypted_master_key, encrypted_master_key_nonce) VALUES (?, ?, '', '', '', '', '')",
            )
            .bind(owner).bind(owner).execute(&pool).await.unwrap();
        }
        (AppState::new(Arc::new(Settings::default()), pool), dir)
    }

    fn user(name: &str) -> AuthUser {
        AuthUser {
            user_id: name.to_owned(),
            device_id: "device".to_owned(),
        }
    }

    fn payload(revision: i64, byte: u8) -> SaveCatalog {
        SaveCatalog {
            expected_revision: revision,
            nonce: STANDARD.encode([byte; 12]),
            ciphertext: STANDARD.encode([byte; 48]),
            destination: None,
        }
    }

    async fn write(state: &AppState, owner: &str, rev: i64, byte: u8) -> ApiResult<i64> {
        save(
            State(state.clone()),
            user(owner),
            Path(ID.into()),
            Json(payload(rev, byte)),
        )
        .await
        .map(|result| result.0.revision)
    }

    async fn delete(state: &AppState, owner: &str, revision: i64) -> ApiResult<StatusCode> {
        remove(
            State(state.clone()),
            user(owner),
            Path(ID.into()),
            Query(Revision { revision }),
        )
        .await
    }

    async fn catalogs(state: &AppState, owner: &str, include_disconnected: bool) -> Vec<Catalog> {
        list(
            State(state.clone()),
            user(owner),
            Query(ListOptions {
                include_disconnected,
            }),
        )
        .await
        .unwrap()
        .0
    }

    async fn toggle(
        state: &AppState,
        owner: &str,
        expected_revision: i64,
        disconnected: bool,
    ) -> ApiResult<Connection> {
        set_connection(
            State(state.clone()),
            user(owner),
            Path(ID.to_owned()),
            Json(SetConnection {
                expected_revision,
                disconnected,
            }),
        )
        .await
        .map(|result| result.0)
    }

    #[tokio::test]
    async fn disconnect_round_trip_preserves_catalog_and_isolates_accounts() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 11).await.unwrap();
        assert!(matches!(
            toggle(&state, "bob", 1, true).await,
            Err(ApiError::Conflict(_))
        ));
        write(&state, "bob", 0, 22).await.unwrap();

        let off = toggle(&state, "alice", 1, true).await.unwrap();
        assert!(off.disconnected);
        assert_eq!(off.revision, 2);
        assert!(catalogs(&state, "alice", false).await.is_empty());
        let settings = catalogs(&state, "alice", true).await;
        assert_eq!(settings.len(), 1);
        assert!(settings[0].disconnected);
        assert_eq!(settings[0].revision, 2);
        assert_eq!(settings[0].ciphertext, payload(0, 11).ciphertext);
        assert_eq!(catalogs(&state, "bob", false).await[0].revision, 1);

        // A disconnected catalog cannot be overwritten or used as a move target.
        for rev in [1, 2] {
            assert!(matches!(
                write(&state, "alice", rev, 33).await,
                Err(ApiError::Conflict(_))
            ));
        }
        let destination = ExternalDestination {
            library_id: ID.into(),
            revision: 2,
        };
        let mut db = state.db.acquire().await.unwrap();
        assert!(matches!(
            destination.verify(&mut db, "alice").await,
            Err(ApiError::Conflict(_))
        ));
        drop(db);

        assert!(matches!(
            toggle(&state, "alice", 1, false).await,
            Err(ApiError::Conflict(_))
        ));
        assert!(matches!(
            toggle(&state, "alice", 2, true).await,
            Err(ApiError::Conflict(_))
        ));
        let on = toggle(&state, "alice", 2, false).await.unwrap();
        assert!(!on.disconnected);
        assert_eq!(on.revision, 3);
        let restored = catalogs(&state, "alice", false).await;
        assert_eq!(restored.len(), 1);
        assert!(!restored[0].disconnected);
        assert_eq!(restored[0].id, ID);
        assert_eq!(restored[0].nonce, payload(0, 11).nonce);
        assert_eq!(restored[0].ciphertext, payload(0, 11).ciphertext);
        assert_eq!(write(&state, "alice", 3, 44).await.unwrap(), 4);
    }

    #[tokio::test]
    async fn deleting_a_disconnected_catalog_requires_its_current_revision_and_retires_the_id() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 11).await.unwrap();
        toggle(&state, "alice", 1, true).await.unwrap();
        for (owner, revision) in [("alice", 1), ("bob", 2)] {
            assert!(matches!(
                delete(&state, owner, revision).await,
                Err(ApiError::Conflict(_))
            ));
        }
        assert_eq!(
            catalogs(&state, "alice", true).await[0].ciphertext,
            payload(0, 11).ciphertext
        );
        assert_eq!(
            delete(&state, "alice", 2).await.unwrap(),
            StatusCode::NO_CONTENT
        );
        assert!(catalogs(&state, "alice", true).await.is_empty());
        let cleared: bool = sqlx::query_scalar(
            "SELECT nonce IS NULL AND ciphertext IS NULL FROM external_libraries \
             WHERE user_id = 'alice' AND id = ?",
        )
        .bind(ID)
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert!(cleared);
        assert!(matches!(
            toggle(&state, "alice", 2, false).await,
            Err(ApiError::Conflict(_))
        ));
        assert!(matches!(
            write(&state, "alice", 0, 22).await,
            Err(ApiError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn connection_changes_require_live_revision_and_cannot_race_catalog_edits() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 1).await.unwrap();
        for rev in [-1, 0, i64::MAX] {
            assert!(matches!(
                toggle(&state, "alice", rev, true).await,
                Err(ApiError::BadRequest(_))
            ));
        }
        let updates = tokio::join!(
            toggle(&state, "alice", 1, true),
            write(&state, "alice", 1, 2)
        );
        assert!(matches!(
            updates,
            (
                Ok(Connection {
                    revision: 2,
                    disconnected: true
                }),
                Err(ApiError::Conflict(_))
            ) | (Err(ApiError::Conflict(_)), Ok(2))
        ));
        write(&state, "bob", 0, 3).await.unwrap();
        delete(&state, "bob", 1).await.unwrap();
        assert!(matches!(
            toggle(&state, "bob", 1, true).await,
            Err(ApiError::Conflict(_))
        ));
        assert!(catalogs(&state, "bob", true).await.is_empty());
    }

    #[tokio::test]
    async fn disconnected_catalogs_still_count_toward_the_account_limit() {
        let (state, _dir) = state().await;
        sqlx::query(
            "WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ?) \
             INSERT INTO external_libraries (user_id, id, revision, nonce, ciphertext, disconnected) \
             SELECT 'alice', n, 2, 'nonce', 'catalog', 1 FROM ids",
        )
        .bind(MAX_SAVED_LIBRARIES)
        .execute(&state.db)
        .await
        .unwrap();
        assert!(matches!(
            write(&state, "alice", 0, 1).await,
            Err(ApiError::PayloadTooLarge)
        ));
        assert!(catalogs(&state, "alice", false).await.is_empty());
    }

    #[tokio::test]
    async fn accounts_can_use_the_same_id_without_sharing_data() {
        let (state, _dir) = state().await;
        assert_eq!(write(&state, "alice", 0, 11).await.unwrap(), 1);
        assert!(catalogs(&state, "bob", false).await.is_empty());
        assert!(matches!(
            write(&state, "bob", 1, 12).await,
            Err(ApiError::Conflict(_))
        ));
        assert!(matches!(
            delete(&state, "bob", 1).await,
            Err(ApiError::Conflict(_))
        ));
        assert_eq!(write(&state, "bob", 0, 22).await.unwrap(), 1);
        assert_eq!(
            delete(&state, "bob", 1).await.unwrap(),
            StatusCode::NO_CONTENT
        );
        let catalogs = catalogs(&state, "alice", false).await;
        assert_eq!(catalogs.len(), 1);
        assert_eq!(catalogs[0].revision, 1);
        assert_eq!(catalogs[0].ciphertext, payload(0, 11).ciphertext);
    }

    #[tokio::test]
    async fn exactly_one_concurrent_edit_commits_and_deleted_ids_stay_retired() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 10).await.unwrap();
        let updates = tokio::join!(write(&state, "alice", 1, 20), write(&state, "alice", 1, 30));
        assert!(matches!(
            updates,
            (Ok(2), Err(ApiError::Conflict(_))) | (Err(ApiError::Conflict(_)), Ok(2))
        ));
        assert!(matches!(
            delete(&state, "alice", 1).await,
            Err(ApiError::Conflict(_))
        ));
        assert_eq!(
            delete(&state, "alice", 2).await.unwrap(),
            StatusCode::NO_CONTENT
        );
        for old_rev in [0, 1, 2] {
            assert!(matches!(
                write(&state, "alice", old_rev, 10).await,
                Err(ApiError::Conflict(_))
            ));
        }
        assert!(catalogs(&state, "alice", false).await.is_empty());
    }

    #[test]
    fn a_supplied_move_guard_must_be_complete_and_unambiguous() {
        let parse = |destination| {
            serde_json::from_value::<SaveCatalog>(json!({
                "expected_revision": 1, "nonce": "n", "ciphertext": "c", "destination": destination
            }))
        };
        assert!(parse(json!({"library_id": OTHER, "revision": 3})).is_ok());
        assert!(parse(json!({"file_snapshot": "1", "folder_snapshot": "2"})).is_ok());
        for invalid in [
            json!(null),
            json!({}),
            json!([OTHER, 3]),
            json!({"library_id": OTHER}),
            json!({"file_snapshot": "1"}),
            json!({"folder_snapshot": "1", "file_snapshot": 2}),
            json!({"library_id": OTHER, "revision": 3, "file_snapshot": "1"}),
        ] {
            assert!(parse(invalid.clone()).is_err(), "accepted {invalid}");
        }
    }

    #[tokio::test]
    async fn a_move_checks_both_catalogs_and_ignores_other_accounts_and_retired_libraries() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 1).await.unwrap();
        let create = |owner| {
            save(
                State(state.clone()),
                user(owner),
                Path(OTHER.into()),
                Json(payload(0, 2)),
            )
        };
        let retire = |source_revision, id: &str, revision| {
            let mut catalog = payload(source_revision, 3);
            catalog.destination = Some(Destination::External(ExternalDestination {
                library_id: id.into(),
                revision,
            }));
            save(
                State(state.clone()),
                user("alice"),
                Path(ID.into()),
                Json(catalog),
            )
        };
        let _ = create("bob").await.unwrap();
        assert!(matches!(
            retire(1, OTHER, 1).await,
            Err(ApiError::Conflict(_))
        ));
        assert!(matches!(
            retire(1, ID, 1).await,
            Err(ApiError::BadRequest(_))
        ));
        let _ = create("alice").await.unwrap();
        assert!(matches!(
            retire(1, OTHER, 2).await,
            Err(ApiError::Conflict(_))
        ));
        assert_eq!(retire(1, OTHER, 1).await.unwrap().0.revision, 2);
        assert!(matches!(
            retire(1, OTHER, 1).await,
            Err(ApiError::Conflict(_))
        ));
        remove(
            State(state.clone()),
            user("alice"),
            Path(OTHER.into()),
            Query(Revision { revision: 1 }),
        )
        .await
        .unwrap();
        assert!(matches!(
            retire(2, OTHER, 1).await,
            Err(ApiError::Conflict(_))
        ));
        assert_eq!(write(&state, "alice", 2, 4).await.unwrap(), 3);
    }

    #[tokio::test]
    async fn a_move_into_local_storage_checks_both_destination_snapshots() {
        let (state, _dir) = state().await;
        write(&state, "alice", 0, 1).await.unwrap();
        let retire = |folders: &str, files: &str| {
            let mut catalog = payload(1, 2);
            catalog.destination = Some(Destination::Local {
                folder_snapshot: folders.into(),
                file_snapshot: files.into(),
            });
            save(
                State(state.clone()),
                user("alice"),
                Path(ID.into()),
                Json(catalog),
            )
        };
        assert!(matches!(retire("0", "1").await, Err(ApiError::Conflict(_))));
        assert!(matches!(retire("1", "0").await, Err(ApiError::Conflict(_))));
        assert_eq!(retire("0", "0").await.unwrap().0.revision, 2);
    }

    #[test]
    fn only_canonical_ids_and_bounded_encrypted_envelopes_are_accepted() {
        assert!(validate_id(ID).is_ok());
        for bad in [
            ID.to_uppercase(),
            ID.replace('-', ""),
            ID.replace("4d27", "1d27"),
            ID.replace("8dda", "cdda"),
        ] {
            assert!(validate_id(&bad).is_err());
        }
        let mut invalid = payload(0, 1);
        invalid.nonce = STANDARD.encode([0; 11]);
        assert!(validate_catalog(&invalid).is_err());
        let mut invalid = payload(0, 1);
        invalid.ciphertext = "plain".into();
        assert!(validate_catalog(&invalid).is_err());
        invalid.ciphertext = STANDARD.encode([0; 16]);
        assert!(validate_catalog(&invalid).is_err());
        invalid.ciphertext = STANDARD.encode(vec![0; MAX_CATALOG_BYTES + 1]);
        assert!(matches!(
            validate_catalog(&invalid),
            Err(ApiError::PayloadTooLarge)
        ));
    }
}
