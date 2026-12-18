import { defineStore } from "pinia";
import { computed, nextTick, reactive, ref, shallowRef, watch } from "vue";

import { filesApi } from "@/api/files";
import { refreshAuthToken, ApiError, trackSession } from "@/api/client";
import type { FileMeta } from "@/api/types";
import { cryptoApi, ensureCryptoReady } from "@/workers/crypto";
import { useAuthStore } from "./auth";
import { useFoldersStore } from "./folders";
import { useMountsStore } from "./mounts";
import { isMounted } from "@/util/mountId";
import { FILE_CHUNK_SIZE, chunkCount, newContentId, manifestCreatedAt, serializeManifest, toBase64, fromBase64, toHex, type Manifest } from "@/crypto/file";
import { kindOf, canPreview, PREVIEW_CAPS, type FileKind } from "@/crypto/preview";
import { displayMime, mediaKind } from "@/util/media";
import { moveReader, verifyMoveTarget, type MoveSource } from "@/crypto/move";

export interface UploadSession {
  fileId: string;
  file: File;
  phase: "uploading" | "finalizing" | "done" | "error";
  progress: number; // 0..1
  abort: AbortController;
}

export interface DownloadSession {
  fileId: string;
  name: string;
  progress: number; // 0..1
  phase: "downloading" | "done" | "error";
  abort: AbortController;
}

async function delay(ms: number, signal?: AbortSignal) {
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Run `fn` over `items` with at most `limit` concurrent invocations. */
async function asyncPool<T>(
  limit: number,
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const executing = new Set<Promise<void>>();
  for (const item of items) {
    const p = (async () => fn(item))().finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= limit) {
      try {
        await Promise.race(executing);
      } catch (e) {
        // A task failed. Settle the rest so their rejections are consumed
        // (not reported as unhandled) before propagating the first failure.
        await Promise.allSettled(executing);
        throw e;
      }
    }
  }
  await Promise.all(executing);
}

export const useFilesStore = defineStore("files", () => {
  const files = ref<FileMeta[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const uploading = ref(false);
  const uploadProgress = ref(0);
  const downloading = ref(false);
  const displayNames = ref<Record<string, string>>({});
  const displayMimes = ref<Record<string, string>>({});
  const displayCreatedAt = ref<Record<string, number>>({});
  const displayCapturedAt = ref<Record<string, number>>({});
  let refreshId = 0;
  const fileParents = ref<Record<string, string | null>>({});
  const unplacedFileCount = ref(0);
  const auth = useAuthStore();
  const mounts = useMountsStore();
  const allNames = computed(() => mounts.listing.files.size
    ? { ...displayNames.value, ...mounts.listing.names } : displayNames.value);
  const allMimes = computed(() => mounts.listing.files.size
    ? { ...displayMimes.value, ...mounts.listing.mimes } : displayMimes.value);
  const allCaptures = computed(() => mounts.listing.files.size
    ? { ...displayCapturedAt.value, ...mounts.listing.captures } : displayCapturedAt.value);
  watch(() => auth.masterKey, () => {
    ++refreshId;
    files.value = [];
    fileParents.value = {};
    displayNames.value = {};
    displayMimes.value = {};
    displayCreatedAt.value = {};
    displayCapturedAt.value = {};
    unplacedFileCount.value = 0;
    loading.value = false;
    error.value = null;
  }, { flush: "sync" });

  const activeUploads = ref<UploadSession[]>([]);
  const activeDownloads = ref<DownloadSession[]>([]);
  const preview = shallowRef<{
    meta: FileMeta;
    url: string;
    kind: FileKind;
    previewBlob?: Blob;
    name: string;
    player?: { fileKey: Uint8Array; ivBase: Uint8Array; contentId: string; chunkSize: number; totalSize: number; fetchChunk: (idx: number) => Promise<Uint8Array> } | null;
  } | null>(null);

  const previewError = ref("");
  const previewRequest = shallowRef<AbortController | null>(null);
  const previewLoading = computed(() => previewRequest.value !== null);

  function masterKey(): Uint8Array {
    const key = auth.masterKey;
    if (!key) throw new Error("not unlocked — master key missing");
    return key;
  }

  /** Resolve the key that wraps a file's file_key: the parent folder's
   *  folder_key, or master_key when the file lives at root. */
  function wrapKeyForFile(parentId: string | null): Uint8Array {
    const mk = masterKey();
    if (parentId === null) return mk;
    const foldersStore = useFoldersStore();
    const fk = foldersStore.folderKeyOf(parentId);
    if (!fk) throw new Error("parent folder key not available");
    return fk;
  }

  /** Unwrap a file's file_key and decrypt its manifest. Folder-aware: the
   *  wrap key is the parent folder's folder_key (or master_key at root).
   *  Returns both the file_key (for chunk decrypt / openVideo) and manifest. */
  async function unlockFile(meta: {
    id: string;
    encrypted_file_key: string | null;
    encrypted_file_key_nonce: string | null;
    encrypted_manifest: string | null;
    encrypted_manifest_nonce: string | null;
  }, parentId = fileParents.value[meta.id] ?? null): Promise<{ fileKey: Uint8Array; manifest: Manifest }> {
    if (
      !meta.encrypted_file_key ||
      !meta.encrypted_file_key_nonce ||
      !meta.encrypted_manifest ||
      !meta.encrypted_manifest_nonce
    ) {
      throw new Error("file not fully uploaded");
    }
    const fileKey = await cryptoApi.unwrap(
      {
        ciphertext: fromBase64(meta.encrypted_file_key),
        iv: fromBase64(meta.encrypted_file_key_nonce),
      },
      wrapKeyForFile(parentId),
    );
    const manifest = await cryptoApi.decryptManifestWithKey(
      fileKey,
      meta.encrypted_manifest,
      meta.encrypted_manifest_nonce,
    );
    return { fileKey, manifest };
  }

  async function resolveParent(file: FileMeta, previous?: FileMeta): Promise<string | null> {
    const { encrypted_parent_id: parent, encrypted_parent_id_nonce: nonce } = file;
    // Older root records can omit both fields.
    if (parent == null && nonce == null) return null;
    if (!parent || !nonce) throw new Error("incomplete encrypted parent");
    const cached = fileParents.value[file.id];
    if (cached !== undefined && previous?.encrypted_parent_id === parent && previous.encrypted_parent_id_nonce === nonce) {
      return cached;
    }
    return cryptoApi.decryptParentId(masterKey(), fromBase64(parent), fromBase64(nonce));
  }

  async function refresh(): Promise<string | undefined> {
    loading.value = true;
    error.value = null;
    const id = ++refreshId;
    const baseline = files.value;
    try {
      const { files: rows, snapshot } = await filesApi.list();
      if (id !== refreshId) return;

      // Build the next listing off-screen. Publishing rows before their parent
      // and name are known makes every nested file briefly look like a root file.
      const previous = new Map(baseline.map((f) => [f.id, f]));
      const parents: Record<string, string | null> = {};
      const names: Record<string, string> = {};
      const mimes: Record<string, string> = {};
      const dates: Record<string, number> = {};
      const captures: Record<string, number> = {};
      let unplaced = 0;
      await asyncPool(4, rows, async (file) => {
        if (id !== refreshId) return;
        const old = previous.get(file.id);
        let parent: string | null;
        try {
          parent = await resolveParent(file, old);
        } catch {
          unplaced++;
          return;
        }
        parents[file.id] = parent;
        if (id !== refreshId || file.status !== "ready") return;
        const cachedName = displayNames.value[file.id];
        if (
          cachedName !== undefined && old &&
          old.encrypted_manifest === file.encrypted_manifest &&
          old.encrypted_manifest_nonce === file.encrypted_manifest_nonce
        ) {
          names[file.id] = cachedName;
          mimes[file.id] = displayMimes.value[file.id] ?? "";
          const cachedDate = displayCreatedAt.value[file.id];
          if (cachedDate !== undefined) dates[file.id] = cachedDate;
          const cachedCapture = displayCapturedAt.value[file.id];
          if (cachedCapture !== undefined) captures[file.id] = cachedCapture;
          return;
        }
        try {
          const { manifest } = await unlockFile(file, parent);
          names[file.id] = manifest.name;
          mimes[file.id] = manifest.mime || "";
          const created = Date.parse(manifest.created_at);
          if (Number.isFinite(created)) dates[file.id] = created;
          if (manifest.captured_at) {
            const captured = Date.parse(manifest.captured_at);
            if (Number.isFinite(captured)) captures[file.id] = captured;
          }
        } catch {
          // A file with an unreadable manifest remains accessible by ID in its own folder.
        }
      });

      if (id !== refreshId) return;
      // A local move, rename or save completed while the server list was in flight.
      if (files.value !== baseline) return refresh();
      fileParents.value = parents;
      displayNames.value = names;
      displayMimes.value = mimes;
      displayCreatedAt.value = dates;
      displayCapturedAt.value = captures;
      unplacedFileCount.value = unplaced;
      files.value = rows;
      return snapshot;
    } catch (e) {
      if (id === refreshId) error.value = (e as Error).message;
    } finally {
      if (id === refreshId) loading.value = false;
    }
  }

  function filesWithParent(parentId: string | null): FileMeta[] {
    if (parentId && isMounted(parentId)) return mounts.listing.children.get(parentId) ?? [];
    return files.value.filter((file) => fileParents.value[file.id] === parentId);
  }

  // Local uploads and moves use the same wrapping scheme. Only public row
  // fields leave the client. Source names and timestamps stay in the manifest.
  async function prepareLocalUpload(file: File | MoveSource, parentId: string | null) {
    await ensureCryptoReady();
    const { fileKey, ivBase } = await cryptoApi.newFileKeyMaterial();
    const wrapped = await cryptoApi.wrap(fileKey, wrapKeyForFile(parentId));
    const parentEnc = await cryptoApi.encryptParentId(masterKey(), parentId);
    const metadata = "manifest" in file ? file.manifest : {
      name: file.name, mime: file.type || "application/octet-stream", size: file.size,
      created_at: manifestCreatedAt(file.lastModified),
      captured_at: mediaKind(file.type, file.name) === "image" ? await cryptoApi.readCaptureTime(file) : undefined,
    };
    const manifest: Manifest = {
      ...metadata, version: 1, chunk_size: FILE_CHUNK_SIZE,
      iv_base: toBase64(ivBase), content_id: newContentId(),
    };
    const em = await cryptoApi.seal(fileKey, serializeManifest(manifest));
    const sealed = { encrypted_manifest: toBase64(em.ciphertext), encrypted_manifest_nonce: toBase64(em.iv) };
    const body = {
      total_size: manifest.size,
      chunk_count: chunkCount(manifest.size),
      encrypted_file_key: toBase64(wrapped.ciphertext),
      encrypted_file_key_nonce: toBase64(wrapped.iv),
      ...(parentEnc && {
        encrypted_parent_id: toBase64(parentEnc.ciphertext),
        encrypted_parent_id_nonce: toBase64(parentEnc.iv),
      }),
    };
    return { fileKey, ivBase, body, manifest, sealed };
  }

  async function sendChunk(id: string, index: number, cipher: Uint8Array, sameSession: () => boolean, signal?: AbortSignal) {
    let attempt = 0;
    let refreshed = false;
    while (!signal?.aborted) {
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
      try {
        await filesApi.putChunk(id, index, cipher, undefined, signal);
        return;
      } catch (e) {
        if (signal?.aborted) return;
        if (!sameSession()) throw e;
        if (!refreshed && e instanceof ApiError && e.status === 401) {
          refreshed = true;
          if (await refreshAuthToken()) continue;
        }
        if (++attempt > 3) throw e;
        await delay(500 * 2 ** attempt, signal);
      }
    }
  }

  async function upload(file: File, parentId = useFoldersStore().currentFolderId): Promise<string> {
    uploading.value = true;
    uploadProgress.value = 0;
    error.value = null;
    let session: UploadSession | null = null;
    let id = "";
    try {
      if (parentId && isMounted(parentId)) {
        const transfer = reactive<UploadSession>({
          fileId: "mount:upload:" + crypto.randomUUID(), file, phase: "uploading",
          progress: 0, abort: new AbortController(),
        });
        session = transfer;
        activeUploads.value.push(transfer);
        id = await mounts.upload(parentId, file, transfer.abort.signal, ratio => {
          transfer.progress = uploadProgress.value = ratio;
          if (ratio === 1) transfer.phase = "finalizing";
        });
        transfer.phase = "done";
        return id;
      }
      const sameSession = trackSession();
      const { fileKey, ivBase, manifest, body, sealed } = await prepareLocalUpload(file, parentId);
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
      const { total_size: total, chunk_count: n } = body;
      ({ id } = await filesApi.create(body));
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
      fileParents.value[id] = parentId;
      await filesApi.putManifest(id, sealed);
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");

      const done = new Set<number>();
      session = reactive<UploadSession>({
        fileId: id, file, phase: "uploading", progress: 0,
        abort: new AbortController(),
      });
      activeUploads.value.push(session);

      const info = await filesApi.getChunks(id);
      for (const idx of info.indices) done.add(idx);
      session.progress = done.size / n;

      const missing: number[] = [];
      for (let i = 0; i < n; i++) if (!done.has(i)) missing.push(i);

      await asyncPool(3, missing, async (i) => {
        if (session!.abort.signal.aborted) return;
        const start = i * FILE_CHUNK_SIZE;
        const slice = file.slice(start, Math.min(start + FILE_CHUNK_SIZE, total));
        const plaintext = new Uint8Array(await slice.arrayBuffer());
        const cipher = await cryptoApi.encryptChunk(fileKey, ivBase, i, plaintext, manifest.content_id);
        await sendChunk(id, i, cipher, sameSession, session!.abort.signal);
        done.add(i);
        session!.progress = done.size / n;
        uploadProgress.value = session!.progress;
      });

      if (session.abort.signal.aborted) return id;
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
      session.phase = "finalizing";
      await filesApi.finalize(id);
      session.phase = "done";
      await refresh();
      return id;
    } catch (e) {
      if (session) session.phase = "error";
      if (!session?.abort.signal.aborted) error.value = (e as Error).message;
      throw e;
    } finally {
      uploading.value = false;
      if (session && session.phase === "done") {
        const idx = activeUploads.value.indexOf(session);
        if (idx >= 0) activeUploads.value.splice(idx, 1);
      }
    }
  }

  async function cancelUpload(fileId: string): Promise<void> {
    const s = activeUploads.value.find((x) => x.fileId === fileId);
    if (!s) return;
    s.abort.abort();
    if (!isMounted(fileId)) {
      try { await filesApi.remove(fileId); } catch { /* best effort cleanup */ }
    }
    const idx = activeUploads.value.indexOf(s);
    if (idx >= 0) activeUploads.value.splice(idx, 1);
  }

  function saveBlob(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function localReader(id: string) {
    return async (i: number, signal?: AbortSignal) => {
      const response = await (signal ? filesApi.getChunk(id, i, signal) : filesApi.getChunk(id, i));
      return new Uint8Array(await response.arrayBuffer());
    };
  }

  // Local and mounted entries feed the same authenticated decryption,
  // thumbnail and streaming paths. Only the ciphertext source differs.
  async function openContent(meta: FileMeta): Promise<MoveSource> {
    if (isMounted(meta.id)) return mounts.open(meta.id);
    return { ...await unlockFile(meta), fetchChunk: localReader(meta.id) };
  }

  /** Keep the verified destination's encrypted row for checking the final
   * snapshot, so concurrent reparenting or edits cannot authorize deletion. */
  async function copyToLocal(source: MoveSource, parentId: string | null, folderSnapshot: string,
    signal?: AbortSignal, progress?: (ratio: number) => void) {
    const sameSession = trackSession();
    const check = () => {
      signal?.throwIfAborted();
      if (!sameSession()) throw new DOMException("Account changed", "AbortError");
    };
    check();
    const read = moveReader(source, signal);
    const { fileKey, ivBase, body, sealed, manifest } = await prepareLocalUpload(source, parentId);
    check();
    const { id } = await filesApi.create({ ...body, expected_folder_snapshot: folderSnapshot });
    const count = body.chunk_count;
    try {
      check();
      await filesApi.putManifest(id, sealed);
      for (let i = 0; i < count; i++) {
        const plain = await read(i);
        const cipher = await cryptoApi.encryptChunk(fileKey, ivBase, i, plain, manifest.content_id);
        await sendChunk(id, i, cipher, sameSession, signal);
        check();
        progress?.((i + 1) / (2 * count));
      }
      check();
    } catch (error) {
      if (sameSession()) await filesApi.remove(id).catch(() => undefined);
      throw error;
    }

    // Once finalization starts a lost response can mean a committed file.
    // Never remove it unconditionally from here, even when verification fails.
    await filesApi.finalize(id);
    check();
    await verifyMoveTarget({ fileKey, manifest, fetchChunk: localReader(id) }, signal, ratio => progress?.((1 + ratio) / 2));
    check();
    const matches = (row: FileMeta) => row.id === id && row.status === "ready" &&
      row.total_size === body.total_size && row.chunk_count === count &&
      row.encrypted_file_key === body.encrypted_file_key && row.encrypted_file_key_nonce === body.encrypted_file_key_nonce &&
      row.encrypted_parent_id === (body.encrypted_parent_id ?? null) &&
      row.encrypted_parent_id_nonce === (body.encrypted_parent_id_nonce ?? null) &&
      row.encrypted_manifest === sealed.encrypted_manifest && row.encrypted_manifest_nonce === sealed.encrypted_manifest_nonce;
    return { id, matches };
  }

  async function download(meta: FileMeta): Promise<void> {
    downloading.value = true;
    error.value = null;
    const session = reactive<DownloadSession>({
      fileId: meta.id,
      name: allNames.value[meta.id] ?? meta.id,
      progress: 0,
      phase: "downloading",
      abort: new AbortController(),
    });
    activeDownloads.value.push(session);
    try {
      await ensureCryptoReady();
      const { fileKey, manifest, fetchChunk } = await openContent(meta);
      const ivBase = fromBase64(manifest.iv_base);
      const n = meta.chunk_count;
      const parts = new Array<Uint8Array>(n);
      const done = new Set<number>();
      await asyncPool(
        3,
        Array.from({ length: n }, (_, i) => i),
        async (i) => {
          if (session.abort.signal.aborted) return;
          const cipher = await fetchChunk(i, session.abort.signal);
          parts[i] = await cryptoApi.decryptChunk(fileKey, ivBase, i, cipher, manifest.content_id);
          done.add(i);
          session.progress = done.size / n;
        },
      );
      if (session.abort.signal.aborted) return;
      saveBlob(new Blob(parts as BlobPart[], { type: manifest.mime }), manifest.name);
      session.phase = "done";
      setTimeout(() => {
        const idx = activeDownloads.value.indexOf(session);
        if (idx >= 0) activeDownloads.value.splice(idx, 1);
      }, 1500);
    } catch (e) {
      session.phase = "error";
      error.value = (e as Error).message;
      throw e;
    } finally {
      downloading.value = false;
    }
  }

  async function cancelDownload(fileId: string): Promise<void> {
    const s = activeDownloads.value.find((x) => x.fileId === fileId);
    if (!s) return;
    s.abort.abort();
    const idx = activeDownloads.value.indexOf(s);
    if (idx >= 0) activeDownloads.value.splice(idx, 1);
  }

  async function moveFile(id: string, newParentId: string | null): Promise<void> {
    if (isMounted(id)) {
      await mounts.move(id, newParentId, "file");
      return;
    }
    error.value = null;
    try {
      await ensureCryptoReady();
      const mk = masterKey();
      const foldersStore = useFoldersStore();
      const meta = files.value.find((f) => f.id === id);
      if (!meta || !meta.encrypted_file_key || !meta.encrypted_file_key_nonce) {
        throw new Error("file not found");
      }
      const curParent = fileParents.value[id] ?? null;
      let curWrapKey: Uint8Array;
      if (curParent === null) {
        curWrapKey = mk;
      } else {
        const fk = foldersStore.folderKeyOf(curParent);
        if (!fk) throw new Error("current folder key not available");
        curWrapKey = fk;
      }
      const fileKey = await cryptoApi.unwrap(
        {
          ciphertext: fromBase64(meta.encrypted_file_key),
          iv: fromBase64(meta.encrypted_file_key_nonce),
        },
        curWrapKey,
      );
      let newWrapKey: Uint8Array;
      if (newParentId === null) {
        newWrapKey = mk;
      } else {
        const fk = foldersStore.folderKeyOf(newParentId);
        if (!fk) throw new Error("target folder key not available");
        newWrapKey = fk;
      }
      const rewrapped = await cryptoApi.wrap(fileKey, newWrapKey);
      const parentEnc = await cryptoApi.encryptParentId(mk, newParentId);
      await filesApi.move(id, {
        encrypted_parent_id: parentEnc ? toBase64(parentEnc.ciphertext) : null,
        encrypted_parent_id_nonce: parentEnc ? toBase64(parentEnc.iv) : null,
        encrypted_file_key: toBase64(rewrapped.ciphertext),
        encrypted_file_key_nonce: toBase64(rewrapped.iv),
      });
      // Keep the local cache in sync with the server: unlockFile re-derives the
      // wrap key from fileParents[id] and unwraps meta.encrypted_file_key, so
      // both must reflect the new parent together — otherwise the file can't be
      // opened/downloaded until a refresh re-fetches the re-wrapped key.
      files.value = files.value.map((f) =>
        f.id === id
          ? {
              ...f,
              encrypted_file_key: toBase64(rewrapped.ciphertext),
              encrypted_file_key_nonce: toBase64(rewrapped.iv),
              encrypted_parent_id: parentEnc ? toBase64(parentEnc.ciphertext) : null,
              encrypted_parent_id_nonce: parentEnc ? toBase64(parentEnc.iv) : null,
            }
          : f,
      );
      fileParents.value[id] = newParentId;
    } catch (e) {
      error.value = (e as Error).message;
      throw e;
    }
  }

  async function renameFile(id: string, newName: string): Promise<void> {
    if (isMounted(id)) {
      await mounts.editFile(id, { name: newName });
      return;
    }
    error.value = null;
    try {
      await ensureCryptoReady();
      const meta = files.value.find((f) => f.id === id);
      if (!meta) throw new Error("file not found");
      const { fileKey, manifest } = await unlockFile(meta);
      const nextManifest: Manifest = { ...manifest, name: newName };
      const manifestBytes = serializeManifest(nextManifest);
      const em = await cryptoApi.seal(fileKey, manifestBytes);
      await filesApi.putManifest(id, {
        encrypted_manifest: toBase64(em.ciphertext),
        encrypted_manifest_nonce: toBase64(em.iv),
      });
      // Keep the local cache in sync with the server so a subsequent
      // preview/download doesn't re-fetch stale manifest data.
      files.value = files.value.map((f) =>
        f.id === id
          ? {
              ...f,
              encrypted_manifest: toBase64(em.ciphertext),
              encrypted_manifest_nonce: toBase64(em.iv),
            }
          : f,
      );
      displayNames.value[id] = newName;
      displayMimes.value[id] = manifest.mime || "";
    } catch (e) {
      error.value = (e as Error).message;
      throw e;
    }
  }

  /**
   * Replace a text file's content in place. Keeps the file's existing
   * file_key so any outstanding share links (which hold that key wrapped
   * with a share-derived key the server never sees) keep working — only
   * `iv_base` and `content_id` are refreshed per save. The old `updated_at`
   * is sent as the optimistic-concurrency stamp — a 409 means another device
   * saved first.
   */
  async function saveTextFile(id: string, text: string): Promise<void> {
    error.value = null;
    try {
      const plaintext = new TextEncoder().encode(text);
      if (plaintext.length === 0) throw new Error("content must not be empty");
      if (plaintext.length > PREVIEW_CAPS.text) throw new Error("file too large to save");
      if (isMounted(id)) {
        const next = await mounts.replaceText(id, text);
        const meta = mounts.listing.files.get(next);
        if (meta && preview.value?.meta.id === id) preview.value = { ...preview.value, meta };
        return;
      }
      await ensureCryptoReady();
      const meta = files.value.find((f) => f.id === id);
      if (!meta) throw new Error("file not found");
      const { fileKey, manifest } = await unlockFile(meta);
      // Discard the fileKey from newFileKeyMaterial — we only want its fresh
      // 96-bit ivBase. A new random iv_base per save makes IV reuse under the
      // retained file_key probabilistically impossible even across many edits.
      const { ivBase } = await cryptoApi.newFileKeyMaterial();
      // A fresh content_id (used as AAD) prevents splicing chunks/manifests
      // between old and new versions of the file.
      const contentId = newContentId();
      const sha = new Uint8Array(
        await crypto.subtle.digest("SHA-256", plaintext as BufferSource),
      );
      const nextManifest: Manifest = {
        ...manifest,
        size: plaintext.length,
        iv_base: toBase64(ivBase),
        content_id: contentId,
        plaintext_sha256: toHex(sha),
      };
      const em = await cryptoApi.seal(fileKey, serializeManifest(nextManifest));
      const ciphertext = await cryptoApi.encryptChunk(fileKey, ivBase, 0, plaintext, contentId);
      // Send the file's existing wrapped key back unchanged — never rewrap,
      // never rotate. unlockFile already validated these are non-null.
      const res = await filesApi.replaceContent(id, {
        total_size: plaintext.length,
        encrypted_file_key: meta.encrypted_file_key!,
        encrypted_file_key_nonce: meta.encrypted_file_key_nonce!,
        encrypted_manifest: toBase64(em.ciphertext),
        encrypted_manifest_nonce: toBase64(em.iv),
        chunk: toBase64(ciphertext),
        expected_updated_at: meta.updated_at,
      });
      // Keep the local cache in sync: encrypted_file_key/nonce are untouched
      // (same key as before), only the manifest ciphertext, size and stamp
      // change.
      files.value = files.value.map((f) =>
        f.id === id
          ? {
              ...f,
              total_size: plaintext.length,
              encrypted_manifest: toBase64(em.ciphertext),
              encrypted_manifest_nonce: toBase64(em.iv),
              updated_at: res.updated_at,
            }
          : f,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // The local row's key material may now be stale relative to the
        // server (another device saved first): refresh so a reopen-and-retry
        // decrypts the new chunk with the right key instead of failing.
        // Fired before setting error.value below, since refresh() itself
        // resets error.value synchronously at its start.
        void refresh();
      }
      error.value = (e as Error).message;
      throw e;
    }
  }

  /** Create a text file via the normal upload pipeline; returns the new id. */
  async function createTextFile(name: string, text: string): Promise<string> {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length === 0) throw new Error("content must not be empty");
    if (bytes.length > PREVIEW_CAPS.text) throw new Error("file too large to save");
    const file = new File([bytes], name, { type: "text/plain" });
    return upload(file);
  }

  function replacePreview(next: typeof preview.value): void {
    const previous = preview.value;
    preview.value = next;
    if (previous?.url.startsWith("blob:")) URL.revokeObjectURL(previous.url);
  }

  async function openPreview(meta: FileMeta): Promise<void> {
    previewRequest.value?.abort();
    const request = new AbortController();
    previewRequest.value = request;
    const signal = request.signal;
    error.value = null;
    previewError.value = "";
    try {
      // A finished photo stays on screen while navigating. A fresh click can
      // open the viewer using the name and MIME already decrypted for the list.
      if (preview.value?.kind === "image" && !preview.value.url) preview.value = null;
      const name = allNames.value[meta.id];
      if (!preview.value && kindOf(displayMime(allMimes.value[meta.id], name)) === "image") {
        preview.value = { kind: "image", meta, name: name ?? meta.id, url: "" };
        await nextTick();
        if (signal.aborted) return;
      }
      await ensureCryptoReady();
      if (signal.aborted) return;
      const { fileKey, manifest, fetchChunk } = await openContent(meta);
      if (signal.aborted) return;
      const mime = displayMime(manifest.mime, manifest.name);
      const kind = kindOf(mime);
      if (kind === "other") {
        throw new Error("Preview is not supported for this file type — use Download.");
      }
      if (kind !== "video" && !canPreview(kind, manifest.size)) {
        throw new Error("File too large to preview — use Download.");
      }
      if (!preview.value && kind === "image") {
        preview.value = { kind, meta, name: manifest.name, url: "" };
        await nextTick();
        if (signal.aborted) return;
      }
      const ivBase = fromBase64(manifest.iv_base);
      if (kind === "video" && ["video/mp4", "video/quicktime", "video/x-m4v"].includes(mime) && typeof MediaSource !== "undefined") {
        replacePreview({
          meta, url: "", kind, name: manifest.name,
          player: {
            fileKey, ivBase, contentId: manifest.content_id, chunkSize: FILE_CHUNK_SIZE, totalSize: manifest.size,
            fetchChunk,
          },
        });
        return;
      }
      if (kind === "video" && manifest.size > PREVIEW_CAPS.video) {
        throw new Error("This video can't be played in the browser — use Download.");
      }
      const n = meta.chunk_count;
      const parts = new Array<Uint8Array>(n);
      await asyncPool(3, Array.from({ length: n }, (_, i) => i), async (i) => {
        if (signal.aborted) return;
        const cipher = await fetchChunk(i, signal);
        if (!signal.aborted) parts[i] = await cryptoApi.decryptChunk(fileKey, ivBase, i, cipher, manifest.content_id);
      });
      if (signal.aborted) return;
      const blob = new Blob(parts as BlobPart[], { type: mime });
      replacePreview({
        meta, url: URL.createObjectURL(blob), kind, name: manifest.name,
        previewBlob: kind === "image" || kind === "text" ? blob : undefined,
        player: null,
      });
    } catch (e) {
      if (!signal.aborted) {
        error.value = (e as Error).message;
        previewError.value = error.value;
        request.abort();
      }
    } finally {
      if (previewRequest.value === request) previewRequest.value = null;
    }
  }

  function closePreview(): void {
    previewRequest.value?.abort();
    previewRequest.value = null;
    previewError.value = "";
    replacePreview(null);
  }

  async function remove(id: string): Promise<void> {
    if (isMounted(id)) return mounts.remove(id, "file");
    await filesApi.remove(id);
    await refresh();
  }

  return {
    files,
    loading,
    error,
    uploading,
    uploadProgress,
    downloading,
    displayNames: allNames,
    displayMimes: allMimes,
    displayCreatedAt,
    displayCapturedAt: allCaptures,
    activeUploads,
    activeDownloads,
    fileParents,
    unplacedFileCount,
    refresh,
    upload,
    cancelUpload,
    download,
    cancelDownload,
    remove,
    filesWithParent,
    moveFile,
    renameFile,
    saveTextFile,
    createTextFile,
    unlockFile,
    openContent,
    copyToLocal,
    preview,
    previewError,
    previewLoading,
    openPreview,
    closePreview,
  };
});
