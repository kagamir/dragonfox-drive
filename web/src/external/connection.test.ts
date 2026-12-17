import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, clearRefreshToken, setAuthToken, setRefreshToken } from "@/api/client";
import type { ExternalConfig } from "./catalog";
import { directFetch } from "./directFetch";
import { deleteChunk, getChunk, putChunk, StorageError, testConnection } from "./transport";

vi.mock("./directFetch", () => ({ directFetch: vi.fn() }));
const direct = vi.mocked(directFetch);
const dav: ExternalConfig = {
  protocol: "webdav", mode: "direct", endpoint: "https://storage.example/dav/中文%20+库",
  name: "private", username: "user", password: "secret",
};
const relay = { ...dav, mode: "relay" as const };
const library = { id: crypto.randomUUID(), config: relay };
const fileId = "af".repeat(16);
const status = (code: number) => new Response(null, { status: code });
const remoteError = (code: string, http = 502) =>
  Response.json({ error: "External storage request failed", storage_error: code }, { status: http });

afterEach(() => {
  setAuthToken(null);
  clearRefreshToken();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("connection test", () => {
  it("checks fresh random bytes and removes the same WebDAV object, without a Drive request", async () => {
    const drive = vi.fn();
    vi.stubGlobal("fetch", drive);
    setAuthToken("local-token");
    let bytes: Uint8Array;
    direct.mockImplementation(async (_, init) => {
      if (init.method === "PUT") bytes = init.body as Uint8Array;
      if (init.method === "GET") return new Response(bytes);
      return status(init.method === "PUT" ? 201 : 204);
    });
    await testConnection(dav);
    await testConnection(dav);
    expect(drive).not.toHaveBeenCalled();
    for (const start of [0, 3]) {
      const calls = direct.mock.calls.slice(start, start + 3);
      expect(calls.map(([, init]) => init.method)).toEqual(["PUT", "GET", "DELETE"]);
      expect(new Set(calls.map(([url]) => url)).size).toBe(1);
      expect(decodeURIComponent(calls[0]![0])).toMatch(/^https:\/\/storage.example\/dav\/中文 \+库\/dfx-test-[0-9a-f]{32}$/);
      expect(calls[0]![1].body).toHaveLength(32);
      for (const [, init] of calls) {
        expect(new Headers(init.headers).get("Authorization")).toBe("Basic dXNlcjpzZWNyZXQ=");
      }
    }
    expect(direct.mock.calls[0]![0]).not.toBe(direct.mock.calls[3]![0]);
    expect(direct.mock.calls[0]![1].body).not.toEqual(direct.mock.calls[3]![1].body);
  });

  it("signs a PNG test for S3 without creating a library or passing the secret to the relay", async () => {
    let data: Uint8Array;
    const send = vi.fn(async (_: string, init: RequestInit) => {
      if (init.method === "PUT") data = init.body as Uint8Array;
      return init.method === "GET" ? new Response(data) : status(204);
    });
    setAuthToken("session");
    vi.stubGlobal("fetch", send);
    await testConnection({
      name: "S3", protocol: "s3", endpoint: "https://s3.example", bucket: "bucket", prefix: "my prefix",
      accessKeyId: "storage-key", secretAccessKey: "storage-secret", mode: "relay",
      decoration: { carrier: "png", shape: true, meanKiB: 1024, stdKiB: 128 },
    });
    expect(direct).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["PUT", "GET", "DELETE"]);
    const headers = send.mock.calls.map(([, init]) => new Headers(init.headers));
    expect(headers[0]!.get("Content-Type")).toBe("image/png");
    expect(data!.length).toBeLessThanOrEqual(65536);
    expect([...data!.slice(0, 4)]).toEqual([137, 80, 78, 71]);
    expect(new Set(headers.map(h => h.get("X-DF-Authorization"))).size).toBe(3);
    expect(new Set(headers.map(h => h.get("X-DF-Target"))).size).toBe(1);
    for (const [path, init] of send.mock.calls) {
      expect(path).toBe("/api/external-libraries/probe/object");
      expect(init.headers).toMatchObject({
        Authorization: "Bearer session",
        "X-DF-Authorization": expect.stringMatching(/^AWS4-HMAC-SHA256 /),
        "X-DF-Target": expect.stringMatching(/\/bucket\/my%20prefix\/dfx-test-[0-9a-f]{32}\.png$/),
      });
      expect(JSON.stringify(init.headers)).not.toContain("storage-secret");
    }
  });

  it("reports a verified-byte mismatch and retains the primary error if cleanup fails", async () => {
    direct.mockResolvedValueOnce(status(201)).mockResolvedValueOnce(new Response(new Uint8Array(32)))
      .mockResolvedValueOnce(status(403));
    await expect(testConnection(dav)).rejects.toMatchObject({
      code: "invalid_data", method: "GET", cleanupName: expect.stringMatching(/^dfx-test-[0-9a-f]{32}$/),
    });
    expect(direct.mock.calls[2]![1].method).toBe("DELETE");
  });

  it("refuses to report success when DELETE is forbidden and reports only the temporary name", async () => {
    direct.mockResolvedValueOnce(status(201))
      .mockImplementationOnce(async () => new Response(direct.mock.calls[0]![1].body))
      .mockResolvedValueOnce(status(403));
    const error = await testConnection(dav).catch(e => e);
    expect(error).toMatchObject({ code: "forbidden", method: "DELETE", cleanupName: direct.mock.calls[0]![0].split("/").pop() });
    expect(JSON.stringify(error)).not.toMatch(/storage.example|secret/);
  });

  it("uses an independent cleanup signal after losing a PUT response or cancelling a GET", async () => {
    direct.mockRejectedValueOnce(new TypeError("URL hidden")).mockResolvedValueOnce(status(404));
    await expect(testConnection(dav)).rejects.toMatchObject({ code: "cors_network", method: "PUT" });
    expect(direct.mock.calls[1]![1].method).toBe("DELETE");
    const ctrl = new AbortController();
    direct.mockResolvedValueOnce(status(201)).mockImplementationOnce(async () => {
      ctrl.abort();
      throw ctrl.signal.reason;
    }).mockResolvedValueOnce(status(204));
    await expect(testConnection(dav, ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(direct.mock.calls.at(-1)![1]).toMatchObject({ method: "DELETE", signal: { aborted: false } });
  });

  it("does not send storage credentials from an old account through a different relay session", async () => {
    const send = vi.fn().mockImplementationOnce(async () => {
      setRefreshToken("next", "different-device");
      return status(204);
    });
    vi.stubGlobal("fetch", send);
    await expect(testConnection(relay)).rejects.toMatchObject({ name: "AbortError" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never treats an old or missing probe endpoint as successful cleanup", async () => {
    const send = vi.fn().mockResolvedValueOnce(status(204))
      .mockImplementationOnce(async () => new Response(send.mock.calls[0]![1].body))
      .mockResolvedValueOnce(status(404));
    vi.stubGlobal("fetch", send);
    await expect(testConnection(relay)).rejects.toMatchObject({ method: "DELETE", code: "relay" });
  });
});

describe("provider error isolation", () => {
  it.each([
    [401, "auth"], [403, "forbidden"], [404, "path"], [409, "path"], [413, "too_large"],
    [423, "locked"], [429, "rate_limited"], [501, "unsupported"], [507, "quota"],
  ] as const)("diagnoses PUT %i without sending another request", async (http, code) => {
    direct.mockResolvedValueOnce(status(http));
    await expect(testConnection(dav)).rejects.toMatchObject({ code, method: "PUT", name: "StorageError" });
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("attempts cleanup when the provider times out before acknowledging a write", async () => {
    direct.mockResolvedValueOnce(status(504)).mockResolvedValueOnce(status(204));
    await expect(testConnection(dav)).rejects.toMatchObject({ code: "timeout", method: "PUT" });
    expect(direct.mock.calls.map(([, init]) => init.method)).toEqual(["PUT", "DELETE"]);
  });

  it("preserves a redirected GET diagnosis through the relay and removes the probe", async () => {
    const send = vi.fn().mockResolvedValueOnce(status(204)).mockResolvedValueOnce(remoteError("redirect"))
      .mockResolvedValueOnce(remoteError("missing", 404));
    vi.stubGlobal("fetch", send);
    await expect(testConnection(relay)).rejects.toMatchObject({ method: "GET", code: "redirect" });
    expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["PUT", "GET", "DELETE"]);
    expect(send.mock.calls[2]![1].headers["X-DF-Authorization"]).toBe("Basic dXNlcjpzZWNyZXQ=");
  });

  it("classifies regular transfers, preserving Drive authentication and catalog semantics", async () => {
    const send = vi.fn().mockResolvedValueOnce(remoteError("auth"))
      .mockResolvedValueOnce(remoteError("path")).mockResolvedValueOnce(remoteError("too_large", 413))
      .mockResolvedValueOnce(remoteError("missing", 404)).mockResolvedValueOnce(status(404))
      .mockResolvedValueOnce(remoteError("library_missing", 404)).mockResolvedValueOnce(status(401));
    vi.stubGlobal("fetch", send);
    setRefreshToken("refresh", "device");
    const upload = () => putChunk(library, fileId, 0, new Uint8Array(32));
    await expect(getChunk(library, fileId, 0, 32)).rejects.toMatchObject({ code: "auth", method: "GET" });
    await expect(upload()).rejects.toMatchObject({ code: "path", method: "PUT" });
    await expect(upload()).rejects.toMatchObject({ code: "too_large", method: "PUT" });
    await deleteChunk(library, fileId, 0);
    await deleteChunk(library, fileId, 0);
    await expect(deleteChunk(library, fileId, 0)).rejects.toMatchObject({ code: "library_missing" });
    expect(send).toHaveBeenCalledTimes(6);
    clearRefreshToken();
    await expect(upload()).rejects.toBeInstanceOf(ApiError);
  });

  it("never exposes unrecognized error data in a provider diagnosis", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(remoteError("secret-provider-url")));
    const error = await testConnection(relay).catch(e => e);
    expect(error).toBeInstanceOf(StorageError);
    expect(error.code).toBe("relay");
    expect(JSON.stringify(error)).not.toContain("secret-provider-url");
  });
});
