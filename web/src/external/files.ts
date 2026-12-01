import { trackSession } from "@/api/client";
import { FILE_CHUNK_SIZE, chunkAad, chunkCount, fromBase64, manifestCreatedAt, newContentId, toBase64 } from "@/crypto/file";
import { randomBytes } from "@/crypto/kdf";
import { generateFileKey } from "@/crypto/keys";
import { chunkIv, decryptChunk, encryptChunk } from "@/crypto/symmetric";
import type { ExternalFile, ExternalLibrary } from "./catalog";
import { deleteChunk, getChunk, putChunk, validateConfig } from "./transport";

type Progress = (ratio: number) => void;

function chunksFor(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0 || chunkCount(size) > 0x1_0000_0000) {
    throw new Error("Invalid file size.");
  }
  return chunkCount(size);
}

function ensureActive(sameSession: () => boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!sameSession()) throw new Error("Account changed.");
}

/** Upload ciphertext first. The caller publishes the returned entry with a catalog CAS. */
export async function uploadFile(
  library: ExternalLibrary, file: File, signal?: AbortSignal, onProgress?: Progress,
): Promise<ExternalFile> {
  validateConfig(library.config);
  const count = chunksFor(file.size);
  const id = newContentId();
  const key = generateFileKey();
  const ivBase = randomBytes(12);
  const sameSession = trackSession();
  let attempted = 0;
  try {
    for (let index = 0; index < count; index++) {
      ensureActive(sameSession, signal);
      const offset = index * FILE_CHUNK_SIZE;
      const plain = new Uint8Array(await file.slice(offset, offset + FILE_CHUNK_SIZE).arrayBuffer());
      const ciphertext = await encryptChunk(key, chunkIv(ivBase, index), plain, chunkAad(id, index));
      ensureActive(sameSession, signal);
      attempted = index + 1;
      await putChunk(library, id, index, ciphertext, signal);
      onProgress?.((index + 1) / count);
    }
    ensureActive(sameSession, signal);
    return {
      // Marking a deletion must still fit when the catalog is at its size limit.
      id, name: file.name, mime: file.type || "application/octet-stream", deleting: false,
      size: file.size, createdAt: manifestCreatedAt(file.lastModified), key: toBase64(key), iv: toBase64(ivBase),
    };
  } catch (error) {
    // No catalog commit has started. The last PUT can have succeeded even if
    // its response was lost. Clean up the entire attempted range when reachable.
    const timeout = AbortSignal.timeout(10_000);
    for (let index = 0; index < attempted && sameSession() && !timeout.aborted; index++) {
      try { await deleteChunk(library, id, index, timeout); }
      catch { break; }
    }
    throw error;
  }
}

export async function downloadFile(
  library: ExternalLibrary, file: ExternalFile, signal?: AbortSignal, onProgress?: Progress,
): Promise<Blob> {
  if (file.deleting) throw new Error("Deletion in progress.");
  const count = chunksFor(file.size);
  const key = fromBase64(file.key);
  const ivBase = fromBase64(file.iv);
  if (key.length !== 32 || ivBase.length !== 12) throw new Error("Invalid encrypted file metadata.");
  const sameSession = trackSession();
  const parts: Blob[] = [];
  for (let index = 0; index < count; index++) {
    ensureActive(sameSession, signal);
    const size = Math.min(FILE_CHUNK_SIZE, file.size - index * FILE_CHUNK_SIZE);
    const ciphertext = await getChunk(library, file.id, index, size + 16, signal);
    const plain = await decryptChunk(key, chunkIv(ivBase, index), ciphertext, chunkAad(file.id, index));
    parts.push(new Blob([plain]));
    onProgress?.((index + 1) / count);
  }
  ensureActive(sameSession, signal);
  return new Blob(parts, { type: file.mime });
}

/** Safe to retry after a partial delete. Keep the catalog tombstone until this succeeds. */
export async function deleteFileObjects(
  library: ExternalLibrary, file: ExternalFile, signal?: AbortSignal,
): Promise<void> {
  const count = chunksFor(file.size);
  const sameSession = trackSession();
  for (let index = 0; index < count; index++) {
    ensureActive(sameSession, signal);
    await deleteChunk(library, file.id, index, signal);
  }
}
