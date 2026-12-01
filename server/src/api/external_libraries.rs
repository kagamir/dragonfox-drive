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

use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
// GET returns a complete snapshot for the account. Bound both dimensions.
const MAX_ACCOUNT_ENCODED_BYTES: i64 = 32 * 1024 * 1024;
const MAX_ACTIVE_LIBRARIES: i64 = 256;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/external-libraries", get(list))
        .route("/api/external-libraries/:id", put(save).delete(remove))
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
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveCatalog {
    expected_revision: i64,
    nonce: String,
    ciphertext: String,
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

async fn list(State(state): State<AppState>, user: AuthUser) -> ApiResult<Json<Vec<Catalog>>> {
    let rows = sqlx::query_as(
        "SELECT id, revision, nonce, ciphertext FROM external_libraries \
         WHERE user_id = ? AND ciphertext IS NOT NULL ORDER BY id",
    )
    .bind(&user.user_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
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
             WHERE user_id = ? AND id = ? AND revision = ? AND ciphertext IS NOT NULL",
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
    if count > MAX_ACTIVE_LIBRARIES || bytes > MAX_ACCOUNT_ENCODED_BYTES {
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
    let changed = sqlx::query(
        "UPDATE external_libraries SET nonce = NULL, ciphertext = NULL \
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
    use std::sync::Arc;

    const ID: &str = "39174d1a-fdb5-4d27-8dda-7ec7ca31fe66";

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

    #[tokio::test]
    async fn accounts_can_use_the_same_id_without_sharing_data() {
        let (state, _dir) = state().await;
        assert_eq!(write(&state, "alice", 0, 11).await.unwrap(), 1);
        assert!(list(State(state.clone()), user("bob"))
            .await
            .unwrap()
            .0
            .is_empty());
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
        let catalogs = list(State(state.clone()), user("alice")).await.unwrap().0;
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
        assert!(list(State(state.clone()), user("alice"))
            .await
            .unwrap()
            .0
            .is_empty());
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
