import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";

import { encryptFile, decryptFile, decryptManifest, chunkCount, chunkAad, encryptFileChunk, decryptFileChunk, FILE_CHUNK_SIZE } from "./file";
import { chunkIv, encryptChunk, decryptChunk } from "./symmetric";
import { generateMasterKey } from "./keys";
import { initCrypto } from "./index";

describe("file crypto", () => {
  beforeAll(async () => {
    await initCrypto();
  });

  it("round-trips a small file byte-identical", async () => {
    const master = generateMasterKey();
    const pt = new TextEncoder().encode("hello dragonfox");
    const payload = await encryptFile(master, pt, "note.txt", "text/plain", 0);
    const { plaintext, manifest } = await decryptFile(
      master,
      payload.encrypted_file_key,
      payload.encrypted_file_key_nonce,
      payload.encrypted_manifest,
      payload.encrypted_manifest_nonce,
      payload.ciphertext,
    );
    expect(Array.from(plaintext)).toEqual(Array.from(pt));
    expect(manifest.name).toBe("note.txt");
    expect(manifest.mime).toBe("text/plain");
    expect(manifest.created_at).toBe("1970-01-01T00:00:00.000Z");
    expect(manifest.size).toBe(pt.length);
    // content_id is a 32-hex-char (16-byte) per-file identity bound into chunk AAD.
    expect(manifest.content_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps camera time when encrypting a photo through the whole-file path", async () => {
    const master = generateMasterKey();
    const image = readFileSync("src/util/__fixtures__/camera.jpg");
    const payload = await encryptFile(master, image, "photo.jpg", "image/jpeg", 0);
    const manifest = await decryptManifest(master, payload.encrypted_file_key, payload.encrypted_file_key_nonce,
      payload.encrypted_manifest, payload.encrypted_manifest_nonce);
    expect(manifest.captured_at).toBe(new Date(2025, 10, 15, 9, 10, 11).toISOString());
    expect(manifest.created_at).toBe("1970-01-01T00:00:00.000Z");
  });

  it("chunkAad is distinct per (content_id, index) — binds a chunk to its slot", () => {
    const a = chunkAad("aa".repeat(16), 0);
    expect(Array.from(chunkAad("aa".repeat(16), 0))).toEqual(Array.from(a)); // stable
    expect(Array.from(chunkAad("aa".repeat(16), 1))).not.toEqual(Array.from(a)); // index
    expect(Array.from(chunkAad("bb".repeat(16), 0))).not.toEqual(Array.from(a)); // content_id
  });

  it("a chunk only decrypts under its own content_id (AAD binding)", async () => {
    const fileKey = generateMasterKey();
    const ivBase = crypto.getRandomValues(new Uint8Array(12));
    const pt = new TextEncoder().encode("bound");
    const iv = chunkIv(ivBase, 0);
    const ct = await encryptChunk(fileKey, iv, pt, chunkAad("aa".repeat(16), 0));
    // Right content_id → ok.
    expect(
      Array.from(await decryptChunk(fileKey, iv, ct, chunkAad("aa".repeat(16), 0))),
    ).toEqual(Array.from(pt));
    // Different content_id → GCM tag fails.
    await expect(
      decryptChunk(fileKey, iv, ct, chunkAad("bb".repeat(16), 0)),
    ).rejects.toThrow();
  });

  it("round-trips an empty file", async () => {
    const master = generateMasterKey();
    const pt = new Uint8Array(0);
    const payload = await encryptFile(master, pt, "empty.bin", "");
    const { plaintext } = await decryptFile(
      master,
      payload.encrypted_file_key,
      payload.encrypted_file_key_nonce,
      payload.encrypted_manifest,
      payload.encrypted_manifest_nonce,
      payload.ciphertext,
    );
    expect(plaintext.length).toBe(0);
  });

  it("decryptManifest alone recovers metadata", async () => {
    const master = generateMasterKey();
    const pt = new TextEncoder().encode("x");
    const payload = await encryptFile(master, pt, "a.txt", "text/plain");
    const m = await decryptManifest(
      master,
      payload.encrypted_file_key,
      payload.encrypted_file_key_nonce,
      payload.encrypted_manifest,
      payload.encrypted_manifest_nonce,
    );
    expect(m.name).toBe("a.txt");
    expect(m.iv_base).toBeTruthy();
  });

  it("chunkCount rounds up with a 1-chunk floor", () => {
    expect(chunkCount(0)).toBe(1);
    expect(chunkCount(1)).toBe(1);
    expect(chunkCount(FILE_CHUNK_SIZE)).toBe(1);
    expect(chunkCount(FILE_CHUNK_SIZE + 1)).toBe(2);
    expect(chunkCount(5 * 1024 * 1024)).toBe(2);
    expect(chunkCount(5 * 1024 * 1024, 1024)).toBe(5120);
  });

  it("encryptFileChunk / decryptFileChunk round-trip a single chunk", async () => {
    const fileKey = generateMasterKey(); // any 32-byte key
    const ivBase = crypto.getRandomValues(new Uint8Array(12));
    const pt = new TextEncoder().encode("chunky bytes");
    const ct = await encryptFileChunk(fileKey, ivBase, 4, pt);
    const out = await decryptFileChunk(fileKey, ivBase, 4, ct);
    expect(Array.from(out)).toEqual(Array.from(pt));
  });

  it("multi-chunk encrypt+decrypt concatenates to the original", async () => {
    const fileKey = generateMasterKey();
    const ivBase = crypto.getRandomValues(new Uint8Array(12));
    const original = new Uint8Array(FILE_CHUNK_SIZE + 10);
    for (let i = 0; i < original.length; i++) original[i] = i & 0xff;
    const n = chunkCount(original.length, FILE_CHUNK_SIZE);
    const recovered: Uint8Array[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const start = i * FILE_CHUNK_SIZE;
      const slice = original.subarray(start, Math.min(start + FILE_CHUNK_SIZE, original.length));
      const ct = await encryptFileChunk(fileKey, ivBase, i, slice);
      recovered[i] = await decryptFileChunk(fileKey, ivBase, i, ct);
    }
    const joined = new Uint8Array(original.length);
    let off = 0;
    for (const r of recovered) { joined.set(r, off); off += r.length; }
    // Avoid expanding millions of bytes into two arrays of boxed numbers.
    expect(off).toBe(original.length);
    expect(Buffer.compare(joined, original)).toBe(0);
  });
});
