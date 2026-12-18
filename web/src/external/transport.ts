import { ApiError, request, trackSession } from "@/api/client";
import { FILE_CHUNK_SIZE, newContentId, toBase64 } from "@/crypto/file";
import { contentType, encodePart, extension, validatePolicy, type Carrier } from "@/storage/decoration";
import type { ExternalConfig, ExternalLibrary } from "./catalog";
import { directFetch } from "./directFetch";
import { signS3, uriSegment } from "./signature";
import { providerCode, relayCode, StorageError, type StorageMethod } from "./storageError";

export { StorageError, type StorageErrorCode } from "./storageError";

type Connection = Pick<ExternalLibrary, "id" | "config" | "disconnected">;

function validSegment(value: string): boolean {
  return !!value && value !== "." && value !== ".." && !/[/\\\u0000-\u001f\u007f]/.test(value);
}

function prefixSegments(prefix = ""): string[] {
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  return trimmed ? trimmed.split("/") : [];
}

function endpointUrl(endpoint: string): URL {
  if (!/^https:\/\//i.test(endpoint) || /[?#\\\u0000-\u0020\u007f]/.test(endpoint)) {
    throw new Error("Use an HTTPS endpoint without credentials, a query or a fragment.");
  }
  const url = new URL(endpoint);
  const address = endpoint.slice("https://".length);
  const slash = address.indexOf("/");
  const authority = slash < 0 ? address : address.slice(0, slash);
  if (!authority || authority.includes("@") || !url.hostname || url.username || url.password) {
    throw new Error("Invalid storage endpoint.");
  }
  // Validate the original path before the URL parser normalizes dot segments.
  const path = slash < 0 ? "" : address.slice(slash + 1).replace(/\/+$/, "");
  if (path && !path.split("/").every(segment => validSegment(decodeURIComponent(segment)))) {
    throw new Error("Invalid endpoint path.");
  }
  return url;
}

export function validateConfig(config: ExternalConfig): void {
  if (!config.name.trim()) throw new Error("Enter a library name.");
  validateConnection(config);
}

export function validateConnection(config: ExternalConfig): void {
  if (config.decoration !== undefined) validatePolicy(config.decoration);
  if (config.mode !== "relay" && config.mode !== "direct") throw new Error("Unknown transfer mode.");
  endpointUrl(config.endpoint);
  if (config.protocol === "webdav") {
    if (config.username?.includes(":") || (!config.username && config.password)) {
      throw new Error("Enter a WebDAV username without a colon.");
    }
  } else if (config.protocol === "s3") {
    if (!config.bucket?.trim() || !validSegment(config.bucket) || !prefixSegments(config.prefix).every(validSegment)) {
      throw new Error("Enter a bucket and a valid object prefix.");
    }
    if (!config.accessKeyId || !config.secretAccessKey || /[\s,/\u0000-\u001f\u007f]/.test(config.accessKeyId)) {
      throw new Error("Enter the S3 access key ID and secret access key.");
    }
    if (config.region && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(config.region)) throw new Error("Invalid S3 region.");
  } else {
    throw new Error("Unknown storage protocol.");
  }
}

function target(config: ExternalConfig, relayId: string, name: string, carrier: Carrier, directory?: string) {
  const url = endpointUrl(config.endpoint);
  const components = config.protocol === "s3" ? [config.bucket!, ...prefixSegments(config.prefix)] : [];
  if (directory) components.push(directory);
  components.push(name);
  const base = url.pathname.replace(/\/+$/, "").split("/").map(s => uriSegment(decodeURIComponent(s))).join("/");
  url.pathname = base + "/" + components.map(uriSegment).join("/");
  return { config, relayId, url, carrier, sameSession: trackSession() };
}
type Target = ReturnType<typeof target>;

function validateFile(library: Connection, fileId: string): void {
  if (library.disconnected) throw new Error("Library is disconnected.");
  validateConfig(library.config);
  if (!/^[a-f0-9]{32}$/.test(fileId)) throw new Error("Invalid external object identity.");
  if (library.config.mode === "relay" && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(library.id)) {
    throw new Error("Invalid external library ID.");
  }
}

// File IDs are uniformly random. Group all pieces of a file in one of 256
// directories without revealing the user's logical hierarchy to the provider.
const bucketName = (id: string) => `dfx-${id.slice(0, 2)}`;

function chunkTarget(library: Connection, fileId: string, index: number, carrier: Carrier, bucketed: boolean): Target {
  validateFile(library, fileId);
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff || typeof bucketed !== "boolean") {
    throw new Error("Invalid external object identity.");
  }
  return target(library.config, library.id, `dfx-${fileId}-${index}${extension(carrier)}`, carrier,
    bucketed ? bucketName(fileId) : undefined);
}

async function objectRequest(
  object: Target, method: StorageMethod, signal?: AbortSignal, data?: Uint8Array,
): Promise<Response | undefined> {
  const { config, url, carrier, relayId, sameSession } = object;
  const headers: Record<string, string> = {};
  if (config.protocol === "s3") {
    Object.assign(headers, await signS3(method, url, data, config.region || "us-east-1", config.accessKeyId!, config.secretAccessKey!));
  } else if (config.username) {
    const credentials = new TextEncoder().encode(`${config.username}:${config.password ?? ""}`);
    headers.Authorization = "Basic " + toBase64(credentials);
  }
  if (data) headers["Content-Type"] = contentType(carrier);

  // Signing can span an account switch. Never send old credentials through a new session.
  if (!sameSession()) throw new DOMException("Account changed", "AbortError");
  try {
    signal?.throwIfAborted();
    if (config.mode === "direct") {
      const res = await directFetch(url.href, {
        method, body: data, headers, signal, credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer",
      });
      // WebDAV returns 405 when the collection already exists.
      if (!res.ok && !(method === "MKCOL" && res.status === 405)) {
        throw new StorageError(providerCode(res.status, method), method, `Storage returned HTTP ${res.status}`);
      }
      return res;
    }

    // The account bearer is sent only to DragonFox. Only the relay's allowlisted
    // storage_error field identifies an upstream failure.
    headers["X-DF-Target"] = url.href;
    if (headers.Authorization) {
      headers["X-DF-Authorization"] = headers.Authorization;
      delete headers.Authorization;
    }
    return await request<Response | undefined>(`/api/external-libraries/${relayId}/object`, {
      method: method === "MKCOL" ? "POST" : method, headers, rawBody: data, rawResponse: true, signal, redirect: "error",
    });
  } catch (error) {
    if (signal?.reason?.name === "TimeoutError") throw new StorageError("timeout", method);
    signal?.throwIfAborted();
    if (error instanceof StorageError) throw error;
    if (error instanceof ApiError) {
      if (error.status === 401) throw error;
      const code = relayCode(error.body);
      if (code) throw new StorageError(code, method);
      // Older relays did not mark upstream 404s. They also had no probe route.
      if (method === "DELETE" && relayId !== "probe" && error.status === 404) return;
      if (error.status === 413) throw new StorageError("too_large", method);
      if (error.status !== 0) throw new StorageError("relay", method);
    }
    throw new StorageError(config.mode === "direct" ? "cors_network" : "network", method);
  }
}

async function readObject(object: Target, expectedSize: number, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await objectRequest(object, "GET", signal);
  const reader = res?.body?.getReader();
  if (!reader) throw new StorageError("invalid_data", "GET");
  const ciphertext = new Uint8Array(expectedSize);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > expectedSize) {
        await reader.cancel();
        throw new StorageError("invalid_data", "GET", "Oversized encrypted chunk.");
      }
      ciphertext.set(value, offset);
      offset += value.length;
    }
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (signal?.reason?.name === "TimeoutError") throw new StorageError("timeout", "GET");
    signal?.throwIfAborted();
    throw new StorageError("network", "GET");
  } finally {
    reader.releaseLock();
  }
  if (offset !== expectedSize) throw new StorageError("invalid_data", "GET", "Incomplete encrypted chunk.");
  return ciphertext;
}

async function removeObject(object: Target, signal?: AbortSignal): Promise<void> {
  try {
    await objectRequest(object, "DELETE", signal);
  } catch (error) {
    if (!(error instanceof StorageError && error.code === "missing")) throw error;
  }
}

/** Exercise the configured transport without publishing any catalog or file entry. */
export async function testConnection(config: ExternalConfig, signal?: AbortSignal): Promise<void> {
  validateConnection(config);
  signal?.throwIfAborted();
  const carrier = config.decoration?.carrier ?? "raw";
  const name = `dfx-test-${newContentId()}${extension(carrier)}`;
  const object = target({ ...config }, "probe", name, carrier);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const sample = carrier === "raw" ? bytes : encodePart(carrier, 64 * 1024, bytes, config.decoration?.dense);
  function probeSignal() {
    const timeout = AbortSignal.timeout(20_000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  let uploaded = false;
  let failure: unknown;
  try {
    await objectRequest(object, "PUT", probeSignal(), sample);
    uploaded = true;
    const copy = await readObject(object, sample.length, probeSignal());
    if (!sample.every((byte, i) => copy[i] === byte)) throw new StorageError("invalid_data", "GET");
  } catch (error) {
    // Do not retry bad credentials. A lost response or provider failure may
    // still have left the temporary object in storage.
    if (!uploaded && (error instanceof ApiError || (error instanceof StorageError &&
        !["network", "cors_network", "timeout", "provider", "redirect"].includes(error.code)))) throw error;
    failure = error;
  }

  try {
    await removeObject(object, AbortSignal.timeout(10_000));
  } catch (cleanup) {
    const main = failure ?? cleanup;
    if (main instanceof StorageError) main.cleanupName = name;
    throw main;
  }
  if (failure) throw failure;
  signal?.throwIfAborted();
  if (!object.sameSession()) throw new DOMException("Account changed", "AbortError");
}

export async function prepareBucket(library: Connection, id: string, signal?: AbortSignal): Promise<void> {
  if (library.config.protocol !== "webdav") return;
  validateFile(library, id);
  await objectRequest(target(library.config, library.id, bucketName(id), "raw"), "MKCOL", signal);
}

export async function putChunk(
  library: Connection, id: string, index: number, ciphertext: Uint8Array, signal?: AbortSignal, carrier: Carrier = "raw", bucketed = false,
): Promise<void> {
  if (ciphertext.length < 16 || ciphertext.length > FILE_CHUNK_SIZE + 16) throw new Error("Invalid encrypted chunk length.");
  await objectRequest(chunkTarget(library, id, index, carrier, bucketed), "PUT", signal, ciphertext);
}

export async function getChunk(
  library: Connection, id: string, index: number, expectedSize: number, signal?: AbortSignal, carrier: Carrier = "raw", bucketed = false,
): Promise<Uint8Array> {
  if (!Number.isInteger(expectedSize) || expectedSize < 16 || expectedSize > FILE_CHUNK_SIZE + 16) {
    throw new Error("Invalid encrypted chunk length.");
  }
  return readObject(chunkTarget(library, id, index, carrier, bucketed), expectedSize, signal);
}

export async function deleteChunk(
  library: Connection, id: string, index: number, signal?: AbortSignal, carrier: Carrier = "raw", bucketed = false,
): Promise<void> {
  await removeObject(chunkTarget(library, id, index, carrier, bucketed), signal);
}
