//! HTTP API routes registration.

pub mod assets;
pub mod auth;
pub mod devices;
pub mod external_libraries;
pub mod external_relay;
pub mod files;
pub mod folders;
pub mod health;
pub mod public;
pub mod shares;
mod storage_decoration;
mod tree_snapshot;

use axum::{
    routing::{get, post},
    Router,
};

use crate::state::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .merge(external_libraries::routes())
        .merge(external_relay::routes())
        .route("/api/health", get(health::health))
        .route("/api/config", get(public::public_config))
        .route("/api/auth/register", post(auth::register))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/prelogin", post(auth::prelogin))
        .route("/api/auth/refresh", post(auth::refresh))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/devices", get(devices::list))
        .route("/api/devices/:id", axum::routing::delete(devices::revoke))
        .route(
            "/api/storage-decoration",
            get(storage_decoration::get).put(storage_decoration::put),
        )
        .route("/api/files", get(files::list).post(files::create))
        .route("/api/files/delete-selection", post(folders::delete_selection))
        .route(
            "/api/files/:id/manifest",
            get(files::get_manifest).put(files::put_manifest),
        )
        .route(
            "/api/files/:id/chunks/:idx",
            get(files::get_chunk).put(files::put_chunk),
        )
        .route("/api/files/:id/chunks", get(files::list_chunks))
        .route("/api/files/:id/finalize", post(files::finalize))
        .route(
            "/api/files/:id/content",
            axum::routing::put(files::replace_content),
        )
        .route(
            "/api/files/:id",
            axum::routing::patch(files::patch_move).delete(files::delete),
        )
        .route(
            "/api/folders",
            get(folders::list).post(folders::create),
        )
        .route(
            "/api/folders/:id",
            axum::routing::patch(folders::patch).delete(folders::delete),
        )
        .route("/api/shares", get(shares::list).post(shares::create))
        .route("/api/shares/:id", get(shares::get).delete(shares::revoke))
        .route("/api/shares/:id/purge", axum::routing::delete(shares::purge))
        .route("/api/shares/:id/verify", post(shares::verify))
        .route("/api/shares/:id/chunks/:idx", get(shares::get_chunk))
}
