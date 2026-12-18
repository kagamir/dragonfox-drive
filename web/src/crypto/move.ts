import { trackSession } from "@/api/client";
import { FILE_CHUNK_SIZE, chunkAad, chunkCount, fromBase64, type Manifest } from "./file";
import { chunkIv, decryptChunk } from "./symmetric";

/** Ciphertext and the authenticated metadata needed to open it, from either store. */
export interface MoveSource {
  fileKey: Uint8Array;
  manifest: Manifest;
  fetchChunk: (index: number, signal?: AbortSignal) => Promise<Uint8Array>;
}

export function moveReader({ fileKey, manifest, fetchChunk }: MoveSource, signal?: AbortSignal) {
  const sameSession = trackSession();
  const iv = fromBase64(manifest.iv_base);
  const { size, content_id } = manifest;
  if (fileKey.length !== 32 || iv.length !== 12 || manifest.chunk_size !== FILE_CHUNK_SIZE ||
      !Number.isSafeInteger(size) || size < 0 || chunkCount(size) > 0x1_0000_0000 || !content_id) {
    throw new Error("Invalid source file metadata.");
  }
  return async (index: number) => {
    signal?.throwIfAborted();
    if (!sameSession()) throw new DOMException("Account changed", "AbortError");
    const cipher = await fetchChunk(index, signal);
    const bytes = Math.min(FILE_CHUNK_SIZE, size - index * FILE_CHUNK_SIZE);
    if (cipher.length !== bytes + 16) throw new Error("Incorrect encrypted chunk size.");
    return decryptChunk(fileKey, chunkIv(iv, index), cipher, chunkAad(content_id, index));
  };
}

/** A new key and content ID are used exactly once per copy. A valid GCM tag
 * at every expected index authenticates the bytes we just wrote, even for an
 * empty file. Keep only one chunk in memory while checking the destination. */
export async function verifyMoveTarget(target: MoveSource, signal?: AbortSignal, progress?: (ratio: number) => void) {
  const read = moveReader(target, signal);
  const count = chunkCount(target.manifest.size);
  for (let i = 0; i < count; i++) {
    await read(i);
    signal?.throwIfAborted();
    progress?.((i + 1) / count);
  }
}
