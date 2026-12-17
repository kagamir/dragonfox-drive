import { afterEach, expect, it, vi } from "vitest";
import { directObjectRequest } from "./directRequest";

const url = "https://storage.example/library/dfx-0123456789abcdef0123456789abcdef-1";

afterEach(() => vi.unstubAllGlobals());

it("confines provider credentials to the original HTTPS object request", async () => {
  const send = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2])));
  vi.stubGlobal("fetch", send);
  const result = await directObjectRequest({ url, method: "GET", headers: { Authorization: "Basic dTpw" } });
  expect(new Uint8Array(result.body!)).toEqual(new Uint8Array([1, 2]));
  expect(send.mock.calls[0][1]).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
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
