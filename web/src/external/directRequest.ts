import { StorageError, type StorageMethod } from "./storageError";

const MAX_OBJECT_BYTES = 4 * 1024 * 1024 + 16;
const OBJECT_PATH = /\/dfx-(?:[0-9a-f]{32}-(0|[1-9][0-9]{0,9})|test-[0-9a-f]{32})(?:\.(?:bmp|png|avi|pdf))?$/;
const BUCKET_PATH = /\/dfx-[0-9a-f]{2}$/;
const PROVIDER_HEADERS = new Set(["authorization", "content-type", "x-amz-date", "x-amz-content-sha256"]);

interface ObjectRequest {
  url: string;
  method: StorageMethod;
  headers: Record<string, string>;
  body?: BodyInit;
}

export async function directObjectRequest(
  input: ObjectRequest, signal?: AbortSignal,
): Promise<{ status: number; body?: ArrayBuffer }> {
  const url = new URL(input.url);
  const object = OBJECT_PATH.exec(url.pathname);
  const validTarget = input.method === "MKCOL"
    ? BUCKET_PATH.test(url.pathname) && input.body === undefined
    : object && (object[1] === undefined || Number(object[1]) <= 0xffffffff) && ["GET", "PUT", "DELETE"].includes(input.method);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !validTarget) {
    throw new Error("Invalid external object request");
  }
  const limit = object?.[1] === undefined ? 64 * 1024 : MAX_OBJECT_BYTES;
  const headers = new Headers(input.headers);
  const auth = headers.get("authorization");
  const davCollection = input.method === "MKCOL";
  const validAuth = !auth || auth.startsWith("Basic ") || (!davCollection && auth.startsWith("AWS4-HMAC-SHA256 "));
  const validHeaders = [...headers.keys()].every(key => davCollection
    ? key.toLowerCase() === "authorization" : PROVIDER_HEADERS.has(key.toLowerCase()));
  if (!validHeaders || !validAuth) {
    throw new Error("Invalid storage authorization headers");
  }
  const res = await fetch(url, {
    method: input.method, body: input.body, headers, credentials: "omit",
    redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal,
  });
  // An opaque redirect exposes neither the Location header nor the real status.
  if (res.type === "opaqueredirect") throw new StorageError("redirect", input.method);
  if (!res.ok || input.method !== "GET" || !res.body) {
    await res.body?.cancel();
    return { status: res.status };
  }
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body.cancel();
    throw new StorageError("invalid_data", input.method, "Storage object exceeds the chunk size limit");
  }
  const reader = res.body.getReader();
  // A provider can omit Content-Length and send many tiny stream frames.
  // Bound both buffered bytes and the number of allocations we retain.
  const data = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength > limit - length) {
      await reader.cancel();
      throw new StorageError("invalid_data", input.method, "Storage object exceeds the chunk size limit");
    }
    data.set(value, length);
    length += value.byteLength;
  }
  return { status: res.status, body: length === data.length ? data.buffer : data.buffer.slice(0, length) };
}
