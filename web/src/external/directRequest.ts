const MAX_OBJECT_BYTES = 4 * 1024 * 1024 + 16;
const OBJECT_PATH = /\/dfx-[0-9a-f]{32}-(0|[1-9][0-9]{0,9})(?:\.(?:bmp|png|avi|pdf))?$/;
const PROVIDER_HEADERS = new Set(["authorization", "content-type", "x-amz-date", "x-amz-content-sha256"]);

interface ObjectRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: BodyInit;
}

export async function directObjectRequest(input: ObjectRequest): Promise<{ status: number; body?: ArrayBuffer }> {
  const url = new URL(input.url);
  const object = OBJECT_PATH.exec(url.pathname);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || !object || Number(object[1]) > 0xffffffff || !["GET", "PUT", "DELETE"].includes(input.method)) {
    throw new Error("Invalid external object request");
  }
  const headers = new Headers(input.headers);
  const auth = headers.get("authorization");
  if ([...headers.keys()].some(key => !PROVIDER_HEADERS.has(key.toLowerCase()))
    || (auth && !/^(Basic |AWS4-HMAC-SHA256 )/.test(auth))) {
    throw new Error("Invalid storage authorization headers");
  }
  const res = await fetch(url, {
    method: input.method, body: input.body, headers, credentials: "omit",
    redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok || input.method !== "GET" || !res.body) {
    await res.body?.cancel();
    return { status: res.status };
  }
  if (Number(res.headers.get("content-length")) > MAX_OBJECT_BYTES) {
    await res.body.cancel();
    throw new Error("Storage object exceeds the chunk size limit");
  }
  const reader = res.body.getReader();
  // A provider can omit Content-Length and send many tiny stream frames.
  // Bound both buffered bytes and the number of allocations we retain.
  const data = new Uint8Array(MAX_OBJECT_BYTES);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength > MAX_OBJECT_BYTES - length) {
      await reader.cancel();
      throw new Error("Storage object exceeds the chunk size limit");
    }
    data.set(value, length);
    length += value.byteLength;
  }
  return { status: res.status, body: length === data.length ? data.buffer : data.buffer.slice(0, length) };
}
