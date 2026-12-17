//! One-way conversion of old sharded chunks. Storage paths in old databases
//! can be absolute or stale. Reconstruct every path from a canonical UUID.
use super::{objects, PendingChunk};
use crate::state::AppState;
use anyhow::{ensure, Context, Result};
use sqlx::{Connection, SqliteConnection};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tokio::{fs, io::AsyncReadExt};
use uuid::Uuid;

fn path(root: &Path, file: Uuid, idx: u32) -> PathBuf {
    let id = file.to_string();
    root.join("blobs")
        .join(&id[..2])
        .join(&id[2..4])
        .join(id)
        .join(format!("chunk_{idx}"))
}

// Reject symlinks anywhere below the configured blob root, including at
// the leaf. Never use recursive deletion when reclaiming an old shard.
async fn inspect(path: &Path) -> Result<Option<u64>> {
    let components: Vec<_> = path.ancestors().take(4).collect();
    for component in components.into_iter().rev() {
        let meta = match fs::symlink_metadata(component).await {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        if component == path {
            ensure!(meta.is_file(), "expected regular legacy chunk");
            return Ok(Some(meta.len()));
        }
        ensure!(meta.is_dir(), "invalid legacy shard directory");
    }
    Ok(None)
}

pub(super) async fn read(
    state: &AppState,
    file: Uuid,
    idx: u32,
    size: u64,
) -> Result<Option<Vec<u8>>> {
    let src = path(&state.settings.storage.data_dir, file, idx);
    let Some(actual) = inspect(&src).await? else {
        return Ok(None);
    };
    ensure!(actual == size, "incorrect legacy chunk length");
    match fs::read(src).await {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        result => Ok(Some(result?)),
    }
}

pub(super) async fn remove(state: &AppState, file: Uuid, idx: u32) -> Result<()> {
    let src = path(&state.settings.storage.data_dir, file, idx);
    if inspect(&src).await?.is_some() {
        match fs::remove_file(&src).await {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            result => result?,
        }
    }
    for dir in src.ancestors().skip(1).take(3) {
        match fs::remove_dir(dir).await {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => break,
            result => result?,
        }
    }
    Ok(())
}

async fn copy_verified(src: &Path, dest: &Path, size: u64) -> Result<()> {
    let mut input = fs::File::open(src).await?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .await?;
    ensure!(
        tokio::io::copy(&mut input, &mut output).await? == size,
        "legacy copy length changed"
    );
    output.sync_all().await?;
    drop(output);

    // Verify from disk, without buffering a whole chunk or decoding ciphertext.
    let mut original = fs::File::open(src).await?;
    let mut copy = fs::File::open(dest).await?;
    let mut left = vec![0u8; 65536];
    let mut right = vec![0u8; left.len()];
    let mut remaining = size;
    while remaining > 0 {
        let n = remaining.min(left.len() as u64) as usize;
        original.read_exact(&mut left[..n]).await?;
        copy.read_exact(&mut right[..n]).await?;
        ensure!(left[..n] == right[..n], "legacy copy verification failed");
        remaining -= n as u64;
    }
    Ok(())
}

fn coordinates(id: &str, index: i64, size: i64) -> Result<(Uuid, u32, usize)> {
    let file = Uuid::parse_str(id)?;
    ensure!(file.to_string() == id, "noncanonical legacy file ID");
    Ok((file, u32::try_from(index)?, usize::try_from(size)?))
}

async fn stage(root: &Path, pending: &PendingChunk) -> Result<()> {
    let src = path(root, pending.file, pending.idx);
    let expected = pending.size as u64;
    ensure!(
        inspect(&src).await? == Some(expected),
        "missing or incomplete legacy chunk"
    );
    let dest = root.join(&pending.path);
    // Published objects are immutable. A hard link avoids a second copy.
    match fs::hard_link(&src, &dest).await {
        Ok(()) => (),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => return Err(e.into()),
        Err(_) => copy_verified(&src, &dest, expected).await?,
    }
    let meta = fs::symlink_metadata(&dest).await?;
    ensure!(
        meta.is_file() && meta.len() == expected,
        "invalid migrated object"
    );
    Ok(())
}

// Recheck inside the write transaction. An upload, edit or deletion may
// have won the race while we were linking or copying the old shard.
async fn still_legacy(db: &mut SqliteConnection, pending: &PendingChunk) -> Result<bool> {
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM file_chunks WHERE file_id = ? AND idx = ? \
         AND cipher_size = ? AND object_layout IS NULL)",
    )
    .bind(pending.file.to_string())
    .bind(pending.idx)
    .bind(pending.size as i64)
    .fetch_one(&mut *db)
    .await?;
    Ok(current)
}

// Share the FULL commits and directory sync across a small batch. No
// filesystem operations run while holding SQLite's writer lock.
async fn convert_batch(
    db: &mut SqliteConnection,
    root: &Path,
    rows: &[(String, i64, i64)],
) -> Result<usize> {
    let mut reserved = Vec::with_capacity(rows.len());
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    for (id, idx, size) in rows {
        match coordinates(id, *idx, *size) {
            Ok((file, idx, size)) => {
                reserved.push(PendingChunk::reserve_legacy(&mut tx, file, idx, size).await?);
            }
            Err(error) => tracing::warn!(?error, file_id = %id, idx, "invalid legacy chunk row"),
        }
    }
    tx.commit().await?;

    let mut staged = Vec::with_capacity(reserved.len());
    for pending in reserved {
        let result = stage(root, &pending).await;
        staged.push((pending, result));
    }
    #[cfg(unix)]
    if staged.iter().any(|(_, result)| result.is_ok()) {
        fs::File::open(root.join("blobs")).await?.sync_all().await?;
    }

    publish_batch(db, staged).await
}

async fn publish_batch(
    db: &mut SqliteConnection,
    staged: Vec<(PendingChunk, Result<()>)>,
) -> Result<usize> {
    // The transaction retires either the old shard or our own reservation.
    // On interruption, startup recovery only reclaims unpublished objects.
    let mut migrated = 0;
    let mut failures = Vec::new();
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    for (pending, result) in staged {
        if still_legacy(&mut tx, &pending).await? {
            match result {
                Ok(()) => {
                    pending.publish(&mut tx).await?;
                    migrated += 1;
                    continue;
                }
                Err(error) => failures.push((pending.file, pending.idx, error)),
            }
        }
        pending.abandon(&mut tx).await?;
    }
    tx.commit().await?;
    for (file_id, idx, error) in failures {
        tracing::warn!(?error, %file_id, idx, "legacy chunk retained for next startup");
    }
    Ok(migrated)
}

pub(super) async fn migrate(state: &AppState) -> Result<()> {
    const COUNT: &str = "SELECT count(*) FROM file_chunks WHERE object_layout IS NULL";
    let total: i64 = sqlx::query_scalar(COUNT).fetch_one(&state.db).await?;
    if total == 0 {
        return Ok(());
    }
    tracing::info!(total, "starting background legacy chunk migration");
    let mut last_log = std::time::Instant::now();
    let mut migrated = 0;
    let mut scanned = 0;
    let mut cursor = (String::new(), -1_i64);
    let mut db = state.db.acquire().await?;
    // Use FULL just on this connection. Make the new mapping durable before
    // unlinking the old name even if a power loss interrupts the upgrade.
    db.close_on_drop();
    sqlx::query("PRAGMA synchronous = FULL")
        .execute(&mut *db)
        .await?;
    loop {
        let batch: Vec<(String, i64, i64)> = sqlx::query_as(
            "SELECT file_id, idx, cipher_size FROM file_chunks WHERE object_layout IS NULL \
             AND (file_id, idx) > (?, ?) ORDER BY file_id, idx LIMIT 32",
        )
        .bind(&cursor.0)
        .bind(cursor.1)
        .fetch_all(&mut *db)
        .await?;
        let Some((id, idx, _)) = batch.last() else {
            break;
        };
        migrated += convert_batch(&mut db, &state.settings.storage.data_dir, &batch).await?;
        scanned += batch.len();
        cursor = (id.clone(), *idx);
        objects::cleanup(state, None)
            .await
            .context("reclaiming migrated shards")?;
        if last_log.elapsed().as_secs() >= 15 {
            tracing::info!(scanned, migrated, total, "legacy chunk migration progress");
            last_log = std::time::Instant::now();
        }
    }
    let remaining: i64 = sqlx::query_scalar(COUNT).fetch_one(&mut *db).await?;
    if remaining == 0 {
        tracing::info!(migrated, "legacy chunk migration complete");
    } else {
        tracing::warn!(
            migrated,
            remaining,
            "legacy chunks pending retry on next startup"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::Settings, db, storage};
    use std::sync::Arc;
    use tempfile::TempDir;

    const FILE: Uuid = uuid::uuid!("abcd1234-5678-4abc-8123-123456789abc");

    async fn state() -> (AppState, TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.storage.data_dir = dir.path().join("data");
        let filename = dir
            .path()
            .join("test.db")
            .to_string_lossy()
            .replace('\\', "/");
        let pool = db::connect(&format!("sqlite://{}?mode=rwc", filename))
            .await
            .unwrap();
        db::migrate(&pool).await.unwrap();
        sqlx::query("INSERT INTO users (id, username, kdf_salt, server_salt, verifier_hash, encrypted_master_key, encrypted_master_key_nonce) VALUES ('u','u','s','s','h','k','n')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO files (id, owner_id, total_size, chunk_count, status) VALUES (?, 'u', 7, 2, 'ready')")
            .bind(FILE.to_string()).execute(&pool).await.unwrap();
        (AppState::new(Arc::new(settings), pool), dir)
    }

    async fn seed(state: &AppState, idx: u32, contents: &[u8]) -> PathBuf {
        let source = path(&state.settings.storage.data_dir, FILE, idx);
        fs::create_dir_all(source.parent().unwrap()).await.unwrap();
        fs::write(&source, contents).await.unwrap();
        // The pre-upgrade storage_path is deliberately unrelated to the
        // canonical path. It must never be used to read or delete anything.
        sqlx::query("INSERT INTO file_chunks (file_id, idx, cipher_size, storage_path) VALUES (?, ?, ?, '../other')")
            .bind(FILE.to_string()).bind(idx).bind(contents.len() as i64).execute(&state.db).await.unwrap();
        source
    }

    async fn live_names(state: &AppState) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT storage_path FROM file_chunks WHERE object_layout IS NOT NULL ORDER BY idx",
        )
        .fetch_all(&state.db)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn migration_flattens_ciphertext_and_is_idempotent() {
        let (state, _guard) = state().await;
        let root = &state.settings.storage.data_dir;
        let source = seed(&state, 0, b"first").await;
        seed(&state, 1, b"xy").await;
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            b"first"
        );
        storage::recover(&state).await.unwrap();
        assert!(!source.exists());
        assert!(!root.join("blobs/ab").exists());
        let names = live_names(&state).await;
        assert_eq!(names.len(), 2);
        for name in &names {
            assert_eq!(Path::new(name).parent(), Some(Path::new("blobs")));
            assert!(!name.contains("abcd1234-5678"));
        }
        assert_eq!(fs::read(root.join(&names[0])).await.unwrap(), b"first");
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
        storage::recover(&state).await.unwrap();
        assert_eq!(live_names(&state).await, names);
    }

    #[tokio::test]
    async fn background_migration_keeps_live_uploads_and_rechecks_stale_reads() {
        let (state, _guard) = state().await;
        let source = seed(&state, 0, b"first").await;
        storage::retire_interrupted_writes(&state).await.unwrap();

        // A reader has looked up the old path and a PUT has written its
        // objects. Neither request has finished when the worker runs.
        let snapshot = storage::mapping(&state, FILE, 0).await.unwrap();
        assert_eq!(snapshot, Some((None, 5)));
        let upload = PendingChunk::prepare(&state, FILE, 1, None, b"xy".as_slice().into())
            .await
            .unwrap();
        storage::maintain(&state).await.unwrap();
        assert!(!source.exists());
        assert_eq!(
            storage::read_mapped(&state, FILE, 0, snapshot)
                .await
                .unwrap()
                .unwrap(),
            b"first"
        );

        let mut tx = state.db.begin().await.unwrap();
        upload.publish(&mut tx).await.unwrap();
        tx.commit().await.unwrap();
        upload.finish(&state, true).await.unwrap();
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
    }

    #[tokio::test]
    async fn migration_cannot_overwrite_an_edit_or_resurrect_a_deleted_chunk() {
        let (state, _guard) = state().await;
        let root = &state.settings.storage.data_dir;
        let mut db = state.db.acquire().await.unwrap();
        let mut staged = Vec::new();
        for idx in 0..2 {
            seed(&state, idx, b"old").await;
            let pending = PendingChunk::reserve_legacy(&mut db, FILE, idx, 3)
                .await
                .unwrap();
            stage(root, &pending).await.unwrap();
            staged.push((pending, Ok(())));
        }
        // Commit a same-size replacement and a deletion before the batch publishes.
        storage::write_chunk(&state, FILE, 0, b"new").await.unwrap();
        sqlx::query("DELETE FROM file_chunks WHERE file_id = ? AND idx = 1")
            .bind(FILE.to_string())
            .execute(&mut *db)
            .await
            .unwrap();
        assert_eq!(publish_batch(&mut db, staged).await.unwrap(), 0);
        objects::cleanup(&state, None).await.unwrap();
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            b"new"
        );
        assert!(storage::read_chunk(&state, FILE, 1)
            .await
            .unwrap()
            .is_none());
        assert_eq!(std::fs::read_dir(root.join("blobs")).unwrap().count(), 1);
        let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM object_cleanup")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn restart_before_and_after_migration_commit_preserves_live_bytes() {
        let (state, _guard) = state().await;
        let root = &state.settings.storage.data_dir;
        let source_a = seed(&state, 0, b"first").await;
        let source_b = seed(&state, 1, b"xy").await;
        let mut db = state.db.acquire().await.unwrap();
        let staged = PendingChunk::reserve_legacy(&mut db, FILE, 0, 5)
            .await
            .unwrap();
        let abandoned = root.join(&staged.path);
        copy_verified(&source_a, &abandoned, 5).await.unwrap();
        convert_batch(&mut db, root, &[(FILE.to_string(), 1, 2)])
            .await
            .unwrap();
        drop(db);
        assert!(source_a.exists() && source_b.exists() && abandoned.exists());
        storage::recover(&state).await.unwrap();
        assert!(!source_a.exists() && !source_b.exists() && !abandoned.exists());
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            b"first"
        );
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
        let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM object_cleanup")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn failed_verification_retains_the_source_and_retries_only_unmigrated_rows() {
        let (state, _guard) = state().await;
        let source = seed(&state, 0, b"first").await;
        let unrelated = source.with_file_name("keep");
        fs::write(&unrelated, b"unrelated").await.unwrap();
        fs::write(&source, b"bad").await.unwrap();
        seed(&state, 1, b"xy").await;
        storage::recover(&state).await.unwrap();
        assert_eq!(fs::read(&source).await.unwrap(), b"bad");
        let names = live_names(&state).await;
        assert_eq!(names.len(), 1);
        fs::write(&source, b"first").await.unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!source.exists());
        let updated = live_names(&state).await;
        assert_eq!(updated.len(), 2);
        assert_eq!(names[0], updated[1]);
        assert_eq!(fs::read(&unrelated).await.unwrap(), b"unrelated");
    }

    #[tokio::test]
    async fn copy_fallback_refuses_to_overwrite_and_checks_lengths() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("input");
        let dest = dir.path().join("output");
        let bytes = vec![0x48; 120_001];
        fs::write(&source, &bytes).await.unwrap();
        copy_verified(&source, &dest, bytes.len() as u64)
            .await
            .unwrap();
        assert_eq!(fs::read(&dest).await.unwrap(), bytes);
        assert!(copy_verified(&source, &dest, 2).await.is_err());
        assert!(copy_verified(&source, &dir.path().join("other"), 2)
            .await
            .is_err());
        assert_eq!(fs::read(&source).await.unwrap(), bytes);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn migration_rejects_symlinked_shards_and_preserves_target() {
        let (state, guard) = state().await;
        let source = seed(&state, 0, b"first").await;
        let real = guard.path().join("real");
        let shard = state.settings.storage.data_dir.join("blobs/ab");
        fs::rename(&shard, &real).await.unwrap();
        std::os::unix::fs::symlink(&real, &shard).unwrap();
        storage::recover(&state).await.unwrap();
        assert!(live_names(&state).await.is_empty());
        assert!(storage::read_chunk(&state, FILE, 0).await.is_err());
        assert_eq!(fs::read(&source).await.unwrap(), b"first");
    }
}
