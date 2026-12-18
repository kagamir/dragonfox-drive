import { FILE_CHUNK_SIZE, chunkCount } from "@/crypto/file";
import { geometry, validateDensity, type Carrier } from "@/storage/decoration";

/** Encrypted as part of the catalog. Targets are sampled byte budgets before
 * rounding to complete rows/frames. A piece never spans two GCM chunks. */
export interface ExternalLayout {
  carrier: Carrier;
  dense?: boolean;
  targets: number[];
}

export function chunksFor(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0 || chunkCount(size) > 0x1_0000_0000) {
    throw new Error("Invalid file size.");
  }
  return chunkCount(size);
}

export function cipherSize(size: number, index: number): number {
  return Math.min(FILE_CHUNK_SIZE, size - index * FILE_CHUNK_SIZE) + 16;
}

export function* chunkPieces(layout: ExternalLayout, first: number, bytes: number) {
  let offset = 0;
  for (let index = first; offset < bytes; index++) {
    const target = layout.targets[index];
    if (target === undefined) throw new Error("Incomplete external object layout.");
    const { size, capacity } = geometry(layout.carrier, target, layout.dense);
    const length = Math.min(capacity, bytes - offset);
    yield { index, target, size, offset, length };
    offset += length;
  }
}

/** Validate the exact number of objects before accepting an entry, including
 * tombstones. Never trust an arbitrary object count to drive DELETE requests. */
export function validateLayout(size: number, layout?: ExternalLayout, firstPieces?: number[]): void {
  const count = chunksFor(size);
  if (layout === undefined) return;
  if (!layout || !Array.isArray(layout.targets) || layout.targets.length < count) {
    throw new Error("Invalid external object layout.");
  }
  validateDensity(layout.carrier, layout.dense);
  let next = 0;
  for (let index = 0; index < count; index++) {
    firstPieces?.push(next);
    for (const piece of chunkPieces(layout, next, cipherSize(size, index))) next = piece.index + 1;
  }
  if (next !== layout.targets.length) throw new Error("Excess external objects.");
}
