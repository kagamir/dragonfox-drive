import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FILE_CHUNK_SIZE } from "@/crypto/file";
import type { ExternalLibrary } from "./catalog";
import { deleteFileObjects, downloadFile, uploadFile } from "./files";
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
beforeEach(() => vi.mocked(directFetch).mockImplementation(provider));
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

it("encrypts multiple independently verified chunks and rejects a substituted tag", async () => {
  const plaintext = new Uint8Array(FILE_CHUNK_SIZE + 9).fill(42);
  const entry = await uploadFile(library, new File([plaintext], "private-name.txt", { type: "text/plain", lastModified: 1000 }));
  const [[firstUrl, first], [lastUrl, last]] = [...objects.entries()];
  expect(firstUrl).toMatch(/\/dfx-[0-9a-f]{32}-0$/);
  expect(lastUrl).toMatch(/\/dfx-[0-9a-f]{32}-1$/);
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
  await expect(uploadFile(library, new File([plaintext], "notes.md"))).rejects.toThrow("lost response");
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
});
