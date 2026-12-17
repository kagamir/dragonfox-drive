import { ApiError, request } from "@/api/client";
import { FILE_CHUNK_SIZE, toBase64 } from "@/crypto/file";
import { contentType, extension, validatePolicy, type Carrier } from "@/storage/decoration";
import type { ExternalConfig, ExternalLibrary } from "./catalog";
import { directFetch } from "./directFetch";
import { signS3, uriSegment } from "./signature";

type Method = "GET" | "PUT" | "DELETE";
type Connection = Pick<ExternalLibrary, "id" | "config">;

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
  if (config.decoration !== undefined) validatePolicy(config.decoration);
  if (!config.name.trim()) throw new Error("Enter a library name.");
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

function objectUrl(config: ExternalConfig, fileId: string, index: number, carrier: Carrier): URL {
  validateConfig(config);
  if (!/^[a-f0-9]{32}$/.test(fileId) || !Number.isInteger(index) || index < 0 || index > 0xffffffff) {
    throw new Error("Invalid external object identity.");
  }
  const url = endpointUrl(config.endpoint);
  const components = config.protocol === "s3" ? [config.bucket!, ...prefixSegments(config.prefix)] : [];
  components.push(`dfx-${fileId}-${index}${extension(carrier)}`);
  const base = url.pathname.replace(/\/+$/, "").split("/").map(s => uriSegment(decodeURIComponent(s))).join("/");
  url.pathname = base + "/" + components.map(uriSegment).join("/");
  return url;
}

async function objectRequest(
  library: Connection, fileId: string, index: number,
  method: Method, data?: Uint8Array, signal?: AbortSignal, carrier: Carrier = "raw",
): Promise<Response | undefined> {
  const config = library.config;
  const url = objectUrl(config, fileId, index, carrier);
  const headers: Record<string, string> = {};
  if (config.protocol === "s3") {
    Object.assign(headers, await signS3(method, url, data, config.region || "us-east-1", config.accessKeyId!, config.secretAccessKey!));
  } else if (config.username) {
    const credentials = new TextEncoder().encode(`${config.username}:${config.password ?? ""}`);
    headers.Authorization = "Basic " + toBase64(credentials);
  }
  if (data) headers["Content-Type"] = contentType(carrier);

  if (config.mode === "direct") {
    const res = await directFetch(url.href, {
      method, body: data, headers, signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    });
    if (!res.ok) throw new ApiError(`Storage returned HTTP ${res.status}`, res.status);
    return res;
  }

  // The bearer token belongs only to the same-origin API. The relay rebuilds
  // upstream headers from its allowlist and does not forward this bearer.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(library.id)) {
    throw new Error("Invalid external library ID.");
  }
  headers["X-DF-Target"] = url.href;
  if (headers.Authorization) {
    headers["X-DF-Authorization"] = headers.Authorization;
    delete headers.Authorization;
  }
  return await request<Response | undefined>(`/api/external-libraries/${library.id}/object`, {
    method, headers, rawBody: data, rawResponse: true, signal, redirect: "error",
  });
}

export async function putChunk(
  library: Connection, id: string, index: number, ciphertext: Uint8Array, signal?: AbortSignal, carrier: Carrier = "raw",
): Promise<void> {
  if (ciphertext.length < 16 || ciphertext.length > FILE_CHUNK_SIZE + 16) throw new Error("Invalid encrypted chunk length.");
  await objectRequest(library, id, index, "PUT", ciphertext, signal, carrier);
}

export async function getChunk(
  library: Connection, id: string, index: number, expectedSize: number, signal?: AbortSignal, carrier: Carrier = "raw",
): Promise<Uint8Array> {
  if (!Number.isInteger(expectedSize) || expectedSize < 16 || expectedSize > FILE_CHUNK_SIZE + 16) {
    throw new Error("Invalid encrypted chunk length.");
  }
  const res = await objectRequest(library, id, index, "GET", undefined, signal, carrier);
  const reader = res?.body?.getReader();
  if (!reader) throw new Error("Storage returned an empty response.");
  const ciphertext = new Uint8Array(expectedSize);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > expectedSize) {
        await reader.cancel();
        throw new Error("Oversized encrypted chunk.");
      }
      ciphertext.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== expectedSize) throw new Error("Incomplete encrypted chunk.");
  return ciphertext;
}

export async function deleteChunk(
  library: Connection, id: string, index: number, signal?: AbortSignal, carrier: Carrier = "raw",
): Promise<void> {
  try {
    await objectRequest(library, id, index, "DELETE", undefined, signal, carrier);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}
