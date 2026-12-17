//! Immutable objects live directly under `<data_dir>/blobs/`. Logical folders
//! are encrypted metadata. Reads also support shards awaiting migration.

pub mod decoration;
mod legacy;
mod objects;
pub use objects::{retire_interrupted_writes, PendingChunk};

use anyhow::Result;
use uuid::Uuid;

use crate::state::AppState;

/// This work can overlap requests. Never reset staging flags here.
pub async fn maintain(state: &AppState) -> Result<()> {
    objects::cleanup(state, None).await?;
    legacy::migrate(state).await
}

#[cfg(test)]
pub async fn recover(state: &AppState) -> Result<()> {
    retire_interrupted_writes(state).await?;
    maintain(state).await
}

async fn mapping(state: &AppState, file: Uuid, idx: u32) -> Result<Option<(Option<String>, i64)>> {
    Ok(sqlx::query_as(
        "SELECT object_layout, cipher_size FROM file_chunks WHERE file_id = ? AND idx = ?",
    )
    .bind(file.to_string())
    .bind(idx)
    .fetch_optional(&state.db)
    .await?)
}

pub async fn read_chunk(state: &AppState, file: Uuid, idx: u32) -> Result<Option<Vec<u8>>> {
    let row = mapping(state, file, idx).await?;
    read_mapped(state, file, idx, row).await
}

async fn read_mapped(
    state: &AppState,
    file: Uuid,
    idx: u32,
    mut row: Option<(Option<String>, i64)>,
) -> Result<Option<Vec<u8>>> {
    if let Some((None, size)) = row {
        if let Some(bytes) = legacy::read(state, file, idx, u64::try_from(size)?).await? {
            return Ok(Some(bytes));
        }
        // Migration can commit and unlink the shard between lookup and open.
        // Recheck once. A deleted row or a genuinely missing shard stays absent.
        row = mapping(state, file, idx).await?;
    }
    let Some((Some(layout), size)) = row else {
        return Ok(None);
    };
    objects::read(state, file, idx, &layout, usize::try_from(size)?).await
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
