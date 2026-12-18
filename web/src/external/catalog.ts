import { http, trackSession } from "@/api/client";
import type { MoveDestination } from "@/api/types";
import { fromBase64, toBase64 } from "@/crypto/file";
import type { RawKey } from "@/crypto/kdf";
import { decrypt, encrypt } from "@/crypto/symmetric";
import { hasCustomBounds, validatePolicy, type DecorationPolicy } from "@/storage/decoration";
import { validateLayout, type ExternalLayout } from "./layout";

export interface ExternalConfig {
  name: string;
  /** Local folder UUID. Omitted mounts appear at the drive root. */
  mountParentId?: string;
  viewMode?: "normal" | "photos";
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
  decoration?: DecorationPolicy;
}

export interface ExternalFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  createdAt: string;
  capturedAt?: string;
  key: string;
  iv: string;
  deleting?: boolean;
  /** Physical location at upload time. All entries before v5 were flat. */
  bucketed?: boolean;
  layout?: ExternalLayout;
  parentId?: string;
}

export interface ExternalFolder {
  id: string;
  name: string;
  parentId?: string;
  viewMode?: "normal" | "photos";
}

export interface ExternalLibrary {
  id: string;
  revision: number;
  /** Account-level mount state. Changing it never rewrites the encrypted catalog. */
  disconnected?: boolean;
  config: ExternalConfig;
  files: ExternalFile[];
  folders?: ExternalFolder[];
}

interface SealedRecord {
  id: string;
  revision: number;
  disconnected?: boolean;
  nonce: string;
  ciphertext: string;
}

const collection = "/api/external-libraries";
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function recordContext(id: string): Uint8Array {
  if (!uuidV4.test(id)) throw new Error("Invalid external library ID");
  return encoder.encode(`dragonfox.external.v1:${id}`);
}

export function validFolderName(name: string): boolean {
  return typeof name === "string" && name.length >= 1 && name.length <= 255 && name.trim() === name &&
    name !== "." && name !== ".." && !/[/\\\u0000-\u001f\u007f-\u009f]/.test(name);
}

// Every folder has a single parent. A walk from the root must visit them all,
// even for very deep catalogs. Unreachable folders are orphans or cycles.
function validateTree(version: number, files: ExternalFile[], folders: ExternalFolder[] = []) {
  if (!Array.isArray(folders)) throw new Error("Invalid external folders.");
  const children = new Map<string | undefined, Map<string, string>>();
  const ids = new Set(files.map(file => file.id));
  for (const folder of folders) {
    if (!folder || typeof folder.id !== "string" || !/^[0-9a-f]{32}$/.test(folder.id) ||
        ids.has(folder.id) || !validFolderName(folder.name)) throw new Error("Invalid external folder.");
    validateViewMode(version, folder.viewMode);
    ids.add(folder.id);
    const siblings = children.get(folder.parentId) ?? new Map<string, string>();
    if (siblings.has(folder.name)) throw new Error("Duplicate folder name.");
    siblings.set(folder.name, folder.id);
    children.set(folder.parentId, siblings);
  }
  const reachable = new Set<string | undefined>([undefined]);
  for (const parent of reachable) {
    children.get(parent)?.forEach(id => reachable.add(id));
  }
  if (reachable.size !== folders.length + 1 || files.some(file => !reachable.has(file.parentId))) {
    throw new Error("Invalid external folder tree.");
  }
}

function validateViewMode(version: number, mode: unknown) {
  if (mode !== undefined && (version < 5 || (mode !== "normal" && mode !== "photos"))) {
    throw new Error("Invalid external folder view mode.");
  }
}

function validateStorage(version: number, config: ExternalConfig, files: ExternalFile[]) {
  const { decoration, mountParentId } = config;
  validateViewMode(version, config.viewMode);
  if (mountParentId !== undefined && (typeof mountParentId !== "string" || !uuidV4.test(mountParentId))) {
    throw new Error("Invalid mount parent ID.");
  }
  if (decoration !== undefined) validatePolicy(decoration);
  for (const file of files) {
    if (file.bucketed !== undefined && typeof file.bucketed !== "boolean") throw new Error("Invalid bucket flag.");
    validateLayout(file.size, file.layout);
  }
  if (version < 3 && (decoration?.dense || files.some(file => file.layout?.dense))) {
    throw new Error("Dense storage requires catalog v3.");
  }
  if (version < 4 && hasCustomBounds(decoration)) throw new Error("Custom size limits require catalog v4.");
  if (version < 5 && (mountParentId !== undefined || decoration?.flat !== undefined || files.some(file => file.bucketed !== undefined))) {
    throw new Error("Mounts and directory layout require catalog v5.");
  }
}

export async function openLibrary(key: RawKey, row: SealedRecord): Promise<ExternalLibrary> {
  const plaintext = await decrypt(key, fromBase64(row.ciphertext), fromBase64(row.nonce), recordContext(row.id));
  const { version, config, files, folders } = JSON.parse(new TextDecoder().decode(plaintext));
  if (![1, 2, 3, 4, 5].includes(version) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      (row.disconnected !== undefined && typeof row.disconnected !== "boolean") ||
      !config || typeof config.name !== "string" || typeof config.endpoint !== "string" ||
      !["webdav", "s3"].includes(config.protocol) || !["direct", "relay"].includes(config.mode) ||
      !Array.isArray(files) || files.some((f: ExternalFile) => !f || typeof f.id !== "string" || !/^[0-9a-f]{32}$/.test(f.id) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || typeof f.name !== "string" ||
        typeof f.mime !== "string" || typeof f.createdAt !== "string" ||
        (f.capturedAt !== undefined && typeof f.capturedAt !== "string") ||
        (f.deleting !== undefined && typeof f.deleting !== "boolean") ||
        fromBase64(f.key).length !== 32 || fromBase64(f.iv).length !== 12) ||
      new Set(files.map((f: ExternalFile) => f.id)).size !== files.length) {
    throw new Error("Invalid external library catalog");
  }
  validateStorage(version, config, files);
  validateTree(version, files, folders);
  return { id: row.id, revision: row.revision, ...(row.disconnected && { disconnected: true }), config, files, folders };
}

export async function listLibraries(key: RawKey, includeDisconnected = false) {
  const rows = await http.get<SealedRecord[]>(includeDisconnected ? collection + "?include_disconnected=true" : collection);
  const decoded = await Promise.allSettled(rows.map(row => openLibrary(key, row)));
  const readable = decoded.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  return { libraries: includeDisconnected ? readable : readable.filter(lib => !lib.disconnected),
    unreadable: rows.length - readable.length };
}

export async function saveLibrary(key: RawKey, library: ExternalLibrary, destination?: MoveDestination): Promise<ExternalLibrary> {
  if (library.disconnected) throw new Error("Library is disconnected.");
  const sameSession = trackSession();
  const { config, files, folders } = library;
  // Every writer must understand the new default for future uploads, even
  // when the library is still empty or contains only legacy flat objects.
  const version = 5;
  validateStorage(version, config, files);
  validateTree(version, files, folders);
  const plaintext = encoder.encode(JSON.stringify({ version, config, files, folders: folders?.length ? folders : undefined }));
  const sealed = await encrypt(key, plaintext, recordContext(library.id));
  if (!sameSession()) throw new Error("Account changed");
  const response = await http.put<Response>(`${collection}/${library.id}`, {
    expected_revision: library.revision, nonce: toBase64(sealed.iv), ciphertext: toBase64(sealed.ciphertext),
    ...(destination && { destination }),
  }, { rawResponse: true });
  const { revision } = await response.json() as { revision: number };
  if (revision !== library.revision + 1) throw new Error("Unexpected catalog revision");
  return { ...library, revision };
}

/** Do not fall back to DELETE on old servers. It destroys the only key index. */
export async function setDisconnected(library: ExternalLibrary, disconnected: boolean): Promise<ExternalLibrary> {
  recordContext(library.id);
  const result = await http.patch<{ revision: number; disconnected: boolean }>(`${collection}/${library.id}`, {
    expected_revision: library.revision, disconnected,
  });
  if (result.revision !== library.revision + 1 || result.disconnected !== disconnected) {
    throw new Error("Unexpected library state.");
  }
  return { ...library, revision: result.revision, disconnected };
}

/** Retire the index only after the user explicitly confirms key loss.
 * Never enumerate or delete the provider's objects. */
export async function removeLibrary(library: ExternalLibrary): Promise<void> {
  recordContext(library.id);
  if (!Number.isSafeInteger(library.revision) || library.revision < 1) throw new Error("Invalid catalog revision.");
  const result = await http.delete<void>(`${collection}/${library.id}?revision=${library.revision}`);
  if (result !== undefined) throw new Error("Unexpected deletion response.");
}
