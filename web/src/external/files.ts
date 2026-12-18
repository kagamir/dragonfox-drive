import { trackSession } from "@/api/client";
import { FILE_CHUNK_SIZE, chunkAad, fromBase64, manifestCreatedAt, newContentId, toBase64 } from "@/crypto/file";
import { randomBytes } from "@/crypto/kdf";
import { generateFileKey } from "@/crypto/keys";
import { moveReader, verifyMoveTarget, type MoveSource } from "@/crypto/move";
import { chunkIv, decryptChunk, encryptChunk } from "@/crypto/symmetric";
import { decodePart, encodePart, geometry, sampleTarget } from "@/storage/decoration";
import { readCaptureTime } from "@/util/imageExif";
import { mediaKind } from "@/util/media";
import { chunkPieces, chunksFor, cipherSize, validateLayout, type ExternalLayout } from "./layout";
import type { ExternalFile, ExternalLibrary } from "./catalog";
import { deleteChunk, getChunk, prepareBucket, putChunk, validateConfig } from "./transport";

type Progress = (ratio: number) => void;

function ensureActive(sameSession: () => boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!sameSession()) throw new Error("Account changed.");
}

/** Upload ciphertext first. The caller publishes the returned entry with a catalog CAS. */
export async function uploadFile(
  library: ExternalLibrary, file: File | MoveSource, signal?: AbortSignal, onProgress?: Progress, parentId?: string,
): Promise<ExternalFile> {
  validateConfig(library.config);
  if (parentId !== undefined && !library.folders?.some(folder => folder.id === parentId)) {
    throw new Error("Destination folder no longer exists.");
  }
  const policy = library.config.decoration;
  const bucketed = !policy?.flat;
  const layout: ExternalLayout | undefined = policy && (policy.shape || policy.carrier !== "raw")
    ? { carrier: policy.carrier, ...(policy.dense && { dense: true }), targets: [] } : undefined;
  const sameSession = trackSession();
  ensureActive(sameSession, signal);
  const moving = "manifest" in file;
  const { size, name, mime, created_at, captured_at } = moving ? file.manifest : {
    size: file.size, name: file.name, mime: file.type || "application/octet-stream",
    created_at: manifestCreatedAt(file.lastModified),
    captured_at: mediaKind(file.type, file.name) === "image" ? await readCaptureTime(file) : undefined,
  };
  const read = moving ? moveReader(file, signal) : async (index: number) => {
    const offset = index * FILE_CHUNK_SIZE;
    return new Uint8Array(await file.slice(offset, offset + FILE_CHUNK_SIZE).arrayBuffer());
  };
  const progress = (ratio: number) => onProgress?.(moving ? ratio / 2 : ratio);
  const count = chunksFor(size);
  const id = newContentId();
  const key = generateFileKey();
  const ivBase = randomBytes(12);
  ensureActive(sameSession, signal);
  if (bucketed) await prepareBucket(library, id, signal);
  let attempted = 0;
  try {
    for (let index = 0; index < count; index++) {
      ensureActive(sameSession, signal);
      const plain = await read(index);
      const ciphertext = await encryptChunk(key, chunkIv(ivBase, index), plain, chunkAad(id, index));
      ensureActive(sameSession, signal);
      if (!layout || !policy) {
        await putChunk(library, id, attempted++, ciphertext, signal, "raw", bucketed);
        progress((index + 1) / count);
        continue;
      }
      let cursor = 0;
      while (cursor < ciphertext.length) {
        ensureActive(sameSession, signal);
        const target = sampleTarget(policy, ciphertext.length - cursor);
        const { capacity } = geometry(layout.carrier, target, layout.dense);
        const slice = ciphertext.subarray(cursor, cursor + capacity);
        const object = encodePart(layout.carrier, target, slice, layout.dense);
        layout.targets.push(target);
        await putChunk(library, id, attempted++, object, signal, layout.carrier, bucketed);
        cursor += slice.length;
        progress((index + cursor / ciphertext.length) / count);
      }
    }
    ensureActive(sameSession, signal);
    const entry: ExternalFile = {
      // Marking a deletion must still fit when the catalog is at its size limit.
      id, parentId, layout, ...(bucketed && { bucketed }), name, mime, deleting: false,
      size, createdAt: created_at, capturedAt: captured_at, key: toBase64(key), iv: toBase64(ivBase),
    };
    if (moving) {
      await verifyMoveTarget(externalContent(library, entry), signal, ratio => onProgress?.((1 + ratio) / 2));
      ensureActive(sameSession, signal);
    }
    return entry;
  } catch (error) {
    // No catalog commit has started. The last PUT can have succeeded even if
    // its response was lost. Clean up the entire attempted range when reachable.
    const timeout = AbortSignal.timeout(10_000);
    for (let index = 0; index < attempted && sameSession() && !timeout.aborted; index++) {
      try { await deleteChunk(library, id, index, timeout, layout?.carrier, bucketed); }
      catch { break; }
    }
    throw error;
  }
}

export function externalContent(library: ExternalLibrary, file: ExternalFile): MoveSource {
  return {
    fileKey: fromBase64(file.key), fetchChunk: chunkReader(library, file),
    manifest: {
      version: 1, name: file.name, size: file.size, mime: file.mime, chunk_size: FILE_CHUNK_SIZE,
      content_id: file.id, iv_base: file.iv, created_at: file.createdAt, captured_at: file.capturedAt,
    },
  };
}

/** Reassemble complete authenticated ciphertext chunks on demand. Index the
 * physical pieces once so a seek never fetches or scans previous chunks. */
export function chunkReader(library: ExternalLibrary, file: ExternalFile, onProgress?: Progress) {
  if (file.deleting) throw new Error("Deletion in progress.");
  const count = chunksFor(file.size);
  const sameSession = trackSession();
  const { id, layout, bucketed } = file;
  const firstPieces: number[] = [];
  validateLayout(file.size, layout, firstPieces);
  return async (index: number, signal?: AbortSignal): Promise<Uint8Array> => {
    ensureActive(sameSession, signal);
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("Invalid external chunk index.");
    const bytes = cipherSize(file.size, index);
    if (!layout) {
      const chunk = await getChunk(library, id, index, bytes, signal, "raw", bucketed);
      ensureActive(sameSession, signal);
      return chunk;
    }
    const ciphertext = new Uint8Array(bytes);
    for (const part of chunkPieces(layout, firstPieces[index]!, bytes)) {
      ensureActive(sameSession, signal);
      const object = await getChunk(library, id, part.index, part.size, signal, layout.carrier, bucketed);
      ensureActive(sameSession, signal);
      ciphertext.set(decodePart(layout.carrier, part.target, object, part.length, layout.dense), part.offset);
      if (part.offset + part.length < bytes) onProgress?.((index + (part.offset + part.length) / bytes) / count);
    }
    return ciphertext;
  };
}

export async function downloadFile(
  library: ExternalLibrary, file: ExternalFile, signal?: AbortSignal, onProgress?: Progress,
): Promise<Blob> {
  const read = chunkReader(library, file, onProgress);
  const count = chunksFor(file.size);
  const key = fromBase64(file.key);
  const ivBase = fromBase64(file.iv);
  if (key.length !== 32 || ivBase.length !== 12) throw new Error("Invalid encrypted file metadata.");
  const sameSession = trackSession();
  const parts: Blob[] = [];
  for (let index = 0; index < count; index++) {
    const ciphertext = await read(index, signal);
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
  validateLayout(file.size, file.layout);
  const count = file.layout?.targets.length ?? chunksFor(file.size);
  const sameSession = trackSession();
  for (let index = 0; index < count; index++) {
    ensureActive(sameSession, signal);
    await deleteChunk(library, file.id, index, signal, file.layout?.carrier, file.bucketed);
  }
}
