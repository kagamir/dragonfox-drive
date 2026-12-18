import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRefreshToken } from "@/api/client";
import { FILE_CHUNK_SIZE } from "@/crypto/file";
import type { ExternalLibrary } from "./catalog";
import { chunkReader, deleteFileObjects, downloadFile, externalContent, uploadFile } from "./files";
import { directFetch } from "./directFetch";

vi.mock("./directFetch", () => ({ directFetch: vi.fn() }));
const library: ExternalLibrary = {
  id: "5cf75fa6-3ba6-4777-91cf-c3ccf8923036", revision: 1, files: [],
  config: { name: "test", protocol: "webdav", mode: "direct", endpoint: "https://dav.example/collection" },
};
const objects = new Map<string, Uint8Array>();
function provider(url: string, init: RequestInit): Promise<Response> {
  if (init.method === "PUT") objects.set(url, init.body as Uint8Array);
  if (init.method === "GET") return Promise.resolve(new Response(objects.get(url)!, { status: objects.has(url) ? 200 : 404 }));
  if (init.method === "DELETE") objects.delete(url);
  return Promise.resolve(new Response(null, { status: 204 }));
}
beforeEach(() => { vi.mocked(directFetch).mockImplementation(provider); });
afterEach(() => { objects.clear(); vi.resetAllMocks(); });

it("round-trips an empty file as an authenticated object", async () => {
  const entry = await uploadFile(library, new File([], "empty.txt"));
  expect([...objects.values()][0]!.length).toBe(16);
  expect(entry.size).toBe(0);
  expect(entry.deleting).toBe(false);
  expect(await (await downloadFile(library, entry)).text()).toBe("");
  await deleteFileObjects(library, entry);
  expect(objects.size).toBe(0);
});

it.each([0, FILE_CHUNK_SIZE + 1])("moves %i bytes using fresh keys and verifies the destination layout", async size => {
  const payload = new Uint8Array(size).fill(63);
  const original = await uploadFile(library, new File([payload], "image.jpg", { type: "image/jpeg", lastModified: 123 }));
  original.capturedAt = "2017-12-14T11:33:20+08:00";
  const target = { ...library, config: { ...library.config, endpoint: "https://dav.example/other",
    decoration: { shape: true, meanKiB: 512, stdKiB: 0, carrier: "raw" as const, flat: true } } };
  const progress: number[] = [];
  vi.mocked(directFetch).mockClear();
  const entry = await uploadFile(target, externalContent(library, original), undefined, p => progress.push(p));
  expect(entry).toMatchObject({ size, name: original.name, mime: original.mime,
    createdAt: original.createdAt, capturedAt: original.capturedAt });
  expect(entry.id).not.toBe(original.id);
  expect(entry.iv).not.toBe(original.iv);
  expect(entry.key).not.toBe(original.key);
  expect(entry.bucketed).toBeUndefined();
  expect(progress.at(-1)).toBe(1);
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  const transfers = vi.mocked(directFetch).mock.calls;
  const targetGets = transfers.filter(([url, req]) => req.method === "GET" && url.startsWith(target.config.endpoint));
  expect(targetGets).toHaveLength(entry.layout!.targets.length);
  // The first destination write precedes the second source read.
  expect(transfers.slice(0, 2).map(([, req]) => req.method)).toEqual(["GET", "PUT"]);
  const plain = new Uint8Array(await (await downloadFile(target, entry)).arrayBuffer());
  expect(plain).toHaveLength(size);
  expect(plain.every(byte => byte === 63)).toBe(true);
});

it("rejects a corrupt destination and removes only the unpublished copy", async () => {
  const original = await uploadFile(library, new File(["data"], "source"));
  const sourcePaths = [...objects.keys()];
  vi.mocked(directFetch).mockImplementation(async (url, init) => {
    const response = await provider(url, init);
    if (init.method === "PUT") objects.get(url)![0] ^= 1;
    return response;
  });
  await expect(uploadFile(library, externalContent(library, original))).rejects.toThrow();
  expect([...objects.keys()]).toEqual(sourcePaths);
  expect(await (await downloadFile(library, original)).text()).toBe("data");
});

it("defaults to bucketed storage and preserves the file location when switching policies", async () => {
  vi.mocked(directFetch).mockResolvedValueOnce(new Response(null, { status: 405 }));
  const flat = { ...library, config: { ...library.config,
    decoration: { shape: false, meanKiB: 1024, stdKiB: 256, carrier: "raw" as const, flat: true } } };
  const old = await uploadFile(library, new File(["first"], "first.txt"));
  const fresh = await uploadFile(flat, new File(["second"], "second.txt"));
  const bucket = `${library.config.endpoint}/dfx-${old.id.slice(0, 2)}`;
  expect(old.bucketed).toBe(true);
  expect(fresh.bucketed).toBeUndefined();
  expect(vi.mocked(directFetch).mock.calls.map(([url, init]) => [init.method, url])).toEqual([
    ["MKCOL", bucket], ["PUT", `${bucket}/dfx-${old.id}-0`], ["PUT", `${library.config.endpoint}/dfx-${fresh.id}-0`],
  ]);
  expect(await (await downloadFile(flat, old)).text()).toBe("first");
  expect(await (await downloadFile(library, fresh)).text()).toBe("second");
  await deleteFileObjects(flat, old);
  await deleteFileObjects(library, fresh);
  expect(objects.size).toBe(0);
});

it("stops before uploading or deleting data if WebDAV collection creation fails", async () => {
  vi.mocked(directFetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(uploadFile(library, new File(["content"], "file.txt"))).rejects.toMatchObject({ method: "MKCOL", code: "forbidden" });
  expect(directFetch).toHaveBeenCalledTimes(1);
});

it("encrypts multiple independently verified chunks and rejects a substituted tag", async () => {
  const plaintext = new Uint8Array(FILE_CHUNK_SIZE + 9).fill(42);
  const entry = await uploadFile(library, new File([plaintext], "private-name.txt", { type: "text/plain", lastModified: 1000 }));
  const [[firstUrl, first], [lastUrl, last]] = [...objects.entries()];
  const bucket = `${library.config.endpoint}/dfx-${entry.id.slice(0, 2)}`;
  expect(firstUrl).toBe(`${bucket}/dfx-${entry.id}-0`);
  expect(lastUrl).toBe(`${bucket}/dfx-${entry.id}-1`);
  expect(vi.mocked(directFetch).mock.calls.map(([, init]) => init.method)).toEqual(["MKCOL", "PUT", "PUT"]);
  expect(entry.createdAt).toBe("1970-01-01T00:00:01.000Z");
  expect(first.length).toBe(FILE_CHUNK_SIZE + 16);
  expect(first.slice(0, 32)).not.toEqual(plaintext.slice(0, 32));
  expect(last.length).toBe(25);
  const recovered = new Uint8Array(await (await downloadFile(library, entry)).arrayBuffer());
  expect(recovered.byteLength).toBe(plaintext.byteLength);
  expect(recovered.every(x => x === 42)).toBe(true);
  last[0] ^= 1;
  await expect(downloadFile(library, entry)).rejects.toThrow();
});

it("cleans all attempted object names when a PUT may have succeeded", async () => {
  vi.mocked(directFetch).mockImplementation(async (url, init) => {
    const response = await provider(url, init);
    if (init.method === "PUT" && url.endsWith("-1")) throw new Error("lost response");
    return response;
  });
  const plaintext = new Uint8Array(FILE_CHUNK_SIZE + 1);
  await expect(uploadFile(library, new File([plaintext], "notes.md"))).rejects.toMatchObject({ code: "cors_network", method: "PUT" });
  expect(objects.size).toBe(0);
});

it("reads the shared Android and Web catalog and ciphertext fixture", async () => {
  const { default: fixture } = await import("../../../docs/fixtures/external-library-v1.json");
  const { fromBase64 } = await import("@/crypto/file");
  const { openLibrary } = await import("./catalog");
  const decoded = await openLibrary(fromBase64(fixture.masterKey), fixture.row);
  const entry = decoded.files.find(f => f.id === fixture.fileId)!;
  expect(entry.name).toBe(fixture.name);
  vi.mocked(directFetch).mockResolvedValue(new Response(fromBase64(fixture.chunk)));
  const plain = await downloadFile({ ...decoded, config: { ...decoded.config, mode: "direct" } }, entry);
  expect(new Uint8Array(await plain.arrayBuffer())).toEqual(fromBase64(fixture.plain));
  expect(vi.mocked(directFetch).mock.calls[0]![0]).toBe(`${decoded.config.endpoint}/dfx-${entry.id}-0`);
});

it.each([
  ["raw", "", "application/octet-stream", 0, 65536],
  ["bmp", ".bmp", "image/bmp", 54, 65718],
  ["png", ".png", "image/png", 49, 65889],
  ["avi", ".avi", "video/x-msvideo", 232, 66568],
  ["pdf", ".pdf", "application/pdf", 1024, 65648],
] as const)("stores shaped %s pieces in a flat collection and reads using the saved layout", async (carrier, ext, mime, payloadOffset, target) => {
  const folder = { id: "de".repeat(16), name: "Private folder" };
  const decoration = { shape: true, carrier, meanKiB: 64, stdKiB: 0, flat: true };
  const decorated = { ...library, config: { ...library.config, decoration }, folders: [folder] };
  const data = new Uint8Array(150_000).fill(42);
  const file = new File([data], "private name.txt");
  const entry = await uploadFile(decorated, file, undefined, undefined, folder.id);
  expect(entry.bucketed).toBeUndefined();
  expect(entry.parentId).toBe(folder.id);
  expect(objects.size).toBeGreaterThan(1);
  expect(entry.layout).toEqual({ carrier, targets: Array(objects.size).fill(target) });
  let index = 0;
  for (const [url, bytes] of objects) {
    expect(url).toBe(`${library.config.endpoint}/dfx-${entry.id}-${index}${ext}`);
    expect(vi.mocked(directFetch).mock.calls[index++]![1].headers).toMatchObject({ "Content-Type": mime });
    expect(bytes.length).toBe(target);
  }

  // Reset the upload policy. Existing objects still use their recorded format.
  const recovered = new Uint8Array(await (await downloadFile(library, entry)).arrayBuffer());
  expect(recovered.length).toBe(data.length);
  expect(recovered.every(x => x === 42)).toBe(true);
  const last = [...objects.values()].pop()!;
  last[payloadOffset] ^= 1;
  await expect(downloadFile(library, entry)).rejects.toThrow();
  await deleteFileObjects(library, entry);
  expect(objects.size).toBe(0);
});

it.each(["png", "bmp", "avi", "pdf"] as const)("preserves mixed %s densities after a policy change", async carrier => {
  const decoration = { shape: true, carrier, meanKiB: 64, stdKiB: 0 };
  const source = new File(["z".repeat(120_000)], "payload");
  const standard = { ...library, config: { ...library.config, decoration } };
  const dense = { ...library, config: { ...library.config, decoration: { ...decoration, dense: true } } };
  const original = await uploadFile(standard, source);
  const compact = await uploadFile(dense, source);
  expect(original.layout?.targets).toHaveLength(4);
  expect(compact.layout).toEqual({ carrier, dense: true, targets: original.layout!.targets.slice(0, 2) });
  expect(await (await downloadFile(standard, compact)).text()).toBe(await source.text());
  await deleteFileObjects(standard, compact);
  expect(objects.size).toBe(4);
  expect(await (await downloadFile(dense, original)).text()).toBe(await source.text());
  await deleteFileObjects(dense, original);
  expect(objects.size).toBe(0);
});

it("preserves authentication boundaries and fills the last piece of each GCM chunk", async () => {
  const decoration = { carrier: "raw" as const, shape: true, meanKiB: 1024, stdKiB: 0 };
  const data = new Uint8Array(FILE_CHUNK_SIZE + 17).fill(31);
  data[FILE_CHUNK_SIZE] = 12;
  const entry = await uploadFile({ ...library, config: { ...library.config, decoration } }, new File([data], "a"));
  expect(entry.layout?.targets).toEqual(new Array(6).fill(1024 * 1024));
  const read = chunkReader(library, entry);
  vi.mocked(directFetch).mockClear();
  for (const index of [-1, 0.5, NaN, 2]) await expect(read(index)).rejects.toThrow("index");
  await expect(read(0, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(directFetch).not.toHaveBeenCalled();
  // Seek to the final chunk before reading any of the first five pieces.
  const tail = await read(1);
  expect(tail).toHaveLength(17 + 16);
  expect(directFetch).toHaveBeenCalledTimes(1);
  expect(vi.mocked(directFetch).mock.calls[0]![0]).toBe(`${library.config.endpoint}/dfx-${entry.id.slice(0, 2)}/dfx-${entry.id}-5`);
  const recovered = new Uint8Array(await (await downloadFile(library, entry)).arrayBuffer());
  expect(recovered.length).toBe(data.length);
  expect(recovered[FILE_CHUNK_SIZE]).toBe(12);
  expect(recovered[FILE_CHUNK_SIZE - 1]).toBe(31);
  clearRefreshToken();
  await expect(read(0)).rejects.toThrow("Account changed");
});

it("cleans up every attempted carrier after a lost response", async () => {
  const decoration = { carrier: "avi" as const, shape: true, meanKiB: 64, stdKiB: 0 };
  vi.mocked(directFetch).mockImplementation(async (url, init) => {
    const response = await provider(url, init);
    if (init.method === "PUT" && url.endsWith("-1.avi")) throw new Error("lost response");
    return response;
  });
  await expect(uploadFile({ ...library, config: { ...library.config, decoration } },
    new File([new Uint8Array(100_000)], "notes.md"))).rejects.toMatchObject({ code: "cors_network", method: "PUT" });
  expect(objects.size).toBe(0);
});

it("performs no transfer for malformed layouts or missing destinations", async () => {
  await expect(uploadFile(library, new File([], "empty"), undefined, undefined, "ab".repeat(16))).rejects.toThrow();
  const entry = await uploadFile(library, new File([], "empty"));
  vi.mocked(directFetch).mockClear();
  for (const targets of [[], [1], [65536, 65536], [Infinity]]) {
    const bad = { ...entry, layout: { carrier: "pdf" as const, targets } };
    await expect(downloadFile(library, bad)).rejects.toThrow();
    await expect(deleteFileObjects(library, bad)).rejects.toThrow();
  }
  for (const layout of [
    { carrier: "raw", dense: true }, { carrier: "png", dense: "false" }, { carrier: "pdf", dense: null },
  ] as const) {
    const bad = { ...entry, layout: { ...layout, targets: [65536] } as never };
    await expect(downloadFile(library, bad)).rejects.toThrow();
    await expect(deleteFileObjects(library, bad)).rejects.toThrow();
  }
  expect(directFetch).not.toHaveBeenCalled();
});

it.each([2, 3, 4, 5])("reads shared v%d catalog and recovers a nested file from recorded AVI pixels", async version => {
  const { default: fixture } = version === 5
    ? await import("../../../docs/fixtures/external-library-v5.json") : version === 4
    ? await import("../../../docs/fixtures/external-library-v4.json") : version === 3
    ? await import("../../../docs/fixtures/external-library-v3.json")
    : await import("../../../docs/fixtures/external-library-v2.json");
  const { fromBase64 } = await import("@/crypto/file");
  const { encodePart } = await import("@/storage/decoration");
  const { openLibrary } = await import("./catalog");
  const decoded = await openLibrary(fromBase64(fixture.masterKey), fixture.row);
  const entry = decoded.files.find(f => f.id === fixture.fileId)!;
  expect(entry).toMatchObject({ name: fixture.name, parentId: fixture.parentId,
    layout: { carrier: fixture.carrier, targets: [fixture.target] } });
  expect(decoded.folders?.find(folder => folder.id === entry.parentId)?.name).toBe("京都");
  expect(entry.layout?.dense ?? false).toBe(version >= 3);
  expect(decoded.config.decoration?.dense ?? false).toBe(version >= 3);
  if (version >= 4) expect(decoded.config.decoration).toMatchObject({ minKiB: 80, maxKiB: 112 });
  expect(decoded.config.mountParentId).toBe("mountParentId" in fixture ? fixture.mountParentId : undefined);
  expect(entry.bucketed ?? false).toBe(version === 5);
  expect(decoded.config.decoration?.flat ?? false).toBe(version === 5);
  const media = encodePart("avi", fixture.target, new Uint8Array([0]), version >= 3);
  expect(media.length).toBe(fixture.mediaSize);
  media.set(fromBase64(fixture.firstPixels), 232);
  vi.mocked(directFetch).mockResolvedValue(new Response(media));
  const plain = await downloadFile({ ...decoded, config: { ...decoded.config, mode: "direct" } }, entry);
  expect(new Uint8Array(await plain.arrayBuffer())).toEqual(fromBase64(fixture.plain));
  const path = version === 5 ? "/dfx-b7" : "";
  expect(vi.mocked(directFetch).mock.calls[0]![0]).toBe(`${decoded.config.endpoint}${path}/dfx-${entry.id}-0.avi`);
});

it.each([false, true])("round-trips a PNG across deflate blocks through signed S3 relay (dense=%s)", async dense => {
  const remote: ExternalLibrary = { ...library, config: {
    name: "Bucket", protocol: "s3", endpoint: "https://s3.example", mode: "relay",
    bucket: "images", prefix: "media", accessKeyId: "example", secretAccessKey: "test",
    decoration: { shape: false, carrier: "png", meanKiB: 512, stdKiB: 0, dense },
  } };
  const relay = vi.fn(async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(path).toBe(`/api/external-libraries/${remote.id}/object`);
    expect(headers.get("X-DF-Authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    if (init.method === "PUT") expect(headers.get("Content-Type")).toBe("image/png");
    const url = headers.get("X-DF-Target")!;
    expect(url).toMatch(/^https:\/\/s3\.example\/images\/media\/dfx-([0-9a-f]{2})\/dfx-\1[0-9a-f]{30}-0\.png$/);
    return provider(url, init);
  });
  vi.stubGlobal("fetch", relay);
  try {
    const data = "z".repeat(90_000);
    const entry = await uploadFile(remote, new File([data], "test.txt"));
    expect(objects.size).toBe(1);
    expect(entry.layout?.targets).toEqual([(data.length + 16) * (dense ? 1 : 2) + 16384]);
    expect(await (await downloadFile(remote, entry)).text()).toBe(data);
    await deleteFileObjects(remote, entry);
    expect(objects.size).toBe(0);
    expect(relay).toHaveBeenCalledTimes(3);
    expect(directFetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
