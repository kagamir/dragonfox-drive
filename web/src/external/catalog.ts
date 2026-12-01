import { http, request, trackSession } from "@/api/client";
import { fromBase64, toBase64 } from "@/crypto/file";
import type { RawKey } from "@/crypto/kdf";
import { decrypt, encrypt } from "@/crypto/symmetric";

export interface ExternalConfig {
  name: string;
  protocol: "webdav" | "s3";
  mode: "direct" | "relay";
  endpoint: string;
  username?: string;
  password?: string;
  region?: string;
  bucket?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface ExternalFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  createdAt: string;
  key: string;
  iv: string;
  deleting?: boolean;
}

export interface ExternalLibrary {
  id: string;
  revision: number;
  config: ExternalConfig;
  files: ExternalFile[];
}

interface SealedRecord {
  id: string;
  revision: number;
  nonce: string;
  ciphertext: string;
}

const collection = "/api/external-libraries";
const libraryId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function recordContext(id: string): Uint8Array {
  if (!libraryId.test(id)) throw new Error("Invalid external library ID");
  return encoder.encode(`dragonfox.external.v1:${id}`);
}

export async function openLibrary(key: RawKey, row: SealedRecord): Promise<ExternalLibrary> {
  const plaintext = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), recordContext(row.id));
  const { version, config, files } = JSON.parse(new TextDecoder().decode(plaintext));
  if (version !== 1 || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      !config || typeof config.name !== "string" || typeof config.endpoint !== "string" ||
      !["webdav", "s3"].includes(config.protocol) || !["direct", "relay"].includes(config.mode) ||
      !Array.isArray(files) || files.some((f: ExternalFile) => !f || !/^[0-9a-f]{32}$/.test(f.id) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || typeof f.name !== "string" ||
        typeof f.mime !== "string" || typeof f.createdAt !== "string" ||
        (f.deleting !== undefined && typeof f.deleting !== "boolean") ||
        fromBase64(f.key).length !== 32 || fromBase64(f.iv).length !== 12) ||
      new Set(files.map((f: ExternalFile) => f.id)).size !== files.length) {
    throw new Error("Invalid external library catalog");
  }
  return { id: row.id, revision: row.revision, config, files };
}

export async function listLibraries(key: RawKey) {
  const rows = await http.get<SealedRecord[]>(collection);
  const decoded = await Promise.allSettled(rows.map(row => openLibrary(key, row)));
  const libraries = decoded.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  return { libraries, unreadable: rows.length - libraries.length };
}

export async function saveLibrary(key: RawKey, library: ExternalLibrary): Promise<ExternalLibrary> {
  const sameSession = trackSession();
  const plaintext = encoder.encode(JSON.stringify({ version: 1, config: library.config, files: library.files }));
  const sealed = await encrypt(key, plaintext, recordContext(library.id));
  if (!sameSession()) throw new Error("Account changed");
  const response = await http.put<Response>(`${collection}/${library.id}`, {
    expected_revision: library.revision, nonce: toBase64(sealed.iv), ciphertext: toBase64(sealed.ciphertext),
  }, { rawResponse: true });
  const { revision } = await response.json() as { revision: number };
  if (revision !== library.revision + 1) throw new Error("Unexpected catalog revision");
  return { ...library, revision };
}

export async function removeLibrary(library: ExternalLibrary): Promise<void> {
  if (library.files.length) throw new Error("The library contains files");
  recordContext(library.id);
  await request(`${collection}/${library.id}?revision=${library.revision}`, { method: "DELETE" });
}
