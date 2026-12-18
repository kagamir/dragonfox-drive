//! Older shards have no object map. Keep them in place and reconstruct
//! each path from a canonical UUID, ignoring absolute or stale storage_path.
use crate::state::AppState;
use anyhow::{ensure, Result};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tokio::fs;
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
    // The top-level directory is a shared hash bucket. A concurrent
    // upload can be about to publish a new generation there.
    for dir in src.ancestors().skip(1).take(2) {
        match fs::remove_dir(dir).await {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => break,
            result => result?,
        }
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

    #[tokio::test]
    async fn recovery_keeps_shards_in_place_and_reclaims_them_on_edit_and_delete() {
        let (state, _guard) = state().await;
        let first = seed(&state, 0, b"first").await;
        let second = seed(&state, 1, b"xy").await;
        let snapshot = storage::mapping(&state, FILE, 0).await.unwrap();
        assert_eq!(snapshot, Some((None, 5)));
        storage::recover(&state).await.unwrap();
        assert!(first.exists() && second.exists());
        assert_eq!(storage::mapping(&state, FILE, 0).await.unwrap(), snapshot);
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            b"first"
        );
        storage::write_chunk(&state, FILE, 0, b"fresh")
            .await
            .unwrap();
        assert!(!first.exists() && second.exists());
        assert_eq!(
            storage::read_mapped(&state, FILE, 0, snapshot)
                .await
                .unwrap()
                .unwrap(),
            b"fresh"
        );
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
        sqlx::query("DELETE FROM files WHERE id = ?")
            .bind(FILE.to_string())
            .execute(&state.db)
            .await
            .unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!second.exists());
        assert!(state.settings.storage.data_dir.join("blobs/ab").is_dir());
        assert!(storage::read_chunk(&state, FILE, 0)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn incomplete_shard_rejected_and_unrelated_file_preserved() {
        let (state, _guard) = state().await;
        let source = seed(&state, 0, b"first").await;
        let unrelated = source.with_file_name("keep");
        fs::write(&unrelated, b"unrelated").await.unwrap();
        fs::write(&source, b"bad").await.unwrap();
        storage::recover(&state).await.unwrap();
        assert!(storage::read_chunk(&state, FILE, 0).await.is_err());
        assert_eq!(fs::read(&source).await.unwrap(), b"bad");
        sqlx::query("DELETE FROM files WHERE id = ?")
            .bind(FILE.to_string())
            .execute(&state.db)
            .await
            .unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&unrelated).await.unwrap(), b"unrelated");
    }

    // Recreate the previous release's flat object name and map without
    // invoking the current path or serialization code.
    async fn old_flat(
        state: &AppState,
        idx: u32,
        policy: serde_json::Value,
        parts: &[Vec<u8>],
    ) -> (PathBuf, String) {
        use sha2::{Digest, Sha256};
        let generation = Uuid::new_v4();
        let hash = Sha256::new()
            .chain_update(FILE.as_bytes())
            .chain_update(idx.to_be_bytes())
            .chain_update(generation.as_bytes());
        let root = state.settings.storage.data_dir.join("blobs");
        fs::create_dir_all(&root).await.unwrap();
        let suffix = if policy["carrier"] == "png" {
            ".png"
        } else {
            ""
        };
        let path = |part: usize| {
            let digest = hash
                .clone()
                .chain_update((part as u64).to_be_bytes())
                .finalize();
            root.join(format!("{}{}", hex::encode(digest), suffix))
        };
        for (i, data) in parts.iter().enumerate() {
            fs::write(path(i), data).await.unwrap();
        }
        let layout = serde_json::json!({
            "version": 1, "generation": generation, "sizes": parts.iter().map(Vec::len).collect::<Vec<_>>(),
            "policy": policy
        });
        (path(0), layout.to_string())
    }

    #[tokio::test]
    async fn recovery_handles_interrupted_old_migration_before_and_after_commit() {
        let (state, _guard) = state().await;
        let first = seed(&state, 0, b"first").await;
        let second = seed(&state, 1, b"xy").await;
        let raw =
            serde_json::json!({"shape": false, "meanKiB": 1024, "stdKiB": 256, "carrier": "raw"});
        let (unpublished, pending) = old_flat(&state, 0, raw.clone(), &[b"first".to_vec()]).await;
        sqlx::query(
            "INSERT INTO object_cleanup(file_id, idx, layout, staging) VALUES (?, 0, ?, 1)",
        )
        .bind(FILE.to_string())
        .bind(pending)
        .execute(&state.db)
        .await
        .unwrap();
        let (live, committed) = old_flat(&state, 1, raw, &[b"xy".to_vec()]).await;
        sqlx::query("UPDATE file_chunks SET object_layout = ? WHERE file_id = ? AND idx = 1")
            .bind(committed)
            .bind(FILE.to_string())
            .execute(&state.db)
            .await
            .unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!unpublished.exists() && !second.exists());
        assert!(first.exists() && live.exists());
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            b"first"
        );
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
        storage::write_chunk(&state, FILE, 1, b"ab").await.unwrap();
        assert!(!live.exists());
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"ab"
        );
        let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM object_cleanup")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn dense_v1_png_and_new_bucketed_chunks_can_coexist() {
        let (state, _guard) = state().await;
        let media = serde_json::json!({"shape": true, "meanKiB": 64, "stdKiB": 0, "carrier": "png", "dense": true});
        let policy: storage::decoration::Policy = serde_json::from_value(media.clone()).unwrap();
        let contents = vec![0x3A; 100_000];
        let parts = policy.encode(&contents).unwrap();
        assert_eq!(parts.len(), 2);
        let (old, layout) = old_flat(&state, 0, media, &parts).await;
        sqlx::query("INSERT INTO file_chunks (file_id, idx, cipher_size, storage_path, object_layout) VALUES (?, 0, ?, '../other', ?)")
            .bind(FILE.to_string()).bind(contents.len() as i64).bind(layout).execute(&state.db).await.unwrap();
        storage::write_chunk(&state, FILE, 1, b"xy").await.unwrap();
        storage::recover(&state).await.unwrap();
        assert_eq!(
            storage::read_chunk(&state, FILE, 0).await.unwrap().unwrap(),
            contents
        );
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
        sqlx::query("DELETE FROM file_chunks WHERE file_id = ? AND idx = 0")
            .bind(FILE.to_string())
            .execute(&state.db)
            .await
            .unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!old.exists());
        assert!(std::fs::read_dir(old.parent().unwrap())
            .unwrap()
            .all(|entry| entry.unwrap().path().is_dir()));
        assert_eq!(
            storage::read_chunk(&state, FILE, 1).await.unwrap().unwrap(),
            b"xy"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinked_hash_bucket_cannot_redirect_read_or_cleanup() {
        let (state, guard) = state().await;
        storage::write_chunk(&state, FILE, 0, b"first")
            .await
            .unwrap();
        let relative: String =
            sqlx::query_scalar("SELECT storage_path FROM file_chunks WHERE file_id = ?")
                .bind(FILE.to_string())
                .fetch_one(&state.db)
                .await
                .unwrap();
        let object = state.settings.storage.data_dir.join(relative);
        let bucket = object.parent().unwrap();
        let real = guard.path().join("real");
        fs::rename(bucket, &real).await.unwrap();
        std::os::unix::fs::symlink(&real, bucket).unwrap();
        assert!(storage::read_chunk(&state, FILE, 0).await.is_err());
        sqlx::query("DELETE FROM files WHERE id = ?")
            .bind(FILE.to_string())
            .execute(&state.db)
            .await
            .unwrap();
        assert!(storage::recover(&state).await.is_err());
        assert_eq!(fs::read(&object).await.unwrap(), b"first");
        fs::remove_file(bucket).await.unwrap();
        fs::rename(real, bucket).await.unwrap();
        storage::recover(&state).await.unwrap();
        assert!(!object.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_and_deletes_reject_symlinked_shards() {
        let (state, guard) = state().await;
        let source = seed(&state, 0, b"first").await;
        let real = guard.path().join("real");
        let shard = state.settings.storage.data_dir.join("blobs/ab");
        fs::rename(&shard, &real).await.unwrap();
        std::os::unix::fs::symlink(&real, &shard).unwrap();
        storage::recover(&state).await.unwrap();
        assert!(remove(&state, FILE, 0).await.is_err());
        assert!(storage::read_chunk(&state, FILE, 0).await.is_err());
        assert_eq!(fs::read(&source).await.unwrap(), b"first");
    }
}
