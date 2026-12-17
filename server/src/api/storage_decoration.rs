//! Account-level defaults for new local files. Only ciphertext is transformed.
use axum::{extract::State, Json};

use crate::{
    auth::AuthUser,
    error::{ApiError, ApiResult},
    state::AppState,
    storage::decoration::Policy,
};

pub async fn get(State(state): State<AppState>, user: AuthUser) -> ApiResult<Json<Policy>> {
    let stored: Option<String> =
        sqlx::query_scalar("SELECT storage_decoration FROM users WHERE id = ?")
            .bind(&user.user_id)
            .fetch_one(&state.db)
            .await?;
    let policy = stored
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(anyhow::Error::from)?
        .unwrap_or_default();
    Ok(Json(policy))
}

pub async fn put(
    State(state): State<AppState>,
    user: AuthUser,
    Json(policy): Json<Policy>,
) -> ApiResult<Json<Policy>> {
    policy
        .validate()
        .map_err(|e| ApiError::BadRequest(e.to_string()))?;
    let saved = sqlx::query("UPDATE users SET storage_decoration = ? WHERE id = ?")
        .bind(serde_json::to_string(&policy).map_err(anyhow::Error::from)?)
        .bind(&user.user_id)
        .execute(&state.db)
        .await?;
    if saved.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    Ok(Json(policy))
}
