import { toHex } from "@/crypto/file";

const utf8 = new TextEncoder();

/** SigV4 URI encoding additionally escapes five characters left by encodeURIComponent. */
export function uriSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function hmac(key: Uint8Array, value: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8.encode(value)));
}

/** Sign a query-free S3 object request. The browser or relay sets Host from the target URL. */
export async function signS3(
  method: string, url: URL, body: Uint8Array | undefined,
  region: string, accessKey: string, secretKey: string, now = new Date(),
): Promise<Record<string, string>> {
  if (url.search || url.hash) throw new Error("Invalid S3 object URL");
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const hash = await sha256(body ?? new Uint8Array(0));
  const path = url.pathname.split("/").map(segment => uriSegment(decodeURIComponent(segment))).join("/");
  const names = "host;x-amz-content-sha256;x-amz-date";
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${hash}\nx-amz-date:${stamp}\n`;
  const canonical = [method, path, "", canonicalHeaders, names, hash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const message = ["AWS4-HMAC-SHA256", stamp, scope, await sha256(utf8.encode(canonical))].join("\n");
  const dateKey = await hmac(utf8.encode("AWS4" + secretKey), day);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, "s3");
  const key = await hmac(serviceKey, "aws4_request");
  const signature = toHex(await hmac(key, message));
  return {
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
    "x-amz-content-sha256": hash,
    "x-amz-date": stamp,
  };
}
