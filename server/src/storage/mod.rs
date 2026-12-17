//! Immutable objects live directly under `<data_dir>/blobs/`. Logical folders
//! are encrypted metadata. Only startup migration reads the old shard tree.

pub mod decoration;
mod legacy;
mod objects;
pub use objects::PendingChunk;

use anyhow::Result;
use uuid::Uuid;

use crate::state::AppState;

pub async fn recover(state: &AppState) -> Result<()> {
    // No pending HTTP request is writing when recovery runs.
    objects::recover(state).await?;
    legacy::migrate(state).await?;
    objects::recover(state).await
}

pub async fn read_chunk(state: &AppState, file: Uuid, idx: u32) -> Result<Option<Vec<u8>>> {
    let row: Option<(Option<String>, i64)> = sqlx::query_as(
        "SELECT object_layout, cipher_size FROM file_chunks WHERE file_id = ? AND idx = ?",
    )
    .bind(file.to_string())
    .bind(idx)
    .fetch_optional(&state.db)
    .await?;
    match row {
        None => Ok(None),
        Some((Some(layout), size)) => {
            objects::read(state, file, idx, &layout, usize::try_from(size)?).await
        }
        // A read-only mount may prevent migration. Never write to this path.
        Some((None, size)) => legacy::read(state, file, idx, u64::try_from(size)?).await,
    }
}

pub async fn delete_file_chunks(state: &AppState, file: Uuid) -> Result<()> {
    objects::cleanup(state, Some(file)).await
}

#[cfg(test)]
pub async fn write_chunk(state: &AppState, file: Uuid, idx: u32, bytes: &[u8]) -> Result<()> {
    let staged = PendingChunk::prepare(state, file, idx, None, bytes.to_vec().into()).await?;
    let mut tx = state.db.begin().await?;
    staged.publish(&mut tx).await?;
    tx.commit().await?;
    staged.finish(state, true).await
}
