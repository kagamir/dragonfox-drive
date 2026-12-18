import { afterEach, expect, it, vi } from "vitest";
import { directObjectRequest } from "./directRequest";

const url = "https://storage.example/library/dfx-0123456789abcdef0123456789abcdef-1";

afterEach(() => vi.unstubAllGlobals());

it("allows MKCOL only for generated WebDAV bucket names and without a body", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", send);
  const bucket = "https://storage.example/library/dfx-a3";
  const input = { url: bucket, method: "MKCOL" as const, headers: { Authorization: "Basic dTpw" } };
  await expect(directObjectRequest(input)).resolves.toEqual({ status: 201 });
  expect(send.mock.calls[0]![1]).toMatchObject({ method: "MKCOL", redirect: "manual", credentials: "omit" });
  for (const patch of [
    { url }, { url: bucket + "/" }, { url: bucket + "b" }, { url: bucket.replace("a3", "AA") },
    { body: "data" }, { headers: { Authorization: "AWS4-HMAC-SHA256 signed" } }, { method: "DELETE" as const },
  ]) await expect(directObjectRequest({ ...input, ...patch })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it("confines provider credentials to the original HTTPS object request", async () => {
  const send = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2])));
  vi.stubGlobal("fetch", send);
  const result = await directObjectRequest({ url, method: "GET", headers: { Authorization: "Basic dTpw" } });
  expect(new Uint8Array(result.body!)).toEqual(new Uint8Array([1, 2]));
  expect(send.mock.calls[0][1]).toMatchObject({ credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer" });
  expect(send.mock.calls[0][1].headers.get("Authorization")).toBe("Basic dTpw");
});

it("rejects app bearer tokens, non-object targets and extra forwarded headers", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  for (const overrides of [
    { headers: { Authorization: "Bearer app-token" } }, { headers: { Cookie: "secret" } },
    { url: "https://storage.example/api/config" }, { url: url.replace("https:", "http:") },
    { url: url + "?token=foo" },
  ]) {
    await expect(directObjectRequest({ url, method: "GET", headers: {}, ...overrides })).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("bounds reads even when the provider omits Content-Length", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array(4 * 1024 * 1024 + 17))));
  await expect(directObjectRequest({ url, method: "GET", headers: {} })).rejects.toThrow("size limit");
});

it("accepts only supported carrier suffixes and bounded decimal indexes", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  for (const suffix of [".bmp", ".png", ".avi", ".pdf"]) {
    await directObjectRequest({ url: url + suffix, method: "DELETE", headers: {} });
  }
  for (const suffix of [".html", ".bmp.exe", ".png.html", ".pdf/extra", "0000000000.avi"]) {
    await expect(directObjectRequest({ url: url + suffix, method: "DELETE", headers: {} })).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(4);
});

it("recognizes a filtered redirect without following it or reading its target", async () => {
  const send = vi.fn().mockResolvedValue({ type: "opaqueredirect", status: 0 });
  vi.stubGlobal("fetch", send);
  await expect(directObjectRequest({ url, method: "GET", headers: {} }))
    .rejects.toMatchObject({ method: "GET", code: "redirect" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1].redirect).toBe("manual");
});

it("allows only dedicated probe names and limits probe responses to 64 KiB", async () => {
  const name = "https://storage.example/dav/dfx-test-" + "ab".repeat(16);
  const send = vi.fn().mockResolvedValueOnce(new Response(new Uint8Array(65537)))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  await expect(directObjectRequest({ url: name, method: "GET", headers: {} }))
    .rejects.toMatchObject({ code: "invalid_data" });
  await directObjectRequest({ url: name + ".png", method: "DELETE", headers: {} });
  for (const bad of [name + "-0", name + ".exe", name.slice(0, -1)]) {
    await expect(directObjectRequest({ url: bad, method: "DELETE", headers: {} })).rejects.toThrow();
  }
  expect(send).toHaveBeenCalledTimes(2);
});

it("sends only sanitized worker codes, including timeouts during a streamed read", async () => {
  const worker = { postMessage: vi.fn(), onmessage: null as null | ((event: unknown) => Promise<void>) };
  vi.stubGlobal("self", worker);
  await import("./external-transfer.worker");
  const event = { data: { url, method: "GET", headers: { Authorization: "Basic dTpw" } } };
  const timeout = new AbortController();
  const send = vi.fn().mockRejectedValueOnce(new TypeError("private provider details"))
    .mockImplementationOnce(async () => new Response(new ReadableStream({
      pull(controller) {
        timeout.abort(new DOMException("Timed out", "TimeoutError"));
        controller.error(new DOMException("Reading private URL failed", "AbortError"));
      },
    })));
  vi.stubGlobal("fetch", send);
  await worker.onmessage!(event);
  expect(worker.postMessage).toHaveBeenCalledWith({ error: "cors_network" });
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  try {
    await worker.onmessage!(event);
    expect(send.mock.calls[1]![1].signal).toBe(timeout.signal);
    expect(worker.postMessage).toHaveBeenLastCalledWith({ error: "timeout" });
  } finally {
    timer.mockRestore();
  }
});
