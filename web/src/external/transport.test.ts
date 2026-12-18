import { afterEach, describe, expect, it, vi } from "vitest";
import { setAuthToken } from "@/api/client";
import type { ExternalLibrary } from "./catalog";
import { directFetch } from "./directFetch";
import { deleteChunk, getChunk, prepareBucket, putChunk, validateConfig } from "./transport";

vi.mock("./directFetch", () => ({ directFetch: vi.fn() }));
const dav: ExternalLibrary = {
  id: "9a81d0a5-f69c-472e-84ae-4904c933ca96", revision: 1, files: [],
  config: { name: "DAV", mode: "direct", protocol: "webdav", endpoint: "https://store.example/files/", username: "a", password: "pw" },
};
const fileId = "ab".repeat(16);
const signed: ExternalLibrary = { ...dav, config: {
  name: "bucket", mode: "relay", protocol: "s3", endpoint: "https://s3.example/api", bucket: "bucket",
  prefix: "photo storage/!'()", accessKeyId: "storage-key", secretAccessKey: "storage-secret",
} };

afterEach(() => {
  setAuthToken(null);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("external object transports", () => {
  it("never contacts a disconnected provider through direct or relay transport", async () => {
    const local = vi.fn();
    vi.stubGlobal("fetch", local);
    for (const library of [dav, signed]) {
      const offline = { ...library, disconnected: true };
      await expect(putChunk(offline, fileId, 0, new Uint8Array(16))).rejects.toThrow("disconnected");
      await expect(getChunk(offline, fileId, 0, 16)).rejects.toThrow("disconnected");
      await expect(deleteChunk(offline, fileId, 0)).rejects.toThrow("disconnected");
    }
    expect(directFetch).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it("creates a generated DAV bucket through the authenticated relay", async () => {
    setAuthToken("dragonfox-session");
    const local = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", local);
    const relay = { ...dav, config: { ...dav.config, mode: "relay" as const } };
    await prepareBucket(relay, fileId);
    await putChunk(relay, fileId, 0, new Uint8Array(16), undefined, "raw", true);
    const [url, init] = local.mock.calls[0]!;
    expect(url).toBe(`/api/external-libraries/${dav.id}/object`);
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({
      "X-DF-Target": "https://store.example/files/dfx-ab", "X-DF-Authorization": "Basic YTpwdw==",
      Authorization: "Bearer dragonfox-session",
    });
    expect(local.mock.calls[1]![1].headers["X-DF-Target"]).toBe(`https://store.example/files/dfx-ab/dfx-${fileId}-0`);
    await expect(prepareBucket({ ...relay, id: "probe" }, fileId)).rejects.toThrow("ID");
    await expect(prepareBucket(relay, "../file")).rejects.toThrow("identity");
    await prepareBucket(signed, fileId);
    expect(local).toHaveBeenCalledTimes(2);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("sends WebDAV Basic credentials only to the configured URL", async () => {
    setAuthToken("dragonfox-session");
    const local = vi.fn();
    vi.stubGlobal("fetch", local);
    vi.mocked(directFetch).mockResolvedValue(new Response(null, { status: 204 }));
    const data = new Uint8Array(16);
    await putChunk(dav, fileId, 0, data);
    expect(directFetch).toHaveBeenCalledWith("https://store.example/files/dfx-" + fileId + "-0", expect.objectContaining({
      method: "PUT", body: data, credentials: "omit", redirect: "manual",
      headers: { "Content-Type": "application/octet-stream", Authorization: "Basic YTpwdw==" },
    }));
    expect(local).not.toHaveBeenCalled();
  });

  it("isolates S3 request signing from account auth in relay mode", async () => {
    setAuthToken("dragonfox-session");
    const local = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", local);
    const data = new Uint8Array(16);
    await putChunk(signed, fileId, 52, data);
    const [url, init] = local.mock.calls[0]!;
    expect(url).toBe(`/api/external-libraries/${dav.id}/object`);
    expect(init.headers.Authorization).toBe("Bearer dragonfox-session");
    expect(init.headers["X-DF-Target"]).toBe(`https://s3.example/api/bucket/photo%20storage/%21%27%28%29/dfx-${fileId}-52`);
    expect(init.headers["X-DF-Authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=storage-key\//);
    expect(JSON.stringify(init.headers)).not.toContain("storage-secret");
    expect(init.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(init.body).toBe(data);
    expect(init.redirect).toBe("error");
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("bounds provider responses to the catalog chunk size", async () => {
    vi.mocked(directFetch).mockResolvedValueOnce(new Response(new Uint8Array(32)));
    await expect(getChunk(dav, fileId, 0, 16)).rejects.toThrow("Oversized");
    vi.mocked(directFetch).mockResolvedValueOnce(new Response(new Uint8Array(16)));
    await expect(getChunk(dav, fileId, 0, 17)).rejects.toThrow("Incomplete");
  });

  it("can retry a partially completed deletion and still reports other failures", async () => {
    vi.mocked(directFetch).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await deleteChunk(dav, fileId, 0);
    vi.mocked(directFetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(deleteChunk(dav, fileId, 1)).rejects.toThrow("403");
  });

  it("rejects unsafe endpoint, prefix, bucket and object selectors", async () => {
    for (const endpoint of ["http://x.test", "https://user:pw@x.test", "https://x.test/path?", "https://x.test/#test", "https://x.test/a/../b", "https://x.test/a//b"]) {
      expect(() => validateConfig({ ...dav.config, endpoint })).toThrow();
    }
    for (const patch of [{ prefix: "a/../b" }, { bucket: ".." }, { prefix: "a//b" }]) {
      expect(() => validateConfig({ ...signed.config, ...patch })).toThrow();
    }
    await expect(getChunk(dav, "../file", 0, 16)).rejects.toThrow("identity");
    await expect(getChunk(dav, fileId, -1, 16)).rejects.toThrow("identity");
    expect(directFetch).not.toHaveBeenCalled();
  });
});

it("signs each S3 carrier path including its suffix and sends its media type", async () => {
  const local = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", local);
  await putChunk(signed, fileId, 7, new Uint8Array(65_000), undefined, "pdf");
  const headers = local.mock.calls[0]![1].headers;
  expect(headers["X-DF-Target"]).toMatch(/-7\.pdf$/);
  expect(headers["Content-Type"]).toBe("application/pdf");
  expect(headers["X-DF-Authorization"]).toMatch(/^AWS4-HMAC-SHA256 /);
});
