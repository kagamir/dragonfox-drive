//! Storage generations for an encrypted chunk. Write immutable objects first,
//! then publish their ordered map in the same transaction as the chunk row.
//! Unreferenced maps remain in object_cleanup until every piece is gone.
use super::{decoration::Policy, legacy};
use crate::state::AppState;
use anyhow::{ensure, Result};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::{
    collections::HashSet,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Semaphore,
};
use uuid::Uuid;

// Bound CPU work and the number of expanded chunks held in memory.
static SLOTS: Semaphore = Semaphore::const_new(4);

#[derive(Serialize, Deserialize)]
struct Layout {
    version: u8,
    generation: Uuid,
    policy: Policy,
    sizes: Vec<usize>,
}

impl Layout {
    fn parse(json: &str) -> Result<Self> {
        let mut layout: Self = serde_json::from_str(json)?;
        // All v1 generations, including interrupted writes still in the
        // cleanup queue, predate the placement option and are always flat.
        match layout.version {
            1 => layout.policy.flat = true,
            2 => (),
            _ => anyhow::bail!("unsupported storage layout"),
        }
        Ok(layout)
    }

    // Never interpret database text as a path. Bind opaque names to the
    // canonical file and chunk too, so copying a map cannot alias a sibling.
    fn path(&self, root: &Path, file: Uuid, idx: u32, part: usize) -> PathBuf {
        let digest = Sha256::new()
            .chain_update(file.as_bytes())
            .chain_update(idx.to_be_bytes())
            .chain_update(self.generation.as_bytes())
            .chain_update((part as u64).to_be_bytes())
            .finalize();
        let name = hex::encode(digest);
        let mut dir = root.join("blobs");
        if !self.policy.flat {
            dir.push(&name[..2]);
        }
        dir.join(format!("{}{}", name, self.policy.extension()))
    }

    // The first-level bucket is also shared with pre-decoration shards.
    // Reject symlinks below the blob root before opening or unlinking files.
    async fn check_bucket(&self, path: &Path) -> Result<()> {
        if !self.policy.flat {
            let dir = path.parent().expect("object path has a parent");
            match tokio::fs::symlink_metadata(dir).await {
                Ok(meta) => ensure!(meta.is_dir(), "invalid object bucket"),
                Err(e) if e.kind() == ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    async fn write(&self, root: &Path, file: Uuid, idx: u32, parts: Vec<Vec<u8>>) -> Result<()> {
        let dir = root.join("blobs");
        tokio::fs::create_dir_all(&dir).await?;
        let mut buckets = HashSet::new();
        for (i, bytes) in parts.into_iter().enumerate() {
            let path = self.path(root, file, idx, i);
            let parent = path.parent().expect("object path has a parent");
            if !self.policy.flat && buckets.insert(parent.to_owned()) {
                match tokio::fs::create_dir(parent).await {
                    Ok(()) => (),
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                        self.check_bucket(&path).await?
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            let mut object = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .await?;
            object.write_all(&bytes).await?;
            object.sync_all().await?;
        }
        #[cfg(unix)]
        for directory in buckets.into_iter().chain([dir]) {
            tokio::fs::File::open(directory).await?.sync_all().await?;
        }
        Ok(())
    }
}

pub struct PendingChunk {
    file: Uuid,
    idx: u32,
    size: usize,
    path: PathBuf,
    layout: String,
}

impl PendingChunk {
    pub async fn prepare(
        state: &AppState,
        file: Uuid,
        idx: u32,
        stored: Option<&str>,
        bytes: Bytes,
    ) -> Result<Self> {
        let root = &state.settings.storage.data_dir;
        let policy: Policy = stored
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();
        let size = bytes.len();
        let _permit = SLOTS.acquire().await?;
        let (layout, parts) = tokio::task::spawn_blocking(move || -> Result<_> {
            let parts = policy.encode(&bytes)?;
            let layout = Layout {
                version: 2,
                generation: Uuid::new_v4(),
                policy,
                sizes: parts.iter().map(Vec::len).collect(),
            };
            Ok((layout, parts))
        })
        .await??;
        let pending =
            Self::reserve(&mut *state.db.acquire().await?, file, idx, size, &layout).await?;
        if let Err(error) = layout.write(root, file, idx, parts).await {
            pending.finish(state, false).await?;
            return Err(error);
        }
        Ok(pending)
    }

    async fn reserve(
        db: &mut SqliteConnection,
        file: Uuid,
        idx: u32,
        size: usize,
        layout: &Layout,
    ) -> Result<Self> {
        let json = serde_json::to_string(layout)?;
        sqlx::query(
            "INSERT INTO object_cleanup(file_id, idx, layout, staging) VALUES (?, ?, ?, 1)",
        )
        .bind(file.to_string())
        .bind(idx)
        .bind(&json)
        .execute(db)
        .await?;
        Ok(Self {
            file,
            idx,
            size,
            path: layout.path(Path::new(""), file, idx, 0),
            layout: json,
        })
    }

    pub async fn publish(&self, tx: &mut SqliteConnection) -> Result<()> {
        let row = sqlx::query(
            "DELETE FROM object_cleanup WHERE file_id = ? AND idx = ? AND layout = ? AND staging = 1",
        ).bind(self.file.to_string()).bind(self.idx).bind(&self.layout).execute(&mut *tx).await?;
        ensure!(row.rows_affected() == 1, "missing staging record");
        sqlx::query(
            "INSERT INTO file_chunks (file_id, idx, cipher_size, storage_path, object_layout) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(file_id, idx) DO UPDATE SET \
                cipher_size = excluded.cipher_size, storage_path = excluded.storage_path, \
                object_layout = excluded.object_layout",
        )
        .bind(self.file.to_string())
        .bind(self.idx)
        .bind(self.size as i64)
        .bind(self.path.to_string_lossy().to_string())
        .bind(&self.layout)
        .execute(tx)
        .await?;
        Ok(())
    }

    // An ambiguous commit may have published this generation and removed
    // its staging row. Never directly unlink the proposed map.
    async fn abandon(&self, db: &mut SqliteConnection) -> Result<()> {
        sqlx::query(
            "UPDATE object_cleanup SET staging = 0 WHERE file_id = ? AND idx = ? AND layout = ?",
        )
        .bind(self.file.to_string())
        .bind(self.idx)
        .bind(&self.layout)
        .execute(db)
        .await?;
        Ok(())
    }

    pub async fn finish(self, state: &AppState, committed: bool) -> Result<()> {
        if !committed {
            self.abandon(&mut *state.db.acquire().await?).await?;
        }
        if let Err(error) = cleanup(state, Some(self.file)).await {
            tracing::warn!(?error, "deferring retired storage object cleanup");
        }
        Ok(())
    }
}

pub(super) async fn read(
    state: &AppState,
    file: Uuid,
    idx: u32,
    json: &str,
    size: usize,
) -> Result<Option<Vec<u8>>> {
    let layout = Layout::parse(json)?;
    let _permit = SLOTS.acquire().await?;
    // Full media objects use two pixel bytes per ciphertext byte plus
    // headers. Only the last piece can have up to 4 MiB of padding.
    let mut remaining = size.saturating_mul(3).saturating_add(4 * 1024 * 1024);
    let mut parts = Vec::new();
    for (i, &len) in layout.sizes.iter().enumerate() {
        ensure!(len <= remaining, "invalid storage map");
        remaining -= len;
        let path = layout.path(&state.settings.storage.data_dir, file, idx, i);
        layout.check_bucket(&path).await?;
        match tokio::fs::symlink_metadata(&path).await {
            Ok(meta) => ensure!(meta.is_file(), "invalid storage object"),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let object = match tokio::fs::File::open(path).await {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        let mut part = Vec::new();
        object
            .take((len as u64).saturating_add(1))
            .read_to_end(&mut part)
            .await?;
        ensure!(part.len() == len, "incorrect storage object length");
        parts.push(part);
    }
    let bytes = tokio::task::spawn_blocking(move || layout.policy.decode(&parts, size)).await??;
    Ok(Some(bytes))
}

/// Called before serving requests. No pending upload can still be writing.
pub async fn retire_interrupted_writes(state: &AppState) -> Result<()> {
    sqlx::query("UPDATE object_cleanup SET staging = 0 WHERE staging = 1")
        .execute(&state.db)
        .await?;
    Ok(())
}

pub(super) async fn cleanup(state: &AppState, file: Option<Uuid>) -> Result<()> {
    loop {
        let mut query = sqlx::QueryBuilder::new(
            "SELECT file_id, idx, layout FROM object_cleanup WHERE staging = 0",
        );
        if let Some(id) = file {
            query.push(" AND file_id = ").push_bind(id.to_string());
        }
        let rows: Vec<(String, u32, String)> = query
            .push(" LIMIT 128")
            .build_query_as()
            .fetch_all(&state.db)
            .await?;
        if rows.is_empty() {
            break;
        }
        for (id, idx, json) in rows {
            let file = Uuid::parse_str(&id)?;
            ensure!(file.to_string() == id, "noncanonical cleanup ID");
            if json.is_empty() {
                legacy::remove(state, file, idx).await?;
            } else {
                let layout = Layout::parse(&json)?;
                for i in 0..layout.sizes.len() {
                    let path = layout.path(&state.settings.storage.data_dir, file, idx, i);
                    layout.check_bucket(&path).await?;
                    match tokio::fs::remove_file(path).await {
                        Ok(()) => (),
                        Err(error) if error.kind() == ErrorKind::NotFound => (),
                        Err(error) => return Err(error.into()),
                    }
                }
            }
            sqlx::query("DELETE FROM object_cleanup WHERE file_id = ? AND idx = ? AND layout = ?")
                .bind(id)
                .bind(idx)
                .bind(json)
                .execute(&state.db)
                .await?;
        }
    }
    Ok(())
}
